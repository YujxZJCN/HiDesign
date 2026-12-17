import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MockLanguageModelV1 } from 'ai/test';
import type { LanguageModelV1StreamPart } from 'ai';
import { z } from 'zod';
import {
  evaluateStageWorkflow,
  type AgentStreamEvent,
  type ProjectRecord,
} from '@hidesign/shared';
import { createNewProject, flushPendingProjectStoreWrites, saveProject } from '@hidesign/db';
import {
  accumulateOpenAiReasoningDetails,
  buildConversationHistory,
  clearLocalCliRuntimeCacheForTests,
  DEFAULT_AGENT_STREAM_IDLE_TIMEOUT_MS,
  detectSingleLocalCliRuntime,
  extractOpenAiReasoningText,
  getStreamingToolStartLabel,
  injectOpenAiCompatibleReasoningMessages,
  isNativeOpenAiEndpoint,
  listWorkspaceAgentRuns,
  resetAgentRunManagerForTests,
  resolveAgentStreamIdleTimeoutMs,
  startAgentRun,
  startLocalMcpServer,
  streamCloudDesignAgent,
  subscribeToAgentRun,
} from '@hidesign/agent-core';
import { createAgentRunSseResponse } from '../apps/web/src/lib/agentSseResponse.ts';
import {
  appendErrorTurnToMessages,
  createStreamingTextStore,
  preserveEphemeralErrorTurnsOnHydrate,
  ProjectChatPane,
  resolveErrorTurnModelIdentity,
} from '../apps/web/src/components/od/ProjectChatPane.tsx';
import { I18nProvider } from '../apps/web/src/lib/i18n.tsx';

const CJK_RE = /[\u4e00-\u9fff]/;

async function withIsolatedTempDataDir(
  envOverrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<void>
): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-watchdog-test-'));
  const keys = new Set([
    'HIDESIGN_DATA_DIR',
    'HIDESIGN_AUTH_MODE',
    'HIDESIGN_ENCRYPTION_KEY',
    'HIDESIGN_ALLOW_PRIVATE_BASE_URL',
    'HIDESIGN_ENABLE_LOCAL_CLI',
    'HIDESIGN_CLAUDE_BIN',
    'HIDESIGN_CODEX_BIN',
    'HIDESIGN_AGENT_STREAM_IDLE_TIMEOUT_MS',
    ...Object.keys(envOverrides),
  ]);
  const saved = new Map<string, string | undefined>();
  for (const k of keys) {
    saved.set(k, process.env[k]);
  }
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_ENCRYPTION_KEY = 'watchdog-reasoning-test-key-0123456789abcdef0123456789';
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  try {
    await fn(tmpDir);
    await flushPendingProjectStoreWrites().catch(() => undefined);
  } finally {
    resetAgentRunManagerForTests();
    clearLocalCliRuntimeCacheForTests();
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDelayedChunkStream(
  steps: Array<{ delayMs?: number; part: LanguageModelV1StreamPart }>
): ReadableStream<LanguageModelV1StreamPart> {
  return new ReadableStream<LanguageModelV1StreamPart>({
    async start(controller) {
      for (const item of steps) {
        if (item.delayMs && item.delayMs > 0) {
          await sleep(item.delayMs);
        }
        controller.enqueue(item.part);
      }
      controller.close();
    },
  });
}

test('1. runManager defaults idle timeout to 300_000ms, decouples onActivity() from UI onEvent(ev), and marks in-flight toolSteps error on watchdog timeout', async () => {
  assert.equal(DEFAULT_AGENT_STREAM_IDLE_TIMEOUT_MS, 300_000);
  assert.equal(resolveAgentStreamIdleTimeoutMs(undefined, {}), 300_000);
  assert.equal(
    resolveAgentStreamIdleTimeoutMs(undefined, { HIDESIGN_AGENT_STREAM_IDLE_TIMEOUT_MS: 'invalid' }),
    300_000
  );
  assert.equal(resolveAgentStreamIdleTimeoutMs(0, {}), 0);
  assert.equal(resolveAgentStreamIdleTimeoutMs(-50, {}), 0);
  assert.equal(resolveAgentStreamIdleTimeoutMs(10, {}), 50);
  assert.equal(
    resolveAgentStreamIdleTimeoutMs(undefined, { HIDESIGN_AGENT_STREAM_IDLE_TIMEOUT_MS: '0' }),
    0
  );

  await withIsolatedTempDataDir({ HIDESIGN_AUTH_MODE: 'none' }, async (tmpDir) => {
    const proj = await createNewProject('轻量心跳解耦项目', '测试仅 onActivity 喂狗不发 UI 事件', {
      workspaceId: 'ws-heartbeat',
      stage: 'prototype',
    });

    // Run A: 0 UI events for ~765ms under a 500ms watchdog (>=415ms per-chunk headroom), kept alive solely by onActivity()
    const uiEvents: AgentStreamEvent[] = [];
    const started = startAgentRun({
      project: proj,
      request: { projectId: proj.id, stage: 'prototype', prompt: '生成复杂看板' },
      workspaceId: 'ws-heartbeat',
      idleTimeoutMs: 500,
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
      executeRun: async (p, _req, emit, signal, _override, _actor, onActivity) => {
        for (let i = 0; i < 9; i += 1) {
          await sleep(85);
          assert.equal(signal?.aborted, false, `Run must stay alive at heartbeat ${i + 1}`);
          onActivity?.();
        }
        emit({ type: 'text_delta', delta: '全部流式工具参数接收完毕。' });
        return {
          project: p,
          reply: '全部流式工具参数接收完毕。',
          toolSteps: [],
          agentBadge: 'HiDesign (openai)',
          actionsTaken: [],
          modelUsed: 'gpt-4o',
          mode: 'live-llm',
        };
      },
    });

    subscribeToAgentRun(started.run.runId, 'ws-heartbeat', (ev) => uiEvents.push(ev));
    const runADeadline = Date.now() + 6000;
    while (!uiEvents.some((e) => e.type === 'done' || e.type === 'error') && Date.now() < runADeadline) {
      await sleep(25);
    }

    assert.equal(
      uiEvents.filter((e) => e.type === 'error').length,
      0,
      'onActivity() heartbeats must prevent false watchdog timeout'
    );
    assert.equal(
      uiEvents.filter((e) => e.type === 'text_delta').length,
      1,
      'onActivity() must not emit noisy UI frames'
    );
    assert.ok(uiEvents.some((e) => e.type === 'done'));

    // Run B: Genuinely hung stream after starting a tool marks in-flight toolStep as status="error"
    const hungStarted = startAgentRun({
      project: proj,
      request: { projectId: proj.id, stage: 'prototype', prompt: '真正卡死的流', locale: 'en' },
      workspaceId: 'ws-heartbeat',
      idleTimeoutMs: 80,
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
      executeRun: async (_p, _req, emit) => {
        emit({
          type: 'tool_start',
          step: {
            id: 'step-inflight-1',
            name: 'write_html',
            label: 'Authoring HTML screen...',
            status: 'running',
          },
        });
        return new Promise(() => {});
      },
    });

    const hungEvents: AgentStreamEvent[] = [];
    subscribeToAgentRun(hungStarted.run.runId, 'ws-heartbeat', (ev) => hungEvents.push(ev));
    const hungDeadline = Date.now() + 3000;
    while (!hungEvents.some((e) => e.type === 'error') && Date.now() < hungDeadline) {
      await sleep(20);
    }

    assert.ok(
      hungEvents.some(
        (e) => e.type === 'error' && /automatically terminated/i.test(e.message)
      )
    );
    const terminalSub = subscribeToAgentRun(hungStarted.run.runId, 'ws-heartbeat', () => {});
    assert.ok(terminalSub);
    assert.equal(terminalSub.snapshot.status, 'error');
    assert.equal(terminalSub.snapshot.toolSteps.length, 1);
    assert.equal(
      terminalSub.snapshot.toolSteps[0].status,
      'error',
      'Watchdog timeout must transition in-flight running toolSteps to error'
    );
  });
});

test('2. orchestrator toolCallStreaming: pre-announces running progress on tool-call-streaming-start, feeds watchdog on tool-call-delta without duplicate steps, and finalizes early-failed or broken tool streams', async () => {
  // Bilingual label coverage check (zero CJK in English mode)
  for (const toolName of [
    'write_html',
    'patch_html',
    'generate_wireframe_sketch',
    'create_design_system',
    'update_product_graph',
    'emit_genui_decision',
  ]) {
    const zhLbl = getStreamingToolStartLabel(toolName, 'prototype', 'zh');
    const enLbl = getStreamingToolStartLabel(toolName, 'prototype', 'en');
    assert.ok(zhLbl.length > 0);
    assert.ok(enLbl.length > 0);
    assert.equal(CJK_RE.test(enLbl), false, `English label must contain no CJK: ${enLbl}`);
  }

  await withIsolatedTempDataDir({ HIDESIGN_AUTH_MODE: 'none' }, async (tmpDir) => {
    const proj = await createNewProject('流式工具进度测试', '测试大型 write_html 流式参数防误杀', {
      workspaceId: 'ws-toolstream',
      stage: 'prototype',
    });
    await saveProject(proj);

    const htmlDoc =
      '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"/><title>控制台</title><style>body{background:#faf9f6;color:#181715;line-height:1.6;}</style></head><body><main><h1>生产调度看板</h1><button type="button">刷新批次</button></main></body></html>';
    const fullToolArgs = JSON.stringify({
      filePath: 'index.html',
      title: '生产调度看板',
      label: '首版调度看板',
      html: htmlDoc,
    });

    // Slice JSON arguments into 10 chunks streamed 85ms apart (total ~820ms > 500ms idleTimeoutMs, 415ms per-chunk scheduling headroom!)
    const argSlices: string[] = [];
    const chunkSize = Math.ceil(fullToolArgs.length / 10);
    for (let i = 0; i < fullToolArgs.length; i += chunkSize) {
      argSlices.push(fullToolArgs.slice(i, i + chunkSize));
    }

    let stepCallCount = 0;
    let sawRunningStepMidStream = false;
    let midStreamStepLabel = '';

    const slowStreamingToolModel = new MockLanguageModelV1({
      doStream: async () => {
        stepCallCount += 1;
        if (stepCallCount === 1) {
          const streamSteps: Array<{ delayMs?: number; part: LanguageModelV1StreamPart }> =
            argSlices.map((slice, idx) => ({
              delayMs: idx === 0 ? 20 : 85,
              part: {
                type: 'tool-call-delta',
                toolCallType: 'function',
                toolCallId: 'call-write-slow-1',
                toolName: 'write_html',
                argsTextDelta: slice,
              },
            }));
          streamSteps.push({
            delayMs: 35,
            part: {
              type: 'tool-call',
              toolCallType: 'function',
              toolCallId: 'call-write-slow-1',
              toolName: 'write_html',
              args: fullToolArgs,
            },
          });
          streamSteps.push({
            delayMs: 5,
            part: {
              type: 'finish',
              finishReason: 'tool-calls',
              usage: { promptTokens: 120, completionTokens: 180 },
            },
          });
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: createDelayedChunkStream(streamSteps),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: createDelayedChunkStream([
            {
              delayMs: 10,
              part: { type: 'text-delta', textDelta: '已完成生产调度看板首页。' },
            },
            {
              delayMs: 5,
              part: {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 200, completionTokens: 30 },
              },
            },
          ]),
        };
      },
    });

    const receivedEvents: AgentStreamEvent[] = [];
    let finalDoneEvent: Extract<AgentStreamEvent, { type: 'done' }> | undefined;

    const started = startAgentRun({
      project: proj,
      request: { projectId: proj.id, stage: 'prototype', prompt: '生成生产调度看板' },
      workspaceId: 'ws-toolstream',
      idleTimeoutMs: 500, // 500ms watchdog vs ~820ms tool argument streaming (415ms per-chunk headroom)!
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
      executeRun: (p, req, emit, signal, _override, actor, onActivity) =>
        streamCloudDesignAgent(
          p,
          req,
          emit,
          signal,
          {
            model: slowStreamingToolModel,
            provider: 'openai',
            modelId: 'gpt-4o',
            visionSupported: true,
          },
          actor,
          onActivity
        ),
    });

    subscribeToAgentRun(started.run.runId, 'ws-toolstream', (ev) => {
      receivedEvents.push(ev);
      if (ev.type === 'done') {
        finalDoneEvent = ev;
      }
    });

    // Poll mid-stream until write_html pre-announces as running (before argument slices finish streaming)
    const midStreamDeadline = Date.now() + 3500;
    while (!sawRunningStepMidStream && !finalDoneEvent && Date.now() < midStreamDeadline) {
      if (receivedEvents.some((e) => e.type === 'error')) break;
      const midSnap = subscribeToAgentRun(started.run.runId, 'ws-toolstream', () => {});
      assert.ok(midSnap);
      const runningWriteStep = midSnap.snapshot.toolSteps.find((s) => s.name === 'write_html');
      if (runningWriteStep && runningWriteStep.status === 'running') {
        sawRunningStepMidStream = true;
        midStreamStepLabel = runningWriteStep.label;
      }
      midSnap.unsubscribe();
      if (!sawRunningStepMidStream) {
        await sleep(15);
      }
    }

    // Wait for full completion
    const deadline = Date.now() + 6000;
    while (!finalDoneEvent && Date.now() < deadline) {
      if (receivedEvents.some((e) => e.type === 'error')) break;
      await sleep(25);
    }

    assert.equal(
      receivedEvents.filter((e) => e.type === 'error').length,
      0,
      `Expected zero watchdog errors during ~820ms tool-call-delta streaming, got: ${JSON.stringify(
        receivedEvents.filter((e) => e.type === 'error')
      )}`
    );
    assert.equal(
      sawRunningStepMidStream,
      true,
      'write_html must be pre-announced as status=running on tool-call-streaming-start before args finish'
    );
    assert.equal(midStreamStepLabel, '正在编写页面源码...');
    assert.ok(finalDoneEvent, 'Expected run to complete cleanly');

    const writeStepsInFinal = (finalDoneEvent.response.toolSteps || []).filter(
      (s) => s.name === 'write_html'
    );
    assert.equal(
      writeStepsInFinal.length,
      1,
      'Pre-announced streaming step and executed runToolStep must share one single toolSteps record'
    );
    assert.equal(writeStepsInFinal[0].status, 'done');
    assert.equal(writeStepsInFinal[0].label, '写入 index.html（首版调度看板）');

    // Edge case: early validation failure inside write_html (invalid "../hack.html" path) finalizes pre-announced step to error
    let invalidCallStep = 0;
    const badArgs = JSON.stringify({
      filePath: '../hack.html',
      label: '非法路径',
      html: htmlDoc,
    });
    const invalidPathModel = new MockLanguageModelV1({
      doStream: async () => {
        invalidCallStep += 1;
        if (invalidCallStep === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            stream: createDelayedChunkStream([
              {
                delayMs: 5,
                part: {
                  type: 'tool-call-delta',
                  toolCallType: 'function',
                  toolCallId: 'call-bad-path',
                  toolName: 'write_html',
                  argsTextDelta: badArgs,
                },
              },
              {
                delayMs: 10,
                part: {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'call-bad-path',
                  toolName: 'write_html',
                  args: badArgs,
                },
              },
              {
                part: {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 50, completionTokens: 30 },
                },
              },
            ]),
          };
        }
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: createDelayedChunkStream([
            { part: { type: 'text-delta', textDelta: '路径非法，未写入。' } },
            {
              part: {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 60, completionTokens: 15 },
              },
            },
          ]),
        };
      },
    });

    const badPathEvents: AgentStreamEvent[] = [];
    const badPathRes = await streamCloudDesignAgent(
      proj,
      { projectId: proj.id, stage: 'prototype', prompt: '测试非法路径清理' },
      (ev) => badPathEvents.push(ev),
      undefined,
      { model: invalidPathModel, provider: 'openai', modelId: 'gpt-4o', visionSupported: true }
    );
    const badWriteStep = badPathRes.toolSteps?.find((s) => s.name === 'write_html');
    assert.ok(badWriteStep);
    assert.equal(
      badWriteStep.status,
      'error',
      'Early validation return before runToolStep must finalize pre-announced step to error (never stuck in running)'
    );
  });
});

test('3. modelRouter OpenAI-compatible SSE reasoning_content / reasoning extraction, HTTP byte-stream keepalive liveness, multi-step reasoning_content echo-back, and native api.openai.com strict guard', async () => {
  // 3A. Unit verification on endpoint classification, reasoning extractor, and strict api.openai.com no-op
  assert.equal(isNativeOpenAiEndpoint(undefined), true);
  assert.equal(isNativeOpenAiEndpoint(''), true);
  assert.equal(isNativeOpenAiEndpoint('https://api.openai.com/v1'), true);
  assert.equal(isNativeOpenAiEndpoint('https://API.OPENAI.COM/v1/'), true);
  assert.equal(isNativeOpenAiEndpoint('https://api.deepseek.com/v1'), false);
  assert.equal(isNativeOpenAiEndpoint('https://openrouter.ai/api/v1'), false);
  assert.equal(isNativeOpenAiEndpoint('https://compat-relay.example.com/v1'), false);
  assert.equal(isNativeOpenAiEndpoint('http://127.0.0.1:11434/v1'), false);

  assert.equal(extractOpenAiReasoningText({ reasoning_content: '深度思考A' }), '深度思考A');
  assert.equal(extractOpenAiReasoningText({ reasoning: 'OpenRouter思考B' }), 'OpenRouter思考B');
  assert.equal(
    extractOpenAiReasoningText({
      reasoning_details: [{ type: 'reasoning.text', text: '分段1' }, { summary: '+分段2' }],
    }),
    '分段1+分段2'
  );
  assert.equal(extractOpenAiReasoningText({ content: '正文不应被当作思考' }), '');

  const samplePromptWithReasoning = [
    { role: 'system' as const, content: 'You are HiDesign.' },
    { role: 'user' as const, content: [{ type: 'text' as const, text: '历史提问' }] },
    { role: 'assistant' as const, content: [{ type: 'text' as const, text: '历史回答' }] },
    { role: 'user' as const, content: [{ type: 'text' as const, text: '本轮提问' }] },
    {
      role: 'assistant' as const,
      content: [
        { type: 'reasoning' as const, text: '先检查当前页面结构再调用 write_html。' },
        {
          type: 'tool-call' as const,
          toolCallId: 'call_step0',
          toolName: 'write_html',
          args: { filePath: 'index.html' },
        },
      ],
    },
    {
      role: 'tool' as const,
      content: [
        {
          type: 'tool-result' as const,
          toolCallId: 'call_step0',
          toolName: 'write_html',
          result: { ok: true },
        },
      ],
    },
  ];

  const baseOutgoingBody = JSON.stringify({
    model: 'o3-mini',
    messages: [
      { role: 'system', content: 'You are HiDesign.' },
      { role: 'user', content: '历史提问' },
      { role: 'assistant', content: '历史回答' },
      { role: 'user', content: '本轮提问' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_step0',
            type: 'function',
            function: { name: 'write_html', arguments: '{"filePath":"index.html"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_step0', content: '{"ok":true}' },
    ],
  });

  // Strict native api.openai.com MUST NOT be modified!
  const nativeOpenAiBody = injectOpenAiCompatibleReasoningMessages(
    baseOutgoingBody,
    samplePromptWithReasoning,
    { provider: 'openai', modelId: 'o3-mini', isNativeOpenAi: true }
  );
  assert.equal(
    nativeOpenAiBody,
    baseOutgoingBody,
    'Native api.openai.com payload must remain 100% untouched to pass strict OpenAI schema validation'
  );

  // Compatible channels (deepseek / openrouter / custom gateway) inject reasoning_content ONLY on active-turn tool_calls assistant message
  const compatBody = JSON.parse(
    injectOpenAiCompatibleReasoningMessages(baseOutgoingBody, samplePromptWithReasoning, {
      provider: 'deepseek',
      modelId: 'deepseek-reasoner',
      isNativeOpenAi: false,
    })
  ) as { messages: Array<Record<string, unknown>> };
  assert.equal(
    'reasoning_content' in compatBody.messages[2],
    false,
    'Historical assistant turns prior to latest user turn must NOT carry reasoning_content'
  );
  assert.equal(
    compatBody.messages[4].reasoning_content,
    '先检查当前页面结构再调用 write_html。'
  );

  // Non-reasoning model on OpenRouter with zero reasoning parts stays untouched
  const nonReasoningPrompt = samplePromptWithReasoning.map((m, idx) =>
    idx === 4 && m.role === 'assistant'
      ? { ...m, content: m.content.filter((p) => p.type !== 'reasoning') }
      : m
  );
  const nonReasoningOut = injectOpenAiCompatibleReasoningMessages(
    baseOutgoingBody,
    nonReasoningPrompt,
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4', isNativeOpenAi: false }
  );
  assert.equal(nonReasoningOut, baseOutgoingBody);

  // 3B. Live local HTTP OpenAI-compatible SSE server end-to-end test across DeepSeek, OpenRouter, and Custom OpenAI Gateway!
  const capturedBodies: Array<{ providerHeader: string; body: Record<string, unknown> }> = [];
  let requestCounter = 0;

  const mockGateway = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >;
        const modeHeader = String(parsed.model || '');
        capturedBodies.push({ providerHeader: modeHeader, body: parsed });
        requestCounter += 1;

        const messages = (parsed.messages || []) as Array<Record<string, unknown>>;
        const hasToolResponse = messages.some((m) => m.role === 'tool');

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.flushHeaders();

        if (!hasToolResponse) {
          // Step 0:
          // 1) Emit only raw SSE keep-alive comment bytes for ~900ms (exceeds 550ms watchdog unless raw HTTP byte stream feeds watchdog, with 450ms per-chunk scheduling headroom!)
          for (let i = 0; i < 9; i += 1) {
            await sleep(100);
            res.write(': OPENROUTER PROCESSING\r\n\r\n');
          }

          // 2) Stream reasoning delta with a multi-byte UTF-8 Chinese character ("设" = E8 AE BE) split mid-character across two TCP writes + \r\n split!
          const fieldName = modeHeader.includes('openrouter') ? 'reasoning' : 'reasoning_content';
          const sseFrame1 = `data: {"id":"cmpl-${requestCounter}","choices":[{"index":0,"delta":{"role":"assistant","content":"","${fieldName}":"正在构思页面设"}}]}\r\n\r\n`;
          const rawBytes = Buffer.from(sseFrame1, 'utf8');
          const charIdx = rawBytes.indexOf(Buffer.from('设', 'utf8'));
          assert.ok(charIdx > 0);
          res.write(rawBytes.subarray(0, charIdx + 1)); // stops 1 byte into 3-byte UTF-8 char!
          await sleep(20);
          res.write(rawBytes.subarray(charIdx + 1));

          const sseFrame2 = `data: {"id":"cmpl-${requestCounter}","choices":[{"index":0,"delta":{"${fieldName}":"计与布局层级。"}}]}\r`;
          res.write(sseFrame2); // trailing \r split from \n\r\n!
          await sleep(15);
          res.write('\n\r\n');

          // 3) Stream write_html tool call
          const toolArgs = JSON.stringify({
            filePath: 'index.html',
            title: '实时流式验证页',
            label: '推理模型首稿',
            html: '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"/><title>验证</title><style>body{background:#fff;color:#141413;line-height:1.6;}</style></head><body><main><h1>推理模型输出</h1></main></body></html>',
          });
          res.write(
            `data: ${JSON.stringify({
              id: `cmpl-${requestCounter}`,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_reason_write_1',
                        type: 'function',
                        function: { name: 'write_html', arguments: toolArgs.slice(0, 40) },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`
          );
          await sleep(25);
          res.write(
            `data: ${JSON.stringify({
              id: `cmpl-${requestCounter}`,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [{ index: 0, function: { arguments: toolArgs.slice(40) } }],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Step 1 (after tool execution): strictly verify assistant tool_calls message echoed reasoning_content!
        const assistantToolMsg = messages.find(
          (m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0
        );
        if (
          !assistantToolMsg ||
          assistantToolMsg.reasoning_content !== '正在构思页面设计与布局层级。'
        ) {
          res.write(
            `data: ${JSON.stringify({
              error: {
                message: `Missing or corrupted reasoning_content on assistant tool_calls message: ${JSON.stringify(
                  assistantToolMsg
                )}`,
              },
            })}\n\n`
          );
          res.end();
          return;
        }

        const fieldName = modeHeader.includes('openrouter') ? 'reasoning' : 'reasoning_content';
        res.write(
          `data: ${JSON.stringify({
            id: `cmpl-${requestCounter}`,
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', [fieldName]: '校验页面已落盘，准备总结回复。' },
              },
            ],
          })}\n\n`
        );
        await sleep(15);
        res.write(
          `data: ${JSON.stringify({
            id: `cmpl-${requestCounter}`,
            choices: [
              {
                index: 0,
                delta: { content: '已完成实时推理与原型生成。' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 310, completion_tokens: 95 },
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
      })();
    });
  });

  await new Promise<void>((resolve) => mockGateway.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockGateway.address();
  assert.ok(addr && typeof addr !== 'string');
  const gatewayBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    await withIsolatedTempDataDir(
      {
        HIDESIGN_AUTH_MODE: 'none',
        HIDESIGN_ALLOW_PRIVATE_BASE_URL: 'true',
      },
      async (tmpDir) => {
        for (const testCase of [
          { provider: 'deepseek' as const, model: 'deepseek-reasoner' },
          { provider: 'openrouter' as const, model: 'openrouter/deepseek-r1' },
          { provider: 'openai' as const, model: 'custom-gateway-r1' },
        ]) {
          const proj = await createNewProject(
            `推理通道-${testCase.provider}`,
            '验证多通道思考流与多步回传',
            { workspaceId: 'ws-reasoning', stage: 'prototype' }
          );
          // Seed a historical turn to verify historical assistant turns are NOT polluted with reasoning_content
          proj.messages.push(
            {
              id: 'u-prev',
              role: 'user',
              stage: 'prototype',
              content: '上一轮需求',
              createdAt: '2026-12-14T00:00:00.000Z',
            },
            {
              id: 'a-prev',
              role: 'assistant',
              stage: 'prototype',
              content: '上一轮已完成基础结构。',
              thinking: '上一轮旧思考不应回传',
              createdAt: '2026-12-14T00:00:01.000Z',
            }
          );
          await saveProject(proj);

          const events: AgentStreamEvent[] = [];
          let doneEv: Extract<AgentStreamEvent, { type: 'done' }> | undefined;

          const started = startAgentRun({
            project: proj,
            request: {
              projectId: proj.id,
              stage: 'prototype',
              prompt: '使用推理模型生成首页并完成多步工具调用',
              byok: {
                provider: testCase.provider,
                model: testCase.model,
                apiKey: 'sk-test-local-gateway',
                baseUrl: gatewayBaseUrl,
              },
            },
            workspaceId: 'ws-reasoning',
            idleTimeoutMs: 550, // 550ms watchdog vs 900ms initial SSE comment-only keepalive window (450ms per-chunk headroom)!
            journalDataRoot: tmpDir,
            persistProject: async (_b, r) => r.project,
          });

          subscribeToAgentRun(started.run.runId, 'ws-reasoning', (ev) => {
            events.push(ev);
            if (ev.type === 'done') doneEv = ev;
          });

          const deadline = Date.now() + 8000;
          while (!doneEv && Date.now() < deadline) {
            if (events.some((e) => e.type === 'error')) break;
            await sleep(25);
          }

          assert.equal(
            events.filter((e) => e.type === 'error').length,
            0,
            `Provider ${testCase.provider} failed unexpectedly: ${JSON.stringify(
              events.filter((e) => e.type === 'error')
            )}`
          );
          assert.ok(doneEv, `Expected done event for ${testCase.provider}`);

          const streamedThinking = events
            .filter((e): e is Extract<AgentStreamEvent, { type: 'thinking_delta' }> => e.type === 'thinking_delta')
            .map((e) => e.delta)
            .join('');
          assert.equal(
            streamedThinking,
            '正在构思页面设计与布局层级。校验页面已落盘，准备总结回复。',
            `Split UTF-8 & CRLF reasoning stream must arrive intact for ${testCase.provider}`
          );
          assert.equal(doneEv.response.thinking, streamedThinking);
          assert.match(doneEv.response.reply, /已完成实时推理与原型生成/);

          // Verify thinking_delta arrived chronologically BEFORE write_html tool_done and text_delta
          const firstThinkingIdx = events.findIndex((e) => e.type === 'thinking_delta');
          const firstTextIdx = events.findIndex((e) => e.type === 'text_delta');
          assert.ok(firstThinkingIdx >= 0 && firstThinkingIdx < firstTextIdx);
        }
      }
    );
  } finally {
    await new Promise<void>((resolve) => mockGateway.close(() => resolve()));
  }
});

test('4. localMcpServer & localCliRunner stream activity continuously feeds runManager watchdog (while rejecting unauthenticated MCP probes)', async () => {
  // 4A. localMcpServer: unauthenticated 401 requests never trigger onActivity; authenticated chunked POSTs do
  let mcpActivityCount = 0;
  let executedPayloadSize = 0;
  const mcp = await startLocalMcpServer(
    [
      {
        name: 'write_html',
        description: 'Write HTML',
        parameters: z.object({ html: z.string() }),
        execute: async ({ html }: { html: string }) => {
          executedPayloadSize = html.length;
          return { ok: true };
        },
      },
    ],
    {
      onActivity: () => {
        mcpActivityCount += 1;
      },
    }
  );

  try {
    const unauthRes = await fetch(mcp.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauthRes.status, 401);
    assert.equal(
      mcpActivityCount,
      0,
      'Unauthenticated localhost requests must NEVER feed the watchdog'
    );

    const authRes = await fetch(mcp.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mcp.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'write_html', arguments: { html: '<div>ok</div>'.repeat(200) } },
      }),
    });
    assert.equal(authRes.status, 200);
    assert.ok(executedPayloadSize > 1000);
    assert.ok(
      mcpActivityCount >= 3,
      `Authenticated MCP request + data stream + tool execution must feed onActivity (got ${mcpActivityCount})`
    );
  } finally {
    await mcp.close();
  }

  // 4B. localCliRunner (local-claude): stderr/stdout stream chunks keep runManager alive past idleTimeoutMs
  await withIsolatedTempDataDir(
    {
      HIDESIGN_AUTH_MODE: 'none',
      HIDESIGN_ENABLE_LOCAL_CLI: 'true',
    },
    async (tmpDir) => {
      const fakeClaudeBin = path.join(tmpDir, 'fake-claude-slow');
      await fs.writeFile(
        fakeClaudeBin,
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'oauth' }));
  process.exit(0);
}
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', async () => {
  process.stderr.write('[claude-progress] booted\\n');
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 90));
    process.stderr.write('[claude-progress] step ' + i + '\\n');
  }
  console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '本地 CLI 长耗时任务顺利完成。' } } }));
  console.log(JSON.stringify({ type: 'result', is_error: false, result: '本地 CLI 长耗时任务顺利完成。' }));
  process.exit(0);
});
`,
        { mode: 0o755 }
      );
      process.env.HIDESIGN_CLAUDE_BIN = fakeClaudeBin;
      clearLocalCliRuntimeCacheForTests();
      // Pre-verify CLI runtime detection (also warms macOS AMFI/syspolicyd CDHash cache on the new temp executable inode
      // so the subsequent sub-second idleTimeoutMs test measures real stream liveness rather than cold-inode AMFI scan delay)
      const detectedCli = await detectSingleLocalCliRuntime('local-claude');
      assert.equal(detectedCli.installed, true);
      assert.equal(detectedCli.authenticated, true);

      const proj = await createNewProject('本地 CLI 保活测试', '测试 CLI stderr/stdout 流喂狗', {
        workspaceId: 'ws-cli-watchdog',
        stage: 'idea',
      });
      await saveProject(proj);

      const cliEvents: AgentStreamEvent[] = [];
      let cliDone: Extract<AgentStreamEvent, { type: 'done' }> | undefined;
      const started = startAgentRun({
        project: proj,
        request: {
          projectId: proj.id,
          stage: 'idea',
          prompt: '梳理产品简报',
          locale: 'en',
          byok: { provider: 'local-claude', model: 'default', apiKey: '' },
        },
        workspaceId: 'ws-cli-watchdog',
        idleTimeoutMs: 850, // 850ms watchdog vs ~1850ms (>2.1x) CLI execution kept alive by 90ms stderr chunks!
        journalDataRoot: tmpDir,
        persistProject: async (_b, r) => r.project,
      });
      assert.equal(started.run.agentBadge, 'HiDesign (Claude Local)');

      subscribeToAgentRun(started.run.runId, 'ws-cli-watchdog', (ev) => {
        cliEvents.push(ev);
        if (ev.type === 'done') cliDone = ev;
      });

      const deadline = Date.now() + 6000;
      while (!cliDone && Date.now() < deadline) {
        if (cliEvents.some((e) => e.type === 'error')) break;
        await sleep(25);
      }

      assert.equal(
        cliEvents.filter((e) => e.type === 'error').length,
        0,
        `localCliRunner stderr/stdout chunks must feed watchdog and prevent timeout: ${JSON.stringify(
          cliEvents.filter((e) => e.type === 'error')
        )}`
      );
      assert.ok(cliDone);
      assert.equal(cliDone.response.agentBadge, 'HiDesign (Claude Local)');
      assert.equal(cliDone.response.modelUsed, 'Claude Local');
      assert.equal(CJK_RE.test(cliDone.response.agentBadge || ''), false);
      assert.equal(CJK_RE.test(cliDone.response.modelUsed || ''), false);
      assert.match(cliDone.response.reply, /本地 CLI 长耗时任务顺利完成/);
    }
  );
});

test('5. appendErrorTurnToMessages / ProjectChatPane preserves accumulated thinking, toolSteps, and active model identity on mid-stream errors while keeping buildConversationHistory clean', async () => {
  await withIsolatedTempDataDir({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const proj = await createNewProject('中途报错现场保留', '保留已累积思路与工具轨迹', {
      workspaceId: 'ws-err-turn',
      stage: 'prototype',
    });

    // Verify StreamingTextStore flush captures rAF-buffered thinking deltas immediately on sudden error
    const store = createStreamingTextStore();
    store.appendThinking('第一段推理思路：拆解导航栏与主工作区；');
    store.appendThinking('第二段推理思路：开始输出 42KB HTML...');
    store.flush();
    assert.equal(
      store.getSnapshot().thinking,
      '第一段推理思路：拆解导航栏与主工作区；第二段推理思路：开始输出 42KB HTML...'
    );

    const modelIdentity = resolveErrorTurnModelIdentity({
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      isConfigured: true,
      errorCode: 'MODEL_ERROR',
      locale: 'zh',
    });
    assert.deepEqual(modelIdentity, {
      agentBadge: 'HiDesign (deepseek)',
      modelUsed: 'deepseek-reasoner',
    });

    const localCliIdentity = resolveErrorTurnModelIdentity({
      provider: 'local-codex',
      model: 'default',
      isConfigured: true,
      errorCode: 'MODEL_ERROR',
      locale: 'zh',
    });
    assert.deepEqual(localCliIdentity, {
      agentBadge: 'HiDesign (Codex 本地)',
      modelUsed: 'Codex 本地',
    });

    // MODEL_NOT_CONFIGURED never fabricates model identity
    assert.deepEqual(
      resolveErrorTurnModelIdentity({
        provider: 'openrouter',
        model: '',
        isConfigured: false,
        errorCode: 'MODEL_NOT_CONFIGURED',
      }),
      {}
    );

    const nextMessages = appendErrorTurnToMessages(proj.messages, {
      runStage: 'prototype',
      pending: {
        prompt: '按草图生成完整多栏数据工作台',
        displayPrompt: '生成数据工作台原型',
        syncSource: 'sketch',
      },
      errMsg: '网络连接中断：upstream Premature close｜请检查服务或网络状态后点击重试。',
      errCode: 'MODEL_ERROR',
      nowIso: '2026-12-14T10:00:00.000Z',
      partial: {
        thinking: store.getSnapshot().thinking,
        toolSteps: [
          {
            id: 'step-load',
            name: 'load_context',
            label: '读取设计规范「claude」与工艺细则',
            status: 'done',
            durationMs: 12,
          },
          {
            id: 'step-write',
            name: 'write_html',
            label: '正在编写页面源码...',
            status: 'running', // in-flight at the moment of crash!
          },
        ],
        ...modelIdentity,
      },
    });

    assert.equal(nextMessages.length, 2);
    const errAssistantTurn = nextMessages[1];
    assert.equal(errAssistantTurn.role, 'assistant');
    assert.equal(errAssistantTurn.agentBadge, 'HiDesign (deepseek)');
    assert.equal(errAssistantTurn.modelUsed, 'deepseek-reasoner');
    assert.equal(errAssistantTurn.thinking, store.getSnapshot().thinking);
    assert.equal(errAssistantTurn.toolSteps?.length, 2);
    assert.equal(errAssistantTurn.toolSteps?.[0].status, 'done');
    assert.equal(
      errAssistantTurn.toolSteps?.[1].status,
      'error',
      'In-flight running toolStep must be transitioned to status=error on error turn'
    );
    assert.equal(errAssistantTurn.retryPrompt, '按草图生成完整多栏数据工作台');
    assert.equal(errAssistantTurn.retrySyncSource, 'sketch');

    // Subsequent LLM turns must still strip the failed assistant turn + orphan user prompt cleanly
    const cleanHistory = buildConversationHistory(nextMessages, 'prototype');
    assert.equal(
      cleanHistory.length,
      0,
      'Failed turn with preserved thinking/toolSteps must still be stripped from future LLM conversation history'
    );

    // SSR render ProjectChatPane to verify thinking, toolSteps, modelUsed, error message, and Retry button all render
    const projWithErr: ProjectRecord = { ...proj, messages: nextMessages };
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'zh' },
        React.createElement(ProjectChatPane, {
          project: projWithErr,
          stage: 'prototype',
          workflow: evaluateStageWorkflow(projWithErr),
          activeFilePath: 'index.html',
          catalog: null,
          byok: { provider: 'deepseek', model: 'deepseek-reasoner', apiKey: 'vault-configured' },
          streaming: { active: false, thinking: '', toolSteps: [], text: '' },
          queuedItems: [],
          quotedContext: null,
          onClearQuote: () => {},
          onSetQuote: () => {},
          onCollapse: () => {},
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
      )
    );

    assert.match(html, /deepseek-reasoner/);
    assert.match(html, /查看思路/);
    assert.match(html, /第一段推理思路：拆解导航栏与主工作区/);
    assert.match(html, /读取设计规范「claude」与工艺细则/);
    assert.match(html, /正在编写页面源码\.\.\./);
    assert.match(html, /网络连接中断：upstream Premature close/);
    assert.match(html, /重试上一条/);
  });
});

test('6. parallel multi-tool call settles async tool 0 (done) vs parseToolCall-failed tool 1 (error) cleanly, and truncated max_tokens tool-call JSON rejects fake success', async () => {
  await withIsolatedTempDataDir({ HIDESIGN_AUTH_MODE: 'none' }, async (tmpDir) => {
    // 6A. Parallel interleaved tool calls: tool 0 (`create_design_system` doing async disk writes) succeeds,
    // while tool 1 (`update_product_graph` with schema-invalid args) fails AI SDK `parseToolCall` before `tool.execute`.
    const proj = await createNewProject('并行工具竞态回归', '验证并行 async 工具与 schema 报错收敛', {
      workspaceId: 'ws-parallel-tools',
      stage: 'idea',
    });
    await saveProject(proj);

    const validCreateDsArgs = JSON.stringify({
      name: '琥珀工坊视觉规范',
      description: '暖调编辑风工作台规范',
      styleMood: 'editorial',
      backgroundColor: '#faf8f4',
      textColor: '#191816',
      accentColor: '#b45309',
      applyToProject: true,
    });
    // Syntactically valid JSON (`isParsableJson === true` so @ai-sdk/openai / MockLanguageModel emits `tool-call`),
    // but violates `emit_genui_decision` Zod schema (`prompt` must be string, `options` required array) -> fails in `parseToolCall`!
    const schemaInvalidGenUiArgs = JSON.stringify({
      prompt: 99999,
      options: 'not-an-array',
    });

    const parallelFailureModel = new MockLanguageModelV1({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: createDelayedChunkStream([
          {
            delayMs: 5,
            part: {
              type: 'tool-call-delta',
              toolCallType: 'function',
              toolCallId: 'call_parallel_0',
              toolName: 'create_design_system',
              argsTextDelta: validCreateDsArgs.slice(0, 40),
            },
          },
          {
            delayMs: 5,
            part: {
              type: 'tool-call-delta',
              toolCallType: 'function',
              toolCallId: 'call_parallel_1',
              toolName: 'emit_genui_decision',
              argsTextDelta: schemaInvalidGenUiArgs.slice(0, 15),
            },
          },
          {
            delayMs: 5,
            part: {
              type: 'tool-call-delta',
              toolCallType: 'function',
              toolCallId: 'call_parallel_0',
              toolName: 'create_design_system',
              argsTextDelta: validCreateDsArgs.slice(40),
            },
          },
          {
            delayMs: 5,
            part: {
              type: 'tool-call-delta',
              toolCallType: 'function',
              toolCallId: 'call_parallel_1',
              toolName: 'emit_genui_decision',
              argsTextDelta: schemaInvalidGenUiArgs.slice(15),
            },
          },
          {
            part: {
              type: 'tool-call',
              toolCallType: 'function',
              toolCallId: 'call_parallel_0',
              toolName: 'create_design_system',
              args: validCreateDsArgs,
            },
          },
          {
            part: {
              type: 'tool-call',
              toolCallType: 'function',
              toolCallId: 'call_parallel_1',
              toolName: 'emit_genui_decision',
              args: schemaInvalidGenUiArgs,
            },
          },
          {
            part: {
              type: 'finish',
              finishReason: 'tool-calls',
              usage: { promptTokens: 90, completionTokens: 60 },
            },
          },
        ]),
      }),
    });

    const parallelEvents: AgentStreamEvent[] = [];
    const started = startAgentRun({
      project: proj,
      request: { projectId: proj.id, stage: 'idea', prompt: '创建规范并发起功能确认' },
      workspaceId: 'ws-parallel-tools',
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
      executeRun: (p, req, emit, signal, _override, actor, onActivity) =>
        streamCloudDesignAgent(
          p,
          req,
          emit,
          signal,
          { model: parallelFailureModel, provider: 'deepseek', modelId: 'deepseek-reasoner', visionSupported: false },
          actor,
          onActivity
        ),
    });

    subscribeToAgentRun(started.run.runId, 'ws-parallel-tools', (ev) => parallelEvents.push(ev));
    const parallelDeadline = Date.now() + 2500;
    while (!parallelEvents.some((e) => e.type === 'error' || e.type === 'done') && Date.now() < parallelDeadline) {
      await sleep(20);
    }

    assert.ok(parallelEvents.some((e) => e.type === 'error'));
    const finalSub = subscribeToAgentRun(started.run.runId, 'ws-parallel-tools', () => {});
    assert.ok(finalSub);
    assert.equal(finalSub.snapshot.status, 'error');
    const createDsStep = finalSub.snapshot.toolSteps.find((s) => s.name === 'create_design_system');
    const badGenUiStep = finalSub.snapshot.toolSteps.find((s) => s.name === 'emit_genui_decision');
    assert.ok(createDsStep, 'Tool 0 (create_design_system) must be recorded in snapshot.toolSteps');
    assert.ok(badGenUiStep, 'Tool 1 (emit_genui_decision) must be recorded in snapshot.toolSteps');
    assert.equal(
      createDsStep.status,
      'done',
      'Async Tool 0 already running inside runToolStep must finish as status="done" before error snapshot finalizes'
    );
    assert.equal(
      badGenUiStep.status,
      'error',
      'Tool 1 failing parseToolCall before tool.execute runs must finalize to status="error"'
    );

    // 6B. Truncated streaming tool-call JSON (`finishReason: 'length'` without a `tool-call` part) MUST NOT fabricate fake success!
    const protoProj = await createNewProject('截断工具防伪成功', '测试 max_tokens JSON 截断', {
      workspaceId: 'ws-parallel-tools',
      stage: 'prototype',
    });
    await saveProject(protoProj);

    const truncatedJsonModel = new MockLanguageModelV1({
      doStream: async () => ({
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: createDelayedChunkStream([
          {
            part: {
              type: 'reasoning',
              textDelta: '准备输出 45KB 完整页面源码...',
            },
          },
          {
            delayMs: 10,
            part: {
              type: 'tool-call-delta',
              toolCallType: 'function',
              toolCallId: 'call_truncated_write',
              toolName: 'write_html',
              argsTextDelta: '{"filePath":"index.html","label":"截断页","html":"<!doctype html><html><body><div>未闭合',
            },
          },
          {
            delayMs: 10,
            part: {
              type: 'finish',
              finishReason: 'length',
              usage: { promptTokens: 200, completionTokens: 4096 },
            },
          },
        ]),
      }),
    });

    const truncEvents: AgentStreamEvent[] = [];
    const truncRun = startAgentRun({
      project: protoProj,
      request: { projectId: protoProj.id, stage: 'prototype', prompt: '生成超大单页原型' },
      workspaceId: 'ws-parallel-tools',
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
      executeRun: (p, req, emit, signal, _override, actor, onActivity) =>
        streamCloudDesignAgent(
          p,
          req,
          emit,
          signal,
          { model: truncatedJsonModel, provider: 'openrouter', modelId: 'deepseek/deepseek-r1', visionSupported: false },
          actor,
          onActivity
        ),
    });

    subscribeToAgentRun(truncRun.run.runId, 'ws-parallel-tools', (ev) => truncEvents.push(ev));
    const truncDeadline = Date.now() + 2000;
    while (!truncEvents.some((e) => e.type === 'error' || e.type === 'done') && Date.now() < truncDeadline) {
      await sleep(20);
    }

    assert.equal(
      truncEvents.some((e) => e.type === 'done'),
      false,
      'Truncated write_html JSON with zero executed actions must NEVER report fake done success'
    );
    const truncErrEv = truncEvents.find(
      (e): e is Extract<AgentStreamEvent, { type: 'error' }> => e.type === 'error'
    );
    assert.ok(truncErrEv);
    assert.match(truncErrEv.message, /工具参数未完整结束/);
    const truncSnap = subscribeToAgentRun(truncRun.run.runId, 'ws-parallel-tools', () => {});
    assert.ok(truncSnap);
    assert.equal(truncSnap.snapshot.thinking, '准备输出 45KB 完整页面源码...');
    const truncWriteStep = truncSnap.snapshot.toolSteps.find((s) => s.name === 'write_html');
    assert.ok(truncWriteStep);
    assert.equal(truncWriteStep.status, 'error');
    assert.match(truncWriteStep.detail || '', /未完整结束/);
  });
});

test('7. OpenRouter reasoning_details encrypted signatures, empty-string reasoning_content multi-step echo, and immediate tool-call-streaming-start on initial empty arguments="" chunk', async () => {
  // 7A. Unit verification on accumulateOpenAiReasoningDetails merging streamed text + preserving encrypted signature blocks
  const mergedDetails: Record<string, unknown>[] = [];
  accumulateOpenAiReasoningDetails(mergedDetails, [
    { type: 'reasoning.text', text: '先分析栅格', index: 0, format: 'google-gemini-v1' },
  ]);
  accumulateOpenAiReasoningDetails(mergedDetails, [
    { type: 'reasoning.text', text: '与色彩对比。', signature: 'sig_text_1', index: 0 },
    { type: 'reasoning.encrypted', data: 'ENC_PART_A_', id: 'enc_1', index: 0, format: 'google-gemini-v1' },
  ]);
  accumulateOpenAiReasoningDetails(mergedDetails, [
    { type: 'reasoning.encrypted', data: 'ENC_PART_B', id: 'enc_1', index: 0, format: 'google-gemini-v1' },
  ]);
  assert.equal(mergedDetails.length, 2);
  assert.deepEqual(mergedDetails[0], {
    type: 'reasoning.text',
    text: '先分析栅格与色彩对比。',
    signature: 'sig_text_1',
    index: 0,
    format: 'google-gemini-v1',
  });
  assert.deepEqual(mergedDetails[1], {
    type: 'reasoning.encrypted',
    data: 'ENC_PART_A_ENC_PART_B',
    id: 'enc_1',
    index: 0,
    format: 'google-gemini-v1',
  });

  // 7B. Live HTTP OpenRouter / Kimi compatible gateway test verifying:
  //  1) Initial `tool_calls` chunk with `arguments: ""` fires `tool_start` IMMEDIATELY before slow argument chunks arrive!
  //  2) OpenRouter `reasoning_details` (`reasoning.text` + `reasoning.encrypted` signature) is echoed back verbatim on Step 1!
  //  3) Empty-string `reasoning_content: ""` on Step 0 of a hybrid thinking model (`kimi-k2-thinking` / `custom-hybrid-chat`) is echoed as `reasoning_content: ""` on Step 1!
  let sawToolStartDuringEmptyArgsPause = false;
  let gatewayMode: 'openrouter-encrypted' | 'empty-reasoning-field' = 'openrouter-encrypted';
  let activeRunIdForPauseProbe = '';

  const advGateway = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<Record<string, unknown>>;
        };
        const messages = parsed.messages || [];
        const hasToolResponse = messages.some((m) => m.role === 'tool');

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.flushHeaders();

        const htmlArgs = JSON.stringify({
          filePath: 'index.html',
          title: '签名回传验证页',
          label: '签名验证首稿',
          html: '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"/><title>签名</title><style>body{background:#fff;color:#141413;line-height:1.6;}</style></head><body><main><h1>签名校验通过</h1></main></body></html>',
        });

        if (!hasToolResponse) {
          if (gatewayMode === 'openrouter-encrypted') {
            res.write(
              `data: ${JSON.stringify({
                id: 'or-1',
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      reasoning_details: [
                        { type: 'reasoning.text', text: '使用加密签名推理块。', index: 0, format: 'google-gemini-v1' },
                      ],
                    },
                  },
                ],
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                id: 'or-1',
                choices: [
                  {
                    index: 0,
                    delta: {
                      reasoning_details: [
                        { type: 'reasoning.encrypted', data: 'GEMINI_THOUGHT_SIG_XYZ', id: 'rs_sig_1', index: 0, format: 'google-gemini-v1' },
                      ],
                    },
                  },
                ],
              })}\n\n`
            );
          } else {
            // Hybrid thinking model emits explicit empty `reasoning_content: ""` before calling tool
            res.write(
              `data: ${JSON.stringify({
                id: 'hyb-1',
                choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '' } }],
              })}\n\n`
            );
          }

          // Standard OpenAI/OpenRouter/DeepSeek first tool_calls chunk with `arguments: ""`!
          res.write(
            `data: ${JSON.stringify({
              id: 'tc-init',
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: `call_${gatewayMode}_0`,
                        type: 'function',
                        function: { name: 'write_html', arguments: '' },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`
          );

          // Poll BEFORE streaming the first JSON character — verify `write_html` is ALREADY running in runManager!
          const pauseProbeDeadline = Date.now() + 800;
          while (!sawToolStartDuringEmptyArgsPause && Date.now() < pauseProbeDeadline) {
            await sleep(15);
            if (activeRunIdForPauseProbe) {
              const probe = subscribeToAgentRun(activeRunIdForPauseProbe, 'ws-adv-reasoning', () => {});
              if (probe?.snapshot.toolSteps.some((s) => s.name === 'write_html' && s.status === 'running')) {
                sawToolStartDuringEmptyArgsPause = true;
              }
              probe?.unsubscribe();
            }
          }

          res.write(
            `data: ${JSON.stringify({
              id: 'tc-args',
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [{ index: 0, function: { arguments: htmlArgs } }],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Step 1: Strictly validate echoed fields on assistant tool_calls message!
        const assistantToolMsg = messages.find(
          (m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0
        );
        if (gatewayMode === 'openrouter-encrypted') {
          const details = assistantToolMsg?.reasoning_details as Array<Record<string, unknown>> | undefined;
          const hasEncryptedSig =
            Array.isArray(details) &&
            details.some(
              (d) => d.type === 'reasoning.encrypted' && d.data === 'GEMINI_THOUGHT_SIG_XYZ'
            );
          if (!assistantToolMsg || !hasEncryptedSig || assistantToolMsg.reasoning !== '使用加密签名推理块。') {
            res.write(
              `data: ${JSON.stringify({
                error: {
                  message: `Missing OpenRouter reasoning_details signature on assistant message: ${JSON.stringify(
                    assistantToolMsg
                  )}`,
                },
              })}\n\n`
            );
            res.end();
            return;
          }
        } else {
          if (!assistantToolMsg || assistantToolMsg.reasoning_content !== '') {
            res.write(
              `data: ${JSON.stringify({
                error: {
                  message: `Missing empty-string reasoning_content on hybrid thinking assistant message: ${JSON.stringify(
                    assistantToolMsg
                  )}`,
                },
              })}\n\n`
            );
            res.end();
            return;
          }
        }

        res.write(
          `data: ${JSON.stringify({
            id: 'done-1',
            choices: [{ index: 0, delta: { content: '多步签名与空推理回传验证成功。' }, finish_reason: 'stop' }],
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
      })();
    });
  });

  await new Promise<void>((resolve) => advGateway.listen(0, '127.0.0.1', () => resolve()));
  const addr = advGateway.address();
  assert.ok(addr && typeof addr !== 'string');
  const advBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    await withIsolatedTempDataDir(
      { HIDESIGN_AUTH_MODE: 'none', HIDESIGN_ALLOW_PRIVATE_BASE_URL: 'true' },
      async (tmpDir) => {
        for (const scenario of [
          {
            mode: 'openrouter-encrypted' as const,
            provider: 'openrouter' as const,
            model: 'google/gemini-2.5-pro',
          },
          {
            mode: 'empty-reasoning-field' as const,
            provider: 'openai' as const,
            model: 'custom-hybrid-thinking-v1',
          },
        ]) {
          gatewayMode = scenario.mode;
          if (scenario.mode === 'openrouter-encrypted') {
            sawToolStartDuringEmptyArgsPause = false;
          }
          const proj = await createNewProject(`高级推理-${scenario.mode}`, '测试加密签名与空推理回传', {
            workspaceId: 'ws-adv-reasoning',
            stage: 'prototype',
          });
          await saveProject(proj);

          const events: AgentStreamEvent[] = [];
          let doneEv: Extract<AgentStreamEvent, { type: 'done' }> | undefined;
          const started = startAgentRun({
            project: proj,
            request: {
              projectId: proj.id,
              stage: 'prototype',
              prompt: '生成签名验证页面',
              byok: {
                provider: scenario.provider,
                model: scenario.model,
                apiKey: 'sk-adv-test',
                baseUrl: advBaseUrl,
              },
            },
            workspaceId: 'ws-adv-reasoning',
            journalDataRoot: tmpDir,
            persistProject: async (_b, r) => r.project,
          });
          activeRunIdForPauseProbe = started.run.runId;

          subscribeToAgentRun(started.run.runId, 'ws-adv-reasoning', (ev) => {
            events.push(ev);
            if (ev.type === 'done') doneEv = ev;
          });

          const deadline = Date.now() + 6000;
          while (!doneEv && Date.now() < deadline) {
            if (events.some((e) => e.type === 'error')) break;
            await sleep(20);
          }

          assert.equal(
            events.filter((e) => e.type === 'error').length,
            0,
            `Scenario ${scenario.mode} failed: ${JSON.stringify(events.filter((e) => e.type === 'error'))}`
          );
          assert.ok(doneEv, `Expected done event for ${scenario.mode}`);
          assert.match(doneEv.response.reply, /多步签名与空推理回传验证成功/);
        }

        assert.equal(
          sawToolStartDuringEmptyArgsPause,
          true,
          'Initial tool_calls chunk with arguments="" must immediately pre-announce running write_html before argument tokens arrive'
        );
      }
    );
  } finally {
    await new Promise<void>((resolve) => advGateway.close(() => resolve()));
  }
});

test('8. browser reload SSE attach mid-tool-call-delta followed by upstream error preserves pre+post-reload thinking, toolSteps, and server-stamped model identity (plus LiveStreamingTurn error icon SSR)', async () => {
  await withIsolatedTempDataDir({ HIDESIGN_AUTH_MODE: 'none' }, async (tmpDir) => {
    const proj = await createNewProject('刷新重连中途报错', '验证 attach run_snapshot + 后续流报错现场完整保留', {
      workspaceId: 'ws-reload-err',
      stage: 'prototype',
    });
    await saveProject(proj);

    let releaseCrash!: () => void;
    const crashGate = new Promise<void>((resolve) => {
      releaseCrash = resolve;
    });

    const started = startAgentRun({
      project: proj,
      request: {
        projectId: proj.id,
        stage: 'prototype',
        prompt: '生成多模块实时监控面板',
        byok: {
          provider: 'deepseek',
          model: 'deepseek-reasoner',
          apiKey: 'sk-reload-test',
        },
      },
      workspaceId: 'ws-reload-err',
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
      executeRun: async (_p, _req, emit, _signal, _override, _actor, onActivity) => {
        // Pre-reload progress
        emit({ type: 'thinking_delta', delta: '【刷新前思路】已完成布局规划；' });
        emit({
          type: 'tool_start',
          step: {
            id: 'step-ctx-1',
            name: 'load_context',
            label: '读取设计规范「claude」与工艺细则',
            status: 'done',
            durationMs: 9,
          },
        });
        emit({
          type: 'tool_done',
          step: {
            id: 'step-ctx-1',
            name: 'load_context',
            label: '读取设计规范「claude」与工艺细则',
            status: 'done',
            durationMs: 9,
          },
        });
        emit({
          type: 'tool_start',
          step: {
            id: 'step-write-inflight',
            name: 'write_html',
            label: '正在编写页面源码...',
            status: 'running',
          },
        });
        onActivity?.();

        // Wait until simulated reloaded browser tab attaches via createAgentRunSseResponse({ mode: 'attach' })
        await crashGate;
        await sleep(15);

        // Post-reload progress followed by abrupt upstream crash
        emit({ type: 'thinking_delta', delta: '【刷新后追加思路】流式接收第 32KB 时连接重置。' });
        throw new Error('upstream connection reset by peer｜请稍后点击重试。');
      },
    });

    // Wait for pre-reload state to be active in runManager
    await sleep(30);
    assert.equal(started.run.agentBadge, 'HiDesign (deepseek)');
    assert.equal(started.run.modelUsed, 'deepseek-reasoner');

    // Simulate browser reload attaching to `/api/agent/runs/[runId]/stream` via real `createAgentRunSseResponse`
    const attachAbort = new AbortController();
    const attachRes = createAgentRunSseResponse({
      runId: started.run.runId,
      workspaceId: 'ws-reload-err',
      requestSignal: attachAbort.signal,
      mode: 'attach',
    });
    assert.ok(attachRes && attachRes.body);

    // Trigger post-reload delta + crash while reading the attached SSE stream
    setTimeout(() => releaseCrash(), 20);

    const sseReader = attachRes.body.getReader();
    const sseDecoder = new TextDecoder();
    let sseBuf = '';
    const attachedEvents: AgentStreamEvent[] = [];
    while (true) {
      const { done, value } = await sseReader.read();
      if (done) break;
      sseBuf += sseDecoder.decode(value, { stream: true });
      const frames = sseBuf.split('\n\n');
      sseBuf = frames.pop() || '';
      for (const f of frames) {
        const line = f.split('\n').find((l) => l.startsWith('data: '));
        if (line) {
          attachedEvents.push(JSON.parse(line.slice(6)) as AgentStreamEvent);
        }
      }
    }

    const snapEv = attachedEvents.find(
      (e): e is Extract<AgentStreamEvent, { type: 'run_snapshot' }> => e.type === 'run_snapshot'
    );
    assert.ok(snapEv, 'Reloaded client must receive initial run_snapshot');
    assert.equal(snapEv.snapshot.agentBadge, 'HiDesign (deepseek)');
    assert.equal(snapEv.snapshot.modelUsed, 'deepseek-reasoner');
    assert.equal(snapEv.snapshot.thinking, '【刷新前思路】已完成布局规划；');
    assert.equal(snapEv.snapshot.toolSteps.length, 2);
    assert.equal(snapEv.snapshot.toolSteps[1].status, 'running');

    // Feed `run_snapshot` -> post-reload `thinking_delta` -> `error` through the client store + `appendErrorTurnToMessages`
    const clientStore = createStreamingTextStore();
    clientStore.reset({ thinking: snapEv.snapshot.thinking, text: snapEv.snapshot.text });
    let clientSteps = [...snapEv.snapshot.toolSteps];
    let terminalErrEv: Extract<AgentStreamEvent, { type: 'error' }> | undefined;
    for (const ev of attachedEvents) {
      if (ev.type === 'thinking_delta') {
        clientStore.appendThinking(ev.delta);
      } else if (ev.type === 'tool_start' || ev.type === 'tool_done') {
        clientSteps = clientSteps.some((s) => s.id === ev.step.id)
          ? clientSteps.map((s) => (s.id === ev.step.id ? ev.step : s))
          : [...clientSteps, ev.step];
      } else if (ev.type === 'error') {
        terminalErrEv = ev;
      }
    }

    assert.ok(terminalErrEv, 'Reloaded client must receive terminal error event');
    assert.equal(terminalErrEv.agentBadge, 'HiDesign (deepseek)');
    assert.equal(terminalErrEv.modelUsed, 'deepseek-reasoner');
    clientStore.flush();

    const recoveredMsgs = appendErrorTurnToMessages(proj.messages, {
      runStage: snapEv.snapshot.stage,
      pending: snapEv.snapshot.pendingUser,
      errMsg: terminalErrEv.message,
      errCode: terminalErrEv.code,
      partial: {
        thinking: clientStore.getSnapshot().thinking,
        toolSteps: clientSteps,
        agentBadge: terminalErrEv.agentBadge,
        modelUsed: terminalErrEv.modelUsed,
      },
    });
    const errTurn = recoveredMsgs[recoveredMsgs.length - 1];
    assert.equal(
      errTurn.thinking,
      '【刷新前思路】已完成布局规划；【刷新后追加思路】流式接收第 32KB 时连接重置。',
      'Both pre-reload and post-reload thinking must be preserved seamlessly'
    );
    assert.equal(errTurn.agentBadge, 'HiDesign (deepseek)');
    assert.equal(errTurn.modelUsed, 'deepseek-reasoner');
    assert.equal(errTurn.toolSteps?.length, 2);
    assert.equal(errTurn.toolSteps?.[0].status, 'done');
    assert.equal(errTurn.toolSteps?.[1].status, 'error');

    // Also verify LiveStreamingTurn SSR renders red AlertCircle (`text-red-600`) for a step with `status: 'error'` during an active multi-step stream
    const liveHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'zh' },
        React.createElement(ProjectChatPane, {
          project: proj,
          stage: 'prototype',
          workflow: evaluateStageWorkflow(proj),
          activeFilePath: 'index.html',
          catalog: null,
          byok: { provider: 'deepseek', model: 'deepseek-reasoner', apiKey: 'vault-configured' },
          streaming: {
            active: true,
            projectId: proj.id,
            stage: 'prototype',
            thinking: '正在继续第二步工具调用...',
            toolSteps: [
              { id: 's-err', name: 'patch_html', label: '正在准备页面局部修改...', status: 'error', durationMs: 14 },
              { id: 's-run', name: 'write_html', label: '正在编写页面源码...', status: 'running' },
            ],
            text: '',
            pendingUser: { prompt: '修复局部样式' },
          },
          queuedItems: [],
          quotedContext: null,
          onClearQuote: () => {},
          onSetQuote: () => {},
          onCollapse: () => {},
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
      )
    );
    assert.match(liveHtml, /text-red-600/, 'LiveStreamingTurn must render error indicator for status="error" steps');

    // Verify listWorkspaceAgentRuns clean check (no unacknowledged leftovers since subscriber was attached)
    const remainingUnacked = await listWorkspaceAgentRuns('ws-reload-err', { journalDataRoot: tmpDir });
    assert.equal(remainingUnacked.length, 0);
  });
});

test('9. regression hardening: preamble text + max_tokens truncated tool JSON rejects fake success, duplicate static "call_0" tool IDs preserve per-step reasoning signatures & step-2 streaming/truncation, and summary hydration preserves recovered error turns', async () => {
  await withIsolatedTempDataDir(
    { HIDESIGN_AUTH_MODE: 'none', HIDESIGN_ALLOW_PRIVATE_BASE_URL: 'true' },
    async (tmpDir) => {
      // 9A. Preamble text ("好的，立即为您生成...") + max_tokens truncated write_html JSON MUST reject fake success!
      const preambleProj = await createNewProject('导语加截断防伪成功', '测试有导语时的 max_tokens 工具截断', {
        workspaceId: 'ws-reg-9',
        stage: 'prototype',
      });
      await saveProject(preambleProj);

      const preambleTruncModel = new MockLanguageModelV1({
        doStream: async () => ({
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: createDelayedChunkStream([
            {
              part: {
                type: 'reasoning',
                textDelta: '先输出一句礼貌导语，再调用 write_html 输出完整页面。',
              },
            },
            {
              part: {
                type: 'text-delta',
                textDelta: '好的，我现在立即为您构建现代化数据看板首页：',
              },
            },
            {
              delayMs: 5,
              part: {
                type: 'tool-call-delta',
                toolCallType: 'function',
                toolCallId: 'call_preamble_trunc',
                toolName: 'write_html',
                argsTextDelta:
                  '{"filePath":"index.html","label":"截断看板","html":"<!doctype html><html><body><section>未闭合',
              },
            },
            {
              delayMs: 5,
              part: {
                type: 'finish',
                finishReason: 'length',
                usage: { promptTokens: 180, completionTokens: 4096 },
              },
            },
          ]),
        }),
      });

      const preambleEvents: AgentStreamEvent[] = [];
      const preambleRun = startAgentRun({
        project: preambleProj,
        request: { projectId: preambleProj.id, stage: 'prototype', prompt: '生成数据看板首页' },
        workspaceId: 'ws-reg-9',
        journalDataRoot: tmpDir,
        persistProject: async (_b, r) => r.project,
        executeRun: (p, req, emit, signal, _override, actor, onActivity) =>
          streamCloudDesignAgent(
            p,
            req,
            emit,
            signal,
            {
              model: preambleTruncModel,
              provider: 'openrouter',
              modelId: 'anthropic/claude-sonnet-4',
              visionSupported: true,
            },
            actor,
            onActivity
          ),
      });

      subscribeToAgentRun(preambleRun.run.runId, 'ws-reg-9', (ev) => preambleEvents.push(ev));
      const preambleDeadline = Date.now() + 2000;
      while (
        !preambleEvents.some((e) => e.type === 'error' || e.type === 'done') &&
        Date.now() < preambleDeadline
      ) {
        await sleep(15);
      }

      assert.equal(
        preambleEvents.some((e) => e.type === 'done'),
        false,
        'Pre-tool preamble text + truncated write_html JSON with zero actions must NEVER falsely succeed'
      );
      const preambleErr = preambleEvents.find(
        (e): e is Extract<AgentStreamEvent, { type: 'error' }> => e.type === 'error'
      );
      assert.ok(preambleErr);
      assert.match(preambleErr.message, /工具参数未完整结束/);

      // 9B. 3-step OpenAI-compatible SSE gateway reusing static tool_calls[0].id = "call_0" across Step 0 (read_html)
      // and Step 1 (write_html): must keep Step 0 & Step 1 encrypted signatures distinct AND pre-announce Step 1!
      let staticIdStepCounter = 0;
      let sawStep1WriteRunningWithDuplicateCall0 = false;
      let activeDupRunId = '';
      let truncateOnStep1 = false;

      const duplicateIdGateway = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          void (async () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              messages?: Array<Record<string, unknown>>;
            };
            const messages = parsed.messages || [];
            const toolResponses = messages.filter((m) => m.role === 'tool');
            staticIdStepCounter += 1;

            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
            });
            res.flushHeaders();

            if (toolResponses.length === 0) {
              // Step 0: read_html using static id "call_0" + encrypted signature SIG_STEP_0
              res.write(
                `data: ${JSON.stringify({
                  id: 'dup-0',
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: 'assistant',
                        reasoning_details: [
                          { type: 'reasoning.text', text: '第一步读取现有首页。', index: 0 },
                          { type: 'reasoning.encrypted', data: 'SIG_STEP_0', id: 'enc_0', index: 0 },
                        ],
                      },
                    },
                  ],
                })}\n\n`
              );
              res.write(
                `data: ${JSON.stringify({
                  id: 'dup-0-tc',
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_0',
                            type: 'function',
                            function: { name: 'read_html', arguments: '{"filePath":"index.html"}' },
                          },
                        ],
                      },
                      finish_reason: 'tool_calls',
                    },
                  ],
                })}\n\n`
              );
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }

            if (toolResponses.length === 1) {
              // Step 1: ALSO reuses static id "call_0" for write_html + distinct encrypted signature SIG_STEP_1!
              res.write(
                `data: ${JSON.stringify({
                  id: 'dup-1',
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: 'assistant',
                        content: '已读取页面，现在写入更新：',
                        reasoning_details: [
                          { type: 'reasoning.text', text: '第二步写入新版首页。', index: 0 },
                          { type: 'reasoning.encrypted', data: 'SIG_STEP_1', id: 'enc_1', index: 0 },
                        ],
                      },
                    },
                  ],
                })}\n\n`
              );
              res.write(
                `data: ${JSON.stringify({
                  id: 'dup-1-tc-init',
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: 0,
                            id: 'call_0',
                            type: 'function',
                            function: { name: 'write_html', arguments: '' },
                          },
                        ],
                      },
                    },
                  ],
                })}\n\n`
              );
              const step1ProbeDeadline = Date.now() + 800;
              while (!sawStep1WriteRunningWithDuplicateCall0 && Date.now() < step1ProbeDeadline) {
                await sleep(15);
                if (activeDupRunId) {
                  const probe = subscribeToAgentRun(activeDupRunId, 'ws-reg-9', () => {});
                  if (probe?.snapshot.toolSteps.some((s) => s.name === 'write_html' && s.status === 'running')) {
                    sawStep1WriteRunningWithDuplicateCall0 = true;
                  }
                  probe?.unsubscribe();
                }
                if (truncateOnStep1) break;
              }
              if (truncateOnStep1) {
                res.write(
                  `data: ${JSON.stringify({
                    id: 'dup-1-trunc',
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: 0,
                              function: { arguments: '{"filePath":"index.html","html":"<!doctype html><div' },
                            },
                          ],
                        },
                        finish_reason: 'length',
                      },
                    ],
                  })}\n\n`
                );
                res.write('data: [DONE]\n\n');
                res.end();
                return;
              }
              const fullHtmlArgs = JSON.stringify({
                filePath: 'index.html',
                title: '多步同ID验证页',
                label: '多步同ID更新',
                html: '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"/><title>同ID</title><style>body{background:#fff;color:#141413;line-height:1.6;}</style></head><body><main><h1>多步同 ID 签名无串扰</h1></main></body></html>',
              });
              res.write(
                `data: ${JSON.stringify({
                  id: 'dup-1-tc-args',
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [{ index: 0, function: { arguments: fullHtmlArgs } }],
                      },
                      finish_reason: 'tool_calls',
                    },
                  ],
                })}\n\n`
              );
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }

            // Step 2: Validate that Step 0 AND Step 1 assistant tool_calls messages each carry their OWN signature & text!
            const assistantToolMsgs = messages.filter(
              (m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0
            );
            const step0Details = assistantToolMsgs[0]?.reasoning_details as
              | Array<Record<string, unknown>>
              | undefined;
            const step1Details = assistantToolMsgs[1]?.reasoning_details as
              | Array<Record<string, unknown>>
              | undefined;
            const step0Ok =
              assistantToolMsgs[0]?.reasoning_content === '第一步读取现有首页。' &&
              Array.isArray(step0Details) &&
              step0Details.some((d) => d.type === 'reasoning.encrypted' && d.data === 'SIG_STEP_0');
            const step1Ok =
              assistantToolMsgs[1]?.reasoning_content === '第二步写入新版首页。' &&
              Array.isArray(step1Details) &&
              step1Details.some((d) => d.type === 'reasoning.encrypted' && d.data === 'SIG_STEP_1');

            if (!step0Ok || !step1Ok) {
              res.write(
                `data: ${JSON.stringify({
                  error: {
                    message: `Cross-step duplicate toolCallId clobbered reasoning signatures: ${JSON.stringify(
                      assistantToolMsgs
                    )}`,
                  },
                })}\n\n`
              );
              res.end();
              return;
            }

            res.write(
              `data: ${JSON.stringify({
                id: 'dup-2-done',
                choices: [{ index: 0, delta: { content: '三步重复 call_0 验证通过。' }, finish_reason: 'stop' }],
              })}\n\n`
            );
            res.write('data: [DONE]\n\n');
            res.end();
          })();
        });
      });

      await new Promise<void>((resolve) => duplicateIdGateway.listen(0, '127.0.0.1', () => resolve()));
      const dupAddr = duplicateIdGateway.address();
      assert.ok(dupAddr && typeof dupAddr !== 'string');
      const dupBaseUrl = `http://127.0.0.1:${dupAddr.port}/v1`;

      try {
        const dupProj = await createNewProject('多步重复call_0测试', '验证签名隔离与第二步流式状态', {
          workspaceId: 'ws-reg-9',
          stage: 'prototype',
        });
        dupProj.files['index.html'] = '<!doctype html><html><body><h1>旧版</h1></body></html>';
        await saveProject(dupProj);

        const dupEvents: AgentStreamEvent[] = [];
        const dupRun = startAgentRun({
          project: dupProj,
          request: {
            projectId: dupProj.id,
            stage: 'prototype',
            prompt: '读取并改写首页',
            byok: {
              provider: 'openrouter',
              model: 'google/gemini-2.5-pro',
              apiKey: 'sk-dup-test',
              baseUrl: dupBaseUrl,
            },
          },
          workspaceId: 'ws-reg-9',
          journalDataRoot: tmpDir,
          persistProject: async (_b, r) => r.project,
        });
        activeDupRunId = dupRun.run.runId;
        subscribeToAgentRun(dupRun.run.runId, 'ws-reg-9', (ev) => dupEvents.push(ev));

        const dupDeadline = Date.now() + 6000;
        while (!dupEvents.some((e) => e.type === 'done' || e.type === 'error') && Date.now() < dupDeadline) {
          await sleep(20);
        }

        assert.equal(
          dupEvents.filter((e) => e.type === 'error').length,
          0,
          `3-step duplicate call_0 run failed: ${JSON.stringify(dupEvents.filter((e) => e.type === 'error'))}`
        );
        assert.ok(staticIdStepCounter >= 3);
        assert.equal(
          sawStep1WriteRunningWithDuplicateCall0,
          true,
          'Step 1 reusing static "call_0" must still pre-announce write_html as status="running"'
        );

        // Sub-case: Step 0 read_html ("call_0") -> Step 1 write_html ("call_0") truncated by max_tokens MUST error!
        truncateOnStep1 = true;
        const dupTruncEvents: AgentStreamEvent[] = [];
        const dupTruncRun = startAgentRun({
          project: dupProj,
          request: {
            projectId: dupProj.id,
            stage: 'prototype',
            prompt: '读取并输出超大首页',
            byok: {
              provider: 'openrouter',
              model: 'google/gemini-2.5-pro',
              apiKey: 'sk-dup-test',
              baseUrl: dupBaseUrl,
            },
          },
          workspaceId: 'ws-reg-9',
          journalDataRoot: tmpDir,
          persistProject: async (_b, r) => r.project,
        });
        activeDupRunId = dupTruncRun.run.runId;
        subscribeToAgentRun(dupTruncRun.run.runId, 'ws-reg-9', (ev) => dupTruncEvents.push(ev));

        const dupTruncDeadline = Date.now() + 6000;
        while (
          !dupTruncEvents.some((e) => e.type === 'done' || e.type === 'error') &&
          Date.now() < dupTruncDeadline
        ) {
          await sleep(20);
        }
        assert.equal(
          dupTruncEvents.some((e) => e.type === 'done'),
          false,
          'Step 1 truncated write_html reusing "call_0" after Step 0 read_html must NOT falsely succeed'
        );
        assert.ok(
          dupTruncEvents.some((e) => e.type === 'error' && /工具参数未完整结束/.test(e.message))
        );
      } finally {
        await new Promise<void>((resolve) => duplicateIdGateway.close(() => resolve()));
      }

      // 9C. Summary-first hydration (`preserveEphemeralErrorTurnsOnHydrate`) + paused-rAF `StreamingTextStore.flush()`
      const origRaf = globalThis.requestAnimationFrame;
      const origCaf = globalThis.cancelAnimationFrame;
      try {
        // Simulate a backgrounded browser tab where requestAnimationFrame is queued and NOT yet fired
        globalThis.requestAnimationFrame = (() => 42) as typeof globalThis.requestAnimationFrame;
        globalThis.cancelAnimationFrame = (() => {}) as typeof globalThis.cancelAnimationFrame;

        const rafPausedStore = createStreamingTextStore();
        rafPausedStore.reset({ thinking: '【重连快照思路】' });
        rafPausedStore.appendThinking('【后台标签页未触发rAF的新增思路】');
        // Before flush(), rAF is paused so snapshot only holds initial reset text
        assert.equal(rafPausedStore.getSnapshot().thinking, '【重连快照思路】');
        rafPausedStore.flush();
        assert.equal(
          rafPausedStore.getSnapshot().thinking,
          '【重连快照思路】【后台标签页未触发rAF的新增思路】',
          'Explicit flush() before reading getSnapshot().thinking must capture paused-rAF deltas on premature EOF'
        );
      } finally {
        globalThis.requestAnimationFrame = origRaf;
        globalThis.cancelAnimationFrame = origCaf;
      }

      const summaryStubMessages = appendErrorTurnToMessages([], {
        runStage: 'prototype',
        pending: { prompt: '生成完整后台管理页' },
        errMsg: '模型响应流超过 300 秒无新事件，已自动熔断并释放项目运行锁｜请点击重试再次生成。',
        errCode: 'MODEL_ERROR',
        userId: 'msg-u-rec-run-999',
        assistantId: 'msg-a-rec-run-999',
        partial: {
          thinking: '刷新期间已累积的完整推理过程',
          toolSteps: [
            { id: 'st-1', name: 'write_html', label: '正在编写页面源码...', status: 'error' },
          ],
          agentBadge: 'HiDesign (deepseek)',
          modelUsed: 'deepseek-reasoner',
        },
      });
      const hydratedDiskMessages: ProjectRecord['messages'] = [
        {
          id: 'hist-u-1',
          role: 'user',
          stage: 'idea',
          content: '历史第一轮需求',
          createdAt: '2026-12-14T09:00:00.000Z',
        },
        {
          id: 'hist-a-1',
          role: 'assistant',
          stage: 'idea',
          content: '历史第一轮简报已就绪。',
          createdAt: '2026-12-14T09:00:05.000Z',
        },
      ];

      const preservedAfterHydrate = preserveEphemeralErrorTurnsOnHydrate(
        hydratedDiskMessages,
        summaryStubMessages
      );
      assert.equal(preservedAfterHydrate.length, 4);
      assert.equal(preservedAfterHydrate[0].id, 'hist-u-1');
      assert.equal(preservedAfterHydrate[1].id, 'hist-a-1');
      assert.equal(preservedAfterHydrate[2].id, 'msg-u-rec-run-999');
      assert.equal(preservedAfterHydrate[3].id, 'msg-a-rec-run-999');
      assert.equal(preservedAfterHydrate[3].thinking, '刷新期间已累积的完整推理过程');
      assert.equal(preservedAfterHydrate[3].agentBadge, 'HiDesign (deepseek)');
      assert.equal(preservedAfterHydrate[3].modelUsed, 'deepseek-reasoner');
      assert.equal(preservedAfterHydrate[3].toolSteps?.[0].status, 'error');

      // Idempotency check: re-hydrating against already-merged messages never duplicates the error turn
      const rehydrated = preserveEphemeralErrorTurnsOnHydrate(
        hydratedDiskMessages,
        preservedAfterHydrate
      );
      assert.equal(rehydrated.length, 4);
    }
  );
});
