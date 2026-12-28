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
import { computeNextVaultEntryOnUpdateRouting } from '@hidesign/db';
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

  // Unsaved modified draft (`anthropic` -> `将新增为独立模型`) exposes `返回默认模型` & `添加并设为默认`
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
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(unsavedNewZh.includes('将新增为独立模型'));
  assert.ok(unsavedNewZh.includes('返回默认模型'));
  assert.ok(unsavedNewZh.includes('添加并设为默认'));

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
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assertZeroLeakedCjk('unsaved new draft EN', unsavedNewEn);
  assert.ok(unsavedNewEn.includes('Saving as New Model'));
  assert.ok(unsavedNewEn.includes('Back to default'));
  assert.ok(unsavedNewEn.includes('Add &amp; Set Default'));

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
    usage: null,
    canManageVault: true,
    onSaveVault: asyncNoop,
    onSelectSavedModel: asyncNoop,
    onDeleteSavedModel: asyncNoop,
    onUpdateModelRouting: asyncNoop,
    onClearVault: asyncNoop,
    onClose: noop,
  });
  assert.ok(editingNonDefaultZh.includes('data-saved-model-editing="true"'));
  assert.ok(editingNonDefaultZh.includes('>问答<'));
  assert.ok(editingNonDefaultZh.includes('>生成<'));
  assert.ok(editingNonDefaultZh.includes('data-reset-task-routing="true"'));
  assert.ok(editingNonDefaultZh.includes('>恢复默认<'));
  assert.ok(editingNonDefaultZh.includes('已存模型参数'));
  // Header badge reflects draft.visionSupported === false ("仅文本") instead of stale saved visionSupported === true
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

      // 1. 360px mobile torture check: zero horizontal overflow, zero CJK leak, disambiguated remove tooltips
      const mobileCheck = await evalJs<{
        dlgScrollWidth: number;
        dlgClientWidth: number;
        overflowCount: number;
        dialogText: string;
        removeTitles: string[];
      }>(`(() => {
        const dlg = document.querySelector("[role=dialog]");
        if (!dlg) throw new Error("Dialog not open");
        const dr = dlg.getBoundingClientRect();
        let overflowCount = 0;
        for (const el of dlg.querySelectorAll("*")) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.right > dr.right + 1.5 || r.left < dr.left - 1.5) overflowCount++;
        }
        const removeTitles = [...dlg.querySelectorAll("button[title]")]
          .map((b) => b.getAttribute("title") || "")
          .filter((t) => t.startsWith("Remove "));
        return {
          dlgScrollWidth: dlg.scrollWidth,
          dlgClientWidth: dlg.clientWidth,
          overflowCount,
          dialogText: dlg.textContent || "",
          removeTitles,
        };
      })()`);

      assert.equal(mobileCheck.dlgScrollWidth, mobileCheck.dlgClientWidth);
      assert.equal(mobileCheck.overflowCount, 0);
      assert.equal(CJK_RE.test(mobileCheck.dialogText), false);
      assert.equal(mobileCheck.removeTitles.includes('Remove default'), false);
      assert.ok(mobileCheck.removeTitles.includes('Remove CLI Default · Claude Local'));
      assert.ok(mobileCheck.removeTitles.includes('Remove gpt-4o (Official) · OpenAI'));
      assert.ok(
        mobileCheck.removeTitles.includes(
          'Remove gpt-4o (very-long-enterprise-llm-gateway-primary.example.com) · OpenAI'
        )
      );

      // 2. Simulated HTTP 500 on PATCH /api/settings/byok rolls back optimistic pill selection & shows inline modal error
      const rollbackCheck = await evalJs<{
        darkPillTexts: string[];
        defaultPillText: string;
        hasInlineError: boolean;
        modelInputVal: string;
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
          const dlg = document.querySelector("[role=dialog]");
          const targetBtn = [...dlg.querySelectorAll("button")].find((b) =>
            (b.textContent || "").includes("deepseek-flash")
          );
          if (!targetBtn) throw new Error("Missing deepseek-flash pill");
          targetBtn.click();
          await new Promise((r) => setTimeout(r, 250));
          const pillDivs = [...dlg.querySelectorAll("div.inline-flex")];
          const darkPillTexts = pillDivs
            .filter((el) => el.className.includes("bg-[#181715]"))
            .map((el) => (el.textContent || "").trim());
          const defaultPill = pillDivs.find((el) => (el.textContent || "").includes("Default"));
          const inputs = [...dlg.querySelectorAll("input")];
          return {
            darkPillTexts,
            defaultPillText: (defaultPill?.textContent || "").trim(),
            hasInlineError: (dlg.textContent || "").includes("Failed to switch model"),
            modelInputVal: inputs[0]?.value || "",
          };
        } finally {
          window.fetch = origFetch;
        }
      })()`);

      assert.equal(rollbackCheck.hasInlineError, true);
      assert.equal(rollbackCheck.darkPillTexts.length, 1);
      assert.equal(rollbackCheck.darkPillTexts[0], rollbackCheck.defaultPillText);
      assert.equal(rollbackCheck.modelInputVal, 'gpt-4o');

      // 3. Topbar trigger disambiguates active gateway model; switching Cloud <-> Local tabs disambiguates
      //    non-default saved model ("Saved Model" + "Save & Set Default" + "Back to default") & returns to active relay;
      //    switching Provider in "+ Add Model" never leaks custom gateway Base URL onto unconfigured providers
      const tabAndEntryCheck = await evalJs<{
        triggerText: string;
        triggerTitle: string;
        localHeaderHasSavedModel: boolean;
        localHasSaveAndSetDefault: boolean;
        localHasBackToDefault: boolean;
        localOverflowCount: number;
        localHasCjk: boolean;
        roundtripCloudBaseUrl: string;
        anthropicAddNewBaseUrl: string;
      }>(`(async () => {
        const trigger = document.querySelector("[data-hidesign-model-settings-trigger]");
        const triggerText = (trigger?.textContent || "").trim();
        const triggerTitle = trigger?.getAttribute("title") || "";

        const dlg = document.querySelector("[role=dialog]");
        document.querySelector("[data-model-mode-tab=local]")?.click();
        await new Promise((r) => setTimeout(r, 200));

        const localText = dlg.textContent || "";
        const localDarkPillCount = [...dlg.querySelectorAll("div.inline-flex")].filter((el) =>
          el.className.includes("bg-[#181715]")
        ).length;
        const localEditingOutlineCount = dlg.querySelectorAll("[data-saved-model-editing=true]").length;
        const dr = dlg.getBoundingClientRect();
        let localOverflowCount = 0;
        for (const el of dlg.querySelectorAll("*")) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.right > dr.right + 1.5 || r.left < dr.left - 1.5) localOverflowCount++;
        }

        // Round-trip back to Cloud API must land on the active Default relay profile, NOT the Official profile
        document.querySelector("[data-model-mode-tab=cloud]")?.click();
        await new Promise((r) => setTimeout(r, 150));
        const cloudInputs = [...dlg.querySelectorAll("input")];
        const roundtripCloudBaseUrl = cloudInputs[2]?.value || "";

        // Click "+ Add Model", then switch Provider dropdown from OpenAI to Anthropic (unconfigured)
        const addBtn = [...dlg.querySelectorAll("button")].find((b) =>
          (b.textContent || "").includes("+ Add Model")
        );
        addBtn?.click();
        await new Promise((r) => setTimeout(r, 120));
        const selects = [...dlg.querySelectorAll("select")];
        const providerSelect = selects.find((s) =>
          [...s.options].some((o) => o.value === "anthropic")
        );
        if (!providerSelect) throw new Error("Missing provider select");
        const valSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
        valSetter.call(providerSelect, "anthropic");
        providerSelect.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 120));
        const afterSwitchInputs = [...dlg.querySelectorAll("input")];
        const anthropicAddNewBaseUrl = afterSwitchInputs[2]?.value || "";

        return {
          triggerText,
          triggerTitle,
          localHeaderHasSavedModel: localText.includes("Saved Model"),
          localHasSaveAndSetDefault: localText.includes("Save & Set Default"),
          localHasBackToDefault: localText.includes("Back to default"),
          localDarkPillCount,
          localEditingOutlineCount,
          localOverflowCount,
          localHasCjk: /[\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]/.test(localText),
          roundtripCloudBaseUrl,
          anthropicAddNewBaseUrl,
        };
      })()`);

      assert.equal(
        tabAndEntryCheck.triggerText,
        'gpt-4o (very-long-enterprise-llm-gateway-primary.example.com)'
      );
      assert.equal(
        tabAndEntryCheck.triggerTitle,
        'Active model: gpt-4o (very-long-enterprise-llm-gateway-primary.example.com) · OpenAI'
      );
      assert.equal(tabAndEntryCheck.localHeaderHasSavedModel, true);
      assert.equal(tabAndEntryCheck.localHasSaveAndSetDefault, true);
      assert.equal(tabAndEntryCheck.localHasBackToDefault, true);
      assert.equal(tabAndEntryCheck.localDarkPillCount, 1);
      assert.equal(tabAndEntryCheck.localEditingOutlineCount, 1);
      assert.equal(tabAndEntryCheck.localOverflowCount, 0);
      assert.equal(tabAndEntryCheck.localHasCjk, false);
      assert.equal(
        tabAndEntryCheck.roundtripCloudBaseUrl,
        'https://very-long-enterprise-llm-gateway-primary.example.com/v1'
      );
      assert.equal(tabAndEntryCheck.anthropicAddNewBaseUrl, '');

      // 4. Live header vision badge sync, non-clobbering pill delete while on Local CLI & while typing unsaved key,
      //    task routing Auto-assign + Reset, and 260px ProjectChatPane inline model popover torture check
      const liveSyncAndChatCheck = await evalJs<{
        visionHeaderAfterTextOnly: boolean;
        stayedOnLocalAfterUnrelatedDelete: boolean;
        preservedTypedApiKeyAfterDelete: string;
        hasResetAfterAutoAssign: boolean;
        hasQaPillBadge: boolean;
        hasResetAfterClickReset: boolean;
        chatTriggerHasByTask: boolean;
        chatPopoverOverflowCount: number;
        chatPopoverHasRoutingBanner: boolean;
        chatPopoverHasCjk: boolean;
      }>(`(async () => {
        const dlg = document.querySelector("[role=dialog]");
        // Return to default model first
        const backBtn = [...dlg.querySelectorAll("button")].find((b) =>
          (b.textContent || "").includes("Back to default") || (b.textContent || "").includes("Cancel Add")
        );
        backBtn?.click();
        await new Promise((r) => setTimeout(r, 150));

        // Toggle Image Input -> Text Only and confirm Section 3 header badge updates live from "Supports Images" to "Text Only"
        const textOnlyBtn = [...dlg.querySelectorAll("button")].find(
          (b) => (b.textContent || "").trim() === "Text Only"
        );
        textOnlyBtn?.click();
        await new Promise((r) => setTimeout(r, 100));
        const headerBadges = [...dlg.querySelectorAll("span")].map((s) => (s.textContent || "").trim());
        const keySavedIdx = headerBadges.indexOf("Key saved");
        const visionHeaderAfterTextOnly =
          keySavedIdx >= 0 && headerBadges.slice(keySavedIdx, keySavedIdx + 3).includes("Text Only");

        // Revert toggle back to Supports Images so draft is clean, switch to Local CLI tab, and delete an unrelated Cloud pill
        const supportsImgBtn = [...dlg.querySelectorAll("button")].find(
          (b) => (b.textContent || "").trim() === "Supports Images"
        );
        supportsImgBtn?.click();
        await new Promise((r) => setTimeout(r, 80));
        document.querySelector("[data-model-mode-tab=local]")?.click();
        await new Promise((r) => setTimeout(r, 150));
        const removeOfficialBtn = dlg.querySelector('button[title="Remove gpt-4o (Official) · OpenAI"]');
        removeOfficialBtn?.click();
        await new Promise((r) => setTimeout(r, 300));
        const stayedOnLocalAfterUnrelatedDelete = Boolean(
          dlg.querySelector("[data-local-cli-option=local-codex]")
        );

        // Switch back to Cloud API, type an unsaved API key, then delete an unrelated Local CLI pill -> typed key must survive!
        document.querySelector("[data-model-mode-tab=cloud]")?.click();
        await new Promise((r) => setTimeout(r, 120));
        const apiKeyInput = dlg.querySelector("#hidesign-byok-apikey");
        const inputValSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        inputValSetter.call(apiKeyInput, "sk-unsaved-typing-in-progress");
        apiKeyInput.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 80));
        const removeClaudeCliBtn = dlg.querySelector('button[title="Remove CLI Default · Claude Local"]');
        removeClaudeCliBtn?.click();
        await new Promise((r) => setTimeout(r, 300));
        const preservedTypedApiKeyAfterDelete =
          dlg.querySelector("#hidesign-byok-apikey")?.value || "";

        // Clear typed key, click Auto-assign -> verify Q&A badge & Reset button appear, click Reset -> disappears, then Auto-assign again for chat check
        inputValSetter.call(apiKeyInput, "");
        apiKeyInput.dispatchEvent(new Event("input", { bubbles: true }));
        const autoAssignBtn = [...dlg.querySelectorAll("button")].find(
          (b) => (b.textContent || "").trim() === "Auto-assign"
        );
        autoAssignBtn?.click();
        await new Promise((r) => setTimeout(r, 300));
        const hasResetAfterAutoAssign = Boolean(dlg.querySelector("[data-reset-task-routing=true]"));
        const hasQaPillBadge = [...dlg.querySelectorAll("div.inline-flex span")].some(
          (s) => (s.textContent || "").trim() === "Q&A"
        );
        dlg.querySelector("[data-reset-task-routing=true]")?.click();
        await new Promise((r) => setTimeout(r, 300));
        const hasResetAfterClickReset = Boolean(dlg.querySelector("[data-reset-task-routing=true]"));

        // Re-enable Auto-assign and close modal
        autoAssignBtn?.click();
        await new Promise((r) => setTimeout(r, 300));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise((r) => setTimeout(r, 250));

        // Create a blank project via API and navigate/open it to test ProjectChatPane at 260px desktop split-pane width
        const createRes = await fetch("/api/projects", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Model Popover 260px Audit" }),
        });
        const created = await createRes.json();
        const projId = created.project?.id;

        return {
          projId,
          visionHeaderAfterTextOnly,
          stayedOnLocalAfterUnrelatedDelete,
          preservedTypedApiKeyAfterDelete,
          hasResetAfterAutoAssign,
          hasQaPillBadge,
          hasResetAfterClickReset,
          chatTriggerHasByTask: false,
          chatPopoverOverflowCount: -1,
          chatPopoverHasRoutingBanner: false,
          chatPopoverHasCjk: true,
        };
      })()`);

      assert.equal(liveSyncAndChatCheck.visionHeaderAfterTextOnly, true);
      assert.equal(liveSyncAndChatCheck.stayedOnLocalAfterUnrelatedDelete, true);
      assert.equal(
        liveSyncAndChatCheck.preservedTypedApiKeyAfterDelete,
        'sk-unsaved-typing-in-progress'
      );
      assert.equal(liveSyncAndChatCheck.hasResetAfterAutoAssign, true);
      assert.equal(liveSyncAndChatCheck.hasQaPillBadge, true);
      assert.equal(liveSyncAndChatCheck.hasResetAfterClickReset, false);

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
