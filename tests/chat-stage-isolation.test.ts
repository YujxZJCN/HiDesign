import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isCatalogStubSkill,
  loadStageSkillPrompt,
  resolveValidDesignSystemSlug,
} from '../packages/agent-core/src/assetsLoader.ts';
import { buildConversationHistory } from '../packages/agent-core/src/orchestrator.ts';
import {
  applyProjectPatch,
  mergeAgentResultIntoLatestProject,
  type ChatTurnRecord,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: 'proj-chat-stage-test',
    workspaceId: 'ws-test',
    name: '原项目名',
    slug: 'orig-project',
    activeStage: 'idea',
    activeScreenFilePath: 'index.html',
    shareSlug: 'orig-share',
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '原始产品简报',
      activeTensionId: 'dir-1',
      tensionCards: [
        {
          id: 'dir-1',
          title: '方向一',
          tagline: '副标题',
          persona: '核心用户',
          differentiator: '差异化亮点',
          accentHint: '#141413',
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

test('loadStageSkillPrompt excludes upstream catalog stubs and isolates stage skills cleanly', async () => {
  assert.equal(
    isCatalogStubSkill(
      `---\nname: brainstorming\ndescription: stub\n---\n\n# brainstorming\n\n## What it does\n\nBrief summary.\n\n## Source\n\n- https://github.com/example`
    ),
    true
  );
  assert.equal(
    isCatalogStubSkill(
      `---\nname: frontend-design\n---\n\n# frontend-design\n\n## Workflow\n\n1. Build real UI.`
    ),
    false
  );

  const ideaSkills = await loadStageSkillPrompt('idea');
  const sketchSkills = await loadStageSkillPrompt('sketch');
  const protoSkills = await loadStageSkillPrompt('prototype');

  assert.equal(ideaSkills, '', 'idea stage must not inject catalog stubs or I-Lang HTML brief rules');
  assert.equal(sketchSkills, '', 'sketch stage must not inject catalog stubs');
  assert.match(protoSkills, /Skill: frontend-design/);
  assert.match(protoSkills, /Skill: impeccable-design-polish/);
  assert.equal(/Catalog-only|ui-ux-pro-max|web-artifacts-builder/i.test(protoSkills), false);
});

test('resolveValidDesignSystemSlug resolves builtin slugs and names and rejects unknown slugs', async () => {
  const bySlug = await resolveValidDesignSystemSlug('editorial');
  assert.ok(bySlug);
  assert.equal(bySlug?.slug, 'editorial');

  const byUpper = await resolveValidDesignSystemSlug('CLAUDE');
  assert.ok(byUpper);
  assert.equal(byUpper?.slug, 'claude');

  const missing = await resolveValidDesignSystemSlug('nonexistent-ds-slug-xyz');
  assert.equal(missing, null);
});

test('buildConversationHistory drops orphan user turns before errors and keeps stage-weighted chronological order', () => {
  const now = new Date().toISOString();
  const messages: ChatTurnRecord[] = [
    // 6 idea turns early in the conversation
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `idea-${i}`,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      stage: 'idea' as const,
      content: `Idea turn ${i}`,
      createdAt: now,
    })),
    // Failed pair that must be completely pruned (both orphan user prompt + error assistant)
    {
      id: 'err-u',
      role: 'user',
      stage: 'prototype',
      content: 'Broken prompt that timed out',
      createdAt: now,
    },
    {
      id: 'err-a',
      role: 'assistant',
      stage: 'prototype',
      content: '',
      error: '429 Rate limited',
      errorCode: 'MODEL_ERROR',
      createdAt: now,
    },
    // 10 prototype turns after that (would normally drown out all 6 idea turns in a naive slice(-10))
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `proto-${i}`,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      stage: 'prototype' as const,
      content: `Proto turn ${i}`,
      stageProposal:
        i === 9
          ? {
              id: 'prop-1',
              targetStage: 'idea',
              actionKind: 'edit',
              buttonLabel: '切至 1 想法修改',
              reason: '需要修改产品简报',
              followUpPrompt: '更新产品简报',
            }
          : undefined,
      createdAt: now,
    })),
  ];

  // When back in Idea stage, activeStage='idea' keeps Idea turns AND latest Prototype turns chronologically
  const historyForIdea = buildConversationHistory(messages, 'idea', 10);
  const combinedText = historyForIdea.map((m) => String(m.content)).join('\n');

  assert.equal(historyForIdea.length, 10);
  assert.equal(combinedText.includes('Broken prompt that timed out'), false, 'orphan user prompt before error must be dropped');
  assert.equal(combinedText.includes('429 Rate limited'), false, 'error turn must be dropped');
  assert.ok(combinedText.includes('Idea turn 0'), 'active-stage Idea turns must be retained');
  assert.ok(combinedText.includes('Idea turn 5'), 'active-stage Idea turns must be retained');
  assert.ok(combinedText.includes('Proto turn 9'), 'recent cross-stage turns must also be retained');
  assert.ok(combinedText.includes('[Proposed Stage Action: edit -> idea'), 'stageProposal summary must be retained');

  // Verify chronological ordering: Idea turns appear strictly before Proto turns
  const lastIdeaIdx = historyForIdea.findIndex((m) => String(m.content).includes('Idea turn 5'));
  const firstProtoIdx = historyForIdea.findIndex((m) => String(m.content).includes('Proto turn'));
  assert.ok(lastIdeaIdx >= 0 && firstProtoIdx > lastIdeaIdx, 'merged history must stay chronological');
});

test('mergeAgentResultIntoLatestProject overlays Idea projectName & designSystemSlug and preserves stageProposal.executed monotonically', () => {
  const base = makeProject({
    messages: [
      {
        id: 'ast-prop-1',
        role: 'assistant',
        stage: 'idea',
        content: '建议切换草图执行',
        stageProposal: {
          id: 'prop-1',
          targetStage: 'sketch',
          actionKind: 'advance',
          buttonLabel: '切至 2 草图并绘制',
          reason: '需要绘制线框',
          followUpPrompt: '绘制草图',
          executed: false,
        },
        createdAt: new Date().toISOString(),
      },
    ],
  });

  // Client marks stageProposal.executed = true via PUT patch
  const patchedOnDisk = applyProjectPatch(base, {
    messages: base.messages.map((m) =>
      m.id === 'ast-prop-1' && m.stageProposal
        ? { ...m, stageProposal: { ...m.stageProposal, executed: true } }
        : m
    ),
  });
  assert.equal(
    patchedOnDisk.messages[0].stageProposal?.executed,
    true,
    'applyProjectPatch must persist stageProposal.executed=true on existing message ID'
  );

  // Idea Agent run updates projectName + designSystemSlug while disk already has executed=true & newer activeStage
  const agentResult: ProjectRecord = JSON.parse(JSON.stringify(base));
  agentResult.name = '麦芽手作烘焙';
  agentResult.productGraph.designSystemSlug = 'editorial';
  agentResult.productGraph.tweaks.fontMood = 'design-system';

  const latestOnDisk: ProjectRecord = {
    ...patchedOnDisk,
    activeStage: 'sketch',
  };

  const merged = mergeAgentResultIntoLatestProject(latestOnDisk, agentResult, 'idea', base);
  assert.equal(merged.name, '麦芽手作烘焙', 'Idea Agent rename must apply');
  assert.equal(merged.productGraph.designSystemSlug, 'editorial', 'Idea Agent designSystemSlug change must apply');
  assert.equal(merged.activeStage, 'sketch', 'mid-stream user stage switch must be preserved');
  assert.equal(
    merged.messages[0].stageProposal?.executed,
    true,
    'stageProposal.executed=true must never regress during merge'
  );
});
