import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildShowcaseProjectRecord,
  lintPrototypeAntiSlop,
  registerEnglishExactCatalog,
  SHOWCASE_BLUEPRINT_CATALOG,
  ZH_TO_EN_EXACT,
  type WorkspaceBrandKitRecord,
} from '../packages/shared/src/index';
import {
  createNewProject,
  flushPendingProjectStoreWrites,
  registerUser,
  SESSION_COOKIE_NAME,
  upsertWorkspaceBrandKit,
} from '../packages/db/src/index';
import { findHeadlessBrowserBinary } from '../packages/agent-core/src/websiteBrowserCapture';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import {
  buildMergedProductSpecDocument,
  buildStructuredPrdMarkdown,
} from '../apps/web/src/lib/productSpecExporter';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView';
import { resolveProjectRouteQueryStage } from '../apps/web/src/components/od/OpenDesignApp';
import { ProjectResourceDrawer } from '../apps/web/src/components/od/ProjectResourceDrawer';
import { ResourceLibraryView } from '../apps/web/src/components/od/ResourceLibraryView';
import { buildHomeQueryFromSyncState } from '../apps/web/src/lib/studioRouting';
import { POST as projectsPost } from '../apps/web/app/api/projects/route';
import { POST as projectByIdPost } from '../apps/web/app/api/projects/[id]/route';
import {
  POST as assetSubscriptionsPost,
  PUT as assetSubscriptionsPut,
} from '../apps/web/app/api/assets/subscriptions/route';
import { POST as agentStreamPost } from '../apps/web/app/api/agent/stream/route';
import { POST as shuffleTensionPost } from '../apps/web/app/api/projects/[id]/shuffle-tension/route';
import { POST as forgotPasswordPost } from '../apps/web/app/api/auth/forgot-password/route';
import { GET as resetPasswordGet, POST as resetPasswordPost } from '../apps/web/app/api/auth/reset-password/route';
import { DELETE as sessionsDelete } from '../apps/web/app/api/auth/sessions/route';
import { DELETE as notificationsDelete, PATCH as notificationsPatch } from '../apps/web/app/api/notifications/route';
import { PATCH as commentsPatch } from '../apps/web/app/api/projects/[id]/comments/route';
import { DELETE as invitesDelete } from '../apps/web/app/api/workspaces/[id]/invites/route';
import { GET as shareGet, POST as sharePost } from '../apps/web/app/api/share/[slug]/route';

registerEnglishExactCatalog(ZH_TO_EN_EXACT);

const CJK_RE = /[\u4e00-\u9fff]/;

function assertZeroCjk(label: string, text: string): void {
  const cleaned = text
    .replace(
      /<button[^>]*data-hidesign-lang-switcher="true"[\s\S]*?<\/button>/g,
      '<button data-hidesign-lang-switcher="true"></button>'
    )
    .replace(/\ssrcDoc="[^"]*"/gi, '');
  const match = CJK_RE.exec(cleaned);
  if (match) {
    const idx = match.index;
    const ctx = cleaned.slice(Math.max(0, idx - 60), Math.min(cleaned.length, idx + 80));
    assert.fail(`[${label}] leaked untranslated CJK "${match[0]}" near:\n${ctx}`);
  }
}

async function withIsolatedDataDir<T>(
  envOverrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<T>
): Promise<T> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-full-audit-test-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevEntries = Object.entries(envOverrides).map(([k, v]) => [k, process.env[k], v] as const);
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  for (const [k, , nextVal] of prevEntries) {
    if (nextVal === undefined) delete process.env[k];
    else process.env[k] = nextVal;
  }
  try {
    return await fn(tmpDir);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    for (const [k, oldVal] of prevEntries) {
      if (oldVal === undefined) delete process.env[k];
      else process.env[k] = oldVal;
    }
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

test('POST /api/projects atomically persists verified workspace brandKitId and rejects foreign or deprecated Brand Kits', async () => {
  await withIsolatedDataDir(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
    },
    async () => {
      const ownerA = await registerUser({
        name: 'Alice Owner',
        email: 'alice@audit-kit.test',
        password: 'Password123!',
      });
      const ownerB = await registerUser({
        name: 'Bob Other',
        email: 'bob@audit-kit.test',
        password: 'Password123!',
      });
      const cookieA = `${SESSION_COOKIE_NAME}=${ownerA.token}`;

      const kitA = await upsertWorkspaceBrandKit({
        workspaceId: ownerA.user.workspaceId,
        name: 'Alice Spring Brand Kit',
        designSystemSlug: 'claude',
        resourceUris: [],
        isDefault: false,
      });
      const foreignKitB = await upsertWorkspaceBrandKit({
        workspaceId: ownerB.user.workspaceId,
        name: 'Bob Secret Kit',
        designSystemSlug: 'linear',
        resourceUris: [],
        isDefault: false,
      });

      // 1. Valid same-workspace brandKitId is persisted atomically on project creation
      const resValid = await projectsPost(
        new Request('http://localhost:3000/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            name: 'Atomic Kit Project',
            brief: 'Verify atomic Brand Kit mount before first AI stream.',
            designSystemSlug: 'claude',
            brandKitId: kitA.id,
          }),
        })
      );
      assert.equal(resValid.status, 201);
      const jsonValid = (await resValid.json()) as {
        project: { productGraph: { brandKitId?: string } };
      };
      assert.equal(jsonValid.project.productGraph.brandKitId, kitA.id);

      // 2. Foreign workspace brandKitId is stripped and never bound across tenant boundaries
      const resForeign = await projectsPost(
        new Request('http://localhost:3000/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            name: 'Foreign Kit Attempt',
            brief: 'Should never bind foreign workspace kit.',
            designSystemSlug: 'claude',
            brandKitId: foreignKitB.id,
          }),
        })
      );
      assert.equal(resForeign.status, 201);
      const jsonForeign = (await resForeign.json()) as {
        project: { productGraph: { brandKitId?: string } };
      };
      assert.equal(jsonForeign.project.productGraph.brandKitId, undefined);

      // 3. Deprecated same-workspace brandKitId is stripped and never bound on new project creation
      const deprecatedKitA = await upsertWorkspaceBrandKit({
        workspaceId: ownerA.user.workspaceId,
        name: 'Alice Deprecated Legacy Kit',
        designSystemSlug: 'claude',
        resourceUris: [],
        deprecated: true,
      });
      const resDeprecated = await projectsPost(
        new Request('http://localhost:3000/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            name: 'Deprecated Kit Attempt',
            brief: 'Should never bind deprecated kit.',
            designSystemSlug: 'claude',
            brandKitId: deprecatedKitA.id,
          }),
        })
      );
      assert.equal(resDeprecated.status, 201);
      const jsonDeprecated = (await resDeprecated.json()) as {
        project: { productGraph: { brandKitId?: string } };
      };
      assert.equal(jsonDeprecated.project.productGraph.brandKitId, undefined);

      // 4. Workspace Default Brand Kit (isDefault: true) auto-binds when brandKitId is omitted, unless brandKitId: null is explicitly sent
      const defaultKitA = await upsertWorkspaceBrandKit({
        workspaceId: ownerA.user.workspaceId,
        name: 'Alice Workspace Default Kit',
        designSystemSlug: 'claude',
        resourceUris: [],
        isDefault: true,
      });
      const resAutoDefault = await projectsPost(
        new Request('http://localhost:3000/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            name: 'Fast SSR Hero Create',
            brief: 'Created before client /api/resources hydrated.',
            designSystemSlug: 'claude',
          }),
        })
      );
      assert.equal(resAutoDefault.status, 201);
      const jsonAutoDefault = (await resAutoDefault.json()) as {
        project: { productGraph: { brandKitId?: string } };
      };
      assert.equal(jsonAutoDefault.project.productGraph.brandKitId, defaultKitA.id);

      const resExplicitNull = await projectsPost(
        new Request('http://localhost:3000/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({
            name: 'Explicit Unbound Create',
            brief: 'Explicitly opted out of default Brand Kit.',
            designSystemSlug: 'claude',
            brandKitId: null,
          }),
        })
      );
      assert.equal(resExplicitNull.status, 201);
      const jsonExplicitNull = (await resExplicitNull.json()) as {
        project: { productGraph: { brandKitId?: string } };
      };
      assert.equal(jsonExplicitNull.project.productGraph.brandKitId, undefined);
    }
  );
});

test('EntryHomeView renders removable mounted Brand Kit pill in ZH & EN with zero CJK leaks, and ProjectResourceDrawer protects raw Chinese kit names', () => {
  const sampleKit: WorkspaceBrandKitRecord = {
    id: 'kit-hero-1',
    workspaceId: 'ws-local',
    slug: 'spring-kit',
    name: 'Northstar Kit',
    designSystemSlug: 'claude',
    resourceUris: ['res://vector/mark'],
    isDefault: false,
    officialLocked: false,
    deprecated: false,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  };

  const baseProps = {
    railOpen: true,
    section: 'home' as const,
    projects: [],
    catalog: { designSystems: [], wireframeTemplates: [], prototypeTemplates: [] },
    tokensBySlug: {},
    isLiveModel: false,
    modelLabel: '未配置模型',
    creating: false,
    brandKits: [sampleKit],
    selectedBrandKitId: sampleKit.id,
    onClearSelectedBrandKit: () => {},
    onChangeSection: () => {},
    onOpenProject: () => {},
    onRenameProject: async () => {},
    onDuplicateProject: async () => {},
    onDeleteProject: async () => {},
    onCreateFromHero: async () => {},
    onPreviewDesignSystem: () => {},
    onOpenCreateDesignSystem: () => {},
    onOpenModelSettings: () => {},
  };

  const zhHtml = renderToStaticMarkup(
    React.createElement(I18nProvider, { initialLocale: 'zh' }, React.createElement(EntryHomeView, baseProps))
  );
  assert.match(zhHtml, /data-hidesign-hero-brand-kit="spring-kit"/);
  assert.match(zhHtml, /套装：/);
  assert.match(zhHtml, /Northstar Kit/);
  assert.match(zhHtml, /aria-label="清除已选品牌套装"/);

  const enHtml = renderToStaticMarkup(
    React.createElement(I18nProvider, { initialLocale: 'en' }, React.createElement(EntryHomeView, baseProps))
  );
  assert.match(enHtml, /data-hidesign-hero-brand-kit="spring-kit"/);
  assert.match(enHtml, /Kit: /);
  assert.match(enHtml, /aria-label="Clear selected Brand Kit"/);
  assertZeroCjk('EntryHomeView with mounted Brand Kit (EN)', enHtml);

  // When selectedBrandKitId is null, the pill does not render
  const clearedHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(EntryHomeView, { ...baseProps, selectedBrandKitId: null })
    )
  );
  assert.equal(clearedHtml.includes('data-hidesign-hero-brand-kit'), false);

  // ProjectResourceDrawer preserves user-authored Brand Kit names matching dictionary terms verbatim via data-i18n-raw
  const userNamedChineseKit: WorkspaceBrandKitRecord = {
    ...sampleKit,
    id: 'kit-user-zh',
    name: '品牌套装',
  };
  const drawerEnHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(ProjectResourceDrawer, {
        open: true,
        projectId: 'proj-1',
        stage: 'prototype',
        resources: [],
        brandKits: [userNamedChineseKit],
        mountedBrandKitId: userNamedChineseKit.id,
        onChangeMountedBrandKit: () => {},
        onCreateResource: async () => {
          throw new Error('noop');
        },
        onPromoteResource: async () => {},
        onDeleteResource: async () => {},
        onClose: () => {},
      })
    )
  );
  assert.match(
    drawerEnHtml,
    /<option[^>]*value="kit-user-zh"[^>]*data-i18n-raw="true"[^>]*>品牌套装 \(1\)<\/option>/,
    'User-authored Brand Kit <option> must carry data-i18n-raw="true" so user names are never mutated'
  );
});

test('Stage-3 deep-link query stage inference, 390px mobile probe resilient kickTimers, and pre-hydration button click replay invariants', async () => {
  const projWithProto = { files: { 'index.html': '<h1>Home</h1>' } };
  const projWithoutProto = { files: {} };

  // 1. Stage-3-exclusive deep links (?view=flow|deck|code, ?screen=, ?viewport=, ?state=, ?panel=tweaks) infer 'prototype' when screens exist
  assert.equal(resolveProjectRouteQueryStage({ view: 'flow' }, projWithProto), 'prototype');
  assert.equal(resolveProjectRouteQueryStage({ view: 'deck' }, projWithProto), 'prototype');
  assert.equal(resolveProjectRouteQueryStage({ view: 'code' }, projWithProto), 'prototype');
  assert.equal(resolveProjectRouteQueryStage({ screen: 'index.html' }, projWithProto), 'prototype');
  assert.equal(resolveProjectRouteQueryStage({ viewport: 'mobile' }, projWithProto), 'prototype');
  assert.equal(resolveProjectRouteQueryStage({ state: 'empty' }, projWithProto), 'prototype');
  assert.equal(resolveProjectRouteQueryStage({ panel: 'tweaks' }, projWithProto), 'prototype');
  assert.equal(resolveProjectRouteQueryStage({ files: true }, projWithProto), 'prototype');
  assert.equal(resolveProjectRouteQueryStage({ file: 'DESIGN.md' }, projWithProto), 'prototype');

  // /resources category filter serializes resCategory (never leaking dsCategory)
  assert.deepEqual(
    buildHomeQueryFromSyncState('resources', {
      filters: {
        dsCategory: 'saas',
        resCategory: 'fonts',
        resSearch: 'Inter',
      },
    }),
    { q: 'Inter', category: 'fonts' }
  );

  // 2. Explicit ?stage= parameter always wins, and projects with zero prototype files never jump to blank Stage 3
  assert.equal(resolveProjectRouteQueryStage({ stage: 'idea', view: 'flow' }, projWithProto), 'idea');
  assert.equal(resolveProjectRouteQueryStage({ view: 'flow' }, projWithoutProto), undefined);
  assert.equal(
    resolveProjectRouteQueryStage({ view: 'flow' }, null, { assumePrototypeWhileUnloaded: true }),
    'prototype'
  );
  assert.equal(resolveProjectRouteQueryStage({ panel: 'critique' }, projWithProto), undefined);

  // 3. ProjectRightWorkspace kicks mobileProbeIframeRef via kickTimers (never stalling on slow external Google Fonts onLoad),
  //    and OpenDesignApp replays pre-hydration /resources nav + unhydrated <button> clicks
  const [rightWsSrc, openDesignAppSrc, flowCanvasSrc] = await Promise.all([
    fsp.readFile(path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fsp.readFile(path.join(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fsp.readFile(path.join(process.cwd(), 'apps/web/src/components/od/PrototypeFlowCanvas.tsx'), 'utf8'),
  ]);
  assert.match(rightWsSrc, /const postMobileProbeAuditRequest = \(\) =>/);
  assert.match(rightWsSrc, /setTimeout\(postMobileProbeAuditRequest,\s*240\)/);
  assert.match(openDesignAppSrc, /queued\.section === 'resources'/);
  assert.match(openDesignAppSrc, /queued\.btn && queued\.btn\.isConnected/);
  assert.match(openDesignAppSrc, /inflightResourcesSeqRef\.current \+= 1/);
  assert.match(openDesignAppSrc, /inflightResourcesFetchRef\.current = null/);
  assert.match(openDesignAppSrc, /workspaceResourcesRef\.current = \[\]/);
  assert.match(flowCanvasSrc, /!win\.__odEarlyHydrated/);
});

test('Zero-AI-Slop copy & craft invariants across ResourceLibraryView, BrandAssetsModal, ManualEditPanel, AccountWorkspacePanel, ProductSpecExporter, and ShowcaseBlueprints', async () => {
  const root = process.cwd();
  const read = (rel: string) => fsp.readFile(path.join(root, rel), 'utf8');

  const [
    resourceLibSrc,
    brandAssetsSrc,
    manualEditSrc,
    accountPanelSrc,
    studioModalsSrc,
    rightWsSrc,
    specExporterSrc,
    entryHomeSrc,
    cmdPaletteSrc,
    versionTreeSrc,
    dsAcquireSrc,
    exportersSrc,
  ] = await Promise.all([
    read('apps/web/src/components/od/ResourceLibraryView.tsx'),
    read('apps/web/src/components/od/BrandAssetsModal.tsx'),
    read('apps/web/src/components/od/ManualEditPanel.tsx'),
    read('apps/web/src/components/od/AccountWorkspacePanel.tsx'),
    read('apps/web/src/components/StudioModals.tsx'),
    read('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    read('apps/web/src/lib/productSpecExporter.ts'),
    read('apps/web/src/components/od/EntryHomeView.tsx'),
    read('apps/web/src/components/od/CommandPaletteModal.tsx'),
    read('apps/web/src/components/od/VersionTreeModal.tsx'),
    read('apps/web/src/components/od/DesignSystemAcquireModals.tsx'),
    read('apps/web/src/lib/exporters.ts'),
  ]);

  // 1. InfoTip tucking & removal of corporate buzzwords / backend jargon in UI surfaces
  assert.match(resourceLibSrc, /<InfoTip\b/);
  assert.match(brandAssetsSrc, /<InfoTip\b/);
  for (const banned of [
    '双极性 Logo',
    '内容寻址去重存储',
    '自动无缝切换',
    '全阶段 AI 与画布直改将自动感知复用',
    '内部零拷贝',
    '条真实业务记录',
    '屏高保真页面模板',
  ]) {
    assert.equal(
      resourceLibSrc.includes(banned),
      false,
      `ResourceLibraryView leaked AI/jargon phrase: ${banned}`
    );
  }
  assert.equal(manualEditSrc.includes('沉淀矢量图标'), false);
  assert.equal(manualEditSrc.includes('沉淀交互组件'), false);
  assert.equal(studioModalsSrc.includes('AI 深度组件化重构'), false);
  assert.equal(studioModalsSrc.includes('确定性 AST 状态机转译结果'), false);
  assert.equal(studioModalsSrc.includes('高熵随机'), false);
  assert.equal(studioModalsSrc.includes('一键生成 MCP 令牌'), false);
  assert.equal(rightWsSrc.includes('无限缩放全景交互流画布'), false);
  assert.equal(rightWsSrc.includes('主题明暗极性'), false);
  assert.equal(rightWsSrc.includes('一键同步至想法与草图'), false);
  assert.equal(entryHomeSrc.includes('全极性'), false);
  assert.equal(cmdPaletteSrc.includes('主题极性：'), false);
  assert.equal(versionTreeSrc.includes('一键找回'), false);
  assert.equal(versionTreeSrc.includes('一键恢复本组全部'), false);
  assert.equal(dsAcquireSrc.includes('受保护的无头浏览器'), false);
  assert.equal(exportersSrc.includes('跟随设计规范默认极性'), false);
  assert.equal(resourceLibSrc.includes('❌'), false, 'Glossary specimen must use clean line-through rather than ❌ emoji');

  // Viewer read-only /resources renders "分发与订阅" trigger when feeds or subscriptions exist
  const viewerResHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(ResourceLibraryView, {
        resources: [
          {
            id: 'res-gl-1',
            workspaceId: 'ws-1',
            kind: 'glossary',
            name: 'CopyRules',
            slug: 'copy-rules',
            uri: 'res://glossary/copy-rules',
            sha256: 'a'.repeat(64),
            mimeType: 'text/markdown',
            sizeBytes: 42,
            licenseType: 'commercial',
            deprecated: false,
            inlinePreviewText: '# Forbidden\n- ClosedLoop',
            metaJson: {
              kind: 'glossary',
              preferredTerms: [{ term: 'Workspace', definition: 'Workspace' }],
              forbiddenTerms: [{ forbidden: 'ClosedLoop' }],
            },
            createdAt: '2027-01-01T00:00:00.000Z',
            updatedAt: '2027-01-01T00:00:00.000Z',
          },
        ],
        brandKits: [],
        feeds: [
          {
            id: 'feed-1',
            workspaceId: 'ws-1',
            slug: 'hq-feed',
            name: 'HQ Feed',
            description: '',
            brandKitId: 'kit-1',
            visibility: 'public',
            revision: 1,
            createdAt: '2027-01-01T00:00:00.000Z',
            updatedAt: '2027-01-01T00:00:00.000Z',
          },
        ],
        subscriptions: [],
        designSystems: [],
        tokensBySlug: {},
        canWriteResources: false,
        canManageOfficialLock: false,
        canWriteProject: false,
        onCreateResource: async () => {
          throw new Error('noop');
        },
        onUpdateResource: async () => {
          throw new Error('noop');
        },
        onDeleteResource: async () => {},
        onUpsertBrandKit: async () => {
          throw new Error('noop');
        },
        onDeleteBrandKit: async () => {},
      })
    )
  );
  assertZeroCjk('Viewer ResourceLibraryView (EN)', viewerResHtml);
  assert.equal(viewerResHtml.includes('data-hidesign-open-brand-kit-feeds="true"'), true);
  assert.equal(viewerResHtml.includes('line-through'), true);
  assert.equal(viewerResHtml.includes('❌'), false);

  // 2. AccountWorkspacePanel checks inv.expiresAt before prepending "截止 " (never renders "截止 永久有效")
  assert.match(
    accountPanelSrc,
    /inv\.expiresAt\s*\?\s*`截止 \$\{formatShortDate\(inv\.expiresAt\)\}`\s*:\s*'永久有效'/
  );

  // 3. ProductSpecExporter contains zero decorative emojis (⚠️, ☀️, 🌙) and zero corporate buzzwords
  for (const bannedSpecToken of ['⚠️', '☀️', '🌙', '未闭环', '体验主张', '流转矩阵']) {
    assert.equal(
      specExporterSrc.includes(bannedSpecToken),
      false,
      `productSpecExporter.ts leaked decorative emoji or buzzword: ${bannedSpecToken}`
    );
  }

  // 4. Built-in 3-stage showcase blueprint passes anti-slop craft checks in both ZH and EN
  assert.ok(SHOWCASE_BLUEPRINT_CATALOG.length >= 1);
  for (const loc of ['zh', 'en'] as const) {
    const proj = buildShowcaseProjectRecord({
      id: `proj-craft-${loc}`,
      workspaceId: 'ws-craft',
      shareSlug: `share-craft-${loc}`,
      slug: 'roastery-subscription-flow',
      locale: loc,
    });
    const serialized = JSON.stringify(proj.productGraph) + JSON.stringify(proj.versions);
    for (const bannedShow of [
      '极速复购矩阵',
      '单屏参数化矩阵',
      '鲜烘豆单矩阵',
      '三页面烘焙订阅闭环',
      '完整闭环',
      '打通线上',
    ]) {
      assert.equal(
        serialized.includes(bannedShow),
        false,
        `Showcase blueprint (${loc}) leaked corporate buzzword: ${bannedShow}`
      );
    }
    for (const [fp, html] of Object.entries(proj.files)) {
      const findings = lintPrototypeAntiSlop(html);
      assert.deepEqual(
        findings,
        [],
        `Showcase screen ${fp} (${loc}) failed lintPrototypeAntiSlop: ${JSON.stringify(findings)}`
      );
    }
    if (loc === 'en') {
      const prdEn = buildStructuredPrdMarkdown(proj, {
        tokensCss: ':root { --bg: #faf9f5; --fg: #181715; --accent: #b84a27; }',
        designSystemLabel: 'Claude',
        locale: 'en',
      });
      assertZeroCjk('Showcase PRD Markdown (EN)', prdEn);
      const specEn = buildMergedProductSpecDocument(proj, {
        tokensCss: ':root { --bg: #faf9f5; --fg: #181715; --accent: #b84a27; }',
        designSystemLabel: 'Claude',
        locale: 'en',
      });
      assert.match(specEn.html, /Light Theme/);
      assert.match(specEn.html, /Dark Theme/);
    }
  }
});

test('All hardened API routes return 100% English (zero leaked CJK) error payloads when x-hidesign-locale is en', async () => {
  await withIsolatedDataDir(
    {
      HIDESIGN_AUTH_MODE: 'none',
    },
    async () => {
      const proj = await createNewProject('EN API Audit', 'Verify API error localization.');
      const enHeaders = {
        'Content-Type': 'application/json',
        'x-hidesign-locale': 'en',
      };

      // 1. /api/agent/stream when no model configured (428)
      const streamRes = await agentStreamPost(
        new Request('http://localhost:3000/api/agent/stream', {
          method: 'POST',
          headers: enHeaders,
          body: JSON.stringify({
            projectId: proj.id,
            prompt: 'Build landing page',
            stage: 'prototype',
          }),
        })
      );
      assert.equal(streamRes.status, 428);
      const streamText = await streamRes.text();
      assertZeroCjk('POST /api/agent/stream (428 EN)', streamText);

      // 2. /api/projects/[id]/shuffle-tension when no model configured (428)
      const projWithTension = await createNewProject('Shuffle Audit', 'Shuffle brief');
      projWithTension.productGraph.tensionCards = [
        {
          id: 't-1',
          title: 'Dir 1',
          tagline: 'Tag',
          persona: 'Users',
          differentiator: 'Focus',
          accentHint: '#181715',
        },
      ];
      const { saveProject } = await import('../packages/db/src/index');
      await saveProject(projWithTension);

      const shuffleRes = await shuffleTensionPost(
        new Request(`http://localhost:3000/api/projects/${projWithTension.id}/shuffle-tension`, {
          method: 'POST',
          headers: enHeaders,
          body: JSON.stringify({ tensionId: 't-1' }),
        }),
        { params: Promise.resolve({ id: projWithTension.id }) }
      );
      assert.equal(shuffleRes.status, 428);
      assertZeroCjk('POST /api/projects/[id]/shuffle-tension (428 EN)', await shuffleRes.text());

      // 3. /api/auth/forgot-password & /api/auth/reset-password when accounts mode is disabled (403)
      const forgotRes = await forgotPasswordPost(
        new Request('http://localhost:3000/api/auth/forgot-password', {
          method: 'POST',
          headers: enHeaders,
          body: JSON.stringify({ email: 'nobody@test.local' }),
        })
      );
      assert.equal(forgotRes.status, 403);
      assertZeroCjk('POST /api/auth/forgot-password (403 EN)', await forgotRes.text());

      const resetGetRes = await resetPasswordGet(
        new Request('http://localhost:3000/api/auth/reset-password?token=abc', {
          headers: enHeaders,
        })
      );
      assert.equal(resetGetRes.status, 403);
      assertZeroCjk('GET /api/auth/reset-password (403 EN)', await resetGetRes.text());

      const resetPostRes = await resetPasswordPost(
        new Request('http://localhost:3000/api/auth/reset-password', {
          method: 'POST',
          headers: enHeaders,
          body: JSON.stringify({ token: 'abc', newPassword: 'Password123!' }),
        })
      );
      assert.equal(resetPostRes.status, 403);
      assertZeroCjk('POST /api/auth/reset-password (403 EN)', await resetPostRes.text());

      // 4. /api/auth/sessions missing sessionId (400)
      const sessRes = await sessionsDelete(
        new Request('http://localhost:3000/api/auth/sessions', {
          method: 'DELETE',
          headers: enHeaders,
        })
      );
      assert.equal(sessRes.status, 400);
      assertZeroCjk('DELETE /api/auth/sessions (400 EN)', await sessRes.text());

      // 5. /api/projects/[id]/comments invalid operation payload (400)
      const cmtRes = await commentsPatch(
        new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
          method: 'PATCH',
          headers: enHeaders,
          body: JSON.stringify({ commentId: 'cmt-missing' }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(cmtRes.status, 400);
      assertZeroCjk('PATCH /api/projects/[id]/comments (400 EN)', await cmtRes.text());

      // 6. /api/share/[slug] not found in both ZH and EN
      const shareZh404 = await shareGet(
        new Request('http://localhost:3000/api/share/nonexistent-slug', {
          headers: { 'x-hidesign-locale': 'zh' },
        }),
        { params: Promise.resolve({ slug: 'nonexistent-slug' }) }
      );
      assert.equal(shareZh404.status, 404);
      assert.match(await shareZh404.text(), /公开分享链接已关闭或失效/);

      const shareEn404 = await shareGet(
        new Request('http://localhost:3000/api/share/nonexistent-slug', {
          headers: enHeaders,
        }),
        { params: Promise.resolve({ slug: 'nonexistent-slug' }) }
      );
      assert.equal(shareEn404.status, 404);
      const shareEn404Text = await shareEn404.text();
      assertZeroCjk('GET /api/share/[slug] (404 EN)', shareEn404Text);
      assert.match(shareEn404Text, /Public share link is disabled or expired/);

      const sharePost404 = await sharePost(
        new Request('http://localhost:3000/api/share/nonexistent-slug', {
          method: 'POST',
          headers: enHeaders,
          body: JSON.stringify({ text: 'Hello' }),
        }),
        { params: Promise.resolve({ slug: 'nonexistent-slug' }) }
      );
      assert.equal(sharePost404.status, 404);
      assertZeroCjk('POST /api/share/[slug] (404 EN)', await sharePost404.text());

      // 7. POST /api/projects/[id] update-share invalid pinnedVersionId in EN
      const badSharePin = await projectByIdPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'POST',
          headers: enHeaders,
          body: JSON.stringify({
            action: 'update-share',
            pinnedVersionId: 'ver-does-not-exist',
          }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(badSharePin.status, 400);
      const badSharePinText = await badSharePin.text();
      assertZeroCjk('POST /api/projects/[id] update-share (400 EN)', badSharePinText);
      assert.match(badSharePinText, /Specified historical version snapshot does not exist/);

      // 8. POST & PUT /api/assets/subscriptions missing subscription ID in EN
      const subSync404 = await assetSubscriptionsPost(
        new Request('http://localhost:3000/api/assets/subscriptions', {
          method: 'POST',
          headers: enHeaders,
          body: JSON.stringify({ action: 'sync', id: 'sub-nonexistent' }),
        })
      );
      assert.equal(subSync404.status, 404);
      assertZeroCjk('POST /api/assets/subscriptions sync (404 EN)', await subSync404.text());

      const subPut404 = await assetSubscriptionsPut(
        new Request('http://localhost:3000/api/assets/subscriptions', {
          method: 'PUT',
          headers: enHeaders,
          body: JSON.stringify({ id: 'sub-nonexistent', autoSync: true }),
        })
      );
      assert.equal(subPut404.status, 404);
      assertZeroCjk('PUT /api/assets/subscriptions (404 EN)', await subPut404.text());
    }
  );

  // Also test accounts-only endpoints (/api/notifications & /api/workspaces/[id]/invites) in EN
  await withIsolatedDataDir(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
    },
    async () => {
      const owner = await registerUser({
        name: 'Owner EN',
        email: 'owner-en@api.test',
        password: 'Password123!',
      });
      const headers = {
        'Content-Type': 'application/json',
        'x-hidesign-locale': 'en',
        Cookie: `${SESSION_COOKIE_NAME}=${owner.token}`,
      };

      const ntfPatch400 = await notificationsPatch(
        new Request('http://localhost:3000/api/notifications', {
          method: 'PATCH',
          headers,
          body: JSON.stringify({}),
        })
      );
      assert.equal(ntfPatch400.status, 400);
      assertZeroCjk('PATCH /api/notifications (400 EN)', await ntfPatch400.text());

      const ntfDel400 = await notificationsDelete(
        new Request('http://localhost:3000/api/notifications', {
          method: 'DELETE',
          headers,
        })
      );
      assert.equal(ntfDel400.status, 400);
      assertZeroCjk('DELETE /api/notifications (400 EN)', await ntfDel400.text());

      const invDel400 = await invitesDelete(
        new Request(
          `http://localhost:3000/api/workspaces/${owner.user.workspaceId}/invites`,
          {
            method: 'DELETE',
            headers,
          }
        ),
        { params: Promise.resolve({ id: owner.user.workspaceId }) }
      );
      assert.equal(invDel400.status, 400);
      assertZeroCjk('DELETE /api/workspaces/[id]/invites (400 EN)', await invDel400.text());
    }
  );
});

function buildMinimalSfntTtf(familyName: string, weight = 400): Buffer {
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt16BE(1000, 18);

  const os2 = Buffer.alloc(78);
  os2.writeUInt16BE(weight, 4);

  const segCount = 2;
  const cmapFmt4 = Buffer.alloc(16 + segCount * 8);
  cmapFmt4.writeUInt16BE(4, 0);
  cmapFmt4.writeUInt16BE(cmapFmt4.length, 2);
  cmapFmt4.writeUInt16BE(segCount * 2, 6);
  cmapFmt4.writeUInt16BE(0x4e05, 14);
  cmapFmt4.writeUInt16BE(0xffff, 16);
  cmapFmt4.writeUInt16BE(0x4e00, 20);
  cmapFmt4.writeUInt16BE(0xffff, 22);
  const cmap = Buffer.alloc(12 + cmapFmt4.length);
  cmap.writeUInt16BE(0, 0);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(3, 4);
  cmap.writeUInt16BE(1, 6);
  cmap.writeUInt32BE(12, 8);
  cmapFmt4.copy(cmap, 12);

  const utf16 = Buffer.alloc(familyName.length * 2);
  for (let i = 0; i < familyName.length; i += 1) {
    utf16.writeUInt16BE(familyName.charCodeAt(i), i * 2);
  }
  const nameHeader = Buffer.alloc(18);
  nameHeader.writeUInt16BE(0, 0);
  nameHeader.writeUInt16BE(1, 2);
  nameHeader.writeUInt16BE(18, 4);
  nameHeader.writeUInt16BE(3, 6);
  nameHeader.writeUInt16BE(1, 8);
  nameHeader.writeUInt16BE(0x0409, 10);
  nameHeader.writeUInt16BE(1, 12);
  nameHeader.writeUInt16BE(utf16.length, 14);
  nameHeader.writeUInt16BE(0, 16);
  const nameTbl = Buffer.concat([nameHeader, utf16]);

  const tables = [
    { tag: 'OS/2', data: os2 },
    { tag: 'cmap', data: cmap },
    { tag: 'head', data: head },
    { tag: 'name', data: nameTbl },
  ];
  const dirSize = 12 + tables.length * 16;
  const dir = Buffer.alloc(dirSize);
  dir.writeUInt32BE(0x00010000, 0);
  dir.writeUInt16BE(tables.length, 4);

  let offset = dirSize;
  const chunks: Buffer[] = [dir];
  tables.forEach((t, idx) => {
    const rec = 12 + idx * 16;
    dir.write(t.tag, rec, 4, 'ascii');
    dir.writeUInt32BE(0, rec + 4);
    dir.writeUInt32BE(offset, rec + 8);
    dir.writeUInt32BE(t.data.length, rec + 12);
    const pad = (4 - (t.data.length % 4)) % 4;
    const chunk = pad > 0 ? Buffer.concat([t.data, Buffer.alloc(pad)]) : t.data;
    chunks.push(chunk);
    offset += chunk.length;
  });
  return Buffer.concat(chunks);
}

test(
  'Real Headless Chrome Full-Stack E2E (RUN_CHROME_E2E=1): Brand Kit Start-with-Kit Hero Pill & Atomic Mount, Font Specimen Locale Sync, 4-Role Multi-Context Collaboration & Zero-CJK EN Parity',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const browser = findHeadlessBrowserBinary();
    assert.ok(browser, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    const distDirName = process.env.HIDESIGN_NEXT_DIST_DIR || '.next';
    assert.ok(
      fs.existsSync(path.join(process.cwd(), 'apps/web', distDirName, 'BUILD_ID')),
      `Expected apps/web/${distDirName}/BUILD_ID before RUN_CHROME_E2E=1`
    );

    const userDataDirPath = path.join(process.cwd(), '.hidesign-data/projects.json');
    const userDataMtimeBefore = fs.existsSync(userDataDirPath)
      ? fs.statSync(userDataDirPath).mtimeMs
      : null;

    const allocFreePort = () =>
      new Promise<number>((resolve, reject) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close(() => resolve(p));
        });
        s.on('error', reject);
      });

    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-full-e2e-data-'));
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-full-e2e-prof-'));
    const nextPort = await allocFreePort();

    const nextProc = spawn(
      process.execPath,
      ['server.mjs', '--prod', '--port', String(nextPort)],
      {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpDataDir,
          HIDESIGN_AUTH_MODE: 'accounts',
          HIDESIGN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
        },
        stdio: 'ignore',
      }
    );

    let chromeProc: ReturnType<typeof spawn> | null = null;
    try {
      let ready = false;
      for (let i = 0; i < 90; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Production server.mjs failed to become ready');

      let chromeStderr = '';
      let resolvedCdpPort = 0;
      chromeProc = spawn(
        browser.executablePath,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          '--window-size=1440,900',
          ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
          `--user-data-dir=${profileDir}`,
          '--remote-debugging-port=0',
          'about:blank',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      chromeProc.stderr?.on('data', (chunk: Buffer) => {
        chromeStderr += chunk.toString('utf8');
        if (!resolvedCdpPort) {
          const m = chromeStderr.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
          if (m) resolvedCdpPort = Number(m[1]);
        }
      });

      let browserWsUrl = '';
      for (let i = 0; i < 80; i += 1) {
        if (resolvedCdpPort > 0) {
          try {
            const verRes = await fetch(`http://127.0.0.1:${resolvedCdpPort}/json/version`);
            if (verRes.ok) {
              const ver = (await verRes.json()) as { webSocketDebuggerUrl?: string };
              if (ver.webSocketDebuggerUrl) {
                browserWsUrl = ver.webSocketDebuggerUrl;
                break;
              }
            }
          } catch {
            // wait
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(browserWsUrl, 'Failed to obtain browser-level CDP WebSocket URL');

      const bws = new WebSocket(browserWsUrl);
      await new Promise<void>((resolve, reject) => {
        bws.addEventListener('open', () => resolve(), { once: true });
        bws.addEventListener('error', (e) => reject(e), { once: true });
      });

      let cdpId = 0;
      const pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      const uncaughtExceptions: string[] = [];
      bws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
          method?: string;
          params?: { exceptionDetails?: { text?: string } };
        };
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        } else if (msg.method === 'Runtime.exceptionThrown') {
          uncaughtExceptions.push(msg.params?.exceptionDetails?.text || 'exceptionThrown');
        }
      });

      const sendBrowser = (
        method: string,
        params: Record<string, unknown> = {},
        sessionId?: string
      ): Promise<any> =>
        new Promise((resolve, reject) => {
          const id = ++cdpId;
          pending.set(id, { resolve, reject });
          bws.send(
            JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params })
          );
        });

      const createContextTab = async () => {
        const { browserContextId } = await sendBrowser('Target.createBrowserContext');
        const { targetId } = await sendBrowser('Target.createTarget', {
          url: 'about:blank',
          browserContextId,
        });
        const { sessionId } = await sendBrowser('Target.attachToTarget', {
          targetId,
          flatten: true,
        });
        const send = (method: string, params: Record<string, unknown> = {}) =>
          sendBrowser(method, params, sessionId);
        await send('Page.enable');
        await send('Runtime.enable');
        const evalJs = async <T = any>(expression: string): Promise<T> => {
          const res = await send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
          });
          if (res?.exceptionDetails) {
            throw new Error(`Browser JS exception: ${JSON.stringify(res.exceptionDetails)}`);
          }
          return res?.result?.value as T;
        };
        return { send, evalJs };
      };

      const ownerTab = await createContextTab();
      const adminTab = await createContextTab();
      const editorTab = await createContextTab();
      const viewerTab = await createContextTab();

      // 1. Register Owner, upload Font + Vector + Brand Kit on /resources, verify Font Specimen Locale Sync + Zero-CJK EN Parity + Start-with-Kit Hero Pill & atomic mount!
      await ownerTab.send('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      await new Promise((r) => setTimeout(r, 800));

      const fontDataUrl = `data:font/ttf;base64,${buildMinimalSfntTtf('Celadon Sans').toString('base64')}`;

      const seeded = await ownerTab.evalJs<{
        wsId: string;
        kitId: string;
        adminInvite: string;
        editorInvite: string;
        viewerInvite: string;
      }>(`(async () => {
        const reg = await (await fetch('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Alex Owner', email: 'owner@e2e.test', password: 'Password123!' }),
        })).json();
        const wsId = reg.user.workspaceId;
        const fontRes = await (await fetch('/api/resources', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'font',
            name: 'Celadon Sans',
            slugHint: 'celadon-sans',
            dataUrl: ${JSON.stringify(fontDataUrl)},
          }),
        })).json();
        const vec = await (await fetch('/api/resources', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'vector',
            name: 'Celadon Mark',
            slugHint: 'celadon-mark',
            textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="8" fill="#181715"/></svg>',
          }),
        })).json();
        const kit = await (await fetch('/api/resources/kits', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Celadon Brand Kit',
            designSystemSlug: 'linear',
            resourceUris: [fontRes.resource.uri, vec.resource.uri],
            isDefault: false,
            officialLocked: true,
          }),
        })).json();
        const adInv = await (await fetch('/api/workspaces/' + wsId + '/invites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'admin', maxUses: 2, expiresInHours: null }),
        })).json();
        const edInv = await (await fetch('/api/workspaces/' + wsId + '/invites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'editor', maxUses: 2, expiresInHours: null }),
        })).json();
        const vwInv = await (await fetch('/api/workspaces/' + wsId + '/invites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: 'viewer', maxUses: 2, expiresInHours: 24 }),
        })).json();
        return {
          wsId,
          kitId: kit.brandKit.id,
          adminInvite: adInv.invite.code,
          editorInvite: edInv.invite.code,
          viewerInvite: vwInv.invite.code,
        };
      })()`);

      await ownerTab.send('Page.navigate', { url: `http://127.0.0.1:${nextPort}/resources` });
      for (let i = 0; i < 60; i += 1) {
        const hydrated = await ownerTab.evalJs<boolean>(`(() => {
          const card = document.querySelector('[data-brand-kit-card]');
          const sw = document.querySelector('[data-hidesign-lang-switcher="true"]');
          return Boolean(card && sw && Object.keys(sw).some((k) => k.startsWith('__reactProps')));
        })()`);
        if (hydrated) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      // Verify Font Specimen default preview text syncs ZH <-> EN and zero leaked CJK on /resources in EN!
      const fontLocaleCheck = await ownerTab.evalJs<{
        zhSample: string;
        enSample: string;
        enLeakedCjk: string[];
      }>(`(async () => {
        const getSample = () => {
          const inp = Array.from(document.querySelectorAll('input')).find(
            (el) => (el.getAttribute('aria-label') || '').includes('字体试排') || (el.getAttribute('aria-label') || '').includes('Font specimen')
          );
          return inp ? inp.value : '';
        };
        const zhSample = getSample();
        document.querySelector('[data-hidesign-lang-switcher="true"]')?.click();
        for (let i = 0; i < 40; i += 1) {
          if (document.documentElement.getAttribute('data-locale') === 'en') break;
          await new Promise((r) => setTimeout(r, 80));
        }
        await new Promise((r) => setTimeout(r, 120));
        const enSample = getSample();

        // Collect visible text outside lang switcher for zero-CJK verification
        const cjkRe = /[\\u4e00-\\u9fff]/;
        const enLeakedCjk = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          const p = n.parentElement;
          if (!p || p.closest('[data-hidesign-lang-switcher="true"]') || p.tagName === 'STYLE' || p.tagName === 'SCRIPT') continue;
          const v = (n.nodeValue || '').trim();
          if (v && cjkRe.test(v)) enLeakedCjk.push(v);
        }

        // Toggle back to ZH
        document.querySelector('[data-hidesign-lang-switcher="true"]')?.click();
        for (let i = 0; i < 30; i += 1) {
          if (document.documentElement.getAttribute('data-locale') === 'zh') break;
          await new Promise((r) => setTimeout(r, 60));
        }
        await new Promise((r) => setTimeout(r, 100));
        return { zhSample, enSample, enLeakedCjk };
      })()`);

      assert.match(fontLocaleCheck.zhSample, /春江潮水连海平/);
      assert.match(fontLocaleCheck.enSample, /Crafted typography shapes brand voice/);
      assert.deepEqual(
        fontLocaleCheck.enLeakedCjk,
        [],
        `Expected zero leaked CJK on /resources in EN mode, got: ${JSON.stringify(fontLocaleCheck.enLeakedCjk)}`
      );

      // Click "选用开题" on the Brand Kit card -> navigates to / -> verify [data-hidesign-hero-brand-kit] pill -> create project -> verify brandKitId persisted!
      const startWithKitCheck = await ownerTab.evalJs<{
        hasHeroKitPill: boolean;
        createdProjectId: string;
        persistedBrandKitId: string;
      }>(`(async () => {
        const useBtn = Array.from(document.querySelectorAll('[data-brand-kit-card] button')).find(
          (b) => b.textContent?.includes('选用开题') || b.textContent?.includes('Start with Kit')
        );
        useBtn?.click();
        await new Promise((r) => setTimeout(r, 350));
        const hasHeroKitPill = Boolean(document.querySelector('[data-hidesign-hero-brand-kit]'));

        const ta = document.querySelector('textarea');
        if (ta) {
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
          setter.call(ta, 'Celadon developer portal');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        await new Promise((r) => setTimeout(r, 80));
        const submitBtn = ta?.closest('form')?.querySelector('button[type="submit"]');
        submitBtn?.click();

        for (let i = 0; i < 50; i += 1) {
          if (location.pathname.startsWith('/p/')) break;
          await new Promise((r) => setTimeout(r, 120));
        }
        const createdProjectId = location.pathname.replace(/^\\/p\\//, '');
        const fetched = await (await fetch('/api/projects/' + createdProjectId)).json();
        return {
          hasHeroKitPill,
          createdProjectId,
          persistedBrandKitId: fetched.project?.productGraph?.brandKitId || '',
        };
      })()`);

      assert.equal(
        startWithKitCheck.hasHeroKitPill,
        true,
        'Clicking "选用开题" on /resources must display the mounted Brand Kit pill in the Home hero composer'
      );
      assert.equal(
        startWithKitCheck.persistedBrandKitId,
        seeded.kitId,
        'Creating a project after "选用开题" must atomically persist productGraph.brandKitId without stale-closure loss'
      );

      // 2. Register Admin, Editor & Viewer via invite codes and verify 4-role simultaneous WebSocket presence + RBAC!
      for (const [tab, name, email, code] of [
        [adminTab, 'Blair Admin', 'admin@e2e.test', seeded.adminInvite],
        [editorTab, 'Casey Editor', 'editor@e2e.test', seeded.editorInvite],
        [viewerTab, 'Dana Viewer', 'viewer@e2e.test', seeded.viewerInvite],
      ] as const) {
        await tab.send('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
        await new Promise((r) => setTimeout(r, 500));
        await tab.evalJs(`fetch('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(${JSON.stringify({
            name,
            email,
            password: 'Password123!',
            inviteCode: code,
          })}),
        })`);
        await tab.send('Page.navigate', {
          url: `http://127.0.0.1:${nextPort}/p/${startWithKitCheck.createdProjectId}`,
        });
      }
      await new Promise((r) => setTimeout(r, 1400));

      // Editor posts an @mention comment to Owner; Viewer attempts forbidden project write (403)
      const rbacAndMention = await editorTab.evalJs<{ commentStatus: number }>(`(async () => {
        const res = await fetch('/api/projects/${startWithKitCheck.createdProjectId}/comments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filePath: 'screens/home.html',
            xPct: 40,
            yPct: 30,
            body: 'Hey @Alex Owner please review this layout!',
          }),
        });
        return { commentStatus: res.status };
      })()`);
      assert.equal(rbacAndMention.commentStatus, 201);

      const viewerWriteStatus = await viewerTab.evalJs<number>(`(async () => {
        const res = await fetch('/api/projects/${startWithKitCheck.createdProjectId}', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Viewer Illegal Rename' }),
        });
        return res.status;
      })()`);
      assert.equal(viewerWriteStatus, 403, 'Viewer role must receive 403 on PUT /api/projects/[id]');

      await new Promise((r) => setTimeout(r, 500));

      // Wait for all 3 peer WebSockets (Admin, Editor, Viewer) to register on Owner's presence bar
      for (let i = 0; i < 40; i += 1) {
        const count = await ownerTab.evalJs<number>(
          `Number(document.querySelector('[data-hidesign-collab-presence="true"]')?.getAttribute('data-collab-peer-count') || 0)`
        );
        if (count >= 3) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      // Verify Owner sees >=3 online peers over WS, opens presence popover, received @mention notification, and AccountWorkspacePanel never renders "截止 永久有效"
      const ownerAudit = await ownerTab.evalJs<{
        peerCount: number;
        transport: string;
        popoverOpen: boolean;
        unreadNotifications: number;
        hasBrokenInviteExpiry: boolean;
      }>(`(async () => {
        const presenceBtn = document.querySelector('[data-hidesign-collab-presence="true"]');
        const peerCount = Number(presenceBtn?.getAttribute('data-collab-peer-count') || 0);
        const transport = presenceBtn?.getAttribute('data-collab-transport') || '';
        presenceBtn?.click();
        await new Promise((r) => setTimeout(r, 150));
        const popoverOpen = Boolean(document.querySelector('[data-hidesign-collab-popover="true"]'));
        presenceBtn?.click();

        const ntf = await (await fetch('/api/notifications')).json();
        document.querySelector('[data-hidesign-account-trigger="true"]')?.click();
        await new Promise((r) => setTimeout(r, 250));
        const dlg = document.querySelector('[role="dialog"]');
        const membersTab = dlg && Array.from(dlg.querySelectorAll('button')).find((b) => b.textContent?.includes('成员与权限'));
        membersTab?.click();
        await new Promise((r) => setTimeout(r, 300));
        const text = dlg?.textContent || '';
        return {
          peerCount,
          transport,
          popoverOpen,
          unreadNotifications: ntf.unreadCount || 0,
          hasBrokenInviteExpiry: text.includes('截止 永久有效'),
        };
      })()`);

      assert.ok(ownerAudit.peerCount >= 3, `Expected >=3 online collaborators across 4 roles, got ${ownerAudit.peerCount}`);
      assert.equal(ownerAudit.transport, 'ws');
      assert.equal(ownerAudit.popoverOpen, true);
      assert.ok(ownerAudit.unreadNotifications >= 1, 'Expected Owner to receive @mention notification');
      assert.equal(ownerAudit.hasBrokenInviteExpiry, false, 'Non-expiring invite codes must never render "截止 永久有效"');

      // 3. Verify SSR /p/[id]?stage=prototype&view=flow on a >=3-screen project hydrates cleanly (0 React #418),
      //    Stage-3 deep-link inference (/p/[id]?view=flow & /p/[id]?files=1) on stored Stage 1 ('idea') survives exit+reload,
      //    and rapid workspace switch while /api/resources is slow in Workspace A never leaks Brand Kits into Workspace B!
      const showcaseSetup = await ownerTab.evalJs<{ showcaseId: string }>(`(async () => {
        const res = await fetch('/api/projects/showcase', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ locale: 'zh' }),
        });
        const j = await res.json();
        await fetch('/api/projects/' + j.project.id, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ activeStage: 'idea' }),
        });
        return { showcaseId: j.project.id };
      })()`);

      await ownerTab.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/${showcaseSetup.showcaseId}?view=flow`,
      });
      for (let i = 0; i < 40; i += 1) {
        const cards = await ownerTab.evalJs<number>(
          `document.querySelectorAll('[data-flow-card="true"]').length`
        );
        if (cards >= 3) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      // Exit Flow Canvas and reload page -> must remain on Stage 3 Prototype (never snap back to Stage 1!)
      await ownerTab.evalJs(
        `document.querySelector('[data-hidesign-flow-canvas-toggle="true"]')?.click()`
      );
      await new Promise((r) => setTimeout(r, 300));
      await ownerTab.send('Page.reload', {});
      await new Promise((r) => setTimeout(r, 1100));
      const stayedOnStage3AfterReload = await ownerTab.evalJs<boolean>(
        `Boolean(document.querySelector('[data-hidesign-flow-canvas-toggle="true"]'))`
      );
      assert.equal(
        stayedOnStage3AfterReload,
        true,
        'Exiting ?view=flow on a Stage-1-stored project and reloading must stay on Stage 3 Prototype'
      );

      // Deep-link /p/[id]?files=1 on stored Stage 1 project -> must infer Stage 3 and preserve ?files=1
      await ownerTab.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/${showcaseSetup.showcaseId}?files=1`,
      });
      await new Promise((r) => setTimeout(r, 1000));
      const filesDeepLinkCheck = await ownerTab.evalJs<{ search: string; onProto: boolean }>(
        `({ search: location.search, onProto: Boolean(document.querySelector('[data-hidesign-flow-canvas-toggle="true"]')) })`
      );
      assert.equal(filesDeepLinkCheck.onProto, true);
      assert.match(filesDeepLinkCheck.search, /files=1/);

      // Rapid workspace switch while Workspace A /api/resources is delayed must never leak Workspace A Brand Kits into Workspace B
      const alphaWsId = await ownerTab.evalJs<string>(
        `(async () => (await (await fetch('/api/auth/me')).json()).user.workspaceId)()`
      );
      const betaWsId = await ownerTab.evalJs<string>(`(async () => {
        const r = await fetch('/api/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Isolated Beta Space' }),
        });
        const j = await r.json();
        await fetch('/api/workspaces/${alphaWsId}/switch', { method: 'POST' });
        return j.workspace.id;
      })()`);
      await ownerTab.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/resources`,
      });
      await new Promise((r) => setTimeout(r, 800));
      const leakedAlphaKitIntoBeta = await ownerTab.evalJs<boolean>(`(async () => {
        const origFetch = window.fetch.bind(window);
        let delayedOnce = false;
        window.fetch = async (input, init) => {
          const u = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url);
          if (u.startsWith('/api/resources') && !delayedOnce) {
            delayedOnce = true;
            const p = origFetch(input, init);
            await new Promise((r) => setTimeout(r, 550));
            return p;
          }
          return origFetch(input, init);
        };
        document.querySelector('[data-home-nav-section="home"]')?.click();
        await new Promise((r) => setTimeout(r, 50));
        document.querySelector('[data-home-nav-section="resources"]')?.click();
        await new Promise((r) => setTimeout(r, 60));
        document.querySelector('[data-hidesign-account-trigger="true"]')?.click();
        await new Promise((r) => setTimeout(r, 200));
        const betaSwitchBtn = document.querySelector('[data-workspace-row="${betaWsId}"] button');
        betaSwitchBtn?.click();
        await new Promise((r) => setTimeout(r, 900));
        return (document.body?.innerText || '').includes('Celadon Official Kit');
      })()`);
      assert.equal(
        leakedAlphaKitIntoBeta,
        false,
        'Slow in-flight /api/resources from previous workspace must never overwrite Brand Kits after switching workspaces'
      );

      assert.deepEqual(uncaughtExceptions, [], 'Expected zero uncaught browser JS exceptions (including zero React #418 hydration errors)');

      bws.close();

      const userDataMtimeAfter = fs.existsSync(userDataDirPath)
        ? fs.statSync(userDataDirPath).mtimeMs
        : null;
      assert.equal(userDataMtimeAfter, userDataMtimeBefore);
    } finally {
      if (chromeProc) chromeProc.kill('SIGKILL');
      nextProc.kill('SIGTERM');
      await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
);
