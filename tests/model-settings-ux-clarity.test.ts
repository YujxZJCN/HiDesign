import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import { formatModelErrorForUser } from '@hidesign/agent-core';
import {
  buildVaultStatusFromEntry,
  computeNextVaultEntryOnDeleteModel,
  computeNextVaultEntryOnSave,
  computeNextVaultEntryOnUpdateRouting,
  resolveByokConfigFromEntry,
} from '@hidesign/db';
import {
  evaluateStageWorkflow,
  formatActiveModelTriggerLabel,
  formatModelRoutingTooltipSummary,
  formatSavedModelOptionLabel,
  LOCAL_CLI_DEFAULT_MODEL,
  type AuthUser,
  type ByokProviderConfig,
  type ByokVaultStatus,
  type ProjectRecord,
} from '@hidesign/shared';
import {
  ensureEnglishExactCatalogLoaded,
  translateUiText,
  UI_LOCALE_COOKIE_NAME,
} from '@hidesign/shared/i18n';
import { ModelSettingsModal } from '../apps/web/src/components/StudioModals';
import { ProjectChatPane } from '../apps/web/src/components/od/ProjectChatPane';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome';
import { checkRequestByokPermission, checkWorkspacePermission } from '../apps/web/src/lib/authz';
import { resolveEffectiveByokForTest } from '../apps/web/src/lib/byokTestUtils';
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

  // 2. Hub view cleanly separates Configured Models & Task Routing from the Add/Edit editor form
  assert.ok(zhHtml.includes('已配置模型 (5)'));
  assert.ok(zhHtml.includes('data-open-add-model="true"'));
  assert.ok(zhHtml.includes('+ 新增模型'));
  assert.ok(zhHtml.includes('>默认<'));
  assert.ok(zhHtml.includes('>编辑<'));
  assert.ok(zhHtml.includes('按任务分配模型'));
  assert.ok(zhHtml.includes('日常问答 / 换方向'));
  assert.ok(zhHtml.includes('草图 / 原型生成 / 走查'));
  assert.ok(zhHtml.includes('异常自动切备用'));
  // Hub must NOT cram the inline model editor form onto the list screen
  assert.equal(zhHtml.includes('data-hidesign-model-editor-dialog'), false);
  assert.equal(zhHtml.includes('测试连接'), false);
  assert.equal(zhHtml.includes('直连官方可留空'), false);

  // Disambiguates colliding `gpt-5.2-pro` across OpenAI vs Codex Local in task routing options
  assert.ok(zhHtml.includes('gpt-5.2-pro · OpenAI'));
  assert.ok(zhHtml.includes('gpt-5.2-pro · Codex 本地'));

  // 2b. Dedicated Child Editor Popup Dialog renders clean form, inline key hints, and image input options
  const zhEditHtml = renderModal('zh', {
    open: true,
    config: activeConfig,
    vaultStatus: multiProviderVault,
    initialEditorTarget: { mode: 'edit', modelId: 'openai::gpt-5.4' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(zhEditHtml.includes('data-hidesign-model-editor-dialog="edit"'));
  assert.ok(zhEditHtml.includes('编辑模型'));
  assert.ok(zhEditHtml.includes('sk-demo•••0001'));
  assert.ok(zhEditHtml.includes('，不改可留空'));
  assert.ok(zhEditHtml.includes('直连官方可留空'));
  assert.ok(zhEditHtml.includes('图片输入'));
  assert.ok(zhEditHtml.includes('测试连接'));
  assert.ok(zhEditHtml.includes('保存修改'));

  // 3. Full English parity with zero leaked CJK across both Hub and Child Editor Dialog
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
  assertZeroLeakedCjk('5-model multi-provider Hub EN', enHtml);
  assert.ok(enHtml.includes('Configured Models (5)'));
  assert.ok(enHtml.includes('+ Add Model'));
  assert.ok(enHtml.includes('>Edit<'));
  assert.ok(enHtml.includes('Assign Models by Task'));
  assert.ok(enHtml.includes('gpt-5.2-pro · OpenAI'));
  assert.ok(enHtml.includes('gpt-5.2-pro · Codex Local'));
  assert.equal(enHtml.includes('Test Connection'), false);

  const enEditHtml = renderModal('en', {
    open: true,
    config: activeConfig,
    vaultStatus: multiProviderVault,
    initialEditorTarget: { mode: 'edit', modelId: 'openai::gpt-5.4' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('5-model multi-provider Edit Dialog EN', enEditHtml);
  assert.ok(enEditHtml.includes('Edit Model'));
  assert.ok(enEditHtml.includes('Image Input'));
  assert.ok(enEditHtml.includes('Test Connection'));
  assert.ok(enEditHtml.includes('Save Changes'));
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

  // Add-Model popup dialog (`anthropic` with relay Base URL -> cross-provider relay key reuse + `新增模型` + `保存后设为默认模型`)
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
    initialEditorTarget: { mode: 'add' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(crossZh.includes('gpt-4o (官方直连) · OpenAI'));
  assert.ok(crossZh.includes('gpt-4o (relay.example.com) · OpenAI'));
  assert.ok(crossZh.includes('data-hidesign-model-editor-dialog="add"'));
  assert.ok(crossZh.includes('新增模型'));
  assert.ok(crossZh.includes('留空可复用已存中转密钥'));
  assert.ok(crossZh.includes('保存后设为默认模型'));
  assert.ok(crossZh.includes('添加模型'));

  const crossEn = renderModal('en', {
    open: true,
    config: crossProviderDraft,
    vaultStatus: gatewayCollisionVault,
    initialEditorTarget: { mode: 'add' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('gateway collision Add Dialog EN', crossEn);
  assert.ok(crossEn.includes('gpt-4o (Official) · OpenAI'));
  assert.ok(crossEn.includes('gpt-4o (relay.example.com) · OpenAI'));
  assert.ok(crossEn.includes('Add New Model'));
  assert.ok(crossEn.includes('Leave blank to reuse relay key'));
  assert.ok(crossEn.includes('Set as default model after saving'));
  assert.ok(crossEn.includes('>Add Model<'));

  // 2b. Cross-provider official API without custom Base URL requires new provider key inside Add Dialog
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
    initialEditorTarget: { mode: 'add' },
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
    initialEditorTarget: { mode: 'add' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('cross-provider official EN', crossOfficialEn);
  assert.ok(crossOfficialEn.includes('Enter key for this provider'));

  // 2c. Single saved model hides multi-model task routing & click-to-default hint in Hub, and Local CLI Edit Dialog renders zero CJK leaks in EN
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
    initialEditorTarget: { mode: 'edit', modelId: `local-codex::${LOCAL_CLI_DEFAULT_MODEL}` },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(singleLocalZh.includes('已配置模型 (1)'));
  assert.equal(singleLocalZh.includes('点击切换默认'), false);
  assert.equal(singleLocalZh.includes('按任务分配模型'), false);
  assert.ok(singleLocalZh.includes('清除配置'));
  assert.ok(singleLocalZh.includes('选择本机工具'));
  assert.ok(singleLocalZh.includes('本机授权'));
  assert.ok(singleLocalZh.includes('CLI 默认'));

  const singleLocalEn = renderModal('en', {
    open: true,
    config: { provider: 'local-codex', model: LOCAL_CLI_DEFAULT_MODEL, apiKey: '' },
    vaultStatus: singleLocalVault,
    initialEditorTarget: { mode: 'edit', modelId: `local-codex::${LOCAL_CLI_DEFAULT_MODEL}` },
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

test('Review hardening: pill & remove tooltips never leak raw "default" sentinel, Section 3 header disambiguates gateway & cross-provider collisions, and image-input hints avoid legacy jargon', async () => {
  await ensureEnglishExactCatalogLoaded();

  const collisionVault: ByokVaultStatus = {
    configured: true,
    provider: 'openai',
    model: 'gpt-4o',
    baseUrl: 'https://relay.example.com/v1',
    keyPreview: 'sk-rela•••2222',
    activeModelId: 'openai::gpt-4o::relay123',
    savedModels: [
      {
        id: 'openai::gpt-4o::relay123',
        provider: 'openai',
        model: 'gpt-4o',
        baseUrl: 'https://relay.example.com/v1',
        keyPreview: 'sk-rela•••2222',
        visionSupported: true,
        updatedAt: '2026-12-28T08:10:00.000Z',
      },
      {
        id: 'openai::gpt-4o',
        provider: 'openai',
        model: 'gpt-4o',
        keyPreview: 'sk-offi•••1111',
        visionSupported: true,
        updatedAt: '2026-12-28T08:09:00.000Z',
      },
      {
        id: `local-codex::${LOCAL_CLI_DEFAULT_MODEL}`,
        provider: 'local-codex',
        model: LOCAL_CLI_DEFAULT_MODEL,
        keyPreview: '本地 CLI 授权',
        visionSupported: true,
        updatedAt: '2026-12-28T08:08:00.000Z',
      },
      {
        id: `local-claude::${LOCAL_CLI_DEFAULT_MODEL}`,
        provider: 'local-claude',
        model: LOCAL_CLI_DEFAULT_MODEL,
        keyPreview: '本地 CLI 授权',
        visionSupported: true,
        updatedAt: '2026-12-28T08:07:00.000Z',
      },
      {
        id: 'openai::gpt-5.2-pro',
        provider: 'openai',
        model: 'gpt-5.2-pro',
        keyPreview: 'sk-offi•••1111',
        visionSupported: true,
        updatedAt: '2026-12-28T08:06:00.000Z',
      },
      {
        id: 'local-codex::gpt-5.2-pro',
        provider: 'local-codex',
        model: 'gpt-5.2-pro',
        keyPreview: '本地 CLI 授权',
        visionSupported: true,
        updatedAt: '2026-12-28T08:05:00.000Z',
      },
    ],
  };

  // 1. Active gateway-colliding model disambiguates Section 3 header + pill/remove titles in ZH & EN
  const activeGatewayCfg: ByokProviderConfig = {
    provider: 'openai',
    model: 'gpt-4o',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: '',
    visionSupported: true,
  };
  const zhGatewayHtml = renderModal('zh', {
    open: true,
    config: activeGatewayCfg,
    vaultStatus: collisionVault,
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onSelectSavedModel: asyncNoop,
    onDeleteSavedModel: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.equal(zhGatewayHtml.includes('移除 default'), false);
  assert.ok(zhGatewayHtml.includes('title="移除 CLI 默认 · Codex 本地"'));
  assert.ok(zhGatewayHtml.includes('title="移除 CLI 默认 · Claude 本地"'));
  assert.ok(zhGatewayHtml.includes('title="移除 gpt-4o (relay.example.com) · OpenAI"'));
  assert.ok(zhGatewayHtml.includes('title="移除 gpt-4o (官方直连) · OpenAI"'));
  assert.ok(zhGatewayHtml.includes('>gpt-4o (relay.example.com)<'));

  const enGatewayHtml = renderModal('en', {
    open: true,
    config: activeGatewayCfg,
    vaultStatus: collisionVault,
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onSelectSavedModel: asyncNoop,
    onDeleteSavedModel: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('collision hardening EN', enGatewayHtml);
  assert.equal(enGatewayHtml.includes('Remove default'), false);
  assert.ok(enGatewayHtml.includes('title="Remove CLI Default · Codex Local"'));
  assert.ok(enGatewayHtml.includes('title="Remove CLI Default · Claude Local"'));
  assert.ok(enGatewayHtml.includes('title="Remove gpt-4o (relay.example.com) · OpenAI"'));
  assert.ok(enGatewayHtml.includes('title="Remove gpt-4o (Official) · OpenAI"'));
  assert.ok(enGatewayHtml.includes('>gpt-4o (relay.example.com)<'));

  // 2. Cross-provider same model ID (`gpt-5.2-pro` across OpenAI & Codex Local) disambiguates Section 3 header
  const crossProviderCfg: ByokProviderConfig = {
    provider: 'local-codex',
    model: 'gpt-5.2-pro',
    apiKey: '',
  };
  const crossProviderEnHtml = renderModal('en', {
    open: true,
    config: crossProviderCfg,
    vaultStatus: {
      ...collisionVault,
      provider: 'local-codex',
      model: 'gpt-5.2-pro',
      baseUrl: undefined,
      activeModelId: 'local-codex::gpt-5.2-pro',
    },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onSelectSavedModel: asyncNoop,
    onDeleteSavedModel: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('cross-provider header EN', crossProviderEnHtml);
  assert.ok(crossProviderEnHtml.includes('>gpt-5.2-pro · Codex Local<'));

  // 3. Image-input diagnostic hint aligns with renamed "图片输入" terminology and translates cleanly
  const imgDiag = formatModelErrorForUser(
    new Error('This endpoint does not support image content_type'),
    'openai',
    'deepseek-flash'
  );
  assert.equal(imgDiag.hint?.includes('多模态识图'), false);
  assert.ok(imgDiag.hint?.includes('支持图片输入'));
  const translatedHint = translateUiText(imgDiag.hint || '', 'en');
  assert.equal(CJK_RE.test(translatedHint), false);
  assert.ok(translatedHint.includes('Model Settings'));
});

test('Entry-point model triggers, non-default saved draft states, and routing/test diagnostics eliminate remaining ambiguity & jargon in ZH/EN', async () => {
  await ensureEnglishExactCatalogLoaded();

  const savedList = [
    {
      id: 'openai::gpt-5.4',
      provider: 'openai' as const,
      model: 'gpt-5.4',
      baseUrl: 'https://relay.example.com/v1',
      keyPreview: 'sk-demo•••0001',
      visionOverride: true,
      visionSupported: true,
      updatedAt: '2026-12-28T09:00:00.000Z',
    },
    {
      id: 'openai::gpt-5.2-pro',
      provider: 'openai' as const,
      model: 'gpt-5.2-pro',
      baseUrl: 'https://relay.example.com/v1',
      keyPreview: 'sk-demo•••0001',
      visionSupported: true,
      updatedAt: '2026-12-28T08:59:00.000Z',
    },
    {
      id: 'local-codex::gpt-5.2-pro',
      provider: 'local-codex' as const,
      model: 'gpt-5.2-pro',
      keyPreview: '本地 CLI 授权',
      visionSupported: true,
      updatedAt: '2026-12-28T08:58:00.000Z',
    },
    {
      id: 'local-codex::gpt-5-codex',
      provider: 'local-codex' as const,
      model: 'gpt-5-codex',
      keyPreview: '本地 CLI 授权',
      visionSupported: true,
      updatedAt: '2026-12-28T08:57:00.000Z',
    },
    {
      id: 'openai::gpt-4o',
      provider: 'openai' as const,
      model: 'gpt-4o',
      keyPreview: 'sk-offi•••1111',
      visionSupported: true,
      updatedAt: '2026-12-28T08:56:00.000Z',
    },
    {
      id: 'openai::gpt-4o::relay',
      provider: 'openai' as const,
      model: 'gpt-4o',
      baseUrl: 'https://relay.example.com/v1',
      keyPreview: 'sk-demo•••0001',
      visionSupported: true,
      updatedAt: '2026-12-28T08:55:00.000Z',
    },
  ];

  // 1. Entry-point trigger & tooltip labels disambiguate colliding models and show real model ID instead of bare provider
  assert.equal(formatActiveModelTriggerLabel(savedList[0], savedList, 'zh'), 'gpt-5.4');
  assert.equal(
    formatSavedModelOptionLabel(savedList[0], savedList, 'zh'),
    'gpt-5.4 · OpenAI'
  );
  assert.equal(
    formatActiveModelTriggerLabel(savedList[1], savedList, 'zh'),
    'gpt-5.2-pro · OpenAI'
  );
  assert.equal(
    formatActiveModelTriggerLabel(savedList[2], savedList, 'zh'),
    'gpt-5.2-pro · Codex 本地'
  );
  assert.equal(
    formatActiveModelTriggerLabel(savedList[2], savedList, 'en'),
    'gpt-5.2-pro · Codex Local'
  );
  assert.equal(
    formatActiveModelTriggerLabel(savedList[4], savedList, 'zh'),
    'gpt-4o (官方直连)'
  );
  assert.equal(formatActiveModelTriggerLabel(savedList[4], savedList, 'en'), 'gpt-4o (Official)');

  // WorkspaceChrome renders modelLabel in button and full model+provider in tooltip with zero EN CJK leak
  const chromeZh = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(WorkspaceChrome, {
        activeView: 'home',
        activeProjectId: null,
        openProjectIds: [],
        projects: [],
        railOpen: true,
        isLiveModel: true,
        modelLabel: formatActiveModelTriggerLabel(savedList[0], savedList, 'zh'),
        modelTooltip: formatSavedModelOptionLabel(savedList[0], savedList, 'zh'),
        onToggleRail: noop,
        onGoHome: noop,
        onSelectProjectTab: noop,
        onCloseProjectTab: noop,
        onOpenNewProject: noop,
        onOpenCommandPalette: noop,
        onOpenModelSettings: noop,
      })
    )
  );
  assert.ok(chromeZh.includes('>gpt-5.4<'));
  assert.ok(chromeZh.includes('title="当前模型：gpt-5.4 · OpenAI"'));

  const chromeEn = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(WorkspaceChrome, {
        activeView: 'home',
        activeProjectId: null,
        openProjectIds: [],
        projects: [],
        railOpen: true,
        isLiveModel: true,
        modelLabel: formatActiveModelTriggerLabel(savedList[4], savedList, 'en'),
        modelTooltip: formatSavedModelOptionLabel(savedList[4], savedList, 'en'),
        onToggleRail: noop,
        onGoHome: noop,
        onSelectProjectTab: noop,
        onCloseProjectTab: noop,
        onOpenNewProject: noop,
        onOpenCommandPalette: noop,
        onOpenModelSettings: noop,
      })
    )
  );
  const chromeEnWithoutLangToggle = chromeEn.replace(
    /<button[^>]*data-hidesign-lang-switcher="true"[\s\S]*?<\/button>/g,
    ''
  );
  assertZeroLeakedCjk('WorkspaceChrome model trigger EN', chromeEnWithoutLangToggle);
  assert.ok(chromeEn.includes('>gpt-4o (Official)<'));
  assert.ok(chromeEn.includes('title="Active model: gpt-4o (Official) · OpenAI"'));

  // Dynamic toast / tooltip runtime translations for `(官方直连)` never leak CJK
  assert.equal(
    translateUiText('当前模型：gpt-4o (官方直连) · OpenAI', 'en'),
    'Active model: gpt-4o (Official) · OpenAI'
  );
  assert.equal(
    translateUiText('已切换模型：gpt-4o (官方直连) · OpenAI', 'en'),
    'Switched model: gpt-4o (Official) · OpenAI'
  );

  const vaultWithCloudDefault: ByokVaultStatus = {
    configured: true,
    provider: 'openai',
    model: 'gpt-5.4',
    baseUrl: 'https://relay.example.com/v1',
    keyPreview: 'sk-demo•••0001',
    activeModelId: 'openai::gpt-5.4',
    savedModels: savedList,
  };

  // Add-Model popup dialog (`initialEditorTarget: { mode: 'add' }`) exposes `新增模型`, `保存后设为默认模型` & `添加模型`
  const unsavedNewZh = renderModal('zh', {
    open: true,
    config: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', baseUrl: '', apiKey: '' },
    vaultStatus: {
      configured: true,
      provider: 'openai',
      model: 'gpt-4o',
      activeModelId: 'openai::gpt-4o',
      savedModels: [savedList[4]],
    },
    initialEditorTarget: { mode: 'add' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(unsavedNewZh.includes('新增模型'));
  assert.ok(unsavedNewZh.includes('保存后设为默认模型'));
  assert.ok(unsavedNewZh.includes('添加模型'));

  const unsavedNewEn = renderModal('en', {
    open: true,
    config: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', baseUrl: '', apiKey: '' },
    vaultStatus: {
      configured: true,
      provider: 'openai',
      model: 'gpt-4o',
      activeModelId: 'openai::gpt-4o',
      savedModels: [savedList[4]],
    },
    initialEditorTarget: { mode: 'add' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('add model dialog EN', unsavedNewEn);
  assert.ok(unsavedNewEn.includes('Add New Model'));
  assert.ok(unsavedNewEn.includes('Set as default model after saving'));
  assert.ok(unsavedNewEn.includes('>Add Model<'));

  assert.equal(vaultWithCloudDefault.activeModelId, 'openai::gpt-5.4');

  // 3. Routing & test-connection diagnostics align with "测试连接" & task-assignment copy (zero "快模型"/"旗舰模型"/"连通性测试")
  const sampleVaultEntry = {
    provider: 'openai' as const,
    model: 'gpt-4o',
    encryptedApiKey: 'enc',
    keyPreview: 'sk-•••1111',
    updatedAt: '2026-12-28T09:00:00.000Z',
  };
  assert.throws(
    () =>
      computeNextVaultEntryOnUpdateRouting('ws-1', sampleVaultEntry, {
        fastModelId: 'openai::non-existent',
      }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.equal(msg.includes('快模型'), false);
      assert.equal(CJK_RE.test(translateUiText(msg, 'en')), false);
      return true;
    }
  );
  assert.throws(
    () =>
      computeNextVaultEntryOnUpdateRouting('ws-1', sampleVaultEntry, {
        flagshipModelId: 'openai::non-existent',
      }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.equal(msg.includes('旗舰模型'), false);
      assert.equal(CJK_RE.test(translateUiText(msg, 'en')), false);
      return true;
    }
  );

  const emptyModelRes = resolveEffectiveByokForTest({
    provider: 'openai',
    model: '',
    apiKey: 'sk-test',
  });
  assert.equal(emptyModelRes.ok, false);
  if (!emptyModelRes.ok) {
    assert.equal(emptyModelRes.hint.includes('连通性测试'), false);
    assert.ok(emptyModelRes.hint.includes('测试连接'));
    assert.equal(CJK_RE.test(translateUiText(emptyModelRes.hint, 'en')), false);
  }

  const genericCliDiag = formatModelErrorForUser(
    new Error('unexpected exit code 2'),
    'local-codex',
    'gpt-5.2-pro'
  );
  assert.equal(genericCliDiag.hint?.includes('连通性测试'), false);
  assert.ok(genericCliDiag.hint?.includes('测试连接'));
  assert.equal(CJK_RE.test(translateUiText(genericCliDiag.hint || '', 'en')), false);

  const genericCloudDiag = formatModelErrorForUser(
    new Error('upstream unexpected error'),
    'openai',
    'gpt-4o'
  );
  assert.equal(genericCloudDiag.hint?.includes('连通性测试'), false);
  assert.ok(genericCloudDiag.hint?.includes('测试连接'));
  assert.equal(CJK_RE.test(translateUiText(genericCloudDiag.hint || '', 'en')), false);
});

test('Per-task routing visibility across pills, tooltips & ProjectChatPane, exclusive Default dark pill, live header vision badge, and RBAC plain-language errors', async () => {
  await ensureEnglishExactCatalogLoaded();

  const savedModels = [
    {
      id: 'openai::gpt-5.4',
      provider: 'openai' as const,
      model: 'gpt-5.4',
      baseUrl: 'https://relay.example.com/v1',
      keyPreview: 'sk-demo•••0001',
      visionOverride: true,
      visionSupported: true,
      updatedAt: '2026-12-28T10:00:00.000Z',
    },
    {
      id: 'openai::gpt-5.2-pro',
      provider: 'openai' as const,
      model: 'gpt-5.2-pro',
      baseUrl: 'https://relay.example.com/v1',
      keyPreview: 'sk-demo•••0001',
      visionSupported: true,
      updatedAt: '2026-12-28T09:59:00.000Z',
    },
    {
      id: 'openai::deepseek-flash',
      provider: 'openai' as const,
      model: 'deepseek-flash',
      baseUrl: 'https://relay.example.com/v1',
      keyPreview: 'sk-demo•••0001',
      visionSupported: false,
      updatedAt: '2026-12-28T09:58:00.000Z',
    },
    {
      id: 'local-codex::gpt-5.2-pro',
      provider: 'local-codex' as const,
      model: 'gpt-5.2-pro',
      keyPreview: '本地 CLI 授权',
      visionSupported: true,
      updatedAt: '2026-12-28T09:57:00.000Z',
    },
  ];

  // 1. formatModelRoutingTooltipSummary stays unchanged without overrides and surfaces Q&A / Build overrides cleanly
  assert.equal(
    formatModelRoutingTooltipSummary(savedModels[0], savedModels, {}, 'zh'),
    'gpt-5.4 · OpenAI'
  );
  assert.equal(
    formatModelRoutingTooltipSummary(
      savedModels[0],
      savedModels,
      {
        fastModelId: 'openai::deepseek-flash',
        flagshipModelId: 'local-codex::gpt-5.2-pro',
      },
      'zh'
    ),
    'gpt-5.4 · OpenAI（问答：deepseek-flash；生成：gpt-5.2-pro · Codex 本地）'
  );
  assert.equal(
    formatModelRoutingTooltipSummary(
      savedModels[0],
      savedModels,
      {
        fastModelId: 'openai::deepseek-flash',
        flagshipModelId: 'local-codex::gpt-5.2-pro',
      },
      'en'
    ),
    'gpt-5.4 · OpenAI (Q&A: deepseek-flash; Build: gpt-5.2-pro · Codex Local)'
  );
  assert.equal(
    translateUiText(
      '当前模型：gpt-5.4 · OpenAI（问答：deepseek-flash；生成：gpt-5.2-pro · Codex 本地）',
      'en'
    ),
    'Active model: gpt-5.4 · OpenAI (Q&A: deepseek-flash; Build: gpt-5.2-pro · Codex Local)'
  );
  assert.equal(
    translateUiText('已保存模型配置：gpt-4o (官方直连) · OpenAI', 'en'),
    'Saved model settings: gpt-4o (Official) · OpenAI'
  );
  assert.equal(
    translateUiText('已启用本地 CLI：gpt-5.2-pro · Codex 本地', 'en'),
    'Enabled Local CLI: gpt-5.2-pro · Codex Local'
  );

  // 2. Viewing a non-default saved model (`local-codex::gpt-5.2-pro`) keeps solid-black fill ONLY on Default pill,
  //    marks non-default pill with `data-saved-model-editing="true"`, shows `问答` / `生成` pill tags & `恢复默认` button,
  //    and live-reflects `draft.visionSupported === false` (`仅文本` / `Text Only`) in Section 3 header!
  const routedVault: ByokVaultStatus = {
    configured: true,
    provider: 'openai',
    model: 'gpt-5.4',
    baseUrl: 'https://relay.example.com/v1',
    keyPreview: 'sk-demo•••0001',
    visionOverride: true,
    visionSupported: true,
    activeModelId: 'openai::gpt-5.4',
    fastModelId: 'openai::deepseek-flash',
    flagshipModelId: 'local-codex::gpt-5.2-pro',
    autoFailoverEnabled: true,
    savedModels,
  };

  const editingNonDefaultZh = renderModal('zh', {
    open: true,
    config: {
      provider: 'local-codex',
      model: 'gpt-5.2-pro',
      baseUrl: '',
      apiKey: '',
      visionSupported: false,
    },
    vaultStatus: routedVault,
    initialEditorTarget: { mode: 'edit', modelId: 'local-codex::gpt-5.2-pro' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onSelectSavedModel: asyncNoop,
    onDeleteSavedModel: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(editingNonDefaultZh.includes('data-hidesign-model-editor-dialog="edit"'));
  assert.ok(editingNonDefaultZh.includes('data-saved-model-active="true"'));
  assert.ok(editingNonDefaultZh.includes('>问答<'));
  assert.ok(editingNonDefaultZh.includes('>生成<'));
  assert.ok(editingNonDefaultZh.includes('data-reset-task-routing="true"'));
  assert.ok(editingNonDefaultZh.includes('>恢复默认<'));
  assert.ok(editingNonDefaultZh.includes('编辑模型'));
  assert.ok(editingNonDefaultZh.includes('同时设为默认模型'));
  // Header badge in Edit Dialog reflects draft.visionSupported === false ("仅文本") instead of stale saved visionSupported === true
  assert.match(editingNonDefaultZh, /本机授权<\/span><\/span><span[^>]*>仅文本<\/span>/);

  const editingNonDefaultEn = renderModal('en', {
    open: true,
    config: {
      provider: 'local-codex',
      model: 'gpt-5.2-pro',
      baseUrl: '',
      apiKey: '',
      visionSupported: false,
    },
    vaultStatus: routedVault,
    initialEditorTarget: { mode: 'edit', modelId: 'local-codex::gpt-5.2-pro' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onSelectSavedModel: asyncNoop,
    onDeleteSavedModel: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('non-default routed & live vision header EN', editingNonDefaultEn);
  assert.ok(editingNonDefaultEn.includes('>Q&amp;A<'));
  assert.ok(editingNonDefaultEn.includes('>Build<'));
  assert.ok(editingNonDefaultEn.includes('>Reset to Default<'));
  assert.ok(editingNonDefaultEn.includes('Edit Model'));
  assert.ok(editingNonDefaultEn.includes('Also set as default model'));
  assert.match(editingNonDefaultEn, /Local CLI<\/span><\/span><span[^>]*>Text Only<\/span>/);

  // 3. ProjectChatPane surfaces `按任务` / `By task` badge and full routing tooltip when task overrides differ from Default
  const blankProj: ProjectRecord = {
    id: 'proj-routing-1',
    workspaceId: 'ws-1',
    name: 'Routing Clarity Test',
    slug: 'routing-clarity-test',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    files: {},
    messages: [],
    versions: [],
    critiqueItems: [],
    comments: [],
    productGraph: {
      brief: '',
      designSystemSlug: 'vercel',
      tensionCards: [],
      genuiSurfaces: [],
      screens: [],
      decisions: [],
      wireframeStyleSlug: 'wireframe-greybox',
      wireframeDevice: 'desktop',
      wireframeLayout: 'auto',
    },
    createdAt: '2026-12-28T10:00:00.000Z',
    updatedAt: '2026-12-28T10:00:00.000Z',
  };
  const workflow = evaluateStageWorkflow(blankProj);
  const chatPropsBase = {
    project: blankProj,
    stage: 'prototype' as const,
    workflow,
    activeFilePath: 'index.html',
    catalog: null,
    byok: {
      provider: 'openai' as const,
      model: 'gpt-5.4',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-demo',
    },
    vaultProvider: 'openai' as const,
    savedModels,
    activeModelId: 'openai::gpt-5.4',
    fastModelId: 'openai::deepseek-flash',
    flagshipModelId: 'local-codex::gpt-5.2-pro',
    streaming: { active: false, thinking: '', text: '', toolSteps: [] },
    queuedItems: [],
    quotedContext: null,
    onClearQuote: noop,
    onSetQuote: noop,
    onCollapse: noop,
    onSwitchStage: noop,
    onExecuteStageProposal: noop,
    onSelectDesignSystem: noop,
    onOpenDesignSystemPreview: noop,
    onOpenCreateDesignSystem: noop,
    onRespondGenUI: noop,
    onSendMessage: asyncNoop,
    onEnqueueMessage: noop,
    onRemoveQueuedItem: noop,
    onStopStreaming: noop,
    onSelectSavedModel: noop,
    onOpenModelSettings: noop,
  };

  const chatZh = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(ProjectChatPane, chatPropsBase)
    )
  );
  assert.ok(chatZh.includes('>按任务<'));
  assert.ok(
    chatZh.includes(
      'title="当前模型：gpt-5.4 · OpenAI（问答：deepseek-flash；生成：gpt-5.2-pro · Codex 本地）"'
    )
  );

  const chatEn = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(ProjectChatPane, chatPropsBase)
    )
  );
  assertZeroLeakedCjk('ProjectChatPane task routing EN', chatEn);
  assert.ok(chatEn.includes('>By task<'));
  assert.ok(
    chatEn.includes(
      'title="Active model: gpt-5.4 · OpenAI (Q&amp;A: deepseek-flash; Build: gpt-5.2-pro · Codex Local)"'
    )
  );

  // 4. RBAC authz errors contain zero legacy "密钥保险箱" jargon and translate cleanly to EN
  const editorUser: AuthUser = {
    id: 'u-editor',
    email: 'editor@example.com',
    name: 'Editor',
    role: 'editor',
    workspaceId: 'ws-1',
    workspaceName: 'Studio',
    isWorkspaceOwner: false,
  };
  const deniedZhResp = checkWorkspacePermission(
    editorUser,
    'vault:manage',
    new Request('http://127.0.0.1:3000/api/settings/byok')
  );
  assert.ok(deniedZhResp);
  const deniedZhJson = (await deniedZhResp!.json()) as { error: string };
  assert.equal(deniedZhJson.error.includes('密钥保险箱'), false);

  const deniedOverrideEnResp = checkRequestByokPermission(
    editorUser,
    { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-override' },
    new Request('http://127.0.0.1:3000/api/agent/stream', {
      headers: { 'x-hidesign-locale': 'en' },
    })
  );
  assert.ok(deniedOverrideEnResp);
  const deniedOverrideEnJson = (await deniedOverrideEnResp!.json()) as { error: string };
  assert.equal(CJK_RE.test(deniedOverrideEnJson.error), false);
});

test('Vault in-place editing & non-default additions: editingModelId updates profile without hijacking Default, preserves routingRole & per-profile encrypted key, and prioritizes editingModelId/sameBaseUrl in byok/test', () => {
  const prevEncKey = process.env.HIDESIGN_ENCRYPTION_KEY;
  process.env.HIDESIGN_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  try {
    // 1. Seed primary Default model (`gpt-5.4` on relay A with key A)
    let entry = computeNextVaultEntryOnSave(
      'ws-edit-test',
      undefined,
      {
        provider: 'openai',
        model: 'gpt-5.4',
        baseUrl: 'https://relay-a.example.com/v1',
        apiKey: 'sk-relayA-111111111111',
        visionSupported: true,
      },
      '2026-12-30T01:00:00.000Z'
    )!;
    assert.ok(entry);

    // 2. Add a secondary model (`gpt-4o-mini` on relay B with key B) WITHOUT changing Default (`setAsDefault: false`)
    entry = computeNextVaultEntryOnSave(
      'ws-edit-test',
      entry,
      {
        provider: 'openai',
        model: 'gpt-4o-mini',
        baseUrl: 'https://relay-b.example.com/v1',
        apiKey: 'sk-relayB-222222222222',
        visionSupported: true,
      },
      '2026-12-30T01:01:00.000Z',
      { setAsDefault: false }
    )!;
    let status = buildVaultStatusFromEntry(entry);
    assert.equal(status.activeModelId, 'openai::gpt-5.4');
    assert.equal(status.model, 'gpt-5.4');
    assert.equal(status.savedModels?.length, 2);

    // Assign `gpt-4o-mini` to fast Q&A routing
    entry = computeNextVaultEntryOnUpdateRouting(
      'ws-edit-test',
      entry,
      { fastModelId: 'openai::gpt-4o-mini' },
      '2026-12-30T01:02:00.000Z'
    )!;
    status = buildVaultStatusFromEntry(entry);
    assert.equal(status.fastModelId, 'openai::gpt-4o-mini');

    // 3. Test connectivity key resolution while renaming `gpt-4o-mini` -> `gpt-4o` with empty apiKey:
    //    must reuse `gpt-4o-mini`'s own `sk-relayB-222222222222` (NOT Default's `sk-relayA-111111111111`!)
    const resolvedForEditRename = resolveByokConfigFromEntry(entry, {
      provider: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://relay-b.example.com/v1',
      editingModelId: 'openai::gpt-4o-mini',
    });
    assert.equal(resolvedForEditRename?.apiKey, 'sk-relayB-222222222222');

    // Cross-provider relay test (`anthropic` on `relay-b.example.com`) also resolves `sk-relayB-222222222222` via `sameBaseUrl`
    const resolvedCrossRelay = resolveByokConfigFromEntry(entry, {
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: 'https://relay-b.example.com/v1',
    });
    assert.equal(resolvedCrossRelay?.apiKey, 'sk-relayB-222222222222');

    // 4. Edit `gpt-4o-mini` in-place (rename -> `gpt-4o`, change visionSupported -> false, blank apiKey, `setAsDefault: false`):
    //    - Old `gpt-4o-mini` is replaced (still 2 models total, zero orphan!)
    //    - `gpt-5.4` remains the workspace's active Default model
    //    - `fastModelId` routing role seamlessly follows the renamed profile (`openai::gpt-4o`)
    //    - `sk-relayB-222222222222` is preserved on `openai::gpt-4o`
    entry = computeNextVaultEntryOnSave(
      'ws-edit-test',
      entry,
      {
        provider: 'openai',
        model: 'gpt-4o',
        baseUrl: 'https://relay-b.example.com/v1',
        apiKey: '',
        visionSupported: false,
      },
      '2026-12-30T01:03:00.000Z',
      { editingModelId: 'openai::gpt-4o-mini', setAsDefault: false }
    )!;
    status = buildVaultStatusFromEntry(entry);
    assert.equal(status.savedModels?.length, 2);
    assert.equal(status.activeModelId, 'openai::gpt-5.4');
    assert.equal(status.model, 'gpt-5.4');
    assert.equal(status.fastModelId, 'openai::gpt-4o');
    const editedGpt4o = status.savedModels?.find((m) => m.id === 'openai::gpt-4o');
    assert.ok(editedGpt4o);
    assert.equal(editedGpt4o?.visionOverride, false);
    assert.equal(
      resolveByokConfigFromEntry(entry, {
        provider: 'openai',
        model: 'gpt-4o',
        baseUrl: 'https://relay-b.example.com/v1',
      })?.apiKey,
      'sk-relayB-222222222222'
    );

    // 5. Security guard: editing an OpenAI profile and switching it to official Anthropic (empty baseUrl, empty apiKey) throws instead of leaking OpenAI key
    assert.throws(() =>
      computeNextVaultEntryOnSave(
        'ws-edit-test',
        entry,
        {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          baseUrl: '',
          apiKey: '',
        },
        '2026-12-30T01:04:00.000Z',
        { editingModelId: 'openai::gpt-4o', setAsDefault: false }
      )
    );

    // 6. Endpoint collision guard during Edit: renaming `openai::gpt-4o` to collide with existing `openai::gpt-5.4` on `relay-a` rejects instead of destroying `gpt-4o` or clobbering Default
    assert.throws(
      () =>
        computeNextVaultEntryOnSave(
          'ws-edit-test',
          entry,
          {
            provider: 'openai',
            model: 'gpt-5.4',
            baseUrl: 'https://relay-a.example.com/v1',
            apiKey: '',
            visionSupported: false,
          },
          '2026-12-30T01:05:00.000Z',
          { editingModelId: 'openai::gpt-4o', setAsDefault: false }
        ),
      /列表中已存在相同供应商与接口地址的同名模型/
    );

    // 7. Concurrent multi-admin delete/rename guard: stale `editingModelId` rejects cleanly instead of silently stealing another profile's API key
    assert.throws(
      () =>
        computeNextVaultEntryOnSave(
          'ws-edit-test',
          entry,
          {
            provider: 'openai',
            model: 'gpt-5.4-mini',
            baseUrl: 'https://relay-b.example.com/v1',
            apiKey: '',
          },
          '2026-12-30T01:06:00.000Z',
          { editingModelId: 'openai::deleted-by-other-admin', setAsDefault: false }
        ),
      /该模型已被修改或移除/
    );
    assert.equal(
      resolveByokConfigFromEntry(entry, {
        provider: 'openai',
        model: 'gpt-5.4-mini',
        baseUrl: 'https://relay-b.example.com/v1',
        editingModelId: 'openai::deleted-by-other-admin',
      }),
      undefined
    );

    // 8. Cross-gateway 2-segment ID isolation: after deleting official `openai::gpt-4o`, stale 2-segment `openai::gpt-4o` must NOT delete or match 3-segment relay `openai::gpt-4o::<hash>`
    let gwEntry = computeNextVaultEntryOnSave(
      'ws-gw-isolation',
      undefined,
      {
        provider: 'openai',
        model: 'gpt-4o',
        apiKey: 'sk-official-11111111',
      },
      '2026-12-30T01:10:00.000Z'
    )!;
    gwEntry = computeNextVaultEntryOnSave(
      'ws-gw-isolation',
      gwEntry,
      {
        provider: 'openai',
        model: 'gpt-4o',
        baseUrl: 'https://relay-gw.example.com/v1',
        apiKey: 'sk-relay-22222222',
      },
      '2026-12-30T01:11:00.000Z',
      { setAsDefault: false }
    )!;
    assert.equal(buildVaultStatusFromEntry(gwEntry).savedModels?.length, 2);
    // Delete official 2-segment `openai::gpt-4o` -> leaves only 3-segment relay profile
    gwEntry = computeNextVaultEntryOnDeleteModel(
      'ws-gw-isolation',
      gwEntry,
      'openai::gpt-4o',
      '2026-12-30T01:12:00.000Z'
    )!;
    const afterFirstDel = buildVaultStatusFromEntry(gwEntry);
    assert.equal(afterFirstDel.savedModels?.length, 1);
    assert.equal(afterFirstDel.savedModels?.[0]?.baseUrl, 'https://relay-gw.example.com/v1');
    // Second stale delete or stale edit against deleted 2-segment `openai::gpt-4o` must NOT wipe out the 3-segment relay profile!
    const afterStaleDel = computeNextVaultEntryOnDeleteModel(
      'ws-gw-isolation',
      gwEntry,
      'openai::gpt-4o',
      '2026-12-30T01:13:00.000Z'
    );
    assert.ok(afterStaleDel);
    assert.equal(buildVaultStatusFromEntry(afterStaleDel!).savedModels?.length, 1);
    assert.throws(
      () =>
        computeNextVaultEntryOnSave(
          'ws-gw-isolation',
          gwEntry,
          { provider: 'openai', model: 'gpt-4.1', apiKey: '' },
          '2026-12-30T01:14:00.000Z',
          { editingModelId: 'openai::gpt-4o', setAsDefault: false }
        ),
      /该模型已被修改或移除/
    );
  } finally {
    if (prevEncKey === undefined) delete process.env.HIDESIGN_ENCRYPTION_KEY;
    else process.env.HIDESIGN_ENCRYPTION_KEY = prevEncKey;
  }
});

test('Dialog hardening SSR checks: Add-mode duplicate notice, Edit-mode Auto vision heuristic across model/provider edits, and disabled Test Connection when provider lacks reusable key', async () => {
  await ensureEnglishExactCatalogLoaded();

  const existingVault: ByokVaultStatus = {
    configured: true,
    provider: 'openai',
    model: 'deepseek-r1',
    keyPreview: 'sk-open•••1111',
    visionSupported: false,
    activeModelId: 'openai::deepseek-r1',
    savedModels: [
      {
        id: 'openai::deepseek-r1',
        provider: 'openai',
        model: 'deepseek-r1',
        keyPreview: 'sk-open•••1111',
        visionSupported: false,
        updatedAt: '2026-12-30T02:00:00.000Z',
      },
    ],
  };

  // 1. Add Dialog shows duplicate hint in ZH & EN when draft matches an already-configured model
  const addDupZh = renderModal('zh', {
    open: true,
    config: { provider: 'openai', model: 'deepseek-r1', baseUrl: '', apiKey: '' },
    vaultStatus: existingVault,
    initialEditorTarget: { mode: 'add' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(addDupZh.includes('data-model-duplicate-hint="true"'));
  assert.ok(addDupZh.includes('已存在同配置模型，保存后将更新其参数'));

  const addDupEn = renderModal('en', {
    open: true,
    config: { provider: 'openai', model: 'deepseek-r1', baseUrl: '', apiKey: '' },
    vaultStatus: existingVault,
    initialEditorTarget: { mode: 'add' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('add-mode duplicate hint EN', addDupEn);
  assert.ok(
    addDupEn.includes('Matches an existing configured model — saving will update its settings.')
  );

  // 2. Add Dialog disables Test Connection when switching to unconfigured official Anthropic without API key
  const addUnconfiguredProviderEn = renderModal('en', {
    open: true,
    config: { provider: 'anthropic', model: 'claude-sonnet-4-5', baseUrl: '', apiKey: '' },
    vaultStatus: existingVault,
    initialEditorTarget: { mode: 'add' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.match(addUnconfiguredProviderEn, /<button[^>]*disabled=""[^>]*>[\s\S]*?Test Connection/);

  // 3. Edit Dialog preserves the edited profile's own keyPreview even if draft.model temporarily collides with another saved profile
  const twoKeyVault: ByokVaultStatus = {
    configured: true,
    provider: 'openai',
    model: 'gpt-5.4',
    keyPreview: 'sk-main•••1111',
    activeModelId: 'openai::gpt-5.4',
    savedModels: [
      {
        id: 'openai::gpt-5.4',
        provider: 'openai',
        model: 'gpt-5.4',
        keyPreview: 'sk-main•••1111',
        updatedAt: '2026-12-30T02:10:00.000Z',
      },
      {
        id: 'openai::gpt-4o-mini',
        provider: 'openai',
        model: 'gpt-4o-mini',
        keyPreview: 'sk-mini•••2222',
        updatedAt: '2026-12-30T02:09:00.000Z',
      },
    ],
  };
  const editKeyPrecedenceEn = renderModal('en', {
    open: true,
    config: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: '', apiKey: '' },
    vaultStatus: twoKeyVault,
    initialEditorTarget: { mode: 'edit', modelId: 'openai::gpt-4o-mini' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  const editChildHtml =
    editKeyPrecedenceEn.split('data-hidesign-model-editor-dialog="edit"')[1] || '';
  assert.ok(editChildHtml.includes('sk-mini•••2222'));
  assert.equal(editChildHtml.includes('sk-main•••1111'), false);

  // 8. Hub <-> Add/Edit child dialog transition eliminates scaling/ghosting & double backdrop scrim
  const hubOnlyZh = renderModal('zh', {
    open: true,
    config: { provider: 'openai', model: 'gpt-4o', baseUrl: '', apiKey: '' },
    vaultStatus: twoKeyVault,
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  const addModalZh = renderModal('zh', {
    open: true,
    config: { provider: 'openai', model: '', baseUrl: '', apiKey: '' },
    vaultStatus: twoKeyVault,
    initialEditorTarget: { mode: 'add' },
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });

  for (const html of [hubOnlyZh, addModalZh, editKeyPrecedenceEn]) {
    assert.equal(html.includes('scale-[0.96]'), false, 'Hub must never shrink with scale-[0.96]');
    assert.equal(html.includes('opacity-45'), false, 'Hub must never ghost at opacity-45');
    assert.equal(
      html.includes('transition-all'),
      false,
      'Dialog shells must not use transition-all'
    );
    assert.equal(
      html.includes('backdrop-blur-'),
      false,
      'Child overlay must not flash full-screen backdrop-blur'
    );
    assert.equal(
      (html.match(/\bbg-black\/35\b/g) || []).length,
      1,
      'Exactly one steady bg-black/35 scrim must be rendered regardless of child dialog state'
    );
  }

  const hubTagInAdd =
    addModalZh.match(/<div[^>]*data-hidesign-model-hub-dialog="true"[^>]*>/)?.[0] || '';
  const childTagInAdd =
    addModalZh.match(/<div[^>]*data-hidesign-model-editor-dialog="add"[^>]*>/)?.[0] || '';
  assert.ok(hubTagInAdd.includes('max-w-[520px]'));
  assert.ok(hubTagInAdd.includes('invisible'));
  assert.ok(hubTagInAdd.includes('opacity-0'));
  assert.ok(hubTagInAdd.includes('pointer-events-none'));
  assert.ok(hubTagInAdd.includes('aria-hidden="true"'));
  assert.ok(
    childTagInAdd.includes('max-w-[520px]'),
    'Child editor dialog must match Hub max-w-[520px] so desktop/tablet swap has 0px horizontal width jump'
  );
});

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

test(
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1): ModelSettingsModal 360px long-gateway collision overflow guard & PATCH /api/settings/byok 500 pill-switch rollback + inline error',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fsSync.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-model-ux-e2e-data-'));
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-model-ux-e2e-chrome-'));
    const nextPort = await getFreePort();
    const cdpPort = await getFreePort();
    let nextProc: ReturnType<typeof spawn> | null = null;
    let chromeProc: ReturnType<typeof spawn> | null = null;
    let ws: WebSocket | null = null;

    try {
      nextProc = spawn(process.execPath, ['server.mjs', '--prod', '--port', String(nextPort)], {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpDataDir,
          HIDESIGN_AUTH_MODE: 'none',
          HIDESIGN_ENCRYPTION_KEY:
            '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
        stdio: 'ignore',
      });

      let ready = false;
      for (let i = 0; i < 80; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // wait for server
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Isolated production server failed to become ready');

      const seedProfiles = [
        { provider: 'local-claude', model: LOCAL_CLI_DEFAULT_MODEL, apiKey: '' },
        { provider: 'local-codex', model: 'gpt-5.2-pro', apiKey: '' },
        {
          provider: 'openai',
          model: 'deepseek-flash',
          baseUrl: 'https://very-long-enterprise-llm-gateway-primary.example.com/v1',
          apiKey: 'sk-demo-000000000001',
          visionSupported: false,
        },
        {
          provider: 'openai',
          model: 'gpt-5.2-pro',
          baseUrl: 'https://very-long-enterprise-llm-gateway-primary.example.com/v1',
          apiKey: 'sk-demo-000000000001',
          visionSupported: true,
        },
        { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-demo-000000000002' },
        {
          provider: 'openai',
          model: 'gpt-4o',
          baseUrl: 'https://very-long-enterprise-llm-gateway-primary.example.com/v1',
          apiKey: 'sk-demo-000000000001',
          visionSupported: true,
        },
      ];
      for (const m of seedProfiles) {
        const res = await fetch(`http://127.0.0.1:${nextPort}/api/settings/byok`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(m),
        });
        assert.equal(res.ok, true);
      }

      chromeProc = spawn(
        chromeBin,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-sandbox',
          '--hide-scrollbars',
          `--remote-debugging-port=${cdpPort}`,
          `--user-data-dir=${profileDir}`,
          'about:blank',
        ],
        { stdio: 'ignore' }
      );

      let wsUrl = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
          const list = (await r.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const page = list.find((t) => t.type === 'page');
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // wait for cdp
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.ok(wsUrl, 'Failed to obtain CDP WebSocket URL');

      ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener('open', () => resolve(), { once: true });
        ws!.addEventListener('error', () => reject(new Error('CDP WS connect failed')), {
          once: true,
        });
      });

      let idSeq = 1;
      const pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
        }
      });

      const send = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = idSeq++;
          pending.set(id, {
            resolve: (v) => resolve((v || {}) as Record<string, unknown>),
            reject,
          });
          ws!.send(JSON.stringify({ id, method, params }));
        });

      const evalJs = async <T = unknown>(expression: string): Promise<T> => {
        const r = (await send('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        })) as {
          result?: { value?: T };
          exceptionDetails?: { text?: string };
        };
        if (r.exceptionDetails) {
          throw new Error(r.exceptionDetails.text || 'Runtime.evaluate error');
        }
        return r.result?.value as T;
      };

      await send('Page.enable');
      await send('Runtime.enable');
      await send('Network.enable');
      await send('Network.setCookie', {
        name: UI_LOCALE_COOKIE_NAME,
        value: 'en',
        domain: '127.0.0.1',
        path: '/',
      });
      await send('Emulation.setDeviceMetricsOverride', {
        width: 360,
        height: 1100,
        deviceScaleFactor: 2,
        mobile: true,
      });

      await send('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      for (let i = 0; i < 60; i += 1) {
        const hydrated = await evalJs<boolean>('Boolean(document.querySelector("button"))');
        if (hydrated) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await new Promise((r) => setTimeout(r, 500));

      await evalJs(`(() => {
        const btns = [...document.querySelectorAll("button")];
        const trigger = btns.find((b) =>
          /Model Settings|gpt-4o|OpenAI/i.test(b.textContent || "") ||
          /Model Settings/i.test(b.getAttribute("title") || "") ||
          /Model Settings/i.test(b.getAttribute("aria-label") || "")
        );
        if (!trigger) throw new Error("Missing Model Settings trigger");
        trigger.click();
      })()`);
      await new Promise((r) => setTimeout(r, 400));

      // 1. 360px mobile torture check on clean Hub: zero horizontal overflow, zero inline form clutter, zero CJK leak, disambiguated Edit & Remove tooltips
      const mobileCheck = await evalJs<{
        dlgScrollWidth: number;
        dlgClientWidth: number;
        overflowCount: number;
        dialogText: string;
        hasInlineEditorInHub: boolean;
        removeTitles: string[];
        editTitles: string[];
      }>(`(() => {
        const dlg = document.querySelector("[data-hidesign-model-hub-dialog=true]");
        if (!dlg) throw new Error("Hub dialog not open");
        const dr = dlg.getBoundingClientRect();
        let overflowCount = 0;
        for (const el of dlg.querySelectorAll("*")) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.right > dr.right + 1.5 || r.left < dr.left - 1.5) overflowCount++;
        }
        const titles = [...dlg.querySelectorAll("button[title]")].map((b) => b.getAttribute("title") || "");
        return {
          dlgScrollWidth: dlg.scrollWidth,
          dlgClientWidth: dlg.clientWidth,
          overflowCount,
          dialogText: dlg.textContent || "",
          hasInlineEditorInHub: Boolean(document.querySelector("[data-hidesign-model-editor-dialog]")),
          removeTitles: titles.filter((t) => t.startsWith("Remove ")),
          editTitles: titles.filter((t) => t.startsWith("Edit ")),
        };
      })()`);

      assert.equal(mobileCheck.dlgScrollWidth, mobileCheck.dlgClientWidth);
      assert.equal(mobileCheck.overflowCount, 0);
      assert.equal(mobileCheck.hasInlineEditorInHub, false);
      assert.equal(CJK_RE.test(mobileCheck.dialogText), false);
      assert.equal(mobileCheck.removeTitles.includes('Remove default'), false);
      assert.ok(mobileCheck.removeTitles.includes('Remove CLI Default · Claude Local'));
      assert.ok(mobileCheck.removeTitles.includes('Remove gpt-4o (Official) · OpenAI'));
      assert.ok(
        mobileCheck.removeTitles.includes(
          'Remove gpt-4o (very-long-enterprise-llm-gateway-primary.example.com) · OpenAI'
        )
      );
      assert.ok(
        mobileCheck.editTitles.includes(
          'Edit gpt-4o (very-long-enterprise-llm-gateway-primary.example.com) · OpenAI'
        )
      );

      // 2. Simulated HTTP 500 on PATCH /api/settings/byok rolls back optimistic Default row selection & shows inline Hub error
      const rollbackCheck = await evalJs<{
        activeRowCount: number;
        activeRowHasRelayGpt4o: boolean;
        hasInlineError: boolean;
      }>(`(async () => {
        const origFetch = window.fetch;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.includes("/api/settings/byok") && init?.method === "PATCH") {
            return new Response(JSON.stringify({ error: "Failed to switch model" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }
          return origFetch(input, init);
        };
        try {
          const dlg = document.querySelector("[data-hidesign-model-hub-dialog=true]");
          const targetBtn = [...dlg.querySelectorAll("[data-saved-model-row] > button")].find((b) =>
            (b.textContent || "").includes("deepseek-flash")
          );
          if (!targetBtn) throw new Error("Missing deepseek-flash row button");
          targetBtn.click();
          await new Promise((r) => setTimeout(r, 250));
          const activeRows = [...dlg.querySelectorAll("[data-saved-model-active=true]")];
          return {
            activeRowCount: activeRows.length,
            activeRowHasRelayGpt4o: (activeRows[0]?.textContent || "").includes("gpt-4o (very-long-enterprise-llm-gateway-primary.example.com)"),
            hasInlineError: (dlg.textContent || "").includes("Failed to switch model"),
          };
        } finally {
          window.fetch = origFetch;
        }
      })()`);

      assert.equal(rollbackCheck.hasInlineError, true);
      assert.equal(rollbackCheck.activeRowCount, 1);
      assert.equal(rollbackCheck.activeRowHasRelayGpt4o, true);

      // 3. Dedicated Edit Popup Dialog & Add Popup Dialog at 360px:
      //    - Clicking "Edit" on non-default `local-codex::gpt-5.2-pro` opens Child Popup WITHOUT changing Default row
      //    - Toggling "Text Only" live-updates Child Popup header badge to "Text Only"
      //    - Saving non-default model edit closes Child Popup, preserves `gpt-4o` Default, and updates row metadata to "Text Only"
      //    - Clicking "+ Add Model" opens Add Child Popup pre-filled with active relay Base URL; switching Provider to Anthropic clears Base URL
      //    - Pressing Escape once closes ONLY the Child Popup while keeping the Hub open!
      const splitDialogCheck = await evalJs<{
        triggerText: string;
        triggerTitle: string;
        editDialogOverflowCount: number;
        editDialogHasCjk: boolean;
        editSetDefaultCheckedInitially: boolean;
        defaultUnchangedWhileEditingOther: boolean;
        visionBadgeAfterTextOnly: boolean;
        editorClosedAfterSave: boolean;
        defaultStillGpt4oAfterNonDefaultEdit: boolean;
        editedRowNowShowsTextOnly: boolean;
        addInitialBaseUrl: string;
        anthropicAddNewBaseUrl: string;
        addDialogOverflowCount: number;
        addDialogHasCjk: boolean;
        hubStillOpenAfterFirstEscape: boolean;
        childClosedAfterFirstEscape: boolean;
      }>(`(async () => {
        const trigger = document.querySelector("[data-hidesign-model-settings-trigger]");
        const triggerText = (trigger?.textContent || "").trim();
        const triggerTitle = trigger?.getAttribute("title") || "";

        const hub = document.querySelector("[data-hidesign-model-hub-dialog=true]");
        const editCodexBtn = hub.querySelector('[data-edit-saved-model="local-codex::gpt-5.2-pro"]');
        if (!editCodexBtn) throw new Error("Missing Edit button for local-codex::gpt-5.2-pro");
        editCodexBtn.click();
        await new Promise((r) => setTimeout(r, 180));

        const editDlg = document.querySelector('[data-hidesign-model-editor-dialog="edit"]');
        if (!editDlg) throw new Error("Edit dialog did not open");

        const er = editDlg.getBoundingClientRect();
        let editDialogOverflowCount = 0;
        for (const el of editDlg.querySelectorAll("*")) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.right > er.right + 1.5 || r.left < er.left - 1.5) editDialogOverflowCount++;
        }
        const editText = editDlg.textContent || "";
        const editDialogHasCjk = /[\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]/.test(editText);
        const setDefCheckbox = editDlg.querySelector("[data-model-editor-set-default=true]");
        const editSetDefaultCheckedInitially = Boolean(setDefCheckbox?.checked);
        const activeRowsDuringEdit = [...hub.querySelectorAll("[data-saved-model-active=true]")];
        const defaultUnchangedWhileEditingOther =
          activeRowsDuringEdit.length === 1 &&
          (activeRowsDuringEdit[0]?.textContent || "").includes("gpt-4o (very-long-enterprise-llm-gateway-primary.example.com)");

        // Toggle Image Input -> Text Only inside Edit Popup and verify live header badge updates to "Text Only"
        const textOnlyBtn = [...editDlg.querySelectorAll("button")].find(
          (b) => (b.textContent || "").trim() === "Text Only"
        );
        textOnlyBtn?.click();
        await new Promise((r) => setTimeout(r, 100));
        const editBadges = [...editDlg.querySelectorAll("span")].map((s) => (s.textContent || "").trim());
        const localCliBadgeIdx = editBadges.indexOf("Local CLI");
        const visionBadgeAfterTextOnly =
          localCliBadgeIdx >= 0 && editBadges.slice(localCliBadgeIdx, localCliBadgeIdx + 3).includes("Text Only");

        // Click "Save Changes" -> saves non-default model in place & closes only Child Popup
        const saveChangesBtn = [...editDlg.querySelectorAll("button")].find(
          (b) => (b.textContent || "").trim() === "Save Changes"
        );
        saveChangesBtn?.click();
        await new Promise((r) => setTimeout(r, 350));

        const editorClosedAfterSave = !document.querySelector("[data-hidesign-model-editor-dialog]");
        const activeRowsAfterSave = [...hub.querySelectorAll("[data-saved-model-active=true]")];
        const defaultStillGpt4oAfterNonDefaultEdit =
          activeRowsAfterSave.length === 1 &&
          (activeRowsAfterSave[0]?.textContent || "").includes("gpt-4o (very-long-enterprise-llm-gateway-primary.example.com)");
        const editedCodexRow = hub.querySelector('[data-saved-model-row="local-codex::gpt-5.2-pro"]');
        const editedRowNowShowsTextOnly = (editedCodexRow?.textContent || "").includes("Text Only");

        // Open "+ Add Model" Child Popup
        hub.querySelector("[data-open-add-model=true]")?.click();
        await new Promise((r) => setTimeout(r, 180));
        const addDlg = document.querySelector('[data-hidesign-model-editor-dialog="add"]');
        if (!addDlg) throw new Error("Add dialog did not open");
        const addInputsInitial = [...addDlg.querySelectorAll('input:not([type="checkbox"])')];
        const addInitialBaseUrl = addInputsInitial[2]?.value || "";

        // Switch Provider dropdown from OpenAI to Anthropic (unconfigured) -> Base URL must clear
        const providerSelect = [...addDlg.querySelectorAll("select")].find((s) =>
          [...s.options].some((o) => o.value === "anthropic")
        );
        if (!providerSelect) throw new Error("Missing provider select in Add dialog");
        const valSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
        valSetter.call(providerSelect, "anthropic");
        providerSelect.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 120));
        const addInputsAfterSwitch = [...addDlg.querySelectorAll('input:not([type="checkbox"])')];
        const anthropicAddNewBaseUrl = addInputsAfterSwitch[2]?.value || "";

        const ar = addDlg.getBoundingClientRect();
        let addDialogOverflowCount = 0;
        for (const el of addDlg.querySelectorAll("*")) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.right > ar.right + 1.5 || r.left < ar.left - 1.5) addDialogOverflowCount++;
        }
        const addDialogHasCjk = /[\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]/.test(
          addDlg.textContent || ""
        );

        // Press Escape ONCE -> must dismiss ONLY the Add Child Popup while keeping Hub open
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise((r) => setTimeout(r, 180));
        const childClosedAfterFirstEscape = !document.querySelector("[data-hidesign-model-editor-dialog]");
        const hubStillOpenAfterFirstEscape = Boolean(
          document.querySelector("[data-hidesign-model-hub-dialog=true]")
        );

        return {
          triggerText,
          triggerTitle,
          editDialogOverflowCount,
          editDialogHasCjk,
          editSetDefaultCheckedInitially,
          defaultUnchangedWhileEditingOther,
          visionBadgeAfterTextOnly,
          editorClosedAfterSave,
          defaultStillGpt4oAfterNonDefaultEdit,
          editedRowNowShowsTextOnly,
          addInitialBaseUrl,
          anthropicAddNewBaseUrl,
          addDialogOverflowCount,
          addDialogHasCjk,
          hubStillOpenAfterFirstEscape,
          childClosedAfterFirstEscape,
        };
      })()`);

      assert.equal(
        splitDialogCheck.triggerText,
        'gpt-4o (very-long-enterprise-llm-gateway-primary.example.com)'
      );
      assert.equal(
        splitDialogCheck.triggerTitle,
        'Active model: gpt-4o (very-long-enterprise-llm-gateway-primary.example.com) · OpenAI'
      );
      assert.equal(splitDialogCheck.editDialogOverflowCount, 0);
      assert.equal(splitDialogCheck.editDialogHasCjk, false);
      assert.equal(splitDialogCheck.editSetDefaultCheckedInitially, false);
      assert.equal(splitDialogCheck.defaultUnchangedWhileEditingOther, true);
      assert.equal(splitDialogCheck.visionBadgeAfterTextOnly, true);
      assert.equal(splitDialogCheck.editorClosedAfterSave, true);
      assert.equal(splitDialogCheck.defaultStillGpt4oAfterNonDefaultEdit, true);
      assert.equal(splitDialogCheck.editedRowNowShowsTextOnly, true);
      assert.equal(
        splitDialogCheck.addInitialBaseUrl,
        'https://very-long-enterprise-llm-gateway-primary.example.com/v1'
      );
      assert.equal(splitDialogCheck.anthropicAddNewBaseUrl, '');
      assert.equal(splitDialogCheck.addDialogOverflowCount, 0);
      assert.equal(splitDialogCheck.addDialogHasCjk, false);
      assert.equal(splitDialogCheck.childClosedAfterFirstEscape, true);
      assert.equal(splitDialogCheck.hubStillOpenAfterFirstEscape, true);

      // 4. Hub delete actions, task routing Auto-assign + Reset, second Escape closes Hub, and 260px ProjectChatPane inline model popover torture check
      const liveSyncAndChatCheck = await evalJs<{
        remainingModelCountAfterDeletes: number;
        hasResetAfterAutoAssign: boolean;
        hasQaRowBadge: boolean;
        hasResetAfterClickReset: boolean;
        hubClosedAfterSecondEscape: boolean;
      }>(`(async () => {
        const hub = document.querySelector("[data-hidesign-model-hub-dialog=true]");
        hub.querySelector('button[title="Remove gpt-4o (Official) · OpenAI"]')?.click();
        await new Promise((r) => setTimeout(r, 280));
        hub.querySelector('button[title="Remove CLI Default · Claude Local"]')?.click();
        await new Promise((r) => setTimeout(r, 280));
        const remainingModelCountAfterDeletes = hub.querySelectorAll("[data-saved-model-row]").length;

        const autoAssignBtn = [...hub.querySelectorAll("button")].find(
          (b) => (b.textContent || "").trim() === "Auto-assign"
        );
        autoAssignBtn?.click();
        await new Promise((r) => setTimeout(r, 300));
        const hasResetAfterAutoAssign = Boolean(hub.querySelector("[data-reset-task-routing=true]"));
        const hasQaRowBadge = [...hub.querySelectorAll("[data-saved-model-row] span")].some(
          (s) => (s.textContent || "").trim() === "Q&A"
        );
        hub.querySelector("[data-reset-task-routing=true]")?.click();
        await new Promise((r) => setTimeout(r, 300));
        const hasResetAfterClickReset = Boolean(hub.querySelector("[data-reset-task-routing=true]"));

        // Re-enable Auto-assign and press Escape to close Hub modal
        autoAssignBtn?.click();
        await new Promise((r) => setTimeout(r, 300));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise((r) => setTimeout(r, 250));
        const hubClosedAfterSecondEscape = !document.querySelector("[data-hidesign-model-hub-dialog=true]");

        // Create a blank project via API and navigate/open it to test ProjectChatPane at 260px desktop split-pane width
        await fetch("/api/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Model Popover 260px Audit" }),
        });

        return {
          remainingModelCountAfterDeletes,
          hasResetAfterAutoAssign,
          hasQaRowBadge,
          hasResetAfterClickReset,
          hubClosedAfterSecondEscape,
        };
      })()`);

      assert.equal(liveSyncAndChatCheck.remainingModelCountAfterDeletes, 4);
      assert.equal(liveSyncAndChatCheck.hasResetAfterAutoAssign, true);
      assert.equal(liveSyncAndChatCheck.hasQaRowBadge, true);
      assert.equal(liveSyncAndChatCheck.hasResetAfterClickReset, false);
      assert.equal(liveSyncAndChatCheck.hubClosedAfterSecondEscape, true);

      // 4b. English API error localization + Child Dialog focus trap, inert Hub, drag-select backdrop immunity, Enter submit, and Cmd+K top-layer Escape priority
      const enSaveErrRes = await fetch(`http://127.0.0.1:${nextPort}/api/settings/byok`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-hidesign-locale': 'en' },
        body: JSON.stringify({
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          baseUrl: '',
          apiKey: '',
        }),
      });
      assert.equal(enSaveErrRes.status, 400);
      const enSaveErrJson = (await enSaveErrRes.json()) as { error?: string };
      assert.ok(enSaveErrJson.error);
      assert.equal(CJK_RE.test(enSaveErrJson.error || ''), false);

      const enStaleEditTestRes = await fetch(`http://127.0.0.1:${nextPort}/api/settings/byok/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-hidesign-locale': 'en' },
        body: JSON.stringify({
          provider: 'openai',
          model: 'gpt-4.1',
          baseUrl: 'https://very-long-enterprise-llm-gateway-primary.example.com/v1',
          apiKey: '',
          editingModelId: 'openai::non-existent-stale-id',
        }),
      });
      const enStaleEditTestJson = (await enStaleEditTestRes.json()) as {
        result?: { ok?: boolean; error?: string };
      };
      assert.equal(enStaleEditTestJson.result?.ok, false);
      assert.equal(CJK_RE.test(enStaleEditTestJson.result?.error || ''), false);

      const hardeningInteractions = await evalJs<{
        focusedInsideEditOnOpen: boolean;
        hubIsInertWhileChildOpen: boolean;
        tabWrappedInsideChild: boolean;
        shiftTabWrappedInsideChild: boolean;
        stayedOpenAfterInputDragReleaseOnBackdrop: boolean;
        cmdPaletteAboveChildZIndex: boolean;
        cmdClosedChildKeptAfterFirstEscape: boolean;
        focusRestoredToEditBtnAfterClose: boolean;
        enterSubmittedAddForm: boolean;
        noScaleTransformDuringChildOpen: boolean;
        hubFullyHiddenWhileChildOpen: boolean;
        hubImmediatelyOpaqueOnChildClose: boolean;
        singleSteadyBackdropWithoutBlur: boolean;
        mobileFullWidthParity: boolean;
        pinnedInfoTipDismissedOnOpenAdd: boolean;
      }>(`(async () => {
        // Reopen Model Settings Hub
        document.querySelector("[data-hidesign-model-settings-trigger]")?.click();
        await new Promise((r) => setTimeout(r, 250));

        const hub = document.querySelector("[data-hidesign-model-hub-dialog=true]");
        const editBtn = hub?.querySelector('[data-edit-saved-model="local-codex::gpt-5.2-pro"]');
        if (!hub || !editBtn) throw new Error("Missing Hub or Edit button");
        const hubWidthBefore = hub.getBoundingClientRect().width;
        editBtn.click();
        await new Promise((r) => setTimeout(r, 20));

        const editDlg = document.querySelector('[data-hidesign-model-editor-dialog="edit"]');
        if (!editDlg) throw new Error("Edit dialog not open");
        const hubCsDuringChild = window.getComputedStyle(hub);
        const editCsDuringChild = window.getComputedStyle(editDlg);
        const noScaleTransformDuringChildOpen =
          hubCsDuringChild.transform === "none" && editCsDuringChild.transform === "none";
        const hubFullyHiddenWhileChildOpen =
          hubCsDuringChild.opacity === "0" && hubCsDuringChild.visibility === "hidden";
        const mobileFullWidthParity =
          Math.abs(hubWidthBefore - editDlg.getBoundingClientRect().width) < 0.5;
        await new Promise((r) => setTimeout(r, 100));
        const focusedInsideEditOnOpen = editDlg.contains(document.activeElement);
        const hubIsInertWhileChildOpen = Boolean(hub.inert) && hub.getAttribute("aria-hidden") === "true";

        // Verify Tab & Shift+Tab wrap strictly inside Child Dialog
        const focusables = [...editDlg.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 || r.height > 0;
        });
        const firstEl = focusables[0];
        const lastEl = focusables[focusables.length - 1];
        lastEl.focus();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
        const tabWrappedInsideChild = document.activeElement === firstEl;
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
        const shiftTabWrappedInsideChild = document.activeElement === lastEl;

        // Simulate drag-selecting inside input and releasing mouseup/click on child overlay backdrop -> must NOT close!
        const childOverlay = editDlg.parentElement;
        const childOverlayCs = window.getComputedStyle(childOverlay);
        const singleSteadyBackdropWithoutBlur =
          childOverlayCs.backgroundColor === "rgba(0, 0, 0, 0)" &&
          (childOverlayCs.backdropFilter === "none" || !childOverlayCs.backdropFilter);
        const modelInput = editDlg.querySelector("input");
        modelInput.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        childOverlay.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        childOverlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        const stayedOpenAfterInputDragReleaseOnBackdrop = Boolean(
          document.querySelector('[data-hidesign-model-editor-dialog="edit"]')
        );

        // Press Cmd+K while Child Dialog is open -> CommandPaletteModal must mount at higher z-index than Child Dialog, and Escape once closes ONLY CommandPaletteModal
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 150));
        const cmdDlg = document.querySelector('[data-hidesign-cmd-palette="true"]');
        const cmdOverlay = cmdDlg?.parentElement;
        const cmdZ = Number(window.getComputedStyle(cmdOverlay).zIndex || 0);
        const childZ = Number(window.getComputedStyle(childOverlay).zIndex || 0);
        const cmdPaletteAboveChildZIndex = Boolean(cmdDlg) && cmdZ > childZ;

        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 120));
        const cmdClosedChildKeptAfterFirstEscape =
          !document.querySelector('[data-hidesign-cmd-palette="true"]') &&
          Boolean(document.querySelector('[data-hidesign-model-editor-dialog="edit"]'));

        // Genuine direct click on child backdrop closes Child Dialog & immediately restores opaque Hub without 0.45 ghosting
        childOverlay.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        childOverlay.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        childOverlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
        const hubCsRightAfterClose = window.getComputedStyle(hub);
        const hubImmediatelyOpaqueOnChildClose =
          hubCsRightAfterClose.opacity === "1" && hubCsRightAfterClose.transform === "none";
        await new Promise((r) => setTimeout(r, 100));
        const focusRestoredToEditBtnAfterClose = document.activeElement === editBtn;

        // Pin Hub's header InfoTip via click (keyboard Enter equivalent) and click + Add Model -> InfoTip must auto-dismiss!
        hub.querySelector("[data-hidesign-infotip-trigger=true]")?.click();
        await new Promise((r) => setTimeout(r, 40));
        const hadPinnedTip = Boolean(document.querySelector("[data-hidesign-infotip-popover=true]"));
        hub.querySelector("[data-open-add-model=true]")?.click();
        await new Promise((r) => setTimeout(r, 80));
        const pinnedInfoTipDismissedOnOpenAdd =
          hadPinnedTip && !document.querySelector("[data-hidesign-infotip-popover=true]");
        const addDlg = document.querySelector('[data-hidesign-model-editor-dialog="add"]');
        const addModelInput = addDlg?.querySelector("input");
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        setter.call(addModelInput, "gpt-5.4-nano");
        addModelInput.dispatchEvent(new Event("input", { bubbles: true }));
        const setDefBox = addDlg?.querySelector("[data-model-editor-set-default=true]");
        if (setDefBox?.checked) setDefBox.click();
        await new Promise((r) => setTimeout(r, 60));
        addDlg?.querySelector("form")?.requestSubmit();
        await new Promise((r) => setTimeout(r, 350));
        const enterSubmittedAddForm =
          !document.querySelector("[data-hidesign-model-editor-dialog]") &&
          [...hub.querySelectorAll("[data-saved-model-row]")].some((r) =>
            (r.textContent || "").includes("gpt-5.4-nano")
          );

        // Close Hub before desktop chat pane test
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise((r) => setTimeout(r, 150));

        return {
          focusedInsideEditOnOpen,
          hubIsInertWhileChildOpen,
          tabWrappedInsideChild,
          shiftTabWrappedInsideChild,
          stayedOpenAfterInputDragReleaseOnBackdrop,
          cmdPaletteAboveChildZIndex,
          cmdClosedChildKeptAfterFirstEscape,
          focusRestoredToEditBtnAfterClose,
          enterSubmittedAddForm,
          noScaleTransformDuringChildOpen,
          hubFullyHiddenWhileChildOpen,
          hubImmediatelyOpaqueOnChildClose,
          singleSteadyBackdropWithoutBlur,
          mobileFullWidthParity,
          pinnedInfoTipDismissedOnOpenAdd,
        };
      })()`);

      assert.equal(hardeningInteractions.focusedInsideEditOnOpen, true);
      assert.equal(hardeningInteractions.hubIsInertWhileChildOpen, true);
      assert.equal(hardeningInteractions.tabWrappedInsideChild, true);
      assert.equal(hardeningInteractions.shiftTabWrappedInsideChild, true);
      assert.equal(hardeningInteractions.stayedOpenAfterInputDragReleaseOnBackdrop, true);
      assert.equal(hardeningInteractions.cmdPaletteAboveChildZIndex, true);
      assert.equal(hardeningInteractions.cmdClosedChildKeptAfterFirstEscape, true);
      assert.equal(hardeningInteractions.focusRestoredToEditBtnAfterClose, true);
      assert.equal(hardeningInteractions.enterSubmittedAddForm, true);
      assert.equal(hardeningInteractions.noScaleTransformDuringChildOpen, true);
      assert.equal(hardeningInteractions.hubFullyHiddenWhileChildOpen, true);
      assert.equal(hardeningInteractions.hubImmediatelyOpaqueOnChildClose, true);
      assert.equal(hardeningInteractions.singleSteadyBackdropWithoutBlur, true);
      assert.equal(hardeningInteractions.mobileFullWidthParity, true);
      assert.equal(hardeningInteractions.pinnedInfoTipDismissedOnOpenAdd, true);

      // Switch to 1024px desktop viewport, reload & open the created project, shrink chat split-pane container to 260px minimum, and inspect inline model popover
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1024,
        height: 820,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await send('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      for (let i = 0; i < 60; i += 1) {
        const hasProjectCard = await evalJs<boolean>(
          `[...document.querySelectorAll("button, article, div")].some((el) => (el.textContent || "").includes("Model Popover 260px Audit"))`
        );
        if (hasProjectCard) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await evalJs(`(() => {
        const target = [...document.querySelectorAll("aside button, main article, main button")].find((el) =>
          (el.textContent || "").includes("Model Popover 260px Audit")
        );
        target?.click();
      })()`);
      for (let i = 0; i < 40; i += 1) {
        const hasChatTrigger = await evalJs<boolean>(
          `Boolean(document.querySelector("[data-hidesign-chat-model-trigger=true]"))`
        );
        if (hasChatTrigger) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      const chat260Check = await evalJs<{
        chatTriggerText: string;
        chatTriggerTitle: string;
        popoverOverflowCount: number;
        composerOverflow: boolean;
        popoverHasRoutingBanner: boolean;
        popoverHasQaRole: boolean;
        popoverHasCjk: boolean;
      }>(`(async () => {
        const chatSection = document.querySelector("[data-hidesign-chat-model-trigger=true]")?.closest("section");
        if (!chatSection || !chatSection.parentElement) throw new Error("Missing chat section");
        chatSection.parentElement.style.width = "260px";
        await new Promise((r) => setTimeout(r, 120));

        const trigger = document.querySelector("[data-hidesign-chat-model-trigger=true]");
        const chatTriggerText = (trigger?.textContent || "").trim();
        const chatTriggerTitle = trigger?.getAttribute("title") || "";
        trigger?.click();
        await new Promise((r) => setTimeout(r, 150));

        const pop = document.querySelector("[data-hidesign-model-popover=true]");
        if (!pop) throw new Error("Model popover did not open");
        const sr = chatSection.getBoundingClientRect();
        const pr = pop.getBoundingClientRect();
        let popoverOverflowCount = 0;
        if (pr.left < sr.left - 1.5 || pr.right > sr.right + 1.5) popoverOverflowCount++;
        for (const el of pop.querySelectorAll("*")) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.right > pr.right + 1.5 || r.left < pr.left - 1.5) popoverOverflowCount++;
        }
        const form = chatSection.querySelector("form");
        const composerOverflow = form ? form.scrollWidth > form.clientWidth + 1 : true;
        const popText = pop.textContent || "";
        return {
          chatTriggerText,
          chatTriggerTitle,
          popoverOverflowCount,
          composerOverflow,
          popoverHasRoutingBanner: popText.includes("Per-task routing active"),
          popoverHasQaRole: popText.includes("Q&A"),
          popoverHasCjk: /[\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]/.test(popText),
        };
      })()`);

      assert.ok(chat260Check.chatTriggerText.includes('By task'));
      assert.ok(chat260Check.chatTriggerTitle.includes('Q&A: deepseek-flash'));
      assert.equal(chat260Check.popoverOverflowCount, 0);
      assert.equal(chat260Check.composerOverflow, false);
      assert.equal(chat260Check.popoverHasRoutingBanner, true);
      assert.equal(chat260Check.popoverHasQaRole, true);
      assert.equal(chat260Check.popoverHasCjk, false);

      // 5. Desktop (1024px @2x) 0px horizontal rail parity (520px === 520px), scrolled Hub scrollTop & return-focus preservation,
      //    and stacked InfoTip + Cmd+K + AuthModal focus-trap & drag-select backdrop hardening
      const extraScrollModels = [
        { provider: 'openai', model: 'gpt-4.1' },
        { provider: 'openai', model: 'gpt-4o-mini' },
        { provider: 'openai', model: 'o3-mini' },
        { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        { provider: 'google', model: 'gemini-2.5-flash' },
        { provider: 'deepseek', model: 'deepseek-reasoner' },
      ];
      for (const extra of extraScrollModels) {
        const seedRes = await fetch(`http://127.0.0.1:${nextPort}/api/settings/byok`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: extra.provider,
            model: extra.model,
            apiKey: 'sk-demo-000000000099',
            setAsDefault: false,
          }),
        });
        assert.equal(seedRes.ok, true);
      }

      await send('Emulation.setDeviceMetricsOverride', {
        width: 1024,
        height: 560,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await send('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      for (let i = 0; i < 60; i += 1) {
        const readyBtn = await evalJs<boolean>(
          `Boolean(document.querySelector("[data-hidesign-model-settings-trigger]"))`
        );
        if (readyBtn) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await new Promise((r) => setTimeout(r, 300));

      const desktopParityAndStackCheck = await evalJs<{
        hubDesktopWidth: number;
        addDesktopWidth: number;
        desktopZeroWidthJump: boolean;
        desktopZeroLeftEdgeJump: boolean;
        hubVisibilityHiddenDuringChild: boolean;
        infoTipDismissedWhenCmdKOpened: boolean;
        cmdTabWrapped: boolean;
        cmdShiftTabWrapped: boolean;
        cmdStayedOpenOnInputDrag: boolean;
        focusRestoredInsideAddAfterCmdKEscape: boolean;
        scrollBeforeEdit: number;
        scrollPreservedAfterEditClose: boolean;
        focusReturnedToBottomEditBtn: boolean;
        zeroModelFallbackPreservedAddDraft: boolean;
        authTabWrapped: boolean;
        authShiftTabWrapped: boolean;
        authStayedOpenOnInputDrag: boolean;
      }>(`(async () => {
        document.querySelector("[data-hidesign-model-settings-trigger]")?.click();
        for (let i = 0; i < 40; i++) {
          if (document.querySelector("[data-hidesign-model-hub-dialog=true]")) break;
          await new Promise((r) => setTimeout(r, 80));
        }
        await new Promise((r) => setTimeout(r, 120));

        const hub = document.querySelector("[data-hidesign-model-hub-dialog=true]");
        if (!hub) throw new Error("Desktop Hub did not open");
        const hubRect = hub.getBoundingClientRect();

        hub.querySelector("[data-open-add-model=true]")?.click();
        await new Promise((r) => setTimeout(r, 40));
        const addDlg = document.querySelector('[data-hidesign-model-editor-dialog="add"]');
        if (!addDlg) throw new Error("Desktop Add dialog did not open");
        const addRect = addDlg.getBoundingClientRect();
        const hubDesktopWidth = Math.round(hubRect.width);
        const addDesktopWidth = Math.round(addRect.width);
        const desktopZeroWidthJump = Math.abs(hubRect.width - addRect.width) < 0.5;
        const desktopZeroLeftEdgeJump = Math.abs(hubRect.left - addRect.left) < 0.5;
        const hubVisibilityHiddenDuringChild = window.getComputedStyle(hub).visibility === "hidden";

        // Pin InfoTip inside Add dialog, then open Cmd+K -> InfoTip must dismiss, Tab must wrap inside Cmd+K, and input drag onto backdrop must NOT close Cmd+K
        addDlg.querySelector("[data-hidesign-infotip-trigger=true]")?.click();
        await new Promise((r) => setTimeout(r, 40));
        const hadTipInAdd = Boolean(document.querySelector("[data-hidesign-infotip-popover=true]"));
        const addInput = addDlg.querySelector("input");
        addInput?.focus();

        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 100));
        const cmdDlg = document.querySelector('[data-hidesign-cmd-palette="true"]');
        if (!cmdDlg) throw new Error("Cmd+K did not open over Add dialog");
        const infoTipDismissedWhenCmdKOpened =
          hadTipInAdd && !document.querySelector("[data-hidesign-infotip-popover=true]");

        const cmdFocusables = [...cmdDlg.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 || r.height > 0;
        });
        const firstCmd = cmdFocusables[0];
        const lastCmd = cmdFocusables[cmdFocusables.length - 1];
        lastCmd.focus();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
        const cmdTabWrapped = document.activeElement === firstCmd;
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
        const cmdShiftTabWrapped = document.activeElement === lastCmd;

        const cmdInput = cmdDlg.querySelector("input");
        const cmdOverlay = cmdDlg.parentElement;
        cmdInput.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        cmdOverlay.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        cmdOverlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 60));
        const cmdStayedOpenOnInputDrag = Boolean(document.querySelector('[data-hidesign-cmd-palette="true"]'));

        // Escape once closes Cmd+K and restores focus back inside Add dialog
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 80));
        const focusRestoredInsideAddAfterCmdKEscape =
          !document.querySelector('[data-hidesign-cmd-palette="true"]') &&
          addDlg.contains(document.activeElement);

        // Escape again closes Add dialog back to Hub
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 80));

        // Scroll Hub down, click Edit on bottom-most model, press Escape -> Hub scrollTop & button focus must stay exact
        hub.scrollTop = 9999;
        await new Promise((r) => setTimeout(r, 40));
        const scrollBeforeEdit = hub.scrollTop;
        const editBtns = [...hub.querySelectorAll("[data-edit-saved-model]")];
        const bottomEditBtn = editBtns[editBtns.length - 1];
        bottomEditBtn.click();
        await new Promise((r) => setTimeout(r, 80));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 80));
        const scrollPreservedAfterEditClose =
          scrollBeforeEdit > 80 && Math.abs(hub.scrollTop - scrollBeforeEdit) < 2;
        const focusReturnedToBottomEditBtn = document.activeElement === bottomEditBtn;

        // Mid-flight 0-model fallback race: while an async vault clear is in flight, open + Add Model and type a draft;
        // when vaultStatus drops to 0 models mid-flight, onboarding must seamlessly preserve the typed model & API key!
        const origFetchForClear = window.fetch;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.includes("/api/settings/byok") && init?.method === "DELETE") {
            await new Promise((r) => setTimeout(r, 150));
          }
          return origFetchForClear(input, init);
        };
        let zeroModelFallbackPreservedAddDraft = false;
        try {
          const clearAllBtn = [...hub.querySelectorAll("button")].find(
            (b) => (b.textContent || "").trim() === "Clear All"
          );
          clearAllBtn?.click();
          await new Promise((r) => setTimeout(r, 30));
          const confirmClearBtn = [...hub.querySelectorAll("button")].find(
            (b) => (b.textContent || "").trim() === "Clear"
          );
          confirmClearBtn?.click();
          await new Promise((r) => setTimeout(r, 20));

          hub.querySelector("[data-open-add-model=true]")?.click();
          await new Promise((r) => setTimeout(r, 30));
          const addDlgRace = document.querySelector('[data-hidesign-model-editor-dialog="add"]');
          const raceInputs = addDlgRace ? [...addDlgRace.querySelectorAll('input:not([type="checkbox"])')] : [];
          const valSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
          if (raceInputs[0]) {
            valSetter.call(raceInputs[0], "claude-opus-4-1");
            raceInputs[0].dispatchEvent(new Event("input", { bubbles: true }));
          }
          if (raceInputs[1]) {
            valSetter.call(raceInputs[1], "sk-demo-wip-00000999");
            raceInputs[1].dispatchEvent(new Event("input", { bubbles: true }));
          }
          await new Promise((r) => setTimeout(r, 240));

          const onboardingInputs = [...hub.querySelectorAll('input:not([type="checkbox"])')];
          zeroModelFallbackPreservedAddDraft =
            !document.querySelector("[data-hidesign-model-editor-dialog]") &&
            window.getComputedStyle(hub).visibility === "visible" &&
            Math.round(hub.getBoundingClientRect().width) === 520 &&
            onboardingInputs[0]?.value === "claude-opus-4-1" &&
            onboardingInputs[1]?.value === "sk-demo-wip-00000999";
        } finally {
          window.fetch = origFetchForClear;
        }

        // Trigger AuthModal via simulated 401 on Test Connection (with authRequired: false from /api/auth/me so canDismiss === true)
        const origFetch = window.fetch;
        window.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.includes("/api/settings/byok/test")) {
            return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
          }
          if (url.includes("/api/auth/me")) {
            return new Response(
              JSON.stringify({
                authMode: "accounts",
                authRequired: false,
                authCapabilities: {
                  mode: "accounts",
                  authRequired: false,
                  passwordConfigured: false,
                  allowSignup: true,
                  inviteRequired: false,
                  sharedWorkspace: false,
                  proxyHeaderEnabled: false,
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return origFetch(input, init);
        };
        let authTabWrapped = false;
        let authShiftTabWrapped = false;
        let authStayedOpenOnInputDrag = false;
        try {
          const testBtn = [...hub.querySelectorAll("button")].find((b) =>
            /Test Connection/i.test(b.textContent || "")
          );
          testBtn?.click();
          for (let i = 0; i < 30; i++) {
            if (document.querySelector("[data-hidesign-auth-mode]")) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          await new Promise((r) => setTimeout(r, 80));
          const authDlg = document.querySelector("[data-hidesign-auth-mode]");
          if (authDlg) {
            const authFocusables = [...authDlg.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 || r.height > 0;
            });
            const firstAuth = authFocusables[0];
            const lastAuth = authFocusables[authFocusables.length - 1];
            lastAuth.focus();
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
            authTabWrapped = document.activeElement === firstAuth;
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
            authShiftTabWrapped = document.activeElement === lastAuth;

            const authInput = authDlg.querySelector("input");
            const authOverlay = authDlg.parentElement;
            authInput.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            authOverlay.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
            authOverlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
            await new Promise((r) => setTimeout(r, 60));
            authStayedOpenOnInputDrag = Boolean(document.querySelector("[data-hidesign-auth-mode]"));
          }
        } finally {
          window.fetch = origFetch;
        }

        return {
          hubDesktopWidth,
          addDesktopWidth,
          desktopZeroWidthJump,
          desktopZeroLeftEdgeJump,
          hubVisibilityHiddenDuringChild,
          infoTipDismissedWhenCmdKOpened,
          cmdTabWrapped,
          cmdShiftTabWrapped,
          cmdStayedOpenOnInputDrag,
          focusRestoredInsideAddAfterCmdKEscape,
          scrollBeforeEdit,
          scrollPreservedAfterEditClose,
          focusReturnedToBottomEditBtn,
          zeroModelFallbackPreservedAddDraft,
          authTabWrapped,
          authShiftTabWrapped,
          authStayedOpenOnInputDrag,
        };
      })()`);

      assert.equal(desktopParityAndStackCheck.hubDesktopWidth, 520);
      assert.equal(desktopParityAndStackCheck.addDesktopWidth, 520);
      assert.equal(desktopParityAndStackCheck.desktopZeroWidthJump, true);
      assert.equal(desktopParityAndStackCheck.desktopZeroLeftEdgeJump, true);
      assert.equal(desktopParityAndStackCheck.hubVisibilityHiddenDuringChild, true);
      assert.equal(desktopParityAndStackCheck.infoTipDismissedWhenCmdKOpened, true);
      assert.equal(desktopParityAndStackCheck.cmdTabWrapped, true);
      assert.equal(desktopParityAndStackCheck.cmdShiftTabWrapped, true);
      assert.equal(desktopParityAndStackCheck.cmdStayedOpenOnInputDrag, true);
      assert.equal(desktopParityAndStackCheck.focusRestoredInsideAddAfterCmdKEscape, true);
      assert.equal(desktopParityAndStackCheck.scrollPreservedAfterEditClose, true);
      assert.equal(desktopParityAndStackCheck.focusReturnedToBottomEditBtn, true);
      assert.equal(desktopParityAndStackCheck.zeroModelFallbackPreservedAddDraft, true);
      assert.equal(desktopParityAndStackCheck.authTabWrapped, true);
      assert.equal(desktopParityAndStackCheck.authShiftTabWrapped, true);
      assert.equal(desktopParityAndStackCheck.authStayedOpenOnInputDrag, true);
    } finally {
      try {
        ws?.close();
      } catch {
        // ignore
      }
      chromeProc?.kill('SIGKILL');
      nextProc?.kill('SIGKILL');
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    }
  }
);
