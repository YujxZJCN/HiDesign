import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import {
  formatModelDisplayLabel,
  getAiProviderShortTag,
  isLocalCliProvider,
  LOCAL_CLI_DEFAULT_MODEL,
  type AgentStreamEvent,
  type ProjectRecord,
  type TensionCard,
} from '@hidesign/shared';
import { resolveEffectiveByokForTest } from '../apps/web/src/lib/byokTestUtils';
import {
  buildSanitizedCliEnv,
  clearLocalCliRuntimeCacheForTests,
  createCustomDesignSystem,
  detectLocalCliRuntimes,
  formatCodexMcpDisableOverride,
  formatModelErrorForUser,
  GENERATE_WIREFRAME_SKETCH_PARAMETERS,
  generateLocalCliText,
  getLocalCliAccessPolicy,
  isVisionCapableModel,
  normalizeExplicitCliModel,
  parseClaudeAuthStatusOutput,
  parseCodexLoginStatusOutput,
  parseCodexMcpServerNamesFromToml,
  resolveCloudModel,
  resolveLocalCliBinary,
  resolveModelRuntime,
  shuffleSingleTensionCard,
  startLocalMcpServer,
  streamCloudDesignAgent,
  testModelConnectivity,
  zodToMcpInputSchema,
} from '../packages/agent-core/src/index';
import {
  activateWorkspaceSavedModel,
  deleteWorkspaceSavedModel,
  getWorkspaceByokConfig,
  getWorkspaceByokStatus,
  saveWorkspaceByokSecret,
} from '../packages/db/src/auth';

function makeBlankProject(stage: 'idea' | 'sketch' | 'prototype' = 'idea'): ProjectRecord {
  const now = new Date().toISOString();
  const cards: TensionCard[] = [
    {
      id: 't-1',
      title: '极简专注版',
      tagline: '打开即用，只保留核心主流程。',
      persona: '高频日常工具用户',
      differentiator: '首屏直达核心动作，弱化复杂仪表盘。',
      accentHint: '#141413',
      recommendedDesignSystem: 'minimal',
    },
    {
      id: 't-2',
      title: '看板协作版',
      tagline: '按阶段直观追踪团队进度。',
      persona: '中小产研团队',
      differentiator: '以多列状态流为核心，支持快捷拖拽。',
      accentHint: '#1d4ed8',
      recommendedDesignSystem: 'vercel',
    },
  ];
  return {
    id: 'proj-local-cli-test',
    workspaceId: 'ws-local-cli-test',
    name: '测试工作台',
    slug: 'local-cli-test',
    shareSlug: 'local-cli-share',
    activeStage: stage,
    activeScreenFilePath: 'index.html',
    productGraph: {
      brief: '做一个干净高效的设计工具',
      activeTensionId: 't-1',
      tensionCards: cards,
      genuiSurfaces: [],
      designSystemSlug: 'minimal',
      wireframeTemplateSlug: 'wireframe-sketch',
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

async function writeExecutableScript(dir: string, filename: string, body: string): Promise<string> {
  const fullPath = path.join(dir, filename);
  await fs.writeFile(fullPath, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  return fullPath;
}

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('Local CLI access policy enforces local-only / non-multitenant gating and explicit overrides', () => {
  assert.equal(getLocalCliAccessPolicy({}).allowed, true);
  assert.equal(getLocalCliAccessPolicy({ HIDESIGN_REQUIRE_AUTH: 'false' }).allowed, true);

  const multiTenant = getLocalCliAccessPolicy({ HIDESIGN_REQUIRE_AUTH: 'true' });
  assert.equal(multiTenant.allowed, false);
  assert.match(multiTenant.reason || '', /多租户/);

  const explicitOn = getLocalCliAccessPolicy({
    HIDESIGN_REQUIRE_AUTH: 'true',
    HIDESIGN_ENABLE_LOCAL_CLI: 'true',
  });
  assert.equal(explicitOn.allowed, true);

  const explicitOff = getLocalCliAccessPolicy({
    HIDESIGN_REQUIRE_AUTH: 'false',
    HIDESIGN_ENABLE_LOCAL_CLI: 'false',
  });
  assert.equal(explicitOff.allowed, false);
  assert.match(explicitOff.reason || '', /HIDESIGN_ENABLE_LOCAL_CLI=false/);
});

test('buildSanitizedCliEnv strips HIDESIGN_*, cloud *_API_KEY, DB/S3 tokens, NODE_OPTIONS, and injects loopback NO_PROXY', () => {
  const sanitized = buildSanitizedCliEnv(
    { HIDESIGN_LOCAL_MCP_TOKEN: 'per-run-token-xyz' },
    {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/tester',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'corp.internal',
      NODE_OPTIONS: '--no-experimental-webstorage',
      HIDESIGN_ENCRYPTION_KEY: 'super-secret-master-key',
      HIDESIGN_AUTH_SECRET: 'super-secret-auth',
      HIDESIGN_DATA_DIR: '/tmp/secret-data',
      OPENROUTER_API_KEY: 'sk-or-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      GOOGLE_GENERATIVE_AI_API_KEY: 'AIza-secret',
      DEEPSEEK_API_KEY: 'sk-ds-secret',
      CUSTOM_VENDOR_API_KEY: 'sk-custom-secret',
      DATABASE_URL: 'postgres://secret',
      S3_SECRET_ACCESS_KEY: 's3-secret',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CODEX_HOME: '/Users/tester/.codex',
    }
  );

  // Sensitive vars must be completely stripped
  assert.equal(sanitized.HIDESIGN_ENCRYPTION_KEY, undefined);
  assert.equal(sanitized.HIDESIGN_AUTH_SECRET, undefined);
  assert.equal(sanitized.HIDESIGN_DATA_DIR, undefined);
  assert.equal(sanitized.OPENROUTER_API_KEY, undefined);
  assert.equal(sanitized.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitized.GOOGLE_GENERATIVE_AI_API_KEY, undefined);
  assert.equal(sanitized.DEEPSEEK_API_KEY, undefined);
  assert.equal(sanitized.CUSTOM_VENDOR_API_KEY, undefined);
  assert.equal(sanitized.DATABASE_URL, undefined);
  assert.equal(sanitized.S3_SECRET_ACCESS_KEY, undefined);
  assert.equal(sanitized.NODE_OPTIONS, undefined);
  assert.equal(sanitized.CLAUDECODE, undefined);
  assert.equal(sanitized.CLAUDE_CODE_ENTRYPOINT, undefined);

  // Safe local CLI vars & explicit per-run MCP token preserved
  assert.equal(sanitized.HOME, '/Users/tester');
  assert.equal(sanitized.CODEX_HOME, '/Users/tester/.codex');
  assert.equal(sanitized.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(sanitized.HIDESIGN_LOCAL_MCP_TOKEN, 'per-run-token-xyz');

  // Loopback NO_PROXY merged without dropping existing corporate bypasses
  assert.match(sanitized.NO_PROXY || '', /corp\.internal/);
  assert.match(sanitized.NO_PROXY || '', /127\.0\.0\.1/);
  assert.match(sanitized.NO_PROXY || '', /localhost/);
  assert.equal(sanitized.no_proxy, sanitized.NO_PROXY);
});

test('Keyless local CLI vault storage coexists cleanly with encrypted cloud keys without cross-leakage', async () => {
  const origCwd = process.cwd();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-local-vault-'));
  try {
    process.chdir(tmpDir);
    const ws = 'ws-mixed-vault';

    // 1. Save a keyless local-codex profile with blank model (normalizes to 'default')
    const st1 = await saveWorkspaceByokSecret(ws, {
      provider: 'local-codex',
      model: '',
      apiKey: '',
      baseUrl: 'https://should-be-ignored.example.com',
    });
    assert.equal(st1.configured, true);
    assert.equal(st1.provider, 'local-codex');
    assert.equal(st1.model, LOCAL_CLI_DEFAULT_MODEL);
    assert.equal(st1.baseUrl, undefined);
    assert.equal(st1.activeModelId, 'local-codex::default');
    assert.equal(st1.savedModels?.length, 1);

    const cfgLocal = await getWorkspaceByokConfig(ws);
    assert.deepEqual(cfgLocal, {
      provider: 'local-codex',
      model: 'default',
      apiKey: '',
      visionSupported: undefined,
    });

    // 2. Switching to a cloud provider without API key must STILL reject (never treat local CLI marker as a key!)
    await assert.rejects(
      () =>
        saveWorkspaceByokSecret(ws, {
          provider: 'openai',
          model: 'gpt-4o',
          apiKey: '',
          baseUrl: 'https://relay.example.com/v1',
        }),
      /API Key/
    );

    // 3. Add an encrypted cloud profile AND a local-claude profile; all 3 coexist cleanly
    await saveWorkspaceByokSecret(ws, {
      provider: 'openai',
      model: 'gpt-5.2-pro',
      apiKey: 'sk-cloud-secret-9999',
      baseUrl: 'https://relay.example.com/v1',
      visionSupported: true,
    });
    const st3 = await saveWorkspaceByokSecret(ws, {
      provider: 'local-claude',
      model: 'sonnet',
      apiKey: '',
    });
    assert.equal(st3.savedModels?.length, 3);
    assert.equal(st3.activeModelId, 'local-claude::sonnet');

    // 4. Switching between local-claude -> openai -> local-codex preserves encrypted cloud key cleanly
    await activateWorkspaceSavedModel(ws, 'openai::gpt-5.2-pro');
    const cloudCfg = await getWorkspaceByokConfig(ws);
    assert.equal(cloudCfg?.provider, 'openai');
    assert.equal(cloudCfg?.apiKey, 'sk-cloud-secret-9999');
    assert.equal(cloudCfg?.baseUrl, 'https://relay.example.com/v1');

    await activateWorkspaceSavedModel(ws, 'local-codex::default');
    const codexCfg = await getWorkspaceByokConfig(ws);
    assert.equal(codexCfg?.provider, 'local-codex');
    assert.equal(codexCfg?.apiKey, '');
    assert.equal(codexCfg?.baseUrl, undefined);

    // 5. Deleting local-codex falls back cleanly to remaining profile
    const afterDel = await deleteWorkspaceSavedModel(ws, 'local-codex::default');
    assert.equal(afterDel.configured, true);
    assert.equal(afterDel.savedModels?.length, 2);

    const statusReadback = await getWorkspaceByokStatus(ws);
    assert.equal(statusReadback.savedModels?.length, 2);
  } finally {
    process.chdir(origCwd);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('resolveEffectiveByokForTest, resolveModelRuntime, isVisionCapableModel, and CLI auth parsers handle edge cases', async () => {
  // Local CLI test config never inherits saved cloud baseUrl or apiKey
  const savedCloud = {
    provider: 'deepseek' as const,
    model: 'deepseek-chat',
    apiKey: 'sk-ds-secret',
    baseUrl: 'https://api.deepseek.com/v1',
    visionSupported: false,
  };
  const localRes = resolveEffectiveByokForTest({ provider: 'local-codex', model: '' }, savedCloud);
  assert.equal(localRes.ok, true);
  if (localRes.ok) {
    assert.equal(localRes.config.provider, 'local-codex');
    assert.equal(localRes.config.model, 'default');
    assert.equal(localRes.config.apiKey, '');
    assert.equal(localRes.config.baseUrl, undefined);
    assert.equal(localRes.config.visionSupported, undefined);
  }

  // Shared helpers & vision heuristics
  assert.equal(isLocalCliProvider('local-codex'), true);
  assert.equal(isLocalCliProvider('local-claude'), true);
  assert.equal(isLocalCliProvider('openai'), false);
  assert.equal(getAiProviderShortTag('local-codex'), 'Codex 本地');
  assert.equal(getAiProviderShortTag('local-claude'), 'Claude 本地');
  assert.equal(formatModelDisplayLabel('local-codex', 'default'), 'Codex 本地');
  assert.equal(formatModelDisplayLabel('local-codex', 'gpt-5.2-pro'), 'gpt-5.2-pro');
  assert.equal(isVisionCapableModel('local-codex', 'default'), true);
  assert.equal(isVisionCapableModel('local-claude', 'sonnet'), true);
  assert.equal(isVisionCapableModel('local-codex', 'default', false), false);

  // resolveCloudModel strictly returns null for local CLI; resolveModelRuntime resolves it when enabled
  const prevAuth = process.env.HIDESIGN_REQUIRE_AUTH;
  const prevEnable = process.env.HIDESIGN_ENABLE_LOCAL_CLI;
  try {
    delete process.env.HIDESIGN_REQUIRE_AUTH;
    delete process.env.HIDESIGN_ENABLE_LOCAL_CLI;

    assert.equal(
      resolveCloudModel({ provider: 'local-codex', model: 'default', apiKey: '' }),
      null
    );
    const rt = resolveModelRuntime({ provider: 'local-codex', model: 'default', apiKey: '' });
    assert.ok(rt && rt.kind === 'local-cli' && rt.explicitModel === undefined);

    process.env.HIDESIGN_REQUIRE_AUTH = 'true';
    assert.equal(
      resolveModelRuntime({ provider: 'local-codex', model: 'default', apiKey: '' }),
      null
    );

    clearLocalCliRuntimeCacheForTests();
    const detected = await detectLocalCliRuntimes({ forceRefresh: true });
    assert.equal(detected.enabled, false);
    assert.equal(detected.runtimes.length, 2);
    assert.equal(detected.runtimes[0].enabled, false);
  } finally {
    if (prevAuth === undefined) delete process.env.HIDESIGN_REQUIRE_AUTH;
    else process.env.HIDESIGN_REQUIRE_AUTH = prevAuth;
    if (prevEnable === undefined) delete process.env.HIDESIGN_ENABLE_LOCAL_CLI;
    else process.env.HIDESIGN_ENABLE_LOCAL_CLI = prevEnable;
    clearLocalCliRuntimeCacheForTests();
  }

  // CLI login/auth parsers (including trailing control artifacts from real claude 2.1.317)
  assert.deepEqual(parseCodexLoginStatusOutput('Logged in using ChatGPT\r\n', '', true), {
    authenticated: true,
    authDetail: 'Logged in using ChatGPT',
  });
  assert.equal(parseCodexLoginStatusOutput('Not logged in\n', '', false).authenticated, false);

  assert.equal(
    parseClaudeAuthStatusOutput('{\r\n"loggedIn":false,\r\n"authMethod":"none"\r\n}\r\nB ')
      .authenticated,
    false
  );
  const claudeAuthed = parseClaudeAuthStatusOutput(
    '\x1b[0m{"loggedIn":true,"authMethod":"oauth","subscriptionType":"max"}\x1b[0m'
  );
  assert.equal(claudeAuthed.authenticated, true);
  assert.match(claudeAuthed.authDetail || '', /oauth/);

  // Local CLI localized error diagnostics
  const authErr = formatModelErrorForUser(
    new Error('Failed to authenticate: OAuth session expired'),
    'local-claude',
    'default'
  );
  assert.match(authErr.error, /尚未登录|授权已过期/);
  assert.match(authErr.hint, /claude auth login/);
});

test('Per-run local MCP server enforces Bearer auth, clean JSON Schema export, stage isolation, and single-run mutex', async () => {
  // Complex preprocessed schema exports cleanly without $schema
  const wireframeSchema = zodToMcpInputSchema(GENERATE_WIREFRAME_SKETCH_PARAMETERS);
  assert.equal(wireframeSchema.type, 'object');
  assert.equal('$schema' in wireframeSchema, false);
  assert.ok(wireframeSchema.properties && typeof wireframeSchema.properties === 'object');

  let activeCount = 0;
  let maxConcurrent = 0;
  const callOrder: string[] = [];

  const mcp = await startLocalMcpServer([
    {
      name: 'slow_write',
      description: 'Serialized test write tool',
      parameters: z.object({ id: z.string(), delayMs: z.number().default(15) }),
      execute: async ({ id, delayMs }: { id: string; delayMs: number }) => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        callOrder.push(`start:${id}`);
        await new Promise((r) => setTimeout(r, delayMs));
        callOrder.push(`end:${id}`);
        activeCount -= 1;
        return { ok: true, id };
      },
    },
  ]);

  try {
    // 1. Unauthorized requests must be rejected with 401
    const unauth = await fetch(mcp.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauth.status, 401);

    const wrongToken = await fetch(mcp.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(wrongToken.status, 401);

    // 2. Wrong path -> 404; GET -> 405; DELETE -> 200
    const badPath = await fetch(`http://127.0.0.1:${mcp.port}/other`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${mcp.token}` },
    });
    assert.equal(badPath.status, 404);

    const getRes = await fetch(mcp.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${mcp.token}` },
    });
    assert.equal(getRes.status, 405);

    const postRpc = async (payload: Record<string, unknown>) => {
      const res = await fetch(mcp.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mcp.token}`,
        },
        body: JSON.stringify(payload),
      });
      return { status: res.status, json: res.status === 202 ? null : await res.json() };
    };

    // 3. Handshake + tools/list
    const init = await postRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'hidesign-local-mcp');

    const notif = await postRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notif.status, 202);

    const listed = await postRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(listed.json.result.tools.length, 1);
    assert.equal(listed.json.result.tools[0].name, 'slow_write');

    // 4. Disallowed tool call (stage isolation) & Zod validation error
    const disallowed = await postRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'write_html', arguments: {} },
    });
    assert.equal(disallowed.json.result.isError, true);
    assert.match(disallowed.json.result.content[0].text, /not available in the current stage/);

    const badArgs = await postRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'slow_write', arguments: { id: 12345 } },
    });
    assert.equal(badArgs.json.result.isError, true);
    assert.match(badArgs.json.result.content[0].text, /Invalid arguments/);

    // 5. Concurrent tools/call requests MUST serialize strictly through single-run mutex
    const [r1, r2, r3] = await Promise.all([
      postRpc({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'slow_write', arguments: { id: 'a', delayMs: 25 } },
      }),
      postRpc({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'slow_write', arguments: { id: 'b', delayMs: 15 } },
      }),
      postRpc({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'slow_write', arguments: { id: 'c', delayMs: 10 } },
      }),
    ]);

    assert.equal(maxConcurrent, 1, 'mutex must never allow overlapping ProjectRecord mutations');
    assert.deepEqual(callOrder, ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
    assert.equal(JSON.parse(r1.json.result.content[0].text).id, 'a');
    assert.equal(JSON.parse(r2.json.result.content[0].text).id, 'b');
    assert.equal(JSON.parse(r3.json.result.content[0].text).id, 'c');

    const delRes = await fetch(mcp.url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${mcp.token}` },
    });
    assert.equal(delRes.status, 200);
  } finally {
    await mcp.close();
  }
});

test('End-to-end local-codex & local-claude runners cover all 4 LLM entrypoints, env isolation, MCP tool calls, streaming, auth errors, and abort cleanup', async () => {
  const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-cli-shims-'));
  const prevEnv = {
    HIDESIGN_CODEX_BIN: process.env.HIDESIGN_CODEX_BIN,
    HIDESIGN_CLAUDE_BIN: process.env.HIDESIGN_CLAUDE_BIN,
    HIDESIGN_REQUIRE_AUTH: process.env.HIDESIGN_REQUIRE_AUTH,
    HIDESIGN_ENABLE_LOCAL_CLI: process.env.HIDESIGN_ENABLE_LOCAL_CLI,
    HIDESIGN_ENCRYPTION_KEY: process.env.HIDESIGN_ENCRYPTION_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
  };

  try {
    delete process.env.HIDESIGN_REQUIRE_AUTH;
    delete process.env.HIDESIGN_ENABLE_LOCAL_CLI;
    process.env.HIDESIGN_ENCRYPTION_KEY = 'must-never-leak-to-cli';
    process.env.OPENAI_API_KEY = 'sk-must-never-leak-to-cli';
    process.env.NODE_OPTIONS = '--no-experimental-webstorage';

    const captureFile = path.join(shimDir, 'codex-capture.json');
    const claudeCaptureFile = path.join(shimDir, 'claude-capture.json');

    // Fake Codex CLI supporting: --version, login status, app-server --stdio, exec --json
    const fakeCodexBin = await writeExecutableScript(
      shimDir,
      'fake-codex',
      `
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.172.0-test'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }

if (args[0] === 'exec') {
  const imgIdx = args.indexOf('-i');
  const imgPath = imgIdx >= 0 ? args[imgIdx + 1] : null;
  let stdinText = '';
  process.stdin.on('data', d => stdinText += d);
  process.stdin.on('end', () => {
    let reply = 'OK';
    if (stdinText.includes('"recommendedDesignSystem"')) {
      reply = JSON.stringify({
        title: '本地极速流',
        tagline: '依托本地终端能力实现秒级草图与原型验证。',
        persona: '注重隐私与效率的独立产品设计师',
        differentiator: '以零云端密钥的本地工作流为主屏，舍弃团队审批流。',
        recommendedDesignSystem: 'minimal',
        accentHint: '#0f766e'
      });
    } else if (stdinText.includes('brand reference screenshot')) {
      reply = '\`\`\`json\\n{"bg":"#f7f5f0","surface":"#ffffff","fg":"#1a1917","muted":"#6e6b64","accent":"#0f766e","radiusPx":12}\\n\`\`\`\\n# 品牌视觉规范\\n\\n基于参考图提取暖白画布 #f7f5f0 与深松绿强调色 #0f766e，正文字体保持 1.7 行高，克制使用阴影并杜绝紫色渐变。';
    }
    fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
      mode: 'exec',
      cwd: process.cwd(),
      hasImageFile: Boolean(imgPath && fs.existsSync(imgPath)),
      leakedEncryptionKey: Boolean(process.env.HIDESIGN_ENCRYPTION_KEY),
      leakedOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
      leakedNodeOptions: Boolean(process.env.NODE_OPTIONS),
    }));
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-exec-1' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: reply } }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
    process.exit(0);
  });
  return;
}

if (args[0] === 'app-server') {
  const mcpUrlArg = args.find(a => a.startsWith('mcp_servers.hidesign.url='));
  const mcpUrl = mcpUrlArg ? JSON.parse(mcpUrlArg.split('=').slice(1).join('=')) : '';
  const mcpToken = process.env.HIDESIGN_LOCAL_MCP_TOKEN || '';
  let buf = '';
  let shellApprovalDecision = null;
  let mcpElicitationAction = null;

  const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
  let srvReqId = 500;
  const srvWaiters = new Map();
  const askClient = (method, params) => new Promise(resolve => {
    const id = srvReqId++;
    srvWaiters.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });

  process.stdin.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && !msg.method && srvWaiters.has(msg.id)) {
        const res = srvWaiters.get(msg.id);
        srvWaiters.delete(msg.id);
        res(msg.result);
        continue;
      }
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-test' } });
      } else if (msg.method === 'thread/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1' }, model: 'gpt-5.4' } });
      } else if (msg.method === 'turn/start') {
        const inputs = msg.params.input || [];
        const hasLocalImage = inputs.some(i => i.type === 'localImage' && fs.existsSync(i.path));
        const textInput = (inputs.find(i => i.type === 'text') || {}).text || '';
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } });

        if (textInput.includes('HANG_FOR_ABORT')) {
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'th-1', turnId: 'turn-1', itemId: 'm1', delta: '开始处理...' } });
          return;
        }

        (async () => {
          // Verify runner denies shell command escalation & accepts hidesign MCP elicitation
          shellApprovalDecision = await askClient('item/commandExecution/requestApproval', { command: 'rm -rf /' });
          mcpElicitationAction = await askClient('mcpServer/elicitation/request', { serverName: 'hidesign', threadId: 'th-1', mode: 'form', message: 'allow' });

          send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { threadId: 'th-1', turnId: 'turn-1', itemId: 'r1', summaryIndex: 0, delta: '正在整理想法简报' } });
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'th-1', turnId: 'turn-1', itemId: 'm1', delta: '[Stage: idea] 先更新产品简报。' } });
          send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'th-1', turnId: 'turn-1', item: { type: 'mcpToolCall', id: 'tc1', server: 'hidesign', tool: 'update_product_graph' } } });

          const mcpRes = await fetch(mcpUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + mcpToken },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 99,
              method: 'tools/call',
              params: {
                name: 'update_product_graph',
                arguments: { projectName: '本地 Codex 项目', brief: '由本地 Codex CLI 通过 MCP 更新的产品简报' }
              }
            })
          });
          const mcpJson = await mcpRes.json();

          fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
            mode: 'app-server',
            cwd: process.cwd(),
            hasLocalImage,
            leakedEncryptionKey: Boolean(process.env.HIDESIGN_ENCRYPTION_KEY),
            leakedOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
            leakedNodeOptions: Boolean(process.env.NODE_OPTIONS),
            shellApprovalDecision,
            mcpElicitationAction,
            mcpCallOk: Boolean(mcpJson.result && !mcpJson.result.isError),
          }));

          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'th-1', turnId: 'turn-1', itemId: 'm2', delta: '已在右侧「想法」画布同步简报。' } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [] } } });
        })();
      }
    }
  });
}
`
    );

    // Fake Claude CLI supporting: --version, auth status, -p --input-format stream-json --output-format stream-json
    const fakeClaudeBin = await writeExecutableScript(
      shimDir,
      'fake-claude',
      `
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.317 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = process.env.FAKE_CLAUDE_LOGGED_IN !== '0';
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'oauth' : 'none' }));
  process.exit(0);
}

let stdinBuf = '';
process.stdin.on('data', d => stdinBuf += d);
process.stdin.on('end', async () => {
  const mcpIdx = args.indexOf('--mcp-config');
  const mcpPath = mcpIdx >= 0 ? args[mcpIdx + 1] : null;
  const sysIdx = args.indexOf('--system-prompt-file');
  const sysPath = sysIdx >= 0 ? args[sysIdx + 1] : null;
  const toolsIdx = args.indexOf('--tools');
  const toolsVal = toolsIdx >= 0 ? args[toolsIdx + 1] : null;

  const inputObj = JSON.parse(stdinBuf.trim());
  const contentBlocks = inputObj.message.content || [];
  const textBlock = (contentBlocks.find(b => b.type === 'text') || {}).text || '';
  const hasBase64Image = contentBlocks.some(b => b.type === 'image' && b.source && b.source.type === 'base64');

  if (process.env.FAKE_CLAUDE_AUTH_ERROR === '1') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-6', mcp_servers: [] }));
    console.log(JSON.stringify({
      type: 'assistant',
      is_api_error_message: true,
      error: 'authentication_failed',
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired' }] }
    }));
    console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Failed to authenticate: OAuth session expired' }));
    process.exit(1);
  }

  console.log(JSON.stringify({
    type: 'system',
    subtype: 'init',
    model: 'claude-sonnet-4-6',
    tools: mcpPath ? ['mcp__hidesign__write_html'] : [],
    mcp_servers: mcpPath ? [{ name: 'hidesign', status: 'connected' }] : []
  }));

  if (mcpPath && fs.existsSync(mcpPath)) {
    const cfg = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    const h = cfg.mcpServers.hidesign;
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '准备生成可交互原型' } } }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '我来直接写入原型页面。' } } }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'mcp__hidesign__write_html' } } }));

    const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Claude 原型</title></head><body><main><h1>本地 Claude 原型</h1><button type="button">开始体验</button></main></body></html>';
    const mcpRes = await fetch(h.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: h.headers.Authorization },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'write_html', arguments: { filePath: 'index.html', title: '首页', label: '本地 Claude 初稿', html } }
      })
    });
    const mcpJson = await mcpRes.json();

    fs.writeFileSync(${JSON.stringify(claudeCaptureFile)}, JSON.stringify({
      cwd: process.cwd(),
      toolsVal,
      hasStrictMcp: args.includes('--strict-mcp-config'),
      hasSystemPromptFile: Boolean(sysPath && fs.existsSync(sysPath)),
      hasBase64Image,
      leakedEncryptionKey: Boolean(process.env.HIDESIGN_ENCRYPTION_KEY),
      leakedNodeOptions: Boolean(process.env.NODE_OPTIONS),
      mcpOk: Boolean(mcpJson.result && !mcpJson.result.isError),
    }));

    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '已完成 index.html 原型。' } } }));
    console.log(JSON.stringify({ type: 'result', is_error: false, result: '已完成 index.html 原型。' }));
    process.exit(0);
  }

  let outText = 'OK';
  if (textBlock.includes('"recommendedDesignSystem"')) {
    outText = JSON.stringify({
      title: 'Claude 本地工坊',
      tagline: '面向专注创作的纯本地原型工作区。',
      persona: '需要快速出稿的交互设计师',
      differentiator: '首屏聚焦单一任务画布，去除复杂导航。',
      recommendedDesignSystem: 'minimal',
      accentHint: '#181715'
    });
  }
  console.log(JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-4-6', content: [{ type: 'text', text: outText }] } }));
  console.log(JSON.stringify({ type: 'result', is_error: false, result: outText }));
  process.exit(0);
});
`
    );

    process.env.HIDESIGN_CODEX_BIN = fakeCodexBin;
    process.env.HIDESIGN_CLAUDE_BIN = fakeClaudeBin;
    clearLocalCliRuntimeCacheForTests();

    // 1. Entrypoint 1 — Local Codex streaming Agent + MCP tool call + image + env & approval isolation
    const codexEvents: AgentStreamEvent[] = [];
    const codexRes = await streamCloudDesignAgent(
      makeBlankProject('idea'),
      {
        projectId: 'proj-local-cli-test',
        stage: 'idea',
        prompt: '请根据截图优化产品简报',
        referenceImages: [{ id: 'img-1', name: 'ref.png', dataUrl: TINY_PNG_DATA_URL }],
        byok: { provider: 'local-codex', model: 'default', apiKey: '' },
      },
      (ev) => codexEvents.push(ev)
    );

    assert.equal(codexRes.project.name, '本地 Codex 项目');
    assert.equal(codexRes.project.productGraph.brief, '由本地 Codex CLI 通过 MCP 更新的产品简报');
    assert.equal(codexRes.agentBadge, 'HiDesign (Codex 本地)');
    assert.equal(codexRes.modelUsed, 'gpt-5.4');
    assert.equal(codexRes.reply.includes('[Stage: idea]'), false, 'stream prefix sanitizer must strip [Stage: idea]');
    assert.match(codexRes.reply, /先更新产品简报。\n\n已在右侧「想法」画布同步简报。/);

    // Verify UNIQUE tool_start / tool_done for update_product_graph (no duplicates!)
    const codexToolStarts = codexEvents.filter(
      (e) => e.type === 'tool_start' && e.step.name === 'update_product_graph'
    );
    const codexToolDones = codexEvents.filter(
      (e) => e.type === 'tool_done' && e.step.name === 'update_product_graph'
    );
    assert.equal(codexToolStarts.length, 1);
    assert.equal(codexToolDones.length, 1);
    assert.ok(codexEvents.some((e) => e.type === 'thinking_delta' && e.delta.includes('正在整理想法简报')));

    const codexCap = JSON.parse(await fs.readFile(captureFile, 'utf8'));
    assert.equal(codexCap.leakedEncryptionKey, false);
    assert.equal(codexCap.leakedOpenAiKey, false);
    assert.equal(codexCap.leakedNodeOptions, false);
    assert.equal(codexCap.hasLocalImage, true);
    assert.equal(codexCap.shellApprovalDecision?.decision, 'decline');
    assert.equal(codexCap.mcpElicitationAction?.action, 'accept');
    assert.equal(codexCap.mcpCallOk, true);
    // Temp cwd MUST have been deleted after run finished
    await assert.rejects(() => fs.stat(codexCap.cwd));

    // 2. Entrypoint 1 — Local Claude streaming Agent + MCP write_html + base64 image + strict isolation
    const claudeEvents: AgentStreamEvent[] = [];
    const claudeRes = await streamCloudDesignAgent(
      makeBlankProject('prototype'),
      {
        projectId: 'proj-local-cli-test',
        stage: 'prototype',
        prompt: '按截图帮我做一版原型',
        referenceImages: [{ id: 'img-2', name: 'ref.png', dataUrl: TINY_PNG_DATA_URL }],
        byok: { provider: 'local-claude', model: 'default', apiKey: '' },
      },
      (ev) => claudeEvents.push(ev)
    );

    assert.ok(claudeRes.project.files['index.html']?.includes('本地 Claude 原型'));
    assert.equal(claudeRes.agentBadge, 'HiDesign (Claude 本地)');
    assert.equal(claudeRes.modelUsed, 'claude-sonnet-4-6');
    assert.equal(
      claudeEvents.filter((e) => e.type === 'tool_start' && e.step.name === 'write_html').length,
      1
    );
    assert.equal(
      claudeEvents.filter((e) => e.type === 'tool_done' && e.step.name === 'write_html').length,
      1
    );

    const claudeCap = JSON.parse(await fs.readFile(claudeCaptureFile, 'utf8'));
    assert.equal(claudeCap.toolsVal, '');
    assert.equal(claudeCap.hasStrictMcp, true);
    assert.equal(claudeCap.hasSystemPromptFile, true);
    assert.equal(claudeCap.hasBase64Image, true);
    assert.equal(claudeCap.leakedEncryptionKey, false);
    assert.equal(claudeCap.leakedNodeOptions, false);
    assert.equal(claudeCap.mcpOk, true);
    await assert.rejects(() => fs.stat(claudeCap.cwd));

    // 3. Entrypoint 1 — Abort mid-stream kills child & cleans up temp dir
    const abortCtrl = new AbortController();
    const abortPromise = streamCloudDesignAgent(
      makeBlankProject('idea'),
      {
        projectId: 'proj-local-cli-test',
        stage: 'idea',
        prompt: 'HANG_FOR_ABORT',
        byok: { provider: 'local-codex', model: 'default', apiKey: '' },
      },
      (ev) => {
        if (ev.type === 'text_delta') {
          abortCtrl.abort();
        }
      },
      abortCtrl.signal
    );
    await assert.rejects(() => abortPromise, (err: unknown) => err instanceof Error && err.name === 'AbortError');

    // 4. Entrypoint 2 — testModelConnectivity (live text + 1x1 PNG vision probe + unauthenticated fast-fail)
    const connCodex = await testModelConnectivity({
      provider: 'local-codex',
      model: 'default',
      apiKey: '',
    });
    assert.equal(connCodex.ok, true);
    assert.equal(connCodex.visionSupported, true);
    assert.equal(connCodex.visionSource, 'probed');

    process.env.FAKE_CLAUDE_LOGGED_IN = '0';
    const connClaudeLoggedOut = await testModelConnectivity({
      provider: 'local-claude',
      model: 'sonnet',
      apiKey: '',
    });
    assert.equal(connClaudeLoggedOut.ok, false);
    assert.match(connClaudeLoggedOut.error || '', /尚未登录/);
    assert.match(connClaudeLoggedOut.hint || '', /claude auth login/);
    delete process.env.FAKE_CLAUDE_LOGGED_IN;

    // Claude synthetic auth error during Agent run surfaces actionable error (not assistant prose)
    process.env.FAKE_CLAUDE_AUTH_ERROR = '1';
    await assert.rejects(
      () =>
        streamCloudDesignAgent(
          makeBlankProject('idea'),
          {
            projectId: 'proj-local-cli-test',
            stage: 'idea',
            prompt: '测试鉴权失败',
            byok: { provider: 'local-claude', model: 'default', apiKey: '' },
          },
          () => {}
        ),
      /claude auth login/
    );
    delete process.env.FAKE_CLAUDE_AUTH_ERROR;

    // 5. Entrypoint 3 — shuffleSingleTensionCard via local-codex & local-claude
    const shuffledCodex = await shuffleSingleTensionCard({
      project: makeBlankProject('idea'),
      tensionId: 't-2',
      byok: { provider: 'local-codex', model: 'default', apiKey: '' },
    });
    assert.equal(shuffledCodex.id, 't-2');
    assert.equal(shuffledCodex.title, '本地极速流');

    const shuffledClaude = await shuffleSingleTensionCard({
      project: makeBlankProject('idea'),
      tensionId: 't-2',
      byok: { provider: 'local-claude', model: 'sonnet', apiKey: '' },
    });
    assert.equal(shuffledClaude.id, 't-2');
    assert.equal(shuffledClaude.title, 'Claude 本地工坊');

    // 6. Entrypoint 4 — createCustomDesignSystem vision palette extraction via local-codex
    const origCwd = process.cwd();
    const dsDataTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-ds-cli-'));
    const prevDataDir = process.env.HIDESIGN_DATA_DIR;
    try {
      process.env.HIDESIGN_DATA_DIR = dsDataTmp;
      const createdDs = await createCustomDesignSystem(
        {
          name: '本地视觉提取测试',
          description: '从参考图提取色板',
          accentColor: '#111111',
          referenceImageBase64: TINY_PNG_DATA_URL,
          byok: { provider: 'local-codex', model: 'default', apiKey: '' },
        },
        'ws-local-ds'
      );
      assert.equal(createdDs.swatch.bg, '#f7f5f0');
      assert.equal(createdDs.swatch.accent, '#0f766e');
      const execCap = JSON.parse(await fs.readFile(captureFile, 'utf8'));
      assert.equal(execCap.mode, 'exec');
      assert.equal(execCap.hasImageFile, true);
      assert.equal(execCap.leakedEncryptionKey, false);
    } finally {
      process.chdir(origCwd);
      if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
      else process.env.HIDESIGN_DATA_DIR = prevDataDir;
      await fs.rm(dsDataTmp, { recursive: true, force: true });
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete process.env.FAKE_CLAUDE_LOGGED_IN;
    delete process.env.FAKE_CLAUDE_AUTH_ERROR;
    clearLocalCliRuntimeCacheForTests();
    await fs.rm(shimDir, { recursive: true, force: true });
  }
});

test('Local CLI routes and frontend settings UI uphold gating, keyless switching, and craft contracts', async () => {
  const root = process.cwd();
  const [runtimesRoute, byokRoute, streamRoute, modalsSrc, appSrc, chatSrc, dsModalSrc] =
    await Promise.all([
      fs.readFile(path.join(root, 'apps/web/app/api/settings/local-runtimes/route.ts'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/app/api/settings/byok/route.ts'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/app/api/agent/stream/route.ts'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/src/components/StudioModals.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectChatPane.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/src/components/od/DesignSystemModals.tsx'), 'utf8'),
    ]);

  assert.match(runtimesRoute, /detectLocalCliRuntimes/);
  assert.match(runtimesRoute, /resolveRequestUser/);
  assert.match(byokRoute, /getLocalCliAccessPolicy/);
  assert.match(byokRoute, /isLocalCliProvider/);
  assert.match(streamRoute, /resolveModelRuntime/);
  assert.match(streamRoute, /getLocalCliAccessPolicy/);

  assert.match(modalsSrc, /\/api\/settings\/local-runtimes/);
  assert.match(modalsSrc, /data-model-mode-tab="local"/);
  assert.match(modalsSrc, /data-local-cli-option=\{cliProvider\}/);
  assert.equal(/\bSparkles\b/.test(modalsSrc), false);

  assert.match(appSrc, /isLocalCliProvider/);
  assert.match(appSrc, /formatModelDisplayLabel/);
  assert.match(chatSrc, /formatModelDisplayLabel/);
  assert.match(chatSrc, /isLocalCliProvider\(byok\.provider\)/);
  assert.match(modalsSrc, /hasSavedCloudKey/);
  assert.match(dsModalSrc, /isLocalCliProvider/);
});

test('Review hardening: CLI model validation, Codex TOML MCP suppression, bare binary lookup, MCP malformed JSON & post-abort guard, and vault cloud-key fallback', async () => {
  // 1. CLI model validation blocks flag injection & whitespace/control chars
  assert.equal(normalizeExplicitCliModel(''), undefined);
  assert.equal(normalizeExplicitCliModel('default'), undefined);
  assert.equal(normalizeExplicitCliModel('sonnet'), 'sonnet');
  assert.equal(normalizeExplicitCliModel('gpt-5.4'), 'gpt-5.4');
  for (const badModel of [
    '--dangerously-skip-permissions',
    '-c',
    'sonnet --evil',
    'foo\nbar',
    'model;rm -rf /',
  ]) {
    assert.throws(() => normalizeExplicitCliModel(badModel), /无效的本地 CLI 模型名称/);
  }

  // 2. Codex config.toml parser extracts all third-party MCP servers (excluding hidesign)
  const sampleToml = `
model = "gpt-5.4"

[mcp_servers]
inline_srv = { command = "node" }
hidesign = { url = "http://127.0.0.1:9999/mcp" }

[mcp_servers.node_repl]
command = "node"

[mcp_servers.node_repl.env]
FOO = "bar"

[mcp_servers.computer-use]
command = "cua"

[mcp_servers."my.dotted.srv"]
url = "https://example.com/mcp"

[mcp_servers.hidesign]
url = "http://127.0.0.1:1/mcp"
`;
  const parsedServers = parseCodexMcpServerNamesFromToml(sampleToml);
  assert.deepEqual(parsedServers.sort(), ['computer-use', 'inline_srv', 'my.dotted.srv', 'node_repl']);
  assert.equal(formatCodexMcpDisableOverride('node_repl'), 'mcp_servers.node_repl.enabled=false');
  assert.equal(formatCodexMcpDisableOverride('computer-use'), 'mcp_servers.computer-use.enabled=false');
  assert.equal(
    formatCodexMcpDisableOverride('my.dotted.srv'),
    'mcp_servers."my.dotted.srv".enabled=false'
  );

  // 3. Bare nonexistent override command must return null (not report installed=true)
  const missingBin = await resolveLocalCliBinary('local-codex', {
    PATH: '/usr/bin:/bin',
    HIDESIGN_CODEX_BIN: 'definitely-nonexistent-codex-binary-xyz',
  });
  assert.equal(missingBin, null);

  // 4. Local MCP server handles malformed non-object JSON without crashing & blocks post-abort tool execution
  const abortCtrl = new AbortController();
  let executedAfterAbort = 0;
  const mcp = await startLocalMcpServer(
    [
      {
        name: 'mutate_project',
        description: 'Test mutation',
        parameters: z.object({ val: z.string() }),
        execute: async () => {
          executedAfterAbort += 1;
          return { ok: true };
        },
      },
    ],
    { signal: abortCtrl.signal }
  );
  try {
    for (const rawBody of ['null', '123', '["batch"]', '"hello"']) {
      const res = await fetch(mcp.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mcp.token}`,
        },
        body: rawBody,
      });
      assert.equal(res.status, 400);
      const json = (await res.json()) as { error?: { code?: number } };
      assert.equal(json.error?.code, -32600);
    }

    abortCtrl.abort();
    const postAbortRes = await fetch(mcp.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mcp.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'mutate_project', arguments: { val: 'late' } },
      }),
    });
    const postAbortJson = (await postAbortRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    assert.equal(postAbortJson.result?.isError, true);
    assert.equal(executedAfterAbort, 0, 'aborted run must NEVER execute late MCP tool calls');
  } finally {
    await mcp.close();
  }

  // 5. Vault consistency: local-only vault rejects cloud save cleanly; mixed vault allows proxy-key test with custom baseUrl
  const origCwd = process.cwd();
  const tmpVaultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-vault-hardening-'));
  try {
    process.chdir(tmpVaultDir);
    const ws = 'ws-vault-hardening';
    await saveWorkspaceByokSecret(ws, {
      provider: 'local-codex',
      model: 'default',
      apiKey: '',
    });

    // Local-only vault should ask for API Key directly (NOT claim custom Base URL can reuse a key)
    await assert.rejects(
      () =>
        saveWorkspaceByokSecret(ws, {
          provider: 'openai',
          model: 'gpt-4o',
          apiKey: '',
          baseUrl: 'https://relay.example.com/v1',
        }),
      /^Error: 请填写 API Key 后再保存$/
    );

    // Add a cloud profile, then activate local-codex again
    await saveWorkspaceByokSecret(ws, {
      provider: 'deepseek',
      model: 'deepseek-flash',
      apiKey: 'sk-proxy-shared-1234',
      baseUrl: 'https://relay.example.com/v1',
    });
    await activateWorkspaceSavedModel(ws, 'local-codex::default');

    // Targeted lookup for a new cloud provider finds the saved cloud profile for proxy reuse...
    const savedForOpenAi = await getWorkspaceByokConfig(ws, {
      provider: 'openai',
      model: 'gpt-4o',
    });
    assert.equal(savedForOpenAi?.provider, 'deepseek');
    assert.equal(savedForOpenAi?.apiKey, 'sk-proxy-shared-1234');

    // ...still rejects without custom baseUrl (zero accidental key leakage)...
    const withoutBaseUrl = resolveEffectiveByokForTest(
      { provider: 'openai', model: 'gpt-4o', apiKey: '', baseUrl: '' },
      savedForOpenAi
    );
    assert.equal(withoutBaseUrl.ok, false);

    // ...and succeeds when caller explicitly provides a custom relay baseUrl!
    const withBaseUrl = resolveEffectiveByokForTest(
      {
        provider: 'openai',
        model: 'gpt-4o',
        apiKey: '',
        baseUrl: 'https://relay.example.com/v1',
      },
      savedForOpenAi
    );
    assert.equal(withBaseUrl.ok, true);
    if (withBaseUrl.ok) {
      assert.equal(withBaseUrl.config.apiKey, 'sk-proxy-shared-1234');
      assert.equal(withBaseUrl.config.baseUrl, 'https://relay.example.com/v1');
    }
  } finally {
    process.chdir(origCwd);
    await fs.rm(tmpVaultDir, { recursive: true, force: true });
  }
});

test('Review hardening: Codex feature & MCP suppression, schema-exact approvals, mid-stream crash propagation, MCP init failure, trailing stdout flush, and single-call vision fallback', async () => {
  const shimDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-hardening-shims-'));
  const fakeCodexHome = path.join(shimDir, 'codex-home');
  await fs.mkdir(fakeCodexHome, { recursive: true });
  await fs.writeFile(
    path.join(fakeCodexHome, 'config.toml'),
    '[mcp_servers.node_repl]\ncommand = "node"\n[mcp_servers.computer-use]\ncommand = "cua"\n',
    'utf8'
  );

  const prevEnv = {
    HIDESIGN_CODEX_BIN: process.env.HIDESIGN_CODEX_BIN,
    HIDESIGN_CLAUDE_BIN: process.env.HIDESIGN_CLAUDE_BIN,
    CODEX_HOME: process.env.CODEX_HOME,
    HIDESIGN_REQUIRE_AUTH: process.env.HIDESIGN_REQUIRE_AUTH,
    HIDESIGN_ENABLE_LOCAL_CLI: process.env.HIDESIGN_ENABLE_LOCAL_CLI,
  };

  try {
    delete process.env.HIDESIGN_REQUIRE_AUTH;
    delete process.env.HIDESIGN_ENABLE_LOCAL_CLI;
    process.env.CODEX_HOME = fakeCodexHome;

    const capturePath = path.join(shimDir, 'capture.json');

    const fakeCodex = await writeExecutableScript(
      shimDir,
      'hardened-codex',
      `
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.172.0-hardened'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }

if (args[0] === 'exec') {
  const mode = process.env.TEST_CODEX_EXEC_MODE || 'ok';
  if (mode === 'epipe-crash') {
    process.stderr.write('instant crash');
    process.exit(2);
  }
  let stdinText = '';
  process.stdin.on('data', d => stdinText += d);
  process.stdin.on('end', () => {
    const hasImg = args.includes('-i');
    if (mode === 'text-only-model' && hasImg) {
      console.log(JSON.stringify({ type: 'error', message: 'model does not support image input' }));
      process.exit(1);
    }
    if (mode === 'mid-crash') {
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'partial output' } }));
      process.stderr.write('fatal backend disconnect');
      process.exit(1);
    }
    if (mode === 'no-trailing-nl') {
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'NO_NL_OK' } }));
      process.exit(0);
    }
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'OK' } }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
    process.exit(0);
  });
  return;
}

if (args[0] === 'app-server') {
  let buf = '';
  const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
  let srvReqId = 900;
  const waiters = new Map();
  const ask = (method, params) => new Promise(resolve => {
    const id = srvReqId++;
    waiters.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
  let approvalPolicy = null;
  process.stdin.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && !msg.method && waiters.has(msg.id)) {
        const r = waiters.get(msg.id);
        waiters.delete(msg.id);
        r(msg.result);
        continue;
      }
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'test' } });
      } else if (msg.method === 'thread/start') {
        approvalPolicy = msg.params?.approvalPolicy;
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-h' }, model: 'gpt-5.4' } });
      } else if (msg.method === 'turn/start') {
        if (process.env.TEST_CODEX_FAST_ERROR === '1') {
          // Emit turn/start response AND non-retryable error in the SAME chunk before microtask assigns activeTurnId
          process.stdout.write(
            JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't-err' } } }) + '\\n' +
            JSON.stringify({ jsonrpc: '2.0', method: 'error', params: { willRetry: false, error: { message: 'Fast turn failure' } } }) + '\\n'
          );
          return;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't-1' } } });
        (async () => {
          const permRes = await ask('item/permissions/requestApproval', {});
          const legacyExecRes = await ask('execCommandApproval', { command: ['ls'] });
          const cmdRes = await ask('item/commandExecution/requestApproval', { command: 'ls' });
          fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
            args,
            approvalPolicy,
            permRes,
            legacyExecRes,
            cmdRes,
          }));
          send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: '完成隔离校验。' } });
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't-1', status: 'completed' } } });
        })();
      }
    }
  });
}
`
    );

    const fakeClaude = await writeExecutableScript(
      shimDir,
      'hardened-claude',
      `
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.317 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') { console.log('{"loggedIn":true,"authMethod":"oauth"}'); process.exit(0); }
const mode = process.env.TEST_CLAUDE_MODE || 'ok';
let s = '';
process.stdin.on('data', d => s += d);
process.stdin.on('end', () => {
  const settingIdx = args.indexOf('--setting-sources');
  if (settingIdx < 0 || args[settingIdx + 1] !== '') {
    process.stderr.write('missing --setting-sources ""');
    process.exit(1);
  }
  if (mode === 'mcp-failed-exit-0') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-6', mcp_servers: [{ name: 'hidesign', status: 'failed' }] }));
    console.log(JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'I cannot access tools.' }] } }));
    console.log(JSON.stringify({ type: 'result', is_error: false, result: 'I cannot access tools.' }));
    process.exit(0);
  }
  if (mode === 'mid-crash') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-6', mcp_servers: [{ name: 'hidesign', status: 'connected' }] }));
    console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '开始生成...' } } }));
    process.stderr.write('stream interrupted unexpectedly');
    process.exit(1);
  }
  if (mode === 'no-trailing-nl') {
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'CLAUDE_NO_NL' }));
    process.exit(0);
  }
  console.log(JSON.stringify({ type: 'result', is_error: false, result: 'OK' }));
  process.exit(0);
});
`
    );

    process.env.HIDESIGN_CODEX_BIN = fakeCodex;
    process.env.HIDESIGN_CLAUDE_BIN = fakeClaude;
    clearLocalCliRuntimeCacheForTests();

    // 1. Codex app-server passes hardened feature overrides, disables user MCP servers, uses untrusted approvalPolicy, and sends schema-exact denials
    const res = await streamCloudDesignAgent(
      makeBlankProject('idea'),
      {
        projectId: 'proj-local-cli-test',
        stage: 'idea',
        prompt: '校验隔离配置',
        byok: { provider: 'local-codex', model: 'default', apiKey: '' },
      },
      () => {}
    );
    assert.match(res.reply, /完成隔离校验/);
    const cap = JSON.parse(await fs.readFile(capturePath, 'utf8'));
    assert.equal(cap.approvalPolicy, 'untrusted');
    assert.ok(cap.args.includes('features.shell_tool=false'));
    assert.ok(cap.args.includes('features.unified_exec=false'));
    assert.ok(cap.args.includes('features.plugins=false'));
    assert.ok(cap.args.includes('features.hooks=false'));
    assert.ok(cap.args.includes('features.computer_use=false'));
    assert.ok(cap.args.includes('features.browser_use=false'));
    assert.ok(cap.args.includes('features.multi_agent=false'));
    assert.ok(cap.args.includes('mcp_servers.node_repl.enabled=false'));
    assert.ok(cap.args.includes('mcp_servers.computer-use.enabled=false'));
    assert.deepEqual(cap.permRes, { permissions: {} });
    assert.ok(cap.legacyExecRes?.decision?.denied?.rejection);
    assert.deepEqual(cap.cmdRes, { decision: 'decline' });

    // 2. Fast error before activeTurnId resolves settles immediately (no hang)
    process.env.TEST_CODEX_FAST_ERROR = '1';
    await assert.rejects(
      () =>
        streamCloudDesignAgent(
          makeBlankProject('idea'),
          {
            projectId: 'proj-local-cli-test',
            stage: 'idea',
            prompt: '触发快速错误',
            byok: { provider: 'local-codex', model: 'default', apiKey: '' },
          },
          () => {}
        ),
      /Fast turn failure/
    );
    delete process.env.TEST_CODEX_FAST_ERROR;

    // 3. Single-call connectivity test falls back cleanly to text-only when image rejected
    process.env.TEST_CODEX_EXEC_MODE = 'text-only-model';
    const textOnlyConn = await testModelConnectivity({
      provider: 'local-codex',
      model: 'default',
      apiKey: '',
    });
    assert.equal(textOnlyConn.ok, true);
    assert.equal(textOnlyConn.visionSupported, false);
    assert.equal(textOnlyConn.visionSource, 'probed');

    // 4. Codex exec mid-stream crash (partial output + non-zero exit without turn.completed) MUST throw
    process.env.TEST_CODEX_EXEC_MODE = 'mid-crash';
    await assert.rejects(
      () => generateLocalCliText({ provider: 'local-codex', prompt: 'hi' }),
      /fatal backend disconnect/
    );

    // 5. Codex exec instant exit (EPIPE risk) rejects cleanly without uncaught exception
    process.env.TEST_CODEX_EXEC_MODE = 'epipe-crash';
    await assert.rejects(
      () => generateLocalCliText({ provider: 'local-codex', prompt: 'x'.repeat(200_000) }),
      /instant crash|exited with code 2/
    );

    // 6. Codex exec trailing JSON line without newline is still parsed
    process.env.TEST_CODEX_EXEC_MODE = 'no-trailing-nl';
    const noNlCodex = await generateLocalCliText({ provider: 'local-codex', prompt: 'hi' });
    assert.equal(noNlCodex.text, 'NO_NL_OK');
    delete process.env.TEST_CODEX_EXEC_MODE;

    // 7. Claude MCP connection failure MUST fail even if Claude exits 0 with prose
    process.env.TEST_CLAUDE_MODE = 'mcp-failed-exit-0';
    await assert.rejects(
      () =>
        streamCloudDesignAgent(
          makeBlankProject('idea'),
          {
            projectId: 'proj-local-cli-test',
            stage: 'idea',
            prompt: '测试 MCP 失败',
            byok: { provider: 'local-claude', model: 'default', apiKey: '' },
          },
          () => {}
        ),
      /本地设计工具通道|MCP/
    );

    // 8. Claude mid-stream crash (partial text + exit 1 without result) MUST throw
    process.env.TEST_CLAUDE_MODE = 'mid-crash';
    await assert.rejects(
      () =>
        streamCloudDesignAgent(
          makeBlankProject('idea'),
          {
            projectId: 'proj-local-cli-test',
            stage: 'idea',
            prompt: '测试中途崩溃',
            byok: { provider: 'local-claude', model: 'default', apiKey: '' },
          },
          () => {}
        ),
      /stream interrupted unexpectedly/
    );

    // 9. Claude trailing JSON without newline is still parsed & --setting-sources "" verified
    process.env.TEST_CLAUDE_MODE = 'no-trailing-nl';
    const noNlClaude = await generateLocalCliText({ provider: 'local-claude', prompt: 'hi' });
    assert.equal(noNlClaude.text, 'CLAUDE_NO_NL');
    delete process.env.TEST_CLAUDE_MODE;
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete process.env.TEST_CODEX_EXEC_MODE;
    delete process.env.TEST_CODEX_FAST_ERROR;
    delete process.env.TEST_CLAUDE_MODE;
    clearLocalCliRuntimeCacheForTests();
    await fs.rm(shimDir, { recursive: true, force: true });
  }
});
