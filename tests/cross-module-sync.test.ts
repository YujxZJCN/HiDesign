import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAllowedToolsForStage,
  shouldAutoResolveOpenComments,
  shouldAutoResolveOpenCritiques,
} from '../packages/agent-core/src/orchestrator.ts';
import {
  mergeAgentResultIntoLatestProject,
  type CritiqueItemRecord,
  type ProjectCommentRecord,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: 'proj-cross-mod',
    workspaceId: 'ws-test',
    name: '跨模块测试项目',
    slug: 'cross-mod',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'cross-mod-share',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '测试跨模块同步',
      activeTensionId: 'dir-1',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [
        {
          id: 'scr-1',
          code: '01',
          title: '首页',
          route: '/',
          filePath: 'index.html',
          purpose: '首页',
        },
      ],
    },
    files: { 'index.html': '<!doctype html><html><body><h1>V1</h1></body></html>' },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('getAllowedToolsForStage exposes run_design_review & resolve_critiques across all 3 stages while keeping resolve_comments strictly in prototype stage', () => {
  const ideaTools = getAllowedToolsForStage('idea');
  const sketchTools = getAllowedToolsForStage('sketch');
  const protoTools = getAllowedToolsForStage('prototype');

  assert.ok(ideaTools.includes('run_design_review'));
  assert.ok(ideaTools.includes('resolve_critiques'));
  assert.equal(ideaTools.includes('resolve_comments'), false);

  assert.ok(sketchTools.includes('run_design_review'));
  assert.ok(sketchTools.includes('resolve_critiques'));
  assert.equal(sketchTools.includes('resolve_comments'), false);

  assert.ok(protoTools.includes('run_design_review'));
  assert.ok(protoTools.includes('resolve_critiques'));
  assert.ok(protoTools.includes('resolve_comments'));
});

test('shouldAutoResolveOpenCritiques & shouldAutoResolveOpenComments detect full adoption prompts without false positives', () => {
  assert.equal(shouldAutoResolveOpenCritiques('采纳并修改所有的意见'), true);
  assert.equal(shouldAutoResolveOpenCritiques('把全部设计审查建议都修复掉'), true);
  assert.equal(shouldAutoResolveOpenCritiques('apply all critique feedback'), true);
  assert.equal(shouldAutoResolveOpenCritiques('只改第 1 条审查意见'), false);
  assert.equal(shouldAutoResolveOpenCritiques('把主标题字号改大 2px'), false);

  assert.equal(shouldAutoResolveOpenComments('把画布上的所有图钉评论都改了'), true);
  assert.equal(shouldAutoResolveOpenComments('批量消化全部访客批注'), true);
  assert.equal(shouldAutoResolveOpenComments('仅修复第 2 条评论'), false);
  assert.equal(shouldAutoResolveOpenComments('给页面加一个页脚'), false);
});

test('mergeAgentResultIntoLatestProject propagates Agent critique & comment resolutions while preserving concurrent user edits and new guest comments', () => {
  const critiques: CritiqueItemRecord[] = [
    {
      id: 'crit-1',
      stage: 'prototype',
      personaName: '林岚',
      personaRole: '设计总监',
      severity: 'warning',
      title: '按钮对比度偏低',
      comment: '主按钮不够醒目',
      fixPrompt: '提高按钮对比度',
      resolved: false,
    },
    {
      id: 'crit-2',
      stage: 'prototype',
      personaName: '陈默',
      personaRole: '前端架构师',
      severity: 'opportunity',
      title: '移动端间距偏紧',
      comment: '卡片内边距需加大',
      fixPrompt: '增加移动端内边距',
      resolved: false,
    },
  ];

  const comments: ProjectCommentRecord[] = [
    {
      id: 'cmt-1',
      projectId: 'proj-cross-mod',
      filePath: 'index.html',
      author: '评审访客',
      role: 'guest',
      elementId: 'od-1',
      elementLabel: 'h1',
      body: '标题文案可以更简洁',
      status: 'open',
      createdAt: new Date().toISOString(),
    },
  ];

  const baseBeforeRun = makeProject({ critiques, comments });

  // Mid-stream: a new guest comment arrives on disk while Agent is running
  const guestCommentMidStream: ProjectCommentRecord = {
    id: 'cmt-guest-new',
    projectId: 'proj-cross-mod',
    filePath: 'index.html',
    author: '外部访客B',
    role: 'guest',
    elementId: 'od-2',
    elementLabel: 'button',
    body: '新提交的访客建议',
    status: 'open',
    createdAt: new Date().toISOString(),
  };
  const latestOnDisk = makeProject({
    critiques: JSON.parse(JSON.stringify(critiques)),
    comments: [...comments, guestCommentMidStream],
  });

  // Agent resolves crit-1, crit-2, and cmt-1 after editing index.html
  const agentResult: ProjectRecord = JSON.parse(JSON.stringify(baseBeforeRun));
  agentResult.files['index.html'] = '<!doctype html><html><body><h1>V2</h1></body></html>';
  agentResult.critiques = agentResult.critiques.map((c) => ({ ...c, resolved: true }));
  agentResult.comments = agentResult.comments.map((c) => ({
    ...c,
    status: 'resolved_by_agent' as const,
  }));

  const merged = mergeAgentResultIntoLatestProject(
    latestOnDisk,
    agentResult,
    'prototype',
    baseBeforeRun
  );

  assert.equal(
    merged.critiques.every((c) => c.resolved),
    true,
    'all Agent-resolved critiques must persist as resolved=true'
  );
  assert.equal(
    merged.comments.find((c) => c.id === 'cmt-1')?.status,
    'resolved_by_agent',
    'Agent-resolved comment must persist as resolved_by_agent'
  );
  assert.equal(
    merged.comments.find((c) => c.id === 'cmt-guest-new')?.status,
    'open',
    'concurrently posted guest comment must be preserved as open'
  );
});

test('mergeAgentResultIntoLatestProject replaces old open critiques cleanly on a fresh run_design_review while preserving resolved history', () => {
  const oldOpen: CritiqueItemRecord = {
    id: 'crit-old-open',
    stage: 'prototype',
    personaName: 'A',
    personaRole: 'UX',
    severity: 'warning',
    title: '旧未处理问题',
    comment: '旧评论',
    fixPrompt: '旧修复',
    resolved: false,
  };
  const oldResolved: CritiqueItemRecord = {
    id: 'crit-old-done',
    stage: 'prototype',
    personaName: 'A',
    personaRole: 'UX',
    severity: 'insight',
    title: '旧已处理问题',
    comment: '已处理',
    fixPrompt: '已处理',
    resolved: true,
  };
  const freshItem: CritiqueItemRecord = {
    id: 'crit-new-1',
    stage: 'prototype',
    personaName: 'B',
    personaRole: 'UI',
    severity: 'warning',
    title: '新审查问题',
    comment: '新问题',
    fixPrompt: '新修复',
    resolved: false,
  };

  const baseBeforeRun = makeProject({ critiques: [oldOpen, oldResolved] });
  const latestOnDisk = makeProject({ critiques: [oldOpen, oldResolved] });
  const agentResult: ProjectRecord = JSON.parse(JSON.stringify(baseBeforeRun));
  agentResult.critiques = [freshItem, oldResolved];

  const merged = mergeAgentResultIntoLatestProject(
    latestOnDisk,
    agentResult,
    'prototype',
    baseBeforeRun
  );

  assert.deepEqual(
    merged.critiques.map((c) => c.id),
    ['crit-new-1', 'crit-old-done'],
    'superseded open critique must be replaced while preserving resolved history'
  );
});
