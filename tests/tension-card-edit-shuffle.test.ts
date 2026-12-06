import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  acknowledgeTensionShuffleJob,
  buildShuffleTensionPrompt,
  clearTensionShuffleJobsForTests,
  listActiveTensionShuffleJobs,
  parseShuffledTensionCardJson,
  startTensionShuffleJob,
  waitForTensionShuffleJob,
} from '../packages/agent-core/src/tensionShuffle';
import {
  applyTensionCardUpdate,
  computeIdeaContentRev,
  evaluateStageWorkflow,
} from '../packages/shared/src/stageWorkflow';
import type { ProjectRecord, TensionCard } from '../packages/shared/src/index';

function makeSampleCards(): TensionCard[] {
  return [
    {
      id: 't-focus',
      title: '专心听一首',
      tagline: '打开就是正在播放，封面和音乐留在中心。',
      persona: '备考高中生与集中复习的大学生',
      differentiator: '以正在播放页为首页，不做推荐首页。',
      accentHint: '#141413',
      recommendedDesignSystem: 'apple',
    },
    {
      id: 't-library',
      title: '从自己的收藏里找歌',
      tagline: '先逛曲库，再决定放哪一首。',
      persona: '有自己收藏、习惯按专辑找歌的听众',
      differentiator: '以曲库为首页，突出搜索和浏览。',
      accentHint: '#1db954',
      recommendedDesignSystem: 'spotify',
    },
    {
      id: 't-queue',
      title: '排好接下来听什么',
      tagline: '先排一串歌，再让它一直放。',
      persona: '通勤或工作时临时排歌的听众',
      differentiator: '以播放队列为首页，封面和曲库退到次要位置。',
      accentHint: '#222220',
      recommendedDesignSystem: 'minimal',
    },
  ];
}

function makeProject(activeTensionId = 't-focus'): ProjectRecord {
  const now = new Date().toISOString();
  const cards = makeSampleCards();
  return {
    id: 'proj-test-tension',
    workspaceId: 'ws-test',
    name: '独立音乐播放器',
    createdAt: now,
    updatedAt: now,
    activeStage: 'idea',
    activeScreenFilePath: 'index.html',
    productGraph: {
      brief: '做一个干净专注的本地与收藏音乐播放器',
      tensionCards: cards,
      activeTensionId,
      designSystemSlug: 'apple',
      wireframeTemplateSlug: 'wireframe-sketch',
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
      },
      screens: [],
      genuiSurfaces: [],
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

test('buildShuffleTensionPrompt includes sibling cards, deduped previousTitles, and design system slugs', () => {
  const cards = makeSampleCards();
  const prompt = buildShuffleTensionPrompt({
    projectName: '独立音乐播放器',
    brief: '做一个干净专注的音乐播放器',
    targetCard: cards[1],
    siblingCards: [cards[0], cards[2]],
    previousTitles: ['从自己的收藏里找歌', '按心情选电台', '按心情选电台', '  '],
    availableDesignSystems: [
      { slug: 'apple', name: 'Apple HIG' },
      { slug: 'minimal', name: 'Minimal' },
      { slug: 'notion', name: 'Notion' },
    ],
  });

  assert.match(prompt, /独立音乐播放器/);
  assert.match(prompt, /专心听一首/);
  assert.match(prompt, /排好接下来听什么/);
  assert.match(prompt, /按心情选电台/);
  assert.match(prompt, /apple\(Apple HIG\)/);
  assert.match(prompt, /"recommendedDesignSystem"/);
  // Deduplicated previousTitles only listed once
  const matches = prompt.match(/按心情选电台/g) || [];
  assert.equal(matches.length, 1);
});

test('parseShuffledTensionCardJson parses clean, fenced, and prose-wrapped JSON while preserving id and validating catalog slug', () => {
  const fallback = makeSampleCards()[1];
  const validSlugs = new Set(['apple', 'spotify', 'minimal', 'notion']);

  // 1. Markdown fenced JSON with valid slug and hex accent
  const fenced = [
    '```json',
    JSON.stringify({
      id: 'model-tried-to-override-id',
      title: '  按场景切歌单  ',
      tagline: '按学习、通勤、睡前三个场景一键开听。',
      persona: '不想每天手动挑歌的固定作息听众',
      differentiator: '首屏只有三个场景卡片，舍弃复杂曲库筛选。',
      recommendedDesignSystem: 'NOTION',
      accentHint: '#b84a27',
    }),
    '```',
  ].join('\n');

  const parsed1 = parseShuffledTensionCardJson(fenced, fallback, validSlugs);
  assert.equal(parsed1.id, 't-library', 'must strictly preserve fallback card id');
  assert.equal(parsed1.title, '按场景切歌单');
  assert.equal(parsed1.recommendedDesignSystem, 'notion');
  assert.equal(parsed1.accentHint, '#b84a27');

  // 2. Prose-wrapped JSON with unknown slug & invalid accent falls back safely
  const wrapped = `好的，给你一个新方向：\n${JSON.stringify({
    title: '只听整张专辑',
    tagline: '按封面墙挑选整张专辑，从第一首听到尾。',
    persona: '偏好完整专辑叙事的听众',
    differentiator: '以专辑封面墙为主视图，隐藏单曲随机切歌。',
    recommendedDesignSystem: 'nonexistent-slug',
    accentHint: 'not-a-color',
  })}\n希望有帮助。`;

  const parsed2 = parseShuffledTensionCardJson(wrapped, fallback, validSlugs);
  assert.equal(parsed2.id, fallback.id);
  assert.equal(parsed2.recommendedDesignSystem, fallback.recommendedDesignSystem);
  assert.equal(parsed2.accentHint, fallback.accentHint);

  // 3. Rejects invalid JSON and missing required fields
  assert.throws(() => parseShuffledTensionCardJson('not json at all', fallback, validSlugs));
  assert.throws(() =>
    parseShuffledTensionCardJson(
      JSON.stringify({ title: '缺少差异', tagline: '一句话' }),
      fallback,
      validSlugs
    )
  );
});

test('applyTensionCardUpdate mutates only target card, preserves order, and triggers stageSync only when active card changes', () => {
  const project = makeProject('t-focus');
  const revBefore = computeIdeaContentRev(project.productGraph);

  // 1. Editing an INACTIVE card must NOT dirty stageSync or change sibling cards
  const afterInactive = applyTensionCardUpdate(project, 't-library', {
    title: '按专辑封面找歌',
    tagline: '用封面墙浏览本地曲库。',
    recommendedDesignSystem: 'minimal',
  });
  assert.equal(afterInactive.productGraph.tensionCards.length, 3);
  assert.deepEqual(
    afterInactive.productGraph.tensionCards.map((c) => c.id),
    ['t-focus', 't-library', 't-queue']
  );
  assert.equal(afterInactive.productGraph.tensionCards[0].title, '专心听一首');
  assert.equal(afterInactive.productGraph.tensionCards[1].title, '按专辑封面找歌');
  assert.equal(afterInactive.productGraph.tensionCards[1].recommendedDesignSystem, 'minimal');
  assert.equal(afterInactive.productGraph.tensionCards[2].title, '排好接下来听什么');
  assert.equal(
    afterInactive.stageSync?.sketchSyncedIdeaRev,
    undefined,
    'editing inactive card should not record downstream drift baseline'
  );
  assert.equal(evaluateStageWorkflow(afterInactive).sketchStaleFromIdea, false);
  assert.equal(computeIdeaContentRev(afterInactive.productGraph), revBefore);

  // 2. Editing the ACTIVE card MUST record stageSync baseline and advance idea content rev
  const afterActive = applyTensionCardUpdate(project, 't-focus', {
    title: '专注听一整张',
    differentiator: '整屏只留专辑封面与进度条，彻底移除推荐流。',
  });
  assert.equal(afterActive.productGraph.tensionCards[0].title, '专注听一整张');
  assert.equal(afterActive.productGraph.tensionCards[1].title, '从自己的收藏里找歌');
  assert.equal(
    afterActive.stageSync?.sketchSyncedIdeaRev,
    revBefore,
    'editing active card must snapshot prior idea rev for sketch drift detection'
  );
  assert.equal(
    afterActive.stageSync?.prototypeSyncedIdeaRev,
    revBefore,
    'editing active card must snapshot prior idea rev for prototype drift detection'
  );
  assert.equal(evaluateStageWorkflow(afterActive).sketchStaleFromIdea, true);
  assert.equal(evaluateStageWorkflow(afterActive).prototypeStaleFromIdea, true);
  assert.notEqual(computeIdeaContentRev(afterActive.productGraph), revBefore);

  // 3. No-op update or blank title must not break card
  const noOp = applyTensionCardUpdate(project, 't-focus', { title: '   ' });
  assert.equal(noOp, project);
  const missing = applyTensionCardUpdate(project, 't-unknown', { title: 'x' });
  assert.equal(missing, project);
});

test('Direction card UI and shuffle API route satisfy structural & accessibility contracts', () => {
  const workspaceSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  const routeSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/app/api/projects/[id]/shuffle-tension/route.ts'),
    'utf8'
  );

  // UI exposes per-card inline edit + shuffle controls without nested buttons
  assert.match(workspaceSrc, /data-tension-card=\{card\.id\}/);
  assert.match(workspaceSrc, /data-tension-edit=\{card\.id\}/);
  assert.match(workspaceSrc, /data-tension-shuffle=\{card\.id\}/);
  assert.match(workspaceSrc, /role="button"/);
  assert.match(workspaceSrc, /editingTensionId/);
  assert.match(workspaceSrc, /shufflingTensionId/);

  // API route awaits async rate limit, uses Vault BYOK, validates model, and persists atomically
  assert.match(routeSrc, /await checkRateLimit\(/);
  assert.match(routeSrc, /await getWorkspaceByokConfig\(user\.workspaceId\)/);
  assert.match(routeSrc, /resolveCloudModel\(effectiveByok\)/);
  assert.match(routeSrc, /updateProjectAtomic\(/);
  assert.match(routeSrc, /applyTensionCardUpdate\(/);
  assert.match(routeSrc, /startTensionShuffleJob\(/);
  assert.match(routeSrc, /waitForTensionShuffleJob\(/);
  assert.match(routeSrc, /export async function GET\(/);
  assert.match(routeSrc, /export async function DELETE\(/);

  const runsRouteSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/app/api/agent/runs/route.ts'),
    'utf8'
  );
  assert.match(runsRouteSrc, /listActiveTensionShuffleJobs\(/);
  assert.match(runsRouteSrc, /shuffleJobs/);
});

test('Background tension shuffle job survives HTTP abort (page refresh), resumes on reconnect, and isolates workspaces', async () => {
  clearTensionShuffleJobsForTests();
  const project = makeProject('t-focus');

  let resolveLlm!: (card: TensionCard) => void;
  const llmPromise = new Promise<TensionCard>((resolve) => {
    resolveLlm = resolve;
  });
  let persistedCard: TensionCard | null = null;

  const { job, alreadyRunning } = startTensionShuffleJob({
    project,
    tensionId: 't-library',
    runner: () => llmPromise,
    persistResult: async (card) => {
      persistedCard = card;
      return applyTensionCardUpdate(project, 't-library', card);
    },
  });

  assert.equal(alreadyRunning, false);
  assert.equal(job.status, 'running');
  assert.equal(job.tensionId, 't-library');

  // 1. Concurrent request on same project deduplicates instead of launching a second LLM call
  const dup = startTensionShuffleJob({
    project,
    tensionId: 't-queue',
    runner: async () => {
      throw new Error('should not execute');
    },
    persistResult: async () => project,
  });
  assert.equal(dup.alreadyRunning, true);
  assert.equal(dup.job.jobId, job.jobId);
  assert.equal(dup.job.tensionId, 't-library');

  // 2. Simulate browser page refresh aborting the initiating POST waiter
  const firstClientAbort = new AbortController();
  const firstWaitPromise = waitForTensionShuffleJob(job.jobId, project.workspaceId, {
    signal: firstClientAbort.signal,
  });
  firstClientAbort.abort();
  const firstResult = await firstWaitPromise;
  assert.equal(firstResult.found, true);
  assert.equal(firstResult.aborted, true);

  // 3. After reload, GET /api/agent/runs sees the still-running shuffle job (and other workspaces do not!)
  const activeWs = listActiveTensionShuffleJobs(project.workspaceId);
  assert.equal(activeWs.length, 1);
  assert.equal(activeWs[0].jobId, job.jobId);
  assert.equal(activeWs[0].tensionId, 't-library');
  assert.equal(listActiveTensionShuffleJobs('ws-other').length, 0);

  // 4. Reloaded tab reconnects and awaits completion; background LLM finishes & persists card
  const reconnectPromise = waitForTensionShuffleJob(job.jobId, project.workspaceId);
  const generatedCard: TensionCard = {
    id: 't-library',
    title: '按通勤时长挑歌',
    tagline: '选好剩余分钟数，直接给出一组刚好听完的歌。',
    persona: '早晚高峰搭地铁通勤的听众',
    differentiator: '首屏按 10/20/30 分钟分组，不展示推荐流。',
    accentHint: '#141413',
    recommendedDesignSystem: 'minimal',
  };
  resolveLlm(generatedCard);

  const reconnected = await reconnectPromise;
  assert.equal(reconnected.found, true);
  assert.equal(reconnected.aborted, false);
  assert.equal(reconnected.job.status, 'done');
  assert.equal(reconnected.job.card?.title, '按通勤时长挑歌');
  assert.equal(persistedCard?.title, '按通勤时长挑歌');

  // 5. Unacknowledged error jobs surface once after reload and clear upon acknowledge
  const errStart = startTensionShuffleJob({
    project,
    tensionId: 't-queue',
    runner: async () => {
      throw new Error('模型暂时超时');
    },
    persistResult: async () => project,
  });
  await waitForTensionShuffleJob(errStart.job.jobId, project.workspaceId);
  const errListBeforeAck = listActiveTensionShuffleJobs(project.workspaceId);
  assert.equal(errListBeforeAck.length, 1);
  assert.equal(errListBeforeAck[0].status, 'error');
  assert.match(errListBeforeAck[0].error || '', /模型暂时超时/);

  acknowledgeTensionShuffleJob(errStart.job.jobId, project.workspaceId);
  assert.equal(listActiveTensionShuffleJobs(project.workspaceId).length, 0);
  clearTensionShuffleJobsForTests();
});
