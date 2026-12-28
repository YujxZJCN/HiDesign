import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import {
  LOCAL_CLI_DEFAULT_MODEL,
  type ByokProviderConfig,
  type ByokVaultStatus,
} from '@hidesign/shared';
import { ModelSettingsModal } from '../apps/web/src/components/StudioModals';
import { I18nProvider } from '../apps/web/src/lib/i18n';

const CJK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;

function stripRawOptionValues(html: string): string {
  return html.replace(/<option\s+value="[^"]*"/gi, '<option');
}

function assertZeroLeakedCjk(label: string, html: string): void {
  const cleaned = stripRawOptionValues(html);
  const match = CJK_RE.exec(cleaned);
  assert.equal(
    match,
    null,
    `[${label}] leaked untranslated CJK "${match?.[0] || ''}" near: ${
      match ? cleaned.slice(Math.max(0, match.index - 40), match.index + 60) : ''
    }`
  );
}

function renderModal(
  locale: 'zh' | 'en',
  props: React.ComponentProps<typeof ModelSettingsModal>
): string {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: locale },
      React.createElement(ModelSettingsModal, props)
    )
  );
}

const noop = () => {};
const asyncNoop = async () => {};

test('ModelSettingsModal eliminates AI jargon, disambiguates duplicate model IDs across providers/gateways, and shows explicit Default & inline key hints', () => {
  const multiProviderVault: ByokVaultStatus = {
    configured: true,
    provider: 'openai',
    model: 'gpt-5.4',
    baseUrl: 'https://llm-gateway.example.com/v1',
    keyPreview: 'sk-demo•••0001',
    visionOverride: true,
    visionSupported: true,
    activeModelId: 'openai::gpt-5.4',
    fastModelId: 'openai::deepseek-flash',
    flagshipModelId: 'openai::gpt-5.2-pro',
    autoFailoverEnabled: true,
    savedModels: [
      {
        id: 'openai::gpt-5.4',
        provider: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'https://llm-gateway.example.com/v1',
        keyPreview: 'sk-demo•••0001',
        visionOverride: true,
        visionSupported: true,
        updatedAt: '2026-12-28T07:50:00.000Z',
      },
      {
        id: 'openai::gpt-5.2-pro',
        provider: 'openai',
        model: 'gpt-5.2-pro',
        baseUrl: 'https://llm-gateway.example.com/v1',
        keyPreview: 'sk-demo•••0001',
        visionSupported: true,
        updatedAt: '2026-12-28T07:49:00.000Z',
      },
      {
        id: 'openai::deepseek-flash',
        provider: 'openai',
        model: 'deepseek-flash',
        baseUrl: 'https://llm-gateway.example.com/v1',
        keyPreview: 'sk-demo•••0001',
        visionSupported: false,
        updatedAt: '2026-12-28T07:48:00.000Z',
      },
      {
        id: 'local-codex::gpt-5.2-pro',
        provider: 'local-codex',
        model: 'gpt-5.2-pro',
        keyPreview: '本地 CLI 授权',
        visionSupported: true,
        updatedAt: '2026-12-28T07:47:00.000Z',
      },
      {
        id: 'local-codex::gpt-5-codex',
        provider: 'local-codex',
        model: 'gpt-5-codex',
        keyPreview: '本地 CLI 授权',
        visionSupported: true,
        updatedAt: '2026-12-28T07:46:00.000Z',
      },
    ],
  };

  const activeConfig: ByokProviderConfig = {
    provider: 'openai',
    model: 'gpt-5.4',
    baseUrl: 'https://llm-gateway.example.com/v1',
    apiKey: '',
    visionSupported: true,
  };

  const zhHtml = renderModal('zh', {
    open: true,
    config: activeConfig,
    vaultStatus: multiProviderVault,
    usage: {
      workspaceId: 'ws-1',
      windowDate: '2026-12-28',
      agentRuns: 0,
      estimatedTokens: 0,
      dailyRunLimit: null,
      remainingRuns: null,
    },
    canManageVault: true,
    onSaveVault: asyncNoop,
    onSelectSavedModel: asyncNoop,
    onDeleteSavedModel: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });

  // 1. Old confusing / AI-flavored phrases are completely gone
  for (const bannedPhrase of [
    '已加密托管',
    '多模型智能路由与容灾',
    '自动匹配分级',
    '429/5xx 容灾',
    '多模态识图',
    '问答 / 方向洗牌（快模型）',
    '原型编码 / 审查（旗舰模型）',
    '跟随当前主模型',
  ]) {
    assert.equal(
      zhHtml.includes(bannedPhrase),
      false,
      `Expected old jargon "${bannedPhrase}" to be removed from ModelSettingsModal`
    );
  }

  // 2. Clear human hierarchy, explicit Default badge, inline key guidance, and disambiguated routing options
  assert.ok(zhHtml.includes('已配置模型 (5)'));
  assert.ok(zhHtml.includes('>默认<'));
  assert.ok(zhHtml.includes('按任务分配模型'));
  assert.ok(zhHtml.includes('日常问答 / 换方向'));
  assert.ok(zhHtml.includes('草图 / 原型生成 / 走查'));
  assert.ok(zhHtml.includes('异常自动切备用'));
  assert.ok(zhHtml.includes('当前模型参数'));
  assert.ok(zhHtml.includes('sk-demo•••0001'));
  assert.ok(zhHtml.includes('，不改可留空'));
  assert.ok(zhHtml.includes('直连官方可留空'));
  assert.ok(zhHtml.includes('图片输入'));
  assert.ok(zhHtml.includes('测试连接'));

  // Disambiguates colliding `gpt-5.2-pro` across OpenAI vs Codex Local in task routing options
  assert.ok(zhHtml.includes('gpt-5.2-pro · OpenAI'));
  assert.ok(zhHtml.includes('gpt-5.2-pro · Codex 本地'));

  // 3. Full English parity with zero leaked CJK
  const enHtml = renderModal('en', {
    open: true,
    config: activeConfig,
    vaultStatus: multiProviderVault,
    usage: {
      workspaceId: 'ws-1',
      windowDate: '2026-12-28',
      agentRuns: 0,
      estimatedTokens: 0,
      dailyRunLimit: null,
      remainingRuns: null,
    },
    canManageVault: true,
    onSaveVault: asyncNoop,
    onSelectSavedModel: asyncNoop,
    onDeleteSavedModel: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('5-model multi-provider EN', enHtml);
  assert.ok(enHtml.includes('Configured Models (5)'));
  assert.ok(enHtml.includes('Assign Models by Task'));
  assert.ok(enHtml.includes('gpt-5.2-pro · OpenAI'));
  assert.ok(enHtml.includes('gpt-5.2-pro · Codex Local'));
  assert.ok(enHtml.includes('Model Parameters'));
  assert.ok(enHtml.includes('Image Input'));
});

test('ModelSettingsModal covers 0-model onboarding, gateway collision suffixes, unsaved new-model header, and read-only empty/configured states with zero EN CJK leaks', () => {
  // 1. Fresh 0-model workspace
  for (const locale of ['zh', 'en'] as const) {
    const freshHtml = renderModal(locale, {
      open: true,
      config: { provider: 'openrouter', model: '', apiKey: '' },
      vaultStatus: { configured: false },
      usage: null,
      canManageVault: true,
      onSaveVault: asyncNoop,
      onClearVault: asyncNoop,
      onClose: noop,
    });
    if (locale === 'zh') {
      assert.ok(freshHtml.includes('添加第一个模型'));
      assert.equal(freshHtml.includes('已配置模型'), false);
    } else {
      assertZeroLeakedCjk('0-model fresh EN', freshHtml);
      assert.ok(freshHtml.includes('Add Your First Model'));
    }
  }

  // 2. Same provider + model across two gateways (Official vs Custom Relay) + modified draft model ID
  const gatewayCollisionVault: ByokVaultStatus = {
    configured: true,
    provider: 'openai',
    model: 'gpt-4o',
    keyPreview: 'sk-offi•••1111',
    activeModelId: 'openai::gpt-4o',
    savedModels: [
      {
        id: 'openai::gpt-4o',
        provider: 'openai',
        model: 'gpt-4o',
        keyPreview: 'sk-offi•••1111',
        updatedAt: '2026-12-28T07:50:00.000Z',
      },
      {
        id: 'openai::gpt-4o::relay123',
        provider: 'openai',
        model: 'gpt-4o',
        baseUrl: 'https://relay.example.com/v1',
        keyPreview: 'sk-rela•••2222',
        updatedAt: '2026-12-28T07:49:00.000Z',
      },
    ],
  };

  // Viewing a modified draft (`anthropic` with relay Base URL -> cross-provider relay key reuse + `将新增为独立模型`)
  const crossProviderDraft: ByokProviderConfig = {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    baseUrl: 'https://custom-gateway.example.com/v1',
    apiKey: '',
  };
  const crossZh = renderModal('zh', {
    open: true,
    config: crossProviderDraft,
    vaultStatus: gatewayCollisionVault,
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(crossZh.includes('gpt-4o (官方直连) · OpenAI'));
  assert.ok(crossZh.includes('gpt-4o (relay.example.com) · OpenAI'));
  assert.ok(crossZh.includes('将新增为独立模型'));
  assert.ok(crossZh.includes('留空可复用已存中转密钥'));

  const crossEn = renderModal('en', {
    open: true,
    config: crossProviderDraft,
    vaultStatus: gatewayCollisionVault,
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('gateway collision EN', crossEn);
  assert.ok(crossEn.includes('gpt-4o (Official) · OpenAI'));
  assert.ok(crossEn.includes('gpt-4o (relay.example.com) · OpenAI'));
  assert.ok(crossEn.includes('Saving as New Model'));
  assert.ok(crossEn.includes('Leave blank to reuse relay key'));

  // 2b. Cross-provider official API without custom Base URL requires new provider key
  const crossOfficialDraft: ByokProviderConfig = {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    baseUrl: '',
    apiKey: '',
  };
  const crossOfficialZh = renderModal('zh', {
    open: true,
    config: crossOfficialDraft,
    vaultStatus: gatewayCollisionVault,
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(crossOfficialZh.includes('新供应商需填写密钥'));

  const crossOfficialEn = renderModal('en', {
    open: true,
    config: crossOfficialDraft,
    vaultStatus: gatewayCollisionVault,
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('cross-provider official EN', crossOfficialEn);
  assert.ok(crossOfficialEn.includes('Enter key for this provider'));

  // 2c. Single saved model hides multi-model task routing & click-to-default hint, and Local CLI tab renders zero CJK leaks in EN
  const singleLocalVault: ByokVaultStatus = {
    configured: true,
    provider: 'local-codex',
    model: LOCAL_CLI_DEFAULT_MODEL,
    keyPreview: '本地 CLI 授权',
    activeModelId: `local-codex::${LOCAL_CLI_DEFAULT_MODEL}`,
    savedModels: [
      {
        id: `local-codex::${LOCAL_CLI_DEFAULT_MODEL}`,
        provider: 'local-codex',
        model: LOCAL_CLI_DEFAULT_MODEL,
        keyPreview: '本地 CLI 授权',
        visionSupported: true,
        updatedAt: '2026-12-28T07:50:00.000Z',
      },
    ],
  };
  const singleLocalZh = renderModal('zh', {
    open: true,
    config: { provider: 'local-codex', model: LOCAL_CLI_DEFAULT_MODEL, apiKey: '' },
    vaultStatus: singleLocalVault,
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(singleLocalZh.includes('已配置模型 (1)'));
  assert.equal(singleLocalZh.includes('点击设为默认'), false);
  assert.equal(singleLocalZh.includes('按任务分配模型'), false);
  assert.ok(singleLocalZh.includes('清除配置'));
  assert.ok(singleLocalZh.includes('选择本机工具'));
  assert.ok(singleLocalZh.includes('本机授权'));
  assert.ok(singleLocalZh.includes('CLI 默认'));

  const singleLocalEn = renderModal('en', {
    open: true,
    config: { provider: 'local-codex', model: LOCAL_CLI_DEFAULT_MODEL, apiKey: '' },
    vaultStatus: singleLocalVault,
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('1-model Local CLI EN', singleLocalEn);
  assert.ok(singleLocalEn.includes('Configured Models (1)'));
  assert.equal(singleLocalEn.includes('Assign Models by Task'), false);
  assert.ok(singleLocalEn.includes('Clear Config'));
  assert.ok(singleLocalEn.includes('Local CLI Tool'));
  assert.ok(singleLocalEn.includes('CLI Default'));

  // 3. Read-only member on unconfigured workspace
  const readOnlyEmptyZh = renderModal('zh', {
    open: true,
    config: { provider: 'openrouter', model: '', apiKey: '' },
    vaultStatus: { configured: false },
    usage: null,
    canManageVault: false,
    userRoleLabel: '查看者',
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(readOnlyEmptyZh.includes('data-vault-readonly-notice="true"'));
  assert.ok(readOnlyEmptyZh.includes('当前工作区尚未配置模型'));
  assert.equal(readOnlyEmptyZh.includes('保存配置'), false);

  const readOnlyEmptyEn = renderModal('en', {
    open: true,
    config: { provider: 'openrouter', model: '', apiKey: '' },
    vaultStatus: { configured: false },
    usage: null,
    canManageVault: false,
    userRoleLabel: '查看者',
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('read-only empty EN', readOnlyEmptyEn);
  assert.ok(readOnlyEmptyEn.includes('No models are configured in this workspace yet.'));
});
