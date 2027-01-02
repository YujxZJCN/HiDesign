import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  coalesceProjectPatchPayloads,
  computeProjectPatch,
  formatProjectUpdatedAt,
  isViewNavigationOnlyProjectPatch,
  mergeAgentResultIntoLatestProject,
  mergeRefreshedProjectSummaries,
  normalizeProjectRename,
  parseProjectUpdatedAtMs,
  sortProjects,
  translateUiText,
  type AssetCatalog,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  closePgDb,
  createNewProject,
  duplicateProject,
  flushPendingProjectStoreWrites,
  getPgDb,
  getProjectById,
  getProjectStoreWriteStats,
  listProjectSummaries,
  listProjects,
  listProjectsForCards,
  saveProject,
  updateProjectShareSettings,
} from '../packages/db/src/index.ts';
import {
  GET as projectsGet,
  POST as projectsPost,
} from '../apps/web/app/api/projects/route.ts';
import {
  GET as projectByIdGet,
  POST as projectByIdPost,
  PUT as projectByIdPut,
} from '../apps/web/app/api/projects/[id]/route.ts';
import { POST as commentsPost } from '../apps/web/app/api/projects/[id]/comments/route.ts';
import { I18nProvider } from '../apps/web/src/lib/i18n.tsx';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView.tsx';

const CJK_RE = /[\u4e00-\u9fff]/;

async function withIsolatedDataDir<T>(fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-updated-sort-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevDbUrl = process.env.DATABASE_URL;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  try {
    return await fn(tmpDir);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    await closePgDb().catch(() => undefined);
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function makeTestCatalog(): AssetCatalog {
  return {
    extractedAt: '2026-12-01T00:00:00.000Z',
    upstream: 'hidesign',
    license: 'MIT',
    designSystems: [
      {
        id: 'vercel',
        slug: 'vercel',
        name: 'Vercel (Geist)',
        category: 'AI 与开发',
        description: 'Precision engineering design system.',
        swatch: { accent: '#171717', bg: '#ffffff', ink: '#171717' },
        files: ['DESIGN.md', 'tokens.css'],
      },
      {
        id: 'claude',
        slug: 'claude',
        name: 'Claude Editorial',
        category: '现代极简',
        description: 'Warm editorial workspace tokens.',
        swatch: { accent: '#b84a27', bg: '#fcfbf9', ink: '#141413' },
        files: ['DESIGN.md', 'tokens.css'],
      },
    ],
    templates: [],
    skills: [],
  };
}

test('formatProjectUpdatedAt handles empty/invalid inputs, clock skew, relative buckets, midnight/year boundaries, and bilingual zero-CJK output', () => {
  const anchor = new Date(2026, 11, 17, 15, 30, 0, 0).getTime(); // Local 2026-12-17 15:30:00

  // 1. Invalid / empty inputs never masquerade as "Just now"
  for (const bad of ['', '   ', null, undefined, 'not-a-timestamp']) {
    const zhBad = formatProjectUpdatedAt(bad, 'zh', anchor);
    const enBad = formatProjectUpdatedAt(bad, 'en', anchor);
    assert.equal(zhBad.valid, false);
    assert.equal(zhBad.cardLabel, '');
    assert.equal(zhBad.tooltip, '');
    assert.equal(enBad.valid, false);
    assert.equal(enBad.cardLabel, '');
  }

  // 2. Just now & minor future skew (<= 60s)
  const justNowIso = new Date(anchor - 12_000).toISOString();
  const slightFutureIso = new Date(anchor + 25_000).toISOString();
  assert.equal(formatProjectUpdatedAt(justNowIso, 'zh', anchor).cardLabel, '刚刚修改');
  assert.equal(formatProjectUpdatedAt(justNowIso, 'en', anchor).cardLabel, 'Updated just now');
  assert.equal(formatProjectUpdatedAt(slightFutureIso, 'zh', anchor).cardLabel, '刚刚修改');
  assert.equal(formatProjectUpdatedAt(slightFutureIso, 'en', anchor).cardLabel, 'Updated just now');

  // 3. Far-future timestamp (>60s ahead) renders explicit date instead of "Just now"
  const farFutureIso = new Date(2028, 4, 9, 11, 5, 0).toISOString();
  const farFutureZh = formatProjectUpdatedAt(farFutureIso, 'zh', anchor);
  const farFutureEn = formatProjectUpdatedAt(farFutureIso, 'en', anchor);
  assert.equal(farFutureZh.cardLabel, '修改于 2028-05-09');
  assert.equal(farFutureEn.cardLabel, 'Updated May 9, 2028');

  // 4. Minutes & same-day hours
  const minsIso = new Date(anchor - 8 * 60_000).toISOString();
  assert.equal(formatProjectUpdatedAt(minsIso, 'zh', anchor).cardLabel, '修改于 8 分钟前');
  assert.equal(formatProjectUpdatedAt(minsIso, 'en', anchor).cardLabel, 'Updated 8m ago');

  const hoursIso = new Date(anchor - 4 * 3600_000).toISOString();
  assert.equal(formatProjectUpdatedAt(hoursIso, 'zh', anchor).cardLabel, '修改于 4 小时前');
  assert.equal(formatProjectUpdatedAt(hoursIso, 'en', anchor).cardLabel, 'Updated 4h ago');

  // 5. Yesterday across midnight boundary (even when < 24h elapsed)
  const postMidnightNow = new Date(2026, 11, 17, 0, 40, 0).getTime();
  const lateYesterdayIso = new Date(2026, 11, 16, 22, 15, 0).toISOString();
  assert.equal(
    formatProjectUpdatedAt(lateYesterdayIso, 'zh', postMidnightNow).cardLabel,
    '修改于 昨天 22:15'
  );
  assert.equal(
    formatProjectUpdatedAt(lateYesterdayIso, 'en', postMidnightNow).cardLabel,
    'Updated yesterday 22:15'
  );

  // 6. 2..6 days ago, >=7 days same year, and cross-year
  const threeDaysIso = new Date(2026, 11, 14, 10, 0, 0).toISOString();
  assert.equal(formatProjectUpdatedAt(threeDaysIso, 'zh', anchor).cardLabel, '修改于 3 天前');
  assert.equal(formatProjectUpdatedAt(threeDaysIso, 'en', anchor).cardLabel, 'Updated 3d ago');

  const sameYearOldIso = new Date(2026, 11, 1, 9, 5, 8).toISOString();
  const sameYearZh = formatProjectUpdatedAt(sameYearOldIso, 'zh', anchor);
  const sameYearEn = formatProjectUpdatedAt(sameYearOldIso, 'en', anchor);
  assert.equal(sameYearZh.cardLabel, '修改于 12月1日 09:05');
  assert.equal(sameYearEn.cardLabel, 'Updated Dec 1, 09:05');
  assert.equal(sameYearZh.tooltip, '最新修改：2026-12-01 09:05:08');
  assert.equal(sameYearEn.tooltip, 'Last modified: 2026-12-01 09:05:08');

  const prevYearIso = new Date(2025, 10, 15, 18, 20, 0).toISOString();
  const prevYearZh = formatProjectUpdatedAt(prevYearIso, 'zh', anchor);
  const prevYearEn = formatProjectUpdatedAt(prevYearIso, 'en', anchor);
  assert.equal(prevYearZh.cardLabel, '修改于 2025-11-15');
  assert.equal(prevYearEn.cardLabel, 'Updated Nov 15, 2025');

  // 7. Defense-in-depth translateUiText parity and zero CJK in English outputs
  for (const enMeta of [
    formatProjectUpdatedAt(justNowIso, 'en', anchor),
    formatProjectUpdatedAt(minsIso, 'en', anchor),
    formatProjectUpdatedAt(hoursIso, 'en', anchor),
    formatProjectUpdatedAt(lateYesterdayIso, 'en', postMidnightNow),
    formatProjectUpdatedAt(threeDaysIso, 'en', anchor),
    sameYearEn,
    prevYearEn,
  ]) {
    assert.equal(CJK_RE.test(enMeta.cardLabel), false, `unexpected CJK in "${enMeta.cardLabel}"`);
    assert.equal(CJK_RE.test(enMeta.tooltip), false, `unexpected CJK in "${enMeta.tooltip}"`);
  }
  assert.equal(translateUiText('刚刚修改', 'en'), 'Updated just now');
  assert.equal(translateUiText('修改于 8 分钟前', 'en'), 'Updated 8m ago');
  assert.equal(translateUiText('修改于 昨天 22:15', 'en'), 'Updated yesterday 22:15');
  assert.equal(translateUiText('修改于 2025-11-15', 'en'), 'Updated Nov 15, 2025');
  assert.equal(
    translateUiText('最新修改：2026-12-01 09:05:08', 'en'),
    'Last modified: 2026-12-01 09:05:08'
  );
});

test('sortProjects handles updated-desc, updated-asc, name-asc, numeric collation, equal timestamps, and invalid dates without mutating input', () => {
  const items = [
    { id: 'mid', name: 'Project 10', updatedAt: '2026-12-05T10:00:00.000Z' },
    { id: 'corrupt', name: 'Alpha Corrupt', updatedAt: '' },
    { id: 'old', name: 'Project 2', updatedAt: '2026-12-01T10:00:00.000Z' },
    { id: 'new-a', name: 'Beta Suite', updatedAt: '2026-12-12T10:00:00.000Z' },
    { id: 'new-b', name: 'Beta Suite', updatedAt: '2026-12-12T10:00:00.000Z' },
  ];
  const snapshotBefore = items.map((x) => x.id);

  assert.equal(Number.isNaN(parseProjectUpdatedAtMs('')), true);
  assert.equal(Number.isNaN(parseProjectUpdatedAtMs('invalid')), true);

  const byDesc = sortProjects(items, 'updated-desc', 'en');
  assert.deepEqual(
    items.map((x) => x.id),
    snapshotBefore,
    'sortProjects must not mutate input array'
  );
  assert.deepEqual(
    byDesc.map((x) => x.id),
    ['new-a', 'new-b', 'mid', 'old', 'corrupt'],
    'newest modified first, preserving stable order on ties and placing missing updatedAt last'
  );

  const byAsc = sortProjects(items, 'updated-asc', 'en');
  assert.deepEqual(
    byAsc.map((x) => x.id),
    ['old', 'mid', 'new-a', 'new-b', 'corrupt'],
    'oldest valid updatedAt first, keeping missing/corrupt updatedAt at the end'
  );

  const byName = sortProjects(items, 'name-asc', 'en');
  assert.deepEqual(
    byName.map((x) => x.id),
    ['corrupt', 'new-a', 'new-b', 'old', 'mid'],
    'natural numeric name sort ("Project 2" before "Project 10")'
  );
});

test('Repository list ordering & PUT /api/projects/[id] preserve updatedAt on view-only tab navigation while bumping updatedAt on real edits', async () => {
  await withIsolatedDataDir(async (tmpDir) => {
    assert.equal(isViewNavigationOnlyProjectPatch({ activeStage: 'sketch' }), true);
    assert.equal(
      isViewNavigationOnlyProjectPatch({
        activeStage: 'prototype',
        activeScreenFilePath: 'pricing.html',
        collabClientId: 'cli-abc',
        clientPatchSeq: 4,
        supersededClientPatchSeqs: [2, 3],
      }),
      true
    );
    assert.equal(
      isViewNavigationOnlyProjectPatch({ activeStage: 'idea', name: 'Renamed' }),
      false
    );
    assert.equal(
      isViewNavigationOnlyProjectPatch({
        activeStage: 'prototype',
        clearedProjectKeys: ['stageSync'],
      }),
      false
    );
    assert.equal(
      isViewNavigationOnlyProjectPatch({ sketchElementPatches: [{ id: 'e1', x: 10 }] }),
      false
    );

    // Create 3 projects in chronological order, then stamp distinct historical updatedAt values
    const rawOld = await createNewProject('Alpha Roastery', 'Specialty coffee batch orders', {
      workspaceId: 'ws-demo',
      stage: 'prototype',
      designSystemSlug: 'claude',
    });
    const rawMid = await createNewProject('Beacon Board', 'Product sprint planning board', {
      workspaceId: 'ws-demo',
      stage: 'sketch',
      designSystemSlug: 'vercel',
    });
    const rawNew = await createNewProject('Cinder Journal', 'Independent editorial reader', {
      workspaceId: 'ws-demo',
      stage: 'idea',
      designSystemSlug: 'claude',
    });

    const tOld = '2026-12-01T08:00:00.000Z';
    const tMid = '2026-12-06T12:00:00.000Z';
    const tNew = '2026-12-11T16:00:00.000Z';

    await saveProject(
      {
        ...rawOld,
        files: {
          'index.html': '<!doctype html><html><body><h1>Home</h1></body></html>',
          'pricing.html': '<!doctype html><html><body><h1>Pricing</h1></body></html>',
        },
        updatedAt: tOld,
      },
      { preserveUpdatedAt: true }
    );
    await saveProject({ ...rawMid, updatedAt: tMid }, { preserveUpdatedAt: true });
    await saveProject({ ...rawNew, updatedAt: tNew }, { preserveUpdatedAt: true });
    await flushPendingProjectStoreWrites(tmpDir);

    // 1. Default listing across all repository & API endpoints returns updatedAt DESC ([New, Mid, Old])
    assert.deepEqual(
      (await listProjects('ws-demo')).map((p) => p.id),
      [rawNew.id, rawMid.id, rawOld.id]
    );
    assert.deepEqual(
      (await listProjectSummaries('ws-demo')).map((p) => p.id),
      [rawNew.id, rawMid.id, rawOld.id]
    );
    assert.deepEqual(
      (await listProjectsForCards('ws-demo')).map((p) => p.id),
      [rawNew.id, rawMid.id, rawOld.id]
    );
    const apiListRes1 = await projectsGet(
      new Request('http://localhost/api/projects?lite=1&summary=1')
    );
    const apiListJson1 = (await apiListRes1.json()) as { projects: ProjectRecord[] };
    assert.deepEqual(
      apiListJson1.projects.map((p) => p.id),
      [rawNew.id, rawMid.id, rawOld.id]
    );

    // 2. Pure read (GET /api/projects/[id]) and pure view-tab switching (activeStage / activeScreenFilePath)
    //    persist the viewed stage/screen WITHOUT overwriting updatedAt!
    const getOldRes = await projectByIdGet(
      new Request(`http://localhost/api/projects/${rawOld.id}?lite=1`),
      { params: Promise.resolve({ id: rawOld.id }) }
    );
    assert.equal(getOldRes.status, 200);

    const viewSwitchRes = await projectByIdPut(
      new Request(`http://localhost/api/projects/${rawOld.id}?compact=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activeStage: 'sketch',
          activeScreenFilePath: 'pricing.html',
          collabClientId: 'cli-viewer-nav',
          clientPatchSeq: 1,
        }),
      }),
      { params: Promise.resolve({ id: rawOld.id }) }
    );
    assert.equal(viewSwitchRes.status, 200);
    const viewSwitchJson = (await viewSwitchRes.json()) as { ok: boolean; updatedAt: string };
    assert.equal(
      viewSwitchJson.updatedAt,
      tOld,
      'pure stage/screen tab navigation must preserve historical updatedAt'
    );
    await flushPendingProjectStoreWrites(tmpDir);

    const oldAfterNav = await getProjectById(rawOld.id, 'ws-demo');
    assert.ok(oldAfterNav);
    assert.equal(oldAfterNav.activeStage, 'sketch');
    assert.equal(oldAfterNav.activeScreenFilePath, 'pricing.html');
    assert.equal(oldAfterNav.updatedAt, tOld);

    // Repeated identical view-navigation PUT is a zero-write no-op
    const flushesBeforeNoop = getProjectStoreWriteStats(tmpDir).diskFlushCount;
    const noopNavRes = await projectByIdPut(
      new Request(`http://localhost/api/projects/${rawOld.id}?compact=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activeStage: 'sketch',
          activeScreenFilePath: 'pricing.html',
          collabClientId: 'cli-viewer-nav',
          clientPatchSeq: 2,
        }),
      }),
      { params: Promise.resolve({ id: rawOld.id }) }
    );
    assert.equal(noopNavRes.status, 200);
    await flushPendingProjectStoreWrites(tmpDir);
    assert.equal(getProjectStoreWriteStats(tmpDir).diskFlushCount, flushesBeforeNoop);

    // List order remains [New, Mid, Old] after merely opening & switching tabs on Old
    assert.deepEqual(
      (await listProjects('ws-demo')).map((p) => p.id),
      [rawNew.id, rawMid.id, rawOld.id]
    );

    // 3. Coalesced beforeunload patch combining view switch + real content edit DOES bump updatedAt & promote Old to #1!
    const navPatch = computeProjectPatch(oldAfterNav, {
      ...oldAfterNav,
      activeStage: 'prototype',
    });
    const briefEditPatch = computeProjectPatch(
      { ...oldAfterNav, activeStage: 'prototype' },
      {
        ...oldAfterNav,
        activeStage: 'prototype',
        productGraph: {
          ...oldAfterNav.productGraph,
          brief: 'Updated specialty coffee batch orders with roast schedule',
        },
      }
    );
    const coalesced = coalesceProjectPatchPayloads([
      { ...navPatch, clientPatchSeq: 3 },
      { ...briefEditPatch, clientPatchSeq: 4 },
    ]);
    assert.equal(isViewNavigationOnlyProjectPatch(coalesced), false);

    const editRes = await projectByIdPut(
      new Request(`http://localhost/api/projects/${rawOld.id}?compact=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(coalesced),
      }),
      { params: Promise.resolve({ id: rawOld.id }) }
    );
    assert.equal(editRes.status, 200);
    const editJson = (await editRes.json()) as { updatedAt: string };
    assert.ok(Date.parse(editJson.updatedAt) > Date.parse(tNew));

    assert.deepEqual(
      (await listProjects('ws-demo')).map((p) => p.id),
      [rawOld.id, rawNew.id, rawMid.id],
      'editing Old promotes it to #1 in updatedAt DESC ordering'
    );

    // 4. Adding a canvas review comment on Mid bumps Mid.updatedAt and promotes Mid to #1!
    await new Promise((r) => setTimeout(r, 5));
    const commentRes = await commentsPost(
      new Request(`http://localhost/api/projects/${rawMid.id}/comments?compact=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: 'index.html',
          elementId: 'hero-title',
          elementLabel: 'Header',
          xPct: 30,
          yPct: 20,
          body: 'Tighten card spacing on tablet.',
        }),
      }),
      { params: Promise.resolve({ id: rawMid.id }) }
    );
    assert.equal(commentRes.status, 201);
    const commentJson = (await commentRes.json()) as { updatedAt: string };
    assert.ok(Date.parse(commentJson.updatedAt) > Date.parse(editJson.updatedAt));

    assert.deepEqual(
      (await listProjectSummaries('ws-demo')).map((p) => p.id),
      [rawMid.id, rawOld.id, rawNew.id]
    );
  });
});

test('EntryHomeView renders latest modified time, sorting controls, default updatedAt DESC ordering, and bilingual zero-CJK output across Home & All Projects', async () => {
  const catalog = makeTestCatalog();
  const makeCardProj = (
    id: string,
    name: string,
    updatedAt: string,
    dsSlug = 'vercel'
  ): ProjectRecord => ({
    id,
    workspaceId: 'ws-demo',
    name,
    slug: id,
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: `share-${id}-token`,
    shareEnabled: false,
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: `Focused product brief for ${name}`,
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: dsSlug,
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [{ id: 's1', code: '01', title: 'Home', route: '/index', filePath: 'index.html', purpose: 'Main view' }],
    },
    files: { 'index.html': '<!doctype html><html><body><h1>Main</h1></body></html>' },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt,
  });

  // Intentionally pass projects out of chronological order to verify EntryHomeView sorts by updatedAt DESC
  const unsortedProjects = [
    makeCardProj('p-mid', 'Beacon Sprint Board', '2026-12-05T10:00:00.000Z', 'vercel'),
    makeCardProj('p-old', 'Alpha Coffee Dispatch', '2026-12-01T09:00:00.000Z', 'claude'),
    makeCardProj('p-new', 'Cinder Editorial Reader', '2026-12-14T18:30:00.000Z', 'claude'),
  ];

  const baseProps = {
    railOpen: true,
    projects: unsortedProjects,
    catalog,
    tokensBySlug: { vercel: ':root{}', claude: ':root{}' },
    isLiveModel: true,
    modelLabel: 'claude-sonnet-4',
    creating: false,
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

  for (const section of ['home', 'projects'] as const) {
    const zhHtml = renderToStaticMarkup(
      React.createElement(EntryHomeView, { ...baseProps, section })
    );
    const enHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(EntryHomeView, { ...baseProps, section })
      )
    );

    // Default sort order in main grid puts newest modified first: Cinder -> Beacon -> Alpha
    const mainGridStartZh = zhHtml.indexOf('<main');
    const mainZh = zhHtml.slice(mainGridStartZh);
    const idxNew = mainZh.indexOf('Cinder Editorial Reader');
    const idxMid = mainZh.indexOf('Beacon Sprint Board');
    const idxOld = mainZh.indexOf('Alpha Coffee Dispatch');
    assert.ok(
      idxNew > 0 && idxMid > idxNew && idxOld > idxMid,
      `[${section}] cards must render sorted by updatedAt DESC (got indices ${idxNew}, ${idxMid}, ${idxOld})`
    );

    // Every card renders semantic <time data-project-updated-at="..."> with tabular-nums & exact tooltip
    for (const proj of unsortedProjects) {
      assert.ok(
        mainZh.includes(`data-project-updated-at="${proj.updatedAt}"`),
        `[${section} zh] card ${proj.id} must render data-project-updated-at`
      );
      assert.ok(
        enHtml.includes(`data-project-updated-at="${proj.updatedAt}"`),
        `[${section} en] card ${proj.id} must render data-project-updated-at`
      );
    }
    assert.match(mainZh, /tabular-nums/);
    assert.match(mainZh, /最新修改：/);
    assert.match(enHtml, /Last modified:/);

    // Sort selector is present on both Home ('home') and All Projects ('projects')
    assert.ok(
      zhHtml.includes(`data-hidesign-project-sort="${section}"`),
      `[${section} zh] must expose sort selector data-hidesign-project-sort="${section}"`
    );
    assert.ok(zhHtml.includes('最新修改'));
    assert.ok(zhHtml.includes('最早修改'));
    assert.ok(zhHtml.includes('名称排序'));
    assert.ok(enHtml.includes('Recently modified'));
    assert.ok(enHtml.includes('Oldest modified'));
    assert.ok(enHtml.includes('Name (A–Z)'));

    // Zero leaked CJK in English mode (strip srcDoc attribute payload)
    const cleanedEn = enHtml.replace(/\ssrcDoc="[^"]*"/gi, '');
    const leaked = CJK_RE.exec(cleanedEn);
    assert.equal(
      leaked,
      null,
      `[${section} en] leaked CJK "${leaked?.[0] || ''}" in English EntryHomeView output`
    );
  }

  // Controlled projectSort ('updated-asc' & 'name-asc') renders exact reversed / alphabetical card order
  for (const section of ['home', 'projects'] as const) {
    const ascHtml = renderToStaticMarkup(
      React.createElement(EntryHomeView, {
        ...baseProps,
        section,
        projectSort: 'updated-asc',
      })
    );
    const mainAsc = ascHtml.slice(ascHtml.indexOf('<main'));
    const ascOld = mainAsc.indexOf('Alpha Coffee Dispatch');
    const ascMid = mainAsc.indexOf('Beacon Sprint Board');
    const ascNew = mainAsc.indexOf('Cinder Editorial Reader');
    assert.ok(
      ascOld > 0 && ascMid > ascOld && ascNew > ascMid,
      `[${section}] controlled projectSort="updated-asc" must render oldest modified first`
    );

    const nameHtml = renderToStaticMarkup(
      React.createElement(EntryHomeView, {
        ...baseProps,
        section,
        projectSort: 'name-asc',
      })
    );
    const mainName = nameHtml.slice(nameHtml.indexOf('<main'));
    const nameAlpha = mainName.indexOf('Alpha Coffee Dispatch');
    const nameBeacon = mainName.indexOf('Beacon Sprint Board');
    const nameCinder = mainName.indexOf('Cinder Editorial Reader');
    assert.ok(
      nameAlpha > 0 && nameBeacon > nameAlpha && nameCinder > nameBeacon,
      `[${section}] controlled projectSort="name-asc" must render A–Z order`
    );
  }

  // Static scroll warm-pool & cross-timezone hydration contracts
  const homeSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/EntryHomeView.tsx'),
    'utf8'
  );
  assert.match(homeSrc, /prevProjectQuerySortRef/);
  assert.match(homeSrc, /resetBrowserThumbnailScrollState\(currentTop\)/);
  assert.match(homeSrc, /projectSort\?: ProjectSortOrder/);
  assert.match(homeSrc, /onChangeProjectSort\?: \(sort: ProjectSortOrder\) => void/);

  const appSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );
  assert.match(appSrc, /homeProjectSort/);
  assert.match(appSrc, /projectSort=\{homeProjectSort\}/);
  assert.match(appSrc, /if \(!useKeepalive \|\| !pageUnloadingRef\.current\)/);
  assert.match(appSrc, /refreshHomeProjectSummariesSilently/);
});

test('Review regressions: mergeAgentResultIntoLatestProject advances updatedAt across all 3 stages and coalesced sketchElementPatches + stage switch bump updatedAt', async () => {
  await withIsolatedDataDir(async (tmpDir) => {
    // Malformed non-array clearedProjectKeys must never masquerade as view-only
    assert.equal(
      isViewNavigationOnlyProjectPatch({
        activeStage: 'sketch',
        clearedProjectKeys: 'stageSync' as unknown as Array<'stageSync'>,
      }),
      false
    );

    const oldIso = '2026-12-01T08:00:00.000Z';
    const midIso = '2026-12-10T12:00:00.000Z';
    const agentDoneIso = '2026-12-17T18:00:00.000Z';

    const baseOld = await createNewProject('Legacy Archive', 'Initial archive brief', {
      workspaceId: 'ws-demo',
      stage: 'idea',
      designSystemSlug: 'claude',
    });
    const peerNewer = await createNewProject('Recent Dashboard', 'Recent dashboard brief', {
      workspaceId: 'ws-demo',
      stage: 'prototype',
      designSystemSlug: 'vercel',
    });

    const oldProj = await saveProject({ ...baseOld, updatedAt: oldIso }, { preserveUpdatedAt: true });
    const midProj = await saveProject(
      { ...peerNewer, updatedAt: midIso },
      { preserveUpdatedAt: true }
    );

    // 1. All 3 stage branches of mergeAgentResultIntoLatestProject propagate newer server agentResult.updatedAt
    for (const runStage of ['idea', 'sketch', 'prototype'] as const) {
      const serverDoneProj: ProjectRecord = {
        ...oldProj,
        ...(runStage === 'idea'
          ? {
              productGraph: {
                ...oldProj.productGraph,
                brief: 'AI refined brief',
              },
            }
          : runStage === 'sketch'
            ? {
                sketchSceneJson: JSON.stringify({
                  type: 'excalidraw',
                  version: 2,
                  elements: [{ id: 'rect-1', type: 'rectangle', x: 10, y: 20, width: 200, height: 120, version: 2, versionNonce: 101 }],
                  appState: {},
                  files: {},
                }),
              }
            : {
                files: {
                  'index.html': '<!doctype html><html><body><main><h1>AI Built</h1></main></body></html>',
                },
              }),
        updatedAt: agentDoneIso,
      };
      const mergedOnClient = mergeAgentResultIntoLatestProject(
        oldProj,
        serverDoneProj,
        runStage,
        oldProj
      );
      assert.equal(
        mergedOnClient.updatedAt,
        agentDoneIso,
        `[${runStage}] mergeAgentResultIntoLatestProject must advance client updatedAt to server commit timestamp`
      );
      const sortedAfterAgent = sortProjects([midProj, mergedOnClient], 'updated-desc', 'zh');
      assert.equal(
        sortedAfterAgent[0]?.id,
        oldProj.id,
        `[${runStage}] Agent completion must promote edited old project to #1 on Home/All Projects`
      );

      // Monotonic guard: if local state already has an even newer updatedAt than a stale mid-stream frame, never regress backwards
      const newerLocalIso = '2026-12-17T18:05:00.000Z';
      const monotonicMerged = mergeAgentResultIntoLatestProject(
        { ...mergedOnClient, updatedAt: newerLocalIso },
        serverDoneProj,
        runStage,
        oldProj
      );
      assert.equal(monotonicMerged.updatedAt, newerLocalIso);
    }

    // 2. Coalesced beforeunload keepalive replay combining Stage 2 sketchElementPatches + stage tab switch
    const coalescedSketchAndNav = coalesceProjectPatchPayloads([
      {
        sketchElementPatches: [
          {
            id: 'box-keepalive-1',
            type: 'rectangle',
            x: 40,
            y: 60,
            width: 320,
            height: 180,
            version: 3,
            versionNonce: 999,
            isDeleted: false,
          },
        ],
        clientPatchSeq: 10,
      },
      {
        activeStage: 'prototype',
        clientPatchSeq: 11,
      },
    ]);
    assert.equal(
      isViewNavigationOnlyProjectPatch(coalescedSketchAndNav),
      false,
      'coalesced sketchElementPatches + activeStage switch must NEVER be treated as view-only'
    );

    const putRes = await projectByIdPut(
      new Request(`http://localhost/api/projects/${oldProj.id}?compact=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(coalescedSketchAndNav),
      }),
      { params: Promise.resolve({ id: oldProj.id }) }
    );
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as { updatedAt: string };
    assert.ok(
      Date.parse(putJson.updatedAt) > Date.parse(midIso),
      'coalesced sketchElementPatches + stage switch PUT must bump updatedAt'
    );
    await flushPendingProjectStoreWrites(tmpDir);

    const reloadedOld = await getProjectById(oldProj.id, 'ws-demo');
    assert.equal(reloadedOld?.activeStage, 'prototype');
    assert.match(reloadedOld?.sketchSceneJson || '', /box-keepalive-1/);
    assert.deepEqual(
      (await listProjects('ws-demo')).map((p) => p.id),
      [oldProj.id, midProj.id]
    );
  });
});

test('mergeRefreshedProjectSummaries enforces updatedAt monotonicity against stale passive GETs and normalizeProjectRename rejects blank/no-op renames', () => {
  const makeSummaryProj = (
    id: string,
    name: string,
    updatedAt: string,
    activeStage: ProjectRecord['activeStage'] = 'prototype',
    listSummaryOnly = true
  ): ProjectRecord => ({
    id,
    workspaceId: 'ws-demo',
    name,
    slug: id,
    activeStage,
    activeScreenFilePath: 'index.html',
    shareSlug: `share-${id}`,
    shareEnabled: false,
    sketchSceneJson: '',
    productGraph: {
      brief: `Brief for ${name}`,
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [
        {
          id: 's1',
          code: '01',
          title: 'Home',
          route: '/index',
          filePath: 'index.html',
          purpose: 'Main',
        },
      ],
    },
    files: listSummaryOnly
      ? {}
      : { 'index.html': '<!doctype html><html><body><h1>Hydrated</h1></body></html>' },
    listSummaryOnly,
    screenCount: 1,
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt,
  });

  // 1. normalizeProjectRename unit edge cases
  assert.equal(normalizeProjectRename('Alpha Studio', ''), null);
  assert.equal(normalizeProjectRename('Alpha Studio', '    '), null);
  assert.equal(normalizeProjectRename('Alpha Studio', 'Alpha Studio'), null);
  assert.equal(normalizeProjectRename('Alpha Studio', '  Alpha Studio  '), null);
  assert.equal(normalizeProjectRename('alpha studio', 'Alpha Studio'), 'Alpha Studio');
  assert.equal(normalizeProjectRename('Alpha Studio', '  Alpha Studio v2  '), 'Alpha Studio v2');
  assert.equal(normalizeProjectRename(undefined, '  Fresh Name  '), 'Fresh Name');

  // 2. Late passive GET resolving AFTER a newer local mutation already settled (inFlight === 0, existingTs > serverTs):
  //    even when sp.name !== existing.name AND sp.activeStage !== existing.activeStage, existing MUST NOT regress!
  const settledRenamedSummary = makeSummaryProj(
    'p-1',
    'Alpha Renamed Locally',
    '2026-12-17T18:10:05.000Z',
    'prototype',
    true
  );
  const settledHydratedClosed = makeSummaryProj(
    'p-2',
    'Beta Edited Locally',
    '2026-12-17T18:10:03.000Z',
    'sketch',
    false
  );
  const staleServerList = [
    makeSummaryProj('p-1', 'Alpha Old Name', '2026-12-17T18:09:50.000Z', 'idea', true),
    makeSummaryProj('p-2', 'Beta Old Name', '2026-12-17T18:09:40.000Z', 'idea', true),
  ];
  const prevSettled = [settledRenamedSummary, settledHydratedClosed];
  const staleMerge = mergeRefreshedProjectSummaries(prevSettled, staleServerList, {
    inFlightPatchCountByProject: new Map(),
    openProjectIds: [],
  });
  assert.equal(
    staleMerge.projects,
    prevSettled,
    'Stale passive GET older than settled local state must return referentially identical prev without rolling back name/stage/updatedAt'
  );
  assert.equal(staleMerge.projects[0]?.name, 'Alpha Renamed Locally');
  assert.equal(staleMerge.projects[0]?.activeStage, 'prototype');
  assert.equal(staleMerge.projects[0]?.updatedAt, '2026-12-17T18:10:05.000Z');
  assert.equal(staleMerge.projects[1]?.listSummaryOnly, false);
  assert.deepEqual(staleMerge.staleOpenIdsToRefresh, []);

  // 3. Corrupt/empty server updatedAt never clobbers valid local updatedAt; corrupt local updatedAt heals from valid server updatedAt
  const corruptServerMerge = mergeRefreshedProjectSummaries(
    [settledRenamedSummary],
    [makeSummaryProj('p-1', 'Corrupt Server Snapshot', '', 'idea', true)]
  );
  assert.equal(corruptServerMerge.projects[0]?.name, 'Alpha Renamed Locally');
  assert.equal(corruptServerMerge.projects[0]?.updatedAt, '2026-12-17T18:10:05.000Z');

  const corruptLocal = makeSummaryProj('p-1', 'Corrupt Local', '', 'idea', true);
  const healedMerge = mergeRefreshedProjectSummaries(
    [corruptLocal],
    [makeSummaryProj('p-1', 'Valid Server', '2026-12-17T18:12:00.000Z', 'prototype', true)]
  );
  assert.equal(healedMerge.projects[0]?.name, 'Valid Server');
  assert.equal(healedMerge.projects[0]?.updatedAt, '2026-12-17T18:12:00.000Z');

  // 4. Genuine newer edit from Tab B (serverTs > existingTs) promotes summary card AND flags open hydrated tab for background refresh
  const openHydrated = makeSummaryProj(
    'p-open',
    'Open Tab Draft',
    '2026-12-17T18:00:00.000Z',
    'sketch',
    false
  );
  const tabBNewer = makeSummaryProj(
    'p-open',
    'Renamed In Tab B',
    '2026-12-17T18:15:00.000Z',
    'prototype',
    true
  );
  const newerServerMerge = mergeRefreshedProjectSummaries([openHydrated], [tabBNewer], {
    openProjectIds: ['p-open'],
  });
  assert.deepEqual(newerServerMerge.staleOpenIdsToRefresh, ['p-open']);
  assert.equal(newerServerMerge.projects[0]?.name, 'Renamed In Tab B');
  assert.equal(newerServerMerge.projects[0]?.updatedAt, '2026-12-17T18:15:00.000Z');
  assert.equal(
    newerServerMerge.projects[0]?.activeStage,
    'sketch',
    'Open hydrated tab keeps its own viewed activeStage while syncing newer updatedAt and name'
  );
  assert.ok(
    newerServerMerge.projects[0]?.files['index.html'],
    'Open hydrated tab keeps full files payload in memory until refreshActiveProject resolves'
  );

  // 5. Same-timestamp stage difference on an open hydrated tab does NOT churn object identity on repeated focus syncs
  const sameTsDiffStageServer = makeSummaryProj(
    'p-open',
    'Open Tab Draft',
    '2026-12-17T18:00:00.000Z',
    'prototype',
    true
  );
  const pinnedOpenNoChurn = mergeRefreshedProjectSummaries(
    [openHydrated],
    [sameTsDiffStageServer],
    { openProjectIds: ['p-open'] }
  );
  assert.equal(
    pinnedOpenNoChurn.projects[0],
    openHydrated,
    'Open hydrated tab viewing a different stage at identical updatedAt must not clone/re-render on passive focus sync'
  );

  // 6. Concurrent POST (duplicate/create) settling locally (inFlight === 0) while an earlier passive GET (started at seq=0)
  //    is still in flight: p-dup (added at seq=1) MUST stay preserved at index 0 with zero spurious array churn;
  //    and a later GET #2 (started at seq=1) where Tab B deleted p-dup MUST drop p-dup cleanly!
  const dupSettled = makeSummaryProj(
    'p-dup',
    'Alpha Copy',
    '2026-12-17T18:20:00.000Z',
    'prototype',
    false
  );
  const baseA = makeSummaryProj('p-a', 'Alpha', '2026-12-17T18:10:00.000Z', 'prototype', true);
  const baseB = makeSummaryProj('p-b', 'Beta', '2026-12-17T18:05:00.000Z', 'idea', true);
  const prevAfterLocalDup = [dupSettled, baseA, baseB];
  const addedSeqMap = new Map<string, number>([['p-dup', 1]]);

  const inFlightGetBeforePost = mergeRefreshedProjectSummaries(
    prevAfterLocalDup,
    [baseA, baseB],
    {
      inFlightPatchCountByProject: new Map(),
      requestStartMutationSeq: 0,
      locallyAddedAtSeqByProject: addedSeqMap,
    }
  );
  assert.equal(
    inFlightGetBeforePost.projects,
    prevAfterLocalDup,
    'Earlier passive GET lacking locally duplicated project must preserve p-dup at index 0 and return referentially identical prev'
  );

  // Earlier passive GET that ALSO carries a genuine Tab B edit on p-b preserves p-dup AND updates p-b
  const baseBEditedInTabB = makeSummaryProj(
    'p-b',
    'Beta Updated In Tab B',
    '2026-12-17T18:19:00.000Z',
    'sketch',
    true
  );
  const mixedDupAndRemoteEdit = mergeRefreshedProjectSummaries(
    prevAfterLocalDup,
    [baseBEditedInTabB, baseA],
    {
      inFlightPatchCountByProject: new Map(),
      requestStartMutationSeq: 0,
      locallyAddedAtSeqByProject: addedSeqMap,
    }
  );
  assert.deepEqual(
    mixedDupAndRemoteEdit.projects.map((p) => p.id),
    ['p-dup', 'p-b', 'p-a']
  );
  assert.equal(mixedDupAndRemoteEdit.projects[1]?.name, 'Beta Updated In Tab B');

  // Subsequent GET #2 started AFTER duplicate committed (requestStartMutationSeq: 1) reflects Tab B remote deletion of p-dup
  const subsequentGetAfterRemoteDelete = mergeRefreshedProjectSummaries(
    prevAfterLocalDup,
    [baseA, baseB],
    {
      inFlightPatchCountByProject: new Map(),
      requestStartMutationSeq: 1,
      locallyAddedAtSeqByProject: addedSeqMap,
    }
  );
  assert.deepEqual(
    subsequentGetAfterRemoteDelete.projects.map((p) => p.id),
    ['p-a', 'p-b'],
    'Subsequent passive GET started after POST committed must reflect genuine remote deletion of p-dup'
  );

  // 7. Concurrent local DELETE settling (deletedSeq=2) while an earlier passive GET (started at seq=0) still includes p-b:
  //    MUST NOT resurrect locally deleted p-b!
  const deletedSeqMap = new Map<string, number>([['p-b', 2]]);
  const prevAfterLocalDelete = [baseA];
  const staleGetWithDeleted = mergeRefreshedProjectSummaries(
    prevAfterLocalDelete,
    [baseA, baseB],
    {
      requestStartMutationSeq: 0,
      locallyDeletedAtSeqByProject: deletedSeqMap,
    }
  );
  assert.equal(
    staleGetWithDeleted.projects,
    prevAfterLocalDelete,
    'Earlier passive GET must never resurrect a project deleted locally while the GET was in flight'
  );

  // 8. Closed hydrated project with multi-page files & messages receiving a same-updatedAt stage change (!serverIsNewer)
  //    updates scalar summary metadata without degrading listSummaryOnly=false or wiping hydrated files/messages
  const closedHydratedMultiPage: ProjectRecord = {
    ...makeSummaryProj('p-closed-hyd', 'Closed Multi-Page', '2026-12-17T18:00:00.000Z', 'idea', false),
    files: {
      'index.html': '<!doctype html><html><body>Home</body></html>',
      'pricing.html': '<!doctype html><html><body>Pricing</body></html>',
    },
    messages: [
      {
        id: 'm-1',
        role: 'assistant',
        stage: 'prototype',
        content: 'Keep hydrated messages intact',
        createdAt: '2026-12-17T17:59:00.000Z',
      },
    ],
  };
  const closedSameTsNewStage = makeSummaryProj(
    'p-closed-hyd',
    'Closed Multi-Page',
    '2026-12-17T18:00:00.000Z',
    'sketch',
    true
  );
  const closedHydratedPreserved = mergeRefreshedProjectSummaries(
    [closedHydratedMultiPage],
    [closedSameTsNewStage],
    { openProjectIds: [] }
  );
  assert.equal(closedHydratedPreserved.projects[0]?.activeStage, 'sketch');
  assert.equal(closedHydratedPreserved.projects[0]?.listSummaryOnly, false);
  assert.ok(closedHydratedPreserved.projects[0]?.files['pricing.html']);
  assert.equal(closedHydratedPreserved.projects[0]?.messages.length, 1);
});

test('Live-mounted EntryHomeView refreshes nowMs on projects mutations, window focus, and visible visibilitychange (preventing stale >60s calendar-date fallback) and skips no-op inline renames', async () => {
  const { createRoot } = await import('react-dom/client');
  const { flushSync } = await import('react-dom');
  const act: typeof React.act = (React as any).act || (await import('react-dom/test-utils')).act;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  class LiveDomText {
    nodeType = 3;
    nodeName = '#text';
    ownerDocument: any;
    parentNode: any = null;
    _data: string;
    constructor(doc: any, text: string) {
      this.ownerDocument = doc;
      this._data = text;
    }
    get nodeValue() {
      return this._data;
    }
    set nodeValue(v: string) {
      this._data = String(v);
    }
    get textContent() {
      return this._data;
    }
    set textContent(v: string) {
      this._data = String(v);
    }
  }

  class LiveDomElement {
    nodeType = 1;
    tagName: string;
    namespaceURI = 'http://www.w3.org/1999/xhtml';
    ownerDocument: any;
    parentNode: any = null;
    childNodes: any[] = [];
    attrs = new Map<string, string>();
    style: Record<string, any> = {};
    listeners = new Map<string, Array<{ fn: (e: any) => void; capture: boolean }>>();
    _value = '';
    type = '';
    scrollTop = 0;

    constructor(doc: any, tag: string) {
      this.ownerDocument = doc;
      this.tagName = tag.toUpperCase();
    }
    get nodeName() {
      return this.tagName;
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get children(): LiveDomElement[] {
      return this.childNodes.filter((n): n is LiveDomElement => n.nodeType === 1);
    }
    get options(): LiveDomElement[] {
      return this.findAll((c) => c.tagName === 'OPTION');
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 && i < this.parentNode.childNodes.length - 1
        ? this.parentNode.childNodes[i + 1]
        : null;
    }
    get value() {
      return this._value;
    }
    set value(v: string) {
      this._value = String(v ?? '');
    }
    get textContent(): string {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v: string) {
      this.childNodes = v ? [this.appendChild(new LiveDomText(this.ownerDocument, v))] : [];
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    blur() {
      if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    }
    appendChild(child: any) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: any, ref: any) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const i = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (i >= 0) this.childNodes.splice(i, 0, child);
      else this.childNodes.push(child);
      return child;
    }
    removeChild(child: any) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) {
        this.childNodes.splice(i, 1);
        child.parentNode = null;
      }
      return child;
    }
    setAttribute(k: string, v: string) {
      const sv = String(v);
      this.attrs.set(k, sv);
      if (k === 'type') this.type = sv;
      if (k === 'value') this._value = sv;
    }
    setAttributeNS(_ns: string | null, k: string, v: string) {
      this.setAttribute(k, v);
    }
    getAttribute(k: string) {
      return this.attrs.has(k) ? this.attrs.get(k)! : null;
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    hasAttribute(k: string) {
      return this.attrs.has(k);
    }
    contains(other: any): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    addEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = this.listeners.get(type) || [];
      arr.push({ fn, capture });
      this.listeners.set(type, arr);
    }
    removeEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = this.listeners.get(type) || [];
      const idx = arr.findIndex((x) => x.fn === fn && x.capture === capture);
      if (idx >= 0) arr.splice(idx, 1);
    }
    findAll(pred: (el: LiveDomElement) => boolean): LiveDomElement[] {
      const out: LiveDomElement[] = [];
      const walk = (n: LiveDomElement) => {
        for (const c of n.children) {
          if (pred(c)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  const prevWin = (globalThis as any).window;
  const prevDoc = (globalThis as any).document;
  const prevHTMLElement = (globalThis as any).HTMLElement;
  const prevHTMLInputElement = (globalThis as any).HTMLInputElement;
  const prevHTMLTextAreaElement = (globalThis as any).HTMLTextAreaElement;
  const realDateNow = Date.now;

  const winListeners = new Map<string, Array<{ fn: (e: any) => void; capture: boolean }>>();
  const docListeners = new Map<string, Array<{ fn: (e: any) => void; capture: boolean }>>();
  const doc: any = {
    nodeType: 9,
    nodeName: '#document',
    visibilityState: 'visible',
    activeElement: null as any,
    defaultView: null as any,
    createElement(tag: string) {
      return new LiveDomElement(doc, tag);
    },
    createElementNS(_ns: string, tag: string) {
      return new LiveDomElement(doc, tag);
    },
    createTextNode(text: string) {
      return new LiveDomText(doc, text);
    },
    addEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = docListeners.get(type) || [];
      arr.push({ fn, capture });
      docListeners.set(type, arr);
    },
    removeEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = docListeners.get(type) || [];
      const idx = arr.findIndex((x) => x.fn === fn && x.capture === capture);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchDocument(type: string) {
      for (const entry of [...(docListeners.get(type) || [])]) {
        entry.fn({ type });
      }
    },
  };
  doc.documentElement = new LiveDomElement(doc, 'html');
  doc.body = new LiveDomElement(doc, 'body');
  doc.documentElement.appendChild(doc.body);

  const win: any = {
    document: doc,
    innerWidth: 1280,
    navigator: { userAgent: 'node' },
    HTMLElement: LiveDomElement,
    HTMLIFrameElement: class DummyIframe {},
    HTMLInputElement: LiveDomElement,
    HTMLTextAreaElement: LiveDomElement,
    Event: class {
      type: string;
      constructor(t: string) {
        this.type = t;
      }
    },
    getComputedStyle: () => ({ overflowY: 'visible' }),
    addEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = winListeners.get(type) || [];
      arr.push({ fn, capture });
      winListeners.set(type, arr);
    },
    removeEventListener(type: string, fn: (e: any) => void, opts?: any) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const arr = winListeners.get(type) || [];
      const idx = arr.findIndex((x) => x.fn === fn && x.capture === capture);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchWindow(type: string) {
      for (const entry of [...(winListeners.get(type) || [])]) {
        entry.fn({ type });
      }
    },
  };
  doc.defaultView = win;

  (globalThis as any).window = win;
  (globalThis as any).document = doc;
  Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true });
  (globalThis as any).HTMLElement = LiveDomElement;
  (globalThis as any).HTMLInputElement = LiveDomElement;
  (globalThis as any).HTMLTextAreaElement = LiveDomElement;

  const findReactProps = (el: LiveDomElement): any => {
    const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
    return key ? (el as any)[key] : null;
  };

  let fakeNow = new Date(2026, 11, 17, 14, 0, 0, 0).getTime();
  Date.now = () => fakeNow;

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container as any);

  try {
    const catalog = makeTestCatalog();
    const renameCalls: Array<{ id: string; nextName: string }> = [];

    const makeProj = (id: string, name: string, updatedAtMs: number): ProjectRecord => ({
      id,
      workspaceId: 'ws-demo',
      name,
      slug: id,
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      shareSlug: `share-${id}`,
      shareEnabled: false,
      sketchSceneJson: '',
      productGraph: {
        brief: `Brief for ${name}`,
        activeTensionId: '',
        tensionCards: [],
        genuiSurfaces: [],
        designSystemSlug: 'claude',
        wireframeTemplateSlug: 'wireframe-sketch',
        prototypeTemplateSlug: 'web-prototype',
        tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
        screens: [
          {
            id: 's1',
            code: '01',
            title: 'Home',
            route: '/index',
            filePath: 'index.html',
            purpose: 'Main',
          },
        ],
      },
      files: { 'index.html': '<!doctype html><html><body><h1>Main</h1></body></html>' },
      versions: [],
      comments: [],
      critiques: [],
      messages: [],
      updatedAt: new Date(updatedAtMs).toISOString(),
    });

    const buildHomeTree = (projectsList: ProjectRecord[], locale: 'zh' | 'en' = 'zh') =>
      React.createElement(
        React.StrictMode,
        null,
        React.createElement(
          I18nProvider,
          { key: locale, initialLocale: locale },
          React.createElement(EntryHomeView, {
            railOpen: true,
            section: 'projects',
            projects: projectsList,
            catalog,
            tokensBySlug: { claude: ':root{}', vercel: ':root{}' },
            isLiveModel: true,
            modelLabel: 'claude-sonnet-4',
            creating: false,
            onChangeSection: () => {},
            onOpenProject: () => {},
            onRenameProject: async (id, nextName) => {
              renameCalls.push({ id, nextName });
            },
            onDuplicateProject: async () => {},
            onDeleteProject: async () => {},
            onCreateFromHero: async () => {},
            onPreviewDesignSystem: () => {},
            onOpenCreateDesignSystem: () => {},
            onOpenModelSettings: () => {},
          })
        )
      );

    const renderHome = async (projectsList: ProjectRecord[], locale: 'zh' | 'en' = 'zh') => {
      await act(async () => {
        root.render(buildHomeTree(projectsList, locale));
      });
    };

    // 0. Boot empty (projects = []), sit idle for 2 minutes, then populate with a brand-new project (ts = fakeNow):
    //    empty state registers zero focus/visibility listeners; populating refreshes nowMs & registers listeners!
    await renderHome([]);
    assert.equal(winListeners.get('focus')?.length || 0, 0);
    assert.equal(docListeners.get('visibilitychange')?.length || 0, 0);
    fakeNow += 120_000;

    const initialProjects = [
      makeProj('p-alpha', 'Alpha Studio', fakeNow - 10_000),
      makeProj('p-beta', 'Beta Console', fakeNow - 20_000),
    ];
    await renderHome(initialProjects);
    assert.equal(winListeners.get('focus')?.length, 1);
    assert.equal(docListeners.get('visibilitychange')?.length, 1);

    const getTimeLabels = () =>
      container.findAll((el: LiveDomElement) => el.tagName === 'TIME').map((el: LiveDomElement) => el.textContent);
    assert.deepEqual(getTimeLabels(), ['刚刚修改', '刚刚修改']);

    // 1. Simulate 3 minutes in a backgrounded/throttled tab (setInterval has NOT fired!) followed by
    //    projects updating with a freshly modified project (ts = fakeNow = T0 + 180_000 > T0 + 60_000).
    //    Use synchronous flushSync (pre-useEffect browser paint commit!) to verify there is ZERO 1-frame
    //    calendar-date flash ("修改于 12月17日 14:05") even before passive useEffects run!
    fakeNow += 180_000;
    const afterBackgroundMutation = [
      makeProj('p-alpha', 'Alpha Studio', fakeNow),
      initialProjects[1]!,
    ];
    let committedLabelsBeforePassiveEffects: string[] = [];
    await act(async () => {
      flushSync(() => {
        root.render(buildHomeTree(afterBackgroundMutation));
      });
      committedLabelsBeforePassiveEffects = getTimeLabels();
    });
    assert.deepEqual(
      committedLabelsBeforePassiveEffects,
      ['刚刚修改', '修改于 3 分钟前'],
      'Synchronous first DOM commit (before passive useEffects) must already use fresh nowMs without any 1-frame calendar-date flash'
    );
    assert.deepEqual(
      getTimeLabels(),
      ['刚刚修改', '修改于 3 分钟前'],
      'Updating projects after throttled background pause must refresh nowMs so fresh ts renders "刚刚修改" instead of calendar fallback'
    );

    // 2. Simulate 7 more minutes elapsed while tab is hidden -> hidden visibilitychange ignores refresh;
    //    visible visibilitychange immediately refreshes nowMs even with zero projects prop change!
    fakeNow += 7 * 60_000;
    doc.visibilityState = 'hidden';
    await act(async () => {
      doc.dispatchDocument('visibilitychange');
    });
    assert.equal(
      getTimeLabels()[0],
      '刚刚修改',
      'visibilitychange while document.visibilityState === "hidden" must not wastefully refresh nowMs'
    );

    doc.visibilityState = 'visible';
    await act(async () => {
      doc.dispatchDocument('visibilitychange');
    });
    assert.equal(
      getTimeLabels()[0],
      '修改于 7 分钟前',
      'visibilitychange when tab becomes visible must immediately advance stale relative timestamps'
    );

    // 3. Simulate laptop sleep/wake + window focus (+2 hours, zero projects prop change)
    fakeNow += 2 * 3600_000;
    await act(async () => {
      win.dispatchWindow('focus');
    });
    assert.equal(
      getTimeLabels()[0],
      '修改于 2 小时前',
      'window focus after laptop wake must immediately refresh nowMs'
    );

    // 3b. Simulate BFCache restore via window pageshow (+1 hour, zero projects prop change)
    fakeNow += 3600_000;
    await act(async () => {
      win.dispatchWindow('pageshow');
    });
    assert.equal(
      getTimeLabels()[0],
      '修改于 3 小时前',
      'window pageshow (BFCache restore) must immediately refresh nowMs'
    );

    // 4. Inline rename no-op guard: unchanged name, surrounding-whitespace unchanged name, and blank string skip onRenameProject!
    const clickRenameButtonForFirstCard = async () => {
      const renameBtn = container.findAll(
        (el: LiveDomElement) => el.tagName === 'BUTTON' && el.getAttribute('title') === '重命名'
      )[0];
      assert.ok(renameBtn, 'Expected inline rename button on ProjectGridCard');
      await act(async () => {
        findReactProps(renameBtn).onClick({ stopPropagation: () => {} });
      });
    };

    for (const noopDraft of ['Alpha Studio', '   Alpha Studio   ', '   ']) {
      await clickRenameButtonForFirstCard();
      const inputEl = container.findAll((el: LiveDomElement) => el.tagName === 'INPUT' && el.value === 'Alpha Studio')[0];
      assert.ok(inputEl, 'Expected inline rename input prefilled with current project name');
      await act(async () => {
        findReactProps(inputEl).onChange({ target: { value: noopDraft } });
      });
      const formEl = container.findAll((el: LiveDomElement) => el.tagName === 'FORM')[0];
      assert.ok(formEl, 'Expected inline rename form');
      await act(async () => {
        findReactProps(formEl).onSubmit({ preventDefault: () => {} });
      });
      assert.equal(
        renameCalls.length,
        0,
        `No-op or blank rename "${noopDraft}" must NOT invoke onRenameProject`
      );
      assert.equal(
        container.findAll((el: LiveDomElement) => el.tagName === 'FORM').length,
        0,
        'Submitting no-op rename must still exit inline rename mode cleanly'
      );
    }

    // Genuine rename trims whitespace and invokes onRenameProject once
    await clickRenameButtonForFirstCard();
    const inputForRealRename = container.findAll(
      (el: LiveDomElement) => el.tagName === 'INPUT' && el.value === 'Alpha Studio'
    )[0];
    assert.ok(inputForRealRename);
    await act(async () => {
      findReactProps(inputForRealRename).onChange({ target: { value: '  Alpha Studio Pro  ' } });
    });
    const formForRealRename = container.findAll((el: LiveDomElement) => el.tagName === 'FORM')[0];
    assert.ok(formForRealRename);
    await act(async () => {
      findReactProps(formForRealRename).onSubmit({ preventDefault: () => {} });
    });
    assert.deepEqual(renameCalls, [{ id: 'p-alpha', nextName: 'Alpha Studio Pro' }]);

    // 5. English mode parity after another >60s throttled pause + fresh project mutation ("Updated just now", zero CJK)
    fakeNow += 150_000;
    await renderHome(
      [makeProj('p-alpha', 'Alpha Studio Pro', fakeNow), initialProjects[1]!],
      'en'
    );
    assert.equal(getTimeLabels()[0], 'Updated just now');
    assert.equal(CJK_RE.test(getTimeLabels()[0] || ''), false);

    // Source wiring contracts on OpenDesignApp.tsx for monotonicity helper, structural POST/DELETE race guards, & no-op rename toast guard
    const appSrc = await fs.readFile(
      path.resolve(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'),
      'utf8'
    );
    assert.match(appSrc, /mergeRefreshedProjectSummaries\(prev,\s*serverList/);
    assert.match(appSrc, /requestStartMutationSeq:\s*structSeqAtStart/);
    assert.match(appSrc, /locallyAddedAtSeqByProject:\s*locallyAddedAtSeqByProjectRef\.current/);
    assert.match(appSrc, /locallyDeletedAtSeqByProject:\s*locallyDeletedAtSeqByProjectRef\.current/);
    assert.match(appSrc, /refreshSeq !== homeSummaryRefreshSeqRef\.current/);
    assert.match(appSrc, /normalizeProjectRename\(existing\?\.name,\s*nextName\)/);
    assert.match(appSrc, /if \(ok && didRename\) notify\(/);

    await act(async () => {
      root.unmount();
    });
    assert.equal(
      winListeners.get('focus')?.length || 0,
      0,
      'Unmounting EntryHomeView must detach window focus listener cleanly'
    );
    assert.equal(
      winListeners.get('pageshow')?.length || 0,
      0,
      'Unmounting EntryHomeView must detach window pageshow listener cleanly'
    );
    assert.equal(
      docListeners.get('visibilitychange')?.length || 0,
      0,
      'Unmounting EntryHomeView must detach document visibilitychange listener cleanly'
    );
  } finally {
    Date.now = realDateNow;
    (globalThis as any).window = prevWin;
    (globalThis as any).document = prevDoc;
    (globalThis as any).HTMLElement = prevHTMLElement;
    (globalThis as any).HTMLInputElement = prevHTMLInputElement;
    (globalThis as any).HTMLTextAreaElement = prevHTMLTextAreaElement;
  }
});

function findPostgresBinaries(): { initdb: string; pgCtl: string } | null {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return null;
  }
  const candidateDirs = [
    process.env.PG_BIN_DIR,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/opt/homebrew/opt/postgresql@17/bin',
    '/opt/homebrew/opt/postgresql@16/bin',
    '/opt/homebrew/opt/postgresql@15/bin',
  ].filter(Boolean) as string[];
  for (const dir of candidateDirs) {
    const initdb = path.join(dir, 'initdb');
    const pgCtl = path.join(dir, 'pg_ctl');
    if (fsSync.existsSync(initdb) && fsSync.existsSync(pgCtl)) {
      return { initdb, pgCtl };
    }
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
        srv.close(() => reject(new Error('Failed to allocate port')));
      }
    });
  });
}

const PG_BINS = findPostgresBinaries();

test(
  'Live ephemeral PostgreSQL parity: listProjects orders by updatedAt DESC, view-only PUT preserves updatedAt, and real edits promote project to #1',
  {
    skip: !PG_BINS || process.env.SKIP_PG_E2E === '1',
  },
  async () => {
    assert.ok(PG_BINS);
    const pgRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-pg-sort-'));
    const pgDataDir = path.join(pgRoot, 'data');
    const pgSockDir = path.join(pgRoot, 'sock');
    const pgLogFile = path.join(pgRoot, 'postgres.log');
    await fs.mkdir(pgSockDir, { recursive: true });
    const pgPort = await getFreePort();
    let pgStarted = false;

    const prevDbUrl = process.env.DATABASE_URL;
    const prevDataDir = process.env.HIDESIGN_DATA_DIR;
    const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-pg-sort-data-'));

    try {
      execFileSync(
        PG_BINS.initdb,
        ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--no-locale', '--encoding=UTF8'],
        { stdio: 'pipe' }
      );
      execFileSync(
        PG_BINS.pgCtl,
        [
          '-D',
          pgDataDir,
          '-l',
          pgLogFile,
          '-o',
          `-F -p ${pgPort} -k ${pgSockDir} -h 127.0.0.1`,
          '-w',
          'start',
        ],
        { stdio: 'pipe' }
      );
      pgStarted = true;

      const dbUrl = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;
      execFileSync(process.execPath, [path.join(process.cwd(), 'scripts/db-migrate.mjs')], {
        env: { ...process.env, DATABASE_URL: dbUrl },
        stdio: 'pipe',
      });

      await closePgDb().catch(() => undefined);
      process.env.DATABASE_URL = dbUrl;
      process.env.HIDESIGN_DATA_DIR = tmpDataDir;
      process.env.HIDESIGN_AUTH_MODE = 'none';
      assert.ok(getPgDb(), 'Expected active PostgreSQL connection');

      const p1 = await createNewProject('PG Project Old', 'Old brief', { workspaceId: 'ws-demo' });
      const p2 = await createNewProject('PG Project New', 'New brief', { workspaceId: 'ws-demo' });

      const t1 = '2026-12-01T10:00:00.000Z';
      const t2 = '2026-12-10T10:00:00.000Z';
      await saveProject({ ...p1, updatedAt: t1 }, { preserveUpdatedAt: true });
      await saveProject({ ...p2, updatedAt: t2 }, { preserveUpdatedAt: true });

      assert.deepEqual(
        (await listProjects('ws-demo')).map((p) => p.id),
        [p2.id, p1.id]
      );

      // View-only PUT persists activeStage in PG while preserving updated_at
      const viewPut = await projectByIdPut(
        new Request(`http://localhost/api/projects/${p1.id}?compact=1`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ activeStage: 'sketch' }),
        }),
        { params: Promise.resolve({ id: p1.id }) }
      );
      assert.equal(viewPut.status, 200);
      const p1AfterView = await getProjectById(p1.id, 'ws-demo');
      assert.equal(p1AfterView?.activeStage, 'sketch');
      assert.equal(p1AfterView?.updatedAt, t1);
      assert.deepEqual(
        (await listProjects('ws-demo')).map((p) => p.id),
        [p2.id, p1.id]
      );

      // Real rename PUT bumps updated_at in PG and promotes p1 to #1
      const renamePut = await projectByIdPut(
        new Request(`http://localhost/api/projects/${p1.id}?compact=1`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'PG Project Old (Edited)' }),
        }),
        { params: Promise.resolve({ id: p1.id }) }
      );
      assert.equal(renamePut.status, 200);
      assert.deepEqual(
        (await listProjects('ws-demo')).map((p) => p.id),
        [p1.id, p2.id]
      );
    } finally {
      await flushPendingProjectStoreWrites(tmpDataDir).catch(() => undefined);
      await closePgDb().catch(() => undefined);
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
      else process.env.HIDESIGN_DATA_DIR = prevDataDir;
      if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
      else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
      if (pgStarted) {
        try {
          execFileSync(PG_BINS.pgCtl, ['-D', pgDataDir, '-m', 'immediate', '-w', 'stop'], {
            stdio: 'pipe',
          });
        } catch {
          // ignore
        }
      }
      await fs.rm(pgRoot, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
);

function findChromeBinaryForHomeSync(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    try {
      fsSync.accessSync(p, fsSync.constants.X_OK);
      return p;
    } catch {
      // continue
    }
  }
  return null;
}

class HomeSyncCdpSession {
  private ws: WebSocket;
  private seq = 0;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result || {});
      }
    };
    const rejectAll = (reason: string) => {
      for (const [, entry] of this.pending) entry.reject(new Error(reason));
      this.pending.clear();
    };
    ws.onclose = () => rejectAll('CDP WebSocket closed');
    ws.onerror = () => rejectAll('CDP WebSocket error');
  }

  static async connect(wsUrl: string): Promise<HomeSyncCdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 5000);
      timer.unref?.();
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket open failed'));
      };
    });
    return new HomeSyncCdpSession(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout on ${method}`));
      }, 10_000);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: unknown;
    };
    if (res.exceptionDetails) {
      throw new Error(`CDP evaluation failed: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

test(
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1): OpenDesignApp no-op vs real inline rename toast, concurrent duplicate POST vs in-flight focus summary GET race, and multi-tab visibility/throttled-clock transition',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinaryForHomeSync();
    assert.ok(chromeBin, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fsSync.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-chrome-homesync-'));
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-chrome-profile-'));
    const nextPort = await getFreePort();
    const cdpPort = await getFreePort();
    let nextProc: ChildProcess | null = null;
    let chromeProc: ChildProcess | null = null;
    let cdp: HomeSyncCdpSession | null = null;

    try {
      const baseMs = Date.now() - 25_000;
      const makeSeed = (id: string, name: string, updatedMs: number): ProjectRecord => ({
        id,
        workspaceId: 'ws-default',
        name,
        slug: id,
        activeStage: 'prototype',
        activeScreenFilePath: 'index.html',
        shareSlug: `share-${id}-token`,
        shareEnabled: false,
        sketchSceneJson: '',
        productGraph: {
          brief: `Brief for ${name}`,
          activeTensionId: '',
          tensionCards: [],
          genuiSurfaces: [],
          designSystemSlug: 'claude',
          wireframeTemplateSlug: 'wireframe-sketch',
          prototypeTemplateSlug: 'web-prototype',
          tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
          screens: [
            {
              id: 'scr-1',
              code: '01',
              title: '首页',
              route: '/index',
              filePath: 'index.html',
              purpose: '主界面',
            },
          ],
        },
        files: {
          'index.html': `<!doctype html><html><body><h1>${name}</h1></body></html>`,
        },
        versions: [],
        comments: [],
        critiques: [],
        messages: [],
        updatedAt: new Date(updatedMs).toISOString(),
      });

      const seedAlpha = makeSeed('proj-alpha', 'Alpha Studio', baseMs + 10_000);
      const seedBeta = makeSeed('proj-beta', 'Beta Console', baseMs);
      await fs.writeFile(
        path.join(tmpDataDir, 'projects.json'),
        JSON.stringify({ projects: [seedAlpha, seedBeta] }, null, 2)
      );

      const cleanEnv: Record<string, string | undefined> = {
        ...process.env,
        NODE_ENV: 'production',
        HIDESIGN_DATA_DIR: tmpDataDir,
        HIDESIGN_AUTH_MODE: 'none',
      };
      delete cleanEnv.DATABASE_URL;

      nextProc = spawn(
        process.execPath,
        ['server.mjs', '--prod', '--port', String(nextPort)],
        {
          cwd: path.join(process.cwd(), 'apps/web'),
          env: cleanEnv as NodeJS.ProcessEnv,
          stdio: 'ignore',
        }
      );

      let serverReady = false;
      for (let i = 0; i < 60; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            serverReady = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(serverReady, 'Isolated Next.js production server failed to start');

      chromeProc = spawn(chromeBin, [
        '--headless=new',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-proxy-server',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ]);

      let pageWs = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const hit = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (hit?.webSocketDebuggerUrl) {
            pageWs = hit.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(pageWs, 'Failed to attach to Headless Chrome CDP');

      cdp = await HomeSyncCdpSession.connect(pageWs);
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });

      // Wait until both project cards render AND React hydration completes on Home
      const bootOk = await cdp.evalJson<boolean>(`
        (async () => {
          const deadline = Date.now() + 12000;
          while (Date.now() < deadline) {
            const times = document.querySelectorAll('time[data-project-updated-at]');
            const hydrated = Boolean(window.__odEarlyHydrated);
            if (times.length >= 2 && hydrated) return true;
            await new Promise((r) => setTimeout(r, 80));
          }
          return false;
        })()
      `);
      assert.equal(bootOk, true, 'Expected seeded project cards with <time> timestamps to mount');

      // 1) Real OpenDesignApp inline rename: no-op rename sends 0 PUTs and shows 0 "已重命名为" toasts;
      //    genuine rename sends PUT and shows "已重命名为「Alpha Studio v2」" toast!
      const renameResult = await cdp.evalJson<{
        putCountAfterNoop: number;
        sawToastAfterNoop: boolean;
        putCountAfterReal: number;
        sawToastAfterReal: boolean;
        firstCardTitle: string;
      }>(`
        (async () => {
          let putCount = 0;
          const origFetch = window.fetch.bind(window);
          window.__origFetchForHomeTest = origFetch;
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url);
            if (init && init.method === 'PUT' && url.includes('/api/projects/')) {
              putCount += 1;
            }
            return origFetch(input, init);
          };

          const setNativeInputValue = (el, val) => {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
          };

          // Open inline rename on first card ("Alpha Studio") and submit whitespace-padded unchanged name
          const renameBtn1 = document.querySelector('button[title="重命名"]');
          renameBtn1.click();
          await new Promise((r) => setTimeout(r, 50));
          const input1 = document.querySelector('main form input:not([type="file"])');
          setNativeInputValue(input1, '   Alpha Studio   ');
          input1.closest('form').querySelector('button[type="submit"]').click();
          await new Promise((r) => setTimeout(r, 180));
          const putCountAfterNoop = putCount;
          const sawToastAfterNoop = document.body.innerText.includes('已重命名为');

          // Now submit a real rename
          const renameBtn2 = document.querySelector('button[title="重命名"]');
          renameBtn2.click();
          await new Promise((r) => setTimeout(r, 50));
          const input2 = document.querySelector('main form input:not([type="file"])');
          setNativeInputValue(input2, '  Alpha Studio v2  ');
          input2.closest('form').querySelector('button[type="submit"]').click();

          let sawToastAfterReal = false;
          const deadline = Date.now() + 4000;
          while (Date.now() < deadline) {
            if (document.body.innerText.includes('已重命名为「Alpha Studio v2」')) {
              sawToastAfterReal = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 50));
          }
          const cardTitleEl = document.querySelector('main [title="Alpha Studio v2"]');
          return {
            putCountAfterNoop,
            sawToastAfterNoop,
            putCountAfterReal: putCount,
            sawToastAfterReal,
            firstCardTitle: cardTitleEl ? cardTitleEl.textContent : '',
          };
        })()
      `);
      assert.equal(renameResult.putCountAfterNoop, 0, 'No-op inline rename must send zero PUT requests');
      assert.equal(renameResult.sawToastAfterNoop, false, 'No-op inline rename must NOT show rename toast');
      assert.equal(renameResult.putCountAfterReal, 1, 'Genuine inline rename must send 1 PUT request');
      assert.equal(renameResult.sawToastAfterReal, true, 'Genuine inline rename must display toast in OpenDesignApp');
      assert.equal(renameResult.firstCardTitle, 'Alpha Studio v2');

      // 2) Attack concurrent POST /api/projects/[id]?lite=1 (action: 'duplicate') racing against an
      //    already-in-flight focus GET /api/projects?lite=1&summary=1 that captured the server snapshot BEFORE duplicate!
      const dupRaceResult = await cdp.evalJson<{
        cardCountAfterStaleGetSettled: number;
        hasDuplicatedCopyCard: boolean;
      }>(`
        (async () => {
          const origFetch = window.__origFetchForHomeTest;
          let releaseDelayedSummaryGet;
          const delayedGate = new Promise((r) => { releaseDelayedSummaryGet = r; });
          let interceptedFocusGet = false;
          let staleGetFinished = false;

          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url);
            if (!interceptedFocusGet && (!init || !init.method || init.method === 'GET') && url.includes('/api/projects?lite=1&summary=1')) {
              interceptedFocusGet = true;
              // Read server snapshot IMMEDIATELY (before POST duplicate hits server!)
              const earlyRes = await origFetch(input, init);
              const earlyBody = await earlyRes.text();
              await delayedGate;
              staleGetFinished = true;
              return new Response(earlyBody, {
                status: earlyRes.status,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            return origFetch(input, init);
          };

          // Wait >800ms throttle window, then fire focus (starts GET #1) + click Duplicate (POST settles before GET #1 returns!)
          await new Promise((r) => setTimeout(r, 900));
          window.dispatchEvent(new Event('focus'));
          await new Promise((r) => setTimeout(r, 60));

          const copyBtn = document.querySelector('button[title="复制项目"]');
          copyBtn.click();

          // Wait until duplicated card mounts in DOM (POST settled, inFlight === 0!)
          const postDeadline = Date.now() + 4000;
          while (Date.now() < postDeadline) {
            if (document.querySelectorAll('time[data-project-updated-at]').length >= 3) break;
            await new Promise((r) => setTimeout(r, 40));
          }

          // Now release the stale focus GET response (which only had 2 projects!)
          releaseDelayedSummaryGet();
          const getDeadline = Date.now() + 3000;
          while (!staleGetFinished && Date.now() < getDeadline) {
            await new Promise((r) => setTimeout(r, 30));
          }
          await new Promise((r) => setTimeout(r, 150));
          window.fetch = origFetch;

          const times = document.querySelectorAll('time[data-project-updated-at]');
          return {
            cardCountAfterStaleGetSettled: times.length,
            hasDuplicatedCopyCard: document.body.innerText.includes('副本'),
          };
        })()
      `);
      assert.equal(
        dupRaceResult.cardCountAfterStaleGetSettled,
        3,
        'Stale in-flight passive GET resolving after duplicate POST settled must NOT wipe out the newly duplicated card'
      );
      assert.equal(dupRaceResult.hasDuplicatedCopyCard, true);

      // 3) Simulate multi-tab Tab B edit + >60s throttled background pause (+180s) -> real visibilitychange in Chromium!
      //    proj-beta is edited in Tab B at T+180s while Tab A's nowMs was still at T0 (setInterval throttled in background).
      //    Without refreshing nowMs, diffMs = T0 - (T0+180s) = -180_000 < -60_000 would render a calendar date instead of "刚刚修改"!
      const tabBPut = await fetch(
        `http://127.0.0.1:${nextPort}/api/projects/${encodeURIComponent('proj-beta')}?compact=1&lite=1`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Beta Edited From Tab B' }),
        }
      );
      assert.equal(tabBPut.status, 200);

      const visibilityTransition = await cdp.evalJson<{
        topCardTitle: string;
        timeLabels: string[];
      }>(`
        (async () => {
          const origFetch = window.__origFetchForHomeTest;
          const origDateNow = Date.now.bind(Date);
          const jumpedNow = origDateNow() + 180000;
          const jumpedIso = new Date(jumpedNow).toISOString();

          // Stamp Tab B's summary response updatedAt to T+180s (matching the +180s clock jump when Tab A wakes up!)
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url);
            const res = await origFetch(input, init);
            if ((!init || !init.method || init.method === 'GET') && url.includes('/api/projects?lite=1&summary=1')) {
              const json = await res.json();
              if (Array.isArray(json.projects)) {
                for (const p of json.projects) {
                  if (p.id === 'proj-beta') p.updatedAt = jumpedIso;
                }
              }
              return new Response(JSON.stringify(json), {
                status: res.status,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            return res;
          };

          await new Promise((r) => setTimeout(r, 850));
          // Tab A wakes after 3 minutes in background: clock is now T+180s and document becomes visible
          Date.now = () => jumpedNow;
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => 'visible',
          });
          document.dispatchEvent(new Event('visibilitychange'));

          const deadline = origDateNow() + 4000;
          while (origDateNow() < deadline) {
            if (document.body.innerText.includes('Beta Edited From Tab B')) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          await new Promise((r) => setTimeout(r, 120));
          const cardTitles = Array.from(
            document.querySelectorAll('main [title="Beta Edited From Tab B"], main [title^="Alpha Studio"]')
          ).map((el) => el.getAttribute('title') || '');
          const labels = Array.from(document.querySelectorAll('main time[data-project-updated-at]')).map(
            (el) => el.textContent || ''
          );
          window.fetch = origFetch;
          Date.now = origDateNow;
          return {
            topCardTitle: cardTitles[0] || '',
            timeLabels: labels,
          };
        })()
      `);
      assert.equal(
        visibilityTransition.topCardTitle,
        'Beta Edited From Tab B',
        'Chromium visibilitychange -> visible must promote Tab B edited card to #1'
      );
      assert.equal(
        visibilityTransition.timeLabels[0],
        '刚刚修改',
        `Fresh Tab B edit after +180s background pause must render "刚刚修改" (never calendar date fallback), got: ${JSON.stringify(
          visibilityTransition.timeLabels
        )}`
      );
      assert.ok(
        visibilityTransition.timeLabels.slice(1).every((lbl) => /修改于\s*3\s*分钟前/.test(lbl)),
        `Older sibling cards must advance to "修改于 3 分钟前" on visibilitychange, got: ${JSON.stringify(
          visibilityTransition.timeLabels
        )}`
      );

      // 4) Switch UI to EN mode and click Duplicate ("Duplicate project") on the top English card:
      //    verify cloned project title uses "(Copy)" (zero leaked "(副本)" CJK!) and toast has zero CJK!
      const enDupResult = await cdp.evalJson<{
        cardTitles: string[];
        toastText: string;
      }>(`
        (async () => {
          const langBtn = document.querySelector('button[data-hidesign-lang-switcher="true"]');
          if (!langBtn) throw new Error('Missing data-hidesign-lang-switcher button');
          if (langBtn.getAttribute('data-active-locale') !== 'en') {
            langBtn.click();
          }
          const enDeadline = Date.now() + 3000;
          while (Date.now() < enDeadline) {
            if (document.documentElement.getAttribute('data-locale') === 'en') break;
            await new Promise((r) => setTimeout(r, 30));
          }
          await new Promise((r) => setTimeout(r, 80));

          const beforeCount = document.querySelectorAll('main time[data-project-updated-at]').length;
          const copyBtn = document.querySelector('button[title="Duplicate project"]');
          if (!copyBtn) throw new Error('Expected localized "Duplicate project" button in EN mode');
          copyBtn.click();

          const dupDeadline = Date.now() + 4000;
          while (Date.now() < dupDeadline) {
            if (document.querySelectorAll('main time[data-project-updated-at]').length > beforeCount) break;
            await new Promise((r) => setTimeout(r, 40));
          }
          await new Promise((r) => setTimeout(r, 100));

          const cardTitles = Array.from(
            document.querySelectorAll('main div[data-i18n-raw="true"][title]')
          ).map((el) => el.getAttribute('title') || '');
          const statusToast = document.querySelector('[role="status"]');
          return {
            cardTitles,
            toastText: statusToast ? (statusToast.textContent || '').trim() : '',
          };
        })()
      `);
      assert.ok(
        enDupResult.cardTitles.includes('Beta Edited From Tab B (Copy)'),
        `Duplicating in EN mode must append "(Copy)" instead of "(副本)", got: ${JSON.stringify(
          enDupResult.cardTitles
        )}`
      );
      assert.equal(
        enDupResult.cardTitles.some((t) => t.includes('Beta Edited From Tab B (副本)')),
        false,
        `Duplicating in EN mode must never produce "(副本)": ${JSON.stringify(enDupResult.cardTitles)}`
      );
      assert.equal(
        enDupResult.toastText,
        'Duplicated project "Beta Edited From Tab B (Copy)"',
        `Duplicate toast in EN mode must be idiomatic English with zero CJK: ${enDupResult.toastText}`
      );
      assert.equal(
        CJK_RE.test(enDupResult.toastText),
        false,
        `Duplicate toast in EN mode must contain zero CJK: ${enDupResult.toastText}`
      );

      // 5) Seed 42 prototype-stage cards (> MAX_WARM_THUMBNAIL_IFRAMES = 36), navigate to All Projects,
      //    sweep scroll from top -> bottom -> settle -> top, and verify warm-pool LRU cap & clean re-entry!
      const bulkProjects: ProjectRecord[] = [];
      for (let idx = 0; idx < 42; idx += 1) {
        const padded = String(idx + 1).padStart(2, '0');
        bulkProjects.push(
          makeSeed(`proj-bulk-${padded}`, `Studio Surface ${padded}`, baseMs + (50 - idx) * 1000)
        );
      }
      await fs.writeFile(
        path.join(tmpDataDir, 'projects.json'),
        JSON.stringify({ projects: bulkProjects }, null, 2)
      );
      // Force server store cache reload by touching mtime +1s
      const futureTime = new Date(Date.now() + 2000);
      await fs.utimes(path.join(tmpDataDir, 'projects.json'), futureTime, futureTime);

      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      const bulkScrollStats = await cdp.evalJson<{
        totalCards: number;
        mountedAtBottomIdle: number;
        mountedBackAtTopIdle: number;
        topCardHasIframe: boolean;
      }>(`
        (async () => {
          const bootDeadline = Date.now() + 12000;
          while (Date.now() < bootDeadline) {
            if (document.querySelectorAll('time[data-project-updated-at]').length >= 6) break;
            await new Promise((r) => setTimeout(r, 80));
          }
          // Switch to All Projects
          const allBtn = Array.from(document.querySelectorAll('aside nav button')).find((b) =>
            /项目|Projects/.test(b.textContent || '')
          );
          if (!allBtn) throw new Error('Missing All Projects nav button');
          allBtn.click();

          const allDeadline = Date.now() + 6000;
          while (Date.now() < allDeadline) {
            if (document.querySelectorAll('main time[data-project-updated-at]').length >= 42) break;
            await new Promise((r) => setTimeout(r, 60));
          }
          await new Promise((r) => setTimeout(r, 250));

          const scroller = document.querySelector('[data-hidesign-scroll-root="true"]');
          if (!scroller) throw new Error('Missing scroll root');

          // Continuous momentum sweep to the bottom of 42 prototype cards
          const maxScroll = Math.max(1200, scroller.scrollHeight - scroller.clientHeight);
          const steps = 12;
          for (let s = 1; s <= steps; s += 1) {
            scroller.scrollTop = Math.round((maxScroll * s) / steps);
            scroller.dispatchEvent(new Event('scroll'));
            await new Promise((r) => setTimeout(r, 24));
          }
          // Allow scrollIdleMs (180ms) + rAF drain + LRU eviction to settle
          await new Promise((r) => setTimeout(r, 420));
          const mountedAtBottomIdle = document.querySelectorAll('main iframe').length;

          // Sweep back to top (scrollTop = 0) and settle
          for (let s = steps - 1; s >= 0; s -= 1) {
            scroller.scrollTop = Math.round((maxScroll * s) / steps);
            scroller.dispatchEvent(new Event('scroll'));
            await new Promise((r) => setTimeout(r, 24));
          }
          await new Promise((r) => setTimeout(r, 450));
          const mountedBackAtTopIdle = document.querySelectorAll('main iframe').length;
          const firstCover = document.querySelector('main [data-hidesign-thumb-kind="prototype"]');
          const topCardHasIframe = Boolean(firstCover && firstCover.querySelector('iframe'));

          return {
            totalCards: document.querySelectorAll('main time[data-project-updated-at]').length,
            mountedAtBottomIdle,
            mountedBackAtTopIdle,
            topCardHasIframe,
          };
        })()
      `);
      assert.equal(bulkScrollStats.totalCards, 42);
      assert.ok(
        bulkScrollStats.mountedAtBottomIdle > 0 && bulkScrollStats.mountedAtBottomIdle <= 36,
        `Warm-pool LRU must cap mounted iframes at <= 36 across 42 prototype cards at bottom idle, got ${bulkScrollStats.mountedAtBottomIdle}`
      );
      assert.ok(
        bulkScrollStats.mountedBackAtTopIdle > 0 && bulkScrollStats.mountedBackAtTopIdle <= 36,
        `Warm-pool LRU must cap mounted iframes at <= 36 after returning to top, got ${bulkScrollStats.mountedBackAtTopIdle}`
      );
      assert.equal(
        bulkScrollStats.topCardHasIframe,
        true,
        'Evicted top card must cleanly re-mount its prototype iframe after scrolling back to top'
      );
    } finally {
      cdp?.close();
      if (chromeProc) {
        try {
          chromeProc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      if (nextProc) {
        try {
          nextProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
);

test('Audit fixes: bilingual EN duplicate "(Copy)", blank project brief parity, no-op share preservation, raw user-title tooltips, and collab/notification updatedAt sync', async () => {
  await withIsolatedDataDir(async () => {
    // 1. POST /api/projects blank fallback brief respects request locale (EN vs ZH)
    const blankEnRes = await projectsPost(
      new Request('http://127.0.0.1:3000/api/projects', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-hidesign-locale': 'en',
        },
        body: JSON.stringify({}),
      })
    );
    assert.equal(blankEnRes.status, 201);
    const blankEnJson = (await blankEnRes.json()) as { project: ProjectRecord };
    assert.equal(blankEnJson.project.productGraph.brief, 'New product design concept');
    assert.equal(CJK_RE.test(blankEnJson.project.name), false);
    assert.equal(CJK_RE.test(blankEnJson.project.productGraph.brief), false);

    const blankZhRes = await projectsPost(
      new Request('http://127.0.0.1:3000/api/projects', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-hidesign-locale': 'zh',
        },
        body: JSON.stringify({}),
      })
    );
    assert.equal(blankZhRes.status, 201);
    const blankZhJson = (await blankZhRes.json()) as { project: ProjectRecord };
    assert.equal(blankZhJson.project.productGraph.brief, '全新产品设计构想');

    // 2. duplicateProject & POST /api/projects/[id] (action: 'duplicate') append "(Copy)" in EN and "(副本)" in ZH
    const baseProj = await createNewProject('Fintech Console', 'Institutional risk analytics');
    const dupEnDirect = await duplicateProject(baseProj.id, baseProj.workspaceId, { locale: 'en' });
    assert.ok(dupEnDirect);
    assert.equal(dupEnDirect.name, 'Fintech Console (Copy)');
    assert.equal(CJK_RE.test(dupEnDirect.name), false);

    const dupRouteEnRes = await projectByIdPost(
      new Request(`http://127.0.0.1:3000/api/projects/${baseProj.id}?lite=1`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'hidesign_locale=en',
        },
        body: JSON.stringify({ action: 'duplicate' }),
      }),
      { params: Promise.resolve({ id: baseProj.id }) }
    );
    assert.equal(dupRouteEnRes.status, 201);
    const dupRouteEnJson = (await dupRouteEnRes.json()) as { project: ProjectRecord };
    assert.equal(dupRouteEnJson.project.name, 'Fintech Console (Copy)');
    const dupToastEn = translateUiText(`已复制项目「${dupRouteEnJson.project.name}」`, 'en');
    assert.equal(dupToastEn, 'Duplicated project "Fintech Console (Copy)"');
    assert.equal(CJK_RE.test(dupToastEn), false);

    const dupRouteZhRes = await projectByIdPost(
      new Request(`http://127.0.0.1:3000/api/projects/${baseProj.id}?lite=1`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'duplicate' }),
      }),
      { params: Promise.resolve({ id: baseProj.id }) }
    );
    assert.equal(dupRouteZhRes.status, 201);
    const dupRouteZhJson = (await dupRouteZhRes.json()) as { project: ProjectRecord };
    assert.equal(dupRouteZhJson.project.name, 'Fintech Console (副本)');

    // 3. updateProjectShareSettings preserves updatedAt on no-op and advances updatedAt on real toggle
    const pinnedShareTime = '2026-12-10T08:00:00.000Z';
    const seededShare = await saveProject(
      {
        ...baseProj,
        shareEnabled: false,
        updatedAt: pinnedShareTime,
      },
      { preserveUpdatedAt: true }
    );
    assert.equal(seededShare.updatedAt, pinnedShareTime);
    const noopShare = await updateProjectShareSettings(seededShare.id, seededShare.workspaceId, {
      shareEnabled: false,
      rotateSlug: false,
    });
    assert.ok(noopShare);
    assert.equal(
      noopShare.updatedAt,
      pinnedShareTime,
      'No-op updateProjectShareSettings must preserve existing updatedAt'
    );
    const toggledShare = await updateProjectShareSettings(seededShare.id, seededShare.workspaceId, {
      shareEnabled: true,
    });
    assert.ok(toggledShare);
    assert.equal(toggledShare.shareEnabled, true);
    assert.ok(
      parseProjectUpdatedAtMs(toggledShare.updatedAt) > parseProjectUpdatedAtMs(pinnedShareTime),
      'Genuine share enable must advance updatedAt'
    );

    // 4. EntryHomeView in EN mode preserves user-authored project names & custom DS names inside native `title` tooltips
    //    even when user names coincide with Chinese UI dictionary terms ("项目", "设计规范")
    const catalogWithCustomDs: AssetCatalog = {
      ...makeTestCatalog(),
      designSystems: [
        ...makeTestCatalog().designSystems,
        {
          id: 'custom-dict-collision',
          slug: 'custom-dict-collision',
          name: '设计规范',
          isCustom: true,
          category: '现代极简',
          description: 'Custom dictionary-collision design system.',
          swatch: { accent: '#111111', bg: '#ffffff', ink: '#111111' },
          files: ['DESIGN.md', 'tokens.css'],
        },
      ],
    };
    const collisionProj: ProjectRecord = {
      ...baseProj,
      id: 'proj-dict-collision',
      name: '项目',
      productGraph: {
        ...baseProj.productGraph,
        designSystemSlug: 'custom-dict-collision',
      },
      updatedAt: '2026-12-17T09:30:00.000Z',
    };
    const baseViewProps = {
      railOpen: true,
      projects: [collisionProj],
      catalog: catalogWithCustomDs,
      tokensBySlug: { 'custom-dict-collision': '' },
      isLiveModel: true,
      modelLabel: 'Claude Sonnet',
      creating: false,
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
    const homeCollisionEn = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(EntryHomeView, { ...baseViewProps, section: 'home' })
      )
    );
    const allCollisionEn = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(EntryHomeView, { ...baseViewProps, section: 'projects' })
      )
    );
    const dsCollisionEn = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(EntryHomeView, { ...baseViewProps, section: 'design-systems' })
      )
    );
    assert.ok(
      homeCollisionEn.includes('title="项目"'),
      'Home card tooltip must preserve user-authored project title "项目" verbatim in EN mode'
    );
    assert.ok(
      homeCollisionEn.includes('title="项目 · Last modified:'),
      'Sidebar recent project tooltip must preserve user-authored "项目" while localizing "Last modified:" in EN mode'
    );
    assert.equal(
      homeCollisionEn.includes('title="Projects · Last modified:'),
      false,
      'Sidebar recent project tooltip must never machine-translate user project title "项目" into "Projects"'
    );
    assert.ok(
      allCollisionEn.includes('title="项目"') && allCollisionEn.includes('title="设计规范"'),
      'All Projects card tooltips must preserve user-authored project name and custom DS name verbatim in EN mode'
    );
    assert.ok(
      dsCollisionEn.includes('title="设计规范"'),
      'Design Systems grid card tooltip must preserve custom DS name verbatim in EN mode'
    );

    // 5. Verify OpenDesignApp.tsx propagates monotonic updatedAt on both sketch-only collab sync and @mention notification click
    const appSrc = await fs.readFile(
      path.join(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'),
      'utf8'
    );
    const sketchSyncIdx = appSrc.indexOf('nextSketchJson === p.sketchSceneJson &&');
    assert.ok(sketchSyncIdx > 0);
    const sketchSyncSlice = appSrc.slice(sketchSyncIdx, sketchSyncIdx + 850);
    assert.ok(
      sketchSyncSlice.includes('return { ...p, updatedAt: effectiveIncomingUpdatedAt }'),
      'isSketchOnlySync early-exit branch must still advance updatedAt when peer sketch PUT settles after live sketch_ops'
    );
    const missingCommentIdx = appSrc.indexOf('} else if (missingComment) {');
    assert.ok(missingCommentIdx > 0);
    const missingCommentSlice = appSrc.slice(missingCommentIdx, missingCommentIdx + 1900);
    assert.ok(
      missingCommentSlice.includes('updatedAt?: string') &&
        missingCommentSlice.includes('updatedAt: freshUpdatedAt'),
      '@mention notification click (missingComment branch) must monotonically propagate updatedAt from GET /api/projects/[id]/comments'
    );
  });
});
