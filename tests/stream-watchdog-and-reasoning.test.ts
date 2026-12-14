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
  buildConversationHistory,
  clearLocalCliRuntimeCacheForTests,
  DEFAULT_AGENT_STREAM_IDLE_TIMEOUT_MS,
  extractOpenAiReasoningText,
  getStreamingToolStartLabel,
  injectOpenAiCompatibleReasoningMessages,
  isNativeOpenAiEndpoint,
  resetAgentRunManagerForTests,
  resolveAgentStreamIdleTimeoutMs,
  startAgentRun,
  startLocalMcpServer,
  streamCloudDesignAgent,
  subscribeToAgentRun,
} from '@hidesign/agent-core';
import {
  appendErrorTurnToMessages,
  createStreamingTextStore,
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

    // Run A: 0 UI events for ~280ms under a 150ms watchdog, kept alive solely by onActivity()
    const uiEvents: AgentStreamEvent[] = [];
    const started = startAgentRun({
      project: proj,
      request: { projectId: proj.id, stage: 'prototype', prompt: '生成复杂看板' },
      workspaceId: 'ws-heartbeat',
      idleTimeoutMs: 150,
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
      executeRun: async (p, _req, emit, signal, _override, _actor, onActivity) => {
        for (let i = 0; i < 7; i += 1) {
          await sleep(40);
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
    const runADeadline = Date.now() + 2500;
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
    await sleep(160);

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

    // Slice JSON arguments into 8 chunks streamed 42ms apart (total ~310ms > 160ms idleTimeoutMs!)
    const argSlices: string[] = [];
    const chunkSize = Math.ceil(fullToolArgs.length / 8);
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
              delayMs: idx === 0 ? 15 : 42,
              part: {
                type: 'tool-call-delta',
                toolCallType: 'function',
                toolCallId: 'call-write-slow-1',
                toolName: 'write_html',
                argsTextDelta: slice,
              },
            }));
          streamSteps.push({
            delayMs: 25,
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
      idleTimeoutMs: 160, // 160ms watchdog vs ~330ms tool argument streaming!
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

    // Check mid-stream (at ~85ms, while args are still halfway through streaming!)
    await sleep(85);
    const midSnap = subscribeToAgentRun(started.run.runId, 'ws-toolstream', () => {});
    assert.ok(midSnap);
    const runningWriteStep = midSnap.snapshot.toolSteps.find((s) => s.name === 'write_html');
    if (runningWriteStep) {
      sawRunningStepMidStream = runningWriteStep.status === 'running';
      midStreamStepLabel = runningWriteStep.label;
    }
    midSnap.unsubscribe();

    // Wait for full completion
    const deadline = Date.now() + 2500;
    while (!finalDoneEvent && Date.now() < deadline) {
      if (receivedEvents.some((e) => e.type === 'error')) break;
      await sleep(25);
    }

    assert.equal(
      receivedEvents.filter((e) => e.type === 'error').length,
      0,
      `Expected zero watchdog errors during 260ms tool-call-delta streaming, got: ${JSON.stringify(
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

        if (!hasToolResponse) {
          // Step 0:
          // 1) Emit only raw SSE keep-alive comment bytes for ~275ms (exceeds 160ms watchdog unless raw HTTP byte stream feeds watchdog!)
          for (let i = 0; i < 5; i += 1) {
            await sleep(55);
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
            idleTimeoutMs: 160, // 160ms watchdog vs 275ms initial SSE comment-only keepalive window!
            journalDataRoot: tmpDir,
            persistProject: async (_b, r) => r.project,
          });

          subscribeToAgentRun(started.run.runId, 'ws-reasoning', (ev) => {
            events.push(ev);
            if (ev.type === 'done') doneEv = ev;
          });

          const deadline = Date.now() + 3000;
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
  for (let i = 0; i < 14; i += 1) {
    await new Promise((r) => setTimeout(r, 110));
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
          byok: { provider: 'local-claude', model: 'default', apiKey: '' },
        },
        workspaceId: 'ws-cli-watchdog',
        idleTimeoutMs: 1100, // 1100ms watchdog vs ~2200ms total CLI execution kept alive by 110ms stderr chunks!
        journalDataRoot: tmpDir,
        persistProject: async (_b, r) => r.project,
      });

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
