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
import postgres from 'postgres';
import {
  buildFallbackSpecPdfBuffer,
  renderProductSpecPdfBuffer,
} from '../packages/agent-core/src/index';
import {
  closePgDb,
  countTrashedProjects,
  createNewProject,
  emptyWorkspaceTrash,
  flushPendingProjectStoreWrites,
  getCustomDsRecord,
  getProjectById,
  getProjectByShareSlug,
  listProjectSummariesPage,
  purgeExpiredTrashedProjects,
  restoreTrashedProject,
  saveProject,
  softDeleteProject,
  updateProjectLifecycleMetadata,
  updateProjectShareSettings,
  upsertCustomDsRecord,
} from '../packages/db/src/index';
import {
  computeTrashDaysRemaining,
  getProjectLifecycleStatusLabel,
  isProjectTrashExpired,
  mergeRefreshedProjectSummaries,
  normalizeProjectFolder,
  normalizeProjectLifecycleStatus,
  normalizeProjectTags,
  registerEnglishExactCatalog,
  ZH_TO_EN_EXACT,
  type AssetCatalog,
  type ProjectRecord,
} from '../packages/shared/src/index';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import {
  buildHiDesignProjectArchiveJson,
  buildMergedProductSpecDocument,
  buildStructuredPrdMarkdown,
  parseHiDesignProjectArchive,
} from '../apps/web/src/lib/productSpecExporter';
import { GET as projectsGet } from '../apps/web/app/api/projects/route';
import {
  DELETE as projectByIdDelete,
  GET as projectByIdGet,
  POST as projectByIdPost,
  PUT as projectByIdPut,
} from '../apps/web/app/api/projects/[id]/route';
import { GET as projectExportGet } from '../apps/web/app/api/projects/[id]/export/route';
import { POST as projectImportPost } from '../apps/web/app/api/projects/import/route';
import {
  DELETE as projectsTrashDelete,
  GET as projectsTrashGet,
} from '../apps/web/app/api/projects/trash/route';
import { GET as publicShareGet } from '../apps/web/app/api/share/[slug]/route';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView';
import { ShareHandoffModal } from '../apps/web/src/components/StudioModals';

const ROOT = path.resolve(process.cwd());
const CJK_RE = /[\u4e00-\u9fff]/;

function assertZeroCjk(label: string, htmlOrText: string): void {
  const cleaned = htmlOrText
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

async function withIsolatedEnv(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<void>
): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p1b1-'));
  const saved = new Map<string, string | undefined>();
  const allKeys = new Set([
    'HIDESIGN_DATA_DIR',
    'HIDESIGN_AUTH_MODE',
    'DATABASE_URL',
    ...Object.keys(overrides),
  ]);
  for (const k of allKeys) saved.set(k, process.env[k]);
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  delete process.env.DATABASE_URL;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn(tmpDir);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    await closePgDb().catch(() => undefined);
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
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

function findPostgresBinaries(): { initdb: string; pgCtl: string } | null {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return null;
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

async function seedRichMultiStageProject(): Promise<ProjectRecord> {
  const base = await createNewProject(
    'Orion Cold-Chain Console',
    'A cold-chain temperature monitoring and dispatch console for pharmaceutical logistics.',
    { designSystemSlug: 'vercel', stage: 'prototype' }
  );
  const populated: ProjectRecord = {
    ...base,
    lifecycleStatus: 'in_review',
    folder: 'Supply Chain Q2',
    tags: ['ColdChain', 'Mobile & Web'],
    sketchSceneJson: JSON.stringify({
      elements: [
        {
          id: 'fr-1',
          type: 'frame',
          name: '01 Fleet Overview',
          x: 0,
          y: 0,
          width: 480,
          height: 320,
          strokeColor: '#181715',
          backgroundColor: 'transparent',
        },
        {
          id: 'rect-1',
          type: 'rectangle',
          x: 24,
          y: 48,
          width: 180,
          height: 90,
          strokeColor: '#181715',
          backgroundColor: '#f4f3ef',
        },
        {
          id: 'txt-1',
          type: 'text',
          x: 36,
          y: 66,
          width: 140,
          height: 24,
          text: 'Excursion Alerts (3)',
          fontSize: 16,
          strokeColor: '#181715',
        },
        {
          id: 'arr-1',
          type: 'arrow',
          x: 204,
          y: 90,
          width: 120,
          height: 0,
          points: [
            [0, 0],
            [120, 0],
          ],
          strokeColor: '#181715',
        },
      ],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    }),
    productGraph: {
      ...base.productGraph,
      activeTensionId: 'ten-1',
      tensionCards: [
        {
          id: 'ten-1',
          title: 'Zero-Latency Excursion Triage',
          tagline: 'Pinpoint sensor anomalies within 2 clicks.',
          persona: 'Regional Cold-Chain Quality Lead',
          differentiator: 'Dual-threshold predictive excursion timeline',
          accentHex: '#181715',
        },
      ],
      genuiSurfaces: [
        {
          id: 'surf-1',
          kind: 'multi-choice',
          title: 'Core Modules',
          options: [
            { id: 'opt-map', label: 'Live Reefer Telemetry' },
            { id: 'opt-capa', label: 'CAPA Sign-off' },
          ],
          resolvedValue: ['opt-map', 'opt-capa'],
        },
      ],
      screens: [
        {
          id: 'scr-1',
          code: '01',
          title: 'Fleet Telemetry',
          route: '/index',
          filePath: 'index.html',
          purpose: 'Real-time temperature & route excursion monitor',
        },
        {
          id: 'scr-2',
          code: '02',
          title: 'Shipment Incident Detail',
          route: '/incident',
          filePath: 'incident.html',
          purpose: 'Batch excursion log and CAPA disposition workflow',
        },
      ],
    },
    files: {
      'index.html': `<!doctype html><html><head><title>Fleet Telemetry</title></head><body>
        <main>
          <h1>Cold-Chain Fleet Telemetry</h1>
          <div role="tablist"><button role="tab">Active Reefers</button><button role="tab">Alerts</button></div>
          <input type="search" placeholder="Search container ID" />
          <button data-nav-target="incident.html">Inspect Excursion</button>
          <button data-nav-target="missing-audit.html">Broken Audit Link</button>
          <section data-state-view="populated">24 Reefers Online</section>
          <section data-state-view="empty" hidden>No active shipments</section>
        </main>
        <dialog id="ack-modal" aria-label="Acknowledge Excursion">Confirm alarm</dialog>
      </body></html>`,
      'incident.html': `<!doctype html><html><head><title>Incident Detail</title></head><body>
        <main>
          <h1>Incident #CC-204</h1>
          <a href="index.html">Back to Fleet</a>
          <button>Approve CAPA</button>
        </main>
      </body></html>`,
    },
    comments: [
      {
        id: 'cmt-1',
        projectId: base.id,
        filePath: 'index.html',
        author: 'Lin Wei',
        role: 'QA Lead',
        elementId: 'od-1',
        elementLabel: 'button · Inspect Excursion',
        body: 'Highlight >8°C excursions in crimson.',
        visibility: 'internal',
        status: 'open',
        createdAt: '2026-12-27T01:00:00.000Z',
      },
    ],
    critiques: [
      {
        id: 'crit-1',
        stage: 'prototype',
        filePath: 'index.html',
        personaName: 'Ava',
        personaRole: 'Accessibility Auditor',
        severity: 'warning',
        title: 'Add aria-live to excursion counter',
        comment: 'Screen readers should announce critical excursions.',
        fixPrompt: 'Add aria-live="polite"',
        resolved: false,
      },
    ],
  };
  return saveProject(populated);
}

test('Governance normalization helpers sanitize lifecycleStatus, folder, tags, and 30-day trash expiry math', () => {
  assert.equal(normalizeProjectLifecycleStatus(undefined), 'draft');
  assert.equal(normalizeProjectLifecycleStatus('IN_REVIEW'), 'in_review');
  assert.equal(normalizeProjectLifecycleStatus('finalized'), 'approved');
  assert.equal(normalizeProjectLifecycleStatus('archived'), 'archived');
  assert.equal(normalizeProjectLifecycleStatus('unknown'), 'draft');

  assert.equal(getProjectLifecycleStatusLabel('in_review', 'zh'), '评审中');
  assert.equal(getProjectLifecycleStatusLabel('in_review', 'en'), 'In Review');
  assert.equal(getProjectLifecycleStatusLabel('approved', 'zh'), '已定稿');
  assert.equal(getProjectLifecycleStatusLabel('approved', 'en'), 'Approved');

  assert.equal(normalizeProjectFolder('   Supply   Chain \n Q2  '), 'Supply Chain Q2');
  assert.equal(normalizeProjectFolder('   '), undefined);
  assert.deepEqual(normalizeProjectTags('#Mobile, #web，mobile;  Q1  '), [
    'Mobile',
    'web',
    'Q1',
  ]);

  const baseNow = Date.parse('2026-12-27T00:00:00.000Z');
  const deleted5dAgo = new Date(baseNow - 5 * 86_400_000).toISOString();
  const deleted31dAgo = new Date(baseNow - 31 * 86_400_000).toISOString();
  assert.equal(isProjectTrashExpired(deleted5dAgo, baseNow), false);
  assert.equal(computeTrashDaysRemaining(deleted5dAgo, baseNow), 25);
  assert.equal(isProjectTrashExpired(deleted31dAgo, baseNow), true);
  assert.equal(computeTrashDaysRemaining(deleted31dAgo, baseNow), 0);
});

test('Feishu/Notion Structured PRD & Multi-Page Product Spec PDF exporter render Brief, Wireframe SVG, Dual-Polarity Screens, Bookmarks & CJK safely', async () => {
  await withIsolatedEnv({}, async () => {
    const project = await seedRichMultiStageProject();
    const tokensCss = `:root { --bg: #ffffff; --fg: #171717; --accent: #0070f3; --radius: 8px; }`;

    // 1. Bilingual Markdown PRD (zh & en)
    const prdZh = buildStructuredPrdMarkdown(project, {
      tokensCss,
      designSystemLabel: 'Vercel (Geist)',
      locale: 'zh',
    });
    assert.match(prdZh, /# Orion Cold-Chain Console — 产品需求与交互设计规格说明书（PRD）/);
    assert.match(prdZh, /评审中/);
    assert.match(prdZh, /Supply Chain Q2/);
    assert.match(prdZh, /`ColdChain`/);
    assert.match(prdZh, /Zero-Latency Excursion Triage/);
    assert.match(prdZh, /Live Reefer Telemetry、CAPA Sign-off/);
    assert.match(prdZh, /`incident\.html`/);
    assert.match(prdZh, /missing-audit\.html/); // Broken-link warning
    assert.match(prdZh, /- \[ \] \*\*\[Lin Wei\]\*\*/);
    assert.match(prdZh, /`--accent` \| `#0070f3`/);

    const prdEn = buildStructuredPrdMarkdown(project, {
      tokensCss,
      designSystemLabel: 'Vercel (Geist)',
      locale: 'en',
    });
    assertZeroCjk('buildStructuredPrdMarkdown (en)', prdEn);
    assert.match(prdEn, /Status: \*\*In Review\*\*/);
    assert.match(prdEn, /Broken Navigation Targets Detected/);

    // 2. Merged Product Spec HTML Document (Vector Wireframe SVG + Light & Dark srcdoc viewports + Script stripping)
    const specDoc = buildMergedProductSpecDocument(project, {
      tokensCss,
      designSystemLabel: 'Vercel (Geist)',
      locale: 'zh',
    });
    assert.match(specDoc.html, /<svg\b[^>]*viewBox=/i);
    assert.match(specDoc.html, /Excursion Alerts \(3\)/);
    assert.match(specDoc.html, /浅色主题视口 \(Light\)/);
    assert.match(specDoc.html, /深色主题视口 \(Dark\)/);
    assert.ok(specDoc.sections.length >= 5);

    // 3. Pure-Node Multi-Page PDF 1.4 Fallback with /Outlines bookmarks & UTF-16BE CJK CIDFont
    const purePdf = buildFallbackSpecPdfBuffer({
      documentTitle: specDoc.documentTitle,
      subtitle: specDoc.subtitle,
      sections: specDoc.sections,
    });
    const pdfAscii = purePdf.toString('latin1');
    assert.ok(pdfAscii.startsWith('%PDF-1.4\n'));
    assert.match(pdfAscii, /\/Type \/Outlines/);
    assert.match(pdfAscii, /\/PageMode \/UseOutlines/);
    assert.match(pdfAscii, /\/Encoding \/UniGB-UTF16-H/);
    const pageCountMatch = /\/Type \/Pages \/Kids \[[^\]]+\] \/Count (\d+)/.exec(pdfAscii);
    assert.ok(pageCountMatch && Number(pageCountMatch[1]) >= 2, 'Expected multi-page PDF output');
    assert.ok(pdfAscii.trimEnd().endsWith('%%EOF'));

    // Forced fallback when executablePathOverride points to non-existent binary
    const fallbackRendered = await renderProductSpecPdfBuffer({
      html: specDoc.html,
      documentTitle: specDoc.documentTitle,
      subtitle: specDoc.subtitle,
      sections: specDoc.sections,
      executablePathOverride: '/nonexistent/headless-chromium-binary',
      env: { HIDESIGN_BROWSER_BIN: '/nonexistent/headless-chromium-binary' },
    });
    assert.equal(fallbackRendered.renderer, 'pure-node-fallback');
    assert.equal(fallbackRendered.pdfBuffer.subarray(0, 5).toString('ascii'), '%PDF-');

    // 4. Route-level export endpoints (`prd-markdown`, `spec-pdf`, `hidesign-json`)
    const prdRes = await projectExportGet(
      new Request(`http://localhost:3000/api/projects/${project.id}/export?format=prd-markdown&locale=en`),
      { params: Promise.resolve({ id: project.id }) }
    );
    assert.equal(prdRes.status, 200);
    assert.match(prdRes.headers.get('content-type') || '', /text\/markdown/);
    const prdBody = await prdRes.text();
    assertZeroCjk('GET export?format=prd-markdown&locale=en', prdBody);

    const pdfRes = await projectExportGet(
      new Request(`http://localhost:3000/api/projects/${project.id}/export?format=spec-pdf`),
      { params: Promise.resolve({ id: project.id }) }
    );
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    assert.equal(pdfBytes.subarray(0, 5).toString('ascii'), '%PDF-');
  });
});

test('30-day Soft-Delete Trash Bin hides trashed projects from lists, GET/PUT & /share/[slug], supports restore, and auto-purges after 30 days', async () => {
  await withIsolatedEnv({}, async () => {
    const p1 = await seedRichMultiStageProject();
    const p2 = await createNewProject('Active Companion Project', 'Stays active in workspace.');

    // Enable public share on p1 before trashing
    const sharedP1 = await updateProjectShareSettings(p1.id, p1.workspaceId, {
      shareEnabled: true,
    });
    assert.ok(sharedP1?.shareEnabled);
    const shareSlug = sharedP1!.shareSlug;

    // Verify public share works while active
    const shareBefore = await publicShareGet(
      new Request(`http://localhost:3000/api/share/${shareSlug}`),
      { params: Promise.resolve({ slug: shareSlug }) }
    );
    assert.equal(shareBefore.status, 200);

    // Update lifecycle metadata via POST /api/projects/[id] action=update-lifecycle
    const metaRes = await projectByIdPost(
      new Request(`http://localhost:3000/api/projects/${p2.id}?lite=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update-lifecycle',
          lifecycleStatus: 'approved',
          folder: 'Core Releases',
          tags: ['v1.0', 'Flagship'],
        }),
      }),
      { params: Promise.resolve({ id: p2.id }) }
    );
    assert.equal(metaRes.status, 200);
    const metaJson = (await metaRes.json()) as { project: ProjectRecord };
    assert.equal(metaJson.project.lifecycleStatus, 'approved');
    assert.equal(metaJson.project.folder, 'Core Releases');
    assert.deepEqual(metaJson.project.tags, ['v1.0', 'Flagship']);

    // Verify mergeRefreshedProjectSummaries propagates governance metadata onto hydrated open records
    const mergedGovernance = mergeRefreshedProjectSummaries(
      [{ ...p2, listSummaryOnly: false }],
      [{ ...metaJson.project, listSummaryOnly: true, updatedAt: p2.updatedAt }],
      { openProjectIds: [p2.id] }
    );
    assert.equal(mergedGovernance.projects[0]?.lifecycleStatus, 'approved');
    assert.equal(mergedGovernance.projects[0]?.folder, 'Core Releases');
    assert.deepEqual(mergedGovernance.projects[0]?.tags, ['v1.0', 'Flagship']);

    // Soft-delete p1 via DELETE /api/projects/[id]
    const delRes = await projectByIdDelete(
      new Request(`http://localhost:3000/api/projects/${p1.id}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: p1.id }) }
    );
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; permanent: boolean; deletedAt?: string };
    assert.equal(delJson.permanent, false);
    assert.ok(delJson.deletedAt);

    // Trashed project MUST be hidden from normal project list, GET /api/projects/[id], PUT /api/projects/[id], and /api/share/[slug]
    const listRes = await projectsGet(
      new Request('http://localhost:3000/api/projects?lite=1&summary=1&includeTrashCount=1')
    );
    const listJson = (await listRes.json()) as { projects: ProjectRecord[]; trashedCount: number };
    assert.equal(listJson.projects.length, 1);
    assert.equal(listJson.projects[0].id, p2.id);
    assert.equal(listJson.trashedCount, 1);

    const getTrashedRes = await projectByIdGet(
      new Request(`http://localhost:3000/api/projects/${p1.id}`),
      { params: Promise.resolve({ id: p1.id }) }
    );
    assert.equal(getTrashedRes.status, 404);

    const putTrashedRes = await projectByIdPut(
      new Request(`http://localhost:3000/api/projects/${p1.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Should Not Mutate While Trashed' }),
      }),
      { params: Promise.resolve({ id: p1.id }) }
    );
    assert.equal(putTrashedRes.status, 404);

    const shareWhileTrashed = await publicShareGet(
      new Request(`http://localhost:3000/api/share/${shareSlug}`),
      { params: Promise.resolve({ slug: shareSlug }) }
    );
    assert.equal(shareWhileTrashed.status, 404);
    assert.equal(await getProjectByShareSlug(shareSlug, { includeDisabled: true }), null);

    // GET /api/projects/trash lists p1
    const trashListRes = await projectsTrashGet(
      new Request('http://localhost:3000/api/projects/trash')
    );
    const trashListJson = (await trashListRes.json()) as {
      projects: ProjectRecord[];
      trashedCount: number;
      retentionDays: number;
    };
    assert.equal(trashListJson.trashedCount, 1);
    assert.equal(trashListJson.retentionDays, 30);
    assert.equal(trashListJson.projects[0].id, p1.id);

    // Restore p1 via POST /api/projects/[id] action=restore
    const restoreRes = await projectByIdPost(
      new Request(`http://localhost:3000/api/projects/${p1.id}?lite=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'restore' }),
      }),
      { params: Promise.resolve({ id: p1.id }) }
    );
    assert.equal(restoreRes.status, 200);
    assert.equal(await countTrashedProjects(p1.workspaceId), 0);
    const restoredP1 = await getProjectById(p1.id, p1.workspaceId);
    assert.ok(restoredP1);
    assert.equal(restoredP1.deletedAt, undefined);
    // Once restored from Trash, lossless state (including public share link) works again
    const shareAfterRestore = await publicShareGet(
      new Request(`http://localhost:3000/api/share/${shareSlug}`),
      { params: Promise.resolve({ slug: shareSlug }) }
    );
    assert.equal(shareAfterRestore.status, 200);

    // Soft-delete again and test 30-day automatic purge
    const trashedAgain = await softDeleteProject(
      p1.id,
      p1.workspaceId,
      Date.parse('2026-11-01T00:00:00.000Z')
    );
    assert.ok(trashedAgain?.deletedAt);
    const purgedCount = await purgeExpiredTrashedProjects(
      p1.workspaceId,
      Date.parse('2026-12-05T00:00:00.000Z')
    );
    assert.equal(purgedCount, 1);
    assert.equal(await getProjectById(p1.id, p1.workspaceId, { includeTrashed: true }), null);

    // Test Empty Trash via DELETE /api/projects/trash
    await softDeleteProject(p2.id, p2.workspaceId);
    assert.equal(await countTrashedProjects(p2.workspaceId), 1);
    const emptyRes = await projectsTrashDelete(
      new Request('http://localhost:3000/api/projects/trash', { method: 'DELETE' })
    );
    assert.equal(emptyRes.status, 200);
    const emptyJson = (await emptyRes.json()) as { ok: boolean; purgedCount: number };
    assert.equal(emptyJson.purgedCount, 1);
    assert.equal(await countTrashedProjects(p2.workspaceId), 0);
  });
});

test('.hidesign.json single-project archive export & cross-instance import preserves 3 stages, strips share secrets, and resolves custom Design System collisions', async () => {
  await withIsolatedEnv({}, async () => {
    await upsertCustomDsRecord({
      slug: 'aurora-brand',
      workspaceId: 'ws-demo',
      manifest: {
        id: 'aurora-brand',
        slug: 'aurora-brand',
        name: 'Aurora Brand System',
        category: '品牌规范',
        description: 'Warm medical logistics palette.',
        swatch: { accent: '#0f766e', bg: '#fafaf9', ink: '#181715' },
        files: ['DESIGN.md', 'tokens.css'],
        isCustom: true,
      },
      designMd: '# Aurora Brand',
      tokensCss: ':root { --accent: #0f766e; }',
      componentsHtml: '<button class="aurora-btn">Action</button>',
    });

    const source = await seedRichMultiStageProject();
    const withCustomDs = await saveProject({
      ...source,
      shareEnabled: true,
      shareConfig: {
        hasPasscode: true,
        passcodeHash: 'scrypt$secret-never-export',
        allowComments: true,
      },
      productGraph: {
        ...source.productGraph,
        designSystemSlug: 'aurora-brand',
        prototypeConfig: {
          architecture: 'multi-page',
          entryFilePath: 'index.html',
          allowExternalAssets: true,
        },
      },
    });

    // Export via GET /api/projects/[id]/export?format=hidesign-json
    const exportRes = await projectExportGet(
      new Request(`http://localhost:3000/api/projects/${withCustomDs.id}/export?format=hidesign-json`),
      { params: Promise.resolve({ id: withCustomDs.id }) }
    );
    assert.equal(exportRes.status, 200);
    const archiveText = await exportRes.text();
    assert.doesNotMatch(archiveText, /scrypt\$secret-never-export/);

    const parsed = parseHiDesignProjectArchive(archiveText);
    assert.equal(parsed.project.shareEnabled, false);
    assert.equal(parsed.project.shareSlug, '');
    assert.equal(parsed.project.productGraph.prototypeConfig?.allowExternalAssets, false);
    assert.equal(parsed.customDesignSystem?.slug, 'aurora-brand');

    // Simulate collision where another workspace owns `foreign-brand` globally, and import an archive referencing `foreign-brand` into `ws-demo`
    await upsertCustomDsRecord({
      slug: 'foreign-brand',
      workspaceId: 'ws-other-tenant',
      manifest: {
        id: 'foreign-brand',
        slug: 'foreign-brand',
        name: 'Other Tenant Brand',
        category: '品牌规范',
        description: 'Collision test',
        swatch: { accent: '#000000', bg: '#ffffff', ink: '#000000' },
        files: ['DESIGN.md', 'tokens.css'],
        isCustom: true,
      },
      designMd: '# Other',
      tokensCss: ':root {}',
      componentsHtml: '',
    });

    const collidingArchiveObj = JSON.parse(archiveText) as Record<string, unknown>;
    (
      (collidingArchiveObj.project as Record<string, unknown>).productGraph as Record<
        string,
        unknown
      >
    ).designSystemSlug = 'foreign-brand';
    (collidingArchiveObj.customDesignSystem as Record<string, unknown>).slug = 'foreign-brand';

    // Import into ws-demo when ws-other-tenant owns slug 'foreign-brand' -> auto-renames DS slug cleanly!
    const importRes = await projectImportPost(
      new Request('http://localhost:3000/api/projects/import?lite=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          archive: JSON.stringify(collidingArchiveObj),
          nameOverride: 'Imported Orion Copy',
        }),
      })
    );
    assert.equal(importRes.status, 201);
    const importJson = (await importRes.json()) as {
      project: ProjectRecord;
      importedCustomDesignSystem?: string;
    };
    assert.notEqual(importJson.project.id, withCustomDs.id);
    assert.equal(importJson.project.name, 'Imported Orion Copy');
    assert.ok(
      importJson.importedCustomDesignSystem &&
        importJson.importedCustomDesignSystem.startsWith('foreign-brand-'),
      `Expected colliding DS slug to be suffixed, got ${importJson.importedCustomDesignSystem}`
    );
    assert.equal(
      importJson.project.productGraph.designSystemSlug,
      importJson.importedCustomDesignSystem
    );
    assert.ok(await getCustomDsRecord(importJson.importedCustomDesignSystem!, 'ws-demo'));
    assert.equal(importJson.project.lifecycleStatus, 'in_review');
    assert.equal(importJson.project.folder, 'Supply Chain Q2');
    assert.deepEqual(importJson.project.tags, ['ColdChain', 'Mobile & Web']);
    assert.equal(Object.keys(importJson.project.files).length, 2);

    // Reject malformed JSON and W3C DTCG token files uploaded to project import
    const badTokenRes = await projectImportPost(
      new Request('http://localhost:3000/api/projects/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'hidesign_locale=en',
        },
        body: JSON.stringify({
          archive: {
            $schema: 'https://www.designtokens.org/schemas/2025.10/format.json',
            color: {},
          },
        }),
      })
    );
    assert.equal(badTokenRes.status, 400);
    const badTokenJson = (await badTokenRes.json()) as { error: string };
    assertZeroCjk('DTCG import rejection in English', badTokenJson.error);
    assert.match(badTokenJson.error, /Design System Token file/);
  });
});

test('PostgreSQL 16 migration 0004_p1b_pats_and_brand_assets.sql & repository Trash/Lifecycle operations work end-to-end', async (t) => {
  const externalUrl = process.env.HIDESIGN_CI_POSTGRES_URL?.trim();
  const pgBins = externalUrl ? null : findPostgresBinaries();
  if (!externalUrl && !pgBins) {
    t.skip('Neither HIDESIGN_CI_POSTGRES_URL nor local PostgreSQL binaries available');
    return;
  }

  let pgDataDir: string | null = null;
  let pgUrl = externalUrl || '';

  if (!externalUrl && pgBins) {
    pgDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-pg-p1b1-'));
    const port = await getFreePort();
    execFileSync(pgBins.initdb, ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--no-locale', '-E', 'UTF8'], {
      stdio: 'ignore',
    });
    execFileSync(
      pgBins.pgCtl,
      ['-D', pgDataDir, '-o', `-F -p ${port} -h 127.0.0.1 -k ${pgDataDir}`, '-w', 'start'],
      { stdio: 'ignore' }
    );
    pgUrl = `postgres://postgres@127.0.0.1:${port}/postgres`;
  }

  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts/db-migrate.mjs')], {
      env: { ...process.env, DATABASE_URL: pgUrl },
      stdio: 'pipe',
    });

    const sqlClient = postgres(pgUrl, { max: 1 });
    try {
      const tables = await sqlClient`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('personal_access_tokens', 'workspace_brand_assets')
        ORDER BY table_name
      `;
      assert.deepEqual(
        tables.map((r) => r.table_name),
        ['personal_access_tokens', 'workspace_brand_assets']
      );
    } finally {
      await sqlClient.end({ timeout: 2 });
    }

    const wsId = `ws-p1b1-pg-${Date.now()}`;
    await withIsolatedEnv({ DATABASE_URL: pgUrl }, async () => {
      const proj = await createNewProject('PG Lifecycle Project', 'PostgreSQL governance test', {
        workspaceId: wsId,
      });
      const updated = await updateProjectLifecycleMetadata(proj.id, wsId, {
        lifecycleStatus: 'approved',
        folder: 'Enterprise',
        tags: ['PG16', 'Verified'],
      });
      assert.equal(updated?.lifecycleStatus, 'approved');
      assert.equal(updated?.folder, 'Enterprise');
      assert.deepEqual(updated?.tags, ['PG16', 'Verified']);

      const activePage = await listProjectSummariesPage(wsId);
      assert.equal(activePage.items.length, 1);
      assert.equal(activePage.items[0].lifecycleStatus, 'approved');
      assert.equal(activePage.items[0].folder, 'Enterprise');

      await softDeleteProject(proj.id, wsId);
      assert.equal((await listProjectSummariesPage(wsId)).items.length, 0);
      assert.equal((await listProjectSummariesPage(wsId, { trashedOnly: true })).items.length, 1);
      assert.equal(await countTrashedProjects(wsId), 1);

      await restoreTrashedProject(proj.id, wsId);
      assert.equal((await listProjectSummariesPage(wsId)).items.length, 1);

      await softDeleteProject(proj.id, wsId);
      assert.equal(await emptyWorkspaceTrash(wsId), 1);
      assert.equal(await countTrashedProjects(wsId), 0);
    });
  } finally {
    await closePgDb().catch(() => undefined);
    if (pgDataDir && pgBins) {
      try {
        execFileSync(pgBins.pgCtl, ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
          stdio: 'ignore',
        });
      } catch {
        // ignore stop errors
      }
      await fs.rm(pgDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

test('SSR English mode renders EntryHomeView (Projects filters + Trash Bin) and ShareHandoffModal (PRD & Spec PDF) with zero CJK leaks', async () => {
  registerEnglishExactCatalog(ZH_TO_EN_EXACT);
  await withIsolatedEnv({}, async () => {
    const activeProj = await seedRichMultiStageProject();
    const trashedBase = await createNewProject('Legacy Prototype', 'Old concept moved to Trash.');
    const trashedProj: ProjectRecord = {
      ...trashedBase,
      deletedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    };
    const catalog: AssetCatalog = {
      extractedAt: '2026-12-27T00:00:00.000Z',
      upstream: 'hidesign',
      license: 'Apache-2.0',
      designSystems: [
        {
          id: 'vercel',
          slug: 'vercel',
          name: 'Vercel (Geist)',
          category: 'AI 与开发',
          description: 'High-contrast engineering aesthetic.',
          swatch: { accent: '#171717', bg: '#ffffff', ink: '#171717' },
          files: ['DESIGN.md', 'tokens.css'],
        },
      ],
      templates: [],
      skills: [],
    };
    const noop = () => {};
    const asyncNoop = async () => {};
    const renderEn = (el: React.ReactElement) =>
      renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: 'en' }, el));

    for (const section of ['home', 'projects', 'trash'] as const) {
      const html = renderEn(
        React.createElement(EntryHomeView, {
          railOpen: true,
          section,
          projects: [activeProj],
          trashedProjects: [trashedProj],
          trashedCount: 1,
          catalog,
          tokensBySlug: { vercel: ':root {}' },
          isLiveModel: true,
          modelLabel: 'gpt-4o',
          creating: false,
          onChangeSection: noop,
          onOpenProject: noop,
          onRenameProject: asyncNoop,
          onDuplicateProject: asyncNoop,
          onDeleteProject: asyncNoop,
          onRestoreProject: asyncNoop,
          onPermanentDeleteProject: asyncNoop,
          onEmptyTrash: asyncNoop,
          onUpdateProjectLifecycle: asyncNoop,
          onImportProjectArchive: asyncNoop,
          onCreateFromHero: asyncNoop,
          onPreviewDesignSystem: noop,
          onOpenCreateDesignSystem: noop,
          onOpenModelSettings: noop,
        })
      );
      assertZeroCjk(`EntryHomeView (${section}, en)`, html);
      if (section === 'projects') {
        assert.match(html, /In Review/);
        assert.match(html, /Supply Chain Q2/);
        assert.match(html, /Import \.hidesign\.json/);
      }
      if (section === 'trash') {
        assert.match(html, /Empty Trash/);
        assert.match(html, /Restore/);
        assert.match(html, /Delete Permanently/);
      }
    }

    const shareExportHtml = renderEn(
      React.createElement(ShareHandoffModal, {
        open: true,
        onClose: noop,
        onDigestComments: noop,
        project: activeProj,
        designMd: '# Vercel',
        tokensCss: ':root { --accent: #000; }',
      })
    );
    assertZeroCjk('ShareHandoffModal (PRD & Spec PDF tabs, en)', shareExportHtml);
    assert.match(shareExportHtml, /PRD &amp; Spec PDF/);
  });
});
