import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import { loadAssetCatalog } from '@hidesign/agent-core';
import {
  createNewProject,
  deleteDsSubscription,
  flushPendingProjectStoreWrites,
  listDsSubscriptions,
} from '@hidesign/db';
import {
  ensureEnglishExactCatalogLoaded,
  evaluateStageWorkflow,
  type AssetCatalog,
  type DesignSystemCatalogItem,
  type DesignSystemSubscriptionRecord,
  type ProjectRecord,
} from '@hidesign/shared';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import {
  buildHomeQueryFromSyncState,
  buildHomeSectionUrl,
  buildProjectQueryFromWorkspaceSnapshot,
  buildProjectWorkspaceUrl,
  getHomeSectionPath,
  normalizeAccountPanelTab,
  normalizeDesignSystemModalTab,
  normalizeHomeSection,
  normalizePrototypeDeviceViewport,
  normalizeShareHandoffTab,
  parseHomeRouteQuery,
  parseProjectRouteQuery,
  parseStudioLocation,
  safeDecodeUriSegment,
} from '../apps/web/src/lib/studioRouting';

const CJK_RE = /[\u4e00-\u9fff]/;

const ISOLATED_DATA_DIR = fsSync.mkdtempSync(
  path.join(os.tmpdir(), 'hidesign-url-routing-unit-')
);
process.env.HIDESIGN_DATA_DIR = ISOLATED_DATA_DIR;

test.after(async () => {
  await flushPendingProjectStoreWrites(ISOLATED_DATA_DIR).catch(() => undefined);
  await fs.rm(ISOLATED_DATA_DIR, { recursive: true, force: true }).catch(() => undefined);
});

function assertZeroLeakedCjk(label: string, html: string): void {
  const cleaned = html
    .replace(
      /<button[^>]*data-hidesign-lang-switcher="true"[\s\S]*?<\/button>/g,
      '<button data-hidesign-lang-switcher="true"></button>'
    )
    .replace(/<option\s+value="[^"]*"/gi, '<option')
    .replace(/\ssrcDoc="[^"]*"/gi, '');
  const match = CJK_RE.exec(cleaned);
  assert.equal(
    match,
    null,
    `[${label}] leaked untranslated CJK "${match?.[0] || ''}" near: ${
      match ? cleaned.slice(Math.max(0, match.index - 40), match.index + 60) : ''
    }`
  );
}

const noop = () => {};
const asyncNoop = async () => {};

test('studioRouting pure URL codec parses & serializes Home sections, filters, modals, and Project workspace states cleanly', () => {
  // 1. Home section canonical paths & normalization
  assert.equal(getHomeSectionPath('home'), '/');
  assert.equal(getHomeSectionPath('projects'), '/projects');
  assert.equal(getHomeSectionPath('design-systems'), '/design-systems');
  assert.equal(getHomeSectionPath('trash'), '/trash');
  assert.equal(normalizeHomeSection(' DESIGN-SYSTEMS '), 'design-systems');
  assert.equal(normalizeHomeSection('unknown-section'), null);
  assert.equal(normalizePrototypeDeviceViewport('Mobile'), 'mobile');
  assert.equal(normalizePrototypeDeviceViewport('watch'), null);
  assert.equal(normalizeDesignSystemModalTab('TOKENS'), 'tokens');
  assert.equal(normalizeDesignSystemModalTab('invalid'), null);
  assert.equal(safeDecodeUriSegment('proj%20%E4%B8%AD%E6%96%87'), 'proj 中文');
  assert.equal(safeDecodeUriSegment('malformed%ZZid'), 'malformed%ZZid');

  // 2. parseStudioLocation across canonical routes, trailing slashes, legacy ?section= fallback, and /p/[id]
  const rootLoc = parseStudioLocation('/', '');
  assert.equal(rootLoc.view, 'home');
  if (rootLoc.view === 'home') {
    assert.equal(rootLoc.homeSection, 'home');
    assert.equal(rootLoc.isLegacyQuerySection, false);
  }

  const dsLoc = parseStudioLocation(
    '/design-systems/',
    '?q=vercel&category=Developer+Tools&polarity=dark&source=builtin&ds=vercel&tab=tokens'
  );
  assert.equal(dsLoc.view, 'home');
  if (dsLoc.view === 'home') {
    assert.equal(dsLoc.homeSection, 'design-systems');
    assert.equal(dsLoc.isLegacyQuerySection, false);
    assert.equal(dsLoc.homeQuery.q, 'vercel');
    assert.equal(dsLoc.homeQuery.category, 'Developer Tools');
    assert.equal(dsLoc.homeQuery.polarity, 'dark');
    assert.equal(dsLoc.homeQuery.source, 'builtin');
    assert.equal(dsLoc.homeQuery.ds, 'vercel');
    assert.equal(dsLoc.homeQuery.tab, 'tokens');
  }

  const legacyLoc = parseStudioLocation('/', '?section=design-systems&polarity=warm');
  assert.equal(legacyLoc.view, 'home');
  if (legacyLoc.view === 'home') {
    assert.equal(legacyLoc.homeSection, 'design-systems');
    assert.equal(legacyLoc.isLegacyQuerySection, true);
    assert.equal(legacyLoc.homeQuery.polarity, 'warm');
  }

  const projListLoc = parseStudioLocation(
    '/projects',
    '?q=bakery&sort=name-asc&status=approved&folder=Q1&tag=mobile'
  );
  assert.equal(projListLoc.view, 'home');
  if (projListLoc.view === 'home') {
    assert.equal(projListLoc.homeSection, 'projects');
    assert.equal(projListLoc.homeQuery.q, 'bakery');
    assert.equal(projListLoc.homeQuery.sort, 'name-asc');
    assert.equal(projListLoc.homeQuery.status, 'approved');
    assert.equal(projListLoc.homeQuery.folder, 'Q1');
    assert.equal(projListLoc.homeQuery.tag, 'mobile');
  }

  const trashLoc = parseStudioLocation('/trash', '');
  assert.equal(trashLoc.view, 'home');
  if (trashLoc.view === 'home') {
    assert.equal(trashLoc.homeSection, 'trash');
  }

  const wsLoc = parseStudioLocation(
    '/p/proj-demo%201',
    '?stage=prototype&screen=detail.html&state=empty&viewport=mobile&view=code&split=0&file=tokens.css&files=1&panel=critique&ds=claude&tab=design-md'
  );
  assert.equal(wsLoc.view, 'project');
  if (wsLoc.view === 'project') {
    assert.equal(wsLoc.projectId, 'proj-demo 1');
    assert.equal(wsLoc.projectQuery.stage, 'prototype');
    assert.equal(wsLoc.projectQuery.screen, 'detail.html');
    assert.equal(wsLoc.projectQuery.state, 'empty');
    assert.equal(wsLoc.projectQuery.viewport, 'mobile');
    assert.equal(wsLoc.projectQuery.view, 'code');
    assert.equal(wsLoc.projectQuery.split, false);
    assert.equal(wsLoc.projectQuery.file, 'tokens.css');
    assert.equal(wsLoc.projectQuery.files, true);
    assert.equal(wsLoc.projectQuery.panel, 'critique');
    assert.equal(wsLoc.projectQuery.ds, 'claude');
    assert.equal(wsLoc.projectQuery.tab, 'design-md');
  }

  // 3. Invalid / malformed query params are sanitized & ignored safely
  const noisyHomeQ = parseHomeRouteQuery({
    sort: 'bogus',
    status: 'invalid',
    polarity: 'neon',
    source: 'hacked',
    modal: 'unknown',
    tab: 'edit', // ignored when `ds` is absent
    folder: 'all',
    tag: 'all',
    category: 'all',
  });
  assert.deepEqual(noisyHomeQ, {});

  const noisyProjQ = parseProjectRouteQuery({
    stage: 'invalid',
    state: 'unknown-state',
    viewport: 'tv',
    view: '3d',
    file: 'secret.env',
    panel: 'admin',
  });
  assert.deepEqual(noisyProjQ, {});

  // 4. Clean URL builders omit defaults and emit deterministic query strings for active state
  assert.equal(
    buildHomeSectionUrl('home', {
      projectSort: 'updated-desc',
      projectSearch: 'ignored-on-home',
      filters: {
        statusFilter: 'approved',
        dsSearch: 'ignored-on-home',
        dsPolarityFilter: 'dark',
      },
    }),
    '/'
  );
  assert.equal(
    buildHomeSectionUrl('design-systems', {
      filters: {
        dsSearch: 'linear',
        dsCategory: 'all',
        dsPolarityFilter: 'dark',
        dsSourceFilter: 'all',
      },
      ds: 'linear',
      tab: 'specimen', // default tab omitted!
    }),
    '/design-systems?q=linear&polarity=dark&ds=linear'
  );
  assert.equal(
    buildHomeSectionUrl('design-systems', {
      ds: 'custom-brand',
      tab: 'edit',
      modal: 'subscriptions', // ds takes precedence over background library modal param
    }),
    '/design-systems?ds=custom-brand&tab=edit'
  );
  assert.equal(
    buildHomeSectionUrl('design-systems', {
      modal: 'brand-assets',
    }),
    '/design-systems?modal=brand-assets'
  );
  assert.equal(
    buildHomeSectionUrl('projects', {
      projectSearch: '  sprint  ',
      projectSort: 'updated-asc',
      filters: {
        statusFilter: 'in_review',
        folderFilter: 'Core',
        tagFilter: 'v2',
      },
    }),
    '/projects?q=sprint&sort=updated-asc&status=in_review&folder=Core&tag=v2'
  );

  // Project workspace URL stays clean `/p/<id>` at defaults
  assert.equal(
    buildProjectWorkspaceUrl('proj-123', {
      stage: 'prototype',
      includeStage: false,
      screen: 'index.html',
      includeScreen: false,
      entryScreen: 'index.html',
      viewState: 'populated',
      workspace: {
        viewport: 'desktop',
        defaultViewport: 'desktop',
        showTweaks: false,
        showFiles: false,
        inspectMetaFile: null,
        showCode: false,
        codeSplitMode: true,
        flowCanvasMode: false,
        deckMode: false,
      },
    }),
    '/p/proj-123'
  );

  assert.equal(
    buildProjectWorkspaceUrl('proj-123', {
      stage: 'prototype',
      includeStage: true,
      screen: 'checkout.html',
      includeScreen: true,
      entryScreen: 'index.html',
      viewState: 'loading',
      workspace: {
        viewport: 'mobile',
        defaultViewport: 'desktop',
        showTweaks: true,
        showFiles: true,
        inspectMetaFile: 'DESIGN.md',
        showCode: true,
        codeSplitMode: false,
        flowCanvasMode: false,
        deckMode: false,
      },
    }),
    '/p/proj-123?stage=prototype&screen=checkout.html&state=loading&viewport=mobile&view=code&split=0&file=DESIGN.md&files=1&panel=tweaks'
  );

  // Mobile (<768px) chat pane persists via ?pane=chat while desktop omits it
  assert.equal(
    buildProjectWorkspaceUrl('proj-123', {
      stage: 'idea',
      mobilePane: 'chat',
      isMobileViewport: true,
    }),
    '/p/proj-123?pane=chat'
  );
  assert.equal(
    buildProjectWorkspaceUrl('proj-123', {
      stage: 'idea',
      mobilePane: 'chat',
      isMobileViewport: false,
    }),
    '/p/proj-123'
  );
  assert.equal(parseProjectRouteQuery('?pane=chat').pane, 'chat');

  // 5. Global modals (`models`, `account` + `acctTab`), ShareHandoffModal `shareTab`, and live snapshot query builders
  assert.equal(normalizeAccountPanelTab('MEMBERS'), 'members');
  assert.equal(normalizeAccountPanelTab('invalid'), null);
  assert.equal(normalizeShareHandoffTab('MCP'), 'mcp');
  assert.equal(normalizeShareHandoffTab('unknown'), null);

  assert.equal(
    buildHomeSectionUrl('design-systems', {
      modal: 'models',
    }),
    '/design-systems?modal=models'
  );
  assert.equal(
    buildHomeSectionUrl('home', {
      modal: 'account',
      acctTab: 'workspaces', // default omitted
    }),
    '/?modal=account'
  );
  assert.equal(
    buildHomeSectionUrl('projects', {
      modal: 'account',
      acctTab: 'members',
    }),
    '/projects?modal=account&acctTab=members'
  );
  assert.deepEqual(parseHomeRouteQuery('?modal=account&acctTab=members'), {
    modal: 'account',
    acctTab: 'members',
  });

  assert.equal(
    buildProjectWorkspaceUrl('proj-123', {
      stage: 'prototype',
      panel: 'share',
      shareTab: 'share', // default omitted
      modal: 'brand-assets',
    }),
    '/p/proj-123?panel=share&modal=brand-assets'
  );
  assert.equal(
    buildProjectWorkspaceUrl('proj-123', {
      stage: 'prototype',
      panel: 'share',
      shareTab: 'mcp',
      modal: 'account',
      acctTab: 'account',
    }),
    '/p/proj-123?panel=share&shareTab=mcp&modal=account&acctTab=account'
  );
  assert.deepEqual(
    parseProjectRouteQuery('?panel=share&shareTab=mcp&modal=account&acctTab=account'),
    {
      panel: 'share',
      shareTab: 'mcp',
      modal: 'account',
      acctTab: 'account',
    }
  );

  assert.deepEqual(
    buildHomeQueryFromSyncState('design-systems', {
      filters: {
        dsSearch: '  linear  ',
        dsPolarityFilter: 'dark',
        dsCategory: 'all',
        dsSourceFilter: 'all',
        statusFilter: 'all',
        folderFilter: 'all',
        tagFilter: 'all',
      },
    }),
    { q: 'linear', polarity: 'dark' }
  );
  assert.deepEqual(
    buildProjectQueryFromWorkspaceSnapshot({
      viewport: 'mobile',
      defaultViewport: 'desktop',
      showCode: true,
      codeSplitMode: false,
      showFiles: true,
      inspectMetaFile: 'tokens.css',
      showTweaks: true,
    }),
    {
      viewport: 'mobile',
      view: 'code',
      split: false,
      files: true,
      file: 'tokens.css',
      panel: 'tweaks',
    }
  );
});

test('Next.js App Router pages, WorkspaceChrome, EntryHomeView, and ProjectRightWorkspace uphold SSR reload parity and bilingual EN hygiene', async () => {
  await ensureEnglishExactCatalogLoaded();
  const root = process.cwd();
  const [homePageSrc, dsPageSrc, projectsPageSrc, trashPageSrc, projDeepPageSrc] =
    await Promise.all([
      fs.readFile(path.join(root, 'apps/web/app/page.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/app/design-systems/page.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/app/projects/page.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/app/trash/page.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/app/p/[id]/page.tsx'), 'utf8'),
    ]);

  for (const [label, src] of [
    ['app/page.tsx', homePageSrc],
    ['app/design-systems/page.tsx', dsPageSrc],
    ['app/projects/page.tsx', projectsPageSrc],
    ['app/trash/page.tsx', trashPageSrc],
    ['app/p/[id]/page.tsx', projDeepPageSrc],
  ] as const) {
    assert.match(
      src,
      /export const dynamic = 'force-dynamic';/,
      `${label} must force dynamic SSR`
    );
  }
  assert.match(dsPageSrc, /initialHomeSection="design-systems"/);
  assert.match(projectsPageSrc, /initialHomeSection="projects"/);
  assert.match(trashPageSrc, /initialHomeSection="trash"/);
  assert.match(trashPageSrc, /includeTrashedProjects:\s*true/);
  assert.match(projDeepPageSrc, /parseProjectRouteQuery/);
  assert.match(projDeepPageSrc, /initialProjectQuery=\{initialProjectQuery\}/);

  // 1. WorkspaceChrome active tab disambiguation between `/` ('home') and `/design-systems`
  const chromeOnHomeHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(WorkspaceChrome, {
        activeView: 'home',
        homeSection: 'home',
        activeProjectId: null,
        openProjectIds: [],
        projects: [],
        railOpen: true,
        isLiveModel: false,
        modelLabel: 'Not configured',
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
  assertZeroLeakedCjk('WorkspaceChrome EN (home)', chromeOnHomeHtml);
  assert.match(chromeOnHomeHtml, /aria-current="page"[^>]*>[\s\S]*?<span>Home<\/span>/);

  const chromeOnDsHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(WorkspaceChrome, {
        activeView: 'home',
        homeSection: 'design-systems',
        activeProjectId: null,
        openProjectIds: [],
        projects: [],
        railOpen: true,
        isLiveModel: false,
        modelLabel: 'Not configured',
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
  assertZeroLeakedCjk('WorkspaceChrome EN (design-systems)', chromeOnDsHtml);
  assert.doesNotMatch(chromeOnDsHtml, /aria-current="page"[^>]*>[\s\S]*?<span>Home<\/span>/);
  assert.match(
    chromeOnDsHtml,
    /aria-current="page"[^>]*>[\s\S]*?<span>Design Systems<\/span>/
  );

  // 2. EntryHomeView SSR on `/design-systems` & `/projects` renders target section + initial query filters immediately on frame 0
  const catalog: AssetCatalog = await loadAssetCatalog('default');
  const sampleProj: ProjectRecord = await createNewProject(
    'Routing Audit Demo',
    'Verify URL routing & reload persistence',
    {
      designSystemSlug: 'vercel',
      stage: 'prototype',
    }
  );
  const approvedProj: ProjectRecord = {
    ...sampleProj,
    lifecycleStatus: 'approved',
    folder: 'Core',
    tags: ['Q1'],
    files: {
      'index.html': '<!doctype html><html><head><title>Home</title></head><body><h1>Home</h1></body></html>',
      'detail.html': '<!doctype html><html><head><title>Detail</title></head><body><h1>Detail</h1></body></html>',
    },
    productGraph: {
      ...sampleProj.productGraph,
      screens: [
        {
          id: 'scr-1',
          code: '01',
          title: 'Home',
          route: '/',
          filePath: 'index.html',
          purpose: 'Entry screen',
        },
        {
          id: 'scr-2',
          code: '02',
          title: 'Detail',
          route: '/detail',
          filePath: 'detail.html',
          purpose: 'Detail screen',
        },
      ],
    },
  };

  const dsSsrEn = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(EntryHomeView, {
        railOpen: true,
        section: 'design-systems',
        projects: [approvedProj],
        catalog,
        tokensBySlug: {},
        isLiveModel: false,
        modelLabel: 'Not configured',
        creating: false,
        initialHomeQuery: { q: 'vercel', polarity: 'dark' },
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
  assertZeroLeakedCjk('EntryHomeView EN (/design-systems)', dsSsrEn);
  assert.ok(
    dsSsrEn.includes('Design System Library'),
    'SSR on /design-systems must render Design System Library heading immediately without flashing Home hero'
  );
  assert.ok(dsSsrEn.includes('value="vercel"'), 'SSR must hydrate dsSearch input value from URL query');

  const projectsSsrZh = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(EntryHomeView, {
        railOpen: true,
        section: 'projects',
        projects: [approvedProj],
        catalog,
        tokensBySlug: {},
        isLiveModel: false,
        modelLabel: '未配置',
        creating: false,
        projectSearch: 'Routing',
        projectSort: 'name-asc',
        initialHomeQuery: { q: 'Routing', sort: 'name-asc', status: 'approved' },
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
  assert.ok(projectsSsrZh.includes('全部项目'));
  assert.ok(projectsSsrZh.includes('Routing Audit Demo'));

  // 3. ProjectRightWorkspace SSR hydrates Code view / Meta file inspector / Tweaks drawer from `initialWorkspaceQuery` (while guarding read-only Viewer)
  const wsCodeSsr = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(ProjectRightWorkspace, {
        project: approvedProj,
        stage: 'prototype',
        workflow: evaluateStageWorkflow(approvedProj),
        chatCollapsed: false,
        catalog,
        designMd: '# Design MD',
        tokensCss: ':root { --accent: #111; }',
        saving: false,
        agentBusy: false,
        openCritiqueCount: 0,
        initialWorkspaceQuery: {
          view: 'code',
          split: false,
          files: true,
        },
        onExpandChat: noop,
        onChangeStage: noop,
        onSelectTension: noop,
        onSelectDesignSystem: noop,
        onPreviewDesignSystem: noop,
        onOpenCreateDesignSystem: noop,
        onSelectWireframeTemplate: noop,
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
    )
  );
  assert.ok(
    wsCodeSsr.includes('&lt;!doctype html&gt;') || wsCodeSsr.includes('退出源码'),
    'ProjectRightWorkspace must render Code Editor on SSR when initialWorkspaceQuery.view === "code"'
  );
});

test('Design Systems Library (/design-systems) hydrates subscription count badge & summary banner on frame 0 without requiring user click (ZH & EN, Owner & Viewer, hydrated & unhydrated fallback)', async () => {
  await ensureEnglishExactCatalogLoaded();
  const root = process.cwd();
  const [bootstrapSrc, bootstrapTypesSrc, appSrc] = await Promise.all([
    fs.readFile(path.join(root, 'apps/web/src/lib/workspaceBootstrap.ts'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/lib/workspaceBootstrapTypes.ts'), 'utf8'),
    fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);

  assert.match(
    bootstrapTypesSrc,
    /initialSubscriptions\?:\s*DesignSystemSubscriptionRecord\[\]\s*\|\s*null/
  );
  const subBootstrapMatches = bootstrapSrc.match(/listWorkspaceSubscriptions\(/g) || [];
  assert.ok(
    subBootstrapMatches.length >= 3,
    'workspaceBootstrap.ts must hydrate initialSubscriptions in loadHomePageBootstrap, loadProjectPageBootstrap, and post-switchedWorkspace project deep-link reload'
  );
  assert.doesNotMatch(
    bootstrapSrc,
    /listWorkspaceSubscriptions\([^)]*\)\.catch\(\(\)\s*=>\s*\[\]\)/,
    'workspaceBootstrap.ts must catch transient listWorkspaceSubscriptions errors to null (never []) so dsSubscriptionsHydrated stays false and inferredSubscriptionFeedCount fallback remains active'
  );
  assert.match(appSrc, /initialBootstrap\?\.initialSubscriptions/);
  assert.match(appSrc, /subscriptionsHydrated=\{dsSubscriptionsHydrated\}/);
  assert.match(
    appSrc,
    /Promise\.all\(\[\s*fetch\('\/api\/auth\/me'[\s\S]*?fetch\('\/api\/assets'[\s\S]*?fetch\('\/api\/assets\/subscriptions'/,
    'Non-background loadWorkspaceData must fetch /api/assets/subscriptions in parallel inside Promise.all alongside /api/auth/me and /api/assets'
  );
  assert.match(
    appSrc,
    /syncDueSeq\s*!==\s*subscriptionsFetchSeqRef\.current/,
    'Background sync-due completion must guard against newer subscriptionsFetchSeqRef mutations'
  );
  assert.match(
    appSrc,
    /if\s*\(skipInitialMountSubRefreshRef\.current\)\s*\{\s*skipInitialMountSubRefreshRef\.current\s*=\s*false;\s*return;\s*\}\s*if\s*\(authRequired\s*&&\s*!user\)\s*return;/,
    'skipInitialMountSubRefreshRef must clear on initial mount before authRequired && !user early return'
  );
  assert.match(
    appSrc,
    /modalWorkspaceEpoch\s*!==\s*workspaceLoadEpochRef\.current/,
    'DesignSystemSubscriptionsModal callbacks must drop stale cross-workspace responses via workspaceLoadEpochRef'
  );

  // Legacy local JSON subscription records without workspaceId default to ws-demo (matching customDesignSystems.ts) while staying isolated from other workspaces
  const legacySubFile = path.join(ISOLATED_DATA_DIR, 'design-system-subscriptions.json');
  await fs.writeFile(
    legacySubFile,
    JSON.stringify(
      {
        subscriptions: [
          {
            id: 'sub-legacy-no-ws',
            name: 'Legacy Pre-Workspace Feed',
            url: 'https://example.com/legacy-feed.json',
            autoSync: false,
            status: 'synced',
            itemCount: 2,
            syncedSlugs: ['custom-sub-linear', 'custom-sub-stripe'],
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );
  const wsDemoSubs = await listDsSubscriptions('ws-demo');
  assert.equal(wsDemoSubs.length, 1);
  assert.equal(wsDemoSubs[0]?.id, 'sub-legacy-no-ws');
  assert.equal(wsDemoSubs[0]?.workspaceId, 'ws-demo');
  const otherWsSubs = await listDsSubscriptions('ws-other');
  assert.equal(otherWsSubs.length, 0);
  const removedLegacy = await deleteDsSubscription('sub-legacy-no-ws', 'ws-demo');
  assert.equal(removedLegacy?.id, 'sub-legacy-no-ws');
  assert.equal((await listDsSubscriptions('ws-demo')).length, 0);

  const baseCatalog: AssetCatalog = await loadAssetCatalog('default');
  const nowIso = '2026-12-28T12:00:00.000Z';
  const subItemsFeedA: DesignSystemCatalogItem[] = [
    {
      slug: 'custom-sub-linear',
      name: 'Linear Subscribed',
      category: 'AI 与开发',
      description: 'Subscribed dark engineering workspace',
      isCustom: true,
      tags: ['深色界面'],
      source: {
        type: 'subscription',
        subscriptionId: 'sub-feed-a',
        subscriptionName: 'VoltAgent Feed',
        url: 'https://raw.githubusercontent.com/VoltAgent/awesome-design-md/main/design-md/linear/DESIGN.md',
        syncedAt: nowIso,
      },
      swatch: { accent: '#5e6ad2', bg: '#08090a', ink: '#f7f8f8' },
    },
    {
      slug: 'custom-sub-stripe',
      name: 'Stripe Subscribed',
      category: '金融与商业',
      description: 'Subscribed fintech system',
      isCustom: true,
      tags: ['高对比'],
      source: {
        type: 'subscription',
        subscriptionId: 'sub-feed-a',
        subscriptionName: 'VoltAgent Feed',
        url: 'https://raw.githubusercontent.com/VoltAgent/awesome-design-md/main/design-md/stripe/DESIGN.md',
        syncedAt: nowIso,
      },
      swatch: { accent: '#635bff', bg: '#ffffff', ink: '#0a2540' },
    },
  ];
  const subItemFeedB: DesignSystemCatalogItem = {
    slug: 'custom-sub-google',
    name: 'Google Labs Subscribed',
    category: 'AI 与开发',
    description: 'Second subscribed feed system',
    isCustom: true,
    tags: ['浅色'],
    source: {
      type: 'subscription',
      subscriptionId: 'sub-feed-b',
      subscriptionName: 'Google Labs Feed',
      url: 'https://raw.githubusercontent.com/google-labs-code/design.md/main/examples/clean/DESIGN.md',
      syncedAt: nowIso,
    },
    swatch: { accent: '#1a73e8', bg: '#ffffff', ink: '#202124' },
  };

  const singleFeedCatalog: AssetCatalog = {
    ...baseCatalog,
    designSystems: [...subItemsFeedA, ...baseCatalog.designSystems],
  };
  const twoFeedsCatalog: AssetCatalog = {
    ...baseCatalog,
    designSystems: [...subItemsFeedA, subItemFeedB, ...baseCatalog.designSystems],
  };
  const subRecordA: DesignSystemSubscriptionRecord = {
    id: 'sub-feed-a',
    workspaceId: 'ws-demo',
    name: 'VoltAgent Feed',
    url: 'github:VoltAgent/awesome-design-md/design-md',
    autoSync: true,
    status: 'synced',
    lastSyncedAt: nowIso,
    itemCount: 2,
    syncedSlugs: ['custom-sub-linear', 'custom-sub-stripe'],
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const baseDsViewProps = {
    railOpen: true,
    section: 'design-systems' as const,
    projects: [],
    tokensBySlug: {},
    isLiveModel: false,
    modelLabel: '未配置',
    creating: false,
    onChangeSection: noop,
    onOpenProject: noop,
    onRenameProject: asyncNoop,
    onDuplicateProject: asyncNoop,
    onDeleteProject: asyncNoop,
    onCreateFromHero: asyncNoop,
    onPreviewDesignSystem: noop,
    onOpenCreateDesignSystem: noop,
    onOpenSubscriptionsModal: noop,
    onSyncAllSubscriptions: asyncNoop,
    onOpenModelSettings: noop,
  };

  // 1. Hydrated SSR subscriptions (ZH & EN, Owner & Read-Only Viewer) render badge count + banner immediately
  const hydratedOwnerZh = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(EntryHomeView, {
        ...baseDsViewProps,
        catalog: singleFeedCatalog,
        subscriptions: [subRecordA],
        subscriptionsHydrated: true,
        canWriteDesignSystem: true,
      })
    )
  );
  assert.match(hydratedOwnerZh, /<span>订阅<\/span><span[^>]*>1<\/span>/);
  assert.match(hydratedOwnerZh, /已订阅[\s\S]*?>1<\/strong>[\s\S]*?个外部规范源（共同步[\s\S]*?>2<\/strong>[\s\S]*?套规范）/);

  const hydratedViewerEn = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(EntryHomeView, {
        ...baseDsViewProps,
        catalog: singleFeedCatalog,
        modelLabel: 'Not configured',
        subscriptions: [subRecordA],
        subscriptionsHydrated: true,
        canWriteDesignSystem: false,
      })
    )
  );
  assertZeroLeakedCjk('EntryHomeView EN (hydrated viewer subscriptions)', hydratedViewerEn);
  assert.match(hydratedViewerEn, /<span>Subscriptions<\/span><span[^>]*>1<\/span>/);
  assert.match(
    hydratedViewerEn,
    /Subscribed to[\s\S]*?>1<\/strong>[\s\S]*?external feed \([\s\S]*?>2<\/strong>[\s\S]*?systems synced\)/
  );

  // 2. Unhydrated client-transition fallback (`subscriptions: []`, `subscriptionsHydrated: false`) infers distinct feed count from catalog so count is never blank while subscribed cards render below
  const unhydratedOwnerZh = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(EntryHomeView, {
        ...baseDsViewProps,
        catalog: twoFeedsCatalog,
        subscriptions: [],
        subscriptionsHydrated: false,
        canWriteDesignSystem: true,
      })
    )
  );
  assert.match(unhydratedOwnerZh, /<span>订阅<\/span><span[^>]*>2<\/span>/);
  assert.match(unhydratedOwnerZh, /已订阅[\s\S]*?>2<\/strong>[\s\S]*?个外部规范源（共同步[\s\S]*?>3<\/strong>[\s\S]*?套规范）/);

  const unhydratedViewerEn = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(EntryHomeView, {
        ...baseDsViewProps,
        catalog: twoFeedsCatalog,
        modelLabel: 'Not configured',
        subscriptions: [],
        subscriptionsHydrated: false,
        canWriteDesignSystem: false,
      })
    )
  );
  assertZeroLeakedCjk('EntryHomeView EN (unhydrated viewer fallback)', unhydratedViewerEn);
  assert.match(unhydratedViewerEn, /<span>Subscriptions<\/span><span[^>]*>2<\/span>/);
  assert.match(
    unhydratedViewerEn,
    /Subscribed to[\s\S]*?>2<\/strong>[\s\S]*?external feeds \([\s\S]*?>3<\/strong>[\s\S]*?systems synced\)/
  );

  // 3. Authoritative empty subscriptions (`subscriptions: []`, `subscriptionsHydrated: true`) shows no count badge or banner
  const emptyHydratedOwnerZh = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(EntryHomeView, {
        ...baseDsViewProps,
        catalog: baseCatalog,
        subscriptions: [],
        subscriptionsHydrated: true,
        canWriteDesignSystem: true,
      })
    )
  );
  assert.match(emptyHydratedOwnerZh, /<span>订阅<\/span><\/button>/);
  assert.doesNotMatch(emptyHydratedOwnerZh, /已订阅[\s\S]*?个外部规范源/);

  const emptyHydratedViewerZh = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(EntryHomeView, {
        ...baseDsViewProps,
        catalog: baseCatalog,
        subscriptions: [],
        subscriptionsHydrated: true,
        canWriteDesignSystem: false,
      })
    )
  );
  assert.doesNotMatch(emptyHydratedViewerZh, /<span>订阅<\/span>/);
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
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1): /design-systems, /projects, /trash, /p/[id], and /share/[slug] zero-flash SSR reload persistence, zero hydration mismatch, and popstate Back/Forward navigation',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fsSync.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-routing-e2e-data-'));
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-routing-e2e-chrome-'));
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

      const baseUrl = `http://127.0.0.1:${nextPort}`;
      let ready = false;
      for (let i = 0; i < 80; i += 1) {
        try {
          const r = await fetch(`${baseUrl}/api/health`);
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

      // Seed 1 active multi-page project (with share enabled) and 1 soft-deleted trashed project
      const createActiveRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'MultiPage Reload Project',
          brief: 'E2E reload persistence verification',
          designSystemSlug: 'vercel',
          stage: 'prototype',
        }),
      });
      assert.equal(createActiveRes.ok, true);
      const createdActiveJson = (await createActiveRes.json()) as { project: ProjectRecord };
      const activeProjId = createdActiveJson.project.id;

      // Add a second screen `detail.html`, mark project `approved`, and enable public share
      const putMultiRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(activeProjId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activeStage: 'prototype',
          activeScreenFilePath: 'index.html',
          files: {
            'index.html':
              '<!doctype html><html><head><title>Home Screen</title></head><body><main><h1>Home Screen</h1><button type="button" data-nav-target="detail.html">Detail</button></main></body></html>',
            'detail.html':
              '<!doctype html><html><head><title>Detail Screen</title></head><body><main><h1>Detail Screen</h1></main></body></html>',
          },
          productGraph: {
            ...createdActiveJson.project.productGraph,
            prototypeConfig: {
              architecture: 'multi-page',
              entryFilePath: 'index.html',
            },
            screens: [
              {
                id: 'scr-home',
                code: '01',
                title: '首页视图',
                route: '/',
                filePath: 'index.html',
                purpose: 'Main entry',
              },
              {
                id: 'scr-detail',
                code: '02',
                title: '详情视图',
                route: '/detail',
                filePath: 'detail.html',
                purpose: 'Detail page',
              },
            ],
          },
        }),
      });
      assert.equal(putMultiRes.ok, true);

      const lifecycleRes = await fetch(
        `${baseUrl}/api/projects/${encodeURIComponent(activeProjId)}?lite=1`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'update-lifecycle',
            lifecycleStatus: 'approved',
            folder: 'Core',
            tags: ['Q1'],
          }),
        }
      );
      assert.equal(lifecycleRes.ok, true);

      const shareRes = await fetch(
        `${baseUrl}/api/projects/${encodeURIComponent(activeProjId)}?lite=1`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'update-share',
            shareEnabled: true,
          }),
        }
      );
      assert.equal(shareRes.ok, true);
      const shareJson = (await shareRes.json()) as { project: ProjectRecord };
      const shareSlug = shareJson.project.shareSlug!;
      assert.ok(shareSlug, 'Expected public shareSlug');

      const createTrashedRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Trashed Reload Project',
          brief: 'Soft-deleted project for /trash SSR reload test',
        }),
      });
      assert.equal(createTrashedRes.ok, true);
      const trashedProjId = ((await createTrashedRes.json()) as { project: ProjectRecord }).project
        .id;
      const delRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(trashedProjId)}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.ok, true);

      // Verify raw SSR HTML byte-0 responses for /design-systems, /projects, /trash, and /p/[id]?stage=sketch
      const [dsSsrHtml, projectsSsrHtml, trashSsrHtml, projSketchSsrHtml] = await Promise.all([
        fetch(`${baseUrl}/design-systems?q=vercel&polarity=dark`).then((r) => {
          assert.equal(r.status, 200);
          return r.text();
        }),
        fetch(`${baseUrl}/projects?status=approved`).then((r) => {
          assert.equal(r.status, 200);
          return r.text();
        }),
        fetch(`${baseUrl}/trash`).then((r) => {
          assert.equal(r.status, 200);
          return r.text();
        }),
        fetch(`${baseUrl}/p/${encodeURIComponent(activeProjId)}?stage=sketch`).then((r) => {
          assert.equal(r.status, 200);
          return r.text();
        }),
      ]);
      assert.ok(
        dsSsrHtml.includes('设计规范库') && !dsSsrHtml.includes('>新建项目</h1>'),
        'Direct SSR GET /design-systems must render 设计规范库 immediately without Home hero flash'
      );
      assert.ok(
        projectsSsrHtml.includes('全部项目') &&
          projectsSsrHtml.includes('MultiPage Reload Project'),
        'Direct SSR GET /projects must render 全部项目 immediately'
      );
      assert.ok(
        trashSsrHtml.includes('回收站') && trashSsrHtml.includes('Trashed Reload Project'),
        'Direct SSR GET /trash must render trashed project immediately without empty/loading flash'
      );
      assert.ok(
        projSketchSsrHtml.includes('data-hidesign-top-region="sketch-stamp-bar"'),
        'Direct SSR GET /p/[id]?stage=sketch must render Stage 2 Sketch shell on byte 0'
      );

      // Launch real Headless Chrome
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
      const hydrationOrPageErrors: string[] = [];
      const pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const details = msg.params?.exceptionDetails as
            | { text?: string; url?: string; exception?: { description?: string } }
            | undefined;
          hydrationOrPageErrors.push(
            `Uncaught exception: ${details?.exception?.description || details?.text || 'unknown'} (${details?.url || ''})`
          );
        } else if (msg.method === 'Runtime.consoleAPICalled') {
          const type = String(msg.params?.type || '');
          if (type === 'error') {
            const args = (msg.params?.args as Array<{ value?: unknown; description?: string }>) || [];
            const text = args.map((a) => String(a.value ?? a.description ?? '')).join(' ');
            if (/hydration|minified react error #(?:418|423|425)|did not match/i.test(text)) {
              hydrationOrPageErrors.push(`Hydration error: ${text}`);
            }
          }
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
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
        if (r.exceptionDetails) {
          throw new Error(
            r.exceptionDetails.exception?.description ||
              r.exceptionDetails.text ||
              'Runtime.evaluate error'
          );
        }
        return r.result?.value as T;
      };

      const hardReload = async (label: string, extraPredicate = 'true') => {
        await evalJs('window.__hdReloadSentinel = true;');
        await send('Page.reload', { ignoreCache: true });
        await waitFor(
          label,
          `!window.__hdReloadSentinel && document.readyState === 'complete' && (${extraPredicate})`
        );
      };

      const waitFor = async (label: string, predicateExpr: string, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          try {
            const ok = await evalJs<boolean>(predicateExpr);
            if (ok) return;
          } catch {
            // ignore transient navigation eval race during reload
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        const diag = await evalJs<string>(
          `JSON.stringify({ url: location.href, h1: document.querySelector('h1')?.textContent })`
        ).catch(() => 'unavailable');
        throw new Error(`Timed out waiting for [${label}] (${diag})`);
      };

      await send('Page.enable');
      await send('Runtime.enable');
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 860,
        deviceScaleFactor: 2,
        mobile: false,
      });

      // 1. Land on `/` -> click left-rail "设计规范" -> verify URL is `/design-systems` -> Hard Reload -> stays on `/design-systems`!
      await send('Page.navigate', { url: `${baseUrl}/` });
      await waitFor('Home hydrated', `document.querySelector('h1')?.textContent?.includes('新建项目')`);

      await evalJs(`document.querySelector('aside [data-home-nav-section="design-systems"]').click()`);
      await waitFor(
        'Switched to /design-systems',
        `location.pathname === '/design-systems' && document.querySelector('h1')?.textContent?.includes('设计规范库')`
      );

      const chromeActiveOnDs = await evalJs<{
        dsAriaCurrent: string | null;
        homeAriaCurrent: string | null;
      }>(`(() => {
        const header = document.querySelector('[data-hidesign-top-region="workspace-chrome"]');
        const btns = [...header.querySelectorAll('button')];
        const homeBtn = btns.find((b) => (b.textContent || '').includes('首页'));
        const dsBtn = btns.find((b) => (b.textContent || '').includes('设计规范'));
        return {
          dsAriaCurrent: dsBtn?.getAttribute('aria-current') || null,
          homeAriaCurrent: homeBtn?.getAttribute('aria-current') || null,
        };
      })()`);
      assert.equal(chromeActiveOnDs.dsAriaCurrent, 'page');
      assert.equal(chromeActiveOnDs.homeAriaCurrent, null);

      // Hard reload on `/design-systems`
      await hardReload(
        'Hard reload stayed on /design-systems',
        `Boolean(window.__odEarlyHydrated) && location.pathname === '/design-systems' && document.querySelector('h1')?.textContent?.includes('设计规范库')`
      );

      // 2. Apply Polarity ("浅色") + Search ("vercel") + open Vercel Preview -> switch to tokens.css -> Hard Reload -> Modal & Filters survive -> Browser Back closes modal!
      await evalJs(`(() => {
        const lightBtn = [...document.querySelectorAll('main button')].find((b) => (b.textContent || '').trim() === '浅色');
        if (!lightBtn) throw new Error('Missing light polarity filter button');
        lightBtn.click();
        const searchInput = [...document.querySelectorAll('main input')].find((i) => i.type !== 'file');
        if (!searchInput) throw new Error('Missing design system search input');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(searchInput, 'vercel');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await waitFor(
        'DS filter URL synced',
        `location.pathname === '/design-systems' && location.search.includes('q=vercel') && location.search.includes('polarity=light')`
      );

      await evalJs(`(() => {
        const previewBtn = [...document.querySelectorAll('main button')].find((b) => (b.textContent || '').includes('预览'));
        if (!previewBtn) throw new Error('Missing preview button for filtered light Vercel card');
        previewBtn.click();
      })()`);
      await waitFor(
        'Vercel preview modal opened & URL updated',
        `Boolean(document.querySelector('[role="dialog"]')) && location.search.includes('ds=vercel')`
      );

      await evalJs(`(() => {
        const dlg = document.querySelector('[role="dialog"]');
        const tokensTab = [...dlg.querySelectorAll('button')].find((b) => (b.textContent || '').includes('tokens.css'));
        tokensTab?.click();
      })()`);
      await waitFor('DS modal tab=tokens synced', `location.search.includes('tab=tokens')`);

      // Hard reload with `?q=vercel&polarity=light&ds=vercel&tab=tokens`
      await hardReload(
        'Hard reload restored /design-systems filters + Vercel tokens.css modal',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/design-systems' &&
          location.search.includes('q=vercel') &&
          location.search.includes('polarity=light') &&
          location.search.includes('ds=vercel') &&
          location.search.includes('tab=tokens') &&
          Boolean(document.querySelector('[role="dialog"]')) &&
          (document.querySelector('[role="dialog"]')?.textContent || '').includes('--bg')`
      );

      // Browser Back closes the DS modal via popstate while staying on `/design-systems?q=vercel&polarity=dark`!
      await evalJs(`window.history.back()`);
      await waitFor(
        'Browser Back closed DS preview modal while keeping /design-systems filters',
        `location.pathname === '/design-systems' && !location.search.includes('ds=') && !document.querySelector('[role="dialog"]')`
      );

      // 3. Navigate to `/projects` -> apply `approved` status filter -> Hard Reload -> stays on `/projects?status=approved`
      await evalJs(`document.querySelector('aside [data-home-nav-section="projects"]').click()`);
      await waitFor(
        'Switched to /projects',
        `location.pathname === '/projects' && document.querySelector('h1')?.textContent?.includes('全部项目')`
      );
      await evalJs(`document.querySelector('[data-project-status-filter="approved"]').click()`);
      await waitFor('Projects status=approved synced', `location.search.includes('status=approved')`);

      await hardReload(
        'Hard reload stayed on /projects?status=approved',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/projects' &&
          location.search.includes('status=approved') &&
          document.querySelector('h1')?.textContent?.includes('全部项目') &&
          Boolean(document.querySelector('[data-project-card-id="${activeProjId}"]'))`
      );

      // 4. Navigate to `/trash` -> Hard Reload -> stays on `/trash` with trashed project visible
      await evalJs(`document.querySelector('aside [data-home-nav-section="trash"]').click()`);
      await waitFor(
        'Switched to /trash',
        `location.pathname === '/trash' && Boolean(document.querySelector('[data-hidesign-trash-section="true"]'))`
      );
      await hardReload(
        'Hard reload stayed on /trash with trashed project card',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/trash' &&
          Boolean(document.querySelector('[data-trashed-project-id="${trashedProjId}"]'))`
      );

      // 5. Open Project `/p/[id]` from left rail -> switch to `detail.html` + Code Editor (`源码`) -> Hard Reload -> stays on `detail.html` in Code Editor!
      await evalJs(`(() => {
        const recentBtn = [...document.querySelectorAll('aside button')].find((b) =>
          (b.textContent || '').includes('MultiPage Reload Project')
        );
        recentBtn?.click();
      })()`);
      await waitFor(
        'Opened project /p/[id] and hydrated screen tabs',
        `location.pathname === '/p/${activeProjId}' && [...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('详情视图'))`
      );

      await evalJs(`(() => {
        const detailTab = [...document.querySelectorAll('button')].find((b) =>
          (b.textContent || '').includes('详情视图')
        );
        if (!detailTab) throw new Error('Missing detail.html screen tab');
        detailTab.click();
      })()`);
      await waitFor(
        'Screen detail.html synced in URL',
        `location.search.includes('screen=detail.html')`
      );

      await evalJs(`(() => {
        const codeBtn = [...document.querySelectorAll('button')].find(
          (b) => (b.textContent || '').trim() === '源码' || (b.getAttribute('title') || '').includes('源码')
        );
        if (!codeBtn) throw new Error('Missing Code Editor toggle button');
        codeBtn.click();
      })()`);
      await waitFor(
        'Code Editor view=code synced in URL',
        `location.search.includes('view=code')`
      );

      await hardReload(
        'Hard reload on /p/[id] preserved detail.html + Code Editor view',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/p/${activeProjId}' &&
          location.search.includes('screen=detail.html') &&
          location.search.includes('view=code') &&
          [...document.querySelectorAll('button')].some((b) => b.getAttribute('aria-current') === 'page' && (b.textContent || '').includes('详情视图'))`
      );

      // 6. Browser Back / Forward (`popstate`) across `/p/[id]` -> `/trash` -> `/projects` -> `/design-systems` -> Forward!
      await evalJs(`window.history.back()`);
      await waitFor('popstate Back -> /trash', `location.pathname === '/trash' && Boolean(document.querySelector('[data-hidesign-trash-section="true"]'))`);

      await evalJs(`window.history.back()`);
      await waitFor('popstate Back -> /projects', `location.pathname === '/projects' && document.querySelector('h1')?.textContent?.includes('全部项目')`);

      await evalJs(`window.history.back()`);
      await waitFor('popstate Back -> /design-systems', `location.pathname === '/design-systems' && document.querySelector('h1')?.textContent?.includes('设计规范库')`);

      await evalJs(`window.history.forward()`);
      await waitFor('popstate Forward -> /projects', `location.pathname === '/projects' && document.querySelector('h1')?.textContent?.includes('全部项目')`);

      // Open project from `/projects`, then close its tab in WorkspaceChrome -> must return to active homeSection `/projects` (NOT reset to `/`)!
      await evalJs(`document.querySelector('[data-project-card-id="${activeProjId}"]').click()`);
      await waitFor('Opened project tab from /projects', `location.pathname === '/p/${activeProjId}'`);
      await evalJs(`(() => {
        const header = document.querySelector('[data-hidesign-top-region="workspace-chrome"]');
        const closeBtn = header.querySelector('button[title*="关闭标签"]');
        if (!closeBtn) throw new Error('Missing close project tab button');
        closeBtn.click();
      })()`);
      await waitFor(
        'Closing last project tab returned to /projects (preserving active homeSection)',
        `location.pathname === '/projects' && document.querySelector('h1')?.textContent?.includes('全部项目')`
      );

      // Legacy `/?section=design-systems` SSR loads Design System Library and upgrades URL to canonical `/design-systems`
      await send('Page.navigate', { url: `${baseUrl}/?section=design-systems` });
      await waitFor(
        'Legacy /?section=design-systems canonicalized to /design-systems',
        `Boolean(window.__odEarlyHydrated) && location.pathname === '/design-systems' && !location.search.includes('section=') && document.querySelector('h1')?.textContent?.includes('设计规范库')`
      );

      // Mobile (<768px) `/p/[id]` switching to Chat pane persists `?pane=chat` across Hard Reload
      await send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await send('Page.navigate', { url: `${baseUrl}/p/${encodeURIComponent(activeProjId)}` });
      await waitFor(
        'Mobile project workspace loaded',
        `Boolean(window.__odEarlyHydrated) && Boolean(document.querySelector('[data-hidesign-top-region="mobile-switcher"]'))`
      );
      await evalJs(`(() => {
        const switcher = document.querySelector('[data-hidesign-top-region="mobile-switcher"]');
        const chatBtn = [...switcher.querySelectorAll('button')].find((b) => (b.textContent || '').includes('对话'));
        if (!chatBtn) throw new Error('Missing mobile Chat tab button');
        chatBtn.click();
      })()`);
      await waitFor('Mobile pane=chat synced in URL', `location.search.includes('pane=chat')`);
      await hardReload(
        'Mobile reload preserved pane=chat',
        `Boolean(window.__odEarlyHydrated) && location.search.includes('pane=chat') && Boolean(document.querySelector('textarea'))`
      );
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 860,
        deviceScaleFactor: 2,
        mobile: false,
      });

      // 7. Public Share `/share/[slug]` mobile viewport + reload persistence
      await send('Page.navigate', { url: `${baseUrl}/share/${encodeURIComponent(shareSlug)}` });
      await waitFor(
        'Public share page loaded',
        `Boolean(document.querySelector('button[aria-label*="移动端"]'))`
      );
      await evalJs(`document.querySelector('button[aria-label*="移动端"]').click()`);
      await waitFor('Share viewport=mobile synced', `location.search.includes('viewport=mobile')`);

      await hardReload(
        'Share reload preserved mobile viewport',
        `location.search.includes('viewport=mobile') &&
          document.querySelector('button[aria-label*="移动端"]')?.getAttribute('aria-pressed') === 'true'`
      );

      // Cross-screen navigation inside `/share/[slug]` pushes history so Browser Back returns to index.html
      await waitFor(
        'Share header rendered detail.html screen button',
        `Boolean(document.querySelector('button[title="detail.html"]'))`
      );
      await evalJs(`document.querySelector('button[title="detail.html"]').click()`);
      await waitFor(
        'Share navigated to detail.html',
        `location.search.includes('screen=detail.html')`
      );
      await evalJs(`window.history.back()`);
      await waitFor(
        'Share popstate Back returned to index.html without leaving /share/[slug]',
        `location.pathname.startsWith('/share/') && (!location.search.includes('screen=') || location.search.includes('screen=index.html'))`
      );

      // 8. Cross-project tab & Home-remount isolation + ShareHandoffModal shareTab + ModelSettingsModal + dirty draft popstate guards
      const secondProjRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Second Clean Project',
          brief: 'Must never inherit project A view=code or files=1',
          designSystemSlug: 'claude',
          stage: 'prototype',
        }),
      });
      assert.equal(secondProjRes.ok, true);
      const secondProjId = ((await secondProjRes.json()) as { project: ProjectRecord }).project.id;

      const customDsRes = await fetch(`${baseUrl}/api/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Reload Guard Custom DS',
          category: '品牌定制',
          description: 'Custom DS for dirty popstate guard test',
          accentColor: '#2563eb',
          bgColor: '#ffffff',
          inkColor: '#111827',
        }),
      });
      assert.equal(customDsRes.ok, true);
      const customDsSlug = (
        (await customDsRes.json()) as { designSystem: { slug: string } }
      ).designSystem.slug;

      // 8a. Open Project A with `?view=code&split=0&files=1`, go Home, then open Project B -> Project B URL must be clean `/p/<secondProjId>`
      await send('Page.navigate', {
        url: `${baseUrl}/p/${encodeURIComponent(activeProjId)}?view=code&split=0&files=1`,
      });
      await waitFor(
        'Project A loaded with code + files',
        `Boolean(window.__odEarlyHydrated) && location.search.includes('view=code') && location.search.includes('files=1')`
      );
      await evalJs(`(() => {
        const homeBtn = [...document.querySelector('[data-hidesign-top-region="workspace-chrome"]').querySelectorAll('button')].find((b) => (b.textContent || '').includes('首页'));
        homeBtn.click();
      })()`);
      await waitFor('Returned to Home /', `location.pathname === '/'`);
      await evalJs(`document.querySelector('[data-project-card-id="${secondProjId}"]').click()`);
      await waitFor(
        'Project B opened with clean URL (zero leaked view=code/split=0/files=1)',
        `location.pathname === '/p/${secondProjId}' && location.search === ''`
      );
      // Clicking back on Project A tab in WorkspaceChrome restores Project A's open-tab `view=code&split=0&files=1`!
      await evalJs(`(() => {
        const span = [...document.querySelector('[data-hidesign-top-region="workspace-chrome"]').querySelectorAll('span')].find((s) => (s.textContent || '').trim() === 'MultiPage Reload Project');
        if (!span) throw new Error('Missing MultiPage Reload Project tab');
        span.click();
      })()`);
      await waitFor(
        'Switching back to Project A tab restored its per-tab view=code&split=0&files=1',
        `location.pathname === '/p/${activeProjId}' && location.search.includes('view=code') && location.search.includes('files=1')`
      );
      // Switching directly back to Project B tab stays clean!
      await evalJs(`(() => {
        const span = [...document.querySelector('[data-hidesign-top-region="workspace-chrome"]').querySelectorAll('span')].find((s) => (s.textContent || '').trim() === 'Second Clean Project');
        if (!span) throw new Error('Missing Second Clean Project tab');
        span.click();
      })()`);
      await waitFor(
        'Direct tab switch back to Project B stayed clean without ?files=1 leak',
        `location.pathname === '/p/${secondProjId}' && location.search === ''`
      );

      // 8b. ShareHandoffModal `?panel=share&shareTab=mcp` persists across Hard Reload
      await evalJs(`(() => {
        const shareBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('分享'));
        shareBtn?.click();
      })()`);
      await waitFor('ShareHandoffModal opened', `location.search.includes('panel=share') && Boolean(document.querySelector('[role="dialog"]'))`);
      await evalJs(`(() => {
        const mcpBtn = [...document.querySelector('[role="dialog"]').querySelectorAll('button')].find((b) => (b.textContent || '').includes('MCP'));
        mcpBtn?.click();
      })()`);
      await waitFor('ShareHandoffModal shareTab=mcp synced', `location.search.includes('shareTab=mcp')`);
      await hardReload(
        'Hard reload preserved ShareHandoffModal on MCP tab',
        `Boolean(window.__odEarlyHydrated) && location.search.includes('panel=share') && location.search.includes('shareTab=mcp') && (document.querySelector('[role="dialog"]')?.textContent || '').includes('/api/mcp')`
      );

      // 8c. Global ModelSettingsModal `?modal=models` persists across Hard Reload
      await send('Page.navigate', { url: `${baseUrl}/design-systems` });
      await waitFor('Loaded /design-systems', `Boolean(window.__odEarlyHydrated) && location.pathname === '/design-systems'`);
      await evalJs(`document.querySelector('[data-hidesign-model-settings-trigger="true"]').click()`);
      await waitFor('ModelSettingsModal modal=models synced', `location.search.includes('modal=models') && Boolean(document.querySelector('[role="dialog"]'))`);
      await hardReload(
        'Hard reload preserved ModelSettingsModal on /design-systems?modal=models',
        `Boolean(window.__odEarlyHydrated) && location.pathname === '/design-systems' && location.search.includes('modal=models') && Boolean(document.querySelector('[role="dialog"]'))`
      );

      // 8d. Rapid >120 search input events debounce `replaceState` cleanly & clearing filters never zombie-resurrects after project visit
      await send('Page.navigate', { url: `${baseUrl}/design-systems?q=vercel&polarity=light` });
      await waitFor('Loaded /design-systems with initial filters', `Boolean(window.__odEarlyHydrated) && location.search.includes('q=vercel')`);
      const replaceCallsCount = await evalJs<number>(`(() => {
        let count = 0;
        const orig = window.history.replaceState.bind(window.history);
        window.history.replaceState = function(...args) { count += 1; return orig(...args); };
        const searchInput = [...document.querySelectorAll('main input')].find((i) => i.type !== 'file');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        for (let i = 0; i < 125; i += 1) {
          setter.call(searchInput, 'v'.repeat((i % 6) + 1));
          searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
        setter.call(searchInput, '');
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        const allPolBtn = [...document.querySelectorAll('main button')].find((b) => (b.textContent || '').trim() === '全部明暗');
        allPolBtn?.click();
        return count;
      })()`);
      assert.ok(
        replaceCallsCount <= 5,
        `Expected 125 rapid search keystrokes to debounce replaceState (<= 5 calls), got ${replaceCallsCount}`
      );
      await waitFor('Cleared DS filters synced to /design-systems', `location.pathname === '/design-systems' && location.search === ''`);
      await evalJs(`(() => {
        const recentBtn = [...document.querySelectorAll('aside button')].find((b) => (b.textContent || '').includes('Second Clean Project'));
        recentBtn?.click();
      })()`);
      await waitFor('Entered project from /design-systems', `location.pathname === '/p/${secondProjId}'`);
      await evalJs(`(() => {
        const dsBtn = [...document.querySelector('[data-hidesign-top-region="workspace-chrome"]').querySelectorAll('button')].find((b) => (b.textContent || '').includes('设计规范'));
        dsBtn?.click();
      })()`);
      await waitFor(
        'Returning to /design-systems kept cleared filters without zombie resurrection',
        `location.pathname === '/design-systems' && location.search === ''`
      );

      // 8e. Dirty custom DS edit + Browser Back (`popstate`) keeps dialog open & shows unsaved confirmation banner
      await evalJs(`(() => {
        const card = [...document.querySelectorAll('main button')].find((b) => (b.textContent || '').includes('编辑'));
        card?.click();
      })()`);
      await waitFor(
        'Opened custom DS edit modal',
        `location.search.includes('ds=${customDsSlug}') && location.search.includes('tab=edit') && Boolean(document.querySelector('[role="dialog"] input[type="text"]'))`
      );
      await evalJs(`(() => {
        const nameInput = document.querySelector('[role="dialog"] input[type="text"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(nameInput, 'Unsaved Custom DS Draft');
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await evalJs(`window.history.back()`);
      await waitFor(
        'Browser Back on dirty DS edit kept modal open and showed unsaved changes confirmation',
        `Boolean(document.querySelector('[role="dialog"]')) && (document.querySelector('[role="dialog"]')?.textContent || '').includes('未保存的修改')`
      );
      await evalJs(`(() => {
        const discardBtn = [...document.querySelector('[role="dialog"]').querySelectorAll('button')].find((b) => (b.textContent || '').includes('放弃修改'));
        discardBtn?.click();
      })()`);
      await waitFor(
        'Clicking Discard completed deferred Back navigation to /design-systems',
        `location.pathname === '/design-systems' && !location.search.includes('ds=') && !document.querySelector('[role="dialog"]')`
      );

      // 8f. Dirty Stage 3 HTML Code Editor (`view=code`) + Browser Back (`popstate`) triggers unsaved-code banner instead of losing edits
      await evalJs(`(() => {
        const recentBtn = [...document.querySelectorAll('aside button')].find((b) => (b.textContent || '').includes('MultiPage Reload Project'));
        recentBtn?.click();
      })()`);
      await waitFor(
        'Opened MultiPage Reload Project from /design-systems',
        `location.pathname === '/p/${activeProjId}' && [...document.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === '源码' || (b.getAttribute('title') || '').includes('源码'))`
      );
      await evalJs(`(() => {
        const codeBtn = [...document.querySelectorAll('button')].find(
          (b) => (b.textContent || '').trim() === '源码' || (b.getAttribute('title') || '').includes('源码')
        );
        codeBtn?.click();
      })()`);
      await waitFor(
        'Entered Code Editor view=code',
        `location.search.includes('view=code') && Boolean(document.querySelector('.cm-content'))`
      );
      await evalJs(`document.querySelector('.cm-content').focus()`);
      await send('Input.insertText', { text: '<!-- unsaved-html-draft -->' });
      await new Promise((r) => setTimeout(r, 150));
      await evalJs(`window.history.back()`);
      await waitFor(
        'Browser Back on dirty Code Editor kept project open and showed unsaved code confirmation strip',
        `location.pathname === '/p/${activeProjId}' && Boolean(document.querySelector('[data-hidesign-top-region="prototype-unsaved-code-banner"]'))`
      );
      await evalJs(`(() => {
        const banner = document.querySelector('[data-hidesign-top-region="prototype-unsaved-code-banner"]');
        const discardBtn = [...banner.querySelectorAll('button')].find((b) => (b.textContent || '').includes('放弃修改'));
        discardBtn?.click();
      })()`);
      await waitFor(
        'Clicking Discard in unsaved code strip completed deferred Back navigation to /design-systems',
        `location.pathname === '/design-systems' && document.querySelector('h1')?.textContent?.includes('设计规范库')`
      );

      // 8g. Seeded workspace subscription displays its count badge & summary banner immediately on SSR byte 0, when entering from Home `/`, and across `/design-systems` Hard Reload WITHOUT clicking `[订阅]`!
      const subSeedIso = new Date().toISOString();
      const subDsRes = await fetch(`${baseUrl}/api/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Subscribed Feed Brand',
          category: 'AI 与开发',
          description: 'Synced from external design system subscription',
          accentColor: '#0ea5e9',
          bgColor: '#0f172a',
          inkColor: '#f8fafc',
          source: {
            type: 'subscription',
            subscriptionId: 'sub-e2e-none-1',
            subscriptionName: 'VoltAgent Design Feed',
            url: 'https://example.com/design-feed.json',
            upstreamSlug: 'subscribed-feed-brand',
            syncedAt: subSeedIso,
          },
        }),
      });
      assert.equal(subDsRes.ok, true);
      const subDsSlug = (
        (await subDsRes.json()) as { designSystem: { slug: string } }
      ).designSystem.slug;
      await fs.writeFile(
        path.join(tmpDataDir, 'design-system-subscriptions.json'),
        JSON.stringify(
          {
            subscriptions: [
              {
                id: 'sub-e2e-none-1',
                workspaceId: 'ws-demo',
                name: 'VoltAgent Design Feed',
                url: 'https://example.com/design-feed.json',
                autoSync: false,
                status: 'synced',
                lastSyncedAt: subSeedIso,
                itemCount: 1,
                syncedSlugs: [subDsSlug],
                createdAt: subSeedIso,
                updatedAt: subSeedIso,
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );

      const dsWithSubSsrHtml = await fetch(`${baseUrl}/design-systems`).then((r) => {
        assert.equal(r.status, 200);
        return r.text();
      });
      assert.match(
        dsWithSubSsrHtml,
        /<span>订阅<\/span><span[^>]*>1<\/span>/,
        'Direct SSR HTML of /design-systems must include the [订阅 1] badge on byte 0'
      );
      assert.ok(
        dsWithSubSsrHtml.includes('个外部规范源'),
        'Direct SSR HTML of /design-systems must include the subscription summary banner on byte 0'
      );

      // Navigate to Home `/` first, then click left-rail `设计规范` WITHOUT clicking `[订阅]`
      await send('Page.navigate', { url: `${baseUrl}/` });
      await waitFor(
        'Fresh load on Home / with subscription seeded',
        `Boolean(window.__odEarlyHydrated) && location.pathname === '/' && document.querySelector('h1')?.textContent?.includes('新建项目')`
      );
      await evalJs(`document.querySelector('aside [data-home-nav-section="design-systems"]').click()`);
      await waitFor(
        'Entering /design-systems from Home immediately displayed [订阅 1] badge & summary banner without clicking [订阅]',
        `location.pathname === '/design-systems' &&
          !document.querySelector('[role="dialog"]') &&
          [...document.querySelectorAll('main button')].some((b) => {
            const spans = b.querySelectorAll('span');
            return spans.length >= 2 && spans[0].textContent?.trim() === '订阅' && spans[1].textContent?.trim() === '1';
          }) &&
          (document.querySelector('main')?.innerText || '').includes('已订阅 1 个外部规范源')`
      );

      await hardReload(
        'Hard reload on /design-systems kept [订阅 1] badge & summary banner without clicking [订阅]',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/design-systems' &&
          !document.querySelector('[role="dialog"]') &&
          [...document.querySelectorAll('main button')].some((b) => {
            const spans = b.querySelectorAll('span');
            return spans.length >= 2 && spans[0].textContent?.trim() === '订阅' && spans[1].textContent?.trim() === '1';
          }) &&
          (document.querySelector('main')?.innerText || '').includes('已订阅 1 个外部规范源')`
      );

      // Assert zero React hydration mismatches or uncaught exceptions across the entire E2E session!
      assert.deepEqual(
        hydrationOrPageErrors,
        [],
        `Expected zero hydration/page errors across SSR navigations & hard reloads, got:\n${hydrationOrPageErrors.join('\n')}`
      );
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

test(
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1, HIDESIGN_AUTH_MODE=accounts): unauthenticated deep-link entry (/trash, /projects?folder&tag, /p/[id]?...), post-login restoration, ?modal=account&acctTab=members reload, and RBAC Viewer deep-link downgrades',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fsSync.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-routing-auth-e2e-data-'));
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-routing-auth-e2e-chrome-'));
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
          HIDESIGN_AUTH_MODE: 'accounts',
          HIDESIGN_ALLOW_SIGNUP: 'true',
          HIDESIGN_ENCRYPTION_KEY:
            '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
        stdio: 'ignore',
      });

      const baseUrl = `http://127.0.0.1:${nextPort}`;
      let ready = false;
      for (let i = 0; i < 80; i += 1) {
        try {
          const r = await fetch(`${baseUrl}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // wait for server
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Isolated accounts-mode production server failed to become ready');

      // Seed Owner + Viewer accounts, multi-page project with folder/tags, custom DS, and trashed project
      const ownerReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Alice Owner',
          email: 'alice@example.com',
          password: 'Password123!',
        }),
      });
      assert.equal(ownerReg.ok, true);
      const ownerCookie = ownerReg.headers.get('set-cookie')!.split(';')[0];
      const ownerUser = ((await ownerReg.json()) as { user: { workspaceId: string } }).user;

      const viewerReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Bob Viewer',
          email: 'bob@example.com',
          password: 'Password123!',
        }),
      });
      assert.equal(viewerReg.ok, true);
      const viewerCookie = viewerReg.headers.get('set-cookie')!.split(';')[0];

      // Add Bob as a read-only `viewer` in Alice's workspace & switch Bob's active workspace to Alice's workspace
      const addMemberRes = await fetch(
        `${baseUrl}/api/workspaces/${encodeURIComponent(ownerUser.workspaceId)}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
          body: JSON.stringify({ email: 'bob@example.com', role: 'viewer' }),
        }
      );
      assert.equal(addMemberRes.ok, true);
      const switchViewerWs = await fetch(
        `${baseUrl}/api/workspaces/${encodeURIComponent(ownerUser.workspaceId)}/switch`,
        {
          method: 'POST',
          headers: { Cookie: viewerCookie },
        }
      );
      assert.equal(switchViewerWs.ok, true);

      const projRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({
          name: 'Auth DeepLink Project',
          brief: 'Accounts mode deep-link & RBAC verification',
          stage: 'idea',
        }),
      });
      assert.equal(projRes.ok, true);
      const proj = ((await projRes.json()) as { project: ProjectRecord }).project;
      await fetch(`${baseUrl}/api/projects/${encodeURIComponent(proj.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({
          activeStage: 'prototype',
          activeScreenFilePath: 'index.html',
          files: {
            'index.html': '<!doctype html><html><body><h1>Home</h1></body></html>',
            'detail.html': '<!doctype html><html><body><h1>Detail</h1></body></html>',
          },
          productGraph: {
            ...proj.productGraph,
            prototypeConfig: { architecture: 'multi-page', entryFilePath: 'index.html' },
            screens: [
              { id: 's1', code: '01', title: '首页', route: '/', filePath: 'index.html', purpose: 'Home' },
              { id: 's2', code: '02', title: '详情页', route: '/detail', filePath: 'detail.html', purpose: 'Detail' },
            ],
          },
        }),
      });
      await fetch(`${baseUrl}/api/projects/${encodeURIComponent(proj.id)}?lite=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({
          action: 'update-lifecycle',
          lifecycleStatus: 'approved',
          folder: 'Core',
          tags: ['Q1'],
        }),
      });

      const customDsRes = await fetch(`${baseUrl}/api/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({
          name: 'Team Custom Brand',
          category: '品牌定制',
          description: 'Workspace custom design system',
          accentColor: '#16a34a',
          bgColor: '#ffffff',
          inkColor: '#111827',
        }),
      });
      assert.equal(customDsRes.ok, true);
      const customDsSlug = (
        (await customDsRes.json()) as { designSystem: { slug: string } }
      ).designSystem.slug;

      const trashCreate = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({ name: 'Auth Trashed Project', brief: 'Soft-deleted' }),
      });
      const trashedId = ((await trashCreate.json()) as { project: ProjectRecord }).project.id;
      await fetch(`${baseUrl}/api/projects/${encodeURIComponent(trashedId)}`, {
        method: 'DELETE',
        headers: { Cookie: ownerCookie },
      });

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
          // wait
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
      const hydrationOrPageErrors: string[] = [];
      const pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const details = msg.params?.exceptionDetails as
            | { text?: string; url?: string; exception?: { description?: string } }
            | undefined;
          hydrationOrPageErrors.push(
            `Uncaught exception: ${details?.exception?.description || details?.text || 'unknown'} (${details?.url || ''})`
          );
        } else if (msg.method === 'Runtime.consoleAPICalled') {
          const type = String(msg.params?.type || '');
          if (type === 'error') {
            const args = (msg.params?.args as Array<{ value?: unknown; description?: string }>) || [];
            const text = args.map((a) => String(a.value ?? a.description ?? '')).join(' ');
            if (/hydration|minified react error #(?:418|423|425)|did not match/i.test(text)) {
              hydrationOrPageErrors.push(`Hydration error: ${text}`);
            }
          }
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
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
        if (r.exceptionDetails) {
          throw new Error(
            r.exceptionDetails.exception?.description ||
              r.exceptionDetails.text ||
              'Runtime.evaluate error'
          );
        }
        return r.result?.value as T;
      };

      const waitFor = async (label: string, predicateExpr: string, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          try {
            const ok = await evalJs<boolean>(predicateExpr);
            if (ok) return;
          } catch {
            // ignore transient reload eval race
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        const diag = await evalJs<string>(
          `JSON.stringify({ url: location.href, h1: document.querySelector('h1')?.textContent })`
        ).catch(() => 'unavailable');
        throw new Error(`Timed out waiting for [${label}] (${diag})`);
      };

      const hardReload = async (label: string, extraPredicate = 'true') => {
        await evalJs('window.__hdReloadSentinel = true;');
        await send('Page.reload', { ignoreCache: true });
        await waitFor(
          label,
          `!window.__hdReloadSentinel && document.readyState === 'complete' && (${extraPredicate})`
        );
      };

      const loginViaModal = async (email: string, password: string) => {
        await waitFor('AuthModal login form ready', `document.querySelectorAll('[role="dialog"] input').length >= 2`);
        await evalJs(`(() => {
          const inputs = [...document.querySelectorAll('[role="dialog"] input')];
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(inputs[0], ${JSON.stringify(email)});
          inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
          setter.call(inputs[1], ${JSON.stringify(password)});
          inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('[role="dialog"] button[type="submit"]').click();
        })()`);
      };

      await send('Page.enable');
      await send('Runtime.enable');
      await send('Network.enable');
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 860,
        deviceScaleFactor: 2,
        mobile: false,
      });

      // 1. Unauthenticated `/trash` stays at `/trash` without 401 redirect or fake session-expired toast, then loads trashed projects on login!
      await send('Page.navigate', { url: `${baseUrl}/trash` });
      await waitFor(
        'Unauthenticated /trash opened AuthModal without resetting pathname',
        `Boolean(window.__odEarlyHydrated) && location.pathname === '/trash' && Boolean(document.querySelector('[role="dialog"]'))`
      );
      await new Promise((r) => setTimeout(r, 400));
      const trashPreLogin = await evalJs<{ pathname: string; hasExpiredToast: boolean }>(
        `({ pathname: location.pathname, hasExpiredToast: document.body.innerText.includes('会话已失效') })`
      );
      assert.equal(trashPreLogin.pathname, '/trash');
      assert.equal(trashPreLogin.hasExpiredToast, false);

      await loginViaModal('alice@example.com', 'Password123!');
      await waitFor(
        'Post-login /trash loaded trashed project card cleanly',
        `location.pathname === '/trash' && Boolean(document.querySelector('[data-trashed-project-id="${trashedId}"]'))`
      );

      // 2. Unauthenticated `/projects?folder=Core&tag=Q1` preserves folder & tag filters after login!
      await send('Network.clearBrowserCookies');
      await send('Page.navigate', { url: `${baseUrl}/projects?folder=Core&tag=Q1` });
      await loginViaModal('alice@example.com', 'Password123!');
      await waitFor(
        'Post-login /projects?folder=Core&tag=Q1 preserved folder & tag filters',
        `location.pathname === '/projects' &&
          location.search.includes('folder=Core') &&
          location.search.includes('tag=Q1') &&
          Boolean(document.querySelector('[data-project-card-id="${proj.id}"]'))`
      );

      // 3. Unauthenticated `/p/<id>?view=code&split=0&files=1&viewport=mobile&panel=tweaks` preserves full workspace query after login!
      await send('Network.clearBrowserCookies');
      await send('Page.navigate', {
        url: `${baseUrl}/p/${encodeURIComponent(proj.id)}?view=code&split=0&files=1&viewport=mobile&panel=tweaks`,
      });
      await loginViaModal('alice@example.com', 'Password123!');
      await waitFor(
        'Post-login /p/[id] restored Code Editor + split=0 + Files drawer + mobile viewport + Tweaks drawer',
        `location.pathname === '/p/${proj.id}' &&
          location.search.includes('view=code') &&
          location.search.includes('split=0') &&
          location.search.includes('files=1') &&
          location.search.includes('viewport=mobile') &&
          location.search.includes('panel=tweaks') &&
          Boolean(document.querySelector('[data-tweaks-drawer="true"]'))`
      );

      // 4. Signed-in AccountWorkspacePanel `?modal=account&acctTab=members` persists across Hard Reload!
      await send('Page.navigate', { url: `${baseUrl}/design-systems` });
      await waitFor('Loaded /design-systems as signed-in Owner', `Boolean(window.__odEarlyHydrated) && location.pathname === '/design-systems'`);
      await evalJs(`document.querySelector('[data-hidesign-account-trigger="true"]').click()`);
      await waitFor('Account modal opened & synced modal=account', `location.search.includes('modal=account') && Boolean(document.querySelector('[data-account-tab="members"]'))`);
      await evalJs(`document.querySelector('[data-account-tab="members"]').click()`);
      await waitFor('Account modal synced acctTab=members', `location.search.includes('acctTab=members')`);
      await hardReload(
        'Hard reload preserved AccountWorkspacePanel on members tab',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/design-systems' &&
          location.search.includes('modal=account') &&
          location.search.includes('acctTab=members') &&
          (document.querySelector('[role="dialog"]')?.textContent || '').includes('Bob Viewer')`
      );

      // 5. Read-Only Viewer (`bob@example.com`) RBAC deep-link downgrades & stage/screen reload persistence!
      // Opening `/p/[id]` first auto-switches Bob's new browser session to Alice's workspace where Bob is `role: 'viewer'`.
      await send('Network.clearBrowserCookies');
      await send('Page.navigate', {
        url: `${baseUrl}/p/${encodeURIComponent(proj.id)}?stage=prototype&screen=detail.html&panel=tweaks`,
      });
      await loginViaModal('bob@example.com', 'Password123!');
      await waitFor(
        'Viewer post-login on /p/[id]?stage=prototype&screen=detail.html&panel=tweaks auto-switched workspace, suppressed tweaks drawer, and preserved stage & detail.html',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/p/${proj.id}' &&
          location.search.includes('stage=prototype') &&
          location.search.includes('screen=detail.html') &&
          !location.search.includes('panel=tweaks') &&
          !document.querySelector('[data-tweaks-drawer="true"]') &&
          [...document.querySelectorAll('button')].some((b) => b.getAttribute('aria-current') === 'page' && (b.textContent || '').includes('详情页'))`
      );
      await hardReload(
        'Viewer hard reload preserved stage=prototype & screen=detail.html',
        `Boolean(window.__odEarlyHydrated) &&
          location.search.includes('stage=prototype') &&
          location.search.includes('screen=detail.html') &&
          [...document.querySelectorAll('button')].some((b) => b.getAttribute('aria-current') === 'page' && (b.textContent || '').includes('详情页'))`
      );

      await send('Page.navigate', {
        url: `${baseUrl}/design-systems?ds=${encodeURIComponent(customDsSlug)}&tab=edit`,
      });
      await waitFor(
        'Viewer on /design-systems?ds=custom&tab=edit downgraded tab=edit to specimen',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/design-systems' &&
          location.search.includes('ds=${customDsSlug}') &&
          !location.search.includes('tab=edit') &&
          Boolean(document.querySelector('[role="dialog"]'))`
      );

      // 6. Read-Only Viewer entering `/design-systems` immediately sees workspace `[订阅 1]` badge & summary banner without clicking `[订阅]`
      const authSubIso = new Date().toISOString();
      const authSubDsRes = await fetch(`${baseUrl}/api/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({
          name: 'Team Subscribed System',
          category: 'AI 与开发',
          description: 'Team workspace subscribed design system',
          accentColor: '#7c3aed',
          bgColor: '#ffffff',
          inkColor: '#111827',
          source: {
            type: 'subscription',
            subscriptionId: 'sub-e2e-acct-1',
            subscriptionName: 'Team Design Feed',
            url: 'https://example.com/team-feed.json',
            upstreamSlug: 'team-subscribed-system',
            syncedAt: authSubIso,
          },
        }),
      });
      assert.equal(authSubDsRes.ok, true);
      const authSubDsSlug = (
        (await authSubDsRes.json()) as { designSystem: { slug: string } }
      ).designSystem.slug;
      await fs.writeFile(
        path.join(tmpDataDir, 'design-system-subscriptions.json'),
        JSON.stringify(
          {
            subscriptions: [
              {
                id: 'sub-e2e-acct-1',
                workspaceId: ownerUser.workspaceId,
                name: 'Team Design Feed',
                url: 'https://example.com/team-feed.json',
                autoSync: false,
                status: 'synced',
                lastSyncedAt: authSubIso,
                itemCount: 1,
                syncedSlugs: [authSubDsSlug],
                createdAt: authSubIso,
                updatedAt: authSubIso,
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );

      await send('Page.navigate', { url: `${baseUrl}/design-systems` });
      await waitFor(
        'Read-Only Viewer on /design-systems immediately saw [订阅 1] badge & summary banner without clicking [订阅]',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/design-systems' &&
          !document.querySelector('[role="dialog"]') &&
          [...document.querySelectorAll('main button')].some((b) => {
            const spans = b.querySelectorAll('span');
            return spans.length >= 2 && spans[0].textContent?.trim() === '订阅' && spans[1].textContent?.trim() === '1';
          }) &&
          (document.querySelector('main')?.innerText || '').includes('已订阅 1 个外部规范源')`
      );

      assert.deepEqual(
        hydrationOrPageErrors,
        [],
        `Expected zero hydration/page errors in accounts-mode E2E session, got:\n${hydrationOrPageErrors.join('\n')}`
      );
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

test(
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1): SSR-boot 6-hour sync-due auto-sync, concurrent workspace switch during slow in-flight sync-due, and HIDESIGN_AUTH_MODE=password unlock directly onto /design-systems',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fsSync.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    // Local controllable HTTP subscription feed server
    let holdSlowFeed = false;
    let slowFeedRequestedResolve: (() => void) | null = null;
    let releaseSlowFeedResolve: (() => void) | null = null;
    const resetSlowFeedGate = () => {
      holdSlowFeed = true;
      let reqRes!: () => void;
      let relRes!: () => void;
      const requested = new Promise<void>((r) => {
        reqRes = r;
      });
      const released = new Promise<void>((r) => {
        relRes = r;
      });
      slowFeedRequestedResolve = reqRes;
      releaseSlowFeedResolve = relRes;
      return { requested, release: () => { holdSlowFeed = false; relRes(); }, released };
    };
    let activeGate = resetSlowFeedGate();
    holdSlowFeed = false;

    const feedPayload = JSON.stringify({
      name: 'Local Upstream Design Feed',
      designSystems: [
        {
          slug: 'upstream-alpha',
          name: 'Upstream Alpha Brand',
          category: 'AI 与开发',
          description: 'First system from upstream feed',
          swatch: { accent: '#2563eb', bg: '#ffffff', ink: '#0f172a' },
          designMd: '# Upstream Alpha Brand\nClean engineering system.',
          tokensCss: ':root { --bg: #ffffff; --fg: #0f172a; --accent: #2563eb; }',
        },
        {
          slug: 'upstream-beta',
          name: 'Upstream Beta Brand',
          category: '金融与商业',
          description: 'Second newly added system synced via background sync-due',
          swatch: { accent: '#059669', bg: '#f8fafc', ink: '#064e3b' },
          designMd: '# Upstream Beta Brand\nPrecision financial tokens.',
          tokensCss: ':root { --bg: #f8fafc; --fg: #064e3b; --accent: #059669; }',
        },
      ],
    });

    const feedServer = http.createServer(async (req, res) => {
      if (req.url?.startsWith('/slow-feed.json')) {
        slowFeedRequestedResolve?.();
        if (holdSlowFeed && releaseSlowFeedResolve) {
          await activeGate.released;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(feedPayload);
    });
    const feedPort = await new Promise<number>((resolve, reject) => {
      feedServer.once('error', reject);
      feedServer.listen(0, '127.0.0.1', () => {
        const addr = feedServer.address();
        if (addr && typeof addr === 'object') resolve(addr.port);
        else reject(new Error('Failed to bind feedServer'));
      });
    });

    const tmpAcctDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-sub-race-acct-data-'));
    const tmpPwDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-sub-pw-data-'));
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-sub-race-chrome-'));
    const acctPort = await getFreePort();
    const pwPort = await getFreePort();
    const cdpPort = await getFreePort();
    let acctProc: ReturnType<typeof spawn> | null = null;
    let pwProc: ReturnType<typeof spawn> | null = null;
    let chromeProc: ReturnType<typeof spawn> | null = null;
    let ws: WebSocket | null = null;

    try {
      // Spawn accounts-mode server (with private outbound URL enabled for local feedServer) AND password-mode server in parallel
      acctProc = spawn(process.execPath, ['server.mjs', '--prod', '--port', String(acctPort)], {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpAcctDataDir,
          HIDESIGN_AUTH_MODE: 'accounts',
          HIDESIGN_ALLOW_SIGNUP: 'true',
          HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL: 'true',
          HIDESIGN_ENCRYPTION_KEY:
            '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
        stdio: 'ignore',
      });

      const passwordSecret = 'Unlock-DesignSystems-2026!';
      pwProc = spawn(process.execPath, ['server.mjs', '--prod', '--port', String(pwPort)], {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpPwDataDir,
          HIDESIGN_AUTH_MODE: 'password',
          HIDESIGN_ACCESS_PASSWORD: passwordSecret,
          HIDESIGN_ENCRYPTION_KEY:
            '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
        stdio: 'ignore',
      });

      const acctBaseUrl = `http://127.0.0.1:${acctPort}`;
      const pwBaseUrl = `http://127.0.0.1:${pwPort}`;
      for (const targetUrl of [acctBaseUrl, pwBaseUrl]) {
        let ready = false;
        for (let i = 0; i < 80; i += 1) {
          try {
            const r = await fetch(`${targetUrl}/api/health`);
            if (r.ok) {
              ready = true;
              break;
            }
          } catch {
            // wait
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.ok(ready, `Server ${targetUrl} failed to become ready`);
      }

      // Seed password-mode workspace (`ws-demo`) with 2 subscriptions (1 synced item + 1 zero-item error feed)
      // so inferredSubscriptionFeedCount alone would be 1 while authoritative hydrated count is 2!
      const pwUnlockRes = await fetch(`${pwBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: passwordSecret }),
      });
      assert.equal(pwUnlockRes.ok, true);
      const pwCookie = pwUnlockRes.headers.get('set-cookie')!.split(';')[0];
      const pwSeedIso = new Date().toISOString();
      const pwSubDsRes = await fetch(`${pwBaseUrl}/api/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: pwCookie },
        body: JSON.stringify({
          name: 'Password Gate Subscribed Brand',
          category: 'AI 与开发',
          description: 'Synced in password-protected workspace',
          accentColor: '#0284c7',
          bgColor: '#ffffff',
          inkColor: '#0f172a',
          source: {
            type: 'subscription',
            subscriptionId: 'sub-pw-1',
            subscriptionName: 'Primary Studio Feed',
            url: 'https://example.com/pw-feed-1.json',
            upstreamSlug: 'pw-gate-brand',
            syncedAt: pwSeedIso,
          },
        }),
      });
      assert.equal(pwSubDsRes.ok, true);
      const pwSubDsSlug = ((await pwSubDsRes.json()) as { designSystem: { slug: string } })
        .designSystem.slug;
      await fs.writeFile(
        path.join(tmpPwDataDir, 'design-system-subscriptions.json'),
        JSON.stringify(
          {
            subscriptions: [
              {
                id: 'sub-pw-1',
                workspaceId: 'ws-demo',
                name: 'Primary Studio Feed',
                url: 'https://example.com/pw-feed-1.json',
                autoSync: false,
                status: 'synced',
                lastSyncedAt: pwSeedIso,
                itemCount: 1,
                syncedSlugs: [pwSubDsSlug],
                createdAt: pwSeedIso,
                updatedAt: pwSeedIso,
              },
              {
                id: 'sub-pw-2-empty',
                workspaceId: 'ws-demo',
                name: 'Pending Secondary Feed',
                url: 'https://example.com/pw-feed-2.json',
                autoSync: false,
                status: 'error',
                lastError: 'Upstream maintenance',
                itemCount: 0,
                syncedSlugs: [],
                createdAt: pwSeedIso,
                updatedAt: pwSeedIso,
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );

      // Seed accounts-mode user with Workspace A (fast stale autoSync feed), Workspace B (clean, 0 subscriptions),
      // and Workspace C (slow gated stale autoSync feed for cross-workspace switch race test)
      const regRes = await fetch(`${acctBaseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Race Tester',
          email: 'race@example.com',
          password: 'Password123!',
        }),
      });
      assert.equal(regRes.ok, true);
      const acctCookie = regRes.headers.get('set-cookie')!.split(';')[0];
      const wsAId = ((await regRes.json()) as { user: { workspaceId: string } }).user.workspaceId;

      const createWsBRes = await fetch(`${acctBaseUrl}/api/workspaces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: acctCookie },
        body: JSON.stringify({ name: 'Clean Zero-Sub Space' }),
      });
      assert.equal(createWsBRes.ok, true);
      const wsBId = ((await createWsBRes.json()) as { workspace: { id: string } }).workspace.id;

      const createWsCRes = await fetch(`${acctBaseUrl}/api/workspaces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: acctCookie },
        body: JSON.stringify({ name: 'Slow Sync Space' }),
      });
      assert.equal(createWsCRes.ok, true);
      const wsCId = ((await createWsCRes.json()) as { workspace: { id: string } }).workspace.id;

      // Switch back to Workspace A so login starts in Workspace A
      const backToARes = await fetch(
        `${acctBaseUrl}/api/workspaces/${encodeURIComponent(wsAId)}/switch`,
        { method: 'POST', headers: { Cookie: acctCookie } }
      );
      assert.equal(backToARes.ok, true);

      // Seed 1 initial subscribed DS in Workspace A + stale (>8h old) autoSync subscription on both Workspace A (fast) and Workspace C (slow)
      const staleIso = new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString();
      const seedAlphaRes = await fetch(`${acctBaseUrl}/api/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: acctCookie },
        body: JSON.stringify({
          name: 'Upstream Alpha Brand',
          category: 'AI 与开发',
          description: 'Initial pre-sync alpha item',
          accentColor: '#2563eb',
          bgColor: '#ffffff',
          inkColor: '#0f172a',
          source: {
            type: 'subscription',
            subscriptionId: 'sub-fast-auto',
            subscriptionName: 'Local Upstream Design Feed',
            url: `http://127.0.0.1:${feedPort}/fast-feed.json`,
            upstreamSlug: 'upstream-alpha',
            syncedAt: staleIso,
          },
        }),
      });
      assert.equal(seedAlphaRes.ok, true);
      const alphaSlug = ((await seedAlphaRes.json()) as { designSystem: { slug: string } })
        .designSystem.slug;

      await fs.writeFile(
        path.join(tmpAcctDataDir, 'design-system-subscriptions.json'),
        JSON.stringify(
          {
            subscriptions: [
              {
                id: 'sub-fast-auto',
                workspaceId: wsAId,
                name: 'Local Upstream Design Feed',
                url: `http://127.0.0.1:${feedPort}/fast-feed.json`,
                autoSync: true,
                status: 'synced',
                lastSyncedAt: staleIso,
                itemCount: 1,
                syncedSlugs: [alphaSlug],
                createdAt: staleIso,
                updatedAt: staleIso,
              },
              {
                id: 'sub-slow-auto',
                workspaceId: wsCId,
                name: 'Slow Upstream Feed',
                url: `http://127.0.0.1:${feedPort}/slow-feed.json`,
                autoSync: true,
                status: 'synced',
                lastSyncedAt: staleIso,
                itemCount: 0,
                syncedSlugs: [],
                createdAt: staleIso,
                updatedAt: staleIso,
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );

      chromeProc = spawn(
        chromeBin,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          `--remote-debugging-port=${cdpPort}`,
          `--user-data-dir=${profileDir}`,
          'about:blank',
        ],
        { stdio: 'ignore' }
      );

      let wsUrl = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const targets = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(wsUrl, 'Failed to connect to Headless Chrome CDP target');

      ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener('open', () => resolve(), { once: true });
        ws!.addEventListener('error', (e) => reject(e), { once: true });
      });

      let idSeq = 1;
      const pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      const hydrationOrPageErrors: string[] = [];

      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: { message?: string };
        };
        if (msg.id) {
          const p = pending.get(msg.id);
          if (p) {
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
            else p.resolve(msg.result);
          }
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const details = msg.params?.exceptionDetails as
            | { text?: string; exception?: { description?: string } }
            | undefined;
          hydrationOrPageErrors.push(
            `Uncaught exception: ${details?.exception?.description || details?.text || 'unknown'}`
          );
        } else if (msg.method === 'Runtime.consoleAPICalled') {
          const type = String(msg.params?.type || '');
          if (type === 'error') {
            const args =
              (msg.params?.args as Array<{ value?: unknown; description?: string }>) || [];
            const text = args.map((a) => String(a.value ?? a.description ?? '')).join(' ');
            if (/hydration|minified react error #(?:418|423|425)|did not match/i.test(text)) {
              hydrationOrPageErrors.push(`Hydration error: ${text}`);
            }
          }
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
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        };
        if (r.exceptionDetails) {
          throw new Error(
            r.exceptionDetails.exception?.description ||
              r.exceptionDetails.text ||
              'Runtime.evaluate error'
          );
        }
        return r.result?.value as T;
      };

      const waitFor = async (label: string, predicateExpr: string, timeoutMs = 12_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          try {
            const ok = await evalJs<boolean>(predicateExpr);
            if (ok) return;
          } catch {
            // ignore transient reload eval race
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        const diag = await evalJs<string>(
          `JSON.stringify({ url: location.href, text: (document.querySelector('main')?.innerText || '').slice(0, 320) })`
        ).catch(() => 'unavailable');
        throw new Error(`Timed out waiting for [${label}] (${diag})`);
      };

      await send('Page.enable');
      await send('Runtime.enable');
      await send('Network.enable');
      await send('Emulation.setDeviceMetricsOverride', {
        width: 1360,
        height: 860,
        deviceScaleFactor: 2,
        mobile: false,
      });

      // PART 1: HIDESIGN_AUTH_MODE=password direct unlock onto `/design-systems` immediately renders `[订阅 2]` without clicking `[订阅]`
      await send('Page.navigate', { url: `${pwBaseUrl}/design-systems` });
      await waitFor(
        'Password gate opened on locked /design-systems without leaking subscription badge',
        `Boolean(window.__odEarlyHydrated) &&
          location.pathname === '/design-systems' &&
          Boolean(document.querySelector('[role="dialog"] input[type="password"]')) &&
          !(document.querySelector('main')?.innerText || '').includes('已订阅 2 个外部规范源')`
      );
      await evalJs(`(() => {
        const input = document.querySelector('[role="dialog"] input[type="password"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(passwordSecret)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[role="dialog"] button[type="submit"]').click();
      })()`);
      await waitFor(
        'Password unlock onto /design-systems immediately displayed authoritative [订阅 2] badge & summary banner without clicking [订阅]',
        `!document.querySelector('[role="dialog"]') &&
          [...document.querySelectorAll('main button')].some((b) => {
            const spans = b.querySelectorAll('span');
            return spans.length >= 2 && spans[0].textContent?.trim() === '订阅' && spans[1].textContent?.trim() === '2';
          }) &&
          (document.querySelector('main')?.innerText || '').includes('已订阅 2 个外部规范源（共同步 1 套规范）')`
      );

      // PART 2: SSR-hydrated boot onto `/design-systems` in accounts mode triggers 6-hour `sync-due` auto-sync automatically
      await send('Network.clearBrowserCookies');
      const tokenVal = acctCookie.split('=')[1];
      await send('Network.setCookie', {
        name: 'hidesign_session',
        value: tokenVal,
        url: acctBaseUrl,
        path: '/',
      });
      await send('Page.navigate', { url: `${acctBaseUrl}/design-systems` });
      await waitFor(
        'SSR-hydrated boot onto /design-systems ran background sync-due against upstream feed and updated synced count to 2 systems + Upstream Beta Brand card',
        `Boolean(window.__odEarlyHydrated) &&
          [...document.querySelectorAll('main button')].some((b) => {
            const spans = b.querySelectorAll('span');
            return spans.length >= 2 && spans[0].textContent?.trim() === '订阅' && spans[1].textContent?.trim() === '1';
          }) &&
          (document.querySelector('main')?.innerText || '').includes('已订阅 1 个外部规范源（共同步 2 套规范）') &&
          (document.querySelector('main')?.innerText || '').includes('Upstream Beta Brand')`
      );
      if (process.env.HD_VERIFY_SCREENSHOT_PATH) {
        const shot = (await send('Page.captureScreenshot', { format: 'png' })) as {
          data?: string;
        };
        if (shot.data) {
          await fs.writeFile(
            process.env.HD_VERIFY_SCREENSHOT_PATH,
            Buffer.from(shot.data, 'base64')
          );
        }
      }

      // PART 3: Concurrent workspace switch while a slow `sync-due` is in flight drops stale Workspace C mutations cleanly
      activeGate = resetSlowFeedGate();
      // Switch server session to Workspace C (`Slow Sync Space`) and hard-navigate `/design-systems` so SSR boots in Workspace C and fires slow `sync-due`
      const switchToCRes = await fetch(
        `${acctBaseUrl}/api/workspaces/${encodeURIComponent(wsCId)}/switch`,
        { method: 'POST', headers: { Cookie: acctCookie } }
      );
      assert.equal(switchToCRes.ok, true);
      await send('Page.navigate', { url: `${acctBaseUrl}/design-systems` });
      await waitFor(
        'Workspace C SSR-hydrated /design-systems with [订阅 1]',
        `Boolean(window.__odEarlyHydrated) &&
          (document.querySelector('main')?.innerText || '').includes('已订阅 1 个外部规范源')`
      );
      // Wait until the server's `sync-due` outbound fetch actually hits our slow HTTP feed server
      await activeGate.requested;

      // While Workspace C's `sync-due` is blocked in flight, switch in the browser UI to Workspace B (`Clean Zero-Sub Space`)!
      await evalJs(`document.querySelector('[data-hidesign-account-trigger="true"]').click()`);
      await waitFor(
        'AccountWorkspacePanel listed Clean Zero-Sub Space',
        `(document.querySelector('[role="dialog"]')?.innerText || '').includes('Clean Zero-Sub Space')`
      );
      await evalJs(`(() => {
        const rows = [...document.querySelectorAll('[role="dialog"] div')];
        const targetBtn = [...document.querySelectorAll('[role="dialog"] button')].find((btn) => {
          if (!(btn.textContent || '').includes('切换')) return false;
          let cur = btn.parentElement;
          while (cur && cur.getAttribute('role') !== 'dialog') {
            if ((cur.textContent || '').includes('Clean Zero-Sub Space') && !(cur.textContent || '').includes('Slow Sync Space')) {
              return true;
            }
            cur = cur.parentElement;
          }
          return false;
        });
        if (!targetBtn) throw new Error('Could not locate Switch button for Clean Zero-Sub Space');
        targetBtn.click();
      })()`);
      await waitFor(
        'Browser switched to Clean Zero-Sub Space with 0 subscriptions',
        `!(document.querySelector('main')?.innerText || '').includes('个外部规范源') &&
          ![...document.querySelectorAll('main button')].some((b) => {
            const spans = b.querySelectorAll('span');
            return spans.length >= 2 && spans[0].textContent?.trim() === '订阅';
          })`
      );

      // Release Workspace C's slow `sync-due` response and verify Workspace B stays completely untouched (0 subscriptions, 0 leaked cards)!
      activeGate.release();
      await new Promise((r) => setTimeout(r, 450));
      const postReleaseState = await evalJs<{
        hasBanner: boolean;
        hasSubBadge: boolean;
        hasLeakedCard: boolean;
      }>(`({
        hasBanner: (document.querySelector('main')?.innerText || '').includes('个外部规范源'),
        hasSubBadge: [...document.querySelectorAll('main button')].some((b) => {
          const spans = b.querySelectorAll('span');
          return spans.length >= 2 && spans[0].textContent?.trim() === '订阅';
        }),
        hasLeakedCard: (document.querySelector('main')?.innerText || '').includes('Upstream Beta Brand'),
      })`);
      assert.deepEqual(postReleaseState, {
        hasBanner: false,
        hasSubBadge: false,
        hasLeakedCard: false,
      });

      // PART 4: Same-workspace delayed `sync-due` completion NEVER resurrects a subscription deleted by the user while `sync-due` was in flight!
      // Switch back to Workspace C (`Slow Sync Space`), mark its subscription stale again on disk so SSR boot triggers `sync-due`,
      // and hold the client's `sync-due` response delivery until after the user unsubscribes via the modal UI.
      await fs.writeFile(
        path.join(tmpAcctDataDir, 'design-system-subscriptions.json'),
        JSON.stringify(
          {
            subscriptions: [
              {
                id: 'sub-slow-auto',
                workspaceId: wsCId,
                name: 'Slow Upstream Feed',
                url: `http://127.0.0.1:${feedPort}/fast-feed.json`,
                autoSync: true,
                status: 'synced',
                lastSyncedAt: staleIso,
                itemCount: 2,
                syncedSlugs: [],
                createdAt: staleIso,
                updatedAt: staleIso,
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );
      const switchBackToCRes = await fetch(
        `${acctBaseUrl}/api/workspaces/${encodeURIComponent(wsCId)}/switch`,
        { method: 'POST', headers: { Cookie: acctCookie } }
      );
      assert.equal(switchBackToCRes.ok, true);

      const { identifier: syncDueDelayScriptId } = (await send(
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: `(() => {
            window.__syncDueHeld = false;
            window.__releaseHeldSyncDue = null;
            const origFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const url = typeof input === 'string' ? input : (input && input.url) || '';
              const bodyStr = init && typeof init.body === 'string' ? init.body : '';
              if (url.includes('/api/assets/subscriptions') && bodyStr.includes('"sync-due"')) {
                const realRes = await origFetch(input, init);
                window.__syncDueHeld = true;
                await new Promise((resolve) => {
                  window.__releaseHeldSyncDue = resolve;
                });
                return realRes;
              }
              return origFetch(input, init);
            };
          })();`,
        }
      )) as { identifier: string };

      await send('Page.navigate', { url: `${acctBaseUrl}/design-systems` });
      await waitFor(
        'Workspace C booted and captured in-flight sync-due response before client delivery',
        `Boolean(window.__odEarlyHydrated) && Boolean(window.__syncDueHeld)`
      );

      // Open `[订阅]` modal and click `取消订阅` -> `取消并移除规范` while `sync-due` response is still held!
      await evalJs(`(() => {
        const subBtn = [...document.querySelectorAll('main button')].find((b) => {
          const spans = b.querySelectorAll('span');
          return spans.length >= 1 && spans[0].textContent?.trim() === '订阅';
        });
        if (!subBtn) throw new Error('Missing [订阅] button');
        subBtn.click();
      })()`);
      await waitFor(
        'Subscriptions modal opened with 取消订阅 button',
        `Boolean(document.querySelector('[role="dialog"] button[aria-label="取消订阅"]'))`
      );
      await evalJs(`document.querySelector('[role="dialog"] button[aria-label="取消订阅"]').click()`);
      await waitFor(
        'Unsubscribe confirmation rendered 取消并移除规范 button',
        `[...document.querySelectorAll('[role="dialog"] button')].some((b) => (b.textContent || '').includes('取消并移除规范'))`
      );
      await evalJs(`(() => {
        const confirmBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) =>
          (b.textContent || '').includes('取消并移除规范')
        );
        confirmBtn.click();
      })()`);
      await waitFor(
        'Subscription deleted in UI (0 subscriptions)',
        `!(document.querySelector('main')?.innerText || '').includes('个外部规范源')`
      );

      // Now release the stale `sync-due` response that already resolved on the server prior to delete!
      await evalJs(`window.__releaseHeldSyncDue && window.__releaseHeldSyncDue()`);
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: syncDueDelayScriptId });
      await new Promise((r) => setTimeout(r, 400));

      const afterStaleSyncDueState = await evalJs<{
        hasBanner: boolean;
        hasSubBadge: boolean;
        hasResurrectedCard: boolean;
      }>(`({
        hasBanner: (document.querySelector('main')?.innerText || '').includes('个外部规范源'),
        hasSubBadge: [...document.querySelectorAll('main button')].some((b) => {
          const spans = b.querySelectorAll('span');
          return spans.length >= 2 && spans[0].textContent?.trim() === '订阅';
        }),
        hasResurrectedCard: (document.querySelector('main')?.innerText || '').includes('Upstream Beta Brand'),
      })`);
      assert.deepEqual(afterStaleSyncDueState, {
        hasBanner: false,
        hasSubBadge: false,
        hasResurrectedCard: false,
      });

      assert.deepEqual(
        hydrationOrPageErrors,
        [],
        `Expected zero hydration/page errors across password unlock, sync-due auto-sync & workspace switch race, got:\n${hydrationOrPageErrors.join('\n')}`
      );
    } finally {
      activeGate.release();
      try {
        ws?.close();
      } catch {
        // ignore
      }
      chromeProc?.kill('SIGKILL');
      acctProc?.kill('SIGKILL');
      pwProc?.kill('SIGKILL');
      await new Promise<void>((resolve) => feedServer.close(() => resolve()));
      await fs.rm(tmpAcctDataDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(tmpPwDataDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
    }
  }
);
