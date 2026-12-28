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
import { loadAssetCatalog } from '@hidesign/agent-core';
import { createNewProject, flushPendingProjectStoreWrites } from '@hidesign/db';
import {
  ensureEnglishExactCatalogLoaded,
  evaluateStageWorkflow,
  type AssetCatalog,
  type ProjectRecord,
} from '@hidesign/shared';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import {
  buildHomeSectionUrl,
  buildProjectWorkspaceUrl,
  getHomeSectionPath,
  normalizeDesignSystemModalTab,
  normalizeHomeSection,
  normalizePrototypeDeviceViewport,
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
          const details = msg.params?.exceptionDetails as { text?: string } | undefined;
          hydrationOrPageErrors.push(`Uncaught exception: ${details?.text || 'unknown'}`);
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
