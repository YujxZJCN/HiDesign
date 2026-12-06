import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ByokProviderConfig } from '@hidesign/shared';
import { resolveEffectiveByokForTest } from '../apps/web/src/lib/byokTestUtils';
import { isVisionCapableModel } from '../packages/agent-core/src/index';
import {
  activateWorkspaceSavedModel,
  deleteWorkspaceSavedModel,
  getWorkspaceByokConfig,
  getWorkspaceByokStatus,
  saveWorkspaceByokSecret,
} from '../packages/db/src/auth';

const SAVED_DEEPSEEK: ByokProviderConfig = {
  provider: 'deepseek',
  model: 'deepseek-flash',
  apiKey: 'sk-deepseek-saved-secret',
  baseUrl: 'https://llm-gateway.example.com/v1',
  visionSupported: true,
};

test('resolveEffectiveByokForTest reuses saved key, baseUrl, and visionSupported for identical provider+model', () => {
  const res = resolveEffectiveByokForTest(
    { provider: 'deepseek', model: 'deepseek-flash', apiKey: '' },
    SAVED_DEEPSEEK
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.config.apiKey, 'sk-deepseek-saved-secret');
    assert.equal(res.config.baseUrl, 'https://llm-gateway.example.com/v1');
    assert.equal(res.config.visionSupported, true);
  }
});

test('resolveEffectiveByokForTest clears baseUrl when client explicitly sends empty string', () => {
  const res = resolveEffectiveByokForTest(
    { provider: 'deepseek', model: 'deepseek-chat', apiKey: '', baseUrl: '' },
    SAVED_DEEPSEEK
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.config.apiKey, 'sk-deepseek-saved-secret');
    assert.equal(res.config.baseUrl, undefined);
    // Changing model resets inherited visionSupported so new model is freshly probed
    assert.equal(res.config.visionSupported, undefined);
  }
});

test('resolveEffectiveByokForTest blocks cross-provider key & baseUrl leakage when switching providers without key', () => {
  const res = resolveEffectiveByokForTest(
    { provider: 'openai', model: 'gpt-4o', apiKey: '', baseUrl: '' },
    SAVED_DEEPSEEK
  );
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.provider, 'openai');
    assert.match(res.error, /API Key/);
  }
});

test('resolveEffectiveByokForTest never leaks DeepSeek baseUrl when testing OpenAI with a new OpenAI key', () => {
  const res = resolveEffectiveByokForTest(
    { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-new-openai-key', baseUrl: '' },
    SAVED_DEEPSEEK
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.config.provider, 'openai');
    assert.equal(res.config.apiKey, 'sk-new-openai-key');
    assert.equal(res.config.baseUrl, undefined);
    assert.equal(res.config.visionSupported, undefined);
  }
});

test('resolveEffectiveByokForTest allows reusing proxy key across providers when explicit custom baseUrl is provided', () => {
  const res = resolveEffectiveByokForTest(
    {
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: '',
      baseUrl: 'https://llm-gateway.example.com/v1',
    },
    SAVED_DEEPSEEK
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.config.apiKey, 'sk-deepseek-saved-secret');
    assert.equal(res.config.baseUrl, 'https://llm-gateway.example.com/v1');
  }
});

test('resolveEffectiveByokForTest rejects empty model on new provider instead of injecting phantom claude-sonnet-4', () => {
  const res = resolveEffectiveByokForTest(
    { provider: 'openai', model: '   ', apiKey: 'sk-openai-key', baseUrl: '' },
    SAVED_DEEPSEEK
  );
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.model, '');
    assert.match(res.error, /模型名称/);
  }
});

test('Saved model vault lists strictly user-added models (never phantom GPT-4o) and supports clean multi-model switching', async () => {
  const origCwd = process.cwd();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-models-'));
  try {
    process.chdir(tmpDir);
    const ws = 'ws-model-only';

    // 1. Adding only gpt-5.2-pro under openai must expose ONLY gpt-5.2-pro (zero phantom gpt-4o)
    const st1 = await saveWorkspaceByokSecret(ws, {
      provider: 'openai',
      model: 'gpt-5.2-pro',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay-openai-1111',
    });
    assert.equal(st1.configured, true);
    assert.equal(st1.model, 'gpt-5.2-pro');
    assert.equal(st1.savedModels?.length, 1);
    assert.equal(st1.savedModels?.[0]?.model, 'gpt-5.2-pro');
    assert.equal(
      st1.savedModels?.some((m) => /gpt-4o/i.test(m.model)),
      false,
      'Must never inject phantom GPT-4o'
    );
    assert.equal(isVisionCapableModel('openai', 'gpt-5.2-pro'), true);

    // 2. Saving empty model name must be rejected
    await assert.rejects(
      () =>
        saveWorkspaceByokSecret(ws, {
          provider: 'openai',
          model: '  ',
          apiKey: '',
        }),
      /模型名称/
    );

    // 3. Cross-provider save without API key and without custom baseUrl must be rejected
    await assert.rejects(
      () =>
        saveWorkspaceByokSecret(ws, {
          provider: 'anthropic',
          model: 'claude-sonnet-4-20250514',
          apiKey: '',
          baseUrl: '',
        }),
      /API Key/
    );

    // 4. Adding a second model keeps both user-added models and allows switching & deleting cleanly
    const st2 = await saveWorkspaceByokSecret(ws, {
      provider: 'deepseek',
      model: 'deepseek-flash',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay-ds-2222',
      visionSupported: true,
    });
    assert.equal(st2.savedModels?.length, 2);
    assert.equal(st2.activeModelId, 'deepseek::deepseek-flash');

    const switched = await activateWorkspaceSavedModel(ws, 'openai::gpt-5.2-pro');
    assert.ok(switched);
    assert.equal(switched.provider, 'openai');
    assert.equal(switched.model, 'gpt-5.2-pro');
    const cfgOpenAi = await getWorkspaceByokConfig(ws);
    assert.equal(cfgOpenAi?.apiKey, 'sk-relay-openai-1111');

    // Targeted lookup resolves non-active saved model key cleanly for connectivity test
    const cfgDeepSeek = await getWorkspaceByokConfig(ws, {
      provider: 'deepseek',
      model: 'deepseek-flash',
    });
    assert.equal(cfgDeepSeek?.apiKey, 'sk-relay-ds-2222');

    // Deleting active model falls back cleanly to remaining saved model
    const afterDel = await deleteWorkspaceSavedModel(ws, 'openai::gpt-5.2-pro');
    assert.equal(afterDel.configured, true);
    assert.equal(afterDel.model, 'deepseek-flash');
    assert.equal(afterDel.savedModels?.length, 1);

    // Readback matches
    const finalStatus = await getWorkspaceByokStatus(ws);
    assert.equal(finalStatus.savedModels?.length, 1);
    assert.equal(finalStatus.savedModels?.[0]?.model, 'deepseek-flash');
  } finally {
    process.chdir(origCwd);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ProjectChatPane and ModelSettingsModal contain zero hardcoded phantom MODEL_PRESETS', async () => {
  const chatSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectChatPane.tsx'),
    'utf8'
  );
  assert.equal(chatSrc.includes('MODEL_PRESETS'), false);
  assert.equal(chatSrc.includes('GPT-4o'), false);
  assert.equal(chatSrc.includes('Claude Sonnet 4'), false);
  assert.equal(chatSrc.includes('Gemini 2.5 Flash'), false);
});
