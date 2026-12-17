import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  parseProjectUpdatedAtMs,
  sortProjects,
  translateUiText,
  type AssetCatalog,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  closePgDb,
  createNewProject,
  flushPendingProjectStoreWrites,
  getPgDb,
  getProjectById,
  getProjectStoreWriteStats,
  listProjectSummaries,
  listProjects,
  listProjectsForCards,
  saveProject,
} from '../packages/db/src/index.ts';
import { GET as projectsGet } from '../apps/web/app/api/projects/route.ts';
import {
  GET as projectByIdGet,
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
