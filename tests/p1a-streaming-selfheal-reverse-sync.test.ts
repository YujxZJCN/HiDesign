import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  buildReverseSyncToIdeaPrompt,
  buildReverseSyncToSketchPrompt,
  countLiveFreedrawElements,
  dismissReversePrototypeDrift,
  evaluateStageWorkflow,
  extractPrototypeStructureDigest,
  markPrototypeSynced,
  markReverseSyncedFromPrototype,
  markSketchSyncedWithIdea,
  mergeAgentResultIntoLatestProject,
  mergeSketchSceneJsonCrdt,
  normalizeFreedrawSketchScene,
  prepareStageSyncBeforePrototypeMutation,
  type AgentStreamEvent,
  type ProjectRecord,
} from '../packages/shared/src/index';
import {
  deleteWorkspaceByokSecret,
  getWorkspaceByokRoutingChain,
  getWorkspaceByokStatus,
  saveWorkspaceByokSecret,
  updateWorkspaceModelRouting,
} from '../packages/db/src/index';
import {
  buildStreamingPreviewShellHtml,
  evaluateWcagContrastRatio,
  formatSelfHealPromptFromTelemetry,
  hasActionableFirstFrameTelemetry,
  injectHiDesignPreviewBridges,
  prepareStreamingPreviewHtml,
} from '../packages/open-design-kit/src/edit-mode/previewRuntime';
import {
  applyPatchSketchElements,
  classifyAgentWorkloadTier,
  classifyModelCapabilityTier,
  configureLocalCliWarmPool,
  createThrottledWriteHtmlPreviewController,
  createWriteHtmlStreamExtractor,
  disposeLocalCliWarmPool,
  getAllowedToolsForStage,
  getLocalCliWarmPoolStats,
  inferRecommendedRoutingRoles,
  isRetryableFailoverModelError,
  shuffleSingleTensionCard,
  startAgentRun,
  streamCloudDesignAgent,
  subscribeToAgentRun,
  summarizeSketchElementsForAgent,
} from '../packages/agent-core/src/index';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import { CritiqueDrawer, ModelSettingsModal } from '../apps/web/src/components/StudioModals';
import { readLiveExcalidrawSelectedElementIds } from '../apps/web/src/components/od/SketchCanvasHost';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeSampleProject(stage: 'idea' | 'sketch' | 'prototype' = 'prototype'): ProjectRecord {
  const now = new Date().toISOString();
  return {
    id: `proj-p1a-${Math.random().toString(36).slice(2, 7)}`,
    workspaceId: 'ws-p1a-test',
    name: 'Studio Flow',
    slug: 'studio-flow',
    shareSlug: `share-p1a-${Math.random().toString(36).slice(2, 7)}`,
    activeStage: stage,
    activeScreenFilePath: 'index.html',
    productGraph: {
      brief: '面向独立播客制作人的分轨剪辑与节目发布工作台',
      activeTensionId: 't-1',
      tensionCards: [
        {
          id: 't-1',
          title: '极速剪辑台',
          tagline: '围绕文本转写与一键切音构建单屏工作流。',
          persona: '每周日更的单人播客主播',
          differentiator: '首屏直达波形与逐字稿联动，舍弃繁琐多轨混音器。',
          accentHint: '#b84a27',
          recommendedDesignSystem: 'minimal',
        },
        {
          id: 't-2',
          title: '节目排期中心',
          tagline: '统筹嘉宾邀约、剪辑审核与多平台分发。',
          persona: '管理多档栏目的播客制作团队',
          differentiator: '以排期日历与发布检查单为主屏。',
          accentHint: '#0f766e',
          recommendedDesignSystem: 'vercel',
        },
      ],
      genuiSurfaces: [
        {
          id: 'genui-idea-1',
          stage: 'idea',
          title: '产品功能',
          kind: 'multi-choice',
          options: [
            { id: 'f-1', label: '逐字稿联动剪辑', description: '删字即删音', tag: '核心' },
            { id: 'f-2', label: '章节标记导出', description: '生成时间戳列表', tag: '可选' },
          ],
          defaultSelected: ['f-1'],
          resolvedValue: ['f-1'],
        },
      ],
      designSystemSlug: 'minimal',
      designSystemLocked: true,
      wireframeTemplateSlug: 'wireframe-greybox',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
      },
      screens: [],
    },
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    files: {},
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: now,
  };
}

async function writeExecutableNodeShim(dir: string, name: string, body: string): Promise<string> {
  const full = path.join(dir, name);
  await fs.writeFile(full, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  return full;
}

// ============================================================================
// 1. Deliverable 1: `write_html` Progressive Streaming Preview (Cloud + CLI + Sanitizer)
// ============================================================================
test('P1-A1: createWriteHtmlStreamExtractor decodes 1-byte chunked JSON escapes, surrogate pairs, and arbitrary key order', () => {
  const targetHtml =
    '<!DOCTYPE html>\n<html lang="zh-CN"><head><style>body{background:#faf9f6;color:#181715}</style></head><body><header class="top">播客工作台 🚀</header></body></html>';

  // Case A: html appears BEFORE filePath, with \uXXXX and UTF-16 surrogate pair escapes
  const payloadReversed = `{"label":"首屏","html":"<!DOCTYPE html>\\n<html lang=\\"zh-CN\\"><head><style>body{background:#faf9f6;color:#181715}</style></head><body><header class=\\"top\\">\\u64ad\\u5ba2\\u5de5\\u4f5c\\u53f0 \\uD83D\\uDE80</header></body></html>","filePath":"episodes.html"}`;
  const extractor = createWriteHtmlStreamExtractor('index.html');

  let sawIntermediate = false;
  for (let i = 0; i < payloadReversed.length; i += 1) {
    const snap = extractor.push(payloadReversed[i]);
    // Must never leak raw trailing backslash or broken surrogate
    assert.equal(snap.html.endsWith('\\'), false);
    if (snap.html.length > 20 && !snap.htmlComplete) {
      sawIntermediate = true;
    }
  }
  assert.equal(sawIntermediate, true);
  const finalSnap = extractor.getSnapshot();
  assert.equal(finalSnap.htmlComplete, true);
  assert.equal(finalSnap.filePath, 'episodes.html');
  assert.equal(finalSnap.html, targetHtml);

  // Throttled controller emits progressive frames cleanly
  const frames: Array<{ filePath: string; len: number; done?: boolean }> = [];
  let fakeClock = 1000;
  const ctrl = createThrottledWriteHtmlPreviewController({
    toolCallId: 'tc-html-1',
    defaultFilePath: 'index.html',
    minFirstFrameChars: 40,
    minGrowthChars: 30,
    minIntervalMs: 50,
    now: () => fakeClock,
    onEmit: (f) => frames.push({ filePath: f.filePath, len: f.html.length, done: f.done }),
  });

  const payloadForward = JSON.stringify({
    filePath: 'studio.html',
    label: '工作台',
    html: targetHtml,
  });
  for (let pos = 0; pos < payloadForward.length; pos += 18) {
    fakeClock += 30;
    ctrl.pushDelta(payloadForward.slice(pos, pos + 18));
  }
  ctrl.finish();
  assert.ok(frames.length >= 2, `expected >=2 progressive frames, got ${frames.length}`);
  assert.equal(frames[0].filePath, 'studio.html');
  assert.equal(frames[frames.length - 1].done, true);
  assert.equal(frames[frames.length - 1].len, targetHtml.length);
});

test('P1-A1: prepareStreamingPreviewHtml & buildStreamingPreviewShellHtml suspend scripts, close partial CSS, and keep direct <body> children intact', () => {
  const partialMidStream = [
    '<!DOCTYPE html><html><head>',
    '<style>body > header { display: flex; color: #181715; } .unfinished { background: #fff',
  ].join('\n');
  const cleanCssStage = prepareStreamingPreviewHtml(partialMidStream);
  assert.match(cleanCssStage, /body > header \{ display: flex; color: #181715; \}<\/style>/);
  assert.doesNotMatch(cleanCssStage, /\.unfinished/);

  const partialWithScriptsAndHalfTag = [
    '<!DOCTYPE html><html><head><style>main{padding:24px}</style>',
    '<script>window.badEarlyExec = true;</script></head>',
    '<body class="app-shell"><header onclick="alert(1)">Top</header><main>Content</main>',
    '<div class="half-open-attr',
  ].join('');
  const cleanBodyStage = prepareStreamingPreviewHtml(partialWithScriptsAndHalfTag);
  assert.doesNotMatch(cleanBodyStage, /badEarlyExec/);
  assert.doesNotMatch(cleanBodyStage, /onclick=/i);
  assert.doesNotMatch(cleanBodyStage, /half-open-attr/);
  assert.match(cleanBodyStage, /<header>Top<\/header><main>Content<\/main>/);

  // Trailing unclosed <script> at stream tail must also be completely stripped
  const trailingScript = `${cleanBodyStage}<script>const broken = `;
  assert.doesNotMatch(prepareStreamingPreviewHtml(trailingScript), /<script/i);

  const shell = buildStreamingPreviewShellHtml(partialWithScriptsAndHalfTag, {
    filePath: 'index.html',
    designTokensCss: ':root { --accent: #b84a27; }',
    parentOrigin: 'http://127.0.0.1:3000',
  });
  assert.match(shell, /Content-Security-Policy/);
  assert.match(shell, /data-hidesign-streaming-preview="true"/);
  // Receiver script lives in <head>, so <header> is a direct child of <body> (no wrapper div breaking `body > header`)
  const headIdx = shell.indexOf('</head>');
  const receiverIdx = shell.indexOf('id="hidesign-stream-receiver"');
  assert.ok(receiverIdx > 0 && receiverIdx < headIdx, 'receiver script must live inside <head>');
  assert.doesNotMatch(shell, /hidesign-stream-body-root/);
  assert.match(shell, /<body class="app-shell">\s*<header>Top<\/header>/);
});

test('P1-A1: Cloud streamText tool-call-delta AND local-claude input_json_delta stream live html_preview_delta frames and clear on completion', async () => {
  const tmpDataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p1a-stream-'));
  try {
    const finalHtml =
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>播客剪辑</title><style>:root{--bg:#faf9f6;--fg:#181715;--accent:#b84a27}body{margin:0;background:var(--bg);color:var(--fg);font-family:sans-serif}header{padding:20px;border-bottom:1px solid #e5e4df}main{padding:24px}</style></head><body><header><h1>Studio Flow</h1><button type="button" id="play-btn">播放试听</button></header><main><p>逐字稿时间轴已就绪，点击词语即可定位音频帧。</p></main><script>document.getElementById("play-btn")?.addEventListener("click",()=>{});</script></body></html>';
    const fullArgsJson = JSON.stringify({
      filePath: 'index.html',
      title: '剪辑主工作台',
      label: '初版剪辑台',
      html: finalHtml,
    });

    const chunks: Array<Record<string, unknown>> = [
      {
        type: 'tool-call-delta',
        toolCallType: 'function',
        toolCallId: 'tc-stream-1',
        toolName: 'write_html',
        argsTextDelta: '',
      },
    ];
    for (let i = 0; i < fullArgsJson.length; i += 45) {
      chunks.push({
        type: 'tool-call-delta',
        toolCallType: 'function',
        toolCallId: 'tc-stream-1',
        toolName: 'write_html',
        argsTextDelta: fullArgsJson.slice(i, i + 45),
      });
    }
    chunks.push({
      type: 'tool-call',
      toolCallType: 'function',
      toolCallId: 'tc-stream-1',
      toolName: 'write_html',
      args: fullArgsJson,
    });
    chunks.push({
      type: 'finish',
      finishReason: 'tool-calls',
      usage: { promptTokens: 200, completionTokens: 150 },
    });

    let callStep = 0;
    const mockModel = new MockLanguageModelV1({
      doStream: async () => {
        callStep += 1;
        if (callStep === 1) {
          return {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            stream: simulateReadableStream({ chunks: chunks as any }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已完成剪辑工作台首屏构建。' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 220, completionTokens: 30 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const project = makeSampleProject('prototype');
    const observedEvents: AgentStreamEvent[] = [];
    let midStreamSnapshotHadPreview = false;

    const { run } = startAgentRun({
      project,
      workspaceId: project.workspaceId,
      journalDataRoot: tmpDataRoot,
      request: {
        projectId: project.id,
        stage: 'prototype',
        prompt: '生成播客逐字稿剪辑主界面',
        locale: 'zh',
      },
      executeRun: (proj, req, emit, sig, _ov, actor, onAct, onTok) =>
        streamCloudDesignAgent(
          proj,
          req,
          (ev) => {
            emit(ev);
            if (ev.type === 'html_preview_delta' && !midStreamSnapshotHadPreview) {
              const sub = subscribeToAgentRun(run.runId, project.workspaceId, () => {});
              if (sub?.snapshot.streamingHtmlPreview?.html) {
                midStreamSnapshotHadPreview = true;
              }
              sub?.unsubscribe();
            }
          },
          sig,
          {
            model: mockModel,
            provider: 'anthropic',
            modelId: 'claude-sonnet-4-5',
            visionSupported: true,
          },
          actor,
          onAct,
          onTok
        ),
      persistProject: async (_before, res) => res.project,
    });

    await new Promise<void>((resolve, reject) => {
      const sub = subscribeToAgentRun(run.runId, project.workspaceId, (ev) => {
        observedEvents.push(ev);
        if (ev.type === 'done') {
          sub?.unsubscribe();
          resolve();
        } else if (ev.type === 'error') {
          sub?.unsubscribe();
          reject(new Error(ev.message));
        }
      });
    });

    const previewDeltas = observedEvents.filter(
      (e): e is Extract<AgentStreamEvent, { type: 'html_preview_delta' }> =>
        e.type === 'html_preview_delta'
    );
    assert.ok(previewDeltas.length >= 2, 'cloud stream must emit progressive html_preview_delta frames');
    assert.equal(previewDeltas[0].filePath, 'index.html');
    assert.equal(midStreamSnapshotHadPreview, true, 'run snapshot must expose active streamingHtmlPreview for reload attach');

    const postDoneSub = subscribeToAgentRun(run.runId, project.workspaceId, () => {});
    assert.equal(postDoneSub?.snapshot.streamingHtmlPreview, undefined, 'streamingHtmlPreview must clear once write_html completes');
    postDoneSub?.unsubscribe();

    // Also verify Local Claude CLI `input_json_delta` streaming preview
    const prevClaudeBin = process.env.HIDESIGN_CLAUDE_BIN;
    const prevReqAuth = process.env.HIDESIGN_REQUIRE_AUTH;
    try {
      delete process.env.HIDESIGN_REQUIRE_AUTH;
      const fakeClaude = await writeExecutableNodeShim(
        tmpDataRoot,
        'fake-claude-stream',
        `
const fs = require('fs');
const args = process.argv.slice(2);
const mcpIdx = args.indexOf('--mcp-config');
const mcpCfg = JSON.parse(fs.readFileSync(args[mcpIdx + 1], 'utf8'));
const srv = mcpCfg.mcpServers.hidesign;
const htmlDoc = ${JSON.stringify(finalHtml)};
const fullJson = JSON.stringify({ filePath: 'index.html', label: 'CLI首屏', html: htmlDoc });
process.stdin.resume();
process.stdin.on('end', async () => {
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  send({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-5' });
  send({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'cli-tc-1', name: 'mcp__hidesign__write_html' } } });
  for (let i = 0; i < fullJson.length; i += 60) {
    send({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: fullJson.slice(i, i + 60) } } });
  }
  send({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } });
  await fetch(srv.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...srv.headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_html', arguments: JSON.parse(fullJson) } })
  });
  send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '本地 CLI 已完成流式写入。' } } });
  send({ type: 'result', is_error: false, result: '本地 CLI 已完成流式写入。' });
  process.exit(0);
});
`
      );
      process.env.HIDESIGN_CLAUDE_BIN = fakeClaude;
      const cliEvents: AgentStreamEvent[] = [];
      const cliRes = await streamCloudDesignAgent(
        makeSampleProject('prototype'),
        {
          projectId: 'proj-cli-html',
          stage: 'prototype',
          prompt: '使用本地 CLI 生成首屏',
          byok: { provider: 'local-claude', model: 'default', apiKey: '' },
        },
        (ev) => cliEvents.push(ev)
      );
      const cliPreviewDeltas = cliEvents.filter((e) => e.type === 'html_preview_delta');
      assert.ok(
        cliPreviewDeltas.length >= 2,
        `expected >=2 local-claude input_json_delta preview frames, got ${cliPreviewDeltas.length}`
      );
      assert.ok(cliRes.project.files['index.html']?.includes('Studio Flow'));
    } finally {
      if (prevClaudeBin === undefined) delete process.env.HIDESIGN_CLAUDE_BIN;
      else process.env.HIDESIGN_CLAUDE_BIN = prevClaudeBin;
      if (prevReqAuth !== undefined) process.env.HIDESIGN_REQUIRE_AUTH = prevReqAuth;
    }
  } finally {
    await fs.rm(tmpDataRoot, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// 2. Deliverable 2: First-Frame Self-Healing Telemetry & All-3-Stage Design Review
// ============================================================================
test('P1-A2: WCAG contrast evaluator, first-frame telemetry formatter, and injected runtime audit probe work accurately', () => {
  assert.equal(evaluateWcagContrastRatio('#ffffff', '#ffffff'), 1);
  const highRatio = evaluateWcagContrastRatio('#181715', '#faf9f6');
  assert.ok(highRatio !== null && highRatio > 14);
  const lowRatio = evaluateWcagContrastRatio('#9ca3af', '#f3f4f6');
  assert.ok(lowRatio !== null && lowRatio < 3);

  assert.equal(
    hasActionableFirstFrameTelemetry({
      runtimeErrors: [],
      contrastFailures: [],
      unlabeledButtons: [],
      mobileOverflow: { viewportWidth: 390, scrollWidth: 392, overflowPx: 2, offendingSelectors: [] },
    }),
    false,
    '<= 4px subpixel tolerance must not trigger unnecessary self-heal loop'
  );

  const sampleTelemetry = {
    runtimeErrors: ['TypeError: Cannot read properties of null (reading "addEventListener") (line 84)'],
    contrastFailures: [
      {
        theme: 'dark' as const,
        selector: 'p.subtitle[data-od-id="od-4"]',
        text: '上次同步于 5 分钟前',
        fg: '#555555',
        bg: '#18181b',
        ratio: 2.31,
        required: 4.5,
      },
    ],
    unlabeledButtons: [
      {
        selector: 'button.icon-btn[data-od-id="od-9"]',
        tag: 'button',
        htmlSnippet: '<button class="icon-btn"><svg></svg></button>',
      },
    ],
    mobileOverflow: {
      viewportWidth: 390,
      scrollWidth: 540,
      overflowPx: 150,
      offendingSelectors: ['div.wide-toolbar[data-od-id="od-2"]'],
    },
  };
  assert.equal(hasActionableFirstFrameTelemetry(sampleTelemetry), true);

  const zhHeal = formatSelfHealPromptFromTelemetry('index.html', sampleTelemetry, 'zh');
  assert.match(zhHeal.displayContent, /4 项/);
  assert.match(zhHeal.prompt, /patch_html/);
  assert.match(zhHeal.prompt, /2\.31:1/);
  assert.match(zhHeal.prompt, /aria-label/);
  assert.match(zhHeal.prompt, /390px/);

  const enHeal = formatSelfHealPromptFromTelemetry('index.html', sampleTelemetry, 'en');
  assert.equal(CJK_RE.test(enHeal.displayContent), false);
  assert.match(enHeal.prompt, /WCAG AA Contrast Failures/);

  const injected = injectHiDesignPreviewBridges('<!DOCTYPE html><html><body><button><svg></svg></button></body></html>');
  assert.match(injected, /HIDESIGN_RUN_FIRST_FRAME_AUDIT/);
  assert.match(injected, /HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY/);
  assert.match(injected, /getReportedErrors/);
});

test('P1-A2: run_design_review & CritiqueDrawer operate across all 3 stages (Idea, Sketch, Prototype) with stage-isolated replaceOpen and bilingual parity', async () => {
  for (const st of ['idea', 'sketch', 'prototype'] as const) {
    const tools = getAllowedToolsForStage(st);
    assert.ok(tools.includes('run_design_review'), `${st} must allow run_design_review`);
    assert.ok(tools.includes('resolve_critiques'), `${st} must allow resolve_critiques`);
  }

  let project = makeSampleProject('idea');
  project.critiques = [
    {
      id: 'crit-proto-existing',
      stage: 'prototype',
      filePath: 'index.html',
      personaName: '无障碍审查',
      personaRole: '设计系统架构师',
      severity: 'warning',
      title: '次级文本对比度偏低',
      comment: '暗色模式下辅助说明不足 4.5:1。',
      fixPrompt: '提高暗色模式 --muted 亮度。',
      resolved: false,
    },
  ];

  // Run Stage 1 (Idea) review via streamCloudDesignAgent
  let ideaStep = 0;
  const ideaReviewModel = new MockLanguageModelV1({
    doStream: async () => {
      ideaStep += 1;
      if (ideaStep === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-rev-idea',
                toolName: 'run_design_review',
                args: JSON.stringify({
                  replaceOpen: true,
                  items: [
                    {
                      targetRef: 'f-1',
                      personaName: '产品负责人',
                      personaRole: '需求架构师',
                      severity: 'warning',
                      title: '缺少音频导入失败与空白首屏引导定义',
                      comment: '当前功能清单仅覆盖正常剪辑态，未定义首次进入无音频与转写失败回退流程。',
                      fixPrompt: '在产品简报与功能清单中补充音频导入容错及首次示例节目引导。',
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
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已完成需求完备性走查。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 110, completionTokens: 20 } },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });

  const baseBeforeIdeaRun = JSON.parse(JSON.stringify(project)) as ProjectRecord;
  const ideaRes = await streamCloudDesignAgent(
    project,
    { projectId: project.id, stage: 'idea', prompt: '执行需求完备性走查' },
    () => {},
    undefined,
    { model: ideaReviewModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
  );
  project = mergeAgentResultIntoLatestProject(project, ideaRes.project, 'idea', baseBeforeIdeaRun);

  assert.equal(project.critiques.length, 2, 'Stage 1 review must keep Stage 3 open critique intact');
  assert.ok(project.critiques.some((c) => c.stage === 'idea' && !c.resolved));
  assert.ok(project.critiques.some((c) => c.id === 'crit-proto-existing' && !c.resolved));

  // Verify CritiqueDrawer SSR in both zh and en across Idea & Sketch stages (zero leaked CJK in EN)
  for (const activeStage of ['idea', 'sketch', 'prototype'] as const) {
    const enHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(CritiqueDrawer, {
          open: true,
          critiques: [],
          activeStage,
          hasIdeaReady: true,
          hasSketchElements: activeStage === 'sketch',
          hasPrototypeFiles: activeStage === 'prototype',
          isLiveModel: true,
          onRunReview: () => {},
          onClose: () => {},
          onFixCritique: () => {},
        })
      )
    );
    assert.equal(
      CJK_RE.test(enHtml),
      false,
      `CritiqueDrawer in EN mode for stage=${activeStage} leaked CJK: ${enHtml}`
    );
  }
});

// ============================================================================
// 3. Deliverable 3: Stage 2 `selectedElementIds`, `patch_sketch_elements` & Freedraw Tidy
// ============================================================================
test('P1-A3: patch_sketch_elements updates/removes/adds targeted elements while strictly preserving unselected elements', async () => {
  const initialScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'frame-keep',
        type: 'rectangle',
        x: 40,
        y: 60,
        width: 360,
        height: 480,
        strokeColor: '#1e1e1e',
        backgroundColor: '#ffffff',
        version: 2,
        versionNonce: 101,
        boundElements: [{ id: 'frame-keep__label', type: 'text' }],
      },
      {
        id: 'frame-keep__label',
        type: 'text',
        containerId: 'frame-keep',
        x: 56,
        y: 72,
        width: 200,
        height: 24,
        text: '保留的主画框',
        originalText: '保留的主画框',
        version: 2,
        versionNonce: 102,
      },
      {
        id: 'btn-selected',
        type: 'rectangle',
        x: 80,
        y: 140,
        width: 140,
        height: 44,
        strokeColor: '#525252',
        backgroundColor: '#f5f5f4',
        version: 3,
        versionNonce: 201,
        boundElements: [{ id: 'btn-selected__label', type: 'text' }],
      },
      {
        id: 'btn-selected__label',
        type: 'text',
        containerId: 'btn-selected',
        x: 92,
        y: 152,
        width: 110,
        height: 20,
        text: '旧按钮文案',
        originalText: '旧按钮文案',
        version: 3,
        versionNonce: 202,
      },
      {
        id: 'chip-obsolete',
        type: 'rectangle',
        x: 240,
        y: 140,
        width: 90,
        height: 36,
        version: 1,
        versionNonce: 301,
        boundElements: [{ id: 'chip-obsolete__label', type: 'text' }],
      },
      {
        id: 'chip-obsolete__label',
        type: 'text',
        containerId: 'chip-obsolete',
        x: 248,
        y: 148,
        width: 72,
        height: 18,
        text: '待删标签',
        originalText: '待删标签',
        version: 1,
        versionNonce: 302,
      },
    ],
    appState: { viewBackgroundColor: '#f8fafc' },
    files: {},
  });

  // Selecting bound text child ID must automatically map to its parent container ID in digest
  const digest = summarizeSketchElementsForAgent(initialScene, ['btn-selected__label']);
  assert.match(digest, /SELECTED SKETCH ELEMENTS ON CANVAS \(1 selected/);
  assert.match(digest, /\[id="btn-selected"\].*label="旧按钮文案"/);
  assert.match(digest, /Surrounding Unselected Elements/);

  let step = 0;
  const sketchPatchModel = new MockLanguageModelV1({
    doStream: async () => {
      step += 1;
      if (step === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-patch-sk',
                toolName: 'patch_sketch_elements',
                args: JSON.stringify({
                  label: '精修框选按钮',
                  removeIds: ['chip-obsolete'],
                  update: [
                    {
                      id: 'btn-selected',
                      label: '立即导出音频',
                      width: 176,
                      backgroundColor: '#181715',
                      textColor: '#ffffff',
                    },
                  ],
                  add: [
                    {
                      type: 'rectangle',
                      x: 80,
                      y: 210,
                      width: 280,
                      height: 64,
                      label: '导出进度提示条',
                    },
                  ],
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 120, completionTokens: 90 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已针对框选按钮完成局部精修。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 130, completionTokens: 20 } },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });

  const proj = makeSampleProject('sketch');
  proj.sketchSceneJson = initialScene;
  const res = await streamCloudDesignAgent(
    proj,
    {
      projectId: proj.id,
      stage: 'sketch',
      prompt: '把选中的按钮改成深色主按钮“立即导出音频”，删掉旁边旧标签并加一个导出进度条',
      selectedSketchElementIds: ['btn-selected'],
    },
    () => {},
    undefined,
    { model: sketchPatchModel, provider: 'anthropic', modelId: 'claude-sonnet-4-5', visionSupported: true }
  );

  const parsed = JSON.parse(res.project.sketchSceneJson) as {
    elements: Array<Record<string, unknown>>;
  };
  // Unselected frame-keep & its bound text child remain completely untouched
  const keptFrame = parsed.elements.find((e) => e.id === 'frame-keep');
  assert.ok(keptFrame, 'unselected frame-keep must remain intact');
  assert.equal(keptFrame.versionNonce, 101);

  // Obsolete chip AND its cascaded bound text child carry CvRDT tombstones (`isDeleted: true`)
  // and NEVER resurrect across server/multiplayer CRDT joins
  const liveAfterPatch = parsed.elements.filter((e) => !e.isDeleted);
  assert.equal(liveAfterPatch.some((e) => e.id === 'chip-obsolete'), false);
  assert.equal(liveAfterPatch.some((e) => e.id === 'chip-obsolete__label'), false);
  const crdtJoined = JSON.parse(
    mergeSketchSceneJsonCrdt(initialScene, res.project.sketchSceneJson)
  ) as { elements: Array<Record<string, unknown>> };
  const liveAfterCrdt = crdtJoined.elements.filter((e) => !e.isDeleted);
  assert.equal(liveAfterCrdt.some((e) => e.id === 'chip-obsolete'), false);
  assert.equal(liveAfterCrdt.some((e) => e.id === 'chip-obsolete__label'), false);

  // Updated button has new width, bumped versionNonce, and updated bound label text
  const updatedBtn = parsed.elements.find((e) => e.id === 'btn-selected')!;
  assert.equal(updatedBtn.width, 176);
  assert.notEqual(updatedBtn.versionNonce, 201);
  const updatedBtnLabel = parsed.elements.find((e) => e.id === 'btn-selected__label')!;
  assert.equal(updatedBtnLabel.text, '立即导出音频');

  // Added progress bar exists
  assert.ok(
    parsed.elements.some(
      (e) =>
        e.type === 'rectangle' &&
        (e.label as { text?: string } | undefined)?.text === '导出进度提示条'
    )
  );
});

test('P1-A3: normalizeFreedrawSketchScene converts Apple Pencil freedraw loops & two-stroke arrows into 8px-aligned shapes with selection scoping and zero protected-file edits', async () => {
  // Build synthetic freehand strokes:
  // 1) Two stacked hand-drawn cards with slight 7px jitter (should co-align to identical x & width on 8px grid!)
  // 2) A circular avatar freedraw loop -> ellipse
  // 3) A shaft stroke + chevron V-head stroke -> merged single arrow
  // 4) An unselected freedraw stroke that must stay `freedraw` when selection scoping is used
  const circlePts: Array<[number, number]> = [];
  for (let i = 0; i <= 24; i += 1) {
    const theta = (i / 24) * Math.PI * 2;
    circlePts.push([40 + Math.cos(theta) * 40, 40 + Math.sin(theta) * 40]);
  }

  const sceneWithFreedraw = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'fd-card-1',
        type: 'freedraw',
        x: 101,
        y: 82,
        width: 238,
        height: 118,
        points: [
          [0, 0],
          [238, 2],
          [236, 118],
          [2, 116],
          [0, 1],
        ],
      },
      {
        id: 'fd-card-2',
        type: 'freedraw',
        x: 106,
        y: 226,
        width: 243,
        height: 121,
        points: [
          [0, 0],
          [243, 1],
          [241, 121],
          [1, 119],
          [0, 2],
        ],
      },
      {
        id: 'fd-avatar',
        type: 'freedraw',
        x: 420,
        y: 84,
        width: 80,
        height: 80,
        points: circlePts,
      },
      {
        id: 'fd-shaft',
        type: 'freedraw',
        x: 350,
        y: 140,
        width: 120,
        height: 3,
        points: [
          [0, 0],
          [60, 2],
          [120, 1],
        ],
      },
      {
        id: 'fd-head',
        type: 'freedraw',
        x: 454,
        y: 126,
        width: 18,
        height: 28,
        points: [
          [0, 0],
          [18, 14],
          [0, 28],
        ],
      },
      {
        id: 'fd-unselected',
        type: 'freedraw',
        x: 600,
        y: 80,
        width: 90,
        height: 4,
        points: [
          [0, 0],
          [90, 2],
        ],
      },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });

  assert.equal(countLiveFreedrawElements(sceneWithFreedraw), 6);
  assert.equal(countLiveFreedrawElements(sceneWithFreedraw, ['fd-card-1', 'fd-card-2']), 2);

  // Scoped tidy: only normalize selected strokes, leaving fd-unselected as freedraw!
  const scoped = normalizeFreedrawSketchScene(sceneWithFreedraw, {
    selectedElementIds: ['fd-card-1', 'fd-card-2', 'fd-avatar', 'fd-shaft', 'fd-head'],
  });
  assert.equal(scoped.changed, true);
  assert.equal(scoped.normalizedStrokeCount, 5);
  assert.equal(scoped.recognizedCounts.rectangle, 2);
  assert.equal(scoped.recognizedCounts.ellipse, 1);
  assert.equal(scoped.recognizedCounts.arrow, 1);

  const parsedScoped = JSON.parse(scoped.sceneJson) as {
    elements: Array<Record<string, unknown>>;
  };
  const card1 = parsedScoped.elements.find((e) => e.id === 'fd-card-1')!;
  const card2 = parsedScoped.elements.find((e) => e.id === 'fd-card-2')!;
  assert.equal(card1.type, 'rectangle');
  assert.equal(card2.type, 'rectangle');
  assert.equal(card1.x, card2.x, 'co-aligned stacked cards must snap to identical X');
  assert.equal(card1.width, card2.width, 'co-aligned stacked cards must snap to identical Width');
  assert.equal(Number(card1.x) % 8, 0, 'X coordinate must snap to 8px grid');
  assert.equal(Number(card1.width) % 8, 0, 'Width must snap to 8px grid');

  const mergedArrow = parsedScoped.elements.find((e) => e.id === 'fd-shaft')!;
  assert.equal(mergedArrow.type, 'arrow');
  assert.equal(mergedArrow.endArrowhead, 'arrow');
  assert.equal(
    parsedScoped.elements.filter((e) => !e.isDeleted).some((e) => e.id === 'fd-head'),
    false,
    'arrowhead stroke must merge into arrow as CvRDT tombstone'
  );
  assert.equal(
    countLiveFreedrawElements(mergeSketchSceneJsonCrdt(sceneWithFreedraw, scoped.sceneJson)),
    1,
    'merged arrowhead tombstone must never resurrect across CvRDT join'
  );

  const untouched = parsedScoped.elements.find((e) => e.id === 'fd-unselected')!;
  assert.equal(untouched.type, 'freedraw', 'unselected freedraw stroke must stay untouched');

  // Verify SketchCanvasHost live fiber selection reader filters deleted elements cleanly
  const mockContainer: Record<string, unknown> = {
    __reactFiber$mock123: {
      return: {
        stateNode: {
          state: { selectedElementIds: { 'el-live': true, 'el-deleted': true, 'el-off': false } },
          scene: {
            getNonDeletedElements: () => [{ id: 'el-live', isDeleted: false }],
          },
        },
      },
    },
  };
  const fakeRoot = {
    querySelector: (sel: string) => (sel === '.excalidraw-container' ? mockContainer : null),
  } as unknown as HTMLElement;
  assert.deepEqual(readLiveExcalidrawSelectedElementIds(fakeRoot), ['el-live']);
});

// ============================================================================
// 4. Deliverable 4: Reverse Stage Sync (`Prototype → Idea & Sketch`)
// ============================================================================
test('P1-A4: Reverse Stage Sync detects iterated Prototype ahead of Idea & Sketch and reconciles stageSync with zero ping-pong drift', async () => {
  let project = makeSampleProject('prototype');
  project.sketchSceneJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [{ id: 'box-1', type: 'rectangle', x: 40, y: 40, width: 320, height: 240, versionNonce: 11 }],
    appState: {},
    files: {},
  });
  project.files = {
    'index.html':
      '<!DOCTYPE html><html><head><title>剪辑台</title></head><body><main><h1>逐字稿剪辑</h1><button data-nav-target="publish.html">去发布</button></main></body></html>',
  };
  project.productGraph.screens = [
    { id: 's-1', code: '01', title: '剪辑台', route: '/', filePath: 'index.html', purpose: '剪辑主屏' },
  ];
  project.stageSync = markPrototypeSynced(project);

  // Immediately after forward sync, zero forward or reverse drift exists
  let wf = evaluateStageWorkflow(project);
  assert.equal(wf.ideaBehindPrototype, false);
  assert.equal(wf.sketchBehindPrototype, false);
  assert.equal(wf.showPrototypeSyncBanner, false);

  // User iterates in Stage 3: adds a new `publish.html` screen with platform distribution controls
  project.stageSync = prepareStageSyncBeforePrototypeMutation(project);
  project.files['publish.html'] =
    '<!DOCTYPE html><html><head><title>多平台发布</title></head><body><header><h1>多平台发布检查单</h1></header><form><input placeholder="输入单集标题" /><button type="submit">一键分发至小宇宙与 Apple Podcasts</button></form></body></html>';
  project.productGraph.screens.push({
    id: 's-2',
    code: '02',
    title: '多平台发布',
    route: '/publish',
    filePath: 'publish.html',
    purpose: '多平台RSS分发',
  });

  wf = evaluateStageWorkflow(project);
  assert.equal(wf.ideaBehindPrototype, true);
  assert.equal(wf.sketchBehindPrototype, true);
  assert.equal(wf.showIdeaReverseSyncBanner, true);
  assert.equal(wf.showSketchReverseSyncBanner, true);
  assert.equal(wf.showPrototypeReverseSyncBadge, true);

  // Digest extracts screens, headings, controls, and nav links
  const digest = extractPrototypeStructureDigest(project.files, project.productGraph.screens, 'index.html');
  assert.equal(digest.screens.length, 2);
  assert.deepEqual(digest.screens[0].navTargets, ['publish.html']);
  assert.ok(digest.markdownDigest.includes('一键分发至小宇宙与 Apple Podcasts'));

  // Dismissal hides banner until next prototype edit
  const dismissedProj = { ...project, stageSync: dismissReversePrototypeDrift(project) };
  assert.equal(evaluateStageWorkflow(dismissedProj).showIdeaReverseSyncBanner, false);

  // Execute Reverse Sync: Prototype -> Idea
  const ideaPrompt = buildReverseSyncToIdeaPrompt(project, 'zh');
  let ideaStep = 0;
  const reverseIdeaModel = new MockLanguageModelV1({
    doStream: async () => {
      ideaStep += 1;
      if (ideaStep === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-rev-sync-idea',
                toolName: 'update_product_graph',
                args: JSON.stringify({
                  brief: '面向独立播客制作人的逐字稿分轨剪辑与小宇宙/Apple Podcasts 多平台分发工作台',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 100, completionTokens: 60 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已将多平台发布能力逆向同步至产品简报。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 110, completionTokens: 20 } },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });

  const baseBeforeIdeaSync = JSON.parse(JSON.stringify(project)) as ProjectRecord;
  const ideaSyncRes = await streamCloudDesignAgent(
    project,
    {
      projectId: project.id,
      stage: 'idea',
      syncSource: 'prototype-to-idea',
      displayContent: ideaPrompt.displayContent,
      prompt: ideaPrompt.prompt,
    },
    () => {},
    undefined,
    { model: reverseIdeaModel, provider: 'anthropic', modelId: 'claude-sonnet-4-5', visionSupported: true }
  );
  project = mergeAgentResultIntoLatestProject(
    project,
    ideaSyncRes.project,
    'idea',
    baseBeforeIdeaSync
  );

  wf = evaluateStageWorkflow(project);
  assert.equal(wf.ideaBehindPrototype, false, 'Idea reverse drift must clear after Prototype->Idea sync');
  assert.equal(
    wf.prototypeStaleFromIdea,
    false,
    'Reverse-updating Idea from Prototype must NEVER trigger false forward Prototype drift!'
  );
  assert.equal(wf.sketchBehindPrototype, true, 'Sketch is still awaiting reverse sync');

  // Execute Reverse Sync: Prototype -> Sketch
  const sketchPrompt = buildReverseSyncToSketchPrompt(project, 'en');
  assert.equal(CJK_RE.test(sketchPrompt.displayContent), false);
  let sketchStep = 0;
  const reverseSketchModel = new MockLanguageModelV1({
    doStream: async () => {
      sketchStep += 1;
      if (sketchStep === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-rev-sync-sk',
                toolName: 'patch_sketch_elements',
                args: JSON.stringify({
                  label: '同步多平台发布页线框',
                  add: [
                    { type: 'rectangle', x: 440, y: 40, width: 320, height: 240, label: '02 多平台发布' },
                    { type: 'arrow', x: 360, y: 140, width: 80, height: 0, label: '① 去发布' },
                  ],
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 100, completionTokens: 60 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已同步双屏流转线框。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 110, completionTokens: 20 } },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });

  const baseBeforeSketchSync = JSON.parse(JSON.stringify(project)) as ProjectRecord;
  const sketchSyncRes = await streamCloudDesignAgent(
    project,
    {
      projectId: project.id,
      stage: 'sketch',
      syncSource: 'prototype-to-sketch',
      prompt: sketchPrompt.prompt,
    },
    () => {},
    undefined,
    { model: reverseSketchModel, provider: 'anthropic', modelId: 'claude-sonnet-4-5', visionSupported: true }
  );
  project = mergeAgentResultIntoLatestProject(
    project,
    sketchSyncRes.project,
    'sketch',
    baseBeforeSketchSync
  );

  wf = evaluateStageWorkflow(project);
  assert.equal(wf.ideaBehindPrototype, false);
  assert.equal(wf.sketchBehindPrototype, false);
  assert.equal(wf.prototypeStaleFromSketch, false);
  assert.equal(wf.showPrototypeSyncBanner, false);
});

// ============================================================================
// 5. Deliverable 5: Multi-Model Smart Routing, 429/5xx Failover & CLI Warm Pool
// ============================================================================
test('P1-A5: Vault multi-model smart routing, 429/5xx automatic failover, and ModelSettingsModal bilingual UI', async () => {
  const tmpVaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p1a-vault-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevDbUrl = process.env.DATABASE_URL;
  try {
    process.env.HIDESIGN_DATA_DIR = tmpVaultDir;
    delete process.env.DATABASE_URL;

    const wsId = 'ws-routing-test';
    await saveWorkspaceByokSecret(wsId, {
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-fast-mini-key-123456',
    });
    await saveWorkspaceByokSecret(wsId, {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      apiKey: 'sk-ant-flagship-key-789012',
    });

    const initialStatus = await getWorkspaceByokStatus(wsId);
    assert.equal(initialStatus.savedModels?.length, 2);

    const recommended = inferRecommendedRoutingRoles(initialStatus.savedModels || []);
    assert.equal(recommended.fastModelId, 'openai::gpt-4o-mini');
    assert.equal(recommended.flagshipModelId, 'anthropic::claude-sonnet-4-5');
    assert.equal(classifyModelCapabilityTier('openai', 'gpt-4o-mini'), 'fast');
    assert.equal(classifyModelCapabilityTier('anthropic', 'claude-sonnet-4-5'), 'flagship');

    assert.equal(
      classifyAgentWorkloadTier({ stage: 'prototype', prompt: '为什么顶部导航采用左对齐布局？' }),
      'fast'
    );
    assert.equal(
      classifyAgentWorkloadTier({ stage: 'prototype', prompt: '帮我把导航栏改成吸顶毛玻璃样式' }),
      'flagship'
    );

    const routedStatus = await updateWorkspaceModelRouting(wsId, {
      fastModelId: recommended.fastModelId,
      flagshipModelId: recommended.flagshipModelId,
      autoFailoverEnabled: true,
    });
    assert.equal(routedStatus?.fastModelId, 'openai::gpt-4o-mini');
    assert.equal(routedStatus?.flagshipModelId, 'anthropic::claude-sonnet-4-5');
    assert.equal(routedStatus?.autoFailoverEnabled, true);

    const fastChain = await getWorkspaceByokRoutingChain(wsId, { taskTier: 'fast' });
    assert.equal(fastChain.length, 2);
    assert.equal(fastChain[0].model, 'gpt-4o-mini');
    assert.equal(fastChain[1].model, 'claude-sonnet-4-5');

    const flagChain = await getWorkspaceByokRoutingChain(wsId, { taskTier: 'flagship' });
    assert.equal(flagChain.length, 2);
    assert.equal(flagChain[0].model, 'claude-sonnet-4-5');
    assert.equal(flagChain[1].model, 'gpt-4o-mini');

    // Verify disabling autoFailover trims chain to single primary model
    await updateWorkspaceModelRouting(wsId, { autoFailoverEnabled: false });
    const noFailoverChain = await getWorkspaceByokRoutingChain(wsId, { taskTier: 'flagship' });
    assert.equal(noFailoverChain.length, 1);

    // Verify retryable 429/5xx classifier
    assert.equal(isRetryableFailoverModelError(Object.assign(new Error('Too Many Requests'), { statusCode: 429 })), true);
    assert.equal(isRetryableFailoverModelError(Object.assign(new Error('Bad Gateway'), { statusCode: 502 })), true);
    assert.equal(isRetryableFailoverModelError(new Error('Anthropic overloaded_error (529)')), true);
    assert.equal(isRetryableFailoverModelError(Object.assign(new Error('Aborted'), { name: 'AbortError' })), false);
    assert.equal(isRetryableFailoverModelError(new Error('SSRF 受限的内网地址')), false);

    // Verify real end-to-end 429 failover in streamCloudDesignAgent (using local-claude failing 429 -> local-codex succeeding!)
    const prevClaude = process.env.HIDESIGN_CLAUDE_BIN;
    const prevCodex = process.env.HIDESIGN_CODEX_BIN;
    const prevAuth = process.env.HIDESIGN_REQUIRE_AUTH;
    try {
      delete process.env.HIDESIGN_REQUIRE_AUTH;
      const failingClaude = await writeExecutableNodeShim(
        tmpVaultDir,
        'claude-429',
        `
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'result', is_error: true, result: 'HTTP 429 rate_limit_error: Too many requests' }) + '\\n');
  process.exit(1);
});
`
      );
      const backupCodex = await writeExecutableNodeShim(
        tmpVaultDir,
        'codex-backup',
        `
const args = process.argv.slice(2);
if (args[0] === 'exec') {
  let s = '';
  process.stdin.on('data', d => s += d);
  process.stdin.on('end', () => {
    const card = JSON.stringify({
      title: '容灾恢复方案',
      tagline: '主模型触发 429 限流后由备用模型无缝接管生成。',
      persona: '高并发团队设计师',
      differentiator: '验证多模型容灾切换零中断。',
      recommendedDesignSystem: 'minimal',
      accentHint: '#181715'
    });
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: card } }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
    process.exit(0);
  });
  return;
}
let buf = '';
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', c => {
  buf += c.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-backup' } });
    else if (msg.method === 'thread/start') send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-bk' }, model: 'gpt-5.4' } });
    else if (msg.method === 'turn/start') {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't-bk' } } });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: '备用模型已无缝接管并完成回答。' } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't-bk', status: 'completed' } } });
    }
  }
});
`
      );
      process.env.HIDESIGN_CLAUDE_BIN = failingClaude;
      process.env.HIDESIGN_CODEX_BIN = backupCodex;

      const failoverEvents: AgentStreamEvent[] = [];
      const failoverRes = await streamCloudDesignAgent(
        makeSampleProject('idea'),
        {
          projectId: 'proj-failover',
          stage: 'idea',
          prompt: '为什么采用单屏剪辑架构？',
          byok: { provider: 'local-claude', model: 'claude-sonnet-4-5', apiKey: '' },
          locale: 'en',
        },
        (ev) => failoverEvents.push(ev),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [{ provider: 'local-codex', model: 'gpt-5.4', apiKey: '' }]
      );
      assert.match(failoverRes.reply, /备用模型已无缝接管/);
      assert.equal(failoverRes.modelUsed, 'gpt-5.4');
      assert.ok(
        failoverEvents.some(
          (e) => e.type === 'thinking_delta' && /automatically failing over to backup model/i.test(e.delta)
        )
      );

      // Also verify shuffleSingleTensionCard 429 failover
      const shuffled = await shuffleSingleTensionCard({
        project: makeSampleProject('idea'),
        tensionId: 't-1',
        byok: { provider: 'local-claude', model: 'claude-haiku-4-5', apiKey: '' },
        fallbackByokConfigs: [{ provider: 'local-codex', model: 'gpt-5.4', apiKey: '' }],
      });
      assert.equal(shuffled.title, '容灾恢复方案');
    } finally {
      await disposeLocalCliWarmPool();
      if (prevClaude === undefined) delete process.env.HIDESIGN_CLAUDE_BIN;
      else process.env.HIDESIGN_CLAUDE_BIN = prevClaude;
      if (prevCodex === undefined) delete process.env.HIDESIGN_CODEX_BIN;
      else process.env.HIDESIGN_CODEX_BIN = prevCodex;
      if (prevAuth !== undefined) process.env.HIDESIGN_REQUIRE_AUTH = prevAuth;
    }

    // Verify ModelSettingsModal routing controls render with zero leaked CJK in English mode
    const modalEnHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(ModelSettingsModal, {
          open: true,
          config: { provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: '' },
          vaultStatus: routedStatus!,
          usage: null,
          canManageVault: true,
          onSaveVault: async () => {},
          onSelectSavedModel: async () => {},
          onDeleteSavedModel: async () => {},
          onUpdateModelRouting: async () => {},
          onClearVault: async () => {},
          onClose: () => {},
        })
      )
    );
    assert.ok(modalEnHtml.includes('data-hidesign-model-routing="true"'));
    assert.equal(
      CJK_RE.test(modalEnHtml.replace(/<option\s+value="[^"]*"/gi, '<option')),
      false,
      `ModelSettingsModal in EN mode leaked CJK: ${modalEnHtml}`
    );

    await deleteWorkspaceByokSecret(wsId);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
    await fs.rm(tmpVaultDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('P1-A5: localCliRunner warm process pool reuses initialized codex app-server across turns, multiplexes per-turn MCP servers, and reclaims on idle TTL', async () => {
  const tmpPoolDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p1a-warmpool-'));
  const prevCodex = process.env.HIDESIGN_CODEX_BIN;
  const prevAuth = process.env.HIDESIGN_REQUIRE_AUTH;

  try {
    delete process.env.HIDESIGN_REQUIRE_AUTH;
    await disposeLocalCliWarmPool();
    configureLocalCliWarmPool({ enabled: true, idleTtlMs: 120, maxWarmProcesses: 2 });

    const spawnLogPath = path.join(tmpPoolDir, 'spawns.log');
    const warmCodexBin = await writeExecutableNodeShim(
      tmpPoolDir,
      'codex-warm-pool-shim',
      `
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(spawnLogPath)}, String(process.pid) + '\\n');
const args = process.argv.slice(2);
const mcpUrlArg = args.find(a => a.startsWith('mcp_servers.hidesign.url='));
const mcpUrl = mcpUrlArg ? JSON.parse(mcpUrlArg.split('=').slice(1).join('=')) : '';
const mcpToken = process.env.HIDESIGN_LOCAL_MCP_TOKEN || '';
let buf = '';
let turnSeq = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', chunk => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-warm' } });
    } else if (msg.method === 'thread/start') {
      turnSeq += 1;
      send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-' + turnSeq }, model: 'gpt-5.4' } });
    } else if (msg.method === 'turn/start') {
      const tId = 'turn-' + turnSeq;
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tId } } });
      (async () => {
        const res = await fetch(mcpUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + mcpToken },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 10 + turnSeq,
            method: 'tools/call',
            params: {
              name: 'update_product_graph',
              arguments: { brief: '热进程池第 ' + turnSeq + ' 轮 MCP 写入' }
            }
          })
        });
        const j = await res.json();
        const ok = Boolean(j.result && !j.result.isError);
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm-' + turnSeq, delta: 'Turn ' + turnSeq + ' MCP=' + ok + ' PID=' + process.pid } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: tId, status: 'completed' } } });
      })();
    }
  }
});
`
    );
    process.env.HIDESIGN_CODEX_BIN = warmCodexBin;

    const beforeStats = getLocalCliWarmPoolStats();

    // Turn 1: Cold spawn -> parked in warm pool
    const proj1 = makeSampleProject('idea');
    const res1 = await streamCloudDesignAgent(
      proj1,
      {
        projectId: proj1.id,
        stage: 'idea',
        prompt: '第一轮更新简报',
        byok: { provider: 'local-codex', model: 'default', apiKey: '' },
      },
      () => {}
    );
    assert.match(res1.reply, /Turn 1 MCP=true/);
    assert.equal(res1.project.productGraph.brief, '热进程池第 1 轮 MCP 写入');

    const midStats = getLocalCliWarmPoolStats();
    assert.equal(midStats.idleCount, 1, 'process must be parked idle in warm pool after Turn 1');

    // Turn 2: Immediate reuse of warm process (0 re-spawn, routed to Turn 2's fresh MCP server!)
    const proj2 = makeSampleProject('idea');
    const res2 = await streamCloudDesignAgent(
      proj2,
      {
        projectId: proj2.id,
        stage: 'idea',
        prompt: '第二轮更新简报',
        byok: { provider: 'local-codex', model: 'default', apiKey: '' },
      },
      () => {}
    );
    assert.match(res2.reply, /Turn 2 MCP=true/);
    assert.equal(res2.project.productGraph.brief, '热进程池第 2 轮 MCP 写入');

    const afterTurn2Stats = getLocalCliWarmPoolStats();
    assert.equal(
      afterTurn2Stats.warmHits - beforeStats.warmHits,
      1,
      'Turn 2 must hit warm process pool without respawning'
    );
    const spawnPids = (await fs.readFile(spawnLogPath, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(spawnPids.length, 1, 'only 1 OS child process should have been spawned across both turns');

    // Wait past 120ms idleTtlMs -> verify automatic idle reclamation
    await new Promise((r) => setTimeout(r, 240));
    const reclaimedStats = getLocalCliWarmPoolStats();
    assert.equal(reclaimedStats.idleCount, 0, 'idle process must be automatically reclaimed after TTL');
    assert.ok(reclaimedStats.idleReclaimed > beforeStats.idleReclaimed);
  } finally {
    configureLocalCliWarmPool({ enabled: true, idleTtlMs: 90_000, maxWarmProcesses: 2 });
    await disposeLocalCliWarmPool();
    if (prevCodex === undefined) delete process.env.HIDESIGN_CODEX_BIN;
    else process.env.HIDESIGN_CODEX_BIN = prevCodex;
    if (prevAuth !== undefined) process.env.HIDESIGN_REQUIRE_AUTH = prevAuth;
    await fs.rm(tmpPoolDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ============================================================================
// Opt-in Real Headless Chrome Full-Stack E2E Verification (RUN_CHROME_E2E=1)
// ============================================================================

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (fsSync.existsSync(p)) return p;
  }
  return null;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Failed to allocate free port')));
      }
    });
  });
}

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  public consoleErrors: string[] = [];
  public pageErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params?.exceptionDetails as { text?: string } | undefined;
        if (details?.text) this.pageErrors.push(details.text);
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        if (msg.params?.type === 'error') {
          const args = (msg.params?.args as Array<{ value?: unknown; description?: string }>) || [];
          const txt = args.map((a) => String(a.value ?? a.description ?? '')).join(' ');
          if (txt) this.consoleErrors.push(txt);
        }
      }
    });
    ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error('CDP WebSocket closed mid-command'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP connect timeout')), 5000);
      const onOpen = () => {
        clearTimeout(t);
        ws.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = () => {
        clearTimeout(t);
        ws.removeEventListener('open', onOpen);
        reject(new Error(`Failed to connect CDP WebSocket: ${wsUrl}`));
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onErr, { once: true });
    });
    const client = new SimpleCdpClient(ws);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    return client;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP timeout on ${method}`));
        }
      }, 10_000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'CDP Runtime.evaluate exception'
      );
    }
    return res.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

test(
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1): live streaming HTML shell, 390px + dual-theme first-frame telemetry, Excalidraw selection & freedraw tidy, reverse sync, all-stage CritiqueDrawer, model routing & zero-CJK English parity',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fsSync.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    // Guardrail: snapshot user .hidesign-data mtime to prove zero modification
    const userProjectsPath = path.join(process.cwd(), '.hidesign-data/projects.json');
    const userProjectsMtimeBefore = fsSync.existsSync(userProjectsPath)
      ? fsSync.statSync(userProjectsPath).mtimeMs
      : null;

    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-p1a-e2e-data-'));
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-p1a-e2e-chrome-'));
    const nextPort = await getFreePort();
    const cdpPort = await getFreePort();
    let nextProc: ReturnType<typeof spawn> | null = null;
    let chromeProc: ReturnType<typeof spawn> | null = null;
    let cdp: SimpleCdpClient | null = null;

    try {
      const projId = 'proj-p1a-chrome-e2e';
      // Neutral ASCII user content so English mode can strictly check zero leaked CJK in visible UI
      const baseProject: ProjectRecord = {
        id: projId,
        workspaceId: 'ws-demo',
        name: 'PulseCut Audio Studio',
        slug: 'pulsecut-audio-studio',
        activeStage: 'prototype',
        activeScreenFilePath: 'index.html',
        shareSlug: 'share-p1a-chrome-e2e-token-987654',
        shareEnabled: false,
        sketchSceneJson: JSON.stringify({
          elements: [
            {
              id: 'frame-main',
              type: 'rectangle',
              x: 48,
              y: 48,
              width: 320,
              height: 220,
              strokeColor: '#1e1e1e',
              backgroundColor: '#ffffff',
              fillStyle: 'solid',
              strokeWidth: 2,
              strokeStyle: 'solid',
              roughness: 0,
              opacity: 100,
              angle: 0,
              seed: 11,
              version: 1,
              versionNonce: 101,
              isDeleted: false,
              groupIds: [],
              boundElements: [],
            },
            {
              id: 'fd-loop-box',
              type: 'freedraw',
              x: 413,
              y: 63,
              width: 158,
              height: 94,
              strokeColor: '#1e1e1e',
              backgroundColor: 'transparent',
              strokeWidth: 2,
              roughness: 0,
              opacity: 100,
              seed: 22,
              version: 1,
              versionNonce: 202,
              isDeleted: false,
              points: [
                [0, 0],
                [156, 2],
                [158, 92],
                [2, 94],
                [1, 3],
              ],
            },
            {
              id: 'fd-arrow-shaft',
              type: 'freedraw',
              x: 372,
              y: 110,
              width: 38,
              height: 2,
              strokeColor: '#1e1e1e',
              backgroundColor: 'transparent',
              strokeWidth: 2,
              roughness: 0,
              opacity: 100,
              seed: 33,
              version: 1,
              versionNonce: 303,
              isDeleted: false,
              points: [
                [0, 0],
                [19, 1],
                [38, 1],
              ],
            },
            {
              id: 'fd-arrow-head',
              type: 'freedraw',
              x: 398,
              y: 100,
              width: 14,
              height: 22,
              strokeColor: '#1e1e1e',
              backgroundColor: 'transparent',
              strokeWidth: 2,
              roughness: 0,
              opacity: 100,
              seed: 44,
              version: 1,
              versionNonce: 404,
              isDeleted: false,
              points: [
                [0, 0],
                [14, 11],
                [0, 22],
              ],
            },
          ],
          appState: { viewBackgroundColor: '#f8fafc' },
          files: {},
        }),
        productGraph: {
          brief: 'Browser-first podcast timeline editor with instant transcript cuts.',
          activeTensionId: 'tc-1',
          designSystemSlug: 'linear',
          wireframeTemplateSlug: 'wireframe-greybox',
          prototypeTemplateSlug: 'web-prototype',
          tweaks: {
            densityScale: 1,
            fontMood: 'design-system',
            darkMode: false,
            themePolarity: 'auto',
          },
          tensionCards: [
            {
              id: 'tc-1',
              badge: 'Direction A',
              title: 'Transcript-First Cut',
              thesis: 'Edit audio directly by deleting transcript words.',
              accentHex: '#2563eb',
              recommendedDesignSystem: 'linear',
            },
          ],
          scopeFeatures: [
            { id: 'sf-1', label: 'Transcript Timeline', tier: 'p0' },
          ],
          genuiSurfaces: [],
          screens: [
            {
              id: 'scr-1',
              code: '01',
              title: 'Studio Timeline',
              route: '/index',
              filePath: 'index.html',
              purpose: 'Primary transcript cut surface',
            },
            {
              id: 'scr-2',
              code: '02',
              title: 'Batch Export Queue',
              route: '/export',
              filePath: 'export.html',
              purpose: 'Loudness normalization and MP3/WAV export',
            },
          ],
        },
        files: {
          'index.html': `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>PulseCut v1</title></head>
<body><main><h1>PulseCut v1</h1></main></body>
</html>`,
        },
        versions: [],
        comments: [],
        critiques: [
          {
            id: 'crit-idea-1',
            stage: 'idea',
            severity: 'p1',
            title: 'Missing offline autosave scope boundary',
            detail: 'Clarify IndexedDB draft recovery in P0 scope.',
            suggestion: 'Add IndexedDB crash recovery to P0 scope.',
            resolved: false,
            createdAt: new Date().toISOString(),
          },
          {
            id: 'crit-sketch-1',
            stage: 'sketch',
            severity: 'p0',
            title: 'Export screen lacks back-navigation arrow',
            detail: 'Screen 02 has no return flow to Studio Timeline.',
            suggestion: 'Connect Screen 02 header back to Screen 01.',
            resolved: false,
            createdAt: new Date().toISOString(),
          },
          {
            id: 'crit-proto-1',
            stage: 'prototype',
            severity: 'p1',
            title: 'Timeline lacks empty project onboarding state',
            detail: 'First-time users see no upload dropzone.',
            suggestion: 'Add data-hidesign-state-view="empty" dropzone.',
            resolved: false,
            createdAt: new Date().toISOString(),
          },
        ],
        messages: [],
        updatedAt: new Date().toISOString(),
      };

      // Simulate real workflow progression: Idea -> Sketch -> Prototype v1 -> iterated Prototype v2
      baseProject.stageSync = markSketchSyncedWithIdea(baseProject);
      baseProject.stageSync = markPrototypeSynced(baseProject);
      baseProject.stageSync = prepareStageSyncBeforePrototypeMutation(baseProject);
      baseProject.files = {
        'index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>PulseCut · Studio Timeline</title>
  <style>
    body { margin: 0; padding: 28px; background: #faf9f6; color: #181715; font-family: system-ui, sans-serif; }
    .bar { display: flex; gap: 12px; align-items: center; }
    .cta { background: #181715; color: #ffffff; border: 0; border-radius: 6px; padding: 8px 14px; }
  </style>
</head>
<body>
  <main>
    <div class="bar">
      <h1>PulseCut Studio</h1>
      <button class="cta" data-nav-target="export.html" type="button">Open Export Queue</button>
    </div>
  </main>
</body>
</html>`,
        'export.html': `<!doctype html><html><head><meta charset="utf-8"/><title>Batch Export Queue</title></head><body><h1>Batch Export Queue</h1></body></html>`,
      };
      const seededWf = evaluateStageWorkflow(baseProject);
      assert.equal(seededWf.showIdeaReverseSyncBanner, true);
      assert.equal(seededWf.showSketchReverseSyncBanner, true);

      await fs.writeFile(
        path.join(tmpDataDir, 'projects.json'),
        JSON.stringify({ projects: [baseProject] }, null, 2)
      );

      nextProc = spawn(
        process.execPath,
        ['server.mjs', '--prod', '--port', String(nextPort)],
        {
          cwd: path.join(process.cwd(), 'apps/web'),
          env: {
            ...process.env,
            NODE_ENV: 'production',
            NODE_OPTIONS: '--no-experimental-webstorage',
            HIDESIGN_DATA_DIR: tmpDataDir,
            HIDESIGN_AUTH_MODE: 'none',
          },
          stdio: 'ignore',
        }
      );

      let ready = false;
      for (let i = 0; i < 80; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Isolated production Next.js server failed to become ready');

      // Seed 2 BYOK profiles via real API so Multi-Model Smart Routing UI activates
      for (const prof of [
        { provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: 'sk-ant-test-flagship-12345' },
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-openai-test-fast-12345' },
      ]) {
        const saveRes = await fetch(`http://127.0.0.1:${nextPort}/api/settings/byok`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(prof),
        });
        assert.equal(saveRes.status, 200);
      }

      chromeProc = spawn(
        chromeBin,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          '--window-size=1440,900',
          `--remote-debugging-port=${cdpPort}`,
          `--user-data-dir=${profileDir}`,
          `http://127.0.0.1:${nextPort}/p/${projId}`,
        ],
        { stdio: 'ignore' }
      );

      let wsUrl = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
          if (listRes.ok) {
            const targets = (await listRes.json()) as Array<{
              type?: string;
              url?: string;
              webSocketDebuggerUrl?: string;
            }>;
            const pageTarget = targets.find(
              (t) => t.type === 'page' && t.url?.includes(`/p/${projId}`) && t.webSocketDebuggerUrl
            );
            if (pageTarget?.webSocketDebuggerUrl) {
              wsUrl = pageTarget.webSocketDebuggerUrl;
              break;
            }
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(wsUrl, 'Failed to attach CDP WebSocket to Headless Chrome page');

      cdp = await SimpleCdpClient.connect(wsUrl);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 2,
        mobile: false,
      });

      // Wait for Stage 3 workspace toolbar + reverse-sync trigger to mount
      const waitForSelector = async (selector: string, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = await cdp!.evalJson<boolean>(
            `Boolean(document.querySelector(${JSON.stringify(selector)}))`
          );
          if (found) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`Timed out waiting for selector: ${selector}`);
      };

      await waitForSelector('[data-hidesign-reverse-sync-trigger="true"]');

      // ----------------------------------------------------------------------
      // 1. Real Chromium Verification of Streaming HTML Shell (Zero-Flicker + Script Suspension)
      // ----------------------------------------------------------------------
      const shellSrcDoc = buildStreamingPreviewShellHtml('', {
        designTokensCss: ':root { --brand: rgb(37, 99, 235); }',
      });
      const chunk1 = prepareStreamingPreviewHtml(
        `<!doctype html><html><head><style>body > header.hero { background: var(--brand); color: rgb(255, 255, 255); padding: 20px; }</style><script>window.__AUTHOR_SCRIPT_EXECUTED = true;</script></head><body><header class="hero"><h1>Live Frame 1`
      );
      const chunk2 = prepareStreamingPreviewHtml(
        `<!doctype html><html><head><style>body > header.hero { background: rgb(22, 163, 74); color: rgb(255, 255, 255); padding: 20px; }</style><script>window.__AUTHOR_SCRIPT_EXECUTED = true;</script></head><body><header class="hero"><h1>Live Frame 2</h1><p class="sub">Progressive Growth</p></header>`
      );

      const streamVerify = await cdp.evalJson<{
        frame1Text: string;
        frame1Bg: string;
        frame2Text: string;
        frame2Bg: string;
        authorScriptRan: boolean;
        sameWindowSurvived: boolean;
      }>(`(async () => {
        const host = document.createElement('iframe');
        host.setAttribute('sandbox', 'allow-scripts');
        host.style.cssText = 'position:fixed;left:-2000px;top:0;width:800px;height:600px;';
        host.srcdoc = ${JSON.stringify(shellSrcDoc)};
        document.body.appendChild(host);
        await new Promise((resolve) => {
          host.addEventListener('load', () => resolve(), { once: true });
        });
        host.contentWindow.postMessage({ type: 'HIDESIGN_STREAM_HTML_UPDATE', html: ${JSON.stringify(chunk1)} }, '*');
        await new Promise((r) => setTimeout(r, 40));
        // Since sandbox="allow-scripts" without allow-same-origin is cross-origin, verify inside a 2nd probe via message echo OR inspect via same-origin srcdoc probe
        host.remove();

        // Also run a same-origin srcdoc iframe so we can directly inspect computed style, window survival & script suspension!
        const direct = document.createElement('iframe');
        direct.style.cssText = 'position:fixed;left:-2000px;top:0;width:800px;height:600px;';
        direct.srcdoc = ${JSON.stringify(shellSrcDoc)};
        document.body.appendChild(direct);
        await new Promise((resolve) => {
          direct.addEventListener('load', () => resolve(), { once: true });
        });
        direct.contentWindow.__SURVIVAL_TOKEN = 'alive-1';
        direct.contentWindow.postMessage({ type: 'HIDESIGN_STREAM_HTML_UPDATE', html: ${JSON.stringify(chunk1)} }, '*');
        await new Promise((r) => setTimeout(r, 40));
        const h1a = direct.contentDocument.querySelector('body > header.hero h1');
        const frame1Text = h1a ? h1a.textContent : '';
        const frame1Bg = getComputedStyle(direct.contentDocument.querySelector('body > header.hero')).backgroundColor;

        direct.contentWindow.postMessage({ type: 'HIDESIGN_STREAM_HTML_UPDATE', html: ${JSON.stringify(chunk2)} }, '*');
        await new Promise((r) => setTimeout(r, 40));
        const frame2Text = direct.contentDocument.body.textContent.trim();
        const frame2Bg = getComputedStyle(direct.contentDocument.querySelector('body > header.hero')).backgroundColor;
        const authorScriptRan = Boolean(direct.contentWindow.__AUTHOR_SCRIPT_EXECUTED);
        const sameWindowSurvived = direct.contentWindow.__SURVIVAL_TOKEN === 'alive-1';
        direct.remove();
        return { frame1Text, frame1Bg, frame2Text, frame2Bg, authorScriptRan, sameWindowSurvived };
      })()`);

      assert.equal(streamVerify.frame1Text, 'Live Frame 1');
      assert.equal(streamVerify.frame1Bg, 'rgb(37, 99, 235)', 'body > header.hero CSS must match without wrapper div interference');
      assert.match(streamVerify.frame2Text, /Live Frame 2/);
      assert.match(streamVerify.frame2Text, /Progressive Growth/);
      assert.equal(streamVerify.frame2Bg, 'rgb(22, 163, 74)');
      assert.equal(streamVerify.authorScriptRan, false, 'Author <script> must stay strictly suspended during streaming');
      assert.equal(streamVerify.sameWindowSurvived, true, 'Iframe window must stay alive across deltas with zero reload');

      // ----------------------------------------------------------------------
      // 2. Real Chromium Verification of First-Frame Sandbox Telemetry (390px @media + Dual-Theme WCAG + Runtime Error + Unlabeled Button)
      // ----------------------------------------------------------------------
      const brokenProtoSrcDoc = injectHiDesignPreviewBridges(
        `<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <style>
    html[data-theme="light"] body { background: #ffffff; color: #111827; margin: 0; }
    html[data-theme="dark"] body { background: #0f172a; color: #f8fafc; margin: 0; }
    .dark-trap { padding: 12px; background: #f1f5f9; color: #0f172a; }
    html[data-theme="dark"] .dark-trap { background: #1e293b; color: #334155; }
    @media (max-width: 480px) {
      .mobile-bleed { width: 540px; height: 32px; background: #e2e8f0; }
    }
  </style>
</head>
<body>
  <div class="dark-trap">Low contrast only in dark mode</div>
  <button id="icon-mute" type="button"><svg width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></button>
  <div class="mobile-bleed">Overflow bar</div>
  <script>
    nonExistentTelemetryTriggerFn();
  </script>
</body>
</html>`,
        { screenFilePath: 'broken.html', parentOrigin: `http://127.0.0.1:${nextPort}` }
      );

      const telemetryResult = await cdp.evalJson<{
        runtimeErrors: Array<{ message: string } | string>;
        contrastFailures: Array<{ selector: string; ratio: number; theme: string }>;
        unlabeledButtons: Array<{ selector: string } | string>;
        mobileOverflow: { overflowPx: number } | null;
      }>(`(async () => {
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Telemetry postMessage timeout')), 5000);
          const probe = document.createElement('iframe');
          probe.setAttribute('sandbox', 'allow-scripts');
          probe.style.cssText = 'position:fixed;left:-2000px;top:0;width:390px;height:844px;visibility:hidden;';
          const onMsg = (ev) => {
            if (ev.source !== probe.contentWindow) return;
            if (ev.data && ev.data.type === 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY') {
              clearTimeout(timer);
              window.removeEventListener('message', onMsg);
              probe.remove();
              resolve(ev.data.telemetry);
            }
          };
          window.addEventListener('message', onMsg);
          probe.addEventListener('load', () => {
            setTimeout(() => {
              probe.contentWindow.postMessage({ type: 'HIDESIGN_RUN_FIRST_FRAME_AUDIT', requestId: 'e2e-audit-1' }, '*');
            }, 60);
          }, { once: true });
          probe.srcdoc = ${JSON.stringify(brokenProtoSrcDoc)};
          document.body.appendChild(probe);
        });
      })()`);

      // Clear intentional probe exception from host CDP tracker before testing Studio UI interactions
      cdp.pageErrors = cdp.pageErrors.filter((e) => !e.includes('nonExistentTelemetryTriggerFn'));

      assert.ok(
        telemetryResult.runtimeErrors.some((e) =>
          (typeof e === 'string' ? e : e.message).includes('nonExistentTelemetryTriggerFn')
        ),
        `Expected runtime error capture in Chromium, got: ${JSON.stringify(telemetryResult.runtimeErrors)}`
      );
      assert.ok(
        telemetryResult.contrastFailures.some((c) => c.theme === 'dark' && c.ratio < 2),
        `Expected dark-theme WCAG AA contrast failure caught via real getComputedStyle, got: ${JSON.stringify(telemetryResult.contrastFailures)}`
      );
      assert.ok(
        telemetryResult.unlabeledButtons.some((s) =>
          (typeof s === 'string' ? s : s.selector).includes('icon-mute')
        ),
        `Expected unlabeled SVG button detection, got: ${JSON.stringify(telemetryResult.unlabeledButtons)}`
      );
      assert.ok(
        (telemetryResult.mobileOverflow?.overflowPx ?? 0) >= 140,
        `Expected real 390px @media horizontal overflow >= 140px, got: ${JSON.stringify(telemetryResult.mobileOverflow)}`
      );

      // ----------------------------------------------------------------------
      // 3. Stage 3 Reverse-Sync Popover & CritiqueDrawer Verification (ZH)
      // ----------------------------------------------------------------------
      await cdp.evalJson(`document.querySelector('[data-hidesign-reverse-sync-trigger="true"]').click()`);
      await waitForSelector('[data-hidesign-reverse-sync-menu="true"]');
      const menuRect = await cdp.evalJson<{ left: number; right: number; width: number; innerWidth: number }>(`(() => {
        const r = document.querySelector('[data-hidesign-reverse-sync-menu="true"]').getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width, innerWidth: window.innerWidth };
      })()`);
      assert.ok(
        menuRect.left >= 0 && menuRect.right <= menuRect.innerWidth && menuRect.width >= 190,
        `Unexpected reverse-sync menu rect: ${JSON.stringify(menuRect)}`
      );
      // Close reverse sync menu via Escape
      await cdp.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

      // Open CritiqueDrawer in Stage 3
      await cdp.evalJson(`document.querySelector('[data-hidesign-critique-trigger="true"]').click()`);
      await waitForSelector('[data-hidesign-drawer="critique"]');
      const protoCritiqueText = await cdp.evalJson<string>(
        `document.querySelector('[data-hidesign-drawer="critique"]').textContent || ''`
      );
      assert.match(protoCritiqueText, /Timeline lacks empty project onboarding state/);

      // ----------------------------------------------------------------------
      // 4. Stage 2 Excalidraw Live Fiber Selection + One-Click Freedraw Tidy + Reverse Sync Banner + Critique
      // ----------------------------------------------------------------------
      await cdp.evalJson(`document.querySelector('[data-hidesign-stage-tab="sketch"]').click()`);
      await waitForSelector('[data-hidesign-top-region="sketch-reverse-sync-banner"]');
      await waitForSelector('[data-hidesign-tidy-freedraw="true"]');
      await waitForSelector('.excalidraw.excalidraw-container', 15_000);

      // Stage 2 CritiqueDrawer shows Stage 2 critique!
      const sketchCritiqueText = await cdp.evalJson<string>(
        `document.querySelector('[data-hidesign-drawer="critique"]')?.textContent || ''`
      );
      assert.match(sketchCritiqueText, /Export screen lacks back-navigation arrow/);

      // Programmatically select `frame-main` on the real webpack-bundled Excalidraw App instance and fire pointerup
      const selectedOnRealExcalidraw = await cdp.evalJson<boolean>(`(async () => {
        const container = document.querySelector('.excalidraw.excalidraw-container');
        if (!container) return false;
        const fiberKey = Object.keys(container).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
        if (!fiberKey) return false;
        let curr = container[fiberKey];
        let appNode = null;
        for (let i = 0; i < 16 && curr; i++) {
          if (curr.stateNode && curr.stateNode.state && curr.stateNode.state.selectedElementIds && typeof curr.stateNode.setState === 'function') {
            appNode = curr.stateNode;
            break;
          }
          curr = curr.return;
        }
        if (!appNode) return false;
        appNode.setState({ selectedElementIds: { 'frame-main': true } });
        await new Promise((r) => setTimeout(r, 60));
        container.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        return Boolean(document.querySelector('[data-hidesign-sketch-selection-pill="true"]'));
      })()`);
      assert.equal(
        selectedOnRealExcalidraw,
        true,
        'SketchCanvasHost must detect live selectedElementIds from real Excalidraw 0.18.1 production bundle without touching HiDesignSketchCanvas.tsx'
      );

      // Clear selection so clicking Tidy Freedraw normalizes ALL 3 freedraw strokes (loop box + 2-stroke arrow)
      await cdp.evalJson(`(async () => {
        const container = document.querySelector('.excalidraw.excalidraw-container');
        const fiberKey = Object.keys(container).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
        let curr = container[fiberKey];
        while (curr && !(curr.stateNode?.state?.selectedElementIds && typeof curr.stateNode.setState === 'function')) curr = curr.return;
        curr.stateNode.setState({ selectedElementIds: {} });
        await new Promise((r) => setTimeout(r, 50));
        container.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 60));
      })()`);

      await cdp.evalJson(`document.querySelector('[data-hidesign-tidy-freedraw="true"]').click()`);

      // Wait for Tidy Freedraw button to disappear (0 freedraw left) and persist to API
      const tidyDeadline = Date.now() + 8000;
      let persistedFreedrawCount = 99;
      let persistedTypes: string[] = [];
      while (Date.now() < tidyDeadline) {
        const projRes = await fetch(`http://127.0.0.1:${nextPort}/api/projects/${projId}`);
        const projJson = (await projRes.json()) as { project: ProjectRecord };
        persistedFreedrawCount = countLiveFreedrawElements(projJson.project.sketchSceneJson);
        const scene = JSON.parse(projJson.project.sketchSceneJson) as {
          elements: Array<{ type?: string; isDeleted?: boolean }>;
        };
        persistedTypes = scene.elements.filter((e) => !e.isDeleted).map((e) => String(e.type));
        if (persistedFreedrawCount === 0) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.equal(persistedFreedrawCount, 0, 'All freedraw strokes must be tidied and persisted');
      assert.ok(persistedTypes.includes('arrow'), `Expected 2-stroke freedraw arrow normalized to arrow, got ${persistedTypes.join(',')}`);
      assert.equal(
        persistedTypes.filter((t) => t === 'rectangle').length,
        2,
        `Expected original frame + tidied rectangle loop, got ${persistedTypes.join(',')}`
      );

      // ----------------------------------------------------------------------
      // 5. Stage 1 Reverse Sync Banner & CritiqueDrawer + Multi-Model Smart Routing Persistence
      // ----------------------------------------------------------------------
      await cdp.evalJson(`document.querySelector('[data-hidesign-stage-tab="idea"]').click()`);
      await waitForSelector('[data-hidesign-top-region="idea-reverse-sync-banner"]');
      const ideaCritiqueText = await cdp.evalJson<string>(
        `document.querySelector('[data-hidesign-drawer="critique"]')?.textContent || ''`
      );
      assert.match(ideaCritiqueText, /Missing offline autosave scope boundary/);

      // Close CritiqueDrawer, open ModelSettingsModal, verify Multi-Model Smart Routing UI & select chevron invariant
      await cdp.evalJson(`document.querySelector('[data-hidesign-critique-trigger="true"]').click()`);
      await cdp.evalJson(`document.querySelector('[data-hidesign-model-settings-trigger="true"]').click()`);
      await waitForSelector('[data-hidesign-model-routing="true"]');

      const routingUiCheck = await cdp.evalJson<{
        selectCount: number;
        allSelectsOpacityZero: boolean;
      }>(`(() => {
        const box = document.querySelector('[data-hidesign-model-routing="true"]');
        const selects = Array.from(box.querySelectorAll('select'));
        return {
          selectCount: selects.length,
          allSelectsOpacityZero: selects.every((s) => s.className.includes('opacity-0')),
        };
      })()`);
      assert.equal(routingUiCheck.selectCount, 2, 'Expected Fast & Flagship StudioSelect controls');
      assert.equal(routingUiCheck.allSelectsOpacityZero, true, 'All routing selects must use StudioSelect opacity-0 custom chevron');

      // Close ModelSettingsModal before switching interface language via WorkspaceChrome LanguageSwitcher
      await cdp.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

      // ----------------------------------------------------------------------
      // 6. Switch to English Mode via Live LanguageSwitcher -> Zero Leaked CJK Across All New P1-A Surfaces
      // ----------------------------------------------------------------------
      await cdp.evalJson(`(() => {
        const sw = document.querySelector('[data-hidesign-lang-switcher="true"]');
        if (sw && sw.getAttribute('data-active-locale') !== 'en') {
          sw.click();
        }
      })()`);
      await waitForSelector('[data-hidesign-lang-switcher="true"][data-active-locale="en"]');

      const checkZeroVisibleCjk = async (contextLabel: string) => {
        const leaks = await cdp!.evalJson<string[]>(`(() => {
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          const found = [];
          let n;
          while ((n = walker.nextNode())) {
            const txt = (n.nodeValue || '').trim();
            if (!txt || !/[\\u4e00-\\u9fff]/.test(txt)) continue;
            const el = n.parentElement;
            if (!el) continue;
            if (el.closest('script, style, noscript, [data-i18n-raw="true"]')) continue;
            // Ignore hidden option list inside LanguageSwitcher ("简体中文")
            if (txt.includes('简体中文')) continue;
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden') continue;
            found.push(txt.slice(0, 80));
          }
          return found;
        })()`);
        assert.deepEqual(
          leaks,
          [],
          `Expected zero leaked CJK in EN mode (${contextLabel}), found: ${JSON.stringify(leaks)}`
        );
      };

      // Idea stage EN (with reverse-sync banner + CritiqueDrawer + ModelSettingsModal)
      await cdp.evalJson(`document.querySelector('[data-hidesign-stage-tab="idea"]').click()`);
      await waitForSelector('[data-hidesign-top-region="idea-reverse-sync-banner"]');
      await cdp.evalJson(`document.querySelector('[data-hidesign-critique-trigger="true"]').click()`);
      await waitForSelector('[data-hidesign-drawer="critique"]');
      await checkZeroVisibleCjk('Stage 1 Idea + Reverse Sync Banner + CritiqueDrawer');

      await cdp.evalJson(`document.querySelector('[data-hidesign-model-settings-trigger="true"]').click()`);
      await waitForSelector('[data-hidesign-model-routing="true"]');
      await checkZeroVisibleCjk('ModelSettingsModal Multi-Model Smart Routing');
      await cdp.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

      // Sketch stage EN (after freedraw tidy mutated sketch, verify Stage 2 canvas + CritiqueDrawer have zero leaked CJK)
      await cdp.evalJson(`document.querySelector('[data-hidesign-stage-tab="sketch"]').click()`);
      await waitForSelector('.excalidraw.excalidraw-container', 15_000);
      await checkZeroVisibleCjk('Stage 2 Sketch + CritiqueDrawer');

      // Prototype stage EN (with Reverse Sync menu open)
      await cdp.evalJson(`document.querySelector('[data-hidesign-stage-tab="prototype"]').click()`);
      await waitForSelector('[data-hidesign-reverse-sync-trigger="true"]');
      await cdp.evalJson(`document.querySelector('[data-hidesign-reverse-sync-trigger="true"]').click()`);
      await waitForSelector('[data-hidesign-reverse-sync-menu="true"]');
      await checkZeroVisibleCjk('Stage 3 Prototype + Reverse Sync Menu + CritiqueDrawer');

      // Verify zero unexpected runtime page exceptions on the host Studio app
      assert.deepEqual(
        cdp.pageErrors,
        [],
        `Expected zero uncaught host page errors in Headless Chrome, got: ${JSON.stringify(cdp.pageErrors)}`
      );
    } finally {
      cdp?.close();
      if (chromeProc && !chromeProc.killed) {
        chromeProc.kill('SIGKILL');
      }
      if (nextProc && !nextProc.killed) {
        nextProc.kill('SIGTERM');
      }
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});

      const userProjectsMtimeAfter = fsSync.existsSync(userProjectsPath)
        ? fsSync.statSync(userProjectsPath).mtimeMs
        : null;
      assert.equal(
        userProjectsMtimeAfter,
        userProjectsMtimeBefore,
        'User .hidesign-data/projects.json must NEVER be touched during E2E verification'
      );
    }
  }
);

test('P1-A Review Regressions: surrogate-escape stream tail, unclosed <head> shell isolation, hydrated bound-text patch sync, stage-scoped resolveAll, order-independent reverse sync, dark blueprint freedraw + 4-stroke box + single-stroke arrow, vault failover persistence & live warm Codex CWD/Mcp-Session-Id', async () => {
  // 1. High surrogate followed by escaped quote/newline near EOF must close JSON string cleanly
  const ext = createWriteHtmlStreamExtractor('index.html');
  const surrogateSnap = ext.push('{"html":"<h1>Hi</h1>\\uD83D\\""}');
  assert.equal(surrogateSnap.htmlComplete, true, 'High surrogate followed by \\" at EOF must close');
  assert.equal(surrogateSnap.html.endsWith('"'), true);

  // 2. Unclosed <head> in initial streaming delta must NEVER leak <title>/<style>/<link> into <body>
  const earlyHeadDelta =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600"><title>Early Stream</title><style>body{background:#101012;color:#fafafa}';
  const earlyShell = buildStreamingPreviewShellHtml(earlyHeadDelta, {
    designTokensCss: ':root { --accent: #2563eb; }',
  });
  const bodyInnerMatch = earlyShell.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  assert.equal(
    (bodyInnerMatch?.[1] || '').trim(),
    '',
    `Unclosed <head> must not leak into <body>, got: ${bodyInnerMatch?.[1]}`
  );
  assert.ok(
    earlyShell.includes('data-hidesign-stream-font="https://fonts.googleapis.com/css2?family=Inter:wght@400;600"'),
    'Allowed initial font <link> must be hoisted into <head>'
  );

  // 3. Single-theme injected HTML must NOT trip hasDualThemeRulesInDocument via internal [data-od-sandbox-shim] CSS
  const injectedSingleTheme = injectHiDesignPreviewBridges(
    '<!doctype html><html><head><style>body { color: #111827; }</style></head><body><p>Single theme</p></body></html>',
    { filePath: 'index.html' }
  );
  assert.ok(
    injectedSingleTheme.includes("owner.hasAttribute('data-od-sandbox-shim')") &&
      injectedSingleTheme.includes("owner.id !== 'hidesign-design-tokens'"),
    'hasDualThemeRulesInDocument must ignore internal sandbox shim stylesheets'
  );

  // 4. applyPatchSketchElements must keep hydrated bound text child coordinates & width synced when container moves/resizes
  const hydratedScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'cta-box',
        type: 'rectangle',
        x: 80,
        y: 120,
        width: 120,
        height: 44,
        strokeColor: '#1e1e1e',
        backgroundColor: '#181715',
        fillStyle: 'solid',
        version: 2,
        versionNonce: 111,
        isDeleted: false,
        boundElements: [{ id: 'cta-box__label', type: 'text' }],
      },
      {
        id: 'cta-box__label',
        type: 'text',
        containerId: 'cta-box',
        x: 118,
        y: 132,
        width: 44,
        height: 20,
        text: 'Save',
        originalText: 'Save',
        fontSize: 16,
        textAlign: 'center',
        verticalAlign: 'middle',
        strokeColor: '#ffffff',
        version: 2,
        versionNonce: 222,
        isDeleted: false,
      },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  const movedPatch = applyPatchSketchElements({
    existingSceneJson: hydratedScene,
    update: [{ id: 'cta-box', x: 420, y: 540, width: 240, height: 60 }],
  });
  assert.equal(movedPatch.ok, true);
  const movedParsed = JSON.parse(movedPatch.sceneJson) as {
    elements: Array<Record<string, unknown>>;
  };
  const movedBox = movedParsed.elements.find((e) => e.id === 'cta-box')!;
  const movedLabel = movedParsed.elements.find((e) => e.id === 'cta-box__label')!;
  assert.equal(movedBox.x, 420);
  assert.equal(movedBox.y, 540);
  assert.ok(
    Number(movedLabel.x) >= 420 &&
      Number(movedLabel.x) + Number(movedLabel.width) <= 420 + 240 &&
      Number(movedLabel.y) >= 540 &&
      Number(movedLabel.y) + Number(movedLabel.height) <= 540 + 60,
    `Bound text child must move inside (420, 540, 240x60), got (${movedLabel.x}, ${movedLabel.y}) ${movedLabel.width}x${movedLabel.height}`
  );
  assert.equal(Number(movedLabel.version), 3, 'Moved bound text child must bump CvRDT version');

  // 5. resolve_critiques(resolveAll=true) must ONLY resolve open critiques of the active stage (never clobbering other stages), and CritiqueDrawer renders targetRef
  const multiCritProj = makeSampleProject('idea');
  multiCritProj.critiques = [
    {
      id: 'crit-idea-1',
      stage: 'idea',
      targetRef: 'scope-offline-sync',
      personaName: 'PM Lead',
      personaRole: 'Product Strategy',
      severity: 'warning',
      title: 'Clarify offline sync conflict rule',
      comment: 'Need explicit LWW vs manual merge scope.',
      fixPrompt: 'Add offline conflict scope option.',
      resolved: false,
    },
    {
      id: 'crit-proto-1',
      stage: 'prototype',
      filePath: 'index.html',
      personaName: 'Design Lead',
      personaRole: 'Visual Craft',
      severity: 'warning',
      title: 'Fix dark header contrast',
      comment: 'Muted text fails AA on dark header.',
      fixPrompt: 'Increase contrast on header subtitle.',
      resolved: false,
    },
  ];
  const drawerHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(CritiqueDrawer, {
        open: true,
        critiques: multiCritProj.critiques,
        activeStage: 'idea',
        hasIdeaReady: true,
        hasSketchElements: true,
        hasPrototypeFiles: true,
        canWriteProject: true,
        isLiveModel: true,
        agentBusy: false,
        onClose: () => {},
        onFixCritique: () => {},
      })
    )
  );
  assert.ok(drawerHtml.includes('scope-offline-sync'), 'CritiqueDrawer must render stage targetRef badge');

  let resolveStepIdx = 0;
  const resolveMockModel = new MockLanguageModelV1({
    doStream: async () => {
      resolveStepIdx += 1;
      if (resolveStepIdx === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-res-idea',
                toolName: 'resolve_critiques',
                args: JSON.stringify({ resolveAll: true }),
              },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { promptTokens: 20, completionTokens: 10 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: 'Resolved Stage 1 critiques.' },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { promptTokens: 20, completionTokens: 10 },
            },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
  const afterIdeaResolve = await streamCloudDesignAgent(
    multiCritProj,
    {
      projectId: multiCritProj.id,
      stage: 'idea',
      prompt: 'Resolve Stage 1 critiques',
      locale: 'en',
    },
    () => {},
    undefined,
    { provider: 'openai', modelId: 'gpt-4o', model: resolveMockModel }
  );
  assert.equal(
    afterIdeaResolve.project.critiques.find((c) => c.id === 'crit-idea-1')?.resolved,
    true,
    'Stage 1 critique must be resolved'
  );
  assert.equal(
    afterIdeaResolve.project.critiques.find((c) => c.id === 'crit-proto-1')?.resolved,
    false,
    'Stage 3 open critique must NOT be clobbered by Stage 1 resolveAll=true'
  );

  // 6. Reverse Sync order-independence (Idea -> Sketch AND Sketch -> Idea both converge with zero ping-pong drift)
  const makeIteratedThreeStageProject = (): ProjectRecord => {
    const p = makeSampleProject('prototype');
    p.sketchSceneJson = JSON.stringify({
      elements: [{ id: 's1', type: 'rectangle', x: 40, y: 40, width: 320, height: 200, version: 1, versionNonce: 11 }],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    });
    p.stageSync = markSketchSyncedWithIdea(p);
    p.files = { 'index.html': '<!doctype html><html><body><h1>V1</h1></body></html>' };
    p.stageSync = markPrototypeSynced(p);
    // Simulate Prototype iterating ahead (and Sketch even stale in one branch)
    p.stageSync = prepareStageSyncBeforePrototypeMutation(p);
    p.files['index.html'] = '<!doctype html><html><body><h1>V2 Iterated</h1></body></html>';
    p.files['settings.html'] = '<!doctype html><html><body><h1>Settings</h1></body></html>';
    return p;
  };

  // Order A: Reverse-sync Idea first, then Sketch second
  const projOrderA = makeIteratedThreeStageProject();
  projOrderA.productGraph.brief += ' + Settings workflow';
  projOrderA.stageSync = markReverseSyncedFromPrototype(projOrderA, 'idea');
  projOrderA.sketchSceneJson = JSON.stringify({
    elements: [
      { id: 's1', type: 'rectangle', x: 40, y: 40, width: 320, height: 200, version: 2, versionNonce: 12 },
      { id: 's2', type: 'rectangle', x: 420, y: 40, width: 320, height: 200, version: 1, versionNonce: 13 },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  projOrderA.stageSync = markReverseSyncedFromPrototype(projOrderA, 'sketch');
  const wfA = evaluateStageWorkflow(projOrderA);
  assert.equal(wfA.ideaBehindPrototype, false);
  assert.equal(wfA.sketchBehindPrototype, false);
  assert.equal(wfA.showSketchSyncBanner, false, 'Order A (Idea then Sketch) must not trigger false Sketch forward-drift banner');
  assert.equal(wfA.showPrototypeSyncBanner, false);

  // Order B: Reverse-sync Sketch first, then Idea second
  const projOrderB = makeIteratedThreeStageProject();
  projOrderB.sketchSceneJson = projOrderA.sketchSceneJson;
  projOrderB.stageSync = markReverseSyncedFromPrototype(projOrderB, 'sketch');
  projOrderB.productGraph.brief += ' + Settings workflow';
  projOrderB.stageSync = markReverseSyncedFromPrototype(projOrderB, 'idea');
  const wfB = evaluateStageWorkflow(projOrderB);
  assert.equal(wfB.ideaBehindPrototype, false);
  assert.equal(wfB.sketchBehindPrototype, false);
  assert.equal(wfB.showSketchSyncBanner, false, 'Order B (Sketch then Idea) must not trigger false Sketch forward-drift banner');
  assert.equal(wfB.showPrototypeSyncBanner, false);

  // Also verify Stage 1 reverse-sync banner is NOT suppressed when Stage 2 Sketch was skipped/stale
  const projSkippedSketch = makeIteratedThreeStageProject();
  projSkippedSketch.stageSync = {
    ...projSkippedSketch.stageSync,
    sketchSyncedIdeaRev: 'older-idea-rev',
  };
  const wfSkipped = evaluateStageWorkflow(projSkippedSketch);
  assert.equal(wfSkipped.showSketchSyncBanner, true);
  assert.equal(
    wfSkipped.showIdeaReverseSyncBanner,
    true,
    'Stage 1 reverse-sync banner must remain visible even when Stage 2 Sketch is stale'
  );

  // 7. Dark Blueprint canvas contrast preservation + 4-stroke disconnected box + single-stroke continuous arrow
  const darkBlueprintScene = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    appState: { viewBackgroundColor: '#0f172a' },
    elements: [
      {
        id: 'white-title',
        type: 'text',
        x: 90,
        y: 90,
        width: 140,
        height: 24,
        strokeColor: '#f8fafc',
        text: 'Blueprint Screen',
        version: 1,
        versionNonce: 10,
      },
      // Large closed-loop frame drawn AFTER white text on dark Blueprint canvas
      {
        id: 'dark-frame-loop',
        type: 'freedraw',
        x: 48,
        y: 48,
        width: 300,
        height: 200,
        strokeColor: '#e2e8f0',
        backgroundColor: 'transparent',
        version: 1,
        versionNonce: 11,
        points: [
          [0, 0],
          [300, 2],
          [299, 200],
          [1, 198],
          [0, 2],
        ],
      },
      // 4-stroke disconnected rectangle (top, bottom, left, right)
      {
        id: 'quad-top',
        type: 'freedraw',
        x: 420,
        y: 64,
        width: 160,
        height: 2,
        strokeColor: '#e2e8f0',
        version: 1,
        versionNonce: 21,
        points: [[0, 0], [80, 1], [160, 0]],
      },
      {
        id: 'quad-bottom',
        type: 'freedraw',
        x: 421,
        y: 160,
        width: 159,
        height: 2,
        strokeColor: '#e2e8f0',
        version: 1,
        versionNonce: 22,
        points: [[0, 0], [80, -1], [159, 1]],
      },
      {
        id: 'quad-left',
        type: 'freedraw',
        x: 420,
        y: 64,
        width: 2,
        height: 96,
        strokeColor: '#e2e8f0',
        version: 1,
        versionNonce: 23,
        points: [[0, 0], [1, 48], [0, 96]],
      },
      {
        id: 'quad-right',
        type: 'freedraw',
        x: 580,
        y: 65,
        width: 2,
        height: 95,
        strokeColor: '#e2e8f0',
        version: 1,
        versionNonce: 24,
        points: [[0, 0], [-1, 47], [0, 95]],
      },
      // Single-stroke continuous arrow (shaft + sharp backward barb drawn without lifting stylus)
      {
        id: 'continuous-arrow',
        type: 'freedraw',
        x: 350,
        y: 112,
        width: 68,
        height: 16,
        strokeColor: '#e2e8f0',
        version: 1,
        versionNonce: 31,
        points: [
          [0, 0],
          [24, 0],
          [48, 1],
          [68, 0],
          [54, -10],
          [67, 0],
          [54, 11],
        ],
      },
    ],
    files: {},
  });
  const normBlueprint = normalizeFreedrawSketchScene(darkBlueprintScene);
  assert.equal(normBlueprint.changed, true);
  assert.equal(normBlueprint.recognizedCounts.rectangle, 2, 'Expected loop frame + 4-stroke merged box');
  assert.equal(normBlueprint.recognizedCounts.arrow, 1, 'Expected single-stroke continuous arrow recognized');
  const bpDoc = JSON.parse(normBlueprint.sceneJson) as {
    elements: Array<Record<string, unknown>>;
  };
  const hoistedFrameIdx = bpDoc.elements.findIndex((e) => e.id === 'dark-frame-loop');
  const whiteTitleIdx = bpDoc.elements.findIndex((e) => e.id === 'white-title');
  assert.ok(hoistedFrameIdx >= 0 && hoistedFrameIdx < whiteTitleIdx, 'Large frame must still hoist behind inner text');
  assert.equal(
    bpDoc.elements[hoistedFrameIdx]?.backgroundColor,
    'transparent',
    'Dark Blueprint large container must stay transparent so light #f8fafc text remains readable'
  );
  // Merged 3 sides of 4-stroke box must be tombstoned (isDeleted: true, version: 2)
  for (const mergedSideId of ['quad-bottom', 'quad-left', 'quad-right']) {
    const tomb = bpDoc.elements.find((e) => e.id === mergedSideId);
    assert.equal(tomb?.isDeleted, true, `${mergedSideId} must be CvRDT tombstoned`);
    assert.equal(tomb?.version, 2);
  }

  // 8. Vault autoFailoverEnabled: false persists with 1 profile AND across saving new profiles + orthogonal fast/flagship on same profile
  const tmpVaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p1a-vault-reg-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevDbUrl = process.env.DATABASE_URL;
  try {
    process.env.HIDESIGN_DATA_DIR = tmpVaultDir;
    delete process.env.DATABASE_URL;
    const wsId = 'ws-vault-reg';
    await saveWorkspaceByokSecret(wsId, {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      apiKey: 'sk-ant-1111111111',
    });
    const disabledSingle = await updateWorkspaceModelRouting(wsId, { autoFailoverEnabled: false });
    assert.equal(disabledSingle?.autoFailoverEnabled, false, 'Disabling failover with 1 profile must stick');

    // Add 2nd and 3rd profiles — workspace failover disabled setting must NOT silently re-enable
    await saveWorkspaceByokSecret(wsId, {
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-oai-2222222222',
    });
    await saveWorkspaceByokSecret(wsId, {
      provider: 'google',
      model: 'gemini-2.5-pro',
      apiKey: 'AIzaSyTest3333333333',
    });
    const statusAfterAdds = await getWorkspaceByokStatus(wsId);
    assert.equal(
      statusAfterAdds.autoFailoverEnabled,
      false,
      'Adding new profiles must preserve disabled autoFailoverEnabled'
    );
    const chainWhenDisabled = await getWorkspaceByokRoutingChain(wsId, { taskTier: 'flagship' });
    assert.equal(chainWhenDisabled.length, 1, 'Disabled failover must return only primary profile (no backups)');

    // Assigning same profile to both fastModelId and flagshipModelId must keep both fields intact
    const sharedModelId = statusAfterAdds.savedModels![0]!.id;
    const sameBoth = await updateWorkspaceModelRouting(wsId, {
      fastModelId: sharedModelId,
      flagshipModelId: sharedModelId,
    });
    assert.equal(sameBoth?.fastModelId, sharedModelId);
    assert.equal(sameBoth?.flagshipModelId, sharedModelId);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
    await fs.rm(tmpVaultDir, { recursive: true, force: true }).catch(() => {});
  }

  // 9. Warm Codex session forwards Mcp-Session-Id headers, passes fresh existing per-turn cwd on thread/start, and returns 200 on post-turn DELETE /mcp
  const tmpPoolDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p1a-cwd-pool-'));
  const prevCodex = process.env.HIDESIGN_CODEX_BIN;
  const prevAuth = process.env.HIDESIGN_REQUIRE_AUTH;
  try {
    delete process.env.HIDESIGN_REQUIRE_AUTH;
    await disposeLocalCliWarmPool();
    configureLocalCliWarmPool({ enabled: true, idleTtlMs: 5_000, maxWarmProcesses: 2 });
    const deleteStatusesPath = path.join(tmpPoolDir, 'delete-statuses.json');
    const cwdCodexBin = await writeExecutableNodeShim(
      tmpPoolDir,
      'codex-cwd-session-shim',
      `
const fs = require('fs');
const args = process.argv.slice(2);
const mcpUrlArg = args.find(a => a.startsWith('mcp_servers.hidesign.url='));
const mcpUrl = mcpUrlArg ? JSON.parse(mcpUrlArg.split('=').slice(1).join('=')) : '';
const mcpToken = process.env.HIDESIGN_LOCAL_MCP_TOKEN || '';
let buf = '';
let lastTurnCwdOk = false;
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', async (chunk) => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-cwd-test' } });
    } else if (msg.method === 'thread/start') {
      lastTurnCwdOk = Boolean(msg.params?.cwd && fs.existsSync(msg.params.cwd));
      const initRes = await fetch(mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + mcpToken },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
      });
      const mcpSess = initRes.headers.get('mcp-session-id') || '';
      send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-' + Date.now() }, model: 'gpt-5.4', mcpSess } });
      if (!mcpSess) {
        send({ jsonrpc: '2.0', method: 'error', params: { error: { message: 'Missing Mcp-Session-Id header from warm proxy' }, willRetry: false } });
      }
    } else if (msg.method === 'turn/start') {
      send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu-1' } } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'm1', type: 'agentMessage', text: 'CWD_OK:' + lastTurnCwdOk } } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { status: 'completed' } } });
      // Post-turn DELETE /mcp (as real rmcp sends asynchronously) must return 200, never 503
      setTimeout(async () => {
        try {
          const delRes = await fetch(mcpUrl, { method: 'DELETE', headers: { Authorization: 'Bearer ' + mcpToken } });
          fs.writeFileSync(${JSON.stringify(deleteStatusesPath)}, String(delRes.status));
        } catch {}
      }, 25);
    }
  }
});
`
    );
    process.env.HIDESIGN_CODEX_BIN = cwdCodexBin;
    const p = makeSampleProject('idea');
    const r1 = await streamCloudDesignAgent(
      p,
      { projectId: p.id, stage: 'idea', prompt: 'Turn 1?', byok: { provider: 'local-codex', model: 'cli-default', apiKey: '' } },
      () => {}
    );
    assert.match(r1.reply, /CWD_OK:true/);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal((await fs.readFile(deleteStatusesPath, 'utf8')).trim(), '200', 'Post-turn DELETE /mcp must return 200 OK instead of 503');
    const r2 = await streamCloudDesignAgent(
      p,
      { projectId: p.id, stage: 'idea', prompt: 'Turn 2?', byok: { provider: 'local-codex', model: 'cli-default', apiKey: '' } },
      () => {}
    );
    assert.match(r2.reply, /CWD_OK:true/, 'Warm Turn 2 must receive valid per-turn thread/start cwd and Mcp-Session-Id');
    await disposeLocalCliWarmPool();
  } finally {
    await disposeLocalCliWarmPool();
    if (prevCodex === undefined) delete process.env.HIDESIGN_CODEX_BIN;
    else process.env.HIDESIGN_CODEX_BIN = prevCodex;
    if (prevAuth === undefined) delete process.env.HIDESIGN_REQUIRE_AUTH;
    else process.env.HIDESIGN_REQUIRE_AUTH = prevAuth;
    await fs.rm(tmpPoolDir, { recursive: true, force: true }).catch(() => {});
  }
});

test(
  'Real Headless Chrome Live SSE Closed-Loop Auto-Heal & Rapid Screen-Switch Guard (RUN_CHROME_E2E=1): desktop 1440px workspace detects 390px @media overflow via offscreen mobile probe, runs exactly 1 bounded isAutoHealPass turn, and cancels stale audit on rapid screen switch',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fsSync.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID'
    );

    const userProjectsPath = path.join(process.cwd(), '.hidesign-data/projects.json');
    const userProjectsMtimeBefore = fsSync.existsSync(userProjectsPath)
      ? fsSync.statSync(userProjectsPath).mtimeMs
      : null;

    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-p1a-liveheal-data-'));
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-p1a-liveheal-chrome-'));
    const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-p1a-liveheal-shim-'));
    const nextPort = await getFreePort();
    const cdpPort = await getFreePort();
    let nextProc: ReturnType<typeof spawn> | null = null;
    let chromeProc: ReturnType<typeof spawn> | null = null;
    let cdp: SimpleCdpClient | null = null;

    try {
      const turnLogPath = path.join(shimDir, 'turns.jsonl');
      const fakeClaudeBin = await writeExecutableNodeShim(
        shimDir,
        'claude-live-autoheal-shim',
        `
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.76 (Claude Code)'); process.exit(0); }
const mcpIdx = args.indexOf('--mcp-config');
const mcpCfg = mcpIdx >= 0 ? JSON.parse(fs.readFileSync(args[mcpIdx + 1], 'utf8')) : null;
const mcp = mcpCfg?.mcpServers?.hidesign;

let stdin = '';
process.stdin.on('data', d => stdin += d);
process.stdin.on('end', async () => {
  const userMsg = JSON.parse(stdin.trim());
  const promptText = (userMsg?.message?.content || []).map(c => c.text || '').join('\\n');
  fs.appendFileSync(${JSON.stringify(turnLogPath)}, JSON.stringify({ ts: Date.now(), promptText }) + '\\n');

  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  out({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-5', mcp_servers: [{ name: 'hidesign', status: 'connected' }] });

  const isHealTurn = /390px|Mobile Horizontal Overflow|横向溢出/i.test(promptText);
  const isCheckoutTurn = /BUILD_CHECKOUT_OVERFLOW/i.test(promptText);

  if (isCheckoutTurn) {
    // Write checkout.html with a 390px mobile overflow so we can test rapid screen-switch cancellation!
    const badCheckoutHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>Checkout</title><style>body{margin:0;background:#ffffff;color:#111827;font-family:system-ui,sans-serif;}@media (max-width:480px){.checkout-wide{width:620px;height:40px;}}</style></head><body><main><h1>Checkout</h1><div class="checkout-wide">Wide table</div></main></body></html>';
    await fetch(mcp.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcp.headers },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'write_html',
          arguments: { filePath: 'checkout.html', title: 'Checkout', label: 'Draft checkout', html: badCheckoutHtml },
        },
      }),
    });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'Built checkout.html.' });
    process.exit(0);
    return;
  }

  if (!isHealTurn) {
    // Turn 1: Stream write_html chunks (exercising live html_preview_delta!) with a 390px-ONLY @media overflow
    const badIndexHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>Index</title><style>body{margin:0;padding:24px;background:#ffffff;color:#111827;font-family:system-ui,sans-serif;}.bleed-row{width:100%;height:36px;background:#e2e8f0;color:#111827;}@media (max-width:480px){.bleed-row{width:590px;}}</style></head><body><main><h1>Turn 1 Draft</h1><div class="bleed-row">Responsive table</div></main></body></html>';
    const fullArgsJson = JSON.stringify({ filePath: 'index.html', title: 'Home', label: 'Initial draft', html: badIndexHtml });
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tc-live-1', name: 'mcp__hidesign__write_html' } } });
    const mid = Math.floor(fullArgsJson.length / 2);
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: fullArgsJson.slice(0, mid) } } });
    await new Promise(r => setTimeout(r, 140));
    out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: fullArgsJson.slice(mid) } } });
    out({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
    await fetch(mcp.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcp.headers },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'write_html',
          arguments: { filePath: 'index.html', title: 'Home', label: 'Initial draft', html: badIndexHtml },
        },
      }),
    });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'Generated Turn 1 draft.' });
    process.exit(0);
    return;
  }

  // Turn 2 (automatic zero-click self-heal!): fix the 390px overflow, while leaving an unlabeled button
  // to prove the 1-round bound strictly prevents an infinite Turn 3 loop!
  const healedIndexHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>Index</title><style>body{margin:0;padding:24px;background:#ffffff;color:#111827;font-family:system-ui,sans-serif;}.bleed-row{width:100%;max-width:100%;box-sizing:border-box;height:36px;background:#e2e8f0;color:#111827;}</style></head><body><main><h1>Healed Turn 2</h1><div class="bleed-row">Responsive fixed</div><button id="residual-unlabeled" type="button"><svg width="14" height="14"><circle cx="7" cy="7" r="5"/></svg></button></main></body></html>';
  await fetch(mcp.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...mcp.headers },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'write_html',
        arguments: { filePath: 'index.html', title: 'Home', label: 'Auto-heal 390px overflow', html: healedIndexHtml },
      },
    }),
  });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Auto-healed 390px mobile overflow.' });
  process.exit(0);
});
`
      );

      const projId = 'proj-p1a-live-autoheal';
      const seeded: ProjectRecord = {
        ...makeSampleProject('prototype'),
        id: projId,
        workspaceId: 'ws-demo',
        activeStage: 'prototype',
        activeScreenFilePath: 'index.html',
        files: {
          'index.html': '<!doctype html><html><head><meta charset="utf-8"/><title>Home</title></head><body><h1>Seed</h1></body></html>',
          'checkout.html': '<!doctype html><html><head><meta charset="utf-8"/><title>Checkout</title></head><body><h1>Checkout Seed</h1></body></html>',
        },
      };
      seeded.productGraph.screens = [
        { id: 'scr-1', code: '01', title: 'Home', route: '/index', filePath: 'index.html', purpose: 'Home' },
        { id: 'scr-2', code: '02', title: 'Checkout', route: '/checkout', filePath: 'checkout.html', purpose: 'Checkout' },
      ];
      await fs.writeFile(
        path.join(tmpDataDir, 'projects.json'),
        JSON.stringify({ projects: [seeded] }, null, 2)
      );

      nextProc = spawn(
        process.execPath,
        ['server.mjs', '--prod', '--port', String(nextPort)],
        {
          cwd: path.join(process.cwd(), 'apps/web'),
          env: {
            ...process.env,
            NODE_ENV: 'production',
            NODE_OPTIONS: '--no-experimental-webstorage',
            HIDESIGN_DATA_DIR: tmpDataDir,
            HIDESIGN_AUTH_MODE: 'none',
            HIDESIGN_ENABLE_LOCAL_CLI: 'true',
            HIDESIGN_CLAUDE_BIN: fakeClaudeBin,
          },
          stdio: 'ignore',
        }
      );

      let ready = false;
      for (let i = 0; i < 80; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Live auto-heal Next.js server failed to start');

      // Configure workspace vault to use local-claude (backed by our deterministic MCP shim)
      const saveVaultRes = await fetch(`http://127.0.0.1:${nextPort}/api/settings/byok`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'local-claude', model: 'cli-default', apiKey: '' }),
      });
      assert.equal(saveVaultRes.status, 200);

      chromeProc = spawn(
        chromeBin,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          '--window-size=1440,900',
          `--remote-debugging-port=${cdpPort}`,
          `--user-data-dir=${profileDir}`,
          `http://127.0.0.1:${nextPort}/p/${projId}`,
        ],
        { stdio: 'ignore' }
      );

      let wsUrl = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
          if (listRes.ok) {
            const targets = (await listRes.json()) as Array<{
              type?: string;
              url?: string;
              webSocketDebuggerUrl?: string;
            }>;
            const pageTarget = targets.find(
              (t) => t.type === 'page' && t.url?.includes(`/p/${projId}`) && t.webSocketDebuggerUrl
            );
            if (pageTarget?.webSocketDebuggerUrl) {
              wsUrl = pageTarget.webSocketDebuggerUrl;
              break;
            }
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(wsUrl, 'Failed to attach CDP WebSocket');
      cdp = await SimpleCdpClient.connect(wsUrl);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });

      const waitForChatReady = async () => {
        const deadline = Date.now() + 12_000;
        while (Date.now() < deadline) {
          const ok = await cdp!.evalJson<boolean>(`(() => {
            const ta = document.querySelector('textarea:not([disabled])');
            const modelBtn = document.querySelector('[data-hidesign-model-settings-trigger="true"]');
            if (!ta || !modelBtn) return false;
            const hasReactProps = Object.keys(ta).some((k) => k.startsWith('__reactProps$'));
            const title = modelBtn.getAttribute('title') || '';
            const modelLoaded = title.length > 0 && !title.includes('尚未配置') && !title.includes('No model');
            return hasReactProps && modelLoaded;
          })()`);
          if (ok) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('Timed out waiting for hydrated chat textarea & loaded vaultStatus');
      };
      await waitForChatReady();

      const submitChatPromptInBrowser = async (text: string) => {
        await cdp!.evalJson(`(async () => {
          const ta = document.querySelector('textarea:not([disabled])');
          if (!ta) throw new Error('Missing chat textarea');
          ta.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
          setter.call(ta, ${JSON.stringify(text)});
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 45));
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
        })()`);
      };

      // Part A: Submit Turn 1 in desktop 1440x900 Chrome -> Turn 1 writes 390px-only @media overflow ->
      // hidden 390x844 mobileProbeIframeRef catches overflow -> OpenDesignApp automatically fires Turn 2 ->
      // Turn 2 heals index.html -> strictly stops at 2 turns (no infinite Turn 3 despite residual unlabeled button!)
      await submitChatPromptInBrowser('Build responsive home screen');

      const healDeadline = Date.now() + 18_000;
      let healedHtml = '';
      while (Date.now() < healDeadline) {
        const r = await fetch(`http://127.0.0.1:${nextPort}/api/projects/${projId}`);
        const j = (await r.json()) as { project: ProjectRecord };
        if (j.project.files['index.html']?.includes('Healed Turn 2')) {
          healedHtml = j.project.files['index.html'];
          break;
        }
        await new Promise((res) => setTimeout(res, 150));
      }
      assert.ok(
        healedHtml.includes('Healed Turn 2') && healedHtml.includes('max-width:100%'),
        `Expected zero-click Turn 2 auto-heal to patch 390px mobile overflow on desktop workspace, got: ${healedHtml.slice(0, 240)}`
      );

      // Wait 1.6s beyond Turn 2 settle window to prove Turn 3 NEVER triggers (strict 1-round bound!)
      await new Promise((r) => setTimeout(r, 1600));
      const turnLinesAfterHeal = (await fs.readFile(turnLogPath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { promptText: string });
      assert.equal(
        turnLinesAfterHeal.length,
        2,
        `Expected strictly 2 turns (1 user turn + 1 bounded auto-heal pass), got ${turnLinesAfterHeal.length}`
      );
      assert.match(turnLinesAfterHeal[1]!.promptText, /390px/);

      // Part B: Switch to checkout.html, generate an overflowing checkout.html, and IMMEDIATELY switch
      // back to index.html within 60ms of generation completion -> stale checkout.html telemetry must cancel!
      await cdp.evalJson(`(() => {
        const tabs = Array.from(document.querySelectorAll('button'));
        const checkoutTab = tabs.find(b => (b.textContent || '').includes('Checkout'));
        if (!checkoutTab) throw new Error('Missing Checkout screen tab');
        checkoutTab.click();
      })()`);
      await new Promise((r) => setTimeout(r, 150));

      await submitChatPromptInBrowser('BUILD_CHECKOUT_OVERFLOW');

      // Wait until checkout.html updates on server, then immediately click Home tab inside the 200ms audit window
      const checkoutWriteDeadline = Date.now() + 12_000;
      while (Date.now() < checkoutWriteDeadline) {
        const r = await fetch(`http://127.0.0.1:${nextPort}/api/projects/${projId}`);
        const j = (await r.json()) as { project: ProjectRecord };
        if (j.project.files['checkout.html']?.includes('checkout-wide')) {
          break;
        }
        await new Promise((res) => setTimeout(res, 30));
      }
      await cdp.evalJson(`(() => {
        const tabs = Array.from(document.querySelectorAll('button'));
        const homeTab = tabs.find(b => (b.textContent || '').includes('Home'));
        if (homeTab) homeTab.click();
      })()`);

      await new Promise((r) => setTimeout(r, 1500));
      const turnLinesFinal = (await fs.readFile(turnLogPath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean);
      assert.equal(
        turnLinesFinal.length,
        3,
        `Rapid screen switch during post-generation audit window must cancel stale auto-heal (expected 3 total turns, got ${turnLinesFinal.length})`
      );

      assert.deepEqual(cdp.pageErrors, []);
    } finally {
      cdp?.close();
      if (chromeProc && !chromeProc.killed) chromeProc.kill('SIGKILL');
      if (nextProc && !nextProc.killed) nextProc.kill('SIGTERM');
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(shimDir, { recursive: true, force: true }).catch(() => {});

      const userProjectsMtimeAfter = fsSync.existsSync(userProjectsPath)
        ? fsSync.statSync(userProjectsPath).mtimeMs
        : null;
      assert.equal(userProjectsMtimeAfter, userProjectsMtimeBefore);
    }
  }
);


