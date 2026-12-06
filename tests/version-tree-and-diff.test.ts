import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  deriveTurnVersionGroupLabel,
  streamCloudDesignAgent,
} from '../packages/agent-core/src/orchestrator.ts';
import {
  analyzePrototypeDiff,
  analyzeSketchDiff,
  applyProjectPatch,
  arePrototypeStaticVisualsEquivalent,
  areSketchScenesEquivalent,
  buildExplicitTweaksCss,
  buildExplicitTweaksVars,
  buildVersionTreeGraph,
  MANAGED_PREVIEW_TOKEN_KEYS,
  computeInlineTokenDiff,
  computeLegacySketchContentRev,
  computeLineDiff,
  computeProjectPatch,
  computeSketchContentRev,
  countSanitizedSemanticSketchElements,
  countSemanticSketchElements,
  deleteScreenFromProject,
  detectHtmlDeclarativeViewStates,
  ensureSnapshotBeforeOverwrite,
  evaluateStageWorkflow,
  extractHtmlNavTargets,
  extractHtmlTitle,
  extractNormalizedSketchItems,
  findSmartPredecessorVersion,
  formatSketchDiffReadablePair,
  formatSketchReadableLines,
  formatVersionTimestamp,
  getActiveCustomBranchName,
  getSketchItemCenter,
  hasCustomVersionBranches,
  isCustomVersionBranch,
  listCustomVersionBranches,
  markPrototypeSynced,
  mergeAgentResultIntoLatestProject,
  normalizeProjectScreens,
  reconcileSketchHydrationSync,
  removeVersionWithReparent,
  resolveActiveBranchName,
  resolveActiveCanvasVersionId,
  resolveParentVersionId,
  rewriteScreenReferencesInProject,
  sanitizeProjectSketchMetadata,
  sortSketchItemsLabeledFirst,
  summarizeVersionDeltaConcise,
  wrapSketchLabelLines,
  type ArtifactVersionRecord,
  type NormalizedSketchItem,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  buildVersionPreviewSrcDoc,
  computeScaledViewportMetrics,
  normalizeWheelDelta,
} from '../apps/web/src/lib/versionPreviewDoc.ts';
import {
  getSketchLabelSamplePoints,
  parseSketchColorRgba,
  pointInSketchShape,
  resolveSketchLabelColor,
  sampleSketchBackdropRgb,
} from '../apps/web/src/lib/sketchSvgColor.ts';

function makeVersion(overrides: Partial<ArtifactVersionRecord> & { id: string }): ArtifactVersionRecord {
  return {
    projectId: 'proj-vtree',
    parentVersionId: null,
    branchName: 'main',
    stage: 'prototype',
    kind: 'prototype_html',
    filePath: 'index.html',
    label: `版本 ${overrides.id}`,
    content: `<html><body><h1>${overrides.id}</h1></body></html>`,
    createdAt: '2026-11-27T01:00:00.000Z',
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: 'proj-vtree',
    workspaceId: 'ws-test',
    name: '版本树测试项目',
    slug: 'vtree-test',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'vtree-live',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '测试版本树与可视化对比',
      activeTensionId: 'dir-1',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'vercel',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [],
    },
    files: { 'index.html': '<!doctype html><html><body><h1>Live</h1></body></html>' },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: '2026-11-27T01:00:00.000Z',
    ...overrides,
  };
}

test('computeLineDiff performs true LCS hunk diff without cascading false shifts on insertion', () => {
  const baseLines = Array.from({ length: 40 }, (_, i) => `  <div class="row-${i}">Item ${i}</div>`);
  const before = baseLines.join('\n');
  const inserted = [...baseLines.slice(0, 3), '  <div class="banner">新横幅</div>', ...baseLines.slice(3)].join('\n');

  const res = computeLineDiff(before, inserted, { contextLines: 2 });
  assert.equal(res.identical, false);
  assert.equal(res.addedCount, 1, 'inserting 1 line must report exactly +1 added');
  assert.equal(res.removedCount, 0, 'inserting 1 line must report 0 removed (no index-shift cascade)');
  assert.equal(res.hunks.length, 1);
  assert.equal(res.hunks[0].newStart, 2);

  // Identical & empty edge cases
  assert.equal(computeLineDiff('', '').identical, true);
  assert.equal(computeLineDiff(before, before).identical, true);
  assert.equal(computeLineDiff('', 'line1\nline2').addedCount, 2);
  assert.equal(computeLineDiff('line1\nline2', '').removedCount, 2);

  // CRLF vs LF normalization
  const crlf = computeLineDiff('a\r\nb\r\nc', 'a\nb\nd');
  assert.equal(crlf.addedCount, 1);
  assert.equal(crlf.removedCount, 1);

  // Linear anchor fallback when cell budget is exceeded still aligns matching lines cleanly
  const linear = computeLineDiff(
    Array.from({ length: 30 }, (_, i) => `line-${i}`).join('\n'),
    ['line-0', 'NEW-A', ...Array.from({ length: 29 }, (_, i) => `line-${i + 1}`)].join('\n'),
    { maxMatrixCells: 50 }
  );
  assert.equal(linear.addedCount, 1);
  assert.equal(linear.removedCount, 0);
});

test('analyzePrototypeDiff extracts CSS variables, color swatches, visible copy, structure, and Anti-Slop craft delta', () => {
  const beforeHtml = `<!doctype html>
<html lang="zh-CN"><head><style>
  :root { --bg: #ffffff; --accent: #6366f1; --radius: 8px; }
  #hero { background: linear-gradient(135deg, #6366f1, #a855f7); color: #111; }
</style></head>
<body>
  <header>
    <h1>✨ 声波播客旧标题</h1>
    <nav><a href="#home">发现</a><a href="#old">旧入口</a></nav>
  </header>
  <main>
    <button type="button">立即试听</button>
    <input placeholder="搜索旧内容" />
  </main>
  <script>console.log('v1');</script>
</body></html>`;

  const afterHtml = `<!doctype html>
<html lang="zh-CN"><head><style>
  :root { --bg: #fcfbf9; --accent: #b84a27; --radius: 6px; --border: #e5e2db; }
  #hero { background: var(--bg); color: #181715; }
  @media (max-width: 768px) { header { flex-wrap: wrap; } }
</style></head>
<body>
  <header>
    <h1>声波周刊 · 独立播客</h1>
    <nav><a href="#home">发现</a><a href="#archive">往期归档</a></nav>
  </header>
  <main>
    <button type="button">开始收听</button>
    <button type="button">订阅专栏</button>
    <input placeholder="搜索单集或嘉宾" />
  </main>
  <script>console.log('v2');</script>
</body></html>`;

  const diff = analyzePrototypeDiff(beforeHtml, afterHtml);
  assert.equal(diff.identical, false);

  // CSS variables diff
  const accentChange = diff.tokens.changed.find((t) => t.name === '--accent');
  assert.ok(accentChange);
  assert.equal(accentChange.before, '#6366f1');
  assert.equal(accentChange.after, '#b84a27');
  assert.equal(accentChange.isColor, true);
  assert.ok(diff.tokens.added.some((t) => t.name === '--border'));

  // Palette swatches (ignoring #hero ID selector and normalizing #111 -> #111111)
  assert.ok(diff.palette.added.includes('#b84a27'));
  assert.ok(diff.palette.removed.includes('#111111'));
  assert.equal(diff.palette.added.includes('#hero'), false);

  // Visible copy changes (role-tagged)
  assert.ok(
    diff.copy.modified.some(
      (c) => c.role === '标题' && c.before.includes('声波播客旧标题') && c.after.includes('声波周刊')
    )
  );
  assert.ok(diff.copy.added.some((c) => c.role === '按钮' && c.text === '订阅专栏'));
  assert.ok(diff.copy.modified.some((c) => c.role === '表单' && c.after === '搜索单集或嘉宾'));

  // Structure & script delta
  assert.equal(diff.structure.buttonsBefore, 1);
  assert.equal(diff.structure.buttonsAfter, 2);
  assert.equal(diff.structure.mediaQueriesBefore, 0);
  assert.equal(diff.structure.mediaQueriesAfter, 1);
  assert.equal(diff.structure.scriptChanged, true);

  // Anti-Slop craft delta: P0 issues fixed (purple gradient + emoji UI icon -> 0!)
  assert.ok(diff.craft.beforeP0 >= 2);
  assert.equal(diff.craft.afterP0, 0);
  assert.ok(diff.craft.fixed.length >= 2);
  assert.equal(diff.craft.introduced.length, 0);

  // Empty & identical edge cases
  const same = analyzePrototypeDiff(afterHtml, afterHtml);
  assert.equal(same.identical, true);
  assert.equal(same.copy.totalChanges, 0);
  const empty = analyzePrototypeDiff('', '');
  assert.equal(empty.identical, true);
});

test('analyzeSketchDiff reconciles skeleton vs hydrated parity and detects added, removed, moved, and relabeled shapes', () => {
  const skeleton = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'box-1', type: 'rectangle', x: 40, y: 40, width: 320, height: 180, label: { text: '01 首页导航' } },
      { id: 'box-2', type: 'rectangle', x: 40, y: 260, width: 320, height: 140, label: { text: '旧推荐卡片' } },
      { id: 'arr-1', type: 'arrow', x: 360, y: 120, width: 120, height: 0, points: [[0, 0], [120, 0]], label: { text: '跳转' } },
    ],
  });

  const hydratedSame = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'box-1', type: 'rectangle', x: 40.4, y: 39.8, width: 320, height: 180, versionNonce: 99 },
      { id: 'txt-1', type: 'text', containerId: 'box-1', x: 80, y: 80, text: '01 首页导航', originalText: '01 首页导航' },
      { id: 'box-2', type: 'rectangle', x: 40, y: 260, width: 320, height: 140, versionNonce: 100 },
      { id: 'txt-2', type: 'text', containerId: 'box-2', x: 80, y: 290, text: '旧推荐卡片', originalText: '旧推荐卡片' },
      { id: 'arr-1', type: 'arrow', x: 360, y: 120, width: 120, height: 0, points: [[0, 0], [120, 0]], versionNonce: 101 },
      { id: 'txt-3', type: 'text', containerId: 'arr-1', x: 390, y: 110, text: '跳转', originalText: '跳转' },
      { id: 'del-ghost', type: 'rectangle', x: 900, y: 900, width: 50, height: 50, isDeleted: true },
    ],
    appState: { scrollX: -200, scrollY: 120, zoom: { value: 1.3 } },
  });

  const sameDiff = analyzeSketchDiff(skeleton, hydratedSame);
  assert.equal(sameDiff.identical, true);
  assert.equal(sameDiff.added.length, 0);
  assert.equal(sameDiff.removed.length, 0);
  assert.equal(sameDiff.modified.length, 0);

  // Now mutate: move & relabel box-1, remove box-2, add box-3
  const evolved = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'box-1', type: 'rectangle', x: 160, y: 40, width: 360, height: 180, label: { text: '01 顶栏导航' } },
      { id: 'arr-1', type: 'arrow', x: 360, y: 120, width: 120, height: 0, points: [[0, 0], [120, 0]], label: { text: '跳转' } },
      { id: 'box-3', type: 'rectangle', x: 520, y: 40, width: 280, height: 320, label: { text: '右侧播放器' } },
    ],
  });

  const diff = analyzeSketchDiff(skeleton, evolved);
  assert.equal(diff.identical, false);
  assert.equal(diff.unchanged.length, 1);
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.removed[0].label, '旧推荐卡片');
  assert.equal(diff.added.length, 1);
  assert.equal(diff.added[0].label, '右侧播放器');
  assert.equal(diff.modified.length, 1);
  assert.ok(diff.modified[0].changeKinds.includes('label'));
  assert.ok(diff.modified[0].changeKinds.includes('moved'));
  assert.ok(diff.modified[0].changeKinds.includes('resized'));
  assert.equal(diff.modified[0].dx, 120);
  assert.match(diff.viewBox, /^-?\d+ -?\d+ \d+ \d+$/);

  // Empty & invalid scenes stay safe
  const emptyDiff = analyzeSketchDiff('', 'not-valid-json');
  assert.equal(emptyDiff.identical, true);
  assert.equal(emptyDiff.viewBox, '0 0 800 500');

  const readable = formatSketchReadableLines(evolved);
  assert.match(readable, /01 顶栏导航/);
  assert.match(readable, /右侧播放器/);
});

test('buildVersionTreeGraph anchors trunk on lane 0, curves parallel forks cleanly, handles cycles, and collapses micro-edit bursts', () => {
  const baseTs = Date.parse('2026-11-27T01:00:00.000Z');
  const at = (sec: number) => new Date(baseTs + sec * 1000).toISOString();

  const v1 = makeVersion({ id: 'v1', parentVersionId: null, createdAt: at(0), label: '初版首页' });
  const v2 = makeVersion({ id: 'v2', parentVersionId: 'v1', createdAt: at(30), label: '微调间距 1' });
  const v3 = makeVersion({ id: 'v3', parentVersionId: 'v2', createdAt: at(50), label: '微调间距 2' });
  const v4 = makeVersion({ id: 'v4', parentVersionId: 'v3', createdAt: at(70), label: '微调间距 3' });
  const v5 = makeVersion({
    id: 'v5',
    parentVersionId: 'v4',
    createdAt: at(90),
    label: '里程碑定稿',
    pinned: true,
    content: '<html><body><h1>Live</h1></body></html>',
  });
  const forkA = makeVersion({
    id: 'fork-a',
    parentVersionId: 'v1',
    branchName: '深色方案',
    createdAt: at(120),
    label: '深色方案尝试',
  });
  const forkB = makeVersion({
    id: 'fork-b',
    parentVersionId: 'v5',
    branchName: '极简导航',
    createdAt: at(140),
    label: '极简导航探索',
  });

  const graph = buildVersionTreeGraph([v1, v2, v3, v4, v5, forkA, forkB], {
    currentFiles: { 'index.html': '<html><body><h1>Live</h1></body></html>' },
    activeVersionByKey: { 'index.html': 'v5' },
    collapseMicroEdits: true,
  });

  // Trunk nodes (v5, burst(v4..v2), v1) MUST stay on lane 0; forks live on lanes >= 1 and curve into lane 0!
  const v5Row = graph.rows.find((r) => r.kind === 'version' && r.id === 'v5');
  const v1Row = graph.rows.find((r) => r.kind === 'version' && r.id === 'v1');
  const forkARow = graph.rows.find((r) => r.kind === 'version' && r.id === 'fork-a');
  const forkBRow = graph.rows.find((r) => r.kind === 'version' && r.id === 'fork-b');
  const burstRow = graph.rows.find((r) => r.kind === 'burst');

  assert.ok(v5Row && v5Row.kind === 'version');
  assert.ok(v1Row && v1Row.kind === 'version');
  assert.ok(forkARow && forkARow.kind === 'version');
  assert.ok(forkBRow && forkBRow.kind === 'version');
  assert.ok(burstRow && burstRow.kind === 'burst');

  assert.equal(v5Row.lane, 0, 'main trunk HEAD must anchor on lane 0');
  assert.equal(v1Row.lane, 0, 'main trunk root must anchor on lane 0');
  assert.ok(forkARow.lane >= 1, 'fork branch must separate from trunk lane 0');
  assert.ok(forkBRow.lane >= 1, 'second fork branch must separate from trunk lane 0');
  assert.ok(v5Row.incomingCurves.some((c) => c.toLane === 0), 'fork-b must curve smoothly into v5 on lane 0');
  assert.ok(v1Row.incomingCurves.some((c) => c.toLane === 0), 'fork-a must curve smoothly into v1 on lane 0');
  assert.equal(v5Row.meta.matchesLive, true);
  assert.equal(v5Row.meta.isHead, true);
  assert.equal(burstRow.versions.length, 3, 'v2/v3/v4 rapid micro-edits collapse into 1 burst without touching pinned v5 or fork point v1');

  // Expanding the burst restores every node cleanly
  const expanded = buildVersionTreeGraph([v1, v2, v3, v4, v5, forkA, forkB], {
    currentFiles: { 'index.html': '<html><body><h1>Live</h1></body></html>' },
    activeVersionByKey: { 'index.html': 'v5' },
    collapseMicroEdits: true,
    expandedBurstIds: new Set([burstRow.id]),
  });
  assert.equal(expanded.rows.filter((r) => r.kind === 'burst').length, 0);
  assert.equal(expanded.rows.length, 7);

  // Cycle & missing parent resilience (must never hang or throw)
  const cyclic = buildVersionTreeGraph([
    makeVersion({ id: 'cyc-a', parentVersionId: 'cyc-b' }),
    makeVersion({ id: 'cyc-b', parentVersionId: 'cyc-a' }),
    makeVersion({ id: 'self', parentVersionId: 'self' }),
    makeVersion({ id: 'orphan', parentVersionId: 'does-not-exist' }),
  ]);
  assert.equal(cyclic.rows.length, 4);

  // Timestamp formatter handles relative and invalid inputs
  const tsNow = formatVersionTimestamp(at(0), baseTs + 120_000);
  assert.equal(tsNow.relative, '2 分钟前');
  assert.equal(formatVersionTimestamp('not-a-date').relative, '刚刚');
});

test('Version lineage helpers, reparenting delete, and concurrent patch/Agent merge preserve user edits without resurrecting deleted snapshots', () => {
  const v1 = makeVersion({ id: 'v1', parentVersionId: null, branchName: 'main', label: '首版' });
  const v2 = makeVersion({ id: 'v2', parentVersionId: 'v1', branchName: '方案-2', label: '分支尝试' });
  const v3 = makeVersion({ id: 'v3', parentVersionId: 'v2', branchName: '方案-2', label: '继续迭代' });

  const proj = makeProject({
    versions: [v1, v2, v3],
    activeVersionByKey: { 'index.html': 'v2' },
  });

  // 1. Checked-out fork node resolves exact parent and inherits custom branch name
  assert.equal(resolveParentVersionId(proj, 'prototype_html', 'index.html'), 'v2');
  assert.equal(resolveActiveBranchName(proj, 'prototype_html', 'index.html', 'main'), '方案-2');

  // 2. Deleting middle node v2 reparents child v3 -> v1 and moves activeVersionByKey -> v1
  const { versions: afterDel, activeVersionByKey: afterActive } = removeVersionWithReparent(proj, 'v2');
  assert.deepEqual(
    afterDel.map((v) => [v.id, v.parentVersionId]),
    [
      ['v1', null],
      ['v3', 'v1'],
    ]
  );
  assert.equal(afterActive?.['index.html'], 'v1');

  // 3. computeProjectPatch + applyProjectPatch persists rename + pin + delete WITHOUT clobbering concurrent server Agent version!
  const renamedAndDeleted: ProjectRecord = {
    ...proj,
    versions: afterDel.map((v) =>
      v.id === 'v1' ? { ...v, label: '重命名首版', pinned: true, note: '评审基线' } : v
    ),
    activeVersionByKey: afterActive,
  };
  const clientPatch = computeProjectPatch(proj, renamedAndDeleted);
  assert.deepEqual(clientPatch.deletedVersionIds, ['v2']);

  // Meanwhile server already saved a new Agent version v-agent-4
  const serverLatest: ProjectRecord = {
    ...proj,
    versions: [
      v1,
      v2,
      v3,
      makeVersion({ id: 'v-agent-4', parentVersionId: 'v3', branchName: '方案-2', label: 'AI 并发更新' }),
    ],
  };

  const applied = applyProjectPatch(serverLatest, clientPatch);
  assert.equal('deletedVersionIds' in applied, false, 'transient deletedVersionIds must never leak onto ProjectRecord');
  assert.deepEqual(
    applied.versions.map((v) => v.id),
    ['v1', 'v3', 'v-agent-4'],
    'v2 stays deleted while concurrent server version v-agent-4 is preserved'
  );
  assert.equal(applied.versions[0].label, '重命名首版');
  assert.equal(applied.versions[0].pinned, true);
  assert.equal(applied.versions[0].note, '评审基线');
  assert.equal(applied.versions[1].parentVersionId, 'v1', 'reparented parentVersionId persists');

  // 4. mergeAgentResultIntoLatestProject with baseBeforeRun never resurrects mid-stream deleted v2,
  // preserves user rename, AND reparents v-agent-5 from deleted v2 -> surviving ancestor v1!
  const agentResult: ProjectRecord = {
    ...proj,
    versions: [
      v1,
      v2,
      v3,
      makeVersion({ id: 'v-agent-5', parentVersionId: 'v2', branchName: '方案-2', label: 'AI 产出' }),
    ],
    activeVersionByKey: { 'index.html': 'v-agent-5' },
  };
  const merged = mergeAgentResultIntoLatestProject(renamedAndDeleted, agentResult, 'prototype', proj);
  assert.deepEqual(
    merged.versions.map((v) => v.id),
    ['v1', 'v3', 'v-agent-5'],
    'Agent completion must append v-agent-5 without resurrecting user-deleted v2'
  );
  assert.equal(merged.versions[0].label, '重命名首版');
  assert.equal(merged.versions[2].parentVersionId, 'v1', 'Agent snapshot parented to mid-stream deleted v2 must reparent to surviving ancestor v1');
  assert.equal(merged.activeVersionByKey?.['index.html'], 'v-agent-5');

  // 5. Cross-artifact isolation: new screen or sketch never inherits unrelated index.html fork ancestry/branch
  assert.equal(resolveParentVersionId(proj, 'prototype_html', 'settings.html'), null);
  assert.equal(resolveActiveBranchName(proj, 'prototype_html', 'settings.html', 'main'), 'main');
  assert.equal(resolveParentVersionId(proj, 'excalidraw_scene', 'sketch.excalidraw.json'), null);
  assert.equal(resolveActiveBranchName(proj, 'excalidraw_scene', 'sketch.excalidraw.json', 'sketch'), 'sketch');

  // 6. applyProjectPatch reparents concurrent server versions whose parent was deleted AND preserves concurrent server activeVersionByKey for other artifacts
  const serverWithConcurrentChildAndSketch: ProjectRecord = {
    ...proj,
    versions: [
      v1,
      v2,
      v3,
      makeVersion({ id: 'v-agent-child-of-v2', parentVersionId: 'v2', branchName: '方案-2', label: '基于 v2 的并发产出' }),
      makeVersion({ id: 'v-sketch-1', parentVersionId: null, branchName: 'sketch', stage: 'sketch', kind: 'excalidraw_scene', filePath: 'sketch.excalidraw.json', label: '并发草图' }),
    ],
    activeVersionByKey: { 'index.html': 'v2', sketch: 'v-sketch-1' },
  };
  const appliedConcurrent = applyProjectPatch(serverWithConcurrentChildAndSketch, clientPatch);
  const childVer = appliedConcurrent.versions.find((v) => v.id === 'v-agent-child-of-v2');
  assert.equal(childVer?.parentVersionId, 'v1', 'concurrent server version parented to deleted v2 must reparent to v1');
  assert.equal(appliedConcurrent.activeVersionByKey?.sketch, 'v-sketch-1', 'concurrent server activeVersionByKey for sketch must survive client index.html patch');
  assert.equal(appliedConcurrent.activeVersionByKey?.['index.html'], 'v1');

  // 7. Clearing a note persists cleanly across computeProjectPatch + applyProjectPatch
  const clearedNoteProj: ProjectRecord = {
    ...renamedAndDeleted,
    versions: renamedAndDeleted.versions.map((v) => {
      if (v.id !== 'v1') return v;
      const copy = { ...v };
      delete copy.note;
      return copy;
    }),
  };
  const clearNotePatch = computeProjectPatch(renamedAndDeleted, clearedNoteProj);
  const afterClear = applyProjectPatch(renamedAndDeleted, JSON.parse(JSON.stringify(clearNotePatch)));
  assert.equal(afterClear.versions.find((v) => v.id === 'v1')?.note, undefined);
});

test('Regression guards: large-file Patience diff, inline palette & :root isolation, sketch text hydration, >8 tree lanes, and preview CSS cascade', () => {
  // 1. Large file (>1600 lines) with 120-line insertion near top + footer edit must NOT cascade false diffs
  const bigBase = Array.from({ length: 1800 }, (_, i) => `  <div class="row-${i}">Item ${i}</div>`);
  const bigNext = [
    ...bigBase.slice(0, 50),
    ...Array.from({ length: 120 }, (_, i) => `  <section class="new-${i}">Added ${i}</section>`),
    ...bigBase.slice(50, 1750),
    '  <footer>Updated Footer</footer>',
    ...bigBase.slice(1751),
  ];
  const bigDiff = computeLineDiff(bigBase.join('\n'), bigNext.join('\n'));
  assert.equal(bigDiff.addedCount, 121);
  assert.equal(bigDiff.removedCount, 1);
  assert.equal(bigDiff.unchangedCount, 1799);

  // 2. analyzePrototypeDiff detects inline style colors, ignores trailing dark-mode :root overrides, and matches unsliced counts
  const htmlA = `<html><head><style>
    :root { --bg: #ffffff; --accent: #181715 }
  </style></head><body><button style="background:#181715;color:#ffffff">提交</button></body></html>`;
  const htmlB = `<html><head><style>
    :root { --bg: #ffffff; --accent: #181715 }
    @media (prefers-color-scheme: dark) { :root { --bg: #111111; } }
  </style></head><body><button style="background:#b84a27;color:#ffffff">提交</button></body></html>`;
  const pDiff = analyzePrototypeDiff(htmlA, htmlB);
  assert.equal(pDiff.tokens.totalChanges, 0, 'dark-mode @media override must not falsely clobber base :root --bg');
  assert.ok(pDiff.palette.added.includes('#b84a27'), 'inline Manual Edit style color must be detected in palette diff');

  // 3. analyzeSketchDiff ignores Excalidraw text box hydration width/height drift and extracts >200 raw hydrated elements
  const rawTextSketch = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 't1', type: 'text', x: 40, y: 40, width: 80, height: 18, text: '需求流转看板' },
      { id: 'r1', type: 'rectangle', x: 40, y: 100, width: 200, height: 100, label: { text: '列表' } },
    ],
  });
  const hydratedTextSketch = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 't1', type: 'text', x: 40, y: 40, width: 200, height: 38, text: '需求流转看板', originalText: '需求流转看板' },
      { id: 'r1', type: 'rectangle', x: 40, y: 100, width: 200, height: 100 },
      { id: 'bt1', type: 'text', containerId: 'r1', x: 60, y: 120, text: '列表', originalText: '列表' },
      { id: 'r2', type: 'rectangle', x: 300, y: 100, width: 120, height: 80, label: { text: '新增卡' } },
    ],
  });
  const sDiff = analyzeSketchDiff(rawTextSketch, hydratedTextSketch);
  assert.equal(sDiff.modified.length, 0, 'hydrated text width/height drift must NOT be reported as resized');
  assert.equal(sDiff.added.length, 1);

  const manyElements: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 120; i += 1) {
    manyElements.push({ id: `box-${i}`, type: 'rectangle', x: i * 10, y: 20, width: 80, height: 40 });
    manyElements.push({ id: `txt-${i}`, type: 'text', containerId: `box-${i}`, x: i * 10 + 4, y: 30, text: `框 ${i}` });
  }
  const bigSketchDiff = analyzeSketchDiff(JSON.stringify({ elements: manyElements }), JSON.stringify({ elements: manyElements }));
  assert.equal(bigSketchDiff.afterCount, 120, 'bound texts must be filtered BEFORE shape count cap');

  // 4. buildVersionTreeGraph never returns maxLanes smaller than any allocated row lane (>8 concurrent active lanes)
  const trunkNodes = Array.from({ length: 10 }, (_, i) =>
    makeVersion({
      id: `t-${i}`,
      parentVersionId: i === 0 ? null : `t-${i - 1}`,
      branchName: 'main',
    })
  );
  const forks = Array.from({ length: 10 }, (_, i) =>
    makeVersion({ id: `f-${i}`, parentVersionId: `t-${i}`, branchName: `方案-${i + 2}` })
  );
  const wideGraph = buildVersionTreeGraph([...trunkNodes, ...forks]);
  assert.ok(wideGraph.maxLanes >= 10, `expected maxLanes >= 10, got ${wideGraph.maxLanes}`);
  for (const row of wideGraph.rows) {
    assert.ok(row.lane < wideGraph.maxLanes, `row ${row.id} lane ${row.lane} must be < maxLanes ${wideGraph.maxLanes}`);
  }

  // 5. buildVersionPreviewSrcDoc prepends base tokens BEFORE snapshot <style>, strips <base>/<meta refresh>, and only appends explicit user tweaks
  const snapHtml =
    '<!doctype html><html><head><base href="/"><meta http-equiv="refresh" content="0;url=/"><style>:root { --bg: #121212; --accent: #1ed760; --radius: 12px; }</style></head><body><h1>Dark</h1></body></html>';
  const defaultPreview = buildVersionPreviewSrcDoc(
    snapHtml,
    ':root { --bg: #faf9f5; --accent: #c96442; }',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'before'
  );
  assert.equal(/<base\b/i.test(defaultPreview), false, 'must strip <base> tags');
  assert.equal(/http-equiv\s*=\s*["']?refresh/i.test(defaultPreview), false, 'must strip meta refresh tags');
  assert.ok(
    defaultPreview.indexOf('id="hidesign-version-tokens"') < defaultPreview.indexOf('--accent: #1ed760'),
    'base design system tokens must precede snapshot <style> so historical palette/radius diffs stay visually faithful'
  );
  assert.equal(
    defaultPreview.includes('id="hidesign-version-tweaks"'),
    false,
    'default uncustomized tweaks must NOT append trailing --radius/--ink overrides'
  );
  assert.match(defaultPreview, /listScrollableContainers/);
  assert.match(defaultPreview, /HIDESIGN_VDIFF_RESET_SCROLL/);

  const tweakedPreview = buildVersionPreviewSrcDoc(
    snapHtml,
    ':root { --bg: #faf9f5; }',
    { densityScale: 1, fontMood: 'editorial', darkMode: true, accentColor: '#ff5500' },
    'after'
  );
  assert.ok(
    tweakedPreview.indexOf('--accent: #1ed760') < tweakedPreview.indexOf('id="hidesign-version-tweaks"'),
    'explicit user tweaks must apply AFTER snapshot <style>'
  );
});

test('buildVersionPreviewSrcDoc and Version Studio UI contracts obey HiDesign craft & security invariants', async () => {
  const doc = buildVersionPreviewSrcDoc(
    '<!doctype html><html><head><title>T</title></head><body><h1>预览</h1></body></html>',
    ':root { --accent: #b84a27; }',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'before'
  );
  assert.match(doc, /id="hidesign-version-tokens"/);
  assert.match(doc, /--accent: #b84a27/);
  assert.match(doc, /HIDESIGN_VDIFF_SCROLL/);
  assert.equal(buildVersionPreviewSrcDoc('', '', { densityScale: 1, fontMood: 'design-system', darkMode: false }, 'a'), '');

  const repoRoot = path.resolve(process.cwd());
  const modalSrc = await fs.readFile(
    path.join(repoRoot, 'apps/web/src/components/od/VersionTreeModal.tsx'),
    'utf8'
  );
  const stageSrc = await fs.readFile(
    path.join(repoRoot, 'apps/web/src/components/od/VersionVisualStage.tsx'),
    'utf8'
  );
  const diffSrc = await fs.readFile(
    path.join(repoRoot, 'packages/shared/src/versionDiff.ts'),
    'utf8'
  );

  assert.match(modalSrc, /data-hidesign-fullscreen-overlay="versions"/);
  assert.equal(/\bSparkles\b/.test(modalSrc), false);
  assert.equal(/\bSparkles\b/.test(stageSrc), false);
  assert.equal(/\(\?<=/.test(diffSrc), false, 'versionDiff.ts must stay Safari-safe (no ES2018 lookbehind)');
});

test('computeScaledViewportMetrics caps desktop virtualH sensibly in side-by-side mode and clamps tablet/mobile safely', () => {
  // Real 1440x900 side-by-side pane (~496x630): desktop virtualH caps at 960px (4:3 monitor ceiling)
  // so 100vh layouts are never stretched into distorted 1465px+ vertical skyscrapers!
  const splitDesktop = computeScaledViewportMetrics('desktop', 496, 630);
  assert.equal(splitDesktop.virtualW, 1280);
  assert.equal(splitDesktop.virtualH, 960);
  assert.equal(splitDesktop.renderedW, 496);
  assert.ok(splitDesktop.renderedH > 350 && splitDesktop.renderedH <= 630);

  // Full-width desktop preview/curtain (~972x610) still fills 100% of stage height!
  const fullDesktop = computeScaledViewportMetrics('desktop', 972, 610);
  assert.equal(fullDesktop.renderedW, 972);
  assert.equal(fullDesktop.renderedH, 610);

  // Short ultra-wide viewport must never overflow container height
  const shortDesktop = computeScaledViewportMetrics('desktop', 1400, 480);
  assert.ok(shortDesktop.renderedW <= 1400);
  assert.ok(shortDesktop.renderedH <= 480);

  // Tablet & mobile maintain exact device aspect ratios within container bounds
  const tablet = computeScaledViewportMetrics('tablet', 500, 620, { devicePad: 24 });
  assert.equal(tablet.virtualW, 768);
  assert.equal(tablet.virtualH, 1024);
  assert.ok(tablet.renderedW <= 476 && tablet.renderedH <= 596);

  const mobile = computeScaledViewportMetrics('mobile', 500, 620, { devicePad: 24 });
  assert.equal(mobile.virtualW, 390);
  assert.equal(mobile.virtualH, 844);
  assert.ok(mobile.renderedW <= 476 && mobile.renderedH <= 596);

  // Degenerate/tiny container measurements stay finite and non-negative
  const tiny = computeScaledViewportMetrics('desktop', 0, 0);
  assert.ok(Number.isFinite(tiny.scale) && tiny.scale > 0);
  assert.ok(tiny.renderedW > 0 && tiny.renderedH > 0);
});

test('findSmartPredecessorVersion skips identical fork/backup ancestors, respects sketch hydration parity, and guards cycles', () => {
  const html1 = '<html><body><h1>V1</h1></body></html>';
  const html2 = '<html><body><h1>V2</h1></body></html>';
  const v1 = makeVersion({ id: 'v1', parentVersionId: null, content: html1, label: 'V1' });
  const v2 = makeVersion({ id: 'v2', parentVersionId: 'v1', content: html2, label: 'V2' });
  const bak = makeVersion({ id: 'bak', parentVersionId: 'v2', branchName: 'backup', content: html2, label: '自动备份' });
  const fork = makeVersion({ id: 'fork', parentVersionId: 'bak', branchName: '方案-2', content: html2, label: '新分支' });
  const otherPage = makeVersion({
    id: 'other',
    parentVersionId: 'v2',
    filePath: 'settings.html',
    content: '<html><body><h1>Other</h1></body></html>',
  });

  // Walks past identical backup & identical v2 directly to differing v1
  const smart = findSmartPredecessorVersion(fork, [v1, v2, otherPage, bak, fork]);
  assert.equal(smart?.id, 'v1');

  // If ALL ancestors are identical, falls back cleanly to immediate parent (not null)
  const cloneA = makeVersion({ id: 'c1', parentVersionId: null, content: html1 });
  const cloneB = makeVersion({ id: 'c2', parentVersionId: 'c1', content: html1 });
  const cloneFork = makeVersion({ id: 'c3', parentVersionId: 'c2', branchName: '方案-2', content: html1 });
  assert.equal(findSmartPredecessorVersion(cloneFork, [cloneA, cloneB, cloneFork])?.id, 'c2');

  // Sketch skeleton vs hydrated identical parity is skipped to find real prior sketch change
  const sketchOld = JSON.stringify({
    elements: [{ id: 'r1', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, label: { text: '旧草图' } }],
  });
  const sketchSkeleton = JSON.stringify({
    elements: [{ id: 'r1', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, label: { text: '新草图' } }],
  });
  const sketchHydrated = JSON.stringify({
    elements: [
      { id: 'r1', type: 'rectangle', x: 0, y: 0, width: 100, height: 60 },
      { id: 't1', type: 'text', containerId: 'r1', x: 10, y: 20, text: '新草图', originalText: '新草图' },
    ],
  });
  const s0 = makeVersion({ id: 's0', kind: 'excalidraw_scene', stage: 'sketch', filePath: 'sketch.excalidraw.json', content: sketchOld });
  const s1 = makeVersion({ id: 's1', parentVersionId: 's0', kind: 'excalidraw_scene', stage: 'sketch', filePath: 'sketch.excalidraw.json', content: sketchSkeleton });
  const s2 = makeVersion({ id: 's2', parentVersionId: 's1', branchName: '草图分支', kind: 'excalidraw_scene', stage: 'sketch', filePath: 'sketch.excalidraw.json', content: sketchHydrated });
  assert.equal(findSmartPredecessorVersion(s2, [s0, s1, s2])?.id, 's0');

  // Cycle safety
  const cycA = makeVersion({ id: 'ca', parentVersionId: 'cb', content: html1 });
  const cycB = makeVersion({ id: 'cb', parentVersionId: 'ca', content: html1 });
  assert.equal(findSmartPredecessorVersion(cycA, [cycA, cycB])?.id, 'cb');
});

test('analyzePrototypeDiff deduplicates craft findings by rule id into craft.updated without contradictory fixed+introduced', () => {
  const makeHexDoc = (hexCount: number) => {
    const rules = Array.from({ length: hexCount }, (_, i) => {
      const hex = `#${(0x203040 + i * 0x050709).toString(16).padStart(6, '0')}`;
      return `.c-${i} { color: ${hex}; }`;
    }).join('\n');
    return `<!doctype html><html lang="zh-CN"><head><style>${rules}</style></head><body><main><h1>页面</h1></main></body></html>`;
  };

  const doc14 = makeHexDoc(14);
  const doc18 = makeHexDoc(18);
  const docClean = makeHexDoc(2);

  // Same rule `raw-hex-sprawl` changes from 14 -> 18: MUST appear ONLY in `updated`, never in BOTH `fixed` & `introduced`
  const metricDelta = analyzePrototypeDiff(doc14, doc18);
  assert.equal(metricDelta.craft.fixed.some((f) => f.id === 'raw-hex-sprawl'), false);
  assert.equal(metricDelta.craft.introduced.some((f) => f.id === 'raw-hex-sprawl'), false);
  const hexUpdate = metricDelta.craft.updated.find((u) => u.id === 'raw-hex-sprawl');
  assert.ok(hexUpdate, 'raw-hex-sprawl count change must be captured in craft.updated');
  assert.equal(hexUpdate.beforeMetric, 14);
  assert.equal(hexUpdate.afterMetric, 18);

  // Same count/message produces no bogus delta
  const sameMetric = analyzePrototypeDiff(doc14, doc14);
  assert.equal(sameMetric.craft.updated.length, 0);
  assert.equal(sameMetric.craft.fixed.length, 0);
  assert.equal(sameMetric.craft.introduced.length, 0);

  // Fully eliminating `raw-hex-sprawl` reports it strictly in `fixed`
  const resolved = analyzePrototypeDiff(doc18, docClean);
  assert.ok(resolved.craft.fixed.some((f) => f.id === 'raw-hex-sprawl'));
  assert.equal(resolved.craft.updated.some((u) => u.id === 'raw-hex-sprawl'), false);
  assert.equal(resolved.craft.introduced.some((f) => f.id === 'raw-hex-sprawl'), false);
});

test('computeInlineTokenDiff highlights exact changed tokens and skips empty, identical, and unrelated lines', () => {
  const cssInline = computeInlineTokenDiff('  --accent: #6366f1;', '  --accent: #b84a27;');
  assert.ok(cssInline);
  assert.deepEqual(
    cssInline.before.filter((s) => s.changed).map((s) => s.text),
    ['#6366f1']
  );
  assert.deepEqual(
    cssInline.after.filter((s) => s.changed).map((s) => s.text),
    ['#b84a27']
  );

  const htmlInline = computeInlineTokenDiff(
    '  <button class="btn primary">立即试听</button>',
    '  <button class="btn accent">开始试听</button>'
  );
  assert.ok(htmlInline);
  assert.deepEqual(
    htmlInline.before.filter((s) => s.changed).map((s) => s.text),
    ['primary', '立即']
  );
  assert.deepEqual(
    htmlInline.after.filter((s) => s.changed).map((s) => s.text),
    ['accent', '开始']
  );

  // Identical, empty, or completely unrelated lines return null
  assert.equal(computeInlineTokenDiff('same line', 'same line'), null);
  assert.equal(computeInlineTokenDiff('', 'non-empty'), null);
  assert.equal(
    computeInlineTokenDiff(
      '<header class="top-nav">Navigation Bar</header>',
      'const metrics = fetchTelemetry({ timeout: 5000 });'
    ),
    null
  );

  // Huge minified line terminates cleanly via middle-span fallback
  const bigA = 'const prefix = "' + 'a '.repeat(220) + '"; const tail = 1;';
  const bigB = 'const prefix = "' + 'b '.repeat(220) + '"; const tail = 1;';
  const bigRes = computeInlineTokenDiff(bigA, bigB);
  assert.ok(bigRes === null || (bigRes.before.length > 0 && bigRes.after.length > 0));
});

test('sortSketchItemsLabeledFirst and getActiveCustomBranchName enforce summary priority and header branch awareness', () => {
  const items: NormalizedSketchItem[] = [
    { key: '1', id: '1', kind: 'rect', x: 0, y: 0, w: 80, h: 40, label: '', stroke: '#000', fill: 'none' },
    { key: '2', id: '2', kind: 'rect', x: 0, y: 0, w: 80, h: 40, label: '   ', stroke: '#000', fill: 'none' },
    { key: '3', id: '3', kind: 'rect', x: 0, y: 0, w: 80, h: 40, label: '顶部导航', stroke: '#000', fill: 'none' },
    { key: '4', id: '4', kind: 'line', x: 0, y: 0, w: 80, h: 0, label: '', stroke: '#000', fill: 'none' },
    { key: '5', id: '5', kind: 'text', x: 0, y: 0, w: 80, h: 20, label: '核心列表', stroke: '#000', fill: 'none' },
  ];
  const sorted = sortSketchItemsLabeledFirst(items);
  assert.deepEqual(
    sorted.map((s) => s.key),
    ['3', '5', '1', '2', '4'],
    'labeled elements must sort stably ahead of unnamed primitives'
  );

  const vMain = makeVersion({ id: 'vm', branchName: 'main', filePath: 'index.html' });
  const vFork = makeVersion({ id: 'vf', parentVersionId: 'vm', branchName: '深色方案', filePath: 'index.html' });
  const vSketch = makeVersion({
    id: 'vs',
    branchName: '极简草图',
    stage: 'sketch',
    kind: 'excalidraw_scene',
    filePath: 'sketch.excalidraw.json',
  });
  const proj = makeProject({
    versions: [vMain, vFork, vSketch],
    activeVersionByKey: { 'index.html': 'vf', sketch: 'vs' },
  });

  assert.equal(getActiveCustomBranchName(proj, 'prototype', 'index.html'), '深色方案');
  assert.equal(getActiveCustomBranchName(proj, 'prototype', 'settings.html'), null);
  assert.equal(getActiveCustomBranchName(proj, 'sketch', 'index.html'), '极简草图');
  assert.equal(getActiveCustomBranchName(proj, 'idea', 'index.html'), null);

  const onTrunk = makeProject({
    versions: [vMain, vFork],
    activeVersionByKey: { 'index.html': 'vm' },
  });
  assert.equal(getActiveCustomBranchName(onTrunk, 'prototype', 'index.html'), null);
});

test('Round 2 data-integrity and UI studio contracts (orchestrator fallback, fork/restore, curtain parity, zoom, unsaved banner, branch badge)', async () => {
  const repoRoot = path.resolve(process.cwd());
  const [orchSrc, appSrc, modalSrc, stageSrc, workspaceSrc] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'packages/agent-core/src/orchestrator.ts'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/VersionTreeModal.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/VersionVisualStage.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
  ]);

  // 1. orchestrator.ts HTML fallback write path uses resolveParentVersionId, resolveActiveBranchName, random suffix, activeVersionByKey, and project_update emit
  const fallbackSection = orchSrc.slice(orchSrc.indexOf('const rawHtml = extractHtmlBlock(fullText);'));
  const fallbackBlock = fallbackSection.slice(0, fallbackSection.indexOf('actionsTaken.push(`更新 ${activeFilePath}`);') + 120);
  assert.match(fallbackBlock, /resolveParentVersionId\(next, 'prototype_html', activeFilePath\)/);
  assert.match(fallbackBlock, /resolveActiveBranchName\(next, 'prototype_html', activeFilePath, 'main'\)/);
  assert.match(fallbackBlock, /Math\.random\(\)\.toString\(36\)/);
  assert.match(fallbackBlock, /next\.activeVersionByKey\s*=/);
  assert.match(fallbackBlock, /emit\(\{ type: 'project_update', project: next \}\)/);
  assert.equal(/branchName:\s*'main'/.test(fallbackBlock), false, 'fallback path must never hardcode branchName: main');

  // 2. OpenDesignApp.tsx omits parent note on fork, falls back to resolveParentVersionId on restore, and distinguishes branch checkout toast
  assert.match(appSrc, /note:\s*_omittedParentNote/);
  assert.match(appSrc, /已切换至分支「\$\{getBranchDisplayLabel\(ver\.branchName\)\}」/);
  assert.match(appSrc, /resolveParentVersionId\(latest, 'prototype_html', ver\.filePath\)/);
  assert.match(appSrc, /resolveParentVersionId\(latest, 'excalidraw_scene', 'sketch\.excalidraw\.json'\)/);

  // 3. VersionTreeModal.tsx: burst timestamp range, specific unsaved artifact banner, smart predecessor, filter auto-select, tightened toolbar, legacy head fallback
  assert.match(modalSrc, /\$\{oldestTs\.relative\} ~ \$\{newestTs\.relative\}/);
  assert.match(modalSrc, /草图画布有尚未归档的新改动/);
  assert.match(modalSrc, /openCreatePopover\(primaryUnsavedKey \|\| undefined\)/);
  assert.match(modalSrc, /findSmartPredecessorVersion\(/);
  assert.match(modalSrc, /resolveParentVersionId\(/);
  assert.match(modalSrc, /filteredVisibleVersions/);
  assert.match(modalSrc, /data-version-compare-toolbar="true"/);

  // 4. VersionVisualStage.tsx: Curtain non-occluding header & footer, SketchCurtainBoard parity, Spacebar & right-click guards, clean transparentBg crossfade, SketchZoomControls, swatch contrast, expand-all, inline diff
  assert.match(stageSrc, /data-curtain-header-strip="true"/);
  assert.match(stageSrc, /data-curtain-control-footer="true"/);
  assert.match(stageSrc, /data-curtain-layer-badge="before"/);
  assert.match(stageSrc, /shouldIgnoreFlashSpaceKey/);
  assert.match(stageSrc, /e\.pointerType === 'mouse' && e\.button !== 0/);
  assert.match(stageSrc, /transparentBg/);
  assert.match(stageSrc, /sketchScrollRafRef/);
  assert.match(stageSrc, /data-sketch-zoom-controls="true"/);
  assert.match(stageSrc, /aria-label=\{subMode === 'curtain' \? '草图卷帘对比滑块位置'/);
  assert.match(stageSrc, /onPointerCancel=\{handlePointerUp\}/);
  assert.match(stageSrc, /border-black\/25/);
  assert.match(stageSrc, /展开全部/);
  assert.match(stageSrc, /data-inline-diff=\{kind\}/);

  // 5. ProjectRightWorkspace.tsx: active custom branch indicator on top-bar 版本 button
  assert.match(workspaceSrc, /getActiveCustomBranchName\(/);
  assert.match(workspaceSrc, /data-active-custom-branch=\{activeCustomBranch \|\| undefined\}/);
});

test('Round 2 review regressions: decimal craft metrics, active-head backup dedup, and legacy fork branch checkout consistency', () => {
  // 1. Decimal & signed craft metrics (cjk-tight-display-leading 1.05 -> 1.1, cjk-negative-tracking -0.04 -> -0.02) must parse cleanly without splitting on '.'
  const makeCjkTypoDoc = (lh: string, ls: string) =>
    `<!doctype html><html lang="zh-CN"><head><style>h1 { font-size: 36px; line-height: ${lh}; letter-spacing: ${ls}; }</style></head><body><main><h1>中文主标题排版检验</h1></main></body></html>`;
  const typoDiff = analyzePrototypeDiff(
    makeCjkTypoDoc('1.05', '-0.04em'),
    makeCjkTypoDoc('1.1', '-0.02em')
  );
  const lhUpd = typoDiff.craft.updated.find((u) => u.id === 'cjk-tight-display-leading');
  assert.ok(lhUpd, 'cjk-tight-display-leading decimal change should land in craft.updated');
  assert.equal(lhUpd.beforeMetric, 1.05);
  assert.equal(lhUpd.afterMetric, 1.1);
  assert.equal(typoDiff.craft.fixed.some((f) => f.id === 'cjk-tight-display-leading'), false);
  assert.equal(typoDiff.craft.introduced.some((f) => f.id === 'cjk-tight-display-leading'), false);

  const trackUpd = typoDiff.craft.updated.find((u) => u.id === 'cjk-negative-tracking');
  assert.ok(trackUpd, 'cjk-negative-tracking signed decimal change should land in craft.updated');
  assert.equal(trackUpd.beforeMetric, -0.04);
  assert.equal(trackUpd.afterMetric, -0.02);

  // 2. ensureSnapshotBeforeOverwrite checks checked-out active head so switching between saved snapshots never creates bogus duplicate backups
  const htmlA = '<!doctype html><html><body><h1>版本 A</h1></body></html>';
  const htmlB = '<!doctype html><html><body><h1>版本 B</h1></body></html>';
  const htmlDirty = '<!doctype html><html><body><h1>未保存改动</h1></body></html>';
  const vA = makeVersion({ id: 'va', branchName: 'main', content: htmlA });
  const vB = makeVersion({ id: 'vb', parentVersionId: 'va', branchName: '方案-2', content: htmlB });

  const checkedOutA = makeProject({
    files: { 'index.html': htmlA },
    versions: [vA, vB],
    activeVersionByKey: { 'index.html': 'va' },
  });
  const afterNoOpBackup = ensureSnapshotBeforeOverwrite(checkedOutA, {
    kind: 'prototype_html',
    filePath: 'index.html',
  });
  assert.equal(
    afterNoOpBackup.length,
    2,
    'live content matching checked-out active head vA must not spawn a redundant backup even when latest version is vB'
  );

  // Unsaved live edits diverging from both active head vA and latest vB MUST still be backed up onto vA
  const dirtyProject = makeProject({
    files: { 'index.html': htmlDirty },
    versions: [vA, vB],
    activeVersionByKey: { 'index.html': 'va' },
  });
  const afterDirtyBackup = ensureSnapshotBeforeOverwrite(dirtyProject, {
    kind: 'prototype_html',
    filePath: 'index.html',
  });
  assert.equal(afterDirtyBackup.length, 3);
  assert.equal(afterDirtyBackup[2].parentVersionId, 'va');
  assert.equal(afterDirtyBackup[2].branchName, 'backup');

  // Same active-head check for Sketch snapshots
  const skA = JSON.stringify({
    elements: [{ id: 'a1', type: 'rectangle', x: 0, y: 0, width: 100, height: 60, label: { text: '草图 A' } }],
  });
  const skB = JSON.stringify({
    elements: [{ id: 'b1', type: 'rectangle', x: 0, y: 0, width: 140, height: 80, label: { text: '草图 B' } }],
  });
  const vsA = makeVersion({
    id: 'vsa',
    kind: 'excalidraw_scene',
    stage: 'sketch',
    filePath: 'sketch.excalidraw.json',
    branchName: 'sketch',
    content: skA,
  });
  const vsB = makeVersion({
    id: 'vsb',
    parentVersionId: 'vsa',
    kind: 'excalidraw_scene',
    stage: 'sketch',
    filePath: 'sketch.excalidraw.json',
    branchName: '方案-草图',
    content: skB,
  });
  const checkedOutSketchA = makeProject({
    sketchSceneJson: skA,
    versions: [vsA, vsB],
    activeVersionByKey: { sketch: 'vsa' },
  });
  assert.equal(
    ensureSnapshotBeforeOverwrite(checkedOutSketchA, { kind: 'excalidraw_scene' }).length,
    2,
    'live sketch matching checked-out head vsA must not create duplicate backup'
  );

  // 3. Legacy project (activeVersionByKey: undefined) with latest version on custom fork resolves head consistently across getActiveCustomBranchName & resolveParentVersionId
  const vMainSame = makeVersion({ id: 'v-main', branchName: 'main', content: htmlA });
  const vForkSame = makeVersion({
    id: 'v-fork',
    parentVersionId: 'v-main',
    branchName: '  fork-24p  ',
    content: htmlA,
  });
  const legacyProj = makeProject({
    files: { 'index.html': htmlA },
    versions: [vMainSame, vForkSame],
    activeVersionByKey: undefined,
  });
  assert.equal(resolveParentVersionId(legacyProj, 'prototype_html', 'index.html'), 'v-fork');
  assert.equal(resolveActiveBranchName(legacyProj, 'prototype_html', 'index.html', 'main'), 'fork-24p');
  assert.equal(getActiveCustomBranchName(legacyProj, 'prototype', 'index.html'), 'fork-24p');
});

test('normalizeWheelDelta handles pixel, line, page deltaModes, scale compensation, and invalid inputs', () => {
  // Pixel mode (trackpad / modern wheel)
  assert.equal(normalizeWheelDelta(20, 0, 844, 1), 20);
  assert.equal(normalizeWheelDelta(20, 0, 844, 0.5), 40);
  assert.equal(normalizeWheelDelta(-15, 0, 844, 0.5), -30);

  // Scale floor clamp (0.25) avoids runaway scroll jumps in ultra-narrow panes
  assert.equal(normalizeWheelDelta(10, 0, 844, 0.1), 40);
  assert.equal(normalizeWheelDelta(10, 0, 844, 0), 10);

  // Line mode (DOM_DELTA_LINE = 1, e.g. Windows / Firefox mouse notch = 3 lines)
  assert.equal(normalizeWheelDelta(3, 1, 844, 1), 96);
  assert.equal(normalizeWheelDelta(-3, 1, 844, 0.5), -192);

  // Page mode (DOM_DELTA_PAGE = 2)
  assert.equal(normalizeWheelDelta(1, 2, 800, 1), 680);
  assert.equal(normalizeWheelDelta(-1, 2, 100, 1), -120);

  // Edge cases: zero, NaN, Infinity
  assert.equal(normalizeWheelDelta(0, 0, 844, 1), 0);
  assert.equal(normalizeWheelDelta(Number.NaN, 0, 844, 1), 0);
  assert.equal(normalizeWheelDelta(Number.POSITIVE_INFINITY, 1, 844, 1), 0);
});

test('Version Studio scroll-sync bridge bypasses CSS scroll-behavior:smooth, handles last-tag injection, and maintains zero-reload stage contracts', async () => {
  // 1. Prototype with html{scroll-behavior:smooth} and a literal "</body>" inside an inline <script>
  const trickyHtml = `<!doctype html>
<html>
<head>
  <style>html { scroll-behavior: smooth; } body { margin: 0; }</style>
</head>
<body>
  <main><h1>街声杂志</h1></main>
  <script>const tpl = "<html></head><body>demo</body></html>"; console.log(tpl);</script>
</body>
</html>`;
  const srcDoc = buildVersionPreviewSrcDoc(
    trickyHtml,
    ':root { --bg: #121212; }',
    { densityScale: 1, fontMood: 'design-system', darkMode: false, accentColor: '#22c55e' },
    'before'
  );

  // Injection MUST target first </head> (for tweaks) and final </body> (for shim), never string literals inside <script>
  const scriptLiteralIdx = srcDoc.indexOf('const tpl = "<html></head><body>demo</body></html>";');
  const tweaksIdx = srcDoc.indexOf('id="hidesign-version-tweaks"');
  const shimIdx = srcDoc.indexOf('data-hidesign-vdiff-shim');
  assert.ok(scriptLiteralIdx > 0, 'original inline script string literal must remain intact');
  assert.ok(tweaksIdx > 0 && tweaksIdx < scriptLiteralIdx, 'tweaks style must inject in <head>, before <body>/<script>');
  assert.ok(shimIdx > scriptLiteralIdx, 'sync shim must be injected AFTER prototype inline script, before final </body>');

  // Instant scroll immunity + cached scrollables + direct interaction leadership + viewport overflow propagation
  assert.match(srcDoc, /function setScrollInstant\(/);
  assert.match(srcDoc, /behavior:\s*'instant'/);
  assert.match(srcDoc, /function isViewportOverflowHidden\(/);
  assert.match(srcDoc, /HIDESIGN_VDIFF_INTERACT/);
  assert.match(srcDoc, /HIDESIGN_VDIFF_METRICS/);
  assert.match(srcDoc, /HIDESIGN_VDIFF_WHEEL_RESULT/);
  assert.match(srcDoc, /HIDESIGN_VDIFF_QUERY_METRICS/);
  assert.equal(/requestAnimationFrame\(flushScroll\)/.test(srcDoc), false, 'scroll reporting must not incur artificial rAF frame lag');

  // 2. Stage & Modal performance/UX contracts
  const repoRoot = path.resolve(process.cwd());
  const [stageSrc, modalSrc] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/VersionVisualStage.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/VersionTreeModal.tsx'), 'utf8'),
  ]);

  // Unified zero-reload dual-iframe stage for split <-> slider
  assert.match(stageSrc, /data-prototype-compare-stage=\{mode\}/);
  assert.match(stageSrc, /data-curtain-scroll-rail="true"/);
  assert.match(stageSrc, /applySplitPctDirect/);
  assert.match(stageSrc, /addEventListener\('wheel', onNativeWheel, \{ passive: false \}\)/);
  assert.match(stageSrc, /normalizeWheelDelta\(/);
  assert.match(stageSrc, /SketchSpatialOverlaySvg/);
  assert.match(stageSrc, /precomputedSketchDiff/);

  // Modal skips heavy tree graph build while closed, defers search query, memoizes rail cells
  assert.match(modalSrc, /EMPTY_VERSION_GRAPH/);
  assert.match(modalSrc, /useDeferredValue\(searchQuery\)/);
  assert.match(modalSrc, /const TreeRailCell:[\s\S]*?React\.memo\(/);

  // 3. buildVersionTreeGraph cached sketch metadata returns deterministic results across repeated queries
  const sk1 = JSON.stringify({
    elements: [
      { id: 'r1', type: 'rectangle', x: 10, y: 10, width: 120, height: 60, label: { text: '导航栏' } },
      { id: 'r2', type: 'rectangle', x: 10, y: 90, width: 120, height: 180, label: { text: '内容区' } },
    ],
  });
  const skVer = makeVersion({
    id: 'sk-cache-1',
    kind: 'excalidraw_scene',
    stage: 'sketch',
    filePath: 'sketch.excalidraw.json',
    branchName: 'sketch',
    content: sk1,
  });
  const g1 = buildVersionTreeGraph([skVer], { currentSketchJson: sk1 });
  const g2 = buildVersionTreeGraph([skVer], { currentSketchJson: sk1, searchQuery: 'sk-cache' });
  assert.equal(g1.metaById.get('sk-cache-1')?.matchesLive, true);
  assert.equal(g1.metaById.get('sk-cache-1')?.sketchElementCount, 2);
  assert.equal(g2.metaById.get('sk-cache-1')?.matchesLive, true);
  assert.equal(g2.metaById.get('sk-cache-1')?.sketchElementCount, 2);
});

test('Version Studio review fixes: non-blocking font links, axis-aware scrollables, sequence-guarded wheel sync, native scrollbar takeover, and resize-safe GPU handle', async () => {
  // 1. External font CDN stylesheets become non-render-blocking while non-font & custom-media links stay intact
  const fontHtml = `<!doctype html>
<html>
<head>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;600&display=swap" rel="stylesheet">
  <link href="https://fonts.googleapis.com/css2?family=Inter&display=swap" rel="stylesheet" media="screen">
  <link href="/styles/local.css" rel="stylesheet">
</head>
<body><main><h1>看板</h1></main></body>
</html>`;
  const srcDoc = buildVersionPreviewSrcDoc(
    fontHtml,
    '',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'before'
  );
  assert.match(
    srcDoc,
    /<link href="https:\/\/fonts\.googleapis\.com\/css2\?family=Geist:wght@400;600&display=swap" rel="stylesheet" media="print" onload="this\.media='all'">/
  );
  assert.match(
    srcDoc,
    /<link href="https:\/\/fonts\.googleapis\.com\/css2\?family=Inter&display=swap" rel="stylesheet" media="screen">/,
    'links with explicit media attribute must not be overwritten'
  );
  assert.match(
    srcDoc,
    /<link href="\/styles\/local\.css" rel="stylesheet">/,
    'local non-CDN stylesheets must remain render-blocking'
  );

  // 2. Axis-aware scrollable metrics & keyboard/scrollbar takeover in preview shim
  assert.match(srcDoc, /hasVerticalInnerScrollables/);
  assert.match(srcDoc, /hasHorizontalInnerScrollables/);
  assert.match(srcDoc, /function findLargestScrollable\(axis\)/);
  assert.match(srcDoc, /userDriven:\s*brokeGuard/);
  assert.match(srcDoc, /addEventListener\('keydown'/);

  // 3. Stage contracts: sequence-guarded wheel results, swap preservation, touch-none rail, resize-safe GPU handle
  const repoRoot = path.resolve(process.cwd());
  const stageSrc = await fs.readFile(
    path.join(repoRoot, 'apps/web/src/components/od/VersionVisualStage.tsx'),
    'utf8'
  );
  assert.match(stageSrc, /wheelSeqRef/);
  assert.match(stageSrc, /hasVerticalInnerScrollables/);
  assert.match(stageSrc, /const isSwap =/);
  assert.match(stageSrc, /railGrabOffsetRef/);
  assert.match(stageSrc, /touch-none cursor-pointer/);
  assert.match(stageSrc, /translate3d\(\$\{renderSplitPct\}%, 0, 0\)/);
});

test('Plan A Pillar 1: Excalidraw 0.18.1 hydration parity eliminates false unsaved drift, summary contradictions, manifest noise, and spurious auto-backups', () => {
  // Raw AI skeleton mimicking real Excalidraw wireframe output (no IDs, no versionNonce,
  // straight + reverse + 4-point elbow arrows, centered text, dark CTA button, auto-growable pill, multi-line sticky note)
  const rawSkeleton = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { type: 'rectangle', x: 80, y: 110, width: 320, height: 640, strokeColor: '#2b2620', backgroundColor: '#F7F6F2', fillStyle: 'solid', strokeWidth: 3, roundness: { type: 3 } },
      { type: 'text', x: 240, y: 150, text: '雨后散步', fontSize: 23, textAlign: 'center', strokeColor: '#2b2620' },
      { type: 'rectangle', x: 124, y: 196, width: 232, height: 232, strokeColor: '#817669', backgroundColor: '#ece4d4', fillStyle: 'hachure', opacity: 50, roundness: { type: 3 }, label: { text: '专辑封面', fontSize: 20 } },
      { type: 'rectangle', x: 92, y: 366, width: 296, height: 368, strokeColor: '#2b2620', backgroundColor: '#ffffff', fillStyle: 'solid', roundness: { type: 3 } },
      { type: 'text', x: 112, y: 404, text: '播放队列', fontSize: 21, textAlign: 'left', strokeColor: '#242622' },
      { type: 'ellipse', x: 206, y: 578, width: 54, height: 54, strokeColor: '#315B47', backgroundColor: '#315B47', fillStyle: 'solid', label: { text: '暂停', fontSize: 17, strokeColor: '#ffffff' } },
      { type: 'rectangle', x: 102, y: 681, width: 52, height: 30, strokeColor: '#62665e', backgroundColor: '#ffffff', strokeStyle: 'dashed', roundness: { type: 3 }, label: { text: '全部', fontSize: 15 } },
      { type: 'arrow', x: 405, y: 686, width: 101, height: 0, points: [[0, 0], [101, 0]], strokeColor: '#315B47', endArrowhead: 'arrow' },
      { type: 'arrow', x: 506, y: 716, width: 101, height: 0, points: [[0, 0], [-101, 0]], strokeColor: '#62665e', strokeStyle: 'dashed', endArrowhead: 'arrow' },
      { type: 'arrow', x: 164, y: 754, width: 946, height: 57, points: [[0, 0], [0, 57], [946, 57], [946, 7]], strokeColor: '#315B47', strokeStyle: 'dashed', endArrowhead: 'arrow' },
      { type: 'rectangle', x: 80, y: 852, width: 320, height: 88, strokeColor: '#c9b35b', backgroundColor: '#fff19a', fillStyle: 'solid', roundness: { type: 3 }, label: { text: '暂停后主键显示「播放」。\n拖动进度点跳到歌曲对应位置。', fontSize: 15, textAlign: 'left', verticalAlign: 'top', strokeColor: '#2b2b28' } },
    ],
  });

  // Simulated Excalidraw 0.18.1 hydration (0.5px-1px arrow insets, -width/2 centered text shift,
  // auto-grown container heights 54->85 & 30->35, bound text child nodes, float jitter -0.21, non-zero arrow point offset)
  const hydratedScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'h-frame', type: 'rectangle', x: 79.79, y: 109.79, width: 320, height: 640, strokeColor: '#2b2620', backgroundColor: '#F7F6F2', fillStyle: 'solid', strokeWidth: 3, roundness: { type: 3 }, versionNonce: 101 },
      { id: 'h-title', type: 'text', x: 194, y: 150, width: 92, height: 28.75, text: '雨后散步', originalText: '雨后散步', fontSize: 23, textAlign: 'center', strokeColor: '#2b2620', versionNonce: 102 },
      { id: 'h-cover', type: 'rectangle', x: 124, y: 196, width: 232, height: 232, strokeColor: '#817669', backgroundColor: '#ece4d4', fillStyle: 'hachure', opacity: 50, roundness: { type: 3 }, versionNonce: 103 },
      { id: 'bt-cover', type: 'text', containerId: 'h-cover', x: 180, y: 298, width: 80, height: 25, text: '专辑封面', originalText: '专辑封面', fontSize: 20, textAlign: 'center', verticalAlign: 'middle', strokeColor: '#817669', versionNonce: 104 },
      { id: 'h-drawer', type: 'rectangle', x: 92, y: 366, width: 296, height: 368, strokeColor: '#2b2620', backgroundColor: '#ffffff', fillStyle: 'solid', roundness: { type: 3 }, versionNonce: 105 },
      { id: 'h-dtitle', type: 'text', x: 112, y: 403.75, width: 84, height: 26.25, text: '播放队列', originalText: '播放队列', fontSize: 21, textAlign: 'left', strokeColor: '#242622', versionNonce: 106 },
      { id: 'h-cta', type: 'ellipse', x: 206, y: 578, width: 54, height: 85, strokeColor: '#315B47', backgroundColor: '#315B47', fillStyle: 'solid', versionNonce: 107 },
      { id: 'bt-cta', type: 'text', containerId: 'h-cta', x: 216, y: 604, width: 34, height: 42, text: '暂\n停', originalText: '暂停', fontSize: 17, textAlign: 'center', verticalAlign: 'middle', strokeColor: '#ffffff', versionNonce: 108 },
      { id: 'h-pill', type: 'rectangle', x: 102, y: 681, width: 52, height: 35, strokeColor: '#62665e', backgroundColor: '#ffffff', strokeStyle: 'dashed', roundness: { type: 3 }, versionNonce: 109 },
      { id: 'bt-pill', type: 'text', containerId: 'h-pill', x: 110, y: 688, width: 30, height: 20, text: '全部', originalText: '全部', fontSize: 15, textAlign: 'center', verticalAlign: 'middle', strokeColor: '#62665e', versionNonce: 110 },
      { id: 'h-a1', type: 'arrow', x: 405, y: 686, width: 100, height: 0, points: [[0.5, 0], [100.5, 0]], strokeColor: '#315B47', startArrowhead: null, endArrowhead: 'arrow', versionNonce: 111 },
      { id: 'h-a2', type: 'arrow', x: 505.5, y: 716, width: 100, height: 0, points: [[0, 0], [-100, 0]], strokeColor: '#62665e', strokeStyle: 'dashed', startArrowhead: null, endArrowhead: 'arrow', versionNonce: 112 },
      { id: 'h-a3', type: 'arrow', x: 164, y: 753.5, width: 946, height: 57.5, points: [[0, 0], [0, 57.5], [946, 57.5], [946, 8]], strokeColor: '#315B47', strokeStyle: 'dashed', startArrowhead: null, endArrowhead: 'arrow', versionNonce: 113 },
      { id: 'h-note', type: 'rectangle', x: 80, y: 852, width: 320, height: 88, strokeColor: '#c9b35b', backgroundColor: '#fff19a', fillStyle: 'solid', roundness: { type: 3 }, versionNonce: 114 },
      { id: 'bt-note', type: 'text', containerId: 'h-note', x: 88, y: 860, width: 300, height: 42, text: '暂停后主键显示「播放」。\n拖动进度点跳到歌曲对应位置。', originalText: '暂停后主键显示「播放」。\n拖动进度点跳到歌曲对应位置。', fontSize: 15, textAlign: 'left', verticalAlign: 'top', strokeColor: '#2b2b28', versionNonce: 115 },
    ],
  });

  // 1. Semantic equivalence & diff parity (zero contradiction in Summary & zero noise in Manifest!)
  assert.equal(areSketchScenesEquivalent(rawSkeleton, hydratedScene), true);
  const diff = analyzeSketchDiff(rawSkeleton, hydratedScene);
  assert.equal(diff.identical, true);
  assert.equal(diff.added.length, 0);
  assert.equal(diff.removed.length, 0);
  assert.equal(diff.modified.length, 0);
  assert.equal(diff.unchanged.length, 11);
  assert.deepEqual(diff.summaryHighlights, ['两个草图版本结构完全一致']);

  // Manifest pair produces 0 false diff lines
  const manifestPair = formatSketchDiffReadablePair(diff);
  const manifestDiff = computeLineDiff(manifestPair.beforeText, manifestPair.afterText);
  assert.equal(manifestDiff.identical, true);
  assert.equal(manifestDiff.addedCount, 0);
  assert.equal(manifestDiff.removedCount, 0);

  // 2. Unified element counts (bound texts folded in both VersionTreeGraph and stageWorkflow)
  assert.equal(countSemanticSketchElements(rawSkeleton), 11);
  assert.equal(countSemanticSketchElements(hydratedScene), 11);

  const vRaw = makeVersion({
    id: 'sk-raw-1',
    kind: 'excalidraw_scene',
    stage: 'sketch',
    filePath: 'sketch.excalidraw.json',
    branchName: 'sketch',
    content: rawSkeleton,
  });
  const vHyd = makeVersion({
    id: 'sk-hyd-2',
    parentVersionId: 'sk-raw-1',
    kind: 'excalidraw_scene',
    stage: 'sketch',
    filePath: 'sketch.excalidraw.json',
    branchName: 'sketch',
    content: hydratedScene,
  });

  const graph = buildVersionTreeGraph([vRaw], {
    currentSketchJson: hydratedScene,
    activeVersionByKey: { sketch: 'sk-raw-1' },
  });
  assert.equal(graph.metaById.get('sk-raw-1')?.matchesLive, true, 'raw snapshot must match hydrated live canvas');
  assert.equal(graph.metaById.get('sk-raw-1')?.sketchElementCount, 11);
  assert.equal(graph.hasUnsavedLiveChanges.sketch, false, 'hydrated live canvas must NOT trigger false unsaved banner');

  // Hydrated snapshot counts identically (11, not 15 with bound texts)
  const graphHyd = buildVersionTreeGraph([vRaw, vHyd], { currentSketchJson: hydratedScene });
  assert.equal(graphHyd.metaById.get('sk-hyd-2')?.sketchElementCount, 11);

  // 3. ensureSnapshotBeforeOverwrite does NOT spawn meaningless auto-backup when hydrated live matches raw snapshot
  const projAtRaw = makeProject({
    activeStage: 'sketch',
    sketchSceneJson: hydratedScene,
    versions: [vRaw],
    activeVersionByKey: { sketch: 'sk-raw-1' },
  });
  const afterNoOpBackup = ensureSnapshotBeforeOverwrite(projAtRaw, { kind: 'excalidraw_scene' });
  assert.equal(afterNoOpBackup.length, 1, 'hydrated live matching raw active snapshot must not trigger backup');

  // 4. evaluateStageWorkflow absorbs legacy prototypeSyncedSketchRev recorded on raw skeleton
  const syncedProj = makeProject({
    activeStage: 'prototype',
    sketchSceneJson: rawSkeleton,
    files: { 'index.html': '<!doctype html><html><body><h1>OK</h1></body></html>' },
    versions: [vRaw],
    activeVersionByKey: { sketch: 'sk-raw-1' },
  });
  syncedProj.stageSync = markPrototypeSynced(syncedProj);
  syncedProj.sketchSceneJson = hydratedScene;
  const wfHyd = evaluateStageWorkflow(syncedProj);
  assert.equal(wfHyd.prototypeStaleFromSketch, false, 'legacy raw prototypeSyncedSketchRev must not false-drift after hydration');
  assert.equal(wfHyd.sketchElementCount, 11);

  // 5. Real user edits MUST still be detected (centered text drag, real resize between hydrated scenes, unlabeled resize)
  const draggedTitle = JSON.parse(hydratedScene) as { elements: Array<Record<string, unknown>> };
  draggedTitle.elements[1].x = 285; // moved +91px right
  const draggedJson = JSON.stringify(draggedTitle);
  assert.equal(areSketchScenesEquivalent(rawSkeleton, draggedJson), false);
  const draggedDiff = analyzeSketchDiff(rawSkeleton, draggedJson);
  assert.equal(draggedDiff.modified.length, 1);
  assert.equal(draggedDiff.modified[0].after.label, '雨后散步');
  assert.ok(draggedDiff.modified[0].changeKinds.includes('moved'));
  // Manifest diff isolates ONLY the single dragged element (not 11 false diffs!)
  const partialManifest = formatSketchDiffReadablePair(draggedDiff);
  const partialLineDiff = computeLineDiff(partialManifest.beforeText, partialManifest.afterText);
  assert.equal(partialLineDiff.addedCount, 1);
  assert.equal(partialLineDiff.removedCount, 1);

  // Real resize between TWO hydrated scenes is never ignored
  const resizedHyd = JSON.parse(hydratedScene) as { elements: Array<Record<string, unknown>> };
  resizedHyd.elements[8].height = 75; // pill height 35 -> 75 on hydrated->hydrated
  const resizedDiff = analyzeSketchDiff(hydratedScene, JSON.stringify(resizedHyd));
  assert.equal(resizedDiff.identical, false);
  assert.ok(resizedDiff.modified.some((m) => m.after.label === '全部' && m.changeKinds.includes('resized')));
});

test('Plan A Pillar 2 & 3: Z-order preservation, polyline/arrow direction & bend diffs, full style passthrough, and CJK/Latin text wrapping', () => {
  // 1. Z-order preservation even when revA !== revB and elements lack IDs (forces 3-pass matching!)
  const beforeZ = JSON.stringify({
    elements: [
      { type: 'rectangle', x: 0, y: 0, width: 320, height: 640, backgroundColor: '#F7F6F2', strokeColor: '#2b2620' }, // idx 0: unlabeled phone frame
      { type: 'rectangle', x: 20, y: 40, width: 200, height: 120, backgroundColor: '#ece4d4', fillStyle: 'hachure', opacity: 50, label: { text: '专辑封面', fontSize: 20 } }, // idx 1: labeled card
      { type: 'rectangle', x: 10, y: 200, width: 300, height: 360, backgroundColor: '#ffffff', fillStyle: 'solid', strokeColor: '#2b2620' }, // idx 2: unlabeled opaque drawer
      { type: 'text', x: 24, y: 220, text: '播放队列', fontSize: 21, strokeColor: '#242622' }, // idx 3: drawer title on top of drawer
      { type: 'rectangle', x: 24, y: 270, width: 260, height: 44, backgroundColor: '#e8eee8', strokeColor: '#315B47' }, // idx 4: unlabeled active row
      { type: 'text', x: 36, y: 282, text: '午后窗边', fontSize: 15, strokeColor: '#242622' }, // idx 5: track text on top of row
    ],
  });
  const afterZ = JSON.stringify({
    elements: [
      ...JSON.parse(beforeZ).elements,
      { type: 'rectangle', x: 360, y: 40, width: 120, height: 40, label: { text: '新增按钮' } },
    ],
  });
  const zDiff = analyzeSketchDiff(beforeZ, afterZ);
  assert.equal(zDiff.added.length, 1);
  assert.equal(zDiff.unchanged.length, 6);
  // Exact drawing order preserved: phoneFrame(0) -> albumCover(1) -> whiteDrawer(2) -> drawerTitle(3) -> activeRow(4) -> trackText(5)
  assert.equal(zDiff.unchanged[0].x, 0);
  assert.equal(zDiff.unchanged[1].label, '专辑封面');
  assert.equal(zDiff.unchanged[2].y, 200);
  assert.equal(zDiff.unchanged[3].label, '播放队列');
  assert.equal(zDiff.unchanged[4].y, 270);
  assert.equal(zDiff.unchanged[5].label, '午后窗边');

  // 2. Polyline non-zero start offsets, reverse arrow center, direction flip, elbow bend diff, arrowhead diff, freedraw
  const linearA = JSON.stringify({
    elements: [
      { id: 'rev-arr', type: 'arrow', x: 506, y: 716, width: 101, height: 0, points: [[0, 0], [-101, 0]], strokeStyle: 'dashed', endArrowhead: 'arrow' },
      { id: 'offset-arr', type: 'arrow', x: 264, y: 1155, width: 48, height: 0, points: [[10, 5], [58, 5]], startArrowhead: 'dot', endArrowhead: 'triangle' },
      { id: 'elbow-arr', type: 'arrow', x: 164, y: 754, width: 946, height: 57, points: [[0, 0], [0, 57], [946, 57], [946, 7]], strokeStyle: 'dotted', endArrowhead: 'arrow' },
      { id: 'free-1', type: 'freedraw', x: 100, y: 100, width: 60, height: 30, points: [[0, 0], [20, 15], [60, 30]], strokeColor: '#b84a27', strokeWidth: 2.5 },
    ],
  });
  const itemsA = extractNormalizedSketchItems(linearA);
  const revArr = itemsA.find((s) => s.id === 'rev-arr')!;
  const offsetArr = itemsA.find((s) => s.id === 'offset-arr')!;
  const elbowArr = itemsA.find((s) => s.id === 'elbow-arr')!;
  const free1 = itemsA.find((s) => s.id === 'free-1')!;

  // Reverse arrow geometric center must be (455.5, 716), NOT 506 + 101/2 = 556.5!
  const revCenter = getSketchItemCenter(revArr);
  assert.equal(revCenter.cx, 455.5);
  assert.equal(revCenter.cy, 716);

  // Non-zero start point offset shifts absolute start & end coordinates accurately
  assert.equal(offsetArr.x, 274);
  assert.equal(offsetArr.y, 1160);
  assert.equal(offsetArr.x2, 322);
  assert.equal(offsetArr.y2, 1160);
  assert.equal(offsetArr.startArrowhead, 'dot');
  assert.equal(offsetArr.endArrowhead, 'triangle');

  // Dotted style & 4-point polyline preserved
  assert.equal(elbowArr.strokeStyle, 'dotted');
  assert.equal(elbowArr.dashed, true);
  assert.deepEqual(elbowArr.points, [
    [164, 754],
    [164, 811],
    [1110, 811],
    [1110, 761],
  ]);

  // Freedraw preserves stroke points & strokeWidth
  assert.equal(free1.kind, 'freedraw');
  assert.equal(free1.strokeWidth, 2.5);
  assert.deepEqual(free1.points, [
    [100, 100],
    [120, 115],
    [160, 130],
  ]);

  // Direction flip + elbow bend change + arrowhead change MUST invalidate rev AND appear as modified ('path')!
  const linearB = JSON.stringify({
    elements: [
      { id: 'rev-arr', type: 'arrow', x: 506, y: 716, width: 101, height: 0, points: [[0, 0], [101, 0]], strokeStyle: 'dashed', endArrowhead: 'arrow' }, // flipped right!
      { id: 'offset-arr', type: 'arrow', x: 264, y: 1155, width: 48, height: 0, points: [[10, 5], [58, 5]], startArrowhead: 'arrow', endArrowhead: 'triangle' }, // startArrowhead changed!
      { id: 'elbow-arr', type: 'arrow', x: 164, y: 754, width: 946, height: 57, points: [[0, 0], [0, -40], [946, -40], [946, 7]], strokeStyle: 'dotted', endArrowhead: 'arrow' }, // bent upward instead of downward!
      { id: 'free-1', type: 'freedraw', x: 100, y: 100, width: 60, height: 30, points: [[0, 0], [20, 15], [60, 30]], strokeColor: '#b84a27', strokeWidth: 2.5 },
    ],
  });
  assert.notEqual(computeSketchContentRev(linearA), computeSketchContentRev(linearB));
  const linearDiff = analyzeSketchDiff(linearA, linearB);
  assert.equal(linearDiff.identical, false);
  assert.equal(linearDiff.modified.length, 3);
  for (const m of linearDiff.modified) {
    assert.ok(m.changeKinds.includes('path'), `expected 'path' change on ${m.after.id}`);
  }

  // Unified viewBox encloses intermediate elbow y=811 (not just endpoints y=754 & y=761)
  const elbowOnlyDiff = analyzeSketchDiff(
    JSON.stringify({ elements: [{ id: 'e', type: 'arrow', x: 164, y: 754, points: [[0, 0], [0, 57], [946, 57], [946, 7]] }] }),
    JSON.stringify({ elements: [{ id: 'e', type: 'arrow', x: 164, y: 754, points: [[0, 0], [0, 57], [946, 57], [946, 7]] }] })
  );
  const [, vby, , vbh] = elbowOnlyDiff.viewBox.split(' ').map(Number);
  assert.ok(vby + vbh > 811, `viewBox bottom (${vby + vbh}) must enclose elbow bend y=811`);

  // 3. Full style passthrough: dark CTA labelColor, opacity, roundness, default rect centering, explicit top-left note
  const styledScene = JSON.stringify({
    elements: [
      { type: 'rectangle', x: 0, y: 0, width: 120, height: 44, backgroundColor: '#315B47', strokeColor: '#315B47', roundness: { type: 3 }, label: { text: '立即播放', fontSize: 16, strokeColor: '#ffffff' } },
      { type: 'rectangle', x: 0, y: 60, width: 320, height: 88, backgroundColor: '#fff19a', strokeColor: '#c9b35b', opacity: 50, roundness: null, label: { text: '第一行说明。\n第二行说明。', fontSize: 15, textAlign: 'left', verticalAlign: 'top', strokeColor: '#2b2b28' } },
    ],
  });
  const styledItems = extractNormalizedSketchItems(styledScene);
  assert.equal(styledItems[0].labelColor, '#ffffff');
  assert.equal(styledItems[0].fontSize, 16);
  assert.equal(styledItems[0].textAlign, 'center');
  assert.equal(styledItems[0].verticalAlign, 'middle');
  assert.equal(styledItems[0].roundness, true);
  assert.equal(styledItems[1].opacity, 0.5);
  assert.equal(styledItems[1].roundness, undefined);
  assert.equal(styledItems[1].textAlign, 'left');
  assert.equal(styledItems[1].verticalAlign, 'top');
  assert.equal(styledItems[1].rawLabel, '第一行说明。\n第二行说明。');

  // 4. CJK + Latin wrapping preserves explicit \n, never overflows narrow widths, handles edge cases
  const noteLines = wrapSketchLabelLines(
    '暂停后主键显示「播放」。\n拖动进度点跳到歌曲对应位置。',
    300,
    15,
    4
  );
  assert.deepEqual(noteLines, ['暂停后主键显示「播放」。', '拖动进度点跳到歌曲对应位置。']);

  const mixedWrapped = wrapSketchLabelLines('Hello World 你好世界 HiDesign Studio Wireframe', 110, 14, 5);
  assert.ok(mixedWrapped.length >= 2, 'long mixed line must wrap across multiple lines');
  const clamped = wrapSketchLabelLines('这是一段非常非常非常长的说明文案需要被优雅截断并添加省略号', 90, 14, 2);
  assert.equal(clamped.length, 2);
  assert.ok(clamped[1].endsWith('…'), 'overflowing lines beyond maxLines must end with ellipsis');
  assert.deepEqual(wrapSketchLabelLines('   \n  ', 100, 14, 3), []);
});

test('Plan A UI & SVG rendering contracts across VersionVisualStage, VersionTreeModal, OpenDesignApp, HiDesignSketchCanvas, and sketchSemantic', async () => {
  const repoRoot = path.resolve(process.cwd());
  const [stageSrc, modalSrc, appSrc, canvasSrc, semanticSrc] = await Promise.all([
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/VersionVisualStage.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/VersionTreeModal.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
    fs.readFile(path.join(repoRoot, 'packages/shared/src/sketchSemantic.ts'), 'utf8'),
  ]);

  // Safari safety
  assert.equal(/\(\?<=/.test(semanticSrc), false, 'sketchSemantic.ts must stay Safari-safe (no ES2018 lookbehind)');

  // Lightweight SVG renderer upgrades: polyline, tangent arrowheads, clipPath, tspan, unique useId prefix, no <44px label gate, no forced white on transparent/text
  assert.match(stageSrc, /<polyline/);
  assert.match(stageSrc, /getPolylineTangentAngle\(/);
  assert.match(stageSrc, /renderSketchArrowhead\(/);
  assert.match(stageSrc, /<clipPath id=\{clipId\}>/);
  assert.match(stageSrc, /<tspan/);
  assert.match(stageSrc, /useId\(\)/);
  assert.match(stageSrc, /resolveSketchLabelFill\(/);
  assert.match(stageSrc, /s\.kind === 'freedraw'/);
  assert.match(stageSrc, /getSketchItemCenter\(m\.before\)/);
  assert.equal(/s\.w >= 44 && s\.h >= 18/.test(stageSrc), false, 'legacy <44px label-swallowing threshold must be removed');
  assert.equal(/s\.fill === 'none' \? '#ffffff'/.test(stageSrc), false, 'transparent containers must never be painted fake white');

  // 0-diff overlay clear degradation + Curtain Slider zoom controls + Manifest diff parity
  assert.match(stageSrc, /data-sketch-zero-diff-notice="true"/);
  assert.match(stageSrc, /extraSlot=\{<SketchZoomControls zoom=\{zoom\} onChangeZoom=\{handleChangeZoom\} \/>\}/);
  assert.match(stageSrc, /formatSketchDiffReadablePair\(/);

  // VersionTreeModal: hydration-equivalent open check + deduplicated left-card sketch label
  assert.match(modalSrc, /areSketchScenesEquivalent\(preferred\.content, currentSketchJson\)/);
  assert.match(modalSrc, /v\.branchName === 'sketch'\s*\?\s*`\$\{meta\.sketchElementCount \?\? 0\} 元素`/);

  // OpenDesignApp: hydration-equivalent restore/fork guards + unified semantic snapshot count
  assert.match(appSrc, /areSketchScenesEquivalent\(latest\.sketchSceneJson, cleanSketch\)/);
  assert.match(appSrc, /countSemanticSketchElementsFromArray\(scene\.elements\)/);

  // HiDesignSketchCanvas: logical/semantic element count excludes bound text children
  assert.match(canvasSrc, /if \(rec\.containerId\) continue;/);
});

test('Plan A review regressions: legacy prototypeSyncedSketchRev compat, dark hydrated CTA contrast, arrow/text font parity, padding metrics, and edge-case geometry', async () => {
  // 1. Legacy v1 prototypeSyncedSketchRev & dismissedPrototypeDriftKey stay synced on untouched projects
  const syncedHydrated = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      { id: 'c1', type: 'rectangle', x: 80, y: 100, width: 120, height: 60, backgroundColor: '#1f1a16', strokeColor: '#1f1a16', fillStyle: 'solid', versionNonce: 1 },
      { id: 'bt1', type: 'text', containerId: 'c1', x: 90, y: 110, width: 100, height: 40, text: '锁定本期配方', originalText: '锁定本期配方', fontSize: 20, strokeColor: '#1f1a16', versionNonce: 2 },
      { id: 'a1', type: 'arrow', x: 200, y: 130, width: 140, height: 0, points: [[0, 0], [140, 0]], strokeColor: '#e8590c', endArrowhead: 'arrow', versionNonce: 3 },
      { id: 'bt-a1', type: 'text', containerId: 'a1', x: 230, y: 118, width: 80, height: 25, text: '点击卡片', originalText: '点击卡片', fontSize: 20, textAlign: 'center', strokeColor: '#e8590c', versionNonce: 4 },
      // Legacy metadata stamp that sanitizer strips
      { id: 'stamp-meta', type: 'text', x: 40, y: 20, width: 140, height: 14, text: 'WIREFRAME v0.1 · MOBILE', originalText: 'WIREFRAME v0.1 · MOBILE', fontSize: 11, versionNonce: 5 },
    ],
  });
  const legacyRev = computeLegacySketchContentRev(syncedHydrated);
  const newRev = computeSketchContentRev(syncedHydrated);
  assert.notEqual(legacyRev, newRev, 'canonical rev differs from legacy v1 rev on arrows');

  const legacySyncedProj = makeProject({
    activeStage: 'prototype',
    sketchSceneJson: syncedHydrated,
    files: { 'index.html': '<!doctype html><html><body><h1>OK</h1></body></html>' },
    stageSync: {
      prototypeSyncedSketchRev: legacyRev,
      prototypeSyncedAt: '2026-11-27T01:00:00.000Z',
    },
  });
  const wfLegacy = evaluateStageWorkflow(legacySyncedProj);
  assert.equal(wfLegacy.prototypeStaleFromSketch, false, 'legacy v1 prototypeSyncedSketchRev must not false-drift');
  // Sanitized element count excludes both bound texts AND stripped metadata stamp (2 semantic items: c1 + a1)
  assert.equal(wfLegacy.sketchElementCount, 2);
  assert.equal(countSanitizedSemanticSketchElements(syncedHydrated), 2);
  assert.equal(extractNormalizedSketchItems(syncedHydrated).length, 2);

  // sanitizeProjectSketchMetadata also preserves sync when old rev used legacy v1 format
  const sanitizedProj = sanitizeProjectSketchMetadata(legacySyncedProj);
  assert.equal(evaluateStageWorkflow(sanitizedProj).prototypeStaleFromSketch, false);

  // reconcileSketchHydrationSync also upgrades legacy v1 prototypeSyncedSketchRev & dismissedPrototypeDriftKey
  const rawSkeletonForReconcile = JSON.stringify({
    elements: [
      { type: 'rectangle', x: 80, y: 100, width: 120, height: 34, backgroundColor: '#1f1a16', strokeColor: '#1f1a16', label: { text: '锁定本期配方' } },
      { type: 'arrow', x: 200, y: 130, width: 140, height: 0, points: [[0, 0], [140, 0]], strokeColor: '#e8590c', label: { text: '点击卡片' } },
    ],
  });
  const rawLegacyRev = computeLegacySketchContentRev(rawSkeletonForReconcile);
  const reconciled = reconcileSketchHydrationSync(
    makeProject({
      sketchSceneJson: rawSkeletonForReconcile,
      stageSync: {
        prototypeSyncedSketchRev: rawLegacyRev,
        dismissedPrototypeDriftKey: `-::${rawLegacyRev}`,
      },
    }),
    syncedHydrated
  );
  assert.equal(reconciled?.prototypeSyncedSketchRev, computeSketchContentRev(syncedHydrated));
  assert.equal(reconciled?.dismissedPrototypeDriftKey, `-::${computeSketchContentRev(syncedHydrated)}`);

  // 2. Raw vs hydrated arrow & standalone text font-size parity (no 12px->18px or 16px->20px jump!)
  const rawItems = extractNormalizedSketchItems(rawSkeletonForReconcile);
  const hydItems = extractNormalizedSketchItems(syncedHydrated);
  const rawArrow = rawItems.find((s) => s.kind === 'arrow')!;
  const hydArrow = hydItems.find((s) => s.kind === 'arrow')!;
  assert.equal(rawArrow.fontSize, 20);
  assert.equal(hydArrow.fontSize, 20);
  assert.equal(rawArrow.textAlign, 'center');
  assert.equal(hydArrow.textAlign, 'center');

  const rawTextOnly = extractNormalizedSketchItems(
    JSON.stringify({ elements: [{ type: 'text', x: 10, y: 10, text: '无字号标题' }] })
  );
  assert.equal(rawTextOnly[0].fontSize, 20, 'standalone text without fontSize matches Excalidraw DEFAULT_FONT_SIZE=20');

  // 3. Calibrated CJK + UI icon wrapping fits Excalidraw BOUND_TEXT_PADDING=5px without false ellipsis
  assert.deepEqual(wrapSketchLabelLines('负责人 ▾', 86, 20, 1), ['负责人 ▾']);
  assert.deepEqual(wrapSketchLabelLines('下一首', 62, 20, 1), ['下一首']);
  assert.deepEqual(wrapSketchLabelLines('结算单拆分\n@李二 · 停 3 天', 140, 20, 3), [
    '结算单拆分',
    '@李二 · 停 3 天',
  ]);
  const threeLineCard = wrapSketchLabelLines('导出模板配置\n⏸ 卡住了 · 等外部依赖', 170, 20, 3);
  assert.equal(threeLineCard.length, 3);
  assert.equal(threeLineCard.join('').includes('…'), false, '3-line 85px Excalidraw card must not drop characters');

  // 4. Edge-case geometry: opacity: null, negative width/height, roundness: false, rotation angle, freedraw reshaping, arrowhead manifest diff
  const edgeA = JSON.stringify({
    elements: [
      { id: 'neg', type: 'rectangle', x: 300, y: 200, width: -120, height: -50, opacity: null, roundness: false, label: { text: '负尺寸' } },
      { id: 'rot', type: 'rectangle', x: 50, y: 50, width: 100, height: 40, angle: 0, label: { text: '可旋转' } },
      { id: 'fd', type: 'freedraw', x: 10, y: 10, width: 100, height: 60, points: [[0, 0], [50, 10], [100, 60]] },
      { id: 'ah', type: 'arrow', x: 10, y: 300, points: [[0, 0], [100, 0]], startArrowhead: 'dot', endArrowhead: 'arrow' },
    ],
  });
  const edgeB = JSON.stringify({
    elements: [
      { id: 'neg', type: 'rectangle', x: 180, y: 150, width: 120, height: 50, opacity: 100, roundness: null, label: { text: '负尺寸' } },
      { id: 'rot', type: 'rectangle', x: 50, y: 50, width: 100, height: 40, angle: 0.5, label: { text: '可旋转' } },
      { id: 'fd', type: 'freedraw', x: 10, y: 10, width: 100, height: 60, points: [[0, 0], [50, 55], [100, 60]] },
      { id: 'ah', type: 'arrow', x: 10, y: 300, points: [[0, 0], [100, 0]], startArrowhead: 'diamond', endArrowhead: 'arrow' },
    ],
  });
  const itemsEdgeA = extractNormalizedSketchItems(edgeA);
  const negItem = itemsEdgeA.find((s) => s.id === 'neg')!;
  assert.equal(negItem.x, 180, 'negative width must shift x left');
  assert.equal(negItem.y, 150, 'negative height must shift y up');
  assert.equal(negItem.w, 120);
  assert.equal(negItem.h, 50);
  assert.equal(negItem.opacity, undefined, 'opacity: null must stay opaque (not 0!)');
  assert.equal(negItem.roundness, undefined, 'roundness: false must not set rounded corners');

  assert.notEqual(computeSketchContentRev(edgeA), computeSketchContentRev(edgeB));
  const edgeDiff = analyzeSketchDiff(edgeA, edgeB);
  assert.equal(edgeDiff.identical, false);
  // neg matches equivalently; rot, fd, ah all surface as modified ('path')!
  assert.equal(edgeDiff.unchanged.length, 1);
  assert.equal(edgeDiff.modified.length, 3);
  for (const id of ['rot', 'fd', 'ah']) {
    const m = edgeDiff.modified.find((item) => item.after.id === id);
    assert.ok(m && m.changeKinds.includes('path'), `expected 'path' modification on ${id}`);
  }
  const edgeManifest = formatSketchDiffReadablePair(edgeDiff);
  assert.match(edgeManifest.afterText, /↻29°/, 'rotated elements appear with angle in manifest');
  assert.match(edgeManifest.beforeText, /\[dot→arrow\]/, 'non-default arrowheads appear in manifest');
  assert.match(edgeManifest.afterText, /\[diamond→arrow\]/);

  // 5. UI contracts: WCAG guard runs even when s.labelColor is set; rotation transform + pan re-clamping + Space/middle-click pan
  const repoRoot = path.resolve(process.cwd());
  const stageSrc = await fs.readFile(
    path.join(repoRoot, 'apps/web/src/components/od/VersionVisualStage.tsx'),
    'utf8'
  );
  assert.equal(
    /if\s*\(s\.labelColor\)\s*return\s+s\.labelColor;/.test(stageSrc),
    false,
    'resolveSketchLabelFill must NOT bypass WCAG contrast guard when hydrated bound text sets s.labelColor'
  );
  assert.match(stageSrc, /const candidate = s\.labelColor \|\| opts\.stroke;/);
  assert.match(stageSrc, /transform=\{rotateTransform\}/);
  assert.match(stageSrc, /clampPanForZoom/);
  assert.match(stageSrc, /spacePanRef/);
});

test('Sketch SVG label contrast preserves white/light standalone text over dark underlying shapes while guarding hydrated dark CTAs', async () => {
  // 1. Live repro: 音乐播放器灰盒线框 (`03 展开播放队列` active row)
  // Unlabeled dark bar (#1c1b1a) nested in light containers with two overlaid white standalone texts
  const musicQueueScene = JSON.stringify({
    elements: [
      { id: 'bg-canvas', type: 'rectangle', x: 44, y: 32, width: 1252, height: 842, backgroundColor: '#f5f5f7', strokeColor: '#f5f5f7', fillStyle: 'solid' },
      { id: 'bg-phone', type: 'rectangle', x: 932, y: 96, width: 320, height: 640, backgroundColor: '#ffffff', strokeColor: '#c9c9cf', fillStyle: 'solid' },
      { id: 'bg-drawer', type: 'rectangle', x: 944, y: 330, width: 296, height: 374, backgroundColor: '#f0f0f3', strokeColor: '#c9c9cf', fillStyle: 'solid' },
      { id: 'active-row', type: 'rectangle', x: 960, y: 440, width: 264, height: 50, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'song-title', type: 'text', x: 973, y: 454, text: '▸ 午后窗边', fontSize: 16, strokeColor: '#ffffff' },
      { id: 'song-status', type: 'text', x: 1153, y: 456, text: '正在播放', fontSize: 13, strokeColor: '#ffffff' },
    ],
  });
  const queueItems = extractNormalizedSketchItems(musicQueueScene);
  const titleIdx = queueItems.findIndex((s) => s.id === 'song-title');
  const statusIdx = queueItems.findIndex((s) => s.id === 'song-status');
  assert.ok(titleIdx > 0 && statusIdx > 0);

  const resolveAt = (items: NormalizedSketchItem[], idx: number) =>
    resolveSketchLabelColor(items[idx], {
      stroke: items[idx].stroke,
      fill: items[idx].fill,
      fillOpacity: items[idx].fill === 'none' ? 0 : 1,
      preserveStyle: true,
      backdropShapes: items,
      shapeIndex: idx,
    });

  assert.equal(resolveAt(queueItems, titleIdx), '#ffffff', 'white standalone text over dark bar must stay #ffffff');
  assert.equal(resolveAt(queueItems, statusIdx), '#ffffff', 'second white standalone text over dark bar must stay #ffffff');

  // Identical spatial overlay (`diff.unchanged`) must also keep both labels crisp white
  const identicalDiff = analyzeSketchDiff(musicQueueScene, musicQueueScene);
  assert.equal(identicalDiff.identical, true);
  const uTitleIdx = identicalDiff.unchanged.findIndex((s) => s.id === 'song-title');
  const uStatusIdx = identicalDiff.unchanged.findIndex((s) => s.id === 'song-status');
  assert.equal(resolveAt(identicalDiff.unchanged, uTitleIdx), '#ffffff');
  assert.equal(resolveAt(identicalDiff.unchanged, uStatusIdx), '#ffffff');

  // 2. Multi-layer compositing: hachure box over dark card + light gray text over dark card + translucent tint over light card
  const layeredScene = JSON.stringify({
    elements: [
      { id: 'dark-card', type: 'rectangle', x: 272, y: 360, width: 606, height: 159, backgroundColor: '#282828', strokeColor: '#282828', fillStyle: 'solid' },
      { id: 'hachure-cover', type: 'rectangle', x: 289, y: 376, width: 122, height: 125, backgroundColor: '#777777', strokeColor: '#aaaaaa', fillStyle: 'hachure' },
      { id: 'cover-text', type: 'text', x: 315, y: 427, text: '节目封面', fontSize: 16, strokeColor: '#fafafa' },
      { id: 'subtitle-text', type: 'text', x: 433, y: 373, text: '本期节目 · 全长 42 分钟', fontSize: 15, strokeColor: '#dddddd' },
      { id: 'light-hachure-cta', type: 'rectangle', x: 20, y: 20, width: 180, height: 44, backgroundColor: '#9a5a2f', strokeColor: '#9a5a2f', fillStyle: 'hachure', label: { text: '应用全部替代方案' } },
      { id: 'faint-scrim', type: 'rectangle', x: 20, y: 100, width: 180, height: 50, backgroundColor: '#000000', strokeColor: '#000000', fillStyle: 'solid', opacity: 10 },
      { id: 'dark-text-on-scrim', type: 'text', x: 36, y: 116, text: '浅灰遮罩上的深字', fontSize: 14, strokeColor: '#1e1e1e' },
    ],
  });
  const layeredItems = extractNormalizedSketchItems(layeredScene);
  assert.equal(resolveAt(layeredItems, layeredItems.findIndex((s) => s.id === 'cover-text')), '#fafafa', 'off-white text on hachure-over-dark composite must stay #fafafa');
  assert.equal(resolveAt(layeredItems, layeredItems.findIndex((s) => s.id === 'subtitle-text')), '#dddddd', 'light gray text on dark card must stay #dddddd');
  assert.equal(resolveAt(layeredItems, layeredItems.findIndex((s) => s.id === 'light-hachure-cta')), '#242320', 'hachure container over light paper with low-contrast stroke still guards to #242320');
  assert.equal(resolveAt(layeredItems, layeredItems.findIndex((s) => s.id === 'dark-text-on-scrim')), '#1e1e1e', '10%-opacity dark scrim over paper stays light so dark text is not flipped white');

  // 3. Hydrated dark CTA contrast guard + light container inherited border guard + standalone paper/muted text
  const contrastScene = JSON.stringify({
    elements: [
      // Hydrated dark CTA where Excalidraw bound text inherited container.strokeColor = #1f1a16
      { id: 'hyd-cta', type: 'rectangle', x: 80, y: 100, width: 140, height: 50, backgroundColor: '#1f1a16', strokeColor: '#1f1a16', fillStyle: 'solid', versionNonce: 1 },
      { id: 'hyd-cta-bt', type: 'text', containerId: 'hyd-cta', x: 90, y: 112, width: 120, height: 26, text: '锁定本期配方', originalText: '锁定本期配方', fontSize: 18, strokeColor: '#1f1a16', versionNonce: 2 },
      // Light card with low-contrast inherited border stroke
      { id: 'tab-bar', type: 'rectangle', x: 80, y: 180, width: 140, height: 44, backgroundColor: '#e3e3e6', strokeColor: '#c9c9cf', fillStyle: 'solid', label: { text: 'TAB BAR ×4' } },
      // Orphan white text on bare light paper (z-order BEFORE any dark shape)
      { id: 'orphan-white', type: 'text', x: 300, y: 100, text: '纸面白字', fontSize: 16, strokeColor: '#ffffff' },
      // Dark box drawn AFTER orphan-white (must NOT count as backdrop for earlier z-order text!)
      { id: 'later-dark', type: 'rectangle', x: 280, y: 90, width: 140, height: 50, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      // White card with intentional muted gray timestamp standalone text
      { id: 'white-card', type: 'rectangle', x: 300, y: 200, width: 160, height: 60, backgroundColor: '#ffffff', strokeColor: '#dddddd', fillStyle: 'solid' },
      { id: 'muted-ts', type: 'text', x: 320, y: 220, text: '2 小时前', fontSize: 13, strokeColor: '#9ca3af' },
    ],
  });
  const contrastItems = extractNormalizedSketchItems(contrastScene);
  assert.equal(resolveAt(contrastItems, contrastItems.findIndex((s) => s.id === 'hyd-cta')), '#ffffff', 'hydrated dark-on-dark CTA must still flip to #ffffff');
  assert.equal(resolveAt(contrastItems, contrastItems.findIndex((s) => s.id === 'tab-bar')), '#242320', 'low-contrast light container bound text must still guard to #242320');
  assert.equal(resolveAt(contrastItems, contrastItems.findIndex((s) => s.id === 'orphan-white')), '#242320', 'white standalone text on bare paper (with dark shape drawn later) must guard to #242320');
  assert.equal(resolveAt(contrastItems, contrastItems.findIndex((s) => s.id === 'muted-ts')), '#9ca3af', 'intentional muted gray standalone metadata on white card must stay #9ca3af');

  // 4. Non-rect shapes (ellipse, diamond), rotated dark rect, transparent outlined pill over dark bar, top-left transparent frame, arrow halo
  const geomScene = JSON.stringify({
    elements: [
      { id: 'dark-ellipse', type: 'ellipse', x: 0, y: 0, width: 120, height: 120, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'in-ellipse', type: 'text', x: 45, y: 50, width: 30, height: 20, text: '播放', fontSize: 14, strokeColor: '#ffffff' },
      { id: 'corner-of-ellipse', type: 'text', x: 2, y: 2, width: 12, height: 12, text: '角', fontSize: 12, strokeColor: '#ffffff' },
      { id: 'dark-diamond', type: 'diamond', x: 200, y: 0, width: 120, height: 120, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'in-diamond', type: 'text', x: 245, y: 50, width: 30, height: 20, text: '判断', fontSize: 14, strokeColor: '#ffffff' },
      { id: 'corner-of-diamond', type: 'text', x: 204, y: 4, width: 12, height: 12, text: '外', fontSize: 12, strokeColor: '#ffffff' },
      { id: 'rot-bar', type: 'rectangle', x: 400, y: 40, width: 160, height: 40, angle: Math.PI / 2, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      // After 90deg rotation around (480, 60), bar spans x:[460..500], y:[-20..140]
      { id: 'in-rot', type: 'text', x: 470, y: 100, width: 20, height: 16, text: '内', fontSize: 14, strokeColor: '#ffffff' },
      { id: 'out-rot', type: 'text', x: 410, y: 52, width: 20, height: 16, text: '外', fontSize: 14, strokeColor: '#ffffff' },
      // Transparent outlined pill overlaid on dark bar
      { id: 'dark-header', type: 'rectangle', x: 0, y: 200, width: 300, height: 60, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'ghost-pill', type: 'rectangle', x: 180, y: 214, width: 90, height: 32, backgroundColor: 'transparent', strokeColor: '#ffffff', label: { text: '切换', strokeColor: '#ffffff' } },
      // Arrow over dark bar still uses #fcfbf9 halo
      { id: 'arr-over-dark', type: 'arrow', x: 20, y: 230, points: [[0, 0], [120, 0]], strokeColor: '#ffffff', label: { text: '跳转', strokeColor: '#ffffff' } },
      // Small dark badge in center of a large transparent top-left frame must not fool the top-left title
      { id: 'center-dark', type: 'rectangle', x: 650, y: 250, width: 100, height: 60, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'outer-frame', type: 'rectangle', x: 500, y: 150, width: 400, height: 260, backgroundColor: 'transparent', strokeColor: '#ffffff', label: { text: '外框标题', textAlign: 'left', verticalAlign: 'top', strokeColor: '#ffffff' } },
    ],
  });
  const geomItems = extractNormalizedSketchItems(geomScene);
  assert.equal(resolveAt(geomItems, geomItems.findIndex((s) => s.id === 'in-ellipse')), '#ffffff');
  assert.equal(resolveAt(geomItems, geomItems.findIndex((s) => s.id === 'corner-of-ellipse')), '#242320');
  assert.equal(resolveAt(geomItems, geomItems.findIndex((s) => s.id === 'in-diamond')), '#ffffff');
  assert.equal(resolveAt(geomItems, geomItems.findIndex((s) => s.id === 'corner-of-diamond')), '#242320');
  assert.equal(resolveAt(geomItems, geomItems.findIndex((s) => s.id === 'in-rot')), '#ffffff');
  assert.equal(resolveAt(geomItems, geomItems.findIndex((s) => s.id === 'out-rot')), '#242320');
  assert.equal(resolveAt(geomItems, geomItems.findIndex((s) => s.id === 'ghost-pill')), '#ffffff');
  assert.equal(resolveAt(geomItems, geomItems.findIndex((s) => s.id === 'arr-over-dark')), '#242320');
  assert.equal(resolveAt(geomItems, geomItems.findIndex((s) => s.id === 'outer-frame')), '#242320');

  // 5. Color parser & edge fallbacks (rgba, 8-digit hex, hsl/hsla, named CSS, unknown CSS color, missing backdropShapes, forceLabelColor)
  assert.deepEqual(parseSketchColorRgba('#fff'), [1, 1, 1, 1]);
  assert.deepEqual(parseSketchColorRgba('#00000080')?.slice(0, 3), [0, 0, 0]);
  assert.ok(Math.abs((parseSketchColorRgba('#00000080')?.[3] ?? 0) - 128 / 255) < 1e-6);
  assert.deepEqual(parseSketchColorRgba('rgba(28, 27, 26, 0.5)'), [28 / 255, 27 / 255, 26 / 255, 0.5]);
  assert.deepEqual(parseSketchColorRgba('rgb(255 255 255 / 50%)'), [1, 1, 1, 0.5]);
  assert.deepEqual(parseSketchColorRgba('hsl(0, 0%, 10%)'), [0.1, 0.1, 0.1, 1]);
  assert.deepEqual(parseSketchColorRgba('hsla(120deg 100% 50% / 50%)'), [0, 1, 0, 0.5]);
  assert.deepEqual(parseSketchColorRgba('navy'), [0, 0, 128 / 255, 1]);
  assert.deepEqual(parseSketchColorRgba('transparent'), [0, 0, 0, 0]);
  assert.equal(parseSketchColorRgba('oklch(0.2 0 0)'), null);
  assert.equal(parseSketchColorRgba('var(--bg-dark)'), null);
  assert.equal(parseSketchColorRgba('rgb(255, 0, 0 / 0.5)'), null);
  assert.equal(parseSketchColorRgba('none'), null);
  assert.equal(parseSketchColorRgba(''), null);

  const unknownBackdropItems = extractNormalizedSketchItems(
    JSON.stringify({
      elements: [
        { id: 'var-box', type: 'rectangle', x: 0, y: 0, width: 200, height: 60, backgroundColor: 'var(--bg-dark)', strokeColor: '#111111' },
        { id: 'text-on-var', type: 'text', x: 20, y: 20, text: '未知底色白字', strokeColor: '#ffffff' },
      ],
    })
  );
  assert.equal(sampleSketchBackdropRgb(unknownBackdropItems[1], unknownBackdropItems, 1), null);
  assert.equal(resolveAt(unknownBackdropItems, 1), '#ffffff', 'unknown covering CSS color must not clobber white text');
  assert.equal(
    resolveSketchLabelColor(queueItems[titleIdx], { stroke: '#ffffff', fill: 'none' }),
    '#ffffff',
    'omitting backdropShapes on fill=none must not assume white paper and clobber white text'
  );
  assert.equal(
    resolveSketchLabelColor(queueItems[titleIdx], {
      stroke: '#ffffff',
      fill: 'none',
      forceLabelColor: '#991b1b',
      backdropShapes: queueItems,
      shapeIndex: titleIdx,
    }),
    '#991b1b',
    'forceLabelColor must always take precedence'
  );
  assert.equal(pointInSketchShape(50, 50, queueItems[titleIdx]), false, 'text items are not area-filling backdrop shapes');

  // 6. Wiring contract in VersionVisualStage.tsx
  const repoRoot = path.resolve(process.cwd());
  const stageSrc = await fs.readFile(
    path.join(repoRoot, 'apps/web/src/components/od/VersionVisualStage.tsx'),
    'utf8'
  );
  assert.match(stageSrc, /backdropShapes:\s*shapes,\s*\n\s*shapeIndex:\s*idx,/);
  assert.match(stageSrc, /backdropShapes:\s*diff\.unchanged,\s*\n\s*shapeIndex:\s*idx,/);
  assert.match(stageSrc, /computeSketchLabelSurfaceLuminance\(s, opts\)/);
  assert.match(stageSrc, /guardSketchLabelColorContrast\(s, candidate, bgLum\)/);
});

test('Sketch SVG contrast edge cases and live VersionVisualStage SVG rendering across preview, split, slider, and overlay', async () => {
  const resolveAt = (items: NormalizedSketchItem[], idx: number) =>
    resolveSketchLabelColor(items[idx], {
      stroke: items[idx].stroke,
      fill: items[idx].fill,
      fillOpacity: items[idx].fill === 'none' ? 0 : 1,
      preserveStyle: true,
      backdropShapes: items,
      shapeIndex: idx,
    });

  // 1. Rotated standalone white text inside vertical dark sidebar vs crossing thin horizontal dark strip
  const rotatedScene = JSON.stringify({
    elements: [
      { id: 'vbar', type: 'rectangle', x: 80, y: 80, width: 40, height: 200, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'vtxt', type: 'text', x: 40, y: 170, width: 120, height: 20, angle: Math.PI / 2, textAlign: 'left', text: '正在播放列表', fontSize: 16, strokeColor: '#ffffff' },
      { id: 'hbar', type: 'rectangle', x: 320, y: 165, width: 160, height: 30, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'vtxt-out', type: 'text', x: 340, y: 170, width: 120, height: 20, angle: Math.PI / 2, textAlign: 'left', text: '跨出细条的白字', fontSize: 16, strokeColor: '#ffffff' },
    ],
  });
  const rotItems = extractNormalizedSketchItems(rotatedScene);
  const vtxtIdx = rotItems.findIndex((s) => s.id === 'vtxt');
  const vtxtPts = getSketchLabelSamplePoints(rotItems[vtxtIdx]);
  assert.equal(vtxtPts.length, 3);
  for (const [px, py] of vtxtPts) {
    assert.ok(Math.abs(px - 100) < 0.5, '90deg rotated text sample points must align along x=100');
    assert.ok(py >= 120 && py <= 240, '90deg rotated text sample points must span vertical sidebar y');
  }
  assert.equal(resolveAt(rotItems, vtxtIdx), '#ffffff', 'rotated white text inside vertical dark sidebar stays #ffffff');
  assert.equal(resolveAt(rotItems, rotItems.findIndex((s) => s.id === 'vtxt-out')), '#242320', 'rotated white text mostly sticking out onto light paper guards to #242320');

  // 2. Rounded rectangle corners (`roundness: true`) exclude clipped outer corners while preserving interior arc
  const roundedScene = JSON.stringify({
    elements: [
      { id: 'rcard', type: 'rectangle', x: 0, y: 0, width: 120, height: 120, roundness: { type: 3 }, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      // rx=20 corner circle centered at (20, 20): (3, 3) is distance 24.04 > 20 (outside!), (7, 7) is 18.38 <= 20 (inside!)
      { id: 'out-w', type: 'text', x: -3, y: -3, width: 12, height: 12, text: '1', fontSize: 10, strokeColor: '#ffffff' },
      { id: 'out-d', type: 'text', x: -3, y: -3, width: 12, height: 12, text: '2', fontSize: 10, strokeColor: '#1e1e1e' },
      { id: 'in-w', type: 'text', x: 1, y: 1, width: 12, height: 12, text: '3', fontSize: 10, strokeColor: '#ffffff' },
    ],
  });
  const roundItems = extractNormalizedSketchItems(roundedScene);
  assert.equal(pointInSketchShape(3, 3, roundItems[0]), false, '(3,3) lies outside rx=20 rounded corner');
  assert.equal(pointInSketchShape(7, 7, roundItems[0]), true, '(7,7) lies inside rx=20 rounded corner');
  assert.equal(resolveAt(roundItems, roundItems.findIndex((s) => s.id === 'out-w')), '#242320');
  assert.equal(resolveAt(roundItems, roundItems.findIndex((s) => s.id === 'out-d')), '#1e1e1e');
  assert.equal(resolveAt(roundItems, roundItems.findIndex((s) => s.id === 'in-w')), '#ffffff');

  // 3. Multi-point median sampling ignores tiny contrasting decorations overlapping exact center
  const decoScene = JSON.stringify({
    elements: [
      { id: 'wcard', type: 'rectangle', x: 80, y: 80, width: 320, height: 80, backgroundColor: '#ffffff', strokeColor: '#dddddd', fillStyle: 'solid' },
      { id: 'tiny-dark', type: 'rectangle', x: 215, y: 95, width: 10, height: 30, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'wide-dark-title', type: 'text', x: 100, y: 100, width: 240, height: 22, text: '专辑详情与播放队列信息', fontSize: 16, strokeColor: '#1e1e1e' },
      { id: 'dbar', type: 'rectangle', x: 80, y: 200, width: 320, height: 80, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'tiny-dot', type: 'ellipse', x: 215, y: 225, width: 10, height: 10, backgroundColor: '#ffffff', strokeColor: '#ffffff', fillStyle: 'solid' },
      { id: 'wide-white-title', type: 'text', x: 100, y: 220, width: 240, height: 22, text: '午后窗边 · 正在播放', fontSize: 16, strokeColor: '#ffffff' },
    ],
  });
  const decoItems = extractNormalizedSketchItems(decoScene);
  assert.equal(resolveAt(decoItems, decoItems.findIndex((s) => s.id === 'wide-dark-title')), '#1e1e1e', 'tiny center divider must not flip dark title white on white card');
  assert.equal(resolveAt(decoItems, decoItems.findIndex((s) => s.id === 'wide-white-title')), '#ffffff', 'tiny center white dot must not flip white title dark on dark bar');

  // 4. Mid-dark non-downgrade, translucent/transparent candidates, hsl/named CSS colors, and unknown CSS variable candidates
  const colorEdgeScene = JSON.stringify({
    elements: [
      { id: 'mid-gray', type: 'rectangle', x: 0, y: 0, width: 200, height: 50, backgroundColor: '#808080', strokeColor: '#1e1e1e', fillStyle: 'solid', label: { text: '音量控制', strokeColor: '#1e1e1e' } },
      { id: 'ghost-dark', type: 'rectangle', x: 0, y: 70, width: 200, height: 50, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid', label: { text: '低透明白字', strokeColor: 'rgba(255,255,255,0.12)' } },
      { id: 'solid-alpha-dark', type: 'rectangle', x: 0, y: 140, width: 200, height: 50, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid', label: { text: '高透明白字', strokeColor: 'rgba(255,255,255,0.85)' } },
      { id: 'ghost-light', type: 'rectangle', x: 0, y: 210, width: 200, height: 50, backgroundColor: '#ffffff', strokeColor: '#dddddd', fillStyle: 'solid', label: { text: '低透明黑字', strokeColor: 'rgba(0,0,0,0.08)' } },
      { id: 'hsl-dark-cta', type: 'rectangle', x: 240, y: 0, width: 200, height: 50, backgroundColor: 'hsl(0, 0%, 10%)', strokeColor: '#1f1a16', fillStyle: 'solid', label: { text: '立即订阅', strokeColor: '#1f1a16' } },
      { id: 'hsl-white-paper', type: 'text', x: 240, y: 80, text: '纸面白字', strokeColor: 'hsl(0, 0%, 100%)' },
      { id: 'navy-cta', type: 'rectangle', x: 240, y: 140, width: 200, height: 50, backgroundColor: 'navy', strokeColor: '#1c1b1a', fillStyle: 'solid', label: { text: '深蓝按钮', strokeColor: '#1c1b1a' } },
      { id: 'dark-var', type: 'rectangle', x: 240, y: 210, width: 200, height: 50, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid', label: { text: 'CSS变量色', strokeColor: 'var(--accent)' } },
    ],
  });
  const ceItems = extractNormalizedSketchItems(colorEdgeScene);
  assert.equal(resolveAt(ceItems, ceItems.findIndex((s) => s.id === 'mid-gray')), '#1e1e1e', '#1e1e1e on #808080 (4.22x) must not downgrade to #ffffff (3.95x)');
  assert.equal(resolveAt(ceItems, ceItems.findIndex((s) => s.id === 'ghost-dark')), '#ffffff', 'low-alpha white on dark card must be rescued');
  assert.equal(resolveAt(ceItems, ceItems.findIndex((s) => s.id === 'solid-alpha-dark')), 'rgba(255,255,255,0.85)', 'high-contrast translucent white on dark card is preserved');
  assert.equal(resolveAt(ceItems, ceItems.findIndex((s) => s.id === 'ghost-light')), '#242320', 'low-alpha dark on white card must be rescued');
  assert.equal(resolveAt(ceItems, ceItems.findIndex((s) => s.id === 'hsl-dark-cta')), '#ffffff', 'hsl dark hydrated CTA must guard to #ffffff');
  assert.equal(resolveAt(ceItems, ceItems.findIndex((s) => s.id === 'hsl-white-paper')), '#242320', 'hsl white text on paper must guard to #242320');
  assert.equal(resolveAt(ceItems, ceItems.findIndex((s) => s.id === 'navy-cta')), '#ffffff', 'CSS named dark card must guard dark text to #ffffff');
  assert.equal(resolveAt(ceItems, ceItems.findIndex((s) => s.id === 'dark-var')), 'var(--accent)', 'unrecognized CSS variable candidate must not be clobbered on dark surface');
  assert.equal(
    resolveSketchLabelColor(ceItems[ceItems.findIndex((s) => s.id === 'ghost-light')], {
      stroke: 'transparent',
      fill: '#ffffff',
      fillOpacity: 1,
    }),
    '#242320',
    'fully transparent candidate on light card must guard to #242320'
  );

  // 5. Real React SSR rendering of <VersionVisualStage> across preview, split, slider, identical overlay, and real-diff overlay
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { VersionVisualStage } = await import('../apps/web/src/components/od/VersionVisualStage.tsx');

  const fullStageScene = JSON.stringify({
    elements: [
      { id: 'bg-phone', type: 'rectangle', x: 932, y: 96, width: 320, height: 640, backgroundColor: '#ffffff', strokeColor: '#c9c9cf', fillStyle: 'solid' },
      { id: 'active-row', type: 'rectangle', x: 960, y: 440, width: 264, height: 50, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'song-title', type: 'text', x: 973, y: 454, text: '▸ 午后窗边', fontSize: 16, strokeColor: '#ffffff' },
      { id: 'song-status', type: 'text', x: 1153, y: 456, text: '正在播放', fontSize: 13, strokeColor: '#ffffff' },
      { id: 'hyd-cta', type: 'rectangle', x: 960, y: 520, width: 180, height: 48, backgroundColor: '#1f1a16', strokeColor: '#1f1a16', fillStyle: 'solid', versionNonce: 1 },
      { id: 'hyd-cta-bt', type: 'text', containerId: 'hyd-cta', x: 970, y: 530, width: 160, height: 26, text: '锁定本期配方', originalText: '锁定本期配方', fontSize: 16, strokeColor: '#1f1a16', versionNonce: 2 },
      { id: 'vbar', type: 'rectangle', x: 80, y: 80, width: 40, height: 200, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', fillStyle: 'solid' },
      { id: 'vtxt', type: 'text', x: 40, y: 170, width: 120, height: 20, angle: Math.PI / 2, textAlign: 'left', text: '竖排侧栏', fontSize: 16, strokeColor: '#ffffff' },
    ],
  });

  const extractTextFills = (html: string, label: string): string[] => {
    const out: string[] = [];
    for (const m of html.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/g)) {
      if (m[2].includes(label)) {
        const fillMatch = /\bfill="([^"]+)"/.exec(m[1]);
        if (fillMatch) out.push(fillMatch[1]);
      }
    }
    return out;
  };

  for (const mode of ['preview', 'split', 'slider', 'overlay'] as const) {
    const markup = renderToStaticMarkup(
      React.createElement(VersionVisualStage, {
        kind: 'sketch',
        viewMode: mode,
        beforeContent: fullStageScene,
        afterContent: fullStageScene,
        beforeLabel: '音乐播放器灰盒线框',
        afterLabel: '音乐播放器灰盒线框',
        inspectedContent: fullStageScene,
        inspectedLabel: '音乐播放器灰盒线框',
        viewport: 'desktop',
      })
    );
    const expectedCount = mode === 'split' || mode === 'slider' ? 2 : 1;
    assert.deepEqual(
      extractTextFills(markup, '▸ 午后窗边'),
      Array(expectedCount).fill('#ffffff'),
      `${mode}: rendered SVG must fill ▸ 午后窗边 with #ffffff`
    );
    assert.deepEqual(
      extractTextFills(markup, '正在播放'),
      Array(expectedCount).fill('#ffffff'),
      `${mode}: rendered SVG must fill 正在播放 with #ffffff`
    );
    assert.deepEqual(
      extractTextFills(markup, '锁定本期配方'),
      Array(expectedCount).fill('#ffffff'),
      `${mode}: rendered SVG must guard hydrated dark CTA to #ffffff`
    );
    assert.deepEqual(
      extractTextFills(markup, '竖排侧栏'),
      Array(expectedCount).fill('#ffffff'),
      `${mode}: rendered SVG must keep rotated vertical white label #ffffff`
    );
    // Verify rotated standalone text rotates around geometric box center (100, 180), not left edge x=40
    assert.match(
      markup,
      /transform="rotate\(90\.0\d 100 180\)"/,
      `${mode}: rotated standalone text must pivot around box center (100, 180)`
    );
  }

  // Non-identical spatial overlay still renders muted dark unchanged labels (#5c5a54) and green added labels (#14532d)
  const evolvedScene = JSON.stringify({
    elements: [
      ...JSON.parse(fullStageScene).elements,
      { id: 'added-pill', type: 'rectangle', x: 960, y: 600, width: 120, height: 36, backgroundColor: '#1c1b1a', strokeColor: '#1c1b1a', label: { text: '新增按钮', strokeColor: '#ffffff' } },
    ],
  });
  const diffOverlayMarkup = renderToStaticMarkup(
    React.createElement(VersionVisualStage, {
      kind: 'sketch',
      viewMode: 'overlay',
      beforeContent: fullStageScene,
      afterContent: evolvedScene,
      beforeLabel: 'V1',
      afterLabel: 'V2',
      inspectedContent: evolvedScene,
      inspectedLabel: 'V2',
      viewport: 'desktop',
    })
  );
  assert.deepEqual(extractTextFills(diffOverlayMarkup, '▸ 午后窗边'), ['#5c5a54']);
  assert.deepEqual(extractTextFills(diffOverlayMarkup, '新增按钮'), ['#14532d']);
});

test('Multi-page data integrity: rename versions[].filePath persists across PUT patch, delete auto-backs up unarchived HTML losslessly, and streaming merge preserves groupId/groupLabel', () => {
  const vIndex = makeVersion({
    id: 'v-idx',
    filePath: 'index.html',
    label: '首页初版',
    content: '<html><head><title>工作台首页</title></head><body><a href="old-detail.html">详情</a></body></html>',
  });
  const vOldDetail = makeVersion({
    id: 'v-old-detail',
    filePath: 'old-detail.html',
    label: '旧详情初版',
    content: '<html><head><title>任务详情</title></head><body><h1>旧详情</h1></body></html>',
  });

  const baseProject: ProjectRecord = {
    id: 'proj-mp-ver',
    workspaceId: 'ws-test',
    name: '多页版本测试',
    slug: 'mp-ver',
    activeStage: 'prototype',
    productGraph: {
      brief: '多页产品原型',
      designSystemSlug: 'vercel',
      tensionCards: [],
      activeTensionId: null,
      genuiSurfaces: [],
      screens: [
        { id: 'scr-1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '首页' },
        { id: 'scr-2', code: '02', title: '任务详情', route: '/old-detail', filePath: 'old-detail.html', purpose: '详情' },
      ],
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
    },
    sketchSceneJson: '{}',
    activeScreenFilePath: 'old-detail.html',
    files: {
      'index.html': vIndex.content,
      'old-detail.html': '<html><head><title>任务详情（未归档草稿）</title></head><body><h1>未归档修改</h1></body></html>',
    },
    versions: [vIndex, vOldDetail],
    activeVersionByKey: {
      'index.html': 'v-idx',
      'old-detail.html': 'v-old-detail',
    },
    comments: [],
    critiques: [],
    messages: [],
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  };

  // 1. Rename old-detail.html -> detail.html and round-trip through computeProjectPatch + applyProjectPatch
  const renameRes = rewriteScreenReferencesInProject(baseProject, 'old-detail.html', {
    newFilePath: 'detail.html',
    newTitle: '工单详情',
  });
  assert.equal(renameRes.changed, true);
  assert.equal(renameRes.resolvedFilePath, 'detail.html');
  assert.equal(renameRes.rewrittenLinksCount, 1);

  const patch = computeProjectPatch(baseProject, renameRes.project);
  const persistedAfterRename = applyProjectPatch(baseProject, patch);
  const migratedVer = persistedAfterRename.versions.find((v) => v.id === 'v-old-detail');
  assert.equal(
    migratedVer?.filePath,
    'detail.html',
    'applyProjectPatch MUST persist renamed versions[].filePath instead of reverting to old-detail.html'
  );
  assert.equal(persistedAfterRename.activeVersionByKey?.['detail.html'], 'v-old-detail');
  assert.equal(persistedAfterRename.activeVersionByKey?.['old-detail.html'], undefined);

  // 2. Delete detail.html while live HTML has unarchived edits -> automatic lossless backup snapshot created
  const delRes = deleteScreenFromProject(persistedAfterRename, 'detail.html');
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.createdBackupSnapshot, true);
  assert.equal(delRes.project.files['detail.html'], undefined);
  assert.equal(delRes.project.activeVersionByKey?.['detail.html'], undefined);
  const backupSnap = delRes.project.versions.find(
    (v) => v.filePath === 'detail.html' && v.branchName === 'backup'
  );
  assert.ok(backupSnap, 'Expected automatic backup snapshot before deleting dirty screen');
  assert.equal(extractHtmlTitle(backupSnap.content), '任务详情（未归档草稿）');
  assert.equal(backupSnap.parentVersionId, 'v-old-detail');

  // 3. Re-add an already-archived screen and delete it -> ZERO redundant backup snapshot
  const alreadyArchived: ProjectRecord = {
    ...delRes.project,
    files: {
      ...delRes.project.files,
      'detail.html': backupSnap.content,
    },
    productGraph: {
      ...delRes.project.productGraph,
      screens: [
        ...delRes.project.productGraph.screens,
        { id: 'scr-rev', code: '02', title: '任务详情', route: '/detail', filePath: 'detail.html', purpose: '详情' },
      ],
    },
    activeVersionByKey: {
      ...(delRes.project.activeVersionByKey || {}),
      'detail.html': backupSnap.id,
    },
  };
  const delCleanRes = deleteScreenFromProject(alreadyArchived, 'detail.html');
  assert.equal(delCleanRes.deleted, true);
  assert.equal(delCleanRes.createdBackupSnapshot, false, 'Must not append duplicate backup when already archived');
  assert.equal(delCleanRes.project.versions.length, alreadyArchived.versions.length);

  // 4. Streaming merge preserves end-of-run groupId & groupLabel stamped onto versions already seen mid-stream,
  //    without clobbering concurrent user label/pinned edits.
  const vRun1 = makeVersion({
    id: 'v-run-1',
    filePath: 'index.html',
    label: '首页改版',
    content: '<html><body>V2 index</body></html>',
  });
  const vRun2 = makeVersion({
    id: 'v-run-2',
    filePath: 'pricing.html',
    label: '定价改版',
    content: '<html><body>V2 pricing</body></html>',
  });
  const clientMidStream: ProjectRecord = {
    ...baseProject,
    files: { 'index.html': vRun1.content, 'pricing.html': vRun2.content },
    versions: [
      ...baseProject.versions,
      { ...vRun1, label: '用户改名首页', pinned: true },
      vRun2,
    ],
  };
  const agentFinal: ProjectRecord = {
    ...baseProject,
    files: { 'index.html': vRun1.content, 'pricing.html': vRun2.content },
    versions: [
      ...baseProject.versions,
      { ...vRun1, groupId: 'grp-run-42', groupLabel: '全站视觉升级' },
      { ...vRun2, groupId: 'grp-run-42', groupLabel: '全站视觉升级' },
    ],
    activeVersionByKey: { 'index.html': 'v-run-1', 'pricing.html': 'v-run-2' },
  };
  const mergedFinal = mergeAgentResultIntoLatestProject(
    clientMidStream,
    agentFinal,
    'prototype',
    baseProject
  );
  const mergedV1 = mergedFinal.versions.find((v) => v.id === 'v-run-1');
  const mergedV2 = mergedFinal.versions.find((v) => v.id === 'v-run-2');
  assert.equal(mergedV1?.groupId, 'grp-run-42');
  assert.equal(mergedV1?.groupLabel, '全站视觉升级');
  assert.equal(mergedV1?.label, '用户改名首页', 'Concurrent user rename must survive groupId fill');
  assert.equal(mergedV1?.pinned, true, 'Concurrent user pin must survive groupId fill');
  assert.equal(mergedV2?.groupId, 'grp-run-42');
});

test('buildVersionTreeGraph supports multi-page screen ordering, Chinese title & groupLabel search, isRemovedFromLive badges, and burst protection for grouped snapshots', () => {
  const baseTs = Date.parse('2026-11-28T10:00:00.000Z');
  const mkTs = (sec: number) => new Date(baseTs + sec * 1000).toISOString();

  const versions: ArtifactVersionRecord[] = [
    makeVersion({ id: 'v-leg', filePath: 'legacy.html', label: '旧版落地页', createdAt: mkTs(0) }),
    makeVersion({ id: 'v-d1', filePath: 'dashboard.html', label: '微调 1', createdAt: mkTs(10) }),
    makeVersion({
      id: 'v-d2',
      parentVersionId: 'v-d1',
      filePath: 'dashboard.html',
      label: '微调 2',
      createdAt: mkTs(20),
    }),
    makeVersion({
      id: 'v-d3-grp',
      parentVersionId: 'v-d2',
      filePath: 'dashboard.html',
      label: '全站定稿 · 数据总览',
      groupId: 'grp-release',
      groupLabel: '全站发布基线',
      createdAt: mkTs(30),
    }),
    makeVersion({
      id: 'v-p1-grp',
      filePath: 'pricing.html',
      label: '全站定稿 · 套餐定价',
      groupId: 'grp-release',
      groupLabel: '全站发布基线',
      createdAt: mkTs(30),
    }),
    makeVersion({
      id: 'v-d4',
      parentVersionId: 'v-d3-grp',
      filePath: 'dashboard.html',
      label: '微调 4',
      createdAt: mkTs(40),
    }),
    makeVersion({
      id: 'v-d5',
      parentVersionId: 'v-d4',
      filePath: 'dashboard.html',
      label: '微调 5',
      createdAt: mkTs(50),
    }),
    makeVersion({
      id: 'v-d6',
      parentVersionId: 'v-d5',
      filePath: 'dashboard.html',
      label: '最新总览',
      createdAt: mkTs(60),
    }),
  ];

  const screens = [
    { filePath: 'dashboard.html', title: '数据总览', code: '01' },
    { filePath: 'pricing.html', title: '套餐定价', code: '02' },
  ];
  const currentFiles = {
    'dashboard.html': versions[versions.length - 1].content,
    'pricing.html': versions[4].content,
  };

  const g = buildVersionTreeGraph(versions, {
    currentFiles,
    screens,
    collapseMicroEdits: true,
  });

  // 1. filePaths follows ScreenSpec order first, then deleted historical files
  assert.deepEqual(g.filePaths, ['dashboard.html', 'pricing.html', 'legacy.html']);

  // 2. isRemovedFromLive accurately marks deleted legacy.html vs live files
  assert.equal(g.metaById.get('v-leg')?.isRemovedFromLive, true);
  assert.equal(Boolean(g.metaById.get('v-d6')?.isRemovedFromLive), false);
  assert.equal(Boolean(g.metaById.get('v-p1-grp')?.isRemovedFromLive), false);

  // When currentFiles is omitted, isRemovedFromLive stays falsy (never false-positive)
  const gNoLive = buildVersionTreeGraph(versions, { screens });
  assert.equal(Boolean(gNoLive.metaById.get('v-leg')?.isRemovedFromLive), false);

  // 3. groupSize computed accurately; in `全部页面` view same-groupId snapshots form 1 batch row (never buried inside a burst)
  assert.equal(g.metaById.get('v-d3-grp')?.groupSize, 2);
  assert.equal(g.metaById.get('v-p1-grp')?.groupSize, 2);
  assert.equal(g.metaById.get('v-d1')?.groupSize, undefined);
  const groupRow = g.rows.find((r) => r.kind === 'group');
  assert.ok(groupRow && groupRow.kind === 'group', 'Same-groupId multi-page snapshots collapse into 1 batch row in 全部页面 view');
  assert.equal(groupRow.groupLabel, '全站发布基线');
  assert.deepEqual(
    groupRow.versions.map((v) => v.id),
    ['v-d3-grp', 'v-p1-grp'],
    'Batch row orders member pages according to ScreenSpec order'
  );
  // When filtered to a specific page, batch row degrades cleanly to an ordinary version row
  const gSinglePage = buildVersionTreeGraph(versions, {
    currentFiles,
    screens,
    filterFilePath: 'dashboard.html',
    collapseMicroEdits: true,
  });
  assert.equal(gSinglePage.rows.some((r) => r.kind === 'group'), false);
  assert.ok(
    gSinglePage.rows.some((r) => r.kind === 'version' && r.meta.version.id === 'v-d3-grp'),
    'Grouped snapshot degrades cleanly to single version row when filtered to a specific page'
  );

  // 4. Search matches Chinese screen title and groupLabel
  const byTitle = buildVersionTreeGraph(versions, { currentFiles, screens, searchQuery: '套餐定价' });
  assert.equal(byTitle.filteredCount, 1);
  assert.equal(byTitle.rows[0]?.kind === 'version' && byTitle.rows[0].meta.version.id, 'v-p1-grp');

  const byGroupLabel = buildVersionTreeGraph(versions, {
    currentFiles,
    screens,
    searchQuery: '全站发布基线',
  });
  assert.equal(byGroupLabel.filteredCount, 2);
});

test('detectHtmlDeclarativeViewStates, extractHtmlNavTargets, and analyzePrototypeDiff surface 4-state slots, JS hooks, and cross-page navigation deltas', () => {
  const beforeHtml = `<!doctype html>
  <html><head><title>订单中心</title></head><body>
    <!-- data-hidesign-state-view="error" __HIDESIGN_SET_STATE__ -->
    <nav>
      <a href="index.html">首页</a>
      <button data-nav-target="./legacy.html?tab=1#top">旧报表</button>
      <a href="https://example.com/external.html">外链</a>
      <a href="#section">锚点</a>
    </nav>
    <main data-hidesign-main="true">
      <div data-hidesign-state-view="populated"><h1>订单列表</h1></div>
    </main>
  </body></html>`;

  const afterHtml = `<!doctype html>
  <html><head><title>订单中心</title></head><body>
    <nav>
      <a href="index.html">首页</a>
      <button data-nav-target="detail.html?id=42">详情</button>
    </nav>
    <main data-hidesign-main="true">
      <div data-hidesign-state-view="populated"><h1>订单列表</h1></div>
      <div data-hidesign-state-view="empty"><p>暂无订单</p></div>
      <div data-hidesign-state-view="loading"><p>加载中</p></div>
    </main>
    <script>
      window.__HIDESIGN_SET_STATE__ = function(mode){};
      function goPay(){ window.HiDesignNav.go('./checkout.html#pay'); }
    </script>
  </body></html>`;

  const beforeStateInfo = detectHtmlDeclarativeViewStates(beforeHtml);
  assert.deepEqual(beforeStateInfo.states, ['populated']);
  assert.equal(beforeStateInfo.hasJsHook, false, 'HTML comments must NOT trigger hasJsHook or fake slots');
  assert.equal(beforeStateInfo.nativeStates.empty, false);

  const afterStateInfo = detectHtmlDeclarativeViewStates(afterHtml);
  assert.deepEqual(afterStateInfo.states, ['populated', 'empty', 'loading']);
  assert.equal(afterStateInfo.hasJsHook, true);
  assert.equal(afterStateInfo.nativeStates.error, true, 'JS hook grants native support across states');

  assert.deepEqual(extractHtmlNavTargets(beforeHtml), ['index.html', 'legacy.html']);
  assert.deepEqual(extractHtmlNavTargets(afterHtml), ['checkout.html', 'detail.html', 'index.html']);

  const diff = analyzePrototypeDiff(beforeHtml, afterHtml);
  assert.deepEqual(diff.viewStates.added, ['empty', 'loading']);
  assert.deepEqual(diff.viewStates.removed, []);
  assert.equal(diff.viewStates.hasJsHookBefore, false);
  assert.equal(diff.viewStates.hasJsHookAfter, true);
  assert.deepEqual(diff.navLinks.added, ['checkout.html', 'detail.html']);
  assert.deepEqual(diff.navLinks.removed, ['legacy.html']);
  assert.ok(
    diff.summaryHighlights.some((h) => h.includes('原生业务态 +2')),
    `Expected summaryHighlights to include view state delta: ${JSON.stringify(diff.summaryHighlights)}`
  );
  assert.ok(
    diff.summaryHighlights.some((h) => h.includes('跨页跳转 +2/-1')),
    `Expected summaryHighlights to include nav links delta: ${JSON.stringify(diff.summaryHighlights)}`
  );
});

test('buildVersionPreviewSrcDoc supports orthogonal 4-state & light/dark live postMessage sync, pre-body HiDesignNav/HiDesignStore runtime stub, and faithful auto-theme restoration in VM', () => {
  const sampleHtml = `<!doctype html>
  <html lang="zh-CN" data-theme="light">
  <head><style>:root { --bg: #ffffff; }</style></head>
  <body>
    <main data-hidesign-main="true">
      <div data-hidesign-state-view="populated">正常数据</div>
      <div data-hidesign-state-view="empty">原生空态</div>
    </main>
    <script>window.HiDesignStore.set('boot', 'ok');</script>
  </body>
  </html>`;

  const defaultTweaks = {
    densityScale: 1 as const,
    fontMood: 'design-system' as const,
    darkMode: false,
  };
  const tokensCss = ':root { --bg: #faf9f6; --surface: #ffffff; --fg: #181715; }';

  // 1. Default auto polarity keeps #hidesign-version-tweaks omitted (back-compat invariant)
  const autoDoc = buildVersionPreviewSrcDoc(sampleHtml, tokensCss, defaultTweaks, 'before', {
    viewState: 'populated',
    themePolarity: 'auto',
    filePath: 'pricing.html',
  });
  assert.equal(autoDoc.includes('id="hidesign-version-tweaks"'), false);
  assert.ok(autoDoc.includes('data-hidesign-vdiff-runtime-stub'));
  assert.ok(
    autoDoc.indexOf('data-hidesign-vdiff-runtime-stub') <
      autoDoc.indexOf("window.HiDesignStore.set('boot', 'ok')"),
    'Pre-body HiDesignNav/HiDesignStore runtime stub must execute before page body scripts'
  );

  // 2. Explicit dark + empty preview injects theme attrs, dark tweaks CSS, and state attr
  const darkEmptyDoc = buildVersionPreviewSrcDoc(sampleHtml, tokensCss, defaultTweaks, 'preview', {
    viewState: 'empty',
    themePolarity: 'dark',
    filePath: 'pricing.html',
  });
  assert.match(darkEmptyDoc, /<html[^>]*data-hidesign-state="empty"/);
  assert.match(darkEmptyDoc, /<html[^>]*data-theme="dark"/);
  assert.match(darkEmptyDoc, /<html[^>]*class="[^"]*\bdark\b/);
  assert.ok(darkEmptyDoc.includes('id="hidesign-version-tweaks"'));

  // 3. Extract and execute BOTH pre-body stub and trailing vdiff shim in node:vm
  const stubMatch = darkEmptyDoc.match(
    /<script data-hidesign-vdiff-runtime-stub>([\s\S]*?)<\/script>/
  );
  const shimMatch = darkEmptyDoc.match(/<script data-hidesign-vdiff-shim>([\s\S]*?)<\/script>/);
  assert.ok(stubMatch && shimMatch, 'Both runtime stub and vdiff shim scripts must be present');

  const attrs = new Map<string, string>([
    ['data-theme', 'dark'],
    ['data-mode', 'dark'],
    ['data-hidesign-state', 'empty'],
  ]);
  const classes = new Set<string>(['dark']);
  const createdById = new Map<string, Record<string, unknown>>();
  const postedMessages: Array<Record<string, unknown>> = [];
  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();

  const makeMockEl = (tag: string) => {
    const elAttrs = new Map<string, string>();
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id: '',
      innerHTML: '',
      textContent: '',
      style: {} as Record<string, string>,
      parentNode: null as unknown,
      nextSibling: null,
      setAttribute(k: string, v: string) {
        elAttrs.set(k, String(v));
      },
      getAttribute(k: string) {
        return elAttrs.get(k) ?? null;
      },
      appendChild(child: Record<string, unknown>) {
        if (child && typeof child.id === 'string' && child.id) {
          createdById.set(child.id, child);
        }
        return child;
      },
      insertBefore(child: Record<string, unknown>) {
        if (child && typeof child.id === 'string' && child.id) {
          createdById.set(child.id, child);
        }
        return child;
      },
    };
    return el;
  };

  const mockHead = makeMockEl('head');
  const mockBody = makeMockEl('body');
  const mockMain = makeMockEl('main');
  mockMain.parentNode = mockBody;
  mockBody.children = [mockMain];
  mockBody.firstElementChild = mockMain;

  const mockDocEl = {
    style: { colorScheme: '' },
    classList: {
      add(c: string) {
        classes.add(c);
      },
      remove(c: string) {
        classes.delete(c);
      },
      contains(c: string) {
        return classes.has(c);
      },
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, String(v));
    },
    getAttribute(k: string) {
      return attrs.get(k) ?? null;
    },
    removeAttribute(k: string) {
      attrs.delete(k);
    },
    scrollHeight: 800,
    clientHeight: 600,
    scrollWidth: 1280,
    clientWidth: 1280,
    scrollTop: 0,
    scrollLeft: 0,
  };

  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 1;
    },
    cancelAnimationFrame: () => {},
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    CustomEvent: class MockCustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  };
  const mockDocument = {
    readyState: 'complete',
    documentElement: mockDocEl,
    head: mockHead,
    body: mockBody,
    scrollingElement: mockDocEl,
    createElement: (tag: string) => makeMockEl(tag),
    getElementById: (id: string) => createdById.get(id) || null,
    querySelector: (sel: string) => {
      if (sel === '[data-hidesign-main]') return mockMain;
      if (sel === '[data-hidesign-state-view="empty"]') return { tagName: 'DIV' };
      return null;
    },
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };
  const mockWindow: Record<string, unknown> = {
    document: mockDocument,
    innerHeight: 600,
    innerWidth: 1280,
    scrollY: 0,
    scrollX: 0,
    scrollTo: () => {},
    getComputedStyle: () => ({ overflowY: 'auto', overflowX: 'hidden' }),
    parent: {
      postMessage: (msg: Record<string, unknown>) => postedMessages.push(msg),
    },
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    dispatchEvent: () => true,
    CustomEvent: sandbox.CustomEvent,
  };
  sandbox.window = mockWindow;
  sandbox.document = mockDocument;
  sandbox.self = mockWindow;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(stubMatch[1], ctx);
  // Page body script using HiDesignStore & HiDesignNav must work with zero ReferenceError
  vm.runInContext(
    `window.HiDesignStore.set('boot', 'ok'); window.__testScreen = window.HiDesignNav.getCurrentScreen();`,
    ctx
  );
  assert.equal(mockWindow.__testScreen, 'pricing.html');
  const storeApi = mockWindow.HiDesignStore as { get: (k: string) => unknown };
  assert.equal(storeApi.get('boot'), 'ok');

  const navApi = mockWindow.HiDesignNav as { go: (t: string) => boolean };
  assert.equal(navApi.go('./detail.html?id=9'), true);
  assert.ok(
    postedMessages.some(
      (m) => m.type === 'HIDESIGN_VDIFF_NAVIGATE' && m.slot === 'preview' && m.targetScreen === 'detail.html'
    ),
    'HiDesignNav.go must post normalized HIDESIGN_VDIFF_NAVIGATE message'
  );

  // Execute trailing shim
  vm.runInContext(shimMatch[1], ctx);
  assert.equal(attrs.get('data-hidesign-state'), 'empty');
  assert.equal(attrs.get('data-hidesign-state-native'), 'true');

  // Switch live to `loading` (no native loading slot) -> fallback overlay renders!
  const msgListeners = winListeners.get('message') || [];
  assert.ok(msgListeners.length >= 1);
  for (const fn of msgListeners) {
    fn({ data: { type: 'HIDESIGN_VDIFF_SET_STATE', mode: 'loading' } });
  }
  assert.equal(attrs.get('data-hidesign-state'), 'loading');
  assert.equal(attrs.get('data-hidesign-state-native'), 'false');
  const overlayEl = createdById.get('hidesign-version-state-overlay');
  assert.ok(overlayEl && String(overlayEl.innerHTML).includes('data-hidesign-recover="populated"'));

  // Simulate click on fallback recovery button -> returns to populated + posts HIDESIGN_VDIFF_STATE_RECOVERED
  let prevented = false;
  for (const fn of docListeners.get('click') || []) {
    fn({
      preventDefault: () => {
        prevented = true;
      },
      target: {
        closest: (sel: string) =>
          sel === '[data-hidesign-recover]'
            ? { getAttribute: () => 'populated' }
            : null,
      },
    });
  }
  assert.equal(prevented, true);
  assert.equal(attrs.get('data-hidesign-state'), 'populated');
  assert.ok(
    postedMessages.some(
      (m) =>
        m.type === 'HIDESIGN_VDIFF_STATE_RECOVERED' &&
        m.slot === 'preview' &&
        m.targetState === 'populated'
    )
  );

  // Live theme toggle: dark -> light -> auto must faithfully restore snapshot's original data-theme="light"
  const lightCss = buildExplicitTweaksCss(defaultTweaks, tokensCss, 'light');
  for (const fn of msgListeners) {
    fn({
      data: {
        type: 'HIDESIGN_VDIFF_SET_THEME',
        polarity: 'light',
        effectivePolarity: 'light',
        tweaksCss: lightCss,
      },
    });
  }
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(classes.has('dark'), false);

  for (const fn of msgListeners) {
    fn({
      data: {
        type: 'HIDESIGN_VDIFF_SET_THEME',
        polarity: 'auto',
        effectivePolarity: 'light',
        tweaksCss: '',
      },
    });
  }
  assert.equal(
    attrs.get('data-theme'),
    'light',
    'Switching back to auto must preserve snapshot original data-theme="light" instead of stripping it'
  );
  assert.equal(attrs.get('data-mode'), undefined);
});

test('End-to-end streamCloudDesignAgent stamps shared groupId/groupLabel across surviving multi-page updates and omits groupId on single-page edits', async () => {
  const makeBaseProject = (): ProjectRecord => ({
    id: 'proj-agent-grp',
    workspaceId: 'ws-test',
    name: '多页联动快照测试',
    slug: 'agent-grp',
    activeStage: 'prototype',
    productGraph: {
      brief: 'SaaS 控制台多页应用',
      designSystemSlug: 'vercel',
      tensionCards: [],
      activeTensionId: null,
      genuiSurfaces: [],
      screens: [],
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      prototypeConfig: { architecture: 'multi-page' },
    },
    sketchSceneJson: '{}',
    activeScreenFilePath: '',
    files: {},
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  });

  // Case 1: Multi-page run (write index, write pricing, write temp, patch pricing, rename pricing -> plans, delete temp)
  let stepMulti = 0;
  const multiModel = new MockLanguageModelV1({
    doStream: async () => {
      stepMulti += 1;
      if (stepMulti === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'm1',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  title: '总览首页',
                  label: '创建首页',
                  html: '<!doctype html><html><head><title>总览首页</title></head><body><main><a href="pricing.html">定价</a></main></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'm2',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'pricing.html',
                  title: '套餐定价',
                  label: '创建定价页',
                  html: '<!doctype html><html><head><title>套餐定价</title></head><body><main><h1>定价方案</h1></main></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'm3',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'temp.html',
                  title: '临时页',
                  label: '创建临时页',
                  html: '<!doctype html><html><head><title>临时页</title></head><body><main>临时</main></body></html>',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 50, completionTokens: 50 } },
            ],
          }),
        };
      }
      if (stepMulti === 2) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'm4',
                toolName: 'patch_html',
                args: JSON.stringify({
                  filePath: 'pricing.html',
                  search: '<h1>定价方案</h1>',
                  replace: '<h1>企业版定价方案</h1>',
                  label: '细化定价标题',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'm5',
                toolName: 'rename_screen',
                args: JSON.stringify({
                  filePath: 'pricing.html',
                  newFilePath: 'plans.html',
                  newTitle: '企业套餐',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'm6',
                toolName: 'delete_html',
                args: JSON.stringify({ filePath: 'temp.html' }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 50, completionTokens: 50 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已完成多页原型搭建。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 50, completionTokens: 20 } },
          ],
        }),
      };
    },
  });

  const multiRes = await streamCloudDesignAgent(
    makeBaseProject(),
    {
      projectId: 'proj-agent-grp',
      stage: 'prototype',
      prompt: '生成首页与企业套餐多页原型',
    },
    () => {},
    undefined,
    { model: multiModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: false }
  );

  const grouped = multiRes.project.versions.filter((v) => Boolean(v.groupId));
  assert.equal(grouped.length, 2, 'Only the 2 surviving final versions (index.html + plans.html) should be grouped');
  assert.equal(grouped[0].groupId, grouped[1].groupId);
  assert.deepEqual(grouped.map((v) => v.filePath).sort(), ['index.html', 'plans.html']);
  assert.equal(grouped[0].groupLabel, '生成首页与企业套餐多页原型');
  // Intermediate pre-patch version of plans.html and deleted temp.html must NOT carry groupId
  const ungroupedPlans = multiRes.project.versions.filter(
    (v) => v.filePath === 'plans.html' && !v.groupId
  );
  assert.equal(ungroupedPlans.length, 1);
  const deletedTemp = multiRes.project.versions.filter((v) => v.filePath === 'temp.html');
  assert.ok(deletedTemp.length >= 1);
  assert.ok(deletedTemp.every((v) => !v.groupId));

  // Case 2: Single-page run must NOT stamp groupId
  let stepSingle = 0;
  const singleModel = new MockLanguageModelV1({
    doStream: async () => {
      stepSingle += 1;
      if (stepSingle === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 's1',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  title: '单页总览',
                  label: '创建单页',
                  html: '<!doctype html><html><head><title>单页总览</title></head><body><main>单页内容</main></body></html>',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 40, completionTokens: 40 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已完成单页生成。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 40, completionTokens: 15 } },
          ],
        }),
      };
    },
  });

  const singleRes = await streamCloudDesignAgent(
    makeBaseProject(),
    {
      projectId: 'proj-agent-grp',
      stage: 'prototype',
      prompt: '生成单页首页',
    },
    () => {},
    undefined,
    { model: singleModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: false }
  );
  assert.equal(singleRes.project.versions.length, 1);
  assert.equal(singleRes.project.versions[0].groupId, undefined);
});

test('VersionVisualStage SSR renders orthogonal state/theme preview controls & states/nav summary, and VersionTreeModal/OpenDesignApp satisfy multi-page group contracts', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { VersionVisualStage } = await import('../apps/web/src/components/od/VersionVisualStage.tsx');

  const protoA = `<!doctype html><html><head><title>首页</title></head><body><main data-hidesign-main="true"><div data-hidesign-state-view="populated"><a href="old.html">旧页</a></div></main></body></html>`;
  const protoB = `<!doctype html><html><head><title>首页</title></head><body><main data-hidesign-main="true"><div data-hidesign-state-view="populated"><button data-nav-target="pricing.html">定价</button></div><div data-hidesign-state-view="empty">空态</div></main></body></html>`;

  const splitMarkup = renderToStaticMarkup(
    React.createElement(VersionVisualStage, {
      kind: 'prototype',
      viewMode: 'split',
      viewport: 'desktop',
      beforeContent: protoA,
      afterContent: protoB,
      beforeLabel: '首页 V1',
      afterLabel: '首页 V2',
      beforeFilePath: 'index.html',
      afterFilePath: 'index.html',
      inspectedContent: protoB,
      inspectedLabel: '首页 V2',
      inspectedFilePath: 'index.html',
      previewViewState: 'empty',
      onPreviewViewStateChange: () => {},
      previewThemePolarity: 'dark',
      onPreviewThemePolarityChange: () => {},
    })
  );
  assert.match(splitMarkup, /data-version-preview-controls="true"/);
  assert.ok(splitMarkup.includes('视图态'));
  assert.ok(splitMarkup.includes('A 兜底 · B 原生'));
  assert.ok(splitMarkup.includes('主题'));
  assert.ok(splitMarkup.includes('深色'));

  const summaryMarkup = renderToStaticMarkup(
    React.createElement(VersionVisualStage, {
      kind: 'prototype',
      viewMode: 'summary',
      viewport: 'desktop',
      beforeContent: protoA,
      afterContent: protoB,
      beforeLabel: '首页 V1',
      afterLabel: '首页 V2',
      inspectedContent: protoB,
      inspectedLabel: '首页 V2',
    })
  );
  assert.match(summaryMarkup, /data-version-summary-states-nav="true"/);
  assert.ok(summaryMarkup.includes('原生业务态与跨页跳转'));
  assert.ok(summaryMarkup.includes('pricing.html'));
  assert.ok(summaryMarkup.includes('old.html'));

  const [modalSrc, appSrc] = await Promise.all([
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/VersionTreeModal.tsx'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);

  assert.match(modalSrc, /data-version-group-bar="true"/);
  assert.match(modalSrc, /ALL_PROTOTYPE_TARGET_KEY/);
  assert.match(modalSrc, /找回此页面/);
  assert.match(modalSrc, /恢复整组/);
  assert.match(modalSrc, /onPreviewViewStateChange/);
  assert.match(modalSrc, /onPreviewThemePolarityChange/);
  assert.match(modalSrc, /onPreviewNavigateTarget/);

  assert.match(appSrc, /onRestoreGroup=/);
  assert.match(appSrc, /input\.kind === 'prototype_batch'/);
  assert.match(appSrc, /groupId: _omittedGroupId/);
  assert.match(appSrc, /extractHtmlTitle\(ver\.content\)/);
  assert.match(appSrc, /entryFilePath=\{resolveEntryScreenFilePath\(activeProject\)\}/);
  assert.match(appSrc, /initialViewState=\{prototypeViewState\}/);
});

test('Review Regression 1: Multi-step SSE streaming with advancing stepBase cleanly applies write -> patch -> rename -> delete -> groupId without ghost screens, version drift, or deleted-version resurrection', async () => {
  const preExistingPricingVer = makeVersion({
    id: 'v-pre-pricing',
    filePath: 'pricing.html',
    label: '初始定价页',
    content: '<!doctype html><html><head><title>旧定价</title></head><body><main><h1>旧定价</h1></main></body></html>',
    createdAt: '2026-11-28T00:00:00.000Z',
  });
  const preExistingDeletedByUserVer = makeVersion({
    id: 'v-user-will-delete',
    filePath: 'index.html',
    label: '旧首页草稿',
    content: '<!doctype html><html><head><title>旧首页</title></head><body><main>old</main></body></html>',
    createdAt: '2026-11-28T00:01:00.000Z',
  });
  const baseProject: ProjectRecord = {
    id: 'proj-sse-stream',
    workspaceId: 'ws-test',
    name: '多步流式合并回归测试',
    slug: 'sse-stream',
    activeStage: 'prototype',
    productGraph: {
      brief: '多页 SaaS',
      designSystemSlug: 'vercel',
      tensionCards: [],
      activeTensionId: null,
      genuiSurfaces: [],
      screens: [
        { id: 'scr-idx', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '首页' },
        { id: 'scr-price', code: '02', title: '定价', route: '/pricing', filePath: 'pricing.html', purpose: '定价' },
      ],
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
    },
    sketchSceneJson: '{}',
    activeScreenFilePath: 'index.html',
    files: {
      'index.html': preExistingDeletedByUserVer.content,
      'pricing.html': preExistingPricingVer.content,
    },
    versions: [preExistingDeletedByUserVer, preExistingPricingVer],
    activeVersionByKey: {
      'index.html': preExistingDeletedByUserVer.id,
      'pricing.html': preExistingPricingVer.id,
    },
    comments: [],
    critiques: [],
    messages: [],
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  };

  let step = 0;
  const mockModel = new MockLanguageModelV1({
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
                toolCallId: 'r1',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  title: '产品首页',
                  label: '更新首页',
                  html: '<!doctype html><html><head><title>产品首页</title></head><body><main><a href="pricing.html">查看套餐</a></main></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'r2',
                toolName: 'patch_html',
                args: JSON.stringify({
                  filePath: 'pricing.html',
                  search: '<h1>旧定价</h1>',
                  replace: '<h1>企业版套餐</h1>',
                  label: '升级定价页文案',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'r3',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'scratch.html',
                  title: '草稿页',
                  label: '临时草稿',
                  html: '<!doctype html><html><head><title>草稿页</title></head><body><main>草稿</main></body></html>',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 40, completionTokens: 40 } },
            ],
          }),
        };
      }
      if (step === 2) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'r4',
                toolName: 'rename_screen',
                args: JSON.stringify({
                  filePath: 'pricing.html',
                  newFilePath: 'plans.html',
                  newTitle: '企业套餐',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'r5',
                toolName: 'delete_html',
                args: JSON.stringify({ filePath: 'scratch.html' }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 40, completionTokens: 40 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已完成改造。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 30, completionTokens: 15 } },
          ],
        }),
      };
    },
  });

  // Collect JSON-serialized SSE project_update frames just like agentSseResponse.ts does
  const streamedProjectFrames: ProjectRecord[] = [];
  const baseClone: ProjectRecord = JSON.parse(JSON.stringify(baseProject));
  const res = await streamCloudDesignAgent(
    JSON.parse(JSON.stringify(baseProject)),
    {
      projectId: baseProject.id,
      stage: 'prototype',
      prompt: '改造首页并将定价页重构为企业套餐页',
    },
    (ev) => {
      if (ev.type === 'project_update') {
        streamedProjectFrames.push(JSON.parse(JSON.stringify(ev.project)) as ProjectRecord);
      }
    },
    undefined,
    { model: mockModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: false }
  );

  assert.ok(streamedProjectFrames.length >= 4, 'Expected multiple streamed project_update frames');

  // Replay client SSE stream with advancing lastAppliedAgentBase (OpenDesignApp.tsx behavior)
  // AND simulate a mid-run user deletion of `v-user-will-delete` + user label edit on `v-pre-pricing`
  let clientState: ProjectRecord = JSON.parse(JSON.stringify(baseClone));
  let lastAppliedAgentBase: ProjectRecord = baseClone;

  streamedProjectFrames.forEach((frameProj, idx) => {
    if (idx === 1) {
      // Mid-run user action: delete old version & rename label of pre-existing pricing snapshot
      const removed = removeVersionWithReparent(clientState, preExistingDeletedByUserVer.id);
      clientState = {
        ...clientState,
        versions: removed.versions.map((v) =>
          v.id === preExistingPricingVer.id ? { ...v, label: '用户改名里程碑', pinned: true } : v
        ),
        activeVersionByKey: removed.activeVersionByKey,
      };
    }
    const stepBase = lastAppliedAgentBase;
    lastAppliedAgentBase = frameProj;
    clientState = mergeAgentResultIntoLatestProject(clientState, frameProj, 'prototype', stepBase);
  });

  // Final `done` event merge (server final merged project)
  const serverPersisted = mergeAgentResultIntoLatestProject(
    {
      ...baseClone,
      versions: baseClone.versions
        .filter((v) => v.id !== preExistingDeletedByUserVer.id)
        .map((v) =>
          v.id === preExistingPricingVer.id ? { ...v, label: '用户改名里程碑', pinned: true } : v
        ),
    },
    res.project,
    'prototype',
    baseClone
  );
  clientState = mergeAgentResultIntoLatestProject(
    clientState,
    serverPersisted,
    'prototype',
    lastAppliedAgentBase
  );

  // Verify zero ghost files, zero ghost screens, clean activeVersionByKey
  assert.deepEqual(Object.keys(clientState.files).sort(), ['index.html', 'plans.html']);
  assert.deepEqual(
    clientState.productGraph.screens.map((s) => s.filePath).sort(),
    ['index.html', 'plans.html']
  );
  assert.equal('pricing.html' in (clientState.activeVersionByKey || {}), false);
  assert.equal('scratch.html' in (clientState.activeVersionByKey || {}), false);
  assert.ok(clientState.activeVersionByKey?.['plans.html']);

  // Verify pre-existing AND Step-1 versions of pricing.html migrated to plans.html, while user label/pin survived
  assert.equal(
    clientState.versions.some((v) => v.filePath === 'pricing.html'),
    false,
    'No version should remain stranded on old filename pricing.html'
  );
  const migratedPre = clientState.versions.find((v) => v.id === preExistingPricingVer.id);
  assert.ok(migratedPre);
  assert.equal(migratedPre.filePath, 'plans.html');
  assert.equal(migratedPre.label, '用户改名里程碑');
  assert.equal(migratedPre.pinned, true);

  // Verify user-deleted version was NEVER resurrected
  assert.equal(
    clientState.versions.some((v) => v.id === preExistingDeletedByUserVer.id),
    false,
    'User-deleted snapshot must never be resurrected by streaming merge'
  );

  // Verify end-of-run groupId & groupLabel survived advancing stepBase merges
  const grouped = clientState.versions.filter((v) => Boolean(v.groupId));
  assert.equal(grouped.length, 2, 'Both surviving final snapshots (index.html & plans.html) must retain groupId');
  assert.equal(grouped[0].groupId, grouped[1].groupId);
  assert.deepEqual(grouped.map((v) => v.filePath).sort(), ['index.html', 'plans.html']);
  assert.equal(grouped[0].groupLabel, '改造首页并将定价页重构为企业套餐页');

  // Verify true rename content conflict invariant is STILL preserved (user edits old file + Agent rewrites & renames)
  const conflictUserLatest: ProjectRecord = {
    ...baseClone,
    files: {
      ...baseClone.files,
      'pricing.html': '<!doctype html><html><head><title>用户手工改</title></head><body><main>用户改动</main></body></html>',
    },
  };
  const conflictMerged = mergeAgentResultIntoLatestProject(
    conflictUserLatest,
    res.project,
    'prototype',
    baseClone
  );
  assert.ok('pricing.html' in conflictMerged.files, 'True rename conflict must preserve user-edited old file');
  assert.ok('plans.html' in conflictMerged.files, 'True rename conflict must also keep Agent renamed file');
});

test('Review Regression 2: buildVersionTreeGraph searches deleted-page HTML <title> & Chinese branch names, guards stale removed-page isHead, and extractHtmlNavTargets/analyzePrototypeDiff catch optional-chaining, template literals, and JS-hook-only deltas', () => {
  const vLive = makeVersion({
    id: 'v-live',
    filePath: 'index.html',
    branchName: 'main',
    label: '首页初版',
    content: '<!doctype html><html><head><title>工作台</title></head><body><main>ok</main></body></html>',
    createdAt: '2026-11-28T01:00:00.000Z',
  });
  const vDeleted = makeVersion({
    id: 'v-deleted-bak',
    filePath: 'legacy-checkout.html',
    branchName: 'backup',
    label: '删除前快照',
    content: '<!doctype html><html><head><title>废弃结算页</title></head><body><main>checkout</main></body></html>',
    createdAt: '2026-11-28T02:00:00.000Z',
  });

  // Stale activeVersionByKey pointing at a removed file MUST NOT mark it isHead: true
  const graphAll = buildVersionTreeGraph([vLive, vDeleted], {
    currentFiles: { 'index.html': vLive.content },
    screens: [{ id: 's1', code: '01', title: '工作台', route: '/index', filePath: 'index.html', purpose: '' }],
    activeVersionByKey: { 'index.html': vLive.id, 'legacy-checkout.html': vDeleted.id },
  });
  assert.equal(graphAll.metaById.get(vLive.id)?.isHead, true);
  assert.equal(graphAll.metaById.get(vDeleted.id)?.isRemovedFromLive, true);
  assert.equal(
    graphAll.metaById.get(vDeleted.id)?.isHead,
    false,
    'Removed page with stale activeVersionByKey must never display ghost 当前基线 badge'
  );

  // Search deleted page by its displayed HTML <title>
  const graphByDeletedTitle = buildVersionTreeGraph([vLive, vDeleted], {
    currentFiles: { 'index.html': vLive.content },
    screens: [{ id: 's1', code: '01', title: '工作台', route: '/index', filePath: 'index.html', purpose: '' }],
    searchQuery: '废弃结算页',
  });
  assert.deepEqual(
    graphByDeletedTitle.rows.filter((r) => r.kind === 'version').map((r) => r.id),
    [vDeleted.id]
  );

  // Search by localized Chinese branch name ("自动备份" -> backup, "主干" -> main)
  const graphByZhBranch = buildVersionTreeGraph([vLive, vDeleted], {
    currentFiles: { 'index.html': vLive.content },
    searchQuery: '自动备份',
  });
  assert.deepEqual(
    graphByZhBranch.rows.filter((r) => r.kind === 'version').map((r) => r.id),
    [vDeleted.id]
  );

  // extractHtmlNavTargets catches optional chaining & static template literals
  const navHtml = `<!doctype html><html><body>
    <button onclick="window.HiDesignNav?.go('order-detail.html?id=7')">订单</button>
    <script>
      document.getElementById('x').addEventListener('click', () => {
        HiDesignNav.go(\`billing.html#plan\`);
      });
    </script>
  </body></html>`;
  const targets = extractHtmlNavTargets(navHtml);
  assert.deepEqual(targets, ['billing.html', 'order-detail.html']);

  // analyzePrototypeDiff surfaces JS-hook-only delta when declarative slots are unchanged
  const beforeNoHook = '<!doctype html><html><body><main>列表</main></body></html>';
  const afterJsHook =
    '<!doctype html><html><body><main>列表</main><script>window.addEventListener("hidesign:statechange", () => {});</script></body></html>';
  const hookDiff = analyzePrototypeDiff(beforeNoHook, afterJsHook);
  assert.equal(hookDiff.viewStates.hasJsHookBefore, false);
  assert.equal(hookDiff.viewStates.hasJsHookAfter, true);
  assert.ok(
    hookDiff.summaryHighlights.includes('+ JS 业务态钩子'),
    `Expected summaryHighlights to include JS hook addition: ${JSON.stringify(hookDiff.summaryHighlights)}`
  );
});

test('Review Regression 3: buildVersionPreviewSrcDoc cascade order, inline MANAGED_PREVIEW_TOKEN_KEYS polarity switching, HiDesignNav params/toast, HiDesignStore event, and stopImmediatePropagation in VM', () => {
  const darkDsTokens = ':root { --bg: #0b0b0c; --surface: #151518; --fg: #f4f4f5; --accent: #3b82f6; }';
  const customTweaks = {
    densityScale: 1 as const,
    fontMood: 'design-system' as const,
    darkMode: false,
    accentColor: '#e11d48',
    radiusPx: 14,
  };
  const protoHtml = `<!doctype html>
  <html lang="zh-CN">
  <head>
    <title>暗黑控制台</title>
    <style>html[data-theme="dark"] { --bg: #0b0b0c; } [data-hidesign-state-view="empty"] { display: block; }</style>
  </head>
  <body>
    <main data-hidesign-main="true"><div data-hidesign-state-view="populated">内容</div></main>
    <script>const literal = "<html></head><body>ok</body></html>";</script>
  </body>
  </html>`;

  const srcDoc = buildVersionPreviewSrcDoc(protoHtml, darkDsTokens, customTweaks, 'before', {
    viewState: 'populated',
    themePolarity: 'auto',
    filePath: 'dashboard.html',
    query: '?tab=overview&id=42',
    hash: '#metrics',
  });

  // Cascade order: base tokens BEFORE prototype <style>; tweaks + state-css AFTER prototype <style> and BEFORE first </head>
  const tokensIdx = srcDoc.indexOf('id="hidesign-version-tokens"');
  const protoStyleIdx = srcDoc.indexOf('html[data-theme="dark"] { --bg: #0b0b0c; }');
  const tweaksIdx = srcDoc.indexOf('id="hidesign-version-tweaks"');
  const stateCssIdx = srcDoc.indexOf('id="hidesign-version-state-css"');
  const firstCloseHeadIdx = srcDoc.indexOf('</head>');
  const literalIdx = srcDoc.indexOf('const literal = "<html></head><body>ok</body></html>";');

  assert.ok(tokensIdx > 0 && tokensIdx < protoStyleIdx, 'Base tokens must inject BEFORE prototype <style>');
  assert.ok(
    tweaksIdx > protoStyleIdx && stateCssIdx > protoStyleIdx && stateCssIdx < firstCloseHeadIdx,
    'Tweaks and 4-state overlay CSS must inject AFTER prototype <style> and BEFORE first </head>'
  );
  assert.ok(literalIdx > firstCloseHeadIdx, 'Inline script literal </head> must remain untouched');

  // Execute stub + shim in VM to verify inline style polarity override & clean auto restoration
  const stubMatch = srcDoc.match(/<script data-hidesign-vdiff-runtime-stub>([\s\S]*?)<\/script>/);
  const shimMatch = srcDoc.match(/<script data-hidesign-vdiff-shim>([\s\S]*?)<\/script>/);
  assert.ok(stubMatch && shimMatch);

  const attrs = new Map<string, string>();
  const classes = new Set<string>();
  const inlineVars = new Map<string, string>();
  const postedMessages: Array<Record<string, unknown>> = [];
  const dispatchedEvents: Array<{ type: string; detail: unknown }> = [];
  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();
  const createdById = new Map<string, Record<string, unknown>>();

  const makeMockEl = (tag: string) => {
    const elAttrs = new Map<string, string>();
    return {
      tagName: tag.toUpperCase(),
      id: '',
      innerHTML: '',
      textContent: '',
      style: {} as Record<string, string>,
      parentNode: null as unknown,
      nextSibling: null,
      setAttribute(k: string, v: string) { elAttrs.set(k, String(v)); },
      getAttribute(k: string) { return elAttrs.get(k) ?? null; },
      appendChild(child: Record<string, unknown>) {
        if (child && typeof child.id === 'string' && child.id) createdById.set(child.id, child);
        return child;
      },
      insertBefore(child: Record<string, unknown>) {
        if (child && typeof child.id === 'string' && child.id) createdById.set(child.id, child);
        return child;
      },
    };
  };

  const mockHead = makeMockEl('head');
  const mockBody = makeMockEl('body');
  const mockDocEl = {
    style: {
      colorScheme: '',
      setProperty(k: string, v: string) { inlineVars.set(k, String(v)); },
      removeProperty(k: string) { inlineVars.delete(k); },
    },
    classList: {
      add(c: string) { classes.add(c); },
      remove(c: string) { classes.delete(c); },
      contains(c: string) { return classes.has(c); },
    },
    setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
    getAttribute(k: string) { return attrs.get(k) ?? null; },
    removeAttribute(k: string) { attrs.delete(k); },
    scrollHeight: 800,
    clientHeight: 600,
    scrollWidth: 1280,
    clientWidth: 1280,
    scrollTop: 0,
    scrollLeft: 0,
  };
  const mockDocument = {
    readyState: 'complete',
    documentElement: mockDocEl,
    head: mockHead,
    body: mockBody,
    scrollingElement: mockDocEl,
    createElement: (tag: string) => makeMockEl(tag),
    getElementById: (id: string) => createdById.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };
  const CustomEventCtor = class {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  const mockWindow: Record<string, unknown> = {
    document: mockDocument,
    innerHeight: 600,
    innerWidth: 1280,
    scrollY: 0,
    scrollX: 0,
    scrollTo: () => {},
    getComputedStyle: () => ({ overflowY: 'auto', overflowX: 'hidden' }),
    parent: { postMessage: (msg: Record<string, unknown>) => postedMessages.push(msg) },
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    dispatchEvent: (ev: { type: string; detail: unknown }) => {
      dispatchedEvents.push(ev);
      return true;
    },
    CustomEvent: CustomEventCtor,
  };
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    CustomEvent: CustomEventCtor,
    window: mockWindow,
    document: mockDocument,
    self: mockWindow,
  });

  vm.runInContext(stubMatch[1], ctx);
  vm.runInContext(shimMatch[1], ctx);

  // 1. Initial inline vars applied from customTweaks (accentColor & radiusPx)
  assert.equal(inlineVars.get('--accent'), '#e11d48');
  assert.equal(inlineVars.get('--radius'), '14px');

  // 2. Nav getters reflect initial query/hash, and HiDesignNav.go(target, params) serializes params + triggers toast in non-preview slot
  const navApi = mockWindow.HiDesignNav as {
    getQuery: () => string;
    getParams: () => Record<string, string>;
    getHash: () => string;
    go: (t: string, p?: Record<string, unknown>) => boolean;
  };
  assert.equal(navApi.getQuery(), '?tab=overview&id=42');
  assert.deepEqual({ ...navApi.getParams() }, { tab: 'overview', id: '42' });
  assert.equal(navApi.getHash(), '#metrics');
  assert.equal(navApi.go('detail.html#pricing', { id: 99, plan: 'pro' }), true);
  assert.ok(
    postedMessages.some(
      (m) =>
        m.type === 'HIDESIGN_VDIFF_NAVIGATE' &&
        m.targetScreen === 'detail.html' &&
        m.query === '?id=99&plan=pro' &&
        m.hash === '#pricing'
    ),
    'HiDesignNav.go must serialize params into query and preserve #hash'
  );
  const toastEl = createdById.get('hidesign-vdiff-toast');
  assert.ok(toastEl && String(toastEl.textContent).includes('detail.html'), 'Split slot HiDesignNav.go must surface toast');

  // 3. HiDesignStore.set dispatches hidesign:storechange CustomEvent
  const storeApi = mockWindow.HiDesignStore as { set: (k: string, v: unknown) => void };
  storeApi.set('filter', 'active');
  assert.ok(
    dispatchedEvents.some((e) => e.type === 'hidesign:storechange'),
    'HiDesignStore.set must dispatch hidesign:storechange'
  );

  // 4. [data-nav-target] click calls stopImmediatePropagation to prevent duplicate JS click handlers
  let stoppedImmediate = false;
  for (const fn of docListeners.get('click') || []) {
    fn({
      preventDefault: () => {},
      stopPropagation: () => {},
      stopImmediatePropagation: () => { stoppedImmediate = true; },
      target: {
        closest: (sel: string) =>
          sel === '[data-nav-target]'
            ? { getAttribute: () => 'settings.html?sec=billing#top' }
            : null,
      },
    });
  }
  assert.equal(stoppedImmediate, true, '[data-nav-target] capture listener must stopImmediatePropagation');

  // 5. Live theme switch to forced `light` applies full 35-token inline vars, and returning to `auto`
  // removes polarity overrides while KEEPING non-polarity user tweaks (--accent, --radius)!
  const lightVars = buildExplicitTweaksVars(customTweaks, darkDsTokens, 'light');
  const lightCss = buildExplicitTweaksCss(customTweaks, darkDsTokens, 'light');
  for (const fn of winListeners.get('message') || []) {
    fn({
      data: {
        type: 'HIDESIGN_VDIFF_SET_THEME',
        polarity: 'light',
        effectivePolarity: 'light',
        tweaksCss: lightCss,
        cssVars: lightVars,
      },
    });
  }
  assert.ok(MANAGED_PREVIEW_TOKEN_KEYS.includes('--bg'));
  assert.ok(inlineVars.get('--bg'), 'Forced light must set inline --bg on documentElement.style');
  assert.equal(inlineVars.get('--accent'), '#e11d48');
  assert.equal(attrs.get('data-theme'), 'light');

  const autoVars = buildExplicitTweaksVars(customTweaks, darkDsTokens, 'auto');
  const autoCss = buildExplicitTweaksCss(customTweaks, darkDsTokens, 'auto');
  for (const fn of winListeners.get('message') || []) {
    fn({
      data: {
        type: 'HIDESIGN_VDIFF_SET_THEME',
        polarity: 'auto',
        effectivePolarity: 'dark',
        tweaksCss: autoCss,
        cssVars: autoVars,
      },
    });
  }
  assert.equal(inlineVars.has('--bg'), false, 'Returning to auto must clear inline polarity override --bg');
  assert.equal(inlineVars.get('--accent'), '#e11d48', 'Returning to auto must preserve non-polarity accentColor');
  assert.equal(inlineVars.get('--radius'), '14px', 'Returning to auto must preserve non-polarity radiusPx');
});

test('Review Regression 4: VersionVisualStage missing-side parity & JS-hook summary SSR, VersionTreeModal full multi-page/deleted-page SSR, and OpenDesignApp/Modal contracts', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { VersionVisualStage } = await import('../apps/web/src/components/od/VersionVisualStage.tsx');
  const { VersionTreeModal } = await import('../apps/web/src/components/od/VersionTreeModal.tsx');

  const protoWithEmpty =
    '<!doctype html><html><head><title>首页</title></head><body><main><div data-hidesign-state-view="populated">A</div><div data-hidesign-state-view="empty">无数据</div></main></body></html>';

  // 1. Missing B side (deleted page) must show "A 原生" and NEVER falsely label empty canvas as "B 兜底"
  const missingSideMarkup = renderToStaticMarkup(
    React.createElement(VersionVisualStage, {
      kind: 'prototype',
      viewMode: 'split',
      viewport: 'desktop',
      beforeContent: protoWithEmpty,
      afterContent: '',
      beforeLabel: '已删除页 V1',
      afterLabel: '当前画布',
      inspectedContent: protoWithEmpty,
      inspectedLabel: '已删除页 V1',
      previewViewState: 'empty',
      onPreviewViewStateChange: () => {},
      previewThemePolarity: 'auto',
      onPreviewThemePolarityChange: () => {},
    })
  );
  assert.ok(missingSideMarkup.includes('A 原生'));
  assert.equal(missingSideMarkup.includes('B 兜底'), false, 'Empty/missing B canvas must not be labeled B 兜底');

  // 2. JS-hook-only semantic summary renders clean explanatory badge instead of empty row
  const jsHookSummaryMarkup = renderToStaticMarkup(
    React.createElement(VersionVisualStage, {
      kind: 'prototype',
      viewMode: 'summary',
      viewport: 'desktop',
      beforeContent: '<!doctype html><html><body><main>列表</main></body></html>',
      afterContent:
        '<!doctype html><html><body><main>列表</main><script>window.addEventListener("hidesign:statechange", () => {});</script></body></html>',
      beforeLabel: 'V1',
      afterLabel: 'V2',
      inspectedContent: '',
      inspectedLabel: 'V2',
    })
  );
  assert.ok(jsHookSummaryMarkup.includes('由脚本钩子动态接管 4 态切换'));

  // 3. Full SSR render of VersionTreeModal with multi-page group + deleted page + initialViewport
  const vHome = makeVersion({
    id: 'v-m-home',
    filePath: 'index.html',
    label: '全站改版 · 产品首页',
    groupId: 'grp-demo',
    groupLabel: '全站改版',
    content: protoWithEmpty,
    createdAt: '2026-11-28T03:00:00.000Z',
  });
  const vPlans = makeVersion({
    id: 'v-m-plans',
    filePath: 'plans.html',
    label: '全站改版 · 套餐页',
    groupId: 'grp-demo',
    groupLabel: '全站改版',
    content: '<!doctype html><html><head><title>套餐页</title></head><body><main>Plans</main></body></html>',
    createdAt: '2026-11-28T03:00:00.000Z',
  });
  const vDeleted = makeVersion({
    id: 'v-m-del',
    filePath: 'legacy.html',
    branchName: 'backup',
    label: '删除前备份',
    content: '<!doctype html><html><head><title>旧活动页</title></head><body><main>Old</main></body></html>',
    createdAt: '2026-11-28T02:00:00.000Z',
  });

  const modalMarkup = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      open: true,
      projectName: '测试多页项目',
      versions: [vDeleted, vHome, vPlans],
      currentFiles: { 'index.html': vHome.content, 'plans.html': vPlans.content },
      currentSketchJson: '{}',
      screens: [
        { id: 's1', code: '01', title: '产品首页', route: '/index', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: '套餐页', route: '/plans', filePath: 'plans.html', purpose: '' },
      ],
      entryFilePath: 'index.html',
      initialViewState: 'empty',
      initialViewport: 'mobile',
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      activeVersionByKey: { 'index.html': vHome.id, 'plans.html': vPlans.id },
      tokensCss: ':root { --bg: #ffffff; --fg: #181715; }',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      onClose: () => {},
      onRestore: () => {},
      onRestoreGroup: () => {},
      onFork: () => {},
      onCreateSnapshot: () => {},
    })
  );
  assert.ok(modalMarkup.includes('产品首页'));
  assert.ok(modalMarkup.includes('套餐页'));
  assert.ok(modalMarkup.includes('入口'));
  assert.ok(modalMarkup.includes('已移除'));
  assert.ok(modalMarkup.includes('旧活动页'));
  assert.ok(modalMarkup.includes('全站改版'));
  assert.ok(modalMarkup.includes('包含 2 个页面'));

  // 4. Static regression contracts across VersionTreeModal.tsx and OpenDesignApp.tsx
  const [modalSrc, appSrc] = await Promise.all([
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/VersionTreeModal.tsx'), 'utf8'),
    fs.readFile(path.join(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);
  assert.match(modalSrc, /ensureVersionVisibleInFilters/);
  assert.match(modalSrc, /if \(searchQuery !== deferredSearchQuery\) return;/);
  assert.match(modalSrc, /initialViewport\?: VersionViewportPreset/);
  assert.match(modalSrc, /isCrossPageCompare && rawLeftSide\.filePath/);
  assert.match(appSrc, /let lastAppliedAgentBase = ctx\.baseBeforeRun;/);
  assert.match(appSrc, /const hasLiveTarget =/);
  assert.match(appSrc, /initialViewport=\{prototypeViewportRef\.current\}/);
  assert.match(appSrc, /backedUpVersions\.length > prevVerLen/);
});

test('VersionTreeModal filter bar renders original stage tabs, page dropdown, branch dropdown, and toggle chips cleanly', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const {
    VersionTreeModal,
    resolveEffectiveVersionFilters,
    resolveNextVersionFilters,
  } = await import('../apps/web/src/components/od/VersionTreeModal.tsx');
  const { resolveSelectedOptionLabel } = await import(
    '../apps/web/src/components/od/StudioSelect.tsx'
  );

  const mkHtml = (title: string) =>
    `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1></main></body></html>`;
  const sketchJson = JSON.stringify({
    elements: [{ id: 'r1', type: 'rectangle', x: 0, y: 0, width: 100, height: 60 }],
  });

  const commonProps = {
    open: true,
    projectName: '筛选条测试项目',
    currentFiles: {
      'index.html': mkHtml('产品首页'),
      'plans.html': mkHtml('套餐页'),
      'orders.html': mkHtml('订单页'),
      'settings.html': mkHtml('设置页'),
    },
    currentSketchJson: sketchJson,
    screens: [
      { id: 's1', code: '01', title: '产品首页', route: '/index', filePath: 'index.html', purpose: '' },
      { id: 's2', code: '02', title: '套餐页', route: '/plans', filePath: 'plans.html', purpose: '' },
      { id: 's3', code: '03', title: '订单页', route: '/orders', filePath: 'orders.html', purpose: '' },
      { id: 's4', code: '04', title: '设置页', route: '/settings', filePath: 'settings.html', purpose: '' },
    ],
    activeStage: 'prototype' as const,
    activeScreenFilePath: 'index.html',
    tokensCss: ':root { --bg: #ffffff; }',
    tweaks: { densityScale: 1, fontMood: 'design-system' as const, darkMode: false },
    onClose: () => {},
    onRestore: () => {},
    onFork: () => {},
  };

  // 1. Multi-page (4 live + 1 deleted) + sketch + backup + pinned + custom fork:
  //    renders [全部 | 原型 | 草图] + [全部页面 (5)] + [全部分支] + milestones, collapse & backup chips
  const multiVersions: ArtifactVersionRecord[] = [
    makeVersion({ id: 'p1', filePath: 'index.html', branchName: 'main', label: '首页初版', content: mkHtml('产品首页'), pinned: true }),
    makeVersion({ id: 'p2', filePath: 'plans.html', branchName: 'main', label: '套餐页', content: mkHtml('套餐页') }),
    makeVersion({ id: 'p3', filePath: 'orders.html', branchName: 'main', label: '订单页', content: mkHtml('订单页') }),
    makeVersion({ id: 'p4', filePath: 'settings.html', branchName: 'main', label: '设置页', content: mkHtml('设置页') }),
    makeVersion({ id: 'p-del', filePath: 'legacy.html', branchName: 'main', label: '旧页面', content: mkHtml('旧活动页') }),
    makeVersion({ id: 'p1-fork', parentVersionId: 'p1', filePath: 'index.html', branchName: '方案-2', label: '深色方案', content: mkHtml('深色首页') }),
    makeVersion({ id: 'pbak', filePath: 'index.html', branchName: 'backup', label: '恢复前自动备份', content: mkHtml('产品首页旧') }),
    makeVersion({
      id: 'sk1',
      kind: 'excalidraw_scene',
      stage: 'sketch',
      filePath: 'sketch.excalidraw.json',
      branchName: 'sketch',
      label: '草图布局',
      content: sketchJson,
    }),
  ];
  const ssrMulti = renderToStaticMarkup(
    React.createElement(VersionTreeModal, { ...commonProps, versions: multiVersions })
  );
  // Original segmented stage tabs with matched h-6 height & shrink-0
  const stageGroupMatch = ssrMulti.match(/<div[^>]*aria-label="按内容阶段筛选"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(stageGroupMatch, 'stage segmented tabs must render');
  assert.ok(stageGroupMatch[0].includes('h-6'), 'stage segmented tabs must align at h-6');
  assert.ok(stageGroupMatch[0].includes('shrink-0'), 'stage segmented tabs must not shrink');
  assert.ok(stageGroupMatch[1].includes('>全部<'));
  assert.ok(stageGroupMatch[1].includes('>原型<'));
  assert.ok(stageGroupMatch[1].includes('>草图<'));

  // Original page dropdown with count + deleted page suffix
  const pageSelectMatch = ssrMulti.match(/<select[^>]*aria-label="按页面筛选"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(pageSelectMatch, 'page dropdown must render when >1 prototype pages exist');
  assert.ok(pageSelectMatch[1].includes('全部页面 (5)'));
  assert.ok(pageSelectMatch[1].includes('产品首页 · index.html'));
  assert.ok(pageSelectMatch[1].includes('旧活动页 · legacy.html (已移除)'));

  // Original branch dropdown with all graph branches
  const branchSelectMatch = ssrMulti.match(/<select[^>]*aria-label="按分支筛选"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(branchSelectMatch, 'branch dropdown must render when >1 branches exist');
  assert.ok(branchSelectMatch[1].includes('>全部分支<'));
  assert.ok(branchSelectMatch[1].includes('>主干<'));
  assert.ok(branchSelectMatch[1].includes('>方案-2<'));
  assert.ok(branchSelectMatch[1].includes('>草图<'));
  assert.ok(branchSelectMatch[1].includes('>自动备份<'));

  // Unified scope dropdown UI must be completely absent
  assert.equal(ssrMulti.includes('aria-label="按范围或页面筛选"'), false);
  assert.equal(ssrMulti.includes('原型 · 全部页面'), false);
  assert.equal(ssrMulti.includes('指定原型页面'), false);

  // Original chips row (milestones + auto-collapsed micro-edits for >=8 versions + hide backups)
  assert.ok(ssrMulti.includes('data-version-chip-row="true"'));
  assert.ok(ssrMulti.includes('里程碑 (1)'));
  assert.ok(ssrMulti.includes('已聚合微调'));
  assert.ok(ssrMulti.includes('隐藏自动备份 (1)'));

  // 2. Single-page, single-branch, <8 versions, 0 pinned, 0 backups:
  //    renders stage tabs, hides page/branch dropdowns and empty chip row
  const vSingle = makeVersion({ id: 'v-single', filePath: 'index.html', branchName: 'main', content: mkHtml('首页') });
  const ssrSingle = renderToStaticMarkup(
    React.createElement(VersionTreeModal, { ...commonProps, versions: [vSingle] })
  );
  assert.ok(ssrSingle.includes('aria-label="按内容阶段筛选"'));
  assert.equal(ssrSingle.includes('aria-label="按页面筛选"'), false);
  assert.equal(ssrSingle.includes('aria-label="按分支筛选"'), false);
  assert.equal(ssrSingle.includes('data-version-chip-row="true"'), false);

  // 3. Asymmetric facet visibility:
  //    a) 2 pages + 1 branch -> page dropdown shown, branch dropdown hidden
  const ssrTwoPagesOneBranch = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      ...commonProps,
      versions: [multiVersions[0], multiVersions[1]],
    })
  );
  assert.ok(ssrTwoPagesOneBranch.includes('aria-label="按页面筛选"'));
  assert.equal(ssrTwoPagesOneBranch.includes('aria-label="按分支筛选"'), false);
  assert.ok(ssrTwoPagesOneBranch.includes('里程碑 (1)'));
  assert.equal(ssrTwoPagesOneBranch.includes('隐藏自动备份'), false);

  //    b) 1 page + 2 system branches (main + backup, 0 custom user branches, 0 pinned) ->
  //       redundant [全部分支 ▾] dropdown hidden, backup chip shown, page dropdown & milestone chip hidden
  const ssrOnePageTwoBranches = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      ...commonProps,
      versions: [vSingle, multiVersions[6]],
    })
  );
  assert.equal(ssrOnePageTwoBranches.includes('aria-label="按页面筛选"'), false);
  assert.equal(
    ssrOnePageTwoBranches.includes('aria-label="按分支筛选"'),
    false,
    'Branch filter dropdown stays hidden when only built-in auto branches (main + backup) exist'
  );
  assert.ok(ssrOnePageTwoBranches.includes('隐藏自动备份 (1)'));
  assert.equal(ssrOnePageTwoBranches.includes('里程碑 ('), false);

  //    c) Sketch-only multi-branch -> stage tabs + branch dropdown shown, page dropdown hidden
  const skFork = makeVersion({
    id: 'sk2',
    kind: 'excalidraw_scene',
    stage: 'sketch',
    filePath: 'sketch.excalidraw.json',
    branchName: '草图方案-2',
    label: '草图分支',
    content: sketchJson,
  });
  const ssrSketchMultiBranch = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      ...commonProps,
      versions: [multiVersions[7], skFork],
    })
  );
  assert.equal(ssrSketchMultiBranch.includes('aria-label="按页面筛选"'), false);
  assert.ok(ssrSketchMultiBranch.includes('aria-label="按分支筛选"'));
  assert.ok(ssrSketchMultiBranch.includes('>草图方案-2<'));

  // 4. Empty versions list renders cleanly without crashing and hides page/branch/chips
  const ssrEmpty = renderToStaticMarkup(
    React.createElement(VersionTreeModal, { ...commonProps, versions: [] })
  );
  assert.ok(ssrEmpty.includes('aria-label="按内容阶段筛选"'));
  assert.equal(ssrEmpty.includes('aria-label="按页面筛选"'), false);
  assert.equal(ssrEmpty.includes('aria-label="按分支筛选"'), false);
  assert.equal(ssrEmpty.includes('data-version-chip-row="true"'), false);

  // 5. StudioSelect.resolveSelectedOptionLabel resolves nested options & stale fallback cleanly
  const sampleTree = React.createElement(
    React.Fragment,
    null,
    React.createElement('option', { value: 'all' }, '全部页面 (', 4, ')'),
    React.createElement('option', { value: 'plans.html' }, '套餐页 · plans.html'),
    React.createElement('option', { value: 'legacy.html' }, '旧活动页 · legacy.html', ' (已移除)')
  );
  assert.equal(resolveSelectedOptionLabel(sampleTree, 'all'), '全部页面 (4)');
  assert.equal(resolveSelectedOptionLabel(sampleTree, 'plans.html'), '套餐页 · plans.html');
  assert.equal(resolveSelectedOptionLabel(sampleTree, 'legacy.html'), '旧活动页 · legacy.html (已移除)');
  assert.equal(resolveSelectedOptionLabel(sampleTree, 'deleted-other.html'), '全部页面 (4)');

  // 6. Interactive filter transitions + synchronous stale reconciliation + buildVersionTreeGraph integration
  const baseFilters = {
    filterStage: 'all' as const,
    filterFilePath: 'all',
    filterBranch: 'all',
    onlyPinned: false,
    hideBackups: false,
    collapseMicroEdits: false,
  };

  // 6a. Select page -> click 草图 -> return to 全部: page resets on 草图 and stays 'all' on 全部
  const afterPage = resolveNextVersionFilters(multiVersions, baseFilters, {
    type: 'filePath',
    filePath: 'plans.html',
  });
  assert.equal(afterPage.filterFilePath, 'plans.html');
  const afterSketchTab = resolveNextVersionFilters(multiVersions, afterPage, {
    type: 'stage',
    stage: 'sketch',
  });
  assert.equal(afterSketchTab.filterStage, 'sketch');
  assert.equal(afterSketchTab.filterFilePath, 'all');
  const afterBackToAll = resolveNextVersionFilters(multiVersions, afterSketchTab, {
    type: 'stage',
    stage: 'all',
  });
  assert.equal(afterBackToAll.filterStage, 'all');
  assert.equal(afterBackToAll.filterFilePath, 'all');

  // 6b. System branch conflicts resolve cleanly without dead-end 0-row contradictions:
  //     - main branch -> click 草图 clears branch to 'all' (unless a sketch version actually uses 'main')
  const onMainBranch = resolveNextVersionFilters(multiVersions, baseFilters, {
    type: 'branch',
    branch: 'main',
  });
  const mainToSketch = resolveNextVersionFilters(multiVersions, onMainBranch, {
    type: 'stage',
    stage: 'sketch',
  });
  assert.equal(mainToSketch.filterStage, 'sketch');
  assert.equal(mainToSketch.filterBranch, 'all');
  assert.equal(
    buildVersionTreeGraph(multiVersions, { ...mainToSketch }).filteredCount,
    1,
    'switching from main branch to 草图 must show sketch snapshots instead of empty dead-end'
  );

  //     - sketch branch -> click 原型 or select plans.html clears branch to 'all'
  const onSketchBranch = resolveNextVersionFilters(multiVersions, baseFilters, {
    type: 'branch',
    branch: 'sketch',
  });
  const sketchBranchToProto = resolveNextVersionFilters(multiVersions, onSketchBranch, {
    type: 'stage',
    stage: 'prototype',
  });
  assert.equal(sketchBranchToProto.filterStage, 'prototype');
  assert.equal(sketchBranchToProto.filterBranch, 'all');
  const sketchBranchToPlans = resolveNextVersionFilters(multiVersions, onSketchBranch, {
    type: 'filePath',
    filePath: 'plans.html',
  });
  assert.equal(sketchBranchToPlans.filterFilePath, 'plans.html');
  assert.equal(sketchBranchToPlans.filterBranch, 'all');

  //     - prototype+plans -> pick sketch branch resets stage & filePath so sketch snapshots render
  const protoPlansToSketchBranch = resolveNextVersionFilters(
    multiVersions,
    { ...baseFilters, filterStage: 'prototype', filterFilePath: 'plans.html' },
    { type: 'branch', branch: 'sketch' }
  );
  assert.equal(protoPlansToSketchBranch.filterBranch, 'sketch');
  assert.equal(protoPlansToSketchBranch.filterStage, 'all');
  assert.equal(protoPlansToSketchBranch.filterFilePath, 'all');
  assert.equal(buildVersionTreeGraph(multiVersions, { ...protoPlansToSketchBranch }).filteredCount, 1);

  //     - sketch stage -> pick main branch resets stage to 'all' so main snapshots render
  const sketchStageToMainBranch = resolveNextVersionFilters(
    multiVersions,
    { ...baseFilters, filterStage: 'sketch' },
    { type: 'branch', branch: 'main' }
  );
  assert.equal(sketchStageToMainBranch.filterBranch, 'main');
  assert.equal(sketchStageToMainBranch.filterStage, 'all');
  assert.ok(buildVersionTreeGraph(multiVersions, { ...sketchStageToMainBranch }).filteredCount >= 4);

  //     - hideBackups <-> backup branch bidirectional contradiction resolution
  const hidBackups = resolveNextVersionFilters(multiVersions, baseFilters, {
    type: 'toggleHideBackups',
  });
  assert.equal(hidBackups.hideBackups, true);
  const pickedBackupBranch = resolveNextVersionFilters(multiVersions, hidBackups, {
    type: 'branch',
    branch: 'backup',
  });
  assert.equal(pickedBackupBranch.filterBranch, 'backup');
  assert.equal(pickedBackupBranch.hideBackups, false);
  assert.equal(
    buildVersionTreeGraph(multiVersions, { ...pickedBackupBranch }).filteredCount,
    1,
    'explicitly selecting 自动备份 branch must unhide backups and show the backup snapshot'
  );
  const reHidBackups = resolveNextVersionFilters(multiVersions, pickedBackupBranch, {
    type: 'toggleHideBackups',
  });
  assert.equal(reHidBackups.hideBackups, true);
  assert.equal(reHidBackups.filterBranch, 'all');
  assert.equal(
    buildVersionTreeGraph(multiVersions, { ...reHidBackups }).filteredCount,
    multiVersions.length - 1,
    'enabling 隐藏自动备份 while on 自动备份 branch must reset branch to all'
  );

  // 6c. Custom branch filter is NEVER silently cleared (plans.html x 方案-2 truthfully yields 0 rows)
  const customBranchOnPlans = resolveNextVersionFilters(
    multiVersions,
    { ...baseFilters, filterFilePath: 'plans.html' },
    { type: 'branch', branch: '方案-2' }
  );
  assert.equal(customBranchOnPlans.filterFilePath, 'plans.html');
  assert.equal(customBranchOnPlans.filterBranch, '方案-2');
  assert.equal(buildVersionTreeGraph(multiVersions, { ...customBranchOnPlans }).filteredCount, 0);

  // 6d. Deleting the last snapshot of a filtered page/branch synchronously resets effective filters (zero empty-list flash!)
  const withoutLegacy = multiVersions.filter((v) => v.filePath !== 'legacy.html');
  const effAfterLegacyDelete = resolveEffectiveVersionFilters(withoutLegacy, {
    ...baseFilters,
    filterStage: 'prototype',
    filterFilePath: 'legacy.html',
  });
  assert.equal(effAfterLegacyDelete.hasStaleFilePath, true);
  assert.equal(effAfterLegacyDelete.filterFilePath, 'all');
  assert.ok(
    buildVersionTreeGraph(withoutLegacy, { ...effAfterLegacyDelete }).filteredCount >= 5,
    'deleting the last snapshot of a filtered page must immediately render surviving prototype snapshots'
  );

  //     Deleting versions until <=1 prototype page or <=1 branch collapses dropdown and resets filter immediately
  const singlePageOnly = [multiVersions[0], multiVersions[7]];
  const effCollapsedPage = resolveEffectiveVersionFilters(singlePageOnly, {
    ...baseFilters,
    filterFilePath: 'index.html',
  });
  assert.equal(effCollapsedPage.hasStaleFilePath, true);
  assert.equal(effCollapsedPage.filterFilePath, 'all');

  const singleBranchOnly = [multiVersions[0], multiVersions[1]];
  const effCollapsedBranch = resolveEffectiveVersionFilters(singleBranchOnly, {
    ...baseFilters,
    filterBranch: 'main',
  });
  assert.equal(effCollapsedBranch.hasStaleBranch, true);
  assert.equal(effCollapsedBranch.filterBranch, 'all');

  // 6e. Unpinning the last milestone while onlyPinned is active preserves onlyPinned so 里程碑 (0) remains toggleable
  const unpinnedAll = multiVersions.map((v) => ({ ...v, pinned: false }));
  const effUnpinned = resolveEffectiveVersionFilters(unpinnedAll, {
    ...baseFilters,
    onlyPinned: true,
  });
  assert.equal(effUnpinned.onlyPinned, true);
  assert.equal(buildVersionTreeGraph(unpinnedAll, { ...effUnpinned }).pinnedCount, 0);

  // 6f. collapseMicroEdits visibility & cleanup across 6-7 versions vs <6 versions (no invisible-active collapse trap!)
  const sevenVersions = multiVersions.slice(0, 7);
  const effSevenActive = resolveEffectiveVersionFilters(sevenVersions, {
    ...baseFilters,
    collapseMicroEdits: true,
  });
  assert.equal(effSevenActive.collapseMicroEdits, true);
  assert.equal(effSevenActive.hasStaleCollapseMicroEdits, false);
  assert.equal(
    effSevenActive.showCollapseChip,
    true,
    'active collapseMicroEdits on 6-7 versions must keep the toggle chip visible'
  );
  const effSevenInactive = resolveEffectiveVersionFilters(sevenVersions, {
    ...baseFilters,
    collapseMicroEdits: false,
  });
  assert.equal(effSevenInactive.showCollapseChip, false);

  const fiveVersions = multiVersions.slice(0, 5);
  const effFiveActive = resolveEffectiveVersionFilters(fiveVersions, {
    ...baseFilters,
    collapseMicroEdits: true,
  });
  assert.equal(effFiveActive.collapseMicroEdits, false);
  assert.equal(effFiveActive.hasStaleCollapseMicroEdits, true);
  assert.equal(effFiveActive.showCollapseChip, false);

  // 6g. Deleting the last backup while hideBackups is active cleans up stale hideBackups
  const withoutBackups = multiVersions.filter((v) => v.branchName !== 'backup');
  const effNoBackups = resolveEffectiveVersionFilters(withoutBackups, {
    ...baseFilters,
    hideBackups: true,
  });
  assert.equal(effNoBackups.hideBackups, false);
  assert.equal(effNoBackups.hasStaleHideBackups, true);

  // 7. Static contracts: unified-scope helpers removed cleanly; post-delete selection race guarded
  const modalSrc = await fs.readFile(
    path.join(process.cwd(), 'apps/web/src/components/od/VersionTreeModal.tsx'),
    'utf8'
  );
  assert.equal(modalSrc.includes('deriveVersionTreeFilterState'), false);
  assert.equal(modalSrc.includes('resolveScopeFilterTransition'), false);
  assert.equal(modalSrc.includes('extractOrderedVersionFacets'), false);
  assert.equal(modalSrc.includes('formatVersionBranchFilterLabel'), false);
  assert.equal(modalSrc.includes('STUDIO_TRUNK_BRANCHES'), false);
  assert.match(modalSrc, /if \(selectedVerId && !versions\.some\(\(v\) => v\.id === selectedVerId\)\) return;/);
});

test('Redesign Part 1: default preview mode, summarizeVersionDeltaConcise, zero-visual-diff banner, and query+hash cross-page toasts', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { VersionTreeModal } = await import('../apps/web/src/components/od/VersionTreeModal.tsx');
  const { VersionVisualStage } = await import('../apps/web/src/components/od/VersionVisualStage.tsx');

  const htmlV1 =
    '<!doctype html><html><head><title>看板列表</title><style>:root{--accent:#181715;--bg:#ffffff}</style></head><body><main><h1>当前迭代</h1><p>共 6 项任务</p><button data-nav-target="detail.html?id=101#flow">查看详情</button></main><script>window.__ver=1;</script></body></html>';
  const htmlV2ScriptOnly =
    '<!doctype html><html><head><title>看板列表</title><style>:root{--accent:#181715;--bg:#ffffff}</style></head><body><main><h1>当前迭代</h1><p>共 6 项任务</p><button data-nav-target="detail.html?id=202#comments">查看详情</button></main><script>window.__ver=2; document.addEventListener("click", function(){});</script></body></html>';
  const htmlV3Visual =
    '<!doctype html><html><head><title>看板列表</title><style>:root{--accent:#b84a27;--bg:#faf9f6} .pill{color:#0f766e}</style></head><body><main><h1>迭代冲刺排期</h1><p>共 8 项任务</p><button>新建任务</button></main><script>window.__ver=3;</script></body></html>';

  // 1. Static visual equivalence & concise human-readable delta summary
  assert.equal(arePrototypeStaticVisualsEquivalent(htmlV1, htmlV2ScriptOnly), true);
  assert.equal(arePrototypeStaticVisualsEquivalent(htmlV2ScriptOnly, htmlV3Visual), false);
  assert.equal(arePrototypeStaticVisualsEquivalent('', htmlV1), false);

  const v1 = makeVersion({ id: 'v1', parentVersionId: null, content: htmlV1, label: '初版状态列表' });
  const v2 = makeVersion({ id: 'v2', parentVersionId: 'v1', content: htmlV2ScriptOnly, label: '优化跳转选中态' });
  const v3 = makeVersion({ id: 'v3', parentVersionId: 'v2', content: htmlV3Visual, label: '更新文案与主题色' });

  assert.equal(summarizeVersionDeltaConcise(v1, null), null);
  assert.equal(summarizeVersionDeltaConcise(v2, v1), '较上一版：更新了交互跳转逻辑');
  const v3Summary = summarizeVersionDeltaConcise(v3, v2);
  assert.ok(v3Summary && v3Summary.startsWith('较上一版：'));
  assert.ok(v3Summary.includes('文案'));
  assert.ok(v3Summary.includes('配色'));
  assert.equal(
    summarizeVersionDeltaConcise({ ...v3, contentOmitted: true, content: '' }, v2),
    null,
    'omitted content must return null without bogus delta'
  );

  // 2. Modal opens in single-pane interactive `preview` mode by default with concise delta & explicit compare toggle
  const defaultModalHtml = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      open: true,
      projectName: '需求与迭代看板',
      versions: [v1, v2],
      currentFiles: { 'index.html': htmlV2ScriptOnly },
      currentSketchJson: '{}',
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      activeVersionByKey: { 'index.html': 'v2' },
      tokensCss: ':root { --bg: #ffffff; }',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      onClose: () => {},
      onRestore: () => {},
      onFork: () => {},
    })
  );
  assert.match(defaultModalHtml, /role="tab"[^>]*aria-selected="true"[^>]*>[\s\S]*?>预览</);
  assert.ok(defaultModalHtml.includes('data-version-concise-delta="true"'));
  assert.ok(defaultModalHtml.includes('较上一版：更新了交互跳转逻辑'));
  assert.ok(defaultModalHtml.includes('data-quick-compare-toggle="true"'));
  assert.ok(defaultModalHtml.includes('对比上一版'));
  assert.equal(
    defaultModalHtml.includes('data-compare-submode-group="true"'),
    false,
    'Compare sub-controls (并排/滑块) stay tucked away while in single-pane preview mode'
  );

  // 3. Prototype split/slider surfaces `data-prototype-zero-diff-notice` when static visuals match
  const scriptOnlySplitHtml = renderToStaticMarkup(
    React.createElement(VersionVisualStage, {
      kind: 'prototype',
      viewMode: 'split',
      viewport: 'desktop',
      syncScroll: true,
      beforeLabel: 'V1',
      beforeContent: htmlV1,
      afterLabel: 'V2',
      afterContent: htmlV2ScriptOnly,
      inspectedContent: htmlV2ScriptOnly,
      inspectedLabel: 'V2',
      tokensCss: '',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      hideInlineEnvBar: true,
      onRequestViewMode: () => {},
    })
  );
  assert.ok(scriptOnlySplitHtml.includes('data-prototype-zero-diff-notice="script-only"'));
  assert.ok(scriptOnlySplitHtml.includes('两个版本的静态画面一致，仅交互或跳转脚本有更新'));
  assert.ok(scriptOnlySplitHtml.includes('查看变更摘要'));
  assert.ok(scriptOnlySplitHtml.includes('单版交互预览'));

  const visualDiffSplitHtml = renderToStaticMarkup(
    React.createElement(VersionVisualStage, {
      kind: 'prototype',
      viewMode: 'split',
      viewport: 'desktop',
      syncScroll: true,
      beforeLabel: 'V2',
      beforeContent: htmlV2ScriptOnly,
      afterLabel: 'V3',
      afterContent: htmlV3Visual,
      inspectedContent: htmlV3Visual,
      inspectedLabel: 'V3',
      tokensCss: '',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      hideInlineEnvBar: true,
      onRequestViewMode: () => {},
    })
  );
  assert.equal(visualDiffSplitHtml.includes('data-prototype-zero-diff-notice'), false);

  // 4. Cross-page intercept toasts include `query + hash` across HiDesignNav.go, [data-nav-target], and <a href>
  const srcDoc = buildVersionPreviewSrcDoc(
    htmlV1,
    '',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'before',
    { filePath: 'index.html' }
  );
  const stubMatch = srcDoc.match(/<script data-hidesign-vdiff-runtime-stub>([\s\S]*?)<\/script>/);
  const shimMatch = srcDoc.match(/<script data-hidesign-vdiff-shim>([\s\S]*?)<\/script>/);
  assert.ok(stubMatch && shimMatch);

  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const createdById = new Map<string, { textContent: string; style: Record<string, string> }>();
  const makeEl = () => ({
    id: '',
    textContent: '',
    innerHTML: '',
    style: {} as Record<string, string>,
    setAttribute: () => {},
    getAttribute: () => null,
    appendChild(child: { id?: string; textContent: string; style: Record<string, string> }) {
      if (child.id) createdById.set(child.id, child);
      return child;
    },
  });
  const mockDocEl = {
    style: { colorScheme: '', setProperty: () => {}, removeProperty: () => {} },
    classList: { add: () => {}, remove: () => {}, contains: () => false },
    setAttribute: () => {},
    getAttribute: () => 'populated',
    removeAttribute: () => {},
    scrollHeight: 600,
    clientHeight: 600,
    scrollWidth: 1280,
    clientWidth: 1280,
    scrollTop: 0,
    scrollLeft: 0,
  };
  const mockDoc = {
    readyState: 'complete',
    documentElement: mockDocEl,
    head: makeEl(),
    body: makeEl(),
    scrollingElement: mockDocEl,
    createElement: () => makeEl(),
    getElementById: (id: string) => createdById.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };
  const mockWin: Record<string, unknown> = {
    document: mockDoc,
    innerHeight: 600,
    innerWidth: 1280,
    scrollY: 0,
    scrollX: 0,
    scrollTo: () => {},
    getComputedStyle: () => ({ overflowY: 'hidden', overflowX: 'hidden' }),
    parent: { postMessage: () => {} },
    addEventListener: () => {},
    dispatchEvent: () => true,
  };
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    window: mockWin,
    document: mockDoc,
    self: mockWin,
  });
  vm.runInContext(stubMatch[1], ctx);
  vm.runInContext(shimMatch[1], ctx);

  (mockWin.HiDesignNav as { go: (t: string, p?: Record<string, unknown>) => boolean }).go(
    'detail.html#timeline',
    { task: 'T-8', view: 'drawer' }
  );
  assert.equal(
    createdById.get('hidesign-vdiff-toast')?.textContent,
    '跨页跳转目标：detail.html?task=T-8&view=drawer#timeline'
  );

  for (const fn of docListeners.get('click') || []) {
    fn({
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
      target: {
        closest: (sel: string) =>
          sel === '[data-nav-target]'
            ? { getAttribute: () => 'attachment.html?file=spec#preview' }
            : null,
      },
    });
  }
  assert.equal(
    createdById.get('hidesign-vdiff-toast')?.textContent,
    '跨页跳转目标：attachment.html?file=spec#preview'
  );

  for (const fn of docListeners.get('click') || []) {
    fn({
      preventDefault: () => {},
      stopImmediatePropagation: () => {},
      target: {
        closest: (sel: string) =>
          sel === 'a[href]' ? { getAttribute: () => 'plans.html?tier=enterprise#faq' } : null,
      },
    });
  }
  assert.equal(
    createdById.get('hidesign-vdiff-toast')?.textContent,
    '跨页跳转目标：plans.html?tier=enterprise#faq'
  );
});

test('Redesign Part 2, 3 & 4: slim 2-layer chrome, 1:1 split headers, single-track vs custom-branch lanes, batch cards, interleaved bursts, orchestrator intent labels, and 3-state primary CTA', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { VersionTreeModal } = await import('../apps/web/src/components/od/VersionTreeModal.tsx');
  const { VersionVisualStage } = await import('../apps/web/src/components/od/VersionVisualStage.tsx');

  // 1. Custom branch helpers in @hidesign/shared reuse RESERVED_AUTO_BRANCHES accurately
  assert.equal(isCustomVersionBranch('main'), false);
  assert.equal(isCustomVersionBranch('sketch'), false);
  assert.equal(isCustomVersionBranch('manual-edit'), false);
  assert.equal(isCustomVersionBranch('backup'), false);
  assert.equal(isCustomVersionBranch(''), false);
  assert.equal(isCustomVersionBranch('方案-2'), true);
  assert.equal(
    hasCustomVersionBranches([{ branchName: 'main' }, { branchName: 'sketch' }, { branchName: 'backup' }]),
    false
  );
  assert.deepEqual(
    listCustomVersionBranches([
      { branchName: 'main' },
      { branchName: '方案-2' },
      { branchName: 'sketch' },
      { branchName: '方案-2' },
      { branchName: '深色探索' },
    ]),
    ['方案-2', '深色探索']
  );

  // 2. Single-column timeline in multi-page `全部页面` view + interleaved multi-page micro-edit burst collapsing + single `activeCanvasVersionId`
  const baseTs = Date.parse('2026-12-03T14:30:00.000Z');
  const at = (sec: number) => new Date(baseTs + sec * 1000).toISOString();
  const mkPageHtml = (title: string, rev: string) =>
    `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title} ${rev}</h1></main></body></html>`;

  const screens = [
    { id: 's1', code: '01', title: '状态列表', route: '/index', filePath: 'index.html', purpose: '' },
    { id: 's2', code: '02', title: '任务详情', route: '/detail', filePath: 'detail.html', purpose: '' },
    { id: 's3', code: '03', title: '图片附件', route: '/attachment', filePath: 'attachment.html', purpose: '' },
  ];

  const interleavedVersions: ArtifactVersionRecord[] = [
    // Roots for each page (protected from micro-edit swallowing)
    makeVersion({ id: 'idx-0', parentVersionId: null, filePath: 'index.html', label: '初始化列表', content: mkPageHtml('状态列表', '0'), createdAt: at(0) }),
    makeVersion({ id: 'det-0', parentVersionId: null, filePath: 'detail.html', label: '初始化详情', content: mkPageHtml('任务详情', '0'), createdAt: at(5) }),
    // Interleaved rapid micro-edits across index.html & detail.html!
    makeVersion({ id: 'idx-1', parentVersionId: 'idx-0', filePath: 'index.html', label: '微调列表 1', content: mkPageHtml('状态列表', '1'), createdAt: at(20) }),
    makeVersion({ id: 'det-1', parentVersionId: 'det-0', filePath: 'detail.html', label: '微调详情 1', content: mkPageHtml('任务详情', '1'), createdAt: at(25) }),
    makeVersion({ id: 'idx-2', parentVersionId: 'idx-1', filePath: 'index.html', label: '微调列表 2', content: mkPageHtml('状态列表', '2'), createdAt: at(40) }),
    makeVersion({ id: 'det-2', parentVersionId: 'det-1', filePath: 'detail.html', label: '微调详情 2', content: mkPageHtml('任务详情', '2'), createdAt: at(45) }),
    makeVersion({ id: 'idx-3', parentVersionId: 'idx-2', filePath: 'index.html', label: '微调列表 3', content: mkPageHtml('状态列表', '3'), createdAt: at(60) }),
    makeVersion({ id: 'det-3', parentVersionId: 'det-2', filePath: 'detail.html', label: '微调详情 3', content: mkPageHtml('任务详情', '3'), createdAt: at(65) }),
    // Final coordinated 3-page batch snapshot (one member pinned)
    makeVersion({
      id: 'idx-grp',
      parentVersionId: 'idx-3',
      filePath: 'index.html',
      label: '状态列表定稿',
      groupId: 'grp-board',
      groupLabel: '按草图 (175 元素) 生成可交互原型',
      content: mkPageHtml('状态列表', 'live'),
      createdAt: at(120),
    }),
    makeVersion({
      id: 'det-grp',
      parentVersionId: 'det-3',
      filePath: 'detail.html',
      label: '任务详情定稿',
      groupId: 'grp-board',
      groupLabel: '按草图 (175 元素) 生成可交互原型',
      pinned: true,
      content: mkPageHtml('任务详情', 'live'),
      createdAt: at(120),
    }),
    makeVersion({
      id: 'att-grp',
      parentVersionId: null,
      filePath: 'attachment.html',
      label: '图片附件定稿',
      groupId: 'grp-board',
      groupLabel: '按草图 (175 元素) 生成可交互原型',
      content: mkPageHtml('图片附件', 'live'),
      createdAt: at(120),
    }),
  ];

  const liveFiles = {
    'index.html': mkPageHtml('状态列表', 'live'),
    'detail.html': mkPageHtml('任务详情', 'live'),
    'attachment.html': mkPageHtml('图片附件', 'live'),
  };

  const mixedGraph = buildVersionTreeGraph(interleavedVersions, {
    currentFiles: liveFiles,
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    // Intentionally omit activeVersionByKey to verify legacy project compatibility!
    screens,
    collapseMicroEdits: true,
  });

  // Clean single-column timeline in mixed `全部页面` view (zero pseudo-subway multi-lanes!)
  assert.equal(mixedGraph.maxLanes, 1);
  assert.equal(mixedGraph.hasCustomBranches, false);
  for (const r of mixedGraph.rows) {
    assert.equal(r.lane, 0);
    assert.equal(r.passThroughLanes.length, 0);
    assert.equal(r.incomingCurves.length, 0);
    assert.equal(r.outgoingCurve, null);
  }

  // Exactly ONE activeCanvasVersionId matching the workspace's active stage & screen (`index.html`)
  assert.equal(mixedGraph.activeCanvasVersionId, 'idx-grp');
  assert.equal(
    resolveActiveCanvasVersionId({
      versions: interleavedVersions,
      activeStage: 'idea',
      activeScreenFilePath: 'index.html',
      currentFiles: liveFiles,
    }),
    null,
    'Idea stage has 0 active canvas version badges'
  );

  // Batch card collapses all 3 grouped pages with sanitized groupLabel & pinned flag
  const batchRow = mixedGraph.rows.find((r) => r.kind === 'group');
  assert.ok(batchRow && batchRow.kind === 'group');
  assert.equal(batchRow.groupLabel, '按草图生成可交互原型');
  assert.equal(batchRow.versions.length, 3);
  assert.equal(batchRow.hasPinnedMember, true);

  // Interleaved micro-edits on index.html and detail.html BOTH collapsed into clean per-page bursts!
  const bursts = mixedGraph.rows.filter((r): r is Extract<typeof r, { kind: 'burst' }> => r.kind === 'burst');
  assert.equal(bursts.length, 2, 'Both index.html (3 edits) and detail.html (3 edits) collapse despite interleaving');
  assert.deepEqual(
    bursts.map((b) => b.filePath).sort(),
    ['detail.html', 'index.html']
  );

  // Even if a custom branch exists, mixed `全部页面` view stays single-column, whereas filtering to that single page enables multi-lane Git curves!
  const withFork = [
    ...interleavedVersions,
    makeVersion({
      id: 'idx-fork',
      parentVersionId: 'idx-0',
      branchName: '紧凑看板方案',
      filePath: 'index.html',
      label: '紧凑版尝试',
      content: mkPageHtml('状态列表', 'fork'),
      createdAt: at(150),
    }),
  ];
  const mixedWithForkGraph = buildVersionTreeGraph(withFork, {
    currentFiles: liveFiles,
    screens,
  });
  assert.equal(mixedWithForkGraph.hasCustomBranches, true);
  assert.equal(mixedWithForkGraph.maxLanes, 1, 'Mixed 全部页面 view never draws cross-file multi-lane curves');

  const singlePageWithForkGraph = buildVersionTreeGraph(withFork, {
    currentFiles: liveFiles,
    screens,
    filterFilePath: 'index.html',
  });
  assert.ok(
    singlePageWithForkGraph.maxLanes >= 2,
    'Filtering to a single page WITH custom user branches renders true multi-lane Git fork graph'
  );

  // 3. 1:1 Spatial Header Mapping in Side-by-Side Compare (`A [选择版本 ▾]` in left header, `B [选择版本 ▾]` in right header, `⇄` swap)
  const spatialSplitHtml = renderToStaticMarkup(
    React.createElement(VersionVisualStage, {
      kind: 'prototype',
      viewMode: 'split',
      viewport: 'desktop',
      syncScroll: true,
      beforeLabel: '列表初版',
      beforeContent: mkPageHtml('状态列表', '1'),
      afterLabel: '列表定稿',
      afterContent: mkPageHtml('状态列表', 'live'),
      inspectedContent: mkPageHtml('状态列表', 'live'),
      inspectedLabel: '列表定稿',
      tokensCss: '',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      hideInlineEnvBar: true,
      compareOptions: [
        { id: '__LIVE_CANVAS__', label: '当前画布（状态列表）' },
        { id: 'idx-1', label: '列表初版' },
        { id: 'idx-grp', label: '列表定稿' },
      ],
      beforeSelectedId: 'idx-1',
      afterSelectedId: 'idx-grp',
      onSelectBeforeId: () => {},
      onSelectAfterId: () => {},
      onSwapSides: () => {},
    })
  );
  assert.ok(spatialSplitHtml.includes('data-split-pane-header="before"'));
  assert.ok(spatialSplitHtml.includes('data-split-pane-header="after"'));
  assert.ok(spatialSplitHtml.includes('aria-label="选择基准版本 A"'));
  assert.ok(spatialSplitHtml.includes('aria-label="选择对比版本 B"'));
  assert.ok(spatialSplitHtml.includes('data-compare-swap-btn="true"'));

  // 4. Full SSR verification of 3-state Primary CTA, single `当前画布` badge, demoted `保存当前快照`, burst page title, and non-default `⚙ 预览环境` dot!
  // 4A. State 1 (`当前正在使用`) + non-default `initialViewport: 'mobile'` & `initialViewState: 'empty'` + clean `保存当前快照`
  const ssrActiveLive = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      open: true,
      projectName: '需求与迭代看板',
      versions: interleavedVersions,
      currentFiles: liveFiles,
      currentSketchJson: '{}',
      screens,
      entryFilePath: 'index.html',
      initialViewState: 'empty',
      initialViewport: 'mobile',
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      tokensCss: ':root { --bg: #ffffff; }',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      onClose: () => {},
      onRestore: () => {},
      onRestoreGroup: () => {},
      onFork: () => {},
      onCreateSnapshot: () => {},
    })
  );
  // Exactly ONE `data-active-canvas-badge="true"` across the entire rendered modal!
  const activeCanvasBadgeMatches = ssrActiveLive.match(/data-active-canvas-badge="true"/g) || [];
  assert.equal(activeCanvasBadgeMatches.length, 1, 'At most ONE 当前画布 badge may appear in the tree');
  assert.ok(ssrActiveLive.includes('data-primary-cta-state="active-live"'));
  assert.ok(ssrActiveLive.includes('当前正在使用'));
  assert.ok(ssrActiveLive.includes('data-save-snapshot-btn="clean"'));
  // Header stats hide `分支` when 0 custom branches exist
  assert.ok(ssrActiveLive.includes('11 快照 · 3 页'));
  assert.equal(ssrActiveLive.includes('分支'), false, 'No misleading 分支 jargon when zero custom branches exist');
  // Burst rows include clean Chinese page names and no `.html` fragments or KB noise
  assert.ok(ssrActiveLive.includes('展开「状态列表」3 次过程微调'));
  assert.ok(ssrActiveLive.includes('展开「任务详情」3 次过程微调'));
  assert.equal(/\d+\.\d+\s*KB/.test(ssrActiveLive), false, 'Noisy byte sizes must be omitted from cards');
  // `⚙ 预览环境` button shows active dot & summary when non-default viewport/state is active
  assert.ok(ssrActiveLive.includes('data-version-env-trigger="true"'));
  assert.ok(ssrActiveLive.includes('data-env-nondefault="true"'));
  assert.ok(ssrActiveLive.includes('预览环境 · 手机 / 空态'));

  // 4B. State 2 (`在画布中查看`) when snapshot matches live state of that artifact, but workspace is on another stage (`idea`) + dirty sketch makes `保存当前快照` solid (`dirty`)
  const ssrFocusLive = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      open: true,
      projectName: '需求与迭代看板',
      versions: interleavedVersions,
      currentFiles: liveFiles,
      currentSketchJson: JSON.stringify({
        elements: [{ id: 'r1', type: 'rectangle', x: 10, y: 10, width: 120, height: 80 }],
      }),
      screens,
      activeStage: 'idea',
      activeScreenFilePath: 'index.html',
      tokensCss: ':root { --bg: #ffffff; }',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      onClose: () => {},
      onFocusLiveArtifact: () => {},
      onRestore: () => {},
      onFork: () => {},
      onCreateSnapshot: () => {},
    })
  );
  assert.ok(ssrFocusLive.includes('data-primary-cta-state="focus-live"'));
  assert.ok(ssrFocusLive.includes('在画布中查看'));
  assert.ok(ssrFocusLive.includes('data-save-snapshot-btn="dirty"'));

  // 4C. Custom branch header count excludes reserved `sketch` auto-branch (`2 分支` = 主干 + 1 custom branch)
  const ssrCustomAndSketch = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      open: true,
      projectName: '需求与迭代看板',
      versions: [
        makeVersion({
          id: 'sk-1',
          stage: 'sketch',
          kind: 'excalidraw_scene',
          filePath: 'sketch.excalidraw.json',
          branchName: 'sketch',
          content: JSON.stringify({ elements: [{ id: 's1', type: 'rectangle', x: 0, y: 0, width: 40, height: 40 }] }),
          label: '草图初稿',
          createdAt: '2026-12-04T09:00:00.000Z',
        }),
        ...interleavedVersions,
        makeVersion({
          id: 'fork-custom-1',
          filePath: 'index.html',
          parentVersionId: 'idx-m3',
          branchName: 'compact-explore',
          content: liveFiles['index.html'],
          label: '精简卡片方案',
          createdAt: '2026-12-04T09:10:00.000Z',
        }),
      ],
      currentFiles: liveFiles,
      currentSketchJson: '{}',
      screens,
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      tokensCss: ':root { --bg: #ffffff; }',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      onClose: () => {},
      onRestore: () => {},
      onFork: () => {},
    })
  );
  assert.ok(
    ssrCustomAndSketch.includes('13 快照 · 2 分支 · 3 页'),
    'Header branch stat counts trunk + custom user branches without inflating with reserved sketch branch'
  );
  const modalSource = await fs.readFile(
    path.join(process.cwd(), 'apps/web/src/components/od/VersionTreeModal.tsx'),
    'utf8'
  );
  assert.ok(
    modalSource.includes('formatScreenCompact(targetFilePath)}${urlSuffix}」暂无历史快照'),
    'Missing-page cross-page preview notice must preserve query + hash urlSuffix'
  );
  assert.ok(
    modalSource.includes('openingSelectionAppliedRef') &&
      modalSource.includes('pendingInitialScrollTargetIdRef'),
    'Modal opening selection & frame-0 scroll alignment must guard against closed->open effect race'
  );

  // 5. Orchestrator preserves primary user-intent `write_html` label when followed by internal self-fix `patch_html` in the same turn, and strips `(175 元素)` from groupLabel
  assert.equal(
    deriveTurnVersionGroupLabel('按草图 (175 元素) 生成可交互原型', 'fallback prompt', 4),
    '按草图生成可交互原型'
  );
  let turnStep = 0;
  const selfFixModel = new MockLanguageModelV1({
    doStream: async () => {
      turnStep += 1;
      if (turnStep === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'sf-1',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  title: '状态列表',
                  label: '实现迭代状态列表',
                  html: '<!doctype html><html><head><title>状态列表</title></head><body><main><h1>列表</h1></main><script>let sel = null;</script></body></html>',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 20, completionTokens: 20 } },
            ],
          }),
        };
      }
      if (turnStep === 2) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'sf-2',
                toolName: 'patch_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  search: 'let sel = null;',
                  replace: 'let sel = "T-1";',
                  label: '切换视图时保留当前迭代任务的选中项',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 20, completionTokens: 20 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已完成。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 10, completionTokens: 10 } },
          ],
        }),
      };
    },
  });
  const selfFixRes = await streamCloudDesignAgent(
    makeProject({ activeStage: 'prototype', files: {}, versions: [] }),
    {
      projectId: 'proj-1',
      stage: 'prototype',
      prompt: '生成迭代状态列表',
      displayContent: '按草图 (175 元素) 生成可交互原型',
    },
    () => {},
    undefined,
    { model: selfFixModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: false }
  );
  const finalVer = selfFixRes.project.versions[selfFixRes.project.versions.length - 1];
  assert.equal(
    finalVer.label,
    '实现迭代状态列表',
    'Primary write_html intent label must not be overwritten by internal self-fix patch_html note'
  );
  assert.equal(
    finalVer.note,
    '切换视图时保留当前迭代任务的选中项',
    'Self-fix patch_html label is preserved cleanly as snapshot note'
  );
});

test('Review Round Regression: post-rollback initial selection, trunk vs custom branch CTA, search group expansion, same-page quick compare, static visual nav-attr equivalence, preview #hash scroll, and overlay stage A/B header', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { VersionTreeModal } = await import('../apps/web/src/components/od/VersionTreeModal.tsx');
  const { VersionVisualStage } = await import('../apps/web/src/components/od/VersionVisualStage.tsx');

  const htmlOld =
    '<!doctype html><html><head><title>状态列表</title></head><body><main><h1>旧版列表</h1><button class="btn">查看详情</button></main></body></html>';
  const htmlOldWithNavAttr =
    '<!doctype html><html><head><title>状态列表</title></head><body><main><h1>旧版列表</h1><button class="btn" data-nav-target="detail.html?id=1#flow">查看详情</button></main></body></html>';
  const htmlStyledNavA =
    '<!doctype html><html><head><style>[data-nav-target]{background:#b84a27}</style></head><body><main><button>详情</button></main></body></html>';
  const htmlStyledNavB =
    '<!doctype html><html><head><style>[data-nav-target]{background:#b84a27}</style></head><body><main><button data-nav-target="detail.html">详情</button></main></body></html>';
  const htmlDirtyBackup =
    '<!doctype html><html><head><title>状态列表</title></head><body><main><h1>被回滚前的草稿</h1></main></body></html>';
  const htmlDetail =
    '<!doctype html><html><head><title>任务详情</title></head><body><main><h1>状态流转</h1><section id="flow-anchor">流转区</section></main></body></html>';

  // 1. Static visual equivalence catches added/removed data-nav-target & #hash/js hrefs while respecting [data-nav-target] CSS selectors
  assert.equal(
    arePrototypeStaticVisualsEquivalent(htmlOld, htmlOldWithNavAttr),
    true,
    'Adding data-nav-target onto an unstyled button has zero static visual difference'
  );
  assert.equal(
    arePrototypeStaticVisualsEquivalent(htmlStyledNavA, htmlStyledNavB),
    false,
    'Bare [data-nav-target] CSS selector makes adding data-nav-target visually distinct'
  );

  // 2. Post-rollback re-open: when rolled back to `v-grp-idx` with a newer `backup` version at tail of `versions`,
  //    modal selects `v-grp-idx` (`active-live` 当前正在使用) instead of the trailing auto-backup!
  const rollbackVersions: ArtifactVersionRecord[] = [
    makeVersion({
      id: 'v-grp-idx',
      filePath: 'index.html',
      branchName: 'main',
      label: '实现迭代状态列表',
      groupId: 'grp-1',
      groupLabel: '按草图生成可交互原型',
      content: htmlOld,
      createdAt: '2026-12-04T08:00:00.000Z',
    }),
    makeVersion({
      id: 'v-grp-det',
      filePath: 'detail.html',
      branchName: 'main',
      label: '实现任务抽屉与状态流转',
      groupId: 'grp-1',
      groupLabel: '按草图生成可交互原型',
      content: htmlDetail,
      createdAt: '2026-12-04T08:00:05.000Z',
    }),
    makeVersion({
      id: 'v-idx-later',
      parentVersionId: 'v-grp-idx',
      filePath: 'index.html',
      branchName: 'manual-edit',
      label: '手动直改保存',
      content: htmlOld,
      createdAt: '2026-12-04T08:10:00.000Z',
    }),
    makeVersion({
      id: 'v-bak-tail',
      parentVersionId: 'v-idx-later',
      filePath: 'index.html',
      branchName: 'backup',
      label: '恢复历史版本前自动备份（index.html）',
      content: htmlDirtyBackup,
      createdAt: '2026-12-04T08:20:00.000Z',
    }),
  ];

  const screens = [
    { id: 's1', code: '01', title: '状态列表', route: '/index', filePath: 'index.html', purpose: '' },
    { id: 's2', code: '02', title: '任务详情', route: '/detail', filePath: 'detail.html', purpose: '' },
  ];

  const ssrAfterRollback = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      open: true,
      projectName: '需求与迭代看板',
      versions: rollbackVersions,
      currentFiles: { 'index.html': htmlOld, 'detail.html': htmlDetail },
      currentSketchJson: '{}',
      screens,
      entryFilePath: 'index.html',
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      activeVersionByKey: { 'index.html': 'v-grp-idx', 'detail.html': 'v-grp-det' },
      tokensCss: ':root { --bg: #ffffff; }',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      onClose: () => {},
      onRestore: () => {},
      onRestoreGroup: () => {},
      onFork: () => {},
    })
  );
  assert.ok(
    ssrAfterRollback.includes('<h3 class="truncate text-[13.5px] font-medium text-[#181715]">实现迭代状态列表</h3>'),
    'Re-opening after rollback must select the active canvas snapshot (v-grp-idx) instead of trailing backup'
  );
  assert.ok(ssrAfterRollback.includes('data-primary-cta-state="active-live"'));
  assert.equal(
    ssrAfterRollback.includes('切至此方案'),
    false,
    'System trunk branches (main vs manual-edit/backup) must never trigger 切至此方案'
  );

  // 3. Same-artifact scoping on card-hover `对比此版` (no cross-page apples-to-oranges quick compare button)
  const ssrCrossPageGuard = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      open: true,
      projectName: '需求与迭代看板',
      versions: [
        makeVersion({
          id: 'v-att-standalone',
          filePath: 'detail.html',
          label: '独立详情快照',
          content: htmlDetail,
          createdAt: '2026-12-04T07:50:00.000Z',
        }),
        makeVersion({
          id: 'v-idx-old',
          filePath: 'index.html',
          label: '旧版状态列表',
          content: htmlDirtyBackup,
          createdAt: '2026-12-04T07:55:00.000Z',
        }),
        makeVersion({
          id: 'v-idx-cur',
          parentVersionId: 'v-idx-old',
          filePath: 'index.html',
          label: '当前状态列表',
          content: htmlOld,
          createdAt: '2026-12-04T08:00:00.000Z',
        }),
      ],
      currentFiles: { 'index.html': htmlOld, 'detail.html': htmlDetail },
      currentSketchJson: '{}',
      screens,
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      activeVersionByKey: { 'index.html': 'v-idx-cur' },
      tokensCss: '',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      onClose: () => {},
      onRestore: () => {},
      onFork: () => {},
    })
  );
  const compareThisMatches = ssrCrossPageGuard.match(/对比此版/g) || [];
  assert.equal(
    compareThisMatches.length,
    1,
    'Quick 对比此版 button appears only on same-page (index.html) snapshot, not unrelated detail.html card'
  );

  // 4. Search query expands multi-page `groupId` batches so matched individual snapshot labels are directly visible
  const searchExpandedGraph = buildVersionTreeGraph(rollbackVersions.slice(0, 2), {
    currentFiles: { 'index.html': htmlOld, 'detail.html': htmlDetail },
    screens,
    searchQuery: '状态',
  });
  assert.equal(
    searchExpandedGraph.rows.every((r) => r.kind === 'version'),
    true,
    'Searching must expand multi-page groupId rows into individual matching version rows'
  );
  assert.equal(searchExpandedGraph.rows.length, 2);

  // 5. Sketch `overlay` (`叠影`) renders 1:1 `data-overlay-compare-header="true"` directly in VersionVisualStage
  const sketchA = JSON.stringify({
    elements: [{ id: 'a1', type: 'rectangle', x: 10, y: 10, width: 100, height: 80 }],
  });
  const sketchB = JSON.stringify({
    elements: [
      { id: 'a1', type: 'rectangle', x: 10, y: 10, width: 100, height: 80 },
      { id: 'a2', type: 'rectangle', x: 140, y: 10, width: 100, height: 80 },
    ],
  });
  const overlayStageHtml = renderToStaticMarkup(
    React.createElement(VersionVisualStage, {
      kind: 'sketch',
      viewMode: 'overlay',
      viewport: 'desktop',
      syncScroll: true,
      beforeLabel: '草图 A',
      beforeContent: sketchA,
      afterLabel: '草图 B',
      afterContent: sketchB,
      inspectedContent: sketchB,
      inspectedLabel: '草图 B',
      tokensCss: '',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      hideInlineEnvBar: true,
      compareOptions: [
        { id: 'sk-a', label: '草图 A' },
        { id: 'sk-b', label: '草图 B' },
      ],
      beforeSelectedId: 'sk-a',
      afterSelectedId: 'sk-b',
      onSelectBeforeId: () => {},
      onSelectAfterId: () => {},
      onSwapSides: () => {},
    })
  );
  assert.ok(overlayStageHtml.includes('data-overlay-compare-header="true"'));
  assert.ok(overlayStageHtml.includes('aria-label="选择基准版本 A"'));
  assert.ok(overlayStageHtml.includes('aria-label="选择对比版本 B"'));

  // 6. Preview `#hash` initial scroll in `buildVersionPreviewSrcDoc` scrolls target anchor element into view
  const hashPreviewDoc = buildVersionPreviewSrcDoc(
    htmlDetail,
    '',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'preview',
    { filePath: 'detail.html', query: '?task=IT-01', hash: '#flow-anchor' }
  );
  const hashShimMatch = hashPreviewDoc.match(/<script data-hidesign-vdiff-shim>([\s\S]*?)<\/script>/);
  assert.ok(hashShimMatch);
  let scrolledAnchorId = '';
  const mockDocEl = {
    style: { colorScheme: '', setProperty: () => {}, removeProperty: () => {} },
    classList: { add: () => {}, remove: () => {}, contains: () => false },
    setAttribute: () => {},
    getAttribute: () => 'populated',
    removeAttribute: () => {},
    scrollHeight: 1600,
    clientHeight: 700,
    scrollWidth: 1280,
    clientWidth: 1280,
    scrollTop: 0,
    scrollLeft: 0,
  };
  const mockHashDoc = {
    readyState: 'complete',
    documentElement: mockDocEl,
    head: { appendChild: () => {} },
    body: { appendChild: () => {} },
    scrollingElement: mockDocEl,
    createElement: () => ({ id: '', style: {}, setAttribute: () => {}, getAttribute: () => null }),
    getElementById: (id: string) =>
      id === 'flow-anchor'
        ? {
            id: 'flow-anchor',
            scrollIntoView: () => {
              scrolledAnchorId = id;
            },
          }
        : null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const mockHashWin = {
    document: mockHashDoc,
    innerHeight: 700,
    innerWidth: 1280,
    scrollY: 0,
    scrollX: 0,
    scrollTo: () => {},
    getComputedStyle: () => ({ overflowY: 'auto', overflowX: 'hidden' }),
    parent: { postMessage: () => {} },
    addEventListener: () => {},
    dispatchEvent: () => true,
  };
  vm.runInNewContext(hashShimMatch[1], {
    console,
    setTimeout,
    clearTimeout,
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    decodeURIComponent,
    window: mockHashWin,
    document: mockHashDoc,
    self: mockHashWin,
  });
  assert.equal(scrolledAnchorId, 'flow-anchor', 'Preview slot must scroll initial #hash anchor into view');
});
