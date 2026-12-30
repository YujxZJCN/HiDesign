import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import Link from 'next/link';
import { renderToStaticMarkup } from 'react-dom/server';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  createNewProject,
  flushPendingProjectStoreWrites,
  saveProject,
} from '../packages/db/src/index';
import { streamCloudDesignAgent } from '../packages/agent-core/src/orchestrator';
import { GET as exportProjectGet } from '../apps/web/app/api/projects/[id]/export/route';
import { POST as shareCommentPost } from '../apps/web/app/api/share/[slug]/route';
import {
  buildCustomSpecimenHtml,
  buildWireframePromptDirective,
  collapseProjectToSingleScreen,
  DEFAULT_UI_LOCALE,
  evaluateStageWorkflow,
  formatCollaboratorDisplayName,
  formatDesignSystemTag,
  formatSketchDiffReadablePair,
  formatSketchReadableLines,
  formatVersionTimestamp,
  formatVersionTimestampRange,
  getBranchDisplayLabel,
  getDesignSystemSourceBadgeLabel,
  getWorkspaceRoleDescription,
  getWorkspaceRoleLabel,
  lintProjectAntiSlop,
  localizeDesignSystemDescription,
  localizeSystemVersionLabel,
  mergeAgentResultIntoLatestProject,
  normalizeUiLocale,
  parseCookieHeaderLocale,
  pluralEn,
  resolveRequestUiLocale,
  summarizeVersionDeltaConcise,
  translateUiText,
  UI_LOCALE_COOKIE_NAME,
  UI_LOCALE_HEADER_NAME,
  type ArtifactVersionRecord,
  type AssetCatalog,
  type AuthUser,
  type ByokProviderConfig,
  type ByokVaultStatus,
  type DesignSystemCatalogItem,
  type ProjectRecord,
  type WorkspaceSummary,
} from '../packages/shared/src/index';
import { injectHiDesignPreviewBridges } from '../packages/open-design-kit/src/edit-mode/inject';
import { GenUISurfaceCard } from '../packages/open-design-kit/src/genui/GenUISurfaceCard';
import { PreviewDrawOverlay } from '../packages/open-design-kit/src/draw-overlay/PreviewDrawOverlay';
import { KitLocaleProvider } from '../packages/open-design-kit/src/i18n';
import {
  I18nProvider,
  localizeUiNode,
  RawText,
} from '../apps/web/src/lib/i18n';
import { StudioSelect } from '../apps/web/src/components/od/StudioSelect';
import {
  formatDesignSystemCompactLabel,
  formatDesignSystemDocLabel,
  formatDesignSystemFullName,
  matchesDesignSystemCatalogSearch,
} from '../apps/web/src/lib/designSystemDisplay';
import {
  buildInteractiveMultiPageBundleHtml,
  buildStandaloneInlinedHtml,
} from '../apps/web/src/lib/exporters';
import { buildVersionPreviewSrcDoc } from '../apps/web/src/lib/versionPreviewDoc';
import { LanguageSwitcher } from '../apps/web/src/components/od/LanguageSwitcher';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView';
import { ProjectChatPane } from '../apps/web/src/components/od/ProjectChatPane';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace';
import { ManualEditPanel } from '../apps/web/src/components/od/ManualEditPanel';
import { WireframeStyleSelector } from '../apps/web/src/components/od/WireframeStyleSelector';
import { CommandPaletteModal } from '../apps/web/src/components/od/CommandPaletteModal';
import { VersionTreeModal } from '../apps/web/src/components/od/VersionTreeModal';
import { VersionVisualStage } from '../apps/web/src/components/od/VersionVisualStage';
import {
  AuthModal,
  CritiqueDrawer,
  ModelSettingsModal,
  ShareHandoffModal,
} from '../apps/web/src/components/StudioModals';
import {
  CreateDesignSystemModal,
  DesignSystemPreviewModal,
} from '../apps/web/src/components/od/DesignSystemModals';
import {
  DesignSystemSubscriptionsModal,
  ExtractUrlDesignSystemModal,
  ImportDesignSystemModal,
} from '../apps/web/src/components/od/DesignSystemAcquireModals';
import RootLayout, {
  renderRootLayoutDocument,
  resolveRootLayoutLocale,
} from '../apps/web/app/layout';

const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * Removes only intentional target-language self-names ("中" inside LanguageSwitcher and "简体中文"
 * in CommandPalette's language-switch item) before asserting zero leaked CJK in English mode.
 */
function stripIntentionalTargetLanguageLabels(html: string): string {
  return html
    .replace(
      /<button[^>]*data-hidesign-lang-switcher="true"[\s\S]*?<\/button>/g,
      '<button data-hidesign-lang-switcher="true"></button>'
    )
    .replace(/\ssrcDoc="[^"]*"/gi, '')
    .replace(/\sdata-active-custom-branch="[^"]*"/gi, '')
    .replace(/<option\s+value="[^"]*"/gi, '<option')
    .replace(/Switch Interface Language:\s*简体中文/g, 'Switch Interface Language: Chinese');
}

function assertNoLeakedCjk(surfaceName: string, html: string): void {
  const cleaned = stripIntentionalTargetLanguageLabels(html);
  const match = CJK_RE.exec(cleaned);
  if (match) {
    const idx = match.index;
    const context = cleaned.slice(Math.max(0, idx - 60), Math.min(cleaned.length, idx + 80));
    assert.fail(
      `[${surfaceName}] leaked untranslated CJK "${match[0]}" in English SSR output near:\n${context}`
    );
  }
}

function makeDesignSystems(): DesignSystemCatalogItem[] {
  return [
    {
      slug: 'vercel',
      name: 'Vercel (Geist)',
      category: 'AI 与开发',
      description: '黑白高对比工程质感，单像素细边框与等宽数字排版。',
      tags: ['深色界面', '开发工具'],
      swatch: { accent: '#171717', bg: '#ffffff', ink: '#171717' },
    },
    {
      slug: 'custom-studio',
      name: 'Nordic Craft',
      category: '现代极简',
      description: 'Warm studio neutral palette for editorial product interfaces.',
      tags: ['现代极简'],
      isCustom: true,
      swatch: { accent: '#b84a27', bg: '#faf9f6', ink: '#181715' },
    },
  ];
}

function makeCatalog(): AssetCatalog {
  return {
    designSystems: makeDesignSystems(),
    templates: [],
  };
}

function makeEnglishProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  const now = '2026-12-01T10:00:00.000Z';
  const sketchJson = JSON.stringify({
    elements: [
      {
        id: 'rect-1',
        type: 'rectangle',
        x: 40,
        y: 40,
        width: 360,
        height: 640,
        strokeColor: '#181715',
        backgroundColor: '#ffffff',
      },
      {
        id: 'txt-1',
        type: 'text',
        x: 72,
        y: 80,
        width: 220,
        height: 28,
        text: 'Order Dashboard',
      },
    ],
    appState: { viewBackgroundColor: '#fbfaf7' },
    files: {},
  });

  return {
    id: 'proj-en-1',
    workspaceId: 'ws-en-1',
    name: 'Mercury Commerce Console',
    slug: 'mercury-commerce',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'share-mercury-123',
    shareEnabled: true,
    sketchSceneJson: sketchJson,
    productGraph: {
      brief: 'A focused order fulfillment workspace for independent specialty coffee roasters.',
      activeTensionId: 'dir-a',
      tensionCards: [
        {
          id: 'dir-a',
          poleA: 'Batch Speed',
          poleB: 'Order Accuracy',
          title: 'High-Density Dispatch Desk',
          thesis: 'Prioritize keyboard-driven fulfillment queues with inline packing verification.',
          recommendedDesignSystem: 'vercel',
        },
        {
          id: 'dir-b',
          poleA: 'Calm Overview',
          poleB: 'Live Alerts',
          title: 'Calm Roastery Pulse',
          thesis: 'Highlight daily roast batches first and group exceptions into a quiet digest.',
          recommendedDesignSystem: 'custom-studio',
        },
      ],
      genuiSurfaces: [
        {
          id: 'feat-1',
          stage: 'idea',
          kind: 'multi-choice',
          title: 'Core Product Capabilities',
          subtitle: 'Select the capabilities to ship in the initial workflow.',
          options: [
            {
              id: 'opt-queue',
              label: 'Fulfillment Queue',
              description: 'Filter paid orders by roast batch and carrier cutoff.',
              tag: 'Core',
            },
            {
              id: 'opt-labels',
              label: 'Batch Label Print',
              description: 'Generate shipping labels in one click with weight presets.',
              tag: 'Optional',
            },
          ],
          defaultSelected: ['opt-queue'],
          selectedIds: ['opt-queue'],
        },
      ],
      designSystemSlug: 'vercel',
      wireframeTemplateSlug: 'wireframe-sketch',
      wireframeConfig: {
        style: 'clean-line',
        device: 'desktop',
        layout: 'multi-screen',
      },
      prototypeTemplateSlug: 'web-prototype',
      prototypeConfig: {
        architecture: 'multi-page',
      },
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
        themePolarity: 'auto',
      },
      screens: [
        { id: 'scr-1', title: 'Overview', filePath: 'index.html', navOrder: 0 },
        { id: 'scr-2', title: 'Order Detail', filePath: 'detail.html', navOrder: 1 },
      ],
    },
    files: {
      'index.html':
        '<!doctype html><html><head><title>Overview</title></head><body><main><h1>Overview</h1><a data-nav-target="detail.html" href="detail.html">View Detail</a><a data-nav-target="missing.html" href="missing.html">Missing</a></main></body></html>',
      'detail.html':
        '<!doctype html><html><head><title>Order Detail</title></head><body><main><h1>Order #1042</h1></main></body></html>',
    },
    versions: [
      {
        id: 'ver-1',
        projectId: 'proj-en-1',
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: 'Initial Overview Layout',
        content:
          '<!doctype html><html><head><title>Overview</title></head><body><main><h1>Overview v1</h1></main></body></html>',
        createdAt: '2026-12-01T09:00:00.000Z',
        authorName: 'Alex Rivera',
        authorRole: 'owner',
      },
      {
        id: 'ver-2',
        projectId: 'proj-en-1',
        parentVersionId: 'ver-1',
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: 'Refined Fulfillment Table',
        pinned: true,
        content:
          '<!doctype html><html><head><title>Overview</title></head><body><main><h1>Overview</h1><a data-nav-target="detail.html" href="detail.html">View Detail</a><a data-nav-target="missing.html" href="missing.html">Missing</a></main></body></html>',
        createdAt: '2026-12-01T09:45:00.000Z',
        authorName: 'Alex Rivera',
        authorRole: 'owner',
      },
      {
        id: 'ver-sketch-1',
        projectId: 'proj-en-1',
        parentVersionId: null,
        branchName: 'main',
        stage: 'sketch',
        kind: 'excalidraw_scene',
        filePath: 'sketch.excalidraw.json',
        label: 'Initial Wireframe',
        content: sketchJson,
        createdAt: '2026-12-01T08:30:00.000Z',
      },
    ],
    comments: [
      {
        id: 'cmt-1',
        filePath: 'index.html',
        elementId: 'hd-1',
        elementLabel: 'button · Print Label',
        xPct: 42,
        yPct: 28,
        author: 'Maya Lin',
        body: 'Tighten vertical padding on the batch action bar.',
        status: 'open',
        createdAt: now,
      },
      {
        id: 'cmt-2',
        filePath: 'detail.html',
        elementId: 'hd-2',
        elementLabel: 'h1 · Order #1042',
        xPct: 20,
        yPct: 16,
        author: 'Sam Chen',
        body: 'Add carrier tracking badge next to order number.',
        status: 'resolved',
        createdAt: now,
      },
    ],
    critiques: [
      {
        id: 'crit-1',
        personaName: 'Design Lead',
        personaRole: '交互与视觉总监',
        severity: 'warning',
        filePath: 'index.html',
        title: 'Primary CTA competes with filter pills',
        comment: 'Reduce secondary border contrast so the Dispatch action anchors visual hierarchy.',
        fixPrompt: 'Lower filter pill border opacity and emphasize primary Dispatch button.',
        resolved: false,
      },
      {
        id: 'crit-2',
        personaName: 'Systems Architect',
        personaRole: '设计系统架构师',
        severity: 'opportunity',
        filePath: 'detail.html',
        title: 'Tabular numerals missing on weight column',
        comment: 'Apply font-variant-numeric: tabular-nums to weight and SKU columns.',
        fixPrompt: 'Add tabular-nums to numeric cells.',
        resolved: true,
      },
    ],
    messages: [
      {
        id: 'msg-1',
        role: 'user',
        stage: 'prototype',
        content: 'Build a clean fulfillment overview and order detail flow.',
        createdAt: now,
      },
      {
        id: 'msg-2',
        role: 'assistant',
        stage: 'prototype',
        content: 'Created **Overview** and **Order Detail** with keyboard-friendly batch actions.',
        thinking: 'Organized queue filters above the order table with clear status chips.',
        toolSteps: [
          {
            id: 'step-1',
            toolName: 'write_html',
            label: '编写页面 index.html',
            status: 'done',
          },
        ],
        stageProposal: {
          targetStage: 'prototype',
          buttonLabel: '补全视图状态',
          prompt: 'Author native empty, loading, and error states.',
          reason: 'Add complete lifecycle states for review.',
        },
        createdAt: now,
      },
    ],
    updatedAt: now,
    ...overrides,
  };
}

test('normalizeUiLocale, parseCookieHeaderLocale, resolveRequestUiLocale & pluralEn handle edge cases cleanly', () => {
  assert.equal(DEFAULT_UI_LOCALE, 'zh');
  assert.equal(normalizeUiLocale(undefined), 'zh');
  assert.equal(normalizeUiLocale(''), 'zh');
  assert.equal(normalizeUiLocale('zh-CN'), 'zh');
  assert.equal(normalizeUiLocale('zh_Hans'), 'zh');
  assert.equal(normalizeUiLocale('en'), 'en');
  assert.equal(normalizeUiLocale('EN-US'), 'en');
  assert.equal(normalizeUiLocale('en_GB'), 'en');
  assert.equal(normalizeUiLocale('fr-FR'), 'zh');

  assert.equal(parseCookieHeaderLocale(null), null);
  assert.equal(parseCookieHeaderLocale('foo=bar; theme=dark'), null);
  assert.equal(parseCookieHeaderLocale(`foo=1; ${UI_LOCALE_COOKIE_NAME}=en; bar=2`), 'en');
  assert.equal(parseCookieHeaderLocale(`${UI_LOCALE_COOKIE_NAME}=zh-CN`), 'zh');
  assert.equal(parseCookieHeaderLocale(`${UI_LOCALE_COOKIE_NAME}=%Ebad`), null);

  // Explicit locale overrides header & cookie
  assert.equal(
    resolveRequestUiLocale(
      { [UI_LOCALE_HEADER_NAME]: 'zh', cookie: `${UI_LOCALE_COOKIE_NAME}=zh` },
      'en'
    ),
    'en'
  );
  // Header overrides cookie
  assert.equal(
    resolveRequestUiLocale({
      [UI_LOCALE_HEADER_NAME]: 'en-US',
      cookie: `${UI_LOCALE_COOKIE_NAME}=zh`,
    }),
    'en'
  );
  // Cookie fallback works on standard Headers instance
  const headers = new Headers({ cookie: `${UI_LOCALE_COOKIE_NAME}=en` });
  assert.equal(resolveRequestUiLocale(headers), 'en');

  assert.equal(pluralEn(1, 'screen'), '1 screen');
  assert.equal(pluralEn(3, 'screen'), '3 screens');
  assert.equal(pluralEn('1', 'element'), '1 element');
  assert.equal(pluralEn(0, 'item'), '0 items');
});

test('translateUiText translates static, interpolated, compound, timestamp, diff, and anti-slop strings while preserving whitespace', () => {
  // Fast identity in zh mode or pure ASCII
  assert.equal(translateUiText('分享与导出', 'zh'), '分享与导出');
  assert.equal(translateUiText('Vercel (Geist)', 'en'), 'Vercel (Geist)');

  // Exact + leading/trailing space preservation (critical for icon + text JSX runs)
  assert.equal(translateUiText(' 全部 3 条意见已处理', 'en'), ' All 3 items resolved');
  assert.equal(translateUiText('1 页', 'en'), '1 screen');
  assert.equal(translateUiText('4 页', 'en'), '4 screens');
  assert.equal(translateUiText('1 个项目', 'en'), '1 project');
  assert.equal(translateUiText('12 个项目', 'en'), '12 projects');
  assert.equal(translateUiText('今日运行次数：3 / 20', 'en'), 'Today’s runs: 3 / 20');
  assert.equal(translateUiText('连接成功 · 142ms · 实测支持多模态识图', 'en'), 'Connected · 142ms · Verified multimodal vision');

  // Compound separator translation
  assert.equal(
    translateUiText('较上一版：新增 2 处元素 · 调整 1 处配色', 'en'),
    'vs prev: +2 elements · 1 color updated'
  );

  // Version & Sketch diff helpers in English
  assert.equal(getBranchDisplayLabel('main', 'en'), 'Main');
  assert.equal(getBranchDisplayLabel('backup', 'en'), 'Auto Backup');
  assert.equal(getBranchDisplayLabel('方案-2', 'en'), 'branch-2');

  const nowMs = Date.parse('2026-12-01T10:00:00.000Z');
  assert.equal(formatVersionTimestamp('2026-12-01T09:59:45.000Z', nowMs, 'en').relative, 'Just now');
  assert.equal(formatVersionTimestamp('2026-12-01T09:40:00.000Z', nowMs, 'en').relative, '20m ago');

  // Anti-Slop findings translate cleanly with zero CJK
  const slopAudit = lintProjectAntiSlop({
    'index.html':
      '<!doctype html><html><head><style>.hero{background:linear-gradient(135deg,#6366f1,#a855f7);}</style></head><body><h1>🚀 赋能一站式体验</h1></body></html>',
  });
  assert.ok(slopAudit.allFindings.length >= 2);
  for (const f of slopAudit.allFindings) {
    const titleEn = translateUiText(f.title, 'en');
    const msgEn = translateUiText(f.message, 'en');
    const fixEn = translateUiText(f.fix, 'en');
    assert.equal(CJK_RE.test(titleEn), false, `Untranslated anti-slop title: ${titleEn}`);
    assert.equal(CJK_RE.test(msgEn), false, `Untranslated anti-slop message: ${msgEn}`);
    assert.equal(CJK_RE.test(fixEn), false, `Untranslated anti-slop fix: ${fixEn}`);
  }

  // RBAC & Design system taxonomy helpers
  assert.equal(getWorkspaceRoleLabel('owner', { isWorkspaceOwner: true }, 'en'), 'Owner');
  assert.equal(getWorkspaceRoleLabel('viewer', undefined, 'en'), 'Viewer');
  assert.equal(CJK_RE.test(getWorkspaceRoleDescription('editor', undefined, 'en')), false);
  assert.equal(translateUiText('AI 与开发', 'en'), 'AI & Dev');
  assert.equal(getDesignSystemSourceBadgeLabel(makeDesignSystems()[0], 'en'), 'Built-in');
  assert.equal(getDesignSystemSourceBadgeLabel(makeDesignSystems()[1], 'en'), 'Custom');

  // Cross-language design system search works in both zh and en
  const vercelItem = makeDesignSystems()[0];
  assert.equal(matchesDesignSystemCatalogSearch(vercelItem, 'developer'), true);
  assert.equal(matchesDesignSystemCatalogSearch(vercelItem, 'ai & dev'), true);
  assert.equal(matchesDesignSystemCatalogSearch(vercelItem, '开发'), true);
  assert.equal(CJK_RE.test(formatDesignSystemCompactLabel('vercel', makeDesignSystems(), 'en')), false);
  assert.equal(CJK_RE.test(formatDesignSystemFullName('vercel', makeDesignSystems(), 'en')), false);
  assert.equal(
    CJK_RE.test(formatDesignSystemDocLabel('vercel', makeDesignSystems(), 'DESIGN.md', ' · ', 'en')),
    false
  );
});

test('localizeUiNode coalesces contiguous scalar runs while strictly protecting <RawText>, data-i18n-raw, <code>, and input value', () => {
  const tree = React.createElement(
    'div',
    { title: '分享与导出' },
    React.createElement('span', { className: 'badge' }, React.createElement('svg', null), ' 全部 ', 5, ' 条意见已处理'),
    React.createElement('h2', null, React.createElement(RawText, null, '首页')),
    React.createElement('p', { 'data-i18n-raw': true }, '取消冗余步骤'),
    React.createElement('code', null, 'const label = "保存配置";'),
    React.createElement('input', { value: '删除旧按钮', placeholder: '搜索项目名称或简报...', readOnly: true })
  );

  const htmlEn = renderToStaticMarkup(localizeUiNode(tree, 'en') as React.ReactElement);
  assert.match(htmlEn, /title="Share &amp; Export"/);
  assert.match(htmlEn, /> All 5 items resolved<\/span>/);
  // User-authored strings that collide with UI dictionary keys MUST stay verbatim!
  assert.match(htmlEn, /<h2>首页<\/h2>/);
  assert.match(htmlEn, /<p data-i18n-raw="true">取消冗余步骤<\/p>/);
  assert.match(htmlEn, /<code>const label = &quot;保存配置&quot;;<\/code>/);
  assert.match(htmlEn, /value="删除旧按钮"/);
  assert.match(htmlEn, /placeholder="Search project name or brief\.\.\."/);

  // zh mode is exact identity
  assert.equal(localizeUiNode(tree, 'zh'), tree);
});

test('SSR English mode renders zero leaked CJK across Chrome, Home, Projects, Design Systems, Chat, Workspace (all 3 stages), Modals, Command Palette & Version Studio', () => {
  const noop = () => {};
  const asyncNoop = async () => {};
  const catalog = makeCatalog();
  const project = makeEnglishProject();
  const workflow = evaluateStageWorkflow(project);
  const byok: ByokProviderConfig = { provider: 'openai', model: 'gpt-4o', apiKey: '' };
  const vaultStatus: ByokVaultStatus = {
    configured: true,
    provider: 'openai',
    model: 'gpt-4o',
    keyPreview: 'sk-•••99',
  };
  const user: AuthUser = {
    id: 'u-1',
    email: 'alex@studio.dev',
    name: 'Alex Rivera',
    role: 'owner',
    workspaceId: 'ws-en-1',
    workspaceName: 'Mercury Design Team',
    isWorkspaceOwner: true,
  };
  const workspaces: WorkspaceSummary[] = [
    {
      id: 'ws-en-1',
      name: 'Mercury Design Team',
      slug: 'mercury-design',
      role: 'owner',
      isOwner: true,
      isCurrent: true,
      memberCount: 4,
      projectCount: 2,
    },
  ];

  const renderEn = (el: React.ReactElement) =>
    renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: 'en' }, el));

  // 1. LanguageSwitcher + WorkspaceChrome
  const switcherHtml = renderEn(React.createElement(LanguageSwitcher, { variant: 'chrome' }));
  assert.match(switcherHtml, /data-hidesign-lang-switcher="true"/);
  assert.match(switcherHtml, /data-active-locale="en"/);

  const chromeHtml = renderEn(
    React.createElement(WorkspaceChrome, {
      activeView: 'project',
      activeProjectId: project.id,
      openProjectIds: [project.id],
      projects: [project],
      railOpen: true,
      isLiveModel: true,
      modelLabel: 'GPT-4o',
      authMode: 'multi-user',
      authRequired: true,
      user,
      canWriteProject: true,
      onToggleRail: noop,
      onGoHome: noop,
      onSelectProjectTab: noop,
      onCloseProjectTab: noop,
      onOpenNewProject: noop,
      onOpenCommandPalette: noop,
      onOpenModelSettings: noop,
      onOpenAuth: noop,
    })
  );
  assert.match(chromeHtml, /data-hidesign-lang-switcher="true"/);
  assertNoLeakedCjk('WorkspaceChrome', chromeHtml);

  // 2. EntryHomeView across all 3 sections ('home', 'projects', 'design-systems')
  for (const section of ['home', 'projects', 'design-systems'] as const) {
    const homeHtml = renderEn(
      React.createElement(EntryHomeView, {
        railOpen: true,
        section,
        projects: [project],
        catalog,
        tokensBySlug: {},
        isLiveModel: true,
        modelLabel: 'GPT-4o',
        creating: false,
        selectedDesignSystemSlug: 'vercel',
        onChangeSection: noop,
        onOpenProject: noop,
        onRenameProject: asyncNoop,
        onDuplicateProject: asyncNoop,
        onDeleteProject: asyncNoop,
        onCreateFromHero: asyncNoop,
        onPreviewDesignSystem: noop,
        onEditDesignSystem: noop,
        onDuplicateDesignSystem: noop,
        onOpenCreateDesignSystem: noop,
        onOpenExtractUrlDesignSystem: noop,
        onOpenImportDesignSystem: noop,
        onOpenSubscriptionsModal: noop,
        onOpenModelSettings: noop,
      })
    );
    assertNoLeakedCjk(`EntryHomeView(${section})`, homeHtml);
  }

  // 3. ProjectChatPane across all 3 stages
  for (const stage of ['idea', 'sketch', 'prototype'] as const) {
    const chatHtml = renderEn(
      React.createElement(ProjectChatPane, {
        project: { ...project, activeStage: stage },
        stage,
        workflow,
        activeFilePath: 'index.html',
        catalog,
        byok,
        vaultProvider: 'openai',
        streaming: {
          active: false,
          thinking: '',
          text: '',
          toolSteps: [],
        },
        queuedItems: [],
        quotedContext: 'button · Dispatch Queue',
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
      })
    );
    assertNoLeakedCjk(`ProjectChatPane(${stage})`, chatHtml);
  }

  // 4. ProjectRightWorkspace across 'idea', 'sketch', 'prototype' (with Files sidebar open) & Code view
  for (const stage of ['idea', 'sketch', 'prototype'] as const) {
    const wsHtml = renderEn(
      React.createElement(ProjectRightWorkspace, {
        project: { ...project, activeStage: stage },
        stage,
        workflow,
        chatCollapsed: true,
        catalog,
        designMd: '# Design Spec',
        tokensCss: ':root { --bg: #ffffff; --fg: #171717; --accent: #171717; }',
        saving: false,
        agentBusy: false,
        isLiveModel: true,
        openCritiqueCount: 1,
        defaultShowFiles: true,
        onExpandChat: noop,
        onChangeStage: noop,
        onSelectTension: noop,
        onUpdateTension: noop,
        onShuffleTension: noop,
        onSelectDesignSystem: noop,
        onPreviewDesignSystem: noop,
        onOpenCreateDesignSystem: noop,
        onOpenExtractUrlDesignSystem: noop,
        onOpenImportDesignSystem: noop,
        onSelectWireframeTemplate: noop,
        onChangeWireframeConfig: noop,
        onUpdateBrief: noop,
        onSyncSketchFromIdea: asyncNoop,
        onSyncPrototypeFromIdea: asyncNoop,
        onSyncPrototypeFromSketch: asyncNoop,
        onDismissSketchDrift: noop,
        onDismissPrototypeDrift: noop,
        onGenerateWireframeSketch: asyncNoop,
        onSketchSceneChange: noop,
        onSaveSketch: asyncNoop,
        onSelectScreenFile: noop,
        onAddScreenFile: noop,
        onRenameScreenFile: noop,
        onDeleteScreenFile: noop,
        onUpdateTweaks: noop,
        onCommitManualEdit: noop,
        onSubmitDrawAnnotation: asyncNoop,
        onCreateCanvasComment: asyncNoop,
        onResolveComment: asyncNoop,
        onDeleteComment: asyncNoop,
        onQuoteToChat: noop,
        onDigestAllComments: noop,
        onToggleCritique: noop,
        onToggleVersions: noop,
        onOpenShare: noop,
      })
    );
    assertNoLeakedCjk(`ProjectRightWorkspace(${stage})`, wsHtml);
  }

  // 5. ManualEditPanel & WireframeStyleSelector
  const manualHtml = renderEn(
    React.createElement(ManualEditPanel, {
      target: {
        id: 'hd-btn-1',
        kind: 'button',
        tagName: 'button',
        className: 'primary',
        label: 'button.primary',
        text: 'Dispatch Order',
        rect: { x: 16, y: 24, width: 140, height: 36 },
        fields: { text: 'Dispatch Order' },
        isLayoutContainer: true,
        canEditText: true,
        outerHtml: '<button class="primary">Dispatch Order</button>',
        attributes: {},
        styles: {
          fontFamily: 'Inter',
          color: '#ffffff',
          backgroundColor: '#181715',
          borderColor: 'transparent',
          borderStyle: 'solid',
          border: '0px',
          borderTopWidth: '0px',
          borderRightWidth: '0px',
          borderBottomWidth: '0px',
          borderLeftWidth: '0px',
          fontSize: '14px',
          fontWeight: '600',
          lineHeight: '20px',
          letterSpacing: '0px',
          width: '140px',
          height: '36px',
          minHeight: '0px',
          textAlign: 'center',
          borderRadius: '8px',
          padding: '8px 16px',
          paddingTop: '8px',
          paddingRight: '16px',
          paddingBottom: '8px',
          paddingLeft: '16px',
          margin: '0px',
          marginTop: '0px',
          marginRight: '0px',
          marginBottom: '0px',
          marginLeft: '0px',
          transform: 'none',
          display: 'inline-flex',
          flexDirection: 'row',
          justifyContent: 'center',
          alignItems: 'center',
          gap: '8px',
          opacity: '1',
        },
        ancestors: [{ id: 'hd-header', tagName: 'header', kind: 'container', label: 'header' }],
        children: [{ id: 'hd-span', tagName: 'span', kind: 'text', label: 'span' }],
      },
      onPreviewStyles: noop,
      onPreviewText: noop,
      onApplyPatch: noop,
      onQuoteToChat: noop,
      onClose: noop,
    })
  );
  assertNoLeakedCjk('ManualEditPanel', manualHtml);

  const wfSelectorHtml = renderEn(
    React.createElement(WireframeStyleSelector, {
      templates: [
        { id: 'wireframe-sketch', name: '手绘草图', stage: 'sketch', description: '' },
        { id: 'wireframe-greybox', name: '灰盒结构', stage: 'sketch', description: '' },
        { id: 'wireframe-annotated', name: '标注线框', stage: 'sketch', description: '' },
      ],
      activeSlug: 'wireframe-sketch',
      onSelect: noop,
    })
  );
  assertNoLeakedCjk('WireframeStyleSelector', wfSelectorHtml);

  // 6. Modals: ModelSettingsModal, AuthModal (login & signed-in AccountWorkspacePanel), ShareHandoffModal, CritiqueDrawer
  const modelModalHtml = renderEn(
    React.createElement(ModelSettingsModal, {
      open: true,
      config: byok,
      vaultStatus,
      usage: { date: '2026-12-01', agentRuns: 4, dailyRunLimit: 50, estimatedTokens: 1200 },
      onSaveVault: asyncNoop,
      onClearVault: asyncNoop,
      onClose: noop,
    })
  );
  assertNoLeakedCjk('ModelSettingsModal', modelModalHtml);

  const authLoginHtml = renderEn(
    React.createElement(AuthModal, {
      open: true,
      user: null,
      authMode: 'multi-user',
      authRequired: true,
      authCapabilities: {
        mode: 'multi-user',
        authRequired: true,
        passwordConfigured: false,
        allowSignup: true,
        inviteRequired: false,
        sharedWorkspace: false,
        proxyHeaderEnabled: false,
      },
      onAuthed: noop,
      onLogout: asyncNoop,
      onClose: noop,
    })
  );
  assert.match(authLoginHtml, /data-hidesign-lang-switcher="true"/);
  assertNoLeakedCjk('AuthModal(login)', authLoginHtml);

  const authAccountHtml = renderEn(
    React.createElement(AuthModal, {
      open: true,
      user,
      workspaces,
      authMode: 'multi-user',
      authRequired: true,
      onAuthed: noop,
      onLogout: asyncNoop,
      onClose: noop,
    })
  );
  assertNoLeakedCjk('AuthModal(AccountWorkspacePanel)', authAccountHtml);

  const shareModalHtml = renderEn(
    React.createElement(ShareHandoffModal, {
      open: true,
      project,
      designSystem: catalog.designSystems[0],
      designMd: '# Spec',
      tokensCss: ':root { --bg: #fff; }',
      onClose: noop,
      onDigestComments: noop,
    })
  );
  assertNoLeakedCjk('ShareHandoffModal', shareModalHtml);

  const critiqueHtml = renderEn(
    React.createElement(CritiqueDrawer, {
      open: true,
      critiques: project.critiques,
      activeStage: 'prototype',
      hasPrototypeFiles: true,
      files: project.files,
      screens: project.productGraph.screens,
      activeFilePath: 'index.html',
      isLiveModel: true,
      onRunReview: noop,
      onFixAntiSlop: noop,
      onClose: noop,
      onFixCritique: noop,
      onFixAllCritiques: noop,
    })
  );
  assertNoLeakedCjk('CritiqueDrawer', critiqueHtml);

  // 7. Design System Modals & Command Palette & Version Studio
  const dsPreviewHtml = renderEn(
    React.createElement(DesignSystemPreviewModal, {
      open: true,
      item: catalog.designSystems[1],
      onApply: noop,
      onClose: noop,
    })
  );
  assertNoLeakedCjk('DesignSystemPreviewModal', dsPreviewHtml);

  const dsCreateHtml = renderEn(
    React.createElement(CreateDesignSystemModal, {
      open: true,
      byok,
      onCreated: noop,
      onClose: noop,
    })
  );
  assertNoLeakedCjk('CreateDesignSystemModal', dsCreateHtml);

  const dsExtractHtml = renderEn(
    React.createElement(ExtractUrlDesignSystemModal, {
      open: true,
      byok,
      isLiveModel: true,
      onCreated: noop,
      onClose: noop,
    })
  );
  assertNoLeakedCjk('ExtractUrlDesignSystemModal', dsExtractHtml);

  const dsImportHtml = renderEn(
    React.createElement(ImportDesignSystemModal, {
      open: true,
      onImported: noop,
      onClose: noop,
    })
  );
  assertNoLeakedCjk('ImportDesignSystemModal', dsImportHtml);

  const dsSubHtml = renderEn(
    React.createElement(DesignSystemSubscriptionsModal, {
      open: true,
      defaultGuideOpen: true,
      subscriptions: [
        {
          id: 'sub-1',
          name: 'Studio Feed',
          url: 'https://example.com/feed.json',
          autoSync: true,
          itemCount: 3,
          syncedSlugs: ['ocean'],
          lastSyncedAt: '2026-12-01T09:59:30.000Z',
          createdAt: '2026-12-01T08:00:00.000Z',
        },
      ],
      onSubscriptionsChanged: noop,
      onClose: noop,
    })
  );
  assertNoLeakedCjk('DesignSystemSubscriptionsModal', dsSubHtml);

  const cmdHtml = renderEn(
    React.createElement(CommandPaletteModal, {
      open: true,
      projects: [project],
      activeProject: project,
      designSystems: catalog.designSystems,
      workspaces,
      authMode: 'multi-user',
      onClose: noop,
      onOpenProject: noop,
      onNewProject: noop,
      onChangeStage: noop,
      onSelectDesignSystem: noop,
      onOpenModelSettings: noop,
      onOpenShare: noop,
      onToggleCritique: noop,
      onToggleVersions: noop,
    })
  );
  assert.match(cmdHtml, /Switch Interface Language/);
  assertNoLeakedCjk('CommandPaletteModal', cmdHtml);

  const vtreeHtml = renderEn(
    React.createElement(VersionTreeModal, {
      open: true,
      projectName: project.name,
      versions: project.versions,
      currentFiles: project.files,
      currentSketchJson: project.sketchSceneJson,
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      screens: project.productGraph.screens,
      entryFilePath: 'index.html',
      tokensCss: ':root { --bg: #fff; }',
      tweaks: project.productGraph.tweaks,
      onClose: noop,
      onRestore: noop,
      onFork: noop,
      onCreateSnapshot: noop,
    })
  );
  assertNoLeakedCjk('VersionTreeModal', vtreeHtml);

  // 7b. VersionVisualStage across ALL 6 inspection modes for both prototype and sketch
  const sketchBefore = JSON.stringify({
    elements: [
      { id: 'r1', type: 'rectangle', x: 20, y: 20, width: 320, height: 480, strokeColor: '#181715', backgroundColor: '#ffffff' },
    ],
    appState: {},
    files: {},
  });
  for (const mode of ['preview', 'split', 'slider', 'overlay', 'summary', 'code'] as const) {
    const vStageProtoHtml = renderEn(
      React.createElement(VersionVisualStage, {
        kind: 'prototype',
        viewMode: mode,
        viewport: 'desktop',
        syncScroll: true,
        beforeLabel: 'Initial Overview Layout',
        beforeContent: project.versions[0].content,
        beforeFilePath: 'index.html',
        afterLabel: 'Refined Fulfillment Table',
        afterContent: project.versions[1].content,
        afterFilePath: 'index.html',
        inspectedContent: project.versions[1].content,
        inspectedLabel: 'Refined Fulfillment Table',
        inspectedFilePath: 'index.html',
        tokensCss: ':root { --bg: #fff; --fg: #171717; --accent: #171717; }',
        tweaks: project.productGraph.tweaks,
      })
    );
    assertNoLeakedCjk(`VersionVisualStage(prototype:${mode})`, vStageProtoHtml);

    const vStageSketchHtml = renderEn(
      React.createElement(VersionVisualStage, {
        kind: 'sketch',
        viewMode: mode,
        viewport: 'desktop',
        syncScroll: true,
        beforeLabel: 'Wireframe v1',
        beforeContent: sketchBefore,
        afterLabel: 'Wireframe v2',
        afterContent: project.sketchSceneJson,
        inspectedContent: project.sketchSceneJson,
        inspectedLabel: 'Wireframe v2',
        tokensCss: ':root { --bg: #fff; }',
        tweaks: project.productGraph.tweaks,
      })
    );
    assertNoLeakedCjk(`VersionVisualStage(sketch:${mode})`, vStageSketchHtml);
  }

  // 8. Open-Design-Kit components (GenUISurfaceCard + PreviewDrawOverlay)
  const genuiHtml = renderToStaticMarkup(
    React.createElement(
      KitLocaleProvider,
      { locale: 'en' },
      React.createElement(GenUISurfaceCard, {
        spec: project.productGraph.genuiSurfaces[0],
        variant: 'canvas',
        onChangeSelection: noop,
        onUpdateOption: noop,
        onAddOption: noop,
      })
    )
  );
  assertNoLeakedCjk('GenUISurfaceCard', genuiHtml);

  const drawHtml = renderToStaticMarkup(
    React.createElement(
      KitLocaleProvider,
      { locale: 'en' },
      React.createElement(
        PreviewDrawOverlay,
        {
          active: true,
          onClose: noop,
          onSubmitAnnotation: asyncNoop,
        },
        React.createElement('div', null, 'Canvas Host')
      )
    )
  );
  assertNoLeakedCjk('PreviewDrawOverlay', drawHtml);
});

test('User-authored Chinese content (project name, brief, direction cards, screen titles, comments) stays 100% verbatim in English UI mode', () => {
  const noop = () => {};
  const asyncNoop = async () => {};
  // Deliberately pick user strings that match exact keys in ZH_TO_EN_EXACT ("首页", "个人资料", "取消", "保存配置")
  const zhUserProject = makeEnglishProject({
    name: '首页',
    productGraph: {
      ...makeEnglishProject().productGraph,
      brief: '保存配置',
      screens: [{ id: 's1', title: '个人资料', filePath: 'index.html', navOrder: 0 }],
    },
    comments: [
      {
        id: 'c-user-zh',
        filePath: 'index.html',
        elementId: 'e1',
        elementLabel: 'button',
        xPct: 30,
        yPct: 40,
        author: '林溪',
        body: '取消',
        status: 'open',
        createdAt: '2026-12-01T10:00:00.000Z',
      },
    ],
  });

  const shareEnHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(ShareHandoffModal, {
        open: true,
        project: zhUserProject,
        designSystem: makeCatalog().designSystems[0],
        designMd: '# Spec',
        tokensCss: ':root{}',
        onClose: noop,
        onDigestComments: noop,
      })
    )
  );

  // UI chrome is English...
  assert.match(shareEnHtml, /Share &amp; Handoff/);
  assert.match(shareEnHtml, /Public Review Link/);
  // ...while user-authored Chinese strings that collide with dictionary keys stay untouched!
  assert.match(shareEnHtml, /个人资料/);
  assert.match(shareEnHtml, /林溪/);
  assert.match(shareEnHtml, />取消<\/p>/);

  const homeProjectsHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(EntryHomeView, {
        railOpen: false,
        section: 'projects',
        projects: [zhUserProject],
        catalog: makeCatalog(),
        tokensBySlug: {},
        isLiveModel: true,
        modelLabel: 'GPT-4o',
        creating: false,
        onChangeSection: noop,
        onOpenProject: noop,
        onRenameProject: asyncNoop,
        onDuplicateProject: asyncNoop,
        onDeleteProject: asyncNoop,
        onCreateFromHero: asyncNoop,
        onPreviewDesignSystem: noop,
        onOpenCreateDesignSystem: noop,
        onOpenModelSettings: noop,
      })
    )
  );
  // Project card keeps user project title "首页" and brief "保存配置" instead of translating to "Home" / "Save Configuration"
  assert.match(homeProjectsHtml, />首页</);
  assert.match(homeProjectsHtml, />保存配置</);
});

test('Preview iframe bridge, VersionPreviewDoc & Exporters localize fallback chrome and support live HIDESIGN_SET_LOCALE hot-sync', () => {
  const rawHtml = '<!doctype html><html><body><form><button type="submit">Go</button></form></body></html>';
  const injectedEn = injectHiDesignPreviewBridges(rawHtml, {
    stateMode: 'empty',
    locale: 'en',
  });
  assert.match(injectedEn, /currentLocale\s*=\s*"en"/);
  assert.match(injectedEn, /HIDESIGN_SET_LOCALE/);
  assert.match(injectedEn, /Fallback Empty State/);
  assert.match(injectedEn, /Form submitted \(Prototype preview\)|Form submitted/i);

  const stripScripts = (s: string) => s.replace(/<script\b[\s\S]*?<\/script>/gi, '');

  const versionDocEn = buildVersionPreviewSrcDoc(
    rawHtml,
    ':root{}',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'slot-a',
    {
      viewState: 'error',
      locale: 'en',
    }
  );
  assert.match(versionDocEn, /Snapshot has no native error state|Fallback/i);
  assert.match(versionDocEn, /HIDESIGN_SET_LOCALE/);
  assert.equal(CJK_RE.test(stripScripts(versionDocEn)), false);

  const project = makeEnglishProject();
  const multiDeckEn = buildInteractiveMultiPageBundleHtml(project, ':root{}', 'en');
  assert.match(multiDeckEn, /lang="en"/);
  assert.match(multiDeckEn, /Prototype Screens/);
  assert.equal(CJK_RE.test(stripScripts(multiDeckEn)), false);

  const singleProject = makeEnglishProject({
    productGraph: {
      ...project.productGraph,
      screens: [{ id: 'scr-1', title: 'Overview', filePath: 'index.html', navOrder: 0 }],
    },
    files: { 'index.html': rawHtml },
  });
  const singleDemoEn = buildInteractiveMultiPageBundleHtml(singleProject, ':root{}', 'en');
  assert.match(singleDemoEn, /Interactive Prototype Preview/);
  assert.equal(CJK_RE.test(stripScripts(singleDemoEn)), false);

  const inlinedHtml = buildStandaloneInlinedHtml(rawHtml, ':root{}', project.productGraph.tweaks);
  assert.equal(CJK_RE.test(inlinedHtml), false);
});

test('UI/UX layout & typography contracts prevent English overflow, fix screen-rename "取消" truncation, and pre-paint <html lang>', async () => {
  const root = process.cwd();
  const [globalsCss, layoutTsx, sketchCanvasTsx, versionTreeTsx, rightWsTsx] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/app/globals.css'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/app/layout.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/VersionTreeModal.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
  ]);

  // 1. Pre-paint <html lang> + data-locale script in RootLayout
  assert.match(layoutTsx, /hidesign_locale/);
  assert.match(layoutTsx, /document\.documentElement\.lang/);

  // 2. Latin vs CJK optical typography rules in globals.css
  assert.match(globalsCss, /html:lang\(en\)/);

  // 3. Widened context menus + Excalidraw langCode sync so English items never wrap/clip
  assert.match(versionTreeTsx, /min-w-44\s+w-max\s+whitespace-nowrap/);
  assert.match(sketchCanvasTsx, /langCode=\{isEn\s*\?\s*'en'\s*:\s*'zh-CN'\}/);

  // 4. Screen rename cancel button truncation bug ("消" -> "取消") is fixed
  assert.doesNotMatch(rightWsTsx, />\s*消\s*<\/button>/);
});

test('Export API route & Cloud Agent orchestrator honor locale="en" end-to-end in isolated data dir', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-i18n-e2e-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const prevDbUrl = process.env.DATABASE_URL;
  process.env.HIDESIGN_DATA_DIR = tempDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  process.env.DATABASE_URL = '';

  try {
    const created = await createNewProject('Studio Billing', 'Clean billing portal', {
      workspaceId: 'ws-demo',
    });
    const seeded = makeEnglishProject({
      id: created.id,
      workspaceId: created.workspaceId,
    });
    await saveProject(seeded);

    // 1. Export route resolves English via cookie header
    const resCookie = await exportProjectGet(
      new Request(`http://localhost:3000/api/projects/${created.id}/export?format=interactive-bundle`, {
        headers: { cookie: `${UI_LOCALE_COOKIE_NAME}=en` },
      }),
      { params: Promise.resolve({ id: created.id }) }
    );
    assert.equal(resCookie.status, 200);
    const bundleHtml = await resCookie.text();
    assert.match(bundleHtml, /<html lang="en">/);
    assert.match(bundleHtml, /Prototype Screens/);

    // 2. Cloud Agent orchestrator emits English tool-step labels when locale='en'
    const mockModel = new MockLanguageModelV1({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: 'Refined the billing overview layout.' },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { promptTokens: 40, completionTokens: 12 },
            },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      }),
    });

    const stepLabels: string[] = [];
    const result = await streamCloudDesignAgent(
      seeded,
      {
        projectId: seeded.id,
        stage: 'prototype',
        prompt: 'Tighten spacing on the overview header.',
        locale: 'en',
      },
      (ev) => {
        if (ev.type === 'tool_start' || ev.type === 'tool_done') {
          stepLabels.push(ev.step.label);
        }
      },
      undefined,
      {
        model: mockModel,
        label: 'mock-gpt-4o',
        provider: 'openai',
        visionSupported: true,
      }
    );

    assert.ok(stepLabels.length >= 1, 'Expected at least load_context tool step');
    for (const lbl of stepLabels) {
      assert.equal(CJK_RE.test(lbl), false, `Expected English tool step label, got: ${lbl}`);
    }
    assert.match(result.reply, /Refined the billing overview layout/);

    // 3. Non-vision degradation notice & tool-only empty-prose fallback reply stay 100% English
    let emptyProseStep = 0;
    const emptyProseModel = new MockLanguageModelV1({
      doStream: async () => {
        emptyProseStep += 1;
        return {
          stream: simulateReadableStream({
            chunks:
              emptyProseStep === 1
                ? [
                    {
                      type: 'tool-call',
                      toolCallType: 'function',
                      toolCallId: 'tc-1',
                      toolName: 'write_html',
                      args: JSON.stringify({
                        filePath: 'index.html',
                        title: 'Overview',
                        label: 'Refined Overview Layout',
                        html: '<!doctype html><html><head><title>Overview</title></head><body><main><h1>Updated Overview</h1></main></body></html>',
                      }),
                    },
                    {
                      type: 'finish',
                      finishReason: 'tool-calls',
                      usage: { promptTokens: 40, completionTokens: 20 },
                    },
                  ]
                : [
                    {
                      type: 'finish',
                      finishReason: 'stop',
                      usage: { promptTokens: 50, completionTokens: 2 },
                    },
                  ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const nonVisionResult = await streamCloudDesignAgent(
      seeded,
      {
        projectId: seeded.id,
        stage: 'prototype',
        prompt: 'Update overview based on reference image.',
        locale: 'en',
        referenceImages: [
          {
            name: 'ref.png',
            mimeType: 'image/png',
            dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          },
        ],
      },
      () => {},
      undefined,
      {
        model: emptyProseModel,
        label: 'mock-text-only',
        provider: 'openai',
        visionSupported: false,
      }
    );
    assert.equal(CJK_RE.test(nonVisionResult.reply), false, `Expected pure English reply, got: ${nonVisionResult.reply}`);
    assert.match(nonVisionResult.reply, /does not support image input/i);
    assert.match(nonVisionResult.reply, /Completed:/);

    // 4. Public Share comment POST stamps English guest author & screen label when x-hidesign-locale='en'
    const shareRes = await shareCommentPost(
      new Request(`http://localhost:3000/api/share/${seeded.shareSlug}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [UI_LOCALE_HEADER_NAME]: 'en',
        },
        body: JSON.stringify({
          text: 'Great hierarchy on the dispatch table.',
        }),
      }),
      { params: Promise.resolve({ slug: seeded.shareSlug! }) }
    );
    assert.equal(shareRes.status, 201);
    const shareJson = (await shareRes.json()) as { project: ProjectRecord };
    assert.equal(shareJson.project.comments[0]?.author, 'Guest Reviewer');
    assert.equal(shareJson.project.comments[0]?.elementLabel, 'Whole Screen');
  } finally {
    await flushPendingProjectStoreWrites(tempDir).catch(() => undefined);
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Review Regressions: prefix-shadowing, semicolon compounds, custom specimen HTML, Viewer read-only SSR, multi-screen VersionTree filter, identical code diff, and custom branch preservation', () => {
  const noop = () => {};
  const asyncNoop = async () => {};

  // 1. Specific regex rules must NEVER be shadowed by generic KEY_VALUE_PREFIXES
  assert.equal(
    translateUiText('主题：跟随规范（只读角色不可修改）', 'en'),
    'Theme: Auto (read-only)'
  );
  assert.equal(
    translateUiText('创建者：Alex Rivera（所有者）', 'en'),
    'Author: Alex Rivera (Owner)'
  );

  // 2. Fullwidth semicolon compound tooltips & whitespace before parentheses
  const compoundScreensTooltip = translateUiText(
    '页面与链接（检测到 1 处未创建的跨页跳转；页面架构已设为单页，当前仍有 2 个独立页面）',
    'en'
  );
  assert.equal(CJK_RE.test(compoundScreensTooltip), false, compoundScreensTooltip);
  assert.equal(translateUiText('全部页面 (2)', 'en'), 'All Screens (2)');

  // 3. Anti-slop negative tracking ("设置了西文负字距 letter-spacing: ..."), identical code diff, and backend/modal diagnostics
  const negTrackEn = translateUiText(
    '中文标题（<h1>）设置了西文负字距 letter-spacing: -0.04em，汉字等宽方块容易显得拥挤。',
    'en'
  );
  assert.equal(CJK_RE.test(negTrackEn), false, negTrackEn);
  assert.equal(
    translateUiText('两个版本的源代码完全一致', 'en'),
    'Source code is identical between both snapshots'
  );
  assert.equal(
    translateUiText('两个版本的结构清单完全一致', 'en'),
    'Wireframe structure is identical between both snapshots'
  );
  for (const errSample of [
    '保存失败 (500)，请检查网络或重新登录',
    '提交失败 (400)',
    '导入来源：W3C Design Tokens（github.com）',
    '画布底色色值格式无效（支持 #RGB / #RRGGBB、rgb()/rgba()、hsl() 或 oklch()）',
    '画布底色取色器',
    '将 #38bdf8 设为主强调色',
    '该邮箱已被注册，请直接登录',
    '邀请码无效或已过期',
    '未检测到可用的 API Key',
    '请先填入 API Key 或保存至服务端密钥保险箱后再测试。',
    '文件名 index.html 已存在',
    '未找到目标元素：hd-btn-1',
    '追加线框元素（+4，共 12 个，2 个待续画）',
    '更新产品简报、产品方向、产品功能（3 项）',
  ]) {
    const tr = translateUiText(errSample, 'en');
    assert.equal(CJK_RE.test(tr), false, `Expected pure English for "${errSample}", got: "${tr}"`);
  }

  // 4. Custom branch names overlapping UI dictionary keys ("首页") stay verbatim while auto "方案-2" localizes
  assert.match(
    translateUiText('当前分支：首页 · 点击打开版本树与快照（视觉对比、分支与回溯）', 'en'),
    /Active branch: 首页/
  );
  assert.match(
    translateUiText('当前分支：方案-2 · 点击打开版本树与快照（视觉对比、分支与回溯）', 'en'),
    /Active branch: branch-2/
  );
  assert.equal(CJK_RE.test(buildWireframePromptDirective('wireframe-sketch', { device: 'mobile', layout: 'multi-flow' }, 'en')), false);

  // 5. buildCustomSpecimenHtml renders pure English body & supports live HIDESIGN_SET_LOCALE hot-sync
  const specimenEn = buildCustomSpecimenHtml({
    name: 'Nordic Craft',
    category: '现代极简',
    description: 'Warm neutral system.',
    tokensCss: ':root { --bg: #faf9f6; --surface: #ffffff; --fg: #181715; --accent: #b84a27; --radius-md: 10px; }',
    locale: 'en',
  });
  const stripScripts = (s: string) => s.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  assert.match(specimenEn, /<html lang="en">/);
  assert.match(specimenEn, /Component &amp; Interactive State Specimen|Component & Interactive State Specimen/);
  assert.match(specimenEn, /HIDESIGN_SET_LOCALE/);
  assert.equal(CJK_RE.test(stripScripts(specimenEn)), false);

  // 6. SSR stress-test: Viewer read-only + stale upstream drift + multi-page VersionTree + identical code diff + imported DesignSystem edit mode
  const renderEn = (el: React.ReactElement) =>
    renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: 'en' }, el));

  const baseProj = makeEnglishProject();
  const multiVerProject: ProjectRecord = {
    ...baseProj,
    stageSync: {
      sketchSyncedIdeaHash: 'stale-idea-1',
      prototypeSyncedIdeaHash: 'stale-idea-2',
      prototypeSyncedSketchRev: 'stale-sketch-1',
    },
    productGraph: {
      ...baseProj.productGraph,
      prototypeConfig: { architecture: 'single-spa' },
    },
    versions: [
      ...baseProj.versions,
      {
        id: 'ver-detail-branch',
        projectId: baseProj.id,
        parentVersionId: null,
        branchName: '方案-2',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'detail.html',
        label: 'Detail Branch Snapshot',
        content: baseProj.files['detail.html'],
        createdAt: '2026-12-01T09:50:00.000Z',
        createdByUserId: 'u-1',
        createdByName: 'Alex Rivera',
        createdByRole: 'owner',
      },
    ],
    activeVersionByKey: {
      'prototype_html:index.html': 'ver-2',
      'prototype_html:detail.html': 'ver-detail-branch',
    },
  };
  const multiWf = evaluateStageWorkflow(multiVerProject);

  for (const stage of ['idea', 'sketch', 'prototype'] as const) {
    const roWsHtml = renderEn(
      React.createElement(ProjectRightWorkspace, {
        project: { ...multiVerProject, activeStage: stage, activeScreenFilePath: 'detail.html' },
        stage,
        workflow: multiWf,
        chatCollapsed: false,
        catalog: makeCatalog(),
        designMd: '# Spec',
        tokensCss: ':root{}',
        saving: true,
        agentBusy: true,
        agentStage: 'sketch',
        agentStatusLabel: 'HiDesign 整理思路中...',
        isLiveModel: false,
        openCritiqueCount: 1,
        defaultShowFiles: true,
        canWriteProject: false,
        canWriteDesignSystem: false,
        canManageComments: false,
        canManageVault: false,
        collabPeers: [
          {
            clientId: 'peer-1',
            userId: 'u-2',
            userName: 'Sam',
            stage: 'prototype',
            color: { stroke: '#0ea5e9', fill: '#e0f2fe' },
          },
        ],
        onExpandChat: noop,
        onChangeStage: noop,
        onSelectTension: noop,
        onUpdateTension: noop,
        onShuffleTension: noop,
        onSelectDesignSystem: noop,
        onPreviewDesignSystem: noop,
        onOpenCreateDesignSystem: noop,
        onSelectWireframeTemplate: noop,
        onChangeWireframeConfig: noop,
        onUpdateBrief: noop,
        onSyncSketchFromIdea: asyncNoop,
        onSyncPrototypeFromIdea: asyncNoop,
        onSyncPrototypeFromSketch: asyncNoop,
        onDismissSketchDrift: noop,
        onDismissPrototypeDrift: noop,
        onGenerateWireframeSketch: asyncNoop,
        onSketchSceneChange: noop,
        onSaveSketch: asyncNoop,
        onSelectScreenFile: noop,
        onAddScreenFile: noop,
        onRenameScreenFile: noop,
        onDeleteScreenFile: noop,
        onUpdateTweaks: noop,
        onCommitManualEdit: noop,
        onSubmitDrawAnnotation: asyncNoop,
        onCreateCanvasComment: asyncNoop,
        onResolveComment: asyncNoop,
        onDeleteComment: asyncNoop,
        onQuoteToChat: noop,
        onDigestAllComments: noop,
        onToggleCritique: noop,
        onToggleVersions: noop,
        onOpenShare: noop,
      })
    );
    assertNoLeakedCjk(`ProjectRightWorkspace(readonly+drift:${stage})`, roWsHtml);
    if (stage === 'prototype') {
      assert.match(roWsHtml, /branch-2/);
    }
  }

  const multiVtreeHtml = renderEn(
    React.createElement(VersionTreeModal, {
      open: true,
      projectName: multiVerProject.name,
      versions: multiVerProject.versions,
      currentFiles: {
        ...multiVerProject.files,
        'index.html': '<!doctype html><html><body><h1>Unsaved Change</h1></body></html>',
      },
      currentSketchJson: multiVerProject.sketchSceneJson,
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      screens: multiVerProject.productGraph.screens,
      entryFilePath: 'index.html',
      tokensCss: ':root{}',
      tweaks: multiVerProject.productGraph.tweaks,
      readOnly: true,
      authMode: 'accounts',
      currentUserId: 'u-1',
      onClose: noop,
      onRestore: noop,
      onFork: noop,
      onCreateSnapshot: noop,
    })
  );
  assert.match(multiVtreeHtml, /All Screens \(2\)/);
  assertNoLeakedCjk('VersionTreeModal(multi-screen+readonly+unsaved)', multiVtreeHtml);

  const identicalCodeHtml = renderEn(
    React.createElement(VersionVisualStage, {
      kind: 'prototype',
      viewMode: 'code',
      viewport: 'desktop',
      syncScroll: true,
      beforeLabel: 'v1',
      beforeContent: '<!doctype html><html><body><h1>Same</h1></body></html>',
      beforeFilePath: 'index.html',
      afterLabel: 'v2',
      afterContent: '<!doctype html><html><body><h1>Same</h1></body></html>',
      afterFilePath: 'index.html',
      compareOptions: [
        { id: 'v1', label: 'v1' },
        { id: 'v2', label: 'v2' },
      ],
      beforeSelectedId: 'v1',
      afterSelectedId: 'v2',
      onSelectBeforeId: noop,
      onSelectAfterId: noop,
      tokensCss: ':root{}',
      tweaks: multiVerProject.productGraph.tweaks,
    })
  );
  assert.match(identicalCodeHtml, /Source code is identical between both snapshots/);
  assertNoLeakedCjk('VersionVisualStage(identical-code)', identicalCodeHtml);

  const splitWithSelectHtml = renderEn(
    React.createElement(VersionVisualStage, {
      kind: 'prototype',
      viewMode: 'split',
      viewport: 'desktop',
      syncScroll: true,
      beforeLabel: 'v1',
      beforeContent: '<!doctype html><html><body><h1>Before</h1></body></html>',
      beforeFilePath: 'index.html',
      afterLabel: 'v2',
      afterContent: '<!doctype html><html><body><h1>After</h1></body></html>',
      afterFilePath: 'index.html',
      compareOptions: [
        { id: 'v1', label: 'v1' },
        { id: 'v2', label: 'v2' },
      ],
      beforeSelectedId: 'v1',
      afterSelectedId: 'v2',
      onSelectBeforeId: noop,
      onSelectAfterId: noop,
      tokensCss: ':root{}',
      tweaks: multiVerProject.productGraph.tweaks,
    })
  );
  assert.match(splitWithSelectHtml, /Select Base Version A/);
  assert.match(splitWithSelectHtml, /Select Compare Version B/);
  assertNoLeakedCjk('VersionVisualStage(split-with-options)', splitWithSelectHtml);

  const importedDsHtml = renderEn(
    React.createElement(DesignSystemPreviewModal, {
      open: true,
      item: {
        ...makeDesignSystems()[1],
        source: {
          type: 'import',
          format: 'W3C Design Tokens',
          url: 'https://github.com/acme/tokens',
        },
      },
      initialTab: 'edit',
      canWriteDesignSystem: true,
      canApply: true,
      onApply: noop,
      onClose: noop,
    })
  );
  assert.match(importedDsHtml, /Imported from: W3C Design Tokens \(github\.com\)/);
  assertNoLeakedCjk('DesignSystemPreviewModal(imported+edit)', importedDsHtml);

  // Next.js <Link> children must be localized by localizeUiNode while preserving <RawText>
  const linkTreeHtml = renderToStaticMarkup(
    localizeUiNode(
      React.createElement(
        'div',
        null,
        React.createElement(Link, { href: '/' }, '返回首页重新登录或找回密码'),
        React.createElement(
          Link,
          { href: '/p/demo' },
          React.createElement('span', null, '←'),
          ' 返回工作区'
        ),
        React.createElement(
          Link,
          { href: '/p/raw' },
          React.createElement(RawText, null, '首页')
        )
      ),
      'en'
    ) as React.ReactElement
  );
  assert.match(linkTreeHtml, /Back to Home to sign in or request a new link/);
  assert.match(linkTreeHtml, /Back to Studio/);
  assert.match(linkTreeHtml, />首页<\/a>/);

  // StudioSelect flattens <option><RawText>...</RawText></option> cleanly while preserving user text
  const studioSelectHtml = renderEn(
    React.createElement(
      StudioSelect,
      { value: 'index.html', 'aria-label': '按页面筛选' },
      React.createElement('option', { value: 'all' }, '全部页面 (2)'),
      React.createElement(
        'option',
        { value: 'index.html' },
        React.createElement(RawText, null, '首页'),
        ' (已移除)'
      )
    )
  );
  assert.match(studioSelectHtml, /aria-label="Filter by screen"/);
  assert.match(studioSelectHtml, /<option value="all">All Screens \(2\)<\/option>/);
  assert.match(studioSelectHtml, /<option value="index\.html" selected="">首页 \(Removed\)<\/option>/);
});

test('Round 2 Visual & UX Polish: modal geometry, single-row toolbars, collaborator initials, VersionTree, style tags, stageProposal & SSR serverLocale', async () => {
  const noop = () => {};
  const asyncNoop = async () => {};
  const asyncBoolNoop = async () => true;
  const renderEn = (node: React.ReactNode) =>
    renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: 'en' }, node));

  // 1. Collaborator default local/guest peer names vs custom user names
  assert.equal(formatCollaboratorDisplayName('本地工作室', 'en'), 'Local User');
  assert.equal(formatCollaboratorDisplayName('本地用户', 'en'), 'Local User');
  assert.equal(formatCollaboratorDisplayName('已解锁工作区', 'en'), 'Local User');
  assert.equal(formatCollaboratorDisplayName('本地协作者', 'en'), 'Local Collaborator');
  assert.equal(formatCollaboratorDisplayName('本地访客 #2', 'en'), 'Local Guest #2');
  assert.equal(formatCollaboratorDisplayName('访客 9f2a', 'en'), 'Guest 9f2a');
  // Real custom Chinese or dictionary-colliding user names MUST stay verbatim
  assert.equal(formatCollaboratorDisplayName('林溪', 'en'), '林溪');
  assert.equal(formatCollaboratorDisplayName('首页', 'en'), '首页');
  assert.equal(formatCollaboratorDisplayName('Alex Chen', 'en'), 'Alex Chen');
  assert.equal(formatCollaboratorDisplayName('', 'en'), '');
  assert.equal(formatCollaboratorDisplayName(undefined, 'en'), '');
  assert.equal(formatCollaboratorDisplayName('本地工作室', 'zh'), '本地工作室');

  // Verify ProjectRightWorkspace presence pill renders "L" (not "本") for default local peer
  // while preserving custom peer initial "林"
  const baseProj = makeEnglishProject();
  const sketchSceneWithFrame = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [
      {
        id: 'frm-1',
        type: 'rectangle',
        x: 40,
        y: 40,
        width: 360,
        height: 640,
        isDeleted: false,
      },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
  const sketchProj: ProjectRecord = {
    ...baseProj,
    activeStage: 'sketch',
    sketchSceneJson: sketchSceneWithFrame,
  };
  const workspaceSketchHtml = renderEn(
    React.createElement(ProjectRightWorkspace, {
      project: sketchProj,
      stage: 'sketch',
      workflow: evaluateStageWorkflow(sketchProj),
      chatCollapsed: false,
      catalog: {
        designSystems: makeDesignSystems(),
        templates: [
          { id: 'wireframe-sketch', name: '手绘白板' },
          { id: 'wireframe-greybox', name: '平整灰盒' },
          { id: 'wireframe-annotated', name: '规格标注' },
        ],
      },
      tokensCss: ':root{}',
      isLiveModel: true,
      agentBusy: false,
      agentStage: null,
      saving: false,
      canWriteProject: true,
      collabPeers: [
        {
          clientId: 'c-local',
          userId: 'u-local',
          userName: '本地工作室',
          stage: 'sketch',
          color: { stroke: '#db2777', background: '#fce7f3' },
          updatedAt: Date.now(),
        },
        {
          clientId: 'c-custom',
          userId: 'u-lin',
          userName: '林溪',
          stage: 'prototype',
          screenFilePath: 'index.html',
          color: { stroke: '#2563eb', background: '#dbeafe' },
          updatedAt: Date.now(),
        },
      ],
      onToggleChatCollapsed: noop,
      onChangeStage: noop,
      onUpdateBrief: noop,
      onSelectTension: noop,
      onUpdateTension: noop,
      onShuffleTension: noop,
      onSelectDesignSystem: noop,
      onPreviewDesignSystem: noop,
      onOpenCreateDesignSystem: noop,
      onOpenModelSettings: noop,
      onSelectWireframeTemplate: noop,
      onChangeWireframeConfig: noop,
      onSketchSceneChange: noop,
      onSaveSketch: asyncNoop,
      onGenerateWireframeSketch: asyncNoop,
      onSyncSketchFromIdea: asyncNoop,
      onDismissSketchDrift: noop,
      onBuildPrototypeFromSketch: asyncNoop,
      onSyncPrototypeFromIdea: asyncNoop,
      onDismissPrototypeDrift: noop,
      onUpdateTweaks: noop,
      onCommitManualEdit: noop,
      onAddComment: noop,
      onToggleResolveComment: noop,
      onDeleteComment: noop,
      onBatchDigestComments: noop,
      onSubmitDrawAnnotation: noop,
      onQuoteToChat: noop,
      onSelectScreenFile: noop,
      onAddBlankScreen: noop,
      onFixRuntimeError: noop,
    })
  );
  assert.doesNotMatch(workspaceSketchHtml, />本<\/span>/);
  assert.match(workspaceSketchHtml, /title="Local User · 2 Sketch"/);
  assert.match(workspaceSketchHtml, />L<\/span>/);
  assert.match(workspaceSketchHtml, /title="林溪 · 3 Prototype"/);
  assert.match(workspaceSketchHtml, />林<\/span>/);

  // Stage 2 Sketch compact single-row toolbar labels + full descriptive tooltip
  assert.match(workspaceSketchHtml, />Style<\/span>/);
  assert.match(workspaceSketchHtml, />Multi-Screen<\/button>/);
  assert.match(workspaceSketchHtml, />Regenerate<\/span>/);
  assert.match(
    workspaceSketchHtml,
    /title="Regenerate wireframe with current style, device &amp; layout settings"/
  );

  // 2. DesignSystemSubscriptionsModal & ImportDesignSystemModal layout & button overflow protection
  const subsHtml = renderEn(
    React.createElement(DesignSystemSubscriptionsModal, {
      open: true,
      canWriteDesignSystem: true,
      subscriptions: [
        {
          id: 'sub-1',
          name: 'Google Labs Showcase',
          url: 'github:google-labs-code/stitch-examples',
          status: 'ok',
          autoSync: true,
          itemCount: 3,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
          lastSyncedAt: '2026-12-04T22:00:00.000Z',
        },
      ],
      onClose: noop,
      onSubscriptionsChanged: noop,
    })
  );
  assert.match(subsHtml, /max-w-\[740px\]/);
  assert.match(subsHtml, /sm:grid-cols-\[minmax\(0,1fr\)_200px_auto\]/);
  assert.match(subsHtml, /placeholder="Feed name \(optional, auto-detected\)"/);
  assert.match(subsHtml, /h-7 shrink-0 items-center gap-1 whitespace-nowrap[^>]*>.*Sync All/);
  assertNoLeakedCjk('DesignSystemSubscriptionsModal', subsHtml);

  const importHtml = renderEn(
    React.createElement(ImportDesignSystemModal, {
      open: true,
      onClose: noop,
      onImported: noop,
    })
  );
  assert.match(importHtml, /sm:w-64/);
  assert.match(importHtml, /Auto-detect category/);
  assert.match(importHtml, /h-8 shrink-0 items-center gap-1\.5 whitespace-nowrap[^>]*>.*Parse &amp; Preview/);
  assertNoLeakedCjk('ImportDesignSystemModal', importHtml);

  // 3. ModelSettingsModal (Hub + Child Editor Dialog + Onboarding) & ShareHandoffModal & CommandPaletteModal layout contracts
  const modelModalHtml = renderEn(
    React.createElement(ModelSettingsModal, {
      open: true,
      config: { provider: 'openai', apiKey: '', model: 'gpt-4o' },
      vaultStatus: {
        configured: true,
        activeId: 'm1',
        provider: 'openai',
        model: 'gpt-4o',
        maskedKey: 'sk-****',
        items: [],
      },
      usage: { date: '2026-12-01', agentRuns: 2, dailyRunLimit: 50, estimatedTokens: 800 },
      onSaveVault: asyncNoop,
      onClearVault: asyncNoop,
      onClose: noop,
    })
  );
  assert.match(modelModalHtml, /max-w-\[520px\]/);
  assert.match(modelModalHtml, /whitespace-nowrap[^>]*>\+ Add Model<\/button>/);
  assert.match(modelModalHtml, /whitespace-nowrap[^>]*>Edit<\/button>/);
  assert.equal(modelModalHtml.includes('Test Connection'), false);
  assertNoLeakedCjk('ModelSettingsModal Hub', modelModalHtml);

  const modelEditorModalHtml = renderEn(
    React.createElement(ModelSettingsModal, {
      open: true,
      config: { provider: 'openai', apiKey: '', model: 'gpt-4o' },
      vaultStatus: {
        configured: true,
        provider: 'openai',
        model: 'gpt-4o',
        keyPreview: 'sk-****',
      },
      initialEditorTarget: { mode: 'edit', modelId: 'openai::gpt-4o' },
      usage: null,
      onSaveVault: asyncNoop,
      onClearVault: asyncNoop,
      onClose: noop,
    })
  );
  assert.match(modelEditorModalHtml, /max-w-\[520px\]/);
  assert.match(modelEditorModalHtml, /whitespace-nowrap[^>]*>.*Test Connection/);
  assert.match(modelEditorModalHtml, /whitespace-nowrap[^>]*>.*Save Changes/);
  assertNoLeakedCjk('ModelSettingsModal Child Editor', modelEditorModalHtml);

  const modelOnboardingHtml = renderEn(
    React.createElement(ModelSettingsModal, {
      open: true,
      config: { provider: 'openai', apiKey: '', model: '' },
      vaultStatus: { configured: false },
      usage: null,
      onSaveVault: asyncNoop,
      onClearVault: asyncNoop,
      onClose: noop,
    })
  );
  assert.match(modelOnboardingHtml, /whitespace-nowrap[^>]*>.*Test Connection/);
  assert.match(modelOnboardingHtml, /whitespace-nowrap[^>]*>.*Save Configuration/);
  assertNoLeakedCjk('ModelSettingsModal Onboarding', modelOnboardingHtml);

  const shareModalHtml = renderEn(
    React.createElement(ShareHandoffModal, {
      open: true,
      project: baseProj,
      designSystem: makeDesignSystems()[0],
      tokensCss: ':root{}',
      designMd: '# Spec',
      onClose: noop,
      onDigestComments: noop,
    })
  );
  assert.match(shareModalHtml, /max-w-5xl/);
  assert.match(shareModalHtml, />Link &amp; Review<\/button>/);
  assert.match(shareModalHtml, />Export Bundles<\/button>/);
  assert.match(shareModalHtml, />MCP Manifest<\/button>/);
  assertNoLeakedCjk('ShareHandoffModal', shareModalHtml);

  const cmdPaletteHtml = renderEn(
    React.createElement(CommandPaletteModal, {
      open: true,
      projects: [baseProj],
      activeProject: baseProj,
      designSystems: makeDesignSystems(),
      canWriteProject: true,
      canWriteDesignSystem: true,
      authMode: 'accounts',
      authRequired: true,
      workspaces: [],
      onClose: noop,
      onOpenProject: noop,
      onNewProject: noop,
      onChangeStage: noop,
      onSelectDesignSystem: noop,
      onOpenDesignSystems: noop,
      onOpenExtractUrlDesignSystem: noop,
      onOpenImportDesignSystem: noop,
      onOpenSubscriptionsModal: noop,
      onOpenModelSettings: noop,
      onOpenShare: noop,
      onOpenAuth: noop,
    })
  );
  assert.match(cmdPaletteHtml, /max-w-\[600px\]/);
  assert.match(cmdPaletteHtml, />From website URL</);
  assert.match(cmdPaletteHtml, />External feeds</);
  assert.match(cmdPaletteHtml, />Workspaces &amp; roles</);
  assertNoLeakedCjk('CommandPaletteModal', cmdPaletteHtml);

  // 4. DesignSystemLibrary search placeholder & auto-generated Chinese style/palette tags
  assert.equal(formatDesignSystemTag('近黑深色', 'en'), 'Near-Black Dark');
  assert.equal(formatDesignSystemTag('亮黄点睛', 'en'), 'Bright Yellow Accent');
  assert.equal(formatDesignSystemTag('低对比表面', 'en'), 'Low-Contrast Surface');
  assert.equal(formatDesignSystemTag('高对比', 'en'), 'High Contrast');
  assert.equal(formatDesignSystemTag('冰蓝点睛', 'en'), 'Ice Blue Accent');
  assert.equal(formatDesignSystemTag('暖灰表面', 'en'), 'Warm Gray Surface');
  assert.equal(formatDesignSystemTag('高对比卡片', 'en'), 'High-Contrast Cards');

  const customExtractedDs: DesignSystemCatalogItem = {
    slug: 'custom-extracted-dark',
    name: 'Noir Pulse',
    category: 'AI 与开发',
    description: 'Dark console palette',
    isCustom: true,
    tags: ['近黑深色', '亮黄点睛', '低对比表面'],
    source: { type: 'url-extract', url: 'https://example.com' },
    swatch: { accent: '#facc15', bg: '#0b0b0c', ink: '#f5f5f4' },
  };
  assert.equal(matchesDesignSystemCatalogSearch(customExtractedDs, 'yellow accent'), true);
  assert.equal(matchesDesignSystemCatalogSearch(customExtractedDs, 'low-contrast'), true);

  const dsLibHtml = renderEn(
    React.createElement(EntryHomeView, {
      section: 'design-systems',
      projects: [],
      catalog: {
        designSystems: [...makeDesignSystems(), customExtractedDs],
        templates: [],
      },
      selectedDesignSystemSlug: 'custom-extracted-dark',
      onSelectDesignSystem: noop,
      canWriteProject: true,
      canWriteDesignSystem: true,
      isLiveModel: true,
      modelLabel: 'GPT-4o',
      creating: false,
      onChangeSection: noop,
      onOpenProject: noop,
      onRenameProject: asyncNoop,
      onDuplicateProject: asyncNoop,
      onDeleteProject: asyncNoop,
      onCreateFromHero: asyncNoop,
      onPreviewDesignSystem: noop,
      onOpenCreateDesignSystem: noop,
      onOpenModelSettings: noop,
    })
  );
  assert.match(dsLibHtml, /placeholder="Search name, category, tags, domain, or theme\.\.\."/);
  assert.match(dsLibHtml, />Near-Black Dark</);
  assert.match(dsLibHtml, />Bright Yellow Accent</);
  assert.match(dsLibHtml, />Low-Contrast Surface</);
  assertNoLeakedCjk('EntryHomeView(design-systems+custom-tags)', dsLibHtml);

  // 5. VersionTreeModal: "Grouped Edits" chip, concise burst timestamp ranges, deterministic machine labels vs custom user labels
  const nowRef = new Date(2026, 11, 5, 18, 0, 0).getTime();
  assert.equal(
    formatVersionTimestampRange(
      new Date(2026, 11, 4, 22, 50, 0).toISOString(),
      new Date(2026, 11, 4, 22, 52, 0).toISOString(),
      nowRef,
      'en'
    ).relative,
    'Yesterday 22:50–22:52'
  );
  assert.equal(
    formatVersionTimestampRange(
      new Date(nowRef - 25 * 60 * 1000).toISOString(),
      new Date(nowRef - 22 * 60 * 1000).toISOString(),
      nowRef,
      'en'
    ).relative,
    '25–22m ago'
  );
  assert.equal(
    formatVersionTimestampRange(
      new Date(nowRef - 12 * 60 * 1000).toISOString(),
      new Date(nowRef - 10 * 1000).toISOString(),
      nowRef,
      'en'
    ).relative,
    '12m–now'
  );
  assert.equal(
    formatVersionTimestampRange('invalid-date', 'invalid-date', nowRef, 'en').relative,
    'Just now'
  );

  // Deterministic machine-generated snapshot labels localize in English
  assert.equal(localizeSystemVersionLabel('调整位移 (od-el-11)', 'en'), 'Adjust position (od-el-11)');
  assert.equal(
    localizeSystemVersionLabel('直改文字 (h1) + 样式 (h1.color/fontSize)', 'en'),
    'Direct edit: text (h1) + styles (h1.color/fontSize)'
  );
  assert.equal(localizeSystemVersionLabel('修改文案 (od-el-3)', 'en'), 'Edit text (od-el-3)');
  assert.equal(localizeSystemVersionLabel('还原文案 (od-el-3)', 'en'), 'Revert text (od-el-3)');
  assert.equal(localizeSystemVersionLabel('重置元素 (<div>)', 'en'), 'Reset element (<div>)');
  assert.equal(localizeSystemVersionLabel('移除元素 <section>', 'en'), 'Remove element <section>');
  assert.equal(
    localizeSystemVersionLabel('手动编辑前自动备份（首页）', 'en'),
    'Auto-backup before manual edit (Home)'
  );
  assert.equal(
    localizeSystemVersionLabel('手写源码更新 (index.html)', 'en'),
    'Manual HTML edit (index.html)'
  );
  assert.equal(
    localizeSystemVersionLabel('按草图生成可交互原型', 'en'),
    'Build interactive prototype from sketch'
  );
  assert.equal(
    localizeSystemVersionLabel('按草图生成可交互原型（方案-a1b）', 'en'),
    'Build interactive prototype from sketch (Option-a1b)'
  );
  // Custom user-typed snapshot labels (even dictionary-colliding ones) MUST stay verbatim!
  assert.equal(localizeSystemVersionLabel('首页', 'en'), '首页');
  assert.equal(localizeSystemVersionLabel('保存配置', 'en'), '保存配置');
  assert.equal(localizeSystemVersionLabel('客户评审版 v2', 'en'), '客户评审版 v2');

  const liveNow = new Date();
  const yesterdayIsoAt = (hour: number, minute: number) =>
    new Date(
      liveNow.getFullYear(),
      liveNow.getMonth(),
      liveNow.getDate() - 1,
      hour,
      minute,
      0,
      0
    ).toISOString();

  const verBurstList: ArtifactVersionRecord[] = [
    {
      id: 'v-milestone',
      projectId: baseProj.id,
      parentVersionId: null,
      branchName: 'main',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: '按草图生成可交互原型',
      pinned: true,
      content: '<!doctype html><html><body><h1>Base</h1></body></html>',
      createdAt: yesterdayIsoAt(14, 40),
      createdByUserId: 'u-local',
      createdByName: '本地工作室',
    },
    {
      id: 'v-burst-1',
      projectId: baseProj.id,
      parentVersionId: 'v-milestone',
      branchName: 'manual-edit',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: '调整位移 (od-el-1)',
      content: '<!doctype html><html><body><h1>E1</h1></body></html>',
      createdAt: yesterdayIsoAt(14, 50),
      createdByUserId: 'u-local',
      createdByName: '本地工作室',
    },
    {
      id: 'v-burst-2',
      projectId: baseProj.id,
      parentVersionId: 'v-burst-1',
      branchName: 'manual-edit',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: '直改文字 (h1)',
      content: '<!doctype html><html><body><h1>E2</h1></body></html>',
      createdAt: yesterdayIsoAt(14, 51),
      createdByUserId: 'u-local',
      createdByName: '本地工作室',
    },
    {
      id: 'v-burst-3',
      projectId: baseProj.id,
      parentVersionId: 'v-burst-2',
      branchName: 'manual-edit',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: '手写源码更新 (index.html)',
      content: '<!doctype html><html><body><h1>E3</h1></body></html>',
      createdAt: yesterdayIsoAt(14, 52),
      createdByUserId: 'u-local',
      createdByName: '本地工作室',
    },
    {
      id: 'v-burst-4',
      projectId: baseProj.id,
      parentVersionId: 'v-burst-3',
      branchName: 'manual-edit',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: '修改文案 (od-el-4)',
      content: '<!doctype html><html><body><h1>E4</h1></body></html>',
      createdAt: yesterdayIsoAt(14, 53),
      createdByUserId: 'u-local',
      createdByName: '本地工作室',
    },
    {
      id: 'v-burst-5',
      projectId: baseProj.id,
      parentVersionId: 'v-burst-4',
      branchName: 'manual-edit',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: '重置元素 (<div>)',
      content: '<!doctype html><html><body><h1>E5</h1></body></html>',
      createdAt: yesterdayIsoAt(14, 54),
      createdByUserId: 'u-local',
      createdByName: '本地工作室',
    },
    {
      id: 'v-burst-6',
      projectId: baseProj.id,
      parentVersionId: 'v-burst-5',
      branchName: 'manual-edit',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: '移除元素 <aside>',
      content: '<!doctype html><html><body><h1>E6</h1></body></html>',
      createdAt: yesterdayIsoAt(14, 55),
      createdByUserId: 'u-local',
      createdByName: '本地工作室',
    },
    {
      id: 'v-custom-zh',
      projectId: baseProj.id,
      parentVersionId: 'v-burst-6',
      branchName: 'main',
      stage: 'prototype',
      kind: 'prototype_html',
      filePath: 'index.html',
      label: '客户演示定稿',
      pinned: true,
      content: '<!doctype html><html><body><h1>Final</h1></body></html>',
      createdAt: yesterdayIsoAt(15, 0),
      createdByUserId: 'u-local',
      createdByName: '本地工作室',
    },
  ];
  const versionModalHtml = renderEn(
    React.createElement(VersionTreeModal, {
      open: true,
      versions: verBurstList,
      currentSketchJson: '',
      currentFiles: baseProj.files,
      screens: baseProj.productGraph.screens,
      entryFilePath: 'index.html',
      activeStage: 'prototype',
      activeFilePath: 'index.html',
      activeVersionByKey: { 'prototype_html:index.html': 'v-custom-zh' },
      tokensCss: ':root{}',
      tweaks: baseProj.productGraph.tweaks,
      canWriteProject: true,
      authMode: 'none',
      onClose: noop,
      onRestore: asyncBoolNoop,
    })
  );
  assert.match(versionModalHtml, />Grouped Edits<\/button>/);
  assert.doesNotMatch(versionModalHtml, />grouped edits<\/button>/);
  assert.match(versionModalHtml, /Yesterday 14:50–14:54/);
  assert.doesNotMatch(versionModalHtml, /Yester\.\.\./);
  assert.match(versionModalHtml, /Build interactive prototype from sketch/);
  assert.match(versionModalHtml, /Local User/);
  assert.doesNotMatch(versionModalHtml, />本地工作室</);
  // Custom user-authored Chinese snapshot label stays verbatim!
  assert.match(versionModalHtml, />客户演示定稿</);

  // 6. ProjectChatPane stageProposal & button-triggered displayContent patterns vs verbatim user chat
  assert.equal(
    translateUiText('将当前多页面流程合并为单页 SPA', 'en'),
    'Consolidate multi-page screens into a single-file SPA'
  );
  assert.equal(
    translateUiText('切至 3 原型并将当前多页面流程合并为单页 SPA', 'en'),
    'Switch to 3 Prototype & Consolidate multi-page screens into a single-file SPA'
  );
  assert.equal(
    translateUiText('切至 2 草图并绘制线框', 'en'),
    'Switch to 2 Sketch & Draw Wireframe'
  );

  const chatProj: ProjectRecord = {
    ...baseProj,
    messages: [
      {
        id: 'm-user-typed',
        role: 'user',
        stage: 'prototype',
        content: '将当前多页面流程合并为单页 SPA',
        createdAt: '2026-12-04T10:00:00.000Z',
      },
      {
        id: 'm-btn-triggered',
        role: 'user',
        stage: 'prototype',
        content: '请将多页面合并为单页 SPA...',
        displayContent: '将当前多页面流程合并为单页 SPA',
        createdAt: '2026-12-04T10:01:00.000Z',
      },
      {
        id: 'm-assistant-prop',
        role: 'assistant',
        stage: 'idea',
        content: 'Here is the plan.',
        stageProposal: {
          id: 'sp-1',
          targetStage: 'prototype',
          actionKind: 'edit',
          buttonLabel: '切至 3 原型并将当前多页面流程合并为单页 SPA',
          reason: '当前处于「1 想法」阶段，需切至「3 原型」阶段执行。',
          followUpPrompt: 'Merge screens',
          executed: false,
        },
        createdAt: '2026-12-04T10:02:00.000Z',
      },
    ],
  };
  const chatHtml = renderEn(
    React.createElement(ProjectChatPane, {
      project: chatProj,
      stage: 'idea',
      workflow: evaluateStageWorkflow(chatProj),
      activeFilePath: 'index.html',
      catalog: { designSystems: makeDesignSystems(), templates: [] },
      byok: { provider: 'openai', apiKey: '', model: 'gpt-4o' },
      vaultProvider: 'openai',
      streaming: {
        active: false,
        thinking: '',
        text: '',
        toolSteps: [],
      },
      queuedItems: [],
      quotedContext: null,
      canWriteProject: true,
      canManageVault: true,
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
    })
  );
  // Verbatim user-typed message stays untouched, while button-triggered displayContent & stageProposal localize!
  assert.match(chatHtml, />将当前多页面流程合并为单页 SPA<\/div>/);
  assert.match(chatHtml, />Consolidate multi-page screens into a single-file SPA<\/div>/);
  assert.match(
    chatHtml,
    />Switch to 3 Prototype &amp; Consolidate multi-page screens into a single-file SPA<\/span>/
  );
  assert.match(chatHtml, /Currently in 1 Idea — switch to 3 Prototype to run this update\./);

  // 7. RootLayout & I18nProvider serverLocale SSR zero-flash hydration
  // Outside Next.js request context, resolveRootLayoutLocale falls back safely without throwing
  const fallbackLocale = await resolveRootLayoutLocale();
  assert.equal(fallbackLocale, DEFAULT_UI_LOCALE);
  assert.equal(await resolveRootLayoutLocale(() => 'en-US'), 'en');
  assert.equal(await resolveRootLayoutLocale(() => 'zh-CN'), 'zh');
  assert.equal(await resolveRootLayoutLocale(() => ''), 'zh');

  const rootLayoutDefaultEl = await RootLayout({
    children: React.createElement(LanguageSwitcher),
  });
  const rootDefaultHtml = renderToStaticMarkup(rootLayoutDefaultEl);
  assert.match(rootDefaultHtml, /<html[^>]*lang="zh-CN"[^>]*data-locale="zh"/);

  const rootEnHtml = renderToStaticMarkup(
    renderRootLayoutDocument(
      React.createElement(EntryHomeView, {
        section: 'home',
        projects: [],
        catalog: { designSystems: makeDesignSystems(), templates: [] },
        selectedDesignSystemSlug: 'vercel',
        onSelectDesignSystem: noop,
        canWriteProject: true,
        canWriteDesignSystem: true,
        isLiveModel: true,
        modelLabel: 'GPT-4o',
        creating: false,
        onChangeSection: noop,
        onOpenProject: noop,
        onRenameProject: asyncNoop,
        onDuplicateProject: asyncNoop,
        onDeleteProject: asyncNoop,
        onCreateFromHero: asyncNoop,
        onPreviewDesignSystem: noop,
        onOpenCreateDesignSystem: noop,
        onOpenModelSettings: noop,
      }),
      await resolveRootLayoutLocale(() => 'en')
    )
  );
  assert.match(rootEnHtml, /<html[^>]*lang="en"[^>]*data-locale="en"/);
  assert.match(rootEnHtml, /Projects/);
  assert.match(rootEnHtml, /Design Systems/);
  assertNoLeakedCjk('RootLayout(en)', rootEnHtml);
});

test('Round 2 Review Regressions: Stage 1 custom DS doc label, mobile Import switcher, comment authors, concurrent/delete/collapse English backups, fork/restore labels & cross-month burst ranges', async () => {
  const noop = () => {};
  const asyncNoop = async () => {};
  const renderEn = (el: React.ReactElement) =>
    renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: 'en' }, el));

  // 1. Stage 1 Step 04 View DESIGN.md label uses ' · ' separator (never 'en' / 'zh') & localizes unresolved custom-* slugs
  const baseProj = makeEnglishProject({
    activeStage: 'idea',
    productGraph: {
      ...makeEnglishProject().productGraph,
      designSystemSlug: 'custom-studio',
    },
  });
  const ideaCustomDsHtml = renderEn(
    React.createElement(ProjectRightWorkspace, {
      project: baseProj,
      stage: 'idea',
      workflow: evaluateStageWorkflow(baseProj),
      chatCollapsed: false,
      catalog: makeCatalog(),
      designMd: '# Nordic Craft',
      tokensCss: ':root{}',
      saving: false,
      agentBusy: false,
      isLiveModel: true,
      openCritiqueCount: 0,
      onExpandChat: noop,
      onChangeStage: noop,
      onSelectTension: noop,
      onUpdateTension: noop,
      onShuffleTension: noop,
      onSelectDesignSystem: noop,
      onPreviewDesignSystem: noop,
      onOpenCreateDesignSystem: noop,
      onSelectWireframeTemplate: noop,
      onChangeWireframeConfig: noop,
      onUpdateBrief: noop,
      onSyncSketchFromIdea: asyncNoop,
      onSyncPrototypeFromIdea: asyncNoop,
      onSyncPrototypeFromSketch: asyncNoop,
      onDismissSketchDrift: noop,
      onDismissPrototypeDrift: noop,
      onGenerateWireframeSketch: asyncNoop,
      onSketchSceneChange: noop,
      onSaveSketch: asyncNoop,
      onSelectScreenFile: noop,
      onAddScreenFile: noop,
      onRenameScreenFile: noop,
      onDeleteScreenFile: noop,
      onUpdateTweaks: noop,
      onCommitManualEdit: noop,
      onSubmitDrawAnnotation: asyncNoop,
      onCreateCanvasComment: asyncNoop,
      onResolveComment: asyncNoop,
      onDeleteComment: asyncNoop,
      onQuoteToChat: noop,
      onDigestAllComments: noop,
      onToggleCritique: noop,
      onToggleVersions: noop,
      onOpenShare: noop,
    })
  );
  assert.match(ideaCustomDsHtml, /Nordic Craft · DESIGN\.md/);
  assert.doesNotMatch(ideaCustomDsHtml, /Nordic CraftenDESIGN\.md/);
  assertNoLeakedCjk('ProjectRightWorkspace(idea+custom-ds)', ideaCustomDsHtml);

  // Unresolved custom-* slug in Stage 1 Step 04 also renders "Custom System · DESIGN.md" with zero CJK
  const unresolvedCustomProj = makeEnglishProject({
    activeStage: 'idea',
    productGraph: {
      ...makeEnglishProject().productGraph,
      designSystemSlug: 'custom-missing-99',
    },
  });
  const ideaUnresolvedHtml = renderEn(
    React.createElement(ProjectRightWorkspace, {
      project: unresolvedCustomProj,
      stage: 'idea',
      workflow: evaluateStageWorkflow(unresolvedCustomProj),
      chatCollapsed: false,
      catalog: makeCatalog(),
      designMd: '',
      tokensCss: ':root{}',
      saving: false,
      agentBusy: false,
      isLiveModel: true,
      openCritiqueCount: 0,
      onExpandChat: noop,
      onChangeStage: noop,
      onSelectTension: noop,
      onUpdateTension: noop,
      onShuffleTension: noop,
      onSelectDesignSystem: noop,
      onPreviewDesignSystem: noop,
      onOpenCreateDesignSystem: noop,
      onSelectWireframeTemplate: noop,
      onChangeWireframeConfig: noop,
      onUpdateBrief: noop,
      onSyncSketchFromIdea: asyncNoop,
      onSyncPrototypeFromIdea: asyncNoop,
      onSyncPrototypeFromSketch: asyncNoop,
      onDismissSketchDrift: noop,
      onDismissPrototypeDrift: noop,
      onGenerateWireframeSketch: asyncNoop,
      onSketchSceneChange: noop,
      onSaveSketch: asyncNoop,
      onSelectScreenFile: noop,
      onAddScreenFile: noop,
      onRenameScreenFile: noop,
      onDeleteScreenFile: noop,
      onUpdateTweaks: noop,
      onCommitManualEdit: noop,
      onSubmitDrawAnnotation: asyncNoop,
      onCreateCanvasComment: asyncNoop,
      onResolveComment: asyncNoop,
      onDeleteComment: asyncNoop,
      onQuoteToChat: noop,
      onDigestAllComments: noop,
      onToggleCritique: noop,
      onToggleVersions: noop,
      onOpenShare: noop,
    })
  );
  assert.match(ideaUnresolvedHtml, /Custom System · DESIGN\.md/);
  assertNoLeakedCjk('ProjectRightWorkspace(idea+unresolved-custom-ds)', ideaUnresolvedHtml);

  // 2. ImportDesignSystemModal 3-column mobile-safe source switcher + deterministic Design System descriptions
  const importHtml = renderEn(
    React.createElement(ImportDesignSystemModal, {
      open: true,
      onClose: noop,
      onImported: noop,
    })
  );
  assert.match(importHtml, /grid grid-cols-3 rounded-\[7px\]/);
  assert.match(importHtml, />Upload Files<\/span>/);
  assert.match(importHtml, />Upload \/ Drop Files<\/span>/);

  assert.equal(
    localizeDesignSystemDescription('Noir Pulse（深色视觉设计规范）', 'en'),
    'Noir Pulse (Dark visual design system)'
  );
  assert.equal(
    localizeDesignSystemDescription(
      '基于真实浏览器渲染提炼自 linear.app 的视觉规范：深色界面、现代无衬线与现代适中圆角（主强调色 #5e6ad2）。',
      'en'
    ),
    'Extracted from linear.app: Dark UI, Modern Sans & Balanced Radius (accent #5e6ad2).'
  );
  assert.equal(
    localizeDesignSystemDescription('客户自定义视觉描述文案', 'en'),
    '客户自定义视觉描述文案'
  );

  // Built-in Vercel preview modal header localizes Chinese catalog description cleanly
  const vercelPreviewHtml = renderEn(
    React.createElement(DesignSystemPreviewModal, {
      open: true,
      item: makeDesignSystems()[0],
      onApply: noop,
      onClose: noop,
    })
  );
  assertNoLeakedCjk('DesignSystemPreviewModal(vercel-zh-desc)', vercelPreviewHtml);

  // 3. ShareHandoffModal local/guest comment author localization vs verbatim custom author
  const projWithLocalComment = makeEnglishProject({
    comments: [
      {
        id: 'cmt-local',
        filePath: 'index.html',
        elementId: 'hd-1',
        elementLabel: 'h1 · Overview',
        xPct: 25,
        yPct: 20,
        author: '本地工作室',
        body: 'Tighten hero spacing.',
        status: 'open',
        createdAt: '2026-12-04T10:00:00.000Z',
      },
      {
        id: 'cmt-custom-zh',
        filePath: 'index.html',
        elementId: 'hd-2',
        elementLabel: 'button · Save',
        xPct: 40,
        yPct: 50,
        author: '林溪',
        body: 'Confirm button alignment.',
        status: 'open',
        createdAt: '2026-12-04T10:05:00.000Z',
      },
    ],
  });
  const shareLocalCmtHtml = renderEn(
    React.createElement(ShareHandoffModal, {
      open: true,
      project: projWithLocalComment,
      designSystem: makeDesignSystems()[0],
      tokensCss: ':root{}',
      designMd: '# Spec',
      onClose: noop,
      onDigestComments: noop,
    })
  );
  assert.match(shareLocalCmtHtml, />Local User</);
  assert.doesNotMatch(shareLocalCmtHtml, /本地工作室/);
  assert.match(shareLocalCmtHtml, />林溪</);
  assert.equal(formatCollaboratorDisplayName('我 (Owner)', 'en'), 'Me (Owner)');

  // 4. English backup labels across collapseProjectToSingleScreen, mergeAgentResultIntoLatestProject & delete_html
  const unarchivedMulti = makeEnglishProject({
    files: {
      'index.html': '<!doctype html><html><body><h1>Live Overview</h1></body></html>',
      'detail.html': '<!doctype html><html><body><h1>Unarchived Detail</h1></body></html>',
    },
    versions: [],
  });
  const collapsedEn = collapseProjectToSingleScreen(unarchivedMulti, 'index.html', { locale: 'en' });
  assert.equal(collapsedEn.backedUpCount, 1);
  assert.match(collapsedEn.project.versions[0].label, /^Auto-backup before screen delete \(/);
  assert.equal(CJK_RE.test(collapsedEn.project.versions[0].label), false);

  const baseRunProj = makeEnglishProject({
    files: { 'index.html': '<!doctype html><html><body><h1>Base</h1></body></html>' },
    versions: [],
  });
  const latestTeammateProj = {
    ...baseRunProj,
    files: { 'index.html': '<!doctype html><html><body><h1>Teammate Edit</h1></body></html>' },
  };
  const agentRunProj = {
    ...baseRunProj,
    files: { 'index.html': '<!doctype html><html><body><h1>Agent Rewrite</h1></body></html>' },
  };
  const mergedConcurrentEn = mergeAgentResultIntoLatestProject(
    latestTeammateProj,
    agentRunProj,
    'prototype',
    baseRunProj,
    { locale: 'en' }
  );
  assert.equal(
    mergedConcurrentEn.versions[0]?.label,
    'Auto-backup before AI overwrite (index.html · concurrent edit)'
  );

  // 5. Fork / branch / restore machine label localization & cross-day burst timestamp compression
  assert.equal(
    localizeSystemVersionLabel('按草图生成可交互原型 (Option-2)', 'en'),
    'Build interactive prototype from sketch (Option-2)'
  );
  assert.equal(getBranchDisplayLabel('方案-k9x', 'en'), 'branch-k9x');
  assert.equal(
    translateUiText('已恢复版本「调整位移 (od-el-9)」（原内容已自动备份）', 'en'),
    'Restored "Adjust position (od-el-9)" (previous canvas backed up)'
  );
  assert.equal(
    translateUiText('已恢复版本「客户评审版」（原内容已自动备份）', 'en'),
    'Restored "客户评审版" (previous canvas backed up)'
  );

  const nowDec5 = new Date(2026, 11, 5, 18, 0, 0).getTime();
  const crossMonthRange = formatVersionTimestampRange(
    new Date(2026, 9, 31, 23, 58, 0).toISOString(),
    new Date(2026, 10, 1, 0, 2, 0).toISOString(),
    nowDec5,
    'en'
  );
  assert.equal(crossMonthRange.relative, 'Oct 31–Nov 1');
  assert.equal(
    formatVersionTimestampRange(
      new Date(2026, 11, 4, 23, 58, 0).toISOString(),
      new Date(nowDec5 - 10 * 1000).toISOString(),
      nowDec5,
      'en'
    ).relative,
    'Yesterday–now'
  );

  // 6. ProjectChatPane live streaming & queued button-triggered displayPrompt / displayContent localization
  const liveStreamChatHtml = renderEn(
    React.createElement(ProjectChatPane, {
      project: baseProj,
      stage: 'prototype',
      workflow: evaluateStageWorkflow(baseProj),
      activeFilePath: 'index.html',
      catalog: makeCatalog(),
      byok: { provider: 'openai', apiKey: '', model: 'gpt-4o' },
      vaultProvider: 'openai',
      streaming: {
        active: true,
        stage: 'prototype',
        thinking: '',
        text: 'Consolidating screens...',
        toolSteps: [],
        pendingUser: {
          prompt: '请合并多页面...',
          displayPrompt: '将当前多页面流程合并为单页 SPA',
        },
      },
      queuedItems: [
        {
          id: 'q-1',
          projectId: baseProj.id,
          stage: 'sketch',
          prompt: '请绘制线框...',
          displayContent: '切至 2 草图并绘制线框',
        },
      ],
      quotedContext: null,
      canWriteProject: true,
      canManageVault: true,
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
    })
  );
  assert.match(liveStreamChatHtml, /Consolidate multi-page screens into a single-file SPA/);
  assert.match(liveStreamChatHtml, /Switch to 2 Sketch &amp; Draw Wireframe/);
  assertNoLeakedCjk('ProjectChatPane(streaming+queued-displayPrompt)', liveStreamChatHtml);
});

test('Stage 3 empty prototype canvas enforces vertical flex-column alignment across zh & en and bans inline-sibling collisions codebase-wide', async () => {
  const ts = await import('typescript');
  const noop = () => {};
  const asyncNoop = async () => {};
  const catalog = makeCatalog();

  // Build a 4-screen sketch scene so Stage 3 empty state renders:
  // zh: "当前关联草图（4 屏）：默认多页面流程" / en: "Linked wireframe (4 screens): defaults to Multi-Page flow"
  const fourScreenSketchJson = JSON.stringify({
    type: 'excalidraw',
    version: 2,
    elements: [0, 1, 2, 3].map((idx) => ({
      id: `frame-${idx + 1}`,
      type: 'frame',
      name: `Screen ${idx + 1}`,
      x: idx * 460,
      y: 0,
      width: 390,
      height: 844,
      isDeleted: false,
    })),
    appState: { viewBackgroundColor: '#ffffff' },
  });

  const baseFixture = makeEnglishProject();
  const blankProtoProject: ProjectRecord = {
    ...baseFixture,
    activeStage: 'prototype',
    files: {},
    sketchSceneJson: fourScreenSketchJson,
    productGraph: {
      ...baseFixture.productGraph,
      prototypeConfig: { architecture: 'auto' },
      screens: [],
    },
  };
  const baseEval = evaluateStageWorkflow(blankProtoProject);
  const wfFourScreens = {
    ...baseEval,
    hasSketch: true,
    showSketchSyncBanner: false,
  };

  const buildEmptyProtoProps = (
    overrides: Partial<React.ComponentProps<typeof ProjectRightWorkspace>> = {}
  ): React.ComponentProps<typeof ProjectRightWorkspace> => ({
    project: blankProtoProject,
    stage: 'prototype',
    workflow: wfFourScreens,
    chatCollapsed: false,
    catalog,
    designMd: '# Design Spec',
    tokensCss: ':root { --bg: #ffffff; --fg: #171717; --accent: #171717; }',
    saving: false,
    agentBusy: false,
    isLiveModel: true,
    canWriteProject: true,
    canManageVault: true,
    openCritiqueCount: 0,
    onExpandChat: noop,
    onChangeStage: noop,
    onSelectTension: noop,
    onUpdateTension: noop,
    onShuffleTension: noop,
    onSelectDesignSystem: noop,
    onPreviewDesignSystem: noop,
    onOpenCreateDesignSystem: noop,
    onOpenExtractUrlDesignSystem: noop,
    onOpenImportDesignSystem: noop,
    onSelectWireframeTemplate: noop,
    onChangeWireframeConfig: noop,
    onUpdatePrototypeConfig: noop,
    onOpenModelSettings: noop,
    onUpdateBrief: noop,
    onSyncSketchFromIdea: asyncNoop,
    onSyncPrototypeFromIdea: asyncNoop,
    onSyncPrototypeFromSketch: asyncNoop,
    onDismissSketchDrift: noop,
    onDismissPrototypeDrift: noop,
    onGenerateWireframeSketch: asyncNoop,
    onSketchSceneChange: noop,
    onSaveSketch: asyncNoop,
    onSelectScreenFile: noop,
    onAddScreenFile: noop,
    onRenameScreenFile: noop,
    onDeleteScreenFile: noop,
    onUpdateTweaks: noop,
    onCommitManualEdit: noop,
    onSubmitDrawAnnotation: asyncNoop,
    onCreateCanvasComment: asyncNoop,
    onResolveComment: asyncNoop,
    onDeleteComment: asyncNoop,
    onQuoteToChat: noop,
    onDigestAllComments: noop,
    onToggleCritique: noop,
    onToggleVersions: noop,
    onOpenShare: noop,
    ...overrides,
  });

  const renderWithLocale = (
    locale: 'zh' | 'en',
    props: React.ComponentProps<typeof ProjectRightWorkspace>
  ) =>
    renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: locale },
        React.createElement(ProjectRightWorkspace, props)
      )
    );

  // 1. Verify both zh and en render the 4-screen empty prototype state with explicit flex-col card layout
  const zhHtml = renderWithLocale('zh', buildEmptyProtoProps());
  const enHtml = renderWithLocale('en', buildEmptyProtoProps());

  assert.match(zhHtml, />空白原型画布<\/h3>/);
  assert.match(zhHtml, />当前关联草图（4 屏）：默认多页面流程<\/p>/);
  assert.match(zhHtml, />按已有草图生成首屏<\/button>/);

  assert.match(enHtml, />Empty Prototype Canvas<\/h3>/);
  assert.match(enHtml, />Linked wireframe \(4 screens\): defaults to Multi-Page flow<\/p>/);
  assert.match(enHtml, />Generate from Sketch<\/button>/);
  assertNoLeakedCjk('ProjectRightWorkspace(prototype-empty-4-screen-sketch)', enHtml);

  // Offline / no-model state (renders InfoTip beside title), 0-screen no-sketch state,
  // upstream Idea drift state (4 CTAs), read-only viewer state, and hydration loading state
  const enOfflineHtml = renderWithLocale(
    'en',
    buildEmptyProtoProps({ isLiveModel: false })
  );
  assert.match(enOfflineHtml, />Configure Model or Local CLI<\/button>/);
  assertNoLeakedCjk('ProjectRightWorkspace(prototype-empty-offline-infotip)', enOfflineHtml);

  const zeroSketchProj: ProjectRecord = {
    ...blankProtoProject,
    sketchSceneJson: '',
  };
  const enZeroSketchHtml = renderWithLocale(
    'en',
    buildEmptyProtoProps({
      project: zeroSketchProj,
      workflow: evaluateStageWorkflow(zeroSketchProj),
    })
  );
  assert.match(enZeroSketchHtml, />Generate from Idea<\/button>/);
  assert.match(enZeroSketchHtml, />Go to Sketch First<\/span>/);
  assertNoLeakedCjk('ProjectRightWorkspace(prototype-empty-zero-sketch)', enZeroSketchHtml);

  const wfStaleDrift = {
    ...wfFourScreens,
    hasSketch: true,
    showSketchSyncBanner: true,
    sketchIdeaChanges: ['产品简报'],
  };
  const zhDriftHtml = renderWithLocale('zh', buildEmptyProtoProps({ workflow: wfStaleDrift }));
  const enDriftHtml = renderWithLocale('en', buildEmptyProtoProps({ workflow: wfStaleDrift }));
  assert.match(zhDriftHtml, />跳过旧草图，按新想法生成首屏<\/button>/);
  assert.match(zhDriftHtml, />按现有草图生成<\/button>/);
  assert.match(enDriftHtml, />Skip stale sketch &amp; build from updated Idea<\/button>/);
  assert.match(enDriftHtml, />Build from Sketch<\/button>/);
  assert.match(enDriftHtml, />Update Sketch First<\/span>/);
  assertNoLeakedCjk('ProjectRightWorkspace(prototype-empty-stale-drift)', enDriftHtml);

  const enReadOnlyHtml = renderWithLocale(
    'en',
    buildEmptyProtoProps({ canWriteProject: false })
  );
  assert.match(
    enReadOnlyHtml,
    />No prototype screens yet\. Read-only viewers cannot create or generate screens\.<\/p>/
  );
  assert.doesNotMatch(enReadOnlyHtml, /data-hidesign-blank-arch=/);
  assertNoLeakedCjk('ProjectRightWorkspace(prototype-empty-readonly)', enReadOnlyHtml);

  const hydratingSummaryProj: ProjectRecord = {
    ...blankProtoProject,
    listSummaryOnly: true,
    screenCount: 1,
    files: {},
    productGraph: {
      ...blankProtoProject.productGraph,
      screens: [{ id: 'scr-home', filePath: 'index.html', title: 'Home', navOrder: 0 }],
    },
  };
  const enHydratingHtml = renderWithLocale(
    'en',
    buildEmptyProtoProps({
      project: hydratingSummaryProj,
      workflow: evaluateStageWorkflow(hydratingSummaryProj),
    })
  );
  assert.match(enHydratingHtml, />Loading screen\.\.\.<\/span>/);
  assertNoLeakedCjk('ProjectRightWorkspace(prototype-hydrating-target-screen)', enHydratingHtml);

  // 2. Structural DOM contract in BOTH zh and en across all sub-variants:
  //    - Outer scroll wrapper MUST use `overflow-y-auto` + `py-6` (never unscrollable `justify-center` clipping)
  //    - [data-hidesign-prototype-empty-state="true"] MUST use `my-auto` + `flex` + `flex-col` + `items-center`
  //    - Neither the heading wrapper nor the architecture selector wrapper may use `inline-flex`
  //    - Every CTA button inside [data-hidesign-prototype-empty-ctas="true"] MUST use `inline-flex items-center justify-center` + `border`
  //      so primary dark buttons and secondary bordered buttons share identical 33px box height
  for (const [loc, html, expectArch] of [
    ['zh', zhHtml, true],
    ['en', enHtml, true],
    ['en-offline', enOfflineHtml, true],
    ['en-zero-sketch', enZeroSketchHtml, true],
    ['zh-drift', zhDriftHtml, true],
    ['en-drift', enDriftHtml, true],
    ['en-readonly', enReadOnlyHtml, false],
  ] as const) {
    const outerAndCardMatch =
      /<div class="([^"]*)">\s*<div[^>]*data-hidesign-prototype-empty-state="true"[^>]*class="([^"]+)"/.exec(
        html
      );
    assert.ok(
      outerAndCardMatch,
      `[${loc}] missing scroll wrapper + data-hidesign-prototype-empty-state="true" container`
    );
    const outerClasses = outerAndCardMatch[1].split(/\s+/);
    assert.equal(
      outerClasses.includes('overflow-y-auto') &&
        outerClasses.includes('py-6') &&
        !outerClasses.includes('justify-center'),
      true,
      `[${loc}] outer empty-state wrapper must use scroll-safe overflow-y-auto py-6 without clipping justify-center (got "${outerAndCardMatch[1]}")`
    );

    const cardClasses = outerAndCardMatch[2].split(/\s+/);
    assert.equal(
      cardClasses.includes('my-auto') &&
        cardClasses.includes('flex') &&
        cardClasses.includes('flex-col') &&
        cardClasses.includes('items-center'),
      true,
      `[${loc}] empty state card must use my-auto flex flex-col items-center (got "${outerAndCardMatch[2]}")`
    );

    const h3WrapperMatch = /<div class="([^"]+)">\s*<h3[^>]*>(?:空白原型画布|Empty Prototype Canvas)<\/h3>/.exec(
      html
    );
    assert.ok(h3WrapperMatch, `[${loc}] missing title row wrapper around <h3>`);
    const h3WrapperTokens = h3WrapperMatch[1].split(/\s+/);
    assert.equal(
      h3WrapperTokens.includes('flex') && !h3WrapperTokens.includes('inline-flex'),
      true,
      `[${loc}] title row wrapper must use block-level flex, never inline-flex (got "${h3WrapperMatch[1]}")`
    );

    if (expectArch) {
      const archOuterMatch =
        /<div class="([^"]+)">\s*<div role="group" aria-label="(?:原型页面架构|Prototype Architecture)"/.exec(
          html
        );
      assert.ok(archOuterMatch, `[${loc}] missing architecture segmented control outer wrapper`);
      const archOuterTokens = archOuterMatch[1].split(/\s+/);
      assert.equal(
        archOuterTokens.includes('flex') &&
          archOuterTokens.includes('flex-col') &&
          !archOuterTokens.includes('inline-flex'),
        true,
        `[${loc}] architecture outer wrapper must use flex flex-col, never inline-flex (got "${archOuterMatch[1]}")`
      );
    }

    const ctaRowMatch =
      /<div[^>]*data-hidesign-prototype-empty-ctas="true"[^>]*>([\s\S]*?)<\/div>/.exec(html);
    assert.ok(ctaRowMatch, `[${loc}] missing data-hidesign-prototype-empty-ctas="true" container`);
    const ctaBtnClassMatches = [...ctaRowMatch[1].matchAll(/<button[^>]*class="([^"]+)"/g)];
    assert.ok(ctaBtnClassMatches.length >= 1, `[${loc}] expected at least 1 CTA button`);
    for (const m of ctaBtnClassMatches) {
      const btnTokens = m[1].split(/\s+/);
      assert.equal(
        btnTokens.includes('inline-flex') &&
          btnTokens.includes('items-center') &&
          btnTokens.includes('justify-center') &&
          btnTokens.includes('border'),
        true,
        `[${loc}] every empty-state CTA button must include inline-flex items-center justify-center border for uniform height parity (got "${m[1]}")`
      );
    }
  }

  // Verify offline InfoTip in ProjectRightWorkspace Stage 3 empty state uses side="top" so its popover
  // opens into clear canvas space above the heading rather than occluding the segmented control below.
  const rightWorkspaceSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  assert.match(
    rightWorkspaceSrc,
    /<InfoTip\s+size="xs"\s+side="top"\s+label="空白原型说明"/,
    'Stage 3 empty prototype InfoTip must specify side="top" to avoid covering the architecture segmented selector'
  );

  // 3. Codebase-wide TypeScript JSX AST invariant:
  //    (a) Never combine `mx-auto` with inline-level display (`inline-flex`, `inline-block`, `inline-grid`, `inline`, `<span>`, or inline-root custom components)
  //    (b) Never place `inline-*` elements or inline-root custom components (`InfoTip`, `LanguageSwitcher`, `Link`) inside a non-flex/non-grid block container
  //        alongside another inline-level sibling where short CJK text can collide on the same horizontal line, and never place 2+ non-full-width inline children
  //        directly inside a non-flex/non-grid `space-y-*` vertical stack container.
  //    (c) Never use `space-y-*` on a `<label>` outside a `flex`/`grid` parent unless the `<label>` explicitly sets `block`/`flex`/`grid`.
  const collectTsxFiles = async (dir: string, acc: string[] = []): Promise<string[]> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await collectTsxFiles(full, acc);
      } else if (ent.name.endsWith('.tsx')) {
        acc.push(full);
      }
    }
    return acc;
  };

  const repoRoot = path.resolve(process.cwd());
  const tsxFiles = [
    ...(await collectTsxFiles(path.join(repoRoot, 'apps/web/src'))),
    ...(await collectTsxFiles(path.join(repoRoot, 'packages/open-design-kit/src'))),
  ];

  const INLINE_INTRINSIC_TAGS = new Set([
    'span',
    'button',
    'a',
    'label',
    'strong',
    'em',
    'b',
    'i',
    'small',
    'code',
  ]);
  const INLINE_ROOT_COMPONENTS = new Set(['InfoTip', 'LanguageSwitcher', 'Link']);

  const getJsxClassAttr = (opening: import('typescript').JsxOpeningLikeElement): string => {
    for (const prop of opening.attributes.properties) {
      if (ts.isJsxAttribute(prop) && prop.name.getText() === 'className' && prop.initializer) {
        if (ts.isStringLiteral(prop.initializer)) return prop.initializer.text;
        if (ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
          return prop.initializer.expression.getText();
        }
      }
    }
    return '';
  };

  const collectDirectJsxElements = (
    children: import('typescript').NodeArray<import('typescript').JsxChild>,
    out: Array<import('typescript').JsxElement | import('typescript').JsxSelfClosingElement> = []
  ) => {
    const visitExpr = (expr: import('typescript').Expression) => {
      if (ts.isParenthesizedExpression(expr)) {
        visitExpr(expr.expression);
      } else if (ts.isJsxElement(expr) || ts.isJsxSelfClosingElement(expr)) {
        out.push(expr);
      } else if (ts.isJsxFragment(expr)) {
        collectDirectJsxElements(expr.children, out);
      } else if (ts.isConditionalExpression(expr)) {
        visitExpr(expr.whenTrue);
        visitExpr(expr.whenFalse);
      } else if (ts.isBinaryExpression(expr)) {
        visitExpr(expr.right);
      }
    };
    for (const ch of children) {
      if (ts.isJsxElement(ch) || ts.isJsxSelfClosingElement(ch)) {
        out.push(ch);
      } else if (ts.isJsxFragment(ch)) {
        collectDirectJsxElements(ch.children, out);
      } else if (ts.isJsxExpression(ch) && ch.expression) {
        visitExpr(ch.expression);
      }
    }
    return out;
  };

  const violations: string[] = [];
  for (const file of tsxFiles) {
    const src = await fs.readFile(file, 'utf8');
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const rel = path.relative(repoRoot, file);

    const visit = (node: import('typescript').Node, parentIsFlexOrGrid = false) => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        const tag = opening.tagName.getText();
        const cls = getJsxClassAttr(opening);
        const tokens = cls.split(/[\s"`${}?:]+/).filter(Boolean);
        const isFlexOrGrid =
          tokens.includes('flex') ||
          tokens.includes('grid') ||
          tokens.includes('inline-flex') ||
          tokens.includes('inline-grid');
        const hasSpaceY = tokens.some((tok) => tok.startsWith('space-y-'));

        if (
          tokens.includes('mx-auto') &&
          !tokens.includes('block') &&
          !tokens.includes('flex') &&
          !tokens.includes('grid') &&
          (tokens.includes('inline-flex') ||
            tokens.includes('inline-block') ||
            tokens.includes('inline-grid') ||
            tokens.includes('inline') ||
            tag === 'span' ||
            INLINE_ROOT_COMPONENTS.has(tag))
        ) {
          const pos = sf.getLineAndCharacterOfPosition(opening.getStart());
          violations.push(
            `${rel}:${pos.line + 1} combines mx-auto with inline box <${tag} className="${cls}">`
          );
        }

        if (
          tag === 'label' &&
          hasSpaceY &&
          !tokens.includes('block') &&
          !isFlexOrGrid &&
          !parentIsFlexOrGrid
        ) {
          const pos = sf.getLineAndCharacterOfPosition(opening.getStart());
          violations.push(
            `${rel}:${pos.line + 1} non-block <label className="${cls}"> uses space-y-* outside flex/grid parent`
          );
        }

        if (ts.isJsxElement(node) && /^[a-z]+$/.test(tag) && !isFlexOrGrid) {
          const direct = collectDirectJsxElements(node.children);
          const inlineDivOrComponentCount = direct.filter((el) => {
            const op = ts.isJsxElement(el) ? el.openingElement : el;
            const childTag = op.tagName.getText();
            const childTokens = getJsxClassAttr(op).split(/[\s"`${}?:]+/).filter(Boolean);
            if (
              childTokens.includes('flex') ||
              childTokens.includes('grid') ||
              childTokens.includes('block') ||
              childTokens.includes('hidden')
            ) {
              return false;
            }
            return (
              (childTag === 'div' &&
                (childTokens.includes('inline-flex') ||
                  childTokens.includes('inline-block') ||
                  childTokens.includes('inline-grid'))) ||
              (hasSpaceY && INLINE_ROOT_COMPONENTS.has(childTag))
            );
          }).length;

          const nonFullWidthInlineSiblings = direct.filter((el) => {
            const op = ts.isJsxElement(el) ? el.openingElement : el;
            const childTag = op.tagName.getText();
            const childTokens = getJsxClassAttr(op).split(/[\s"`${}?:]+/).filter(Boolean);
            if (
              childTokens.includes('flex') ||
              childTokens.includes('grid') ||
              childTokens.includes('block') ||
              childTokens.includes('hidden') ||
              childTokens.includes('w-full')
            ) {
              return false;
            }
            return (
              childTokens.includes('inline-flex') ||
              childTokens.includes('inline-block') ||
              childTokens.includes('inline-grid') ||
              childTokens.includes('inline') ||
              INLINE_INTRINSIC_TAGS.has(childTag) ||
              INLINE_ROOT_COMPONENTS.has(childTag)
            );
          }).length;

          if (
            (inlineDivOrComponentCount >= 1 && nonFullWidthInlineSiblings >= 2) ||
            (hasSpaceY && nonFullWidthInlineSiblings >= 2)
          ) {
            const pos = sf.getLineAndCharacterOfPosition(opening.getStart());
            violations.push(
              `${rel}:${pos.line + 1} block <${tag}> contains inline siblings that can collide horizontally in CJK/bilingual layouts`
            );
          }
        }

        if (ts.isJsxElement(node)) {
          for (const ch of node.children) {
            visit(ch, isFlexOrGrid);
          }
          return;
        }
      }
      ts.forEachChild(node, (child) => visit(child, parentIsFlexOrGrid));
    };
    visit(sf, false);
  }

  assert.deepEqual(violations, []);
});



