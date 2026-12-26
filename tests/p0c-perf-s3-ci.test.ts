import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import postgres from 'postgres';
import {
  flushAgentRunJournalWrites,
  resetAgentRunManagerForTests,
  startAgentRun,
} from '../packages/agent-core/src/index';
import {
  closePgDb,
  createNotifications,
  createNewProject,
  getPgDb,
  getWorkspaceByokConfig,
  listProjectSummariesPage,
  listUserNotifications,
  recordIncrementalWorkspaceTokens,
  registerUser,
  reservePersistentWorkspaceRunQuota,
  rotateAllWorkspaceVaultKeys,
  S3BlobStorage,
  saveProject,
  saveWorkspaceByokSecret,
  updateProjectAtomic,
} from '../packages/db/src/index';
import {
  mergeAgentResultIntoLatestProject,
  toProjectListSummary,
  type AgentStreamEvent,
  type ArtifactVersionRecord,
  type ProjectRecord,
} from '../packages/shared/src/index';
import { injectReadOnlyPreviewBridges } from '../packages/open-design-kit/src/edit-mode/previewRuntime';
import { createAgentRunSseResponse } from '../apps/web/src/lib/agentSseResponse';
import { GET as healthGet } from '../apps/web/app/api/health/route';
import { GET as projectsGet } from '../apps/web/app/api/projects/route';
import { renderRootLayoutDocument } from '../apps/web/app/layout';
import { LanguageSwitcher } from '../apps/web/src/components/od/LanguageSwitcher';

const ROOT = path.resolve(process.cwd());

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

async function withIsolatedEnv(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<void>
): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p0c-'));
  const saved = new Map<string, string | undefined>();
  const allKeys = new Set(['HIDESIGN_DATA_DIR', ...Object.keys(overrides)]);
  for (const k of allKeys) {
    saved.set(k, process.env[k]);
  }
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn(tmpDir);
  } finally {
    await closePgDb().catch(() => undefined);
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function parseSseFrames(sseText: string): AgentStreamEvent[] {
  return sseText
    .split('\n\n')
    .map((f) => f.split('\n').find((l) => l.startsWith('data: '))?.slice(6))
    .filter((x): x is string => Boolean(x))
    .map((raw) => JSON.parse(raw) as AgentStreamEvent);
}

test('P0-C1: Agent SSE strips historical version HTML on project_update/run_snapshot/done, omits baseProject on start, slims baseProject on attach, and writes run journal asynchronously', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async (tmpDir) => {
    resetAgentRunManagerForTests('boot-p0c-sse');

    // Confirm runManager.ts uses async fs/promises without synchronous writeFileSync/renameSync
    const runMgrSrc = await fs.readFile(
      path.join(ROOT, 'packages/agent-core/src/runManager.ts'),
      'utf8'
    );
    assert.equal(runMgrSrc.includes('writeFileSync'), false, 'runManager must not use writeFileSync');
    assert.equal(runMgrSrc.includes('renameSync'), false, 'runManager must not use renameSync');

    const baseProj = await createNewProject('长周期多版本项目', '验证 SSE 历史版本瘦身', {
      workspaceId: 'ws-p0c',
      stage: 'prototype',
    });

    const historicalMarkerPrefix = '<!-- HISTORICAL_PAYLOAD_MARKER_';
    const heavyPadding = '<div>' + '历史迭代卡片内容区块 · '.repeat(400) + '</div>';
    const versions: ArtifactVersionRecord[] = [];
    for (let i = 1; i <= 25; i += 1) {
      versions.push({
        id: `ver-hist-${i}`,
        projectId: baseProj.id,
        kind: 'prototype_html',
        filePath: 'index.html',
        label: `历史快照 #${i}`,
        branchName: 'main',
        parentVersionId: i > 1 ? `ver-hist-${i - 1}` : null,
        content: `<!doctype html><html><body>${historicalMarkerPrefix}${i} -->${heavyPadding}</body></html>`,
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString(),
      });
    }
    const richProj: ProjectRecord = {
      ...baseProj,
      files: {
        'index.html': `<!doctype html><html><body><h1>Current Head</h1>${heavyPadding}</body></html>`,
      },
      versions,
      activeVersionByKey: { 'prototype_html:index.html': 'ver-hist-25' },
      messages: [
        {
          id: 'm-heavy',
          role: 'user',
          stage: 'prototype',
          content: '参考附图改版',
          referenceImages: [
            {
              id: 'img-1',
              name: 'ref.png',
              mimeType: 'image/png',
              dataUrl: `data:image/png;base64,${'A'.repeat(40_000)}`,
            },
          ],
          createdAt: '2026-12-01T01:00:00.000Z',
        },
      ],
    };

    let releaseMidRun!: () => void;
    const midRunGate = new Promise<void>((resolve) => {
      releaseMidRun = resolve;
    });

    const { run } = startAgentRun({
      project: richProj,
      workspaceId: 'ws-p0c',
      journalDataRoot: tmpDir,
      request: {
        projectId: richProj.id,
        stage: 'prototype',
        prompt: '把标题改成深色模式工作台',
      },
      persistProject: async (_before, res) => res.project,
      executeRun: async (proj, _req, emit) => {
        const nextVer: ArtifactVersionRecord = {
          id: 'ver-step-26',
          projectId: proj.id,
          kind: 'prototype_html',
          filePath: 'index.html',
          label: '深色模式工作台',
          branchName: 'main',
          parentVersionId: 'ver-hist-25',
          content: '<!doctype html><html><body><h1>Dark Studio Head</h1></body></html>',
          createdAt: '2026-12-02T00:00:00.000Z',
        };
        const updated: ProjectRecord = {
          ...proj,
          files: { 'index.html': nextVer.content },
          versions: [...proj.versions, nextVer],
          activeVersionByKey: { 'prototype_html:index.html': 'ver-step-26' },
        };
        emit({ type: 'project_update', project: updated });
        await midRunGate;
        return {
          project: updated,
          reply: '已完成深色模式改造。',
          agentBadge: 'HiDesign (test)',
          actionsTaken: ['更新 index.html'],
          modelUsed: 'mock-model',
          mode: 'live-llm',
        };
      },
    });

    await flushAgentRunJournalWrites();
    const journalPath = path.join(tmpDir, 'active-agent-runs.json');
    const journalOnDisk = JSON.parse(await fs.readFile(journalPath, 'utf8')) as {
      runs: Array<{ runId: string }>;
    };
    assert.ok(
      journalOnDisk.runs.some((r) => r.runId === run.runId),
      'Async atomic journal write must persist active run entry'
    );

    const startRes = createAgentRunSseResponse({
      runId: run.runId,
      workspaceId: 'ws-p0c',
      requestSignal: new AbortController().signal,
      mode: 'start',
    });
    const attachRes = createAgentRunSseResponse({
      runId: run.runId,
      workspaceId: 'ws-p0c',
      requestSignal: new AbortController().signal,
      mode: 'attach',
    });
    assert.ok(startRes && attachRes);

    releaseMidRun();
    const [startSseText, attachSseText] = await Promise.all([
      startRes.text(),
      attachRes.text(),
    ]);

    // Older historical versions 1..24 must NEVER have their full HTML serialized over SSE
    for (let i = 1; i <= 24; i += 1) {
      assert.equal(
        startSseText.includes(`${historicalMarkerPrefix}${i} -->`),
        false,
        `SSE start stream must omit historical HTML content for ver-hist-${i}`
      );
      assert.equal(
        attachSseText.includes(`${historicalMarkerPrefix}${i} -->`),
        false,
        `SSE attach stream must omit historical HTML content for ver-hist-${i}`
      );
    }

    const startFrames = parseSseFrames(startSseText);
    const startSnap = startFrames.find((f) => f.type === 'run_snapshot');
    if (startSnap && startSnap.type === 'run_snapshot') {
      assert.equal(
        startSnap.snapshot.baseProject,
        undefined,
        'mode=start run_snapshot must omit redundant baseProject on wire'
      );
    }

    const attachFrames = parseSseFrames(attachSseText);
    const attachSnap = attachFrames.find((f) => f.type === 'run_snapshot');
    assert.ok(attachSnap && attachSnap.type === 'run_snapshot');
    assert.ok(attachSnap.snapshot.baseProject, 'mode=attach must retain slimmed baseProject for reload merge');
    assert.equal(
      attachSnap.snapshot.baseProject!.messages.length,
      0,
      'mode=attach baseProject must strip heavy chat messages & Base64 attachments'
    );
    assert.ok(
      attachSnap.snapshot.baseProject!.versions.every((v) => v.content === '' && v.contentOmitted),
      'mode=attach baseProject must strip all version content while preserving version IDs'
    );

    const doneFrame = attachFrames.find((f) => f.type === 'done');
    assert.ok(doneFrame && doneFrame.type === 'done');
    assert.equal(doneFrame.response.project.versions.length, 26);
    assert.equal(doneFrame.response.project.versions[0].contentOmitted, true);
    assert.equal(
      doneFrame.response.project.versions[25].content,
      '<!doctype html><html><body><h1>Dark Studio Head</h1></body></html>'
    );

    // Confirm client 3-way merge after reload preserves pre-existing full version content & concurrent user edits
    const reloadedClientWithDSChange: ProjectRecord = {
      ...richProj,
      productGraph: { ...richProj.productGraph, designSystemSlug: 'vercel' },
    };
    const merged = mergeAgentResultIntoLatestProject(
      reloadedClientWithDSChange,
      doneFrame.response.project,
      'prototype',
      attachSnap.snapshot.baseProject
    );
    assert.equal(merged.versions.length, 26);
    assert.ok(
      merged.versions[0].content.includes(`${historicalMarkerPrefix}1 -->`),
      'Client merge must retain existing unstripped historical version content'
    );

    await flushAgentRunJournalWrites();
    const journalAfterFinish = JSON.parse(await fs.readFile(journalPath, 'utf8')) as {
      runs: Array<{ runId: string }>;
    };
    assert.equal(journalAfterFinish.runs.length, 0);
  });
});

test('P0-C2: GET /api/projects?summary=1 deduplicates 2x payload, supports cursor/limit pagination, and skips JSON.parse(sketchSceneJson) on blank non-sketch summaries', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const coverMarker = '<!-- UNIQUE_COVER_HTML_DEDUP_CHECK_99182 -->';
    const heavyCoverHtml = `<!doctype html><html><body>${coverMarker}${'<section>Card</section>'.repeat(300)}</body></html>`;

    for (let i = 1; i <= 5; i += 1) {
      const p = await createNewProject(`项目 ${i}`, `简报 ${i}`, {
        workspaceId: 'ws-demo',
        stage: 'prototype',
      });
      await saveProject(
        {
          ...p,
          files: {
            'index.html': heavyCoverHtml,
            'detail.html': '<!doctype html><html><body>Secondary</body></html>',
          },
          updatedAt: new Date(Date.UTC(2026, 11, 10, 0, i, 0)).toISOString(),
        },
        { preserveUpdatedAt: true }
      );
    }

    // 1. Verify coverHtml is serialized ONCE (in `projects[i].files`), NOT duplicated in `summaries[i]`
    const resAll = await projectsGet(
      new Request('http://localhost:3000/api/projects?lite=1&summary=1')
    );
    assert.equal(resAll.status, 200);
    const rawText = await resAll.text();
    const occurrences = rawText.split(coverMarker).length - 1;
    assert.equal(
      occurrences,
      5,
      `Expected coverHtml to appear once per project (5 total), got ${occurrences}`
    );
    const parsedAll = JSON.parse(rawText) as {
      projects: ProjectRecord[];
      summaries: Array<Record<string, unknown>>;
    };
    assert.equal(parsedAll.projects.length, 5);
    assert.equal(parsedAll.summaries.length, 5);
    assert.equal('coverHtml' in parsedAll.summaries[0], false);
    assert.equal('sketchSceneJson' in parsedAll.summaries[0], false);
    assert.equal(parsedAll.summaries[0].screenCount, 2);
    assert.equal(parsedAll.summaries[0].coverFilePath, 'index.html');

    // 2. Cursor pagination walks all 5 projects cleanly without duplicates or omissions
    const seenIds: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url = cursor
        ? `http://localhost:3000/api/projects?lite=1&summary=1&limit=2&cursor=${encodeURIComponent(cursor)}`
        : 'http://localhost:3000/api/projects?lite=1&summary=1&limit=2';
      const pageRes = await projectsGet(new Request(url));
      assert.equal(pageRes.status, 200);
      const pageJson = (await pageRes.json()) as {
        projects: ProjectRecord[];
        nextCursor: string | null;
        hasMore: boolean;
      };
      pages += 1;
      for (const item of pageJson.projects) {
        seenIds.push(item.id);
      }
      cursor = pageJson.nextCursor;
      if (pages < 3) {
        assert.equal(pageJson.hasMore, true);
        assert.ok(cursor);
      } else {
        assert.equal(pageJson.hasMore, false);
        assert.equal(cursor, null);
      }
    } while (cursor && pages < 10);

    assert.equal(pages, 3);
    assert.deepEqual(
      seenIds,
      parsedAll.projects.map((p) => p.id),
      'Paginated project IDs must match full sorted order 1:1'
    );

    // 3. Fast guard skips JSON.parse on blank/empty-elements non-sketch sketchSceneJson
    const nonSketchProj = await createNewProject('非草图快筛项目', '测试跳过 JSON.parse', {
      workspaceId: 'ws-demo',
      stage: 'prototype',
    });
    const origParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      parseCount += 1;
      return origParse(text, reviver);
    }) as typeof JSON.parse;
    try {
      const sum1 = toProjectListSummary({
        ...nonSketchProj,
        sketchSceneJson: '{"elements":[],"appState":null,"files":{}}',
      });
      const sum2 = toProjectListSummary({
        ...nonSketchProj,
        sketchSceneJson: '{}',
      });
      assert.equal(sum1.sketchElementCount, 0);
      assert.equal(sum2.sketchElementCount, 0);
      assert.equal(parseCount, 0, 'toProjectListSummary must not call JSON.parse on empty sketchSceneJson');
    } finally {
      JSON.parse = origParse;
    }
  });
});

test('P0-C3: RootLayout gates CJK font preloads on ssrLocale!=="en", read-only preview runtime excludes bridge.ts, and ProjectThumbnailCover decouples from VersionVisualStage', async () => {
  const zhHtml = renderToStaticMarkup(
    renderRootLayoutDocument(React.createElement(LanguageSwitcher), 'zh')
  );
  const enHtml = renderToStaticMarkup(
    renderRootLayoutDocument(React.createElement(LanguageSwitcher), 'en')
  );

  // Latin subset [50] is preloaded in both zh and en
  assert.ok(zhHtml.includes('MiSansVF.3ee7f36171786397.50.woff2'));
  assert.ok(enHtml.includes('MiSansVF.3ee7f36171786397.50.woff2'));

  // 3 CJK subsets [0, 1, 2] are preloaded in zh ONLY, omitted in en
  assert.ok(zhHtml.includes('MiSansVF.16240990c6f7f7dd.0.woff2'));
  assert.ok(zhHtml.includes('MiSansVF.1fa3a293a561985c.1.woff2'));
  assert.ok(zhHtml.includes('MiSansVF.235af3ebfd0343d5.2.woff2'));
  assert.equal(enHtml.includes('MiSansVF.16240990c6f7f7dd.0.woff2'), false);
  assert.equal(enHtml.includes('MiSansVF.1fa3a293a561985c.1.woff2'), false);
  assert.equal(enHtml.includes('MiSansVF.235af3ebfd0343d5.2.woff2'), false);

  // injectReadOnlyPreviewBridges injects CSP, tokens, and runtime navigation/comments WITHOUT Direct Edit bridge.ts
  const readOnlyDoc = injectReadOnlyPreviewBridges(
    '<!doctype html><html><head></head><body><button>Test</button></body></html>',
    {
      designTokensCss: ':root { --accent: #b84a27; }',
      parentOrigin: 'https://studio.example.com',
    }
  );
  assert.ok(readOnlyDoc.includes('id="hidesign-sandbox-csp"'));
  assert.ok(readOnlyDoc.includes('id="hidesign-design-tokens"'));
  assert.ok(readOnlyDoc.includes('HIDESIGN_COMMENT_MODE'));
  assert.equal(
    readOnlyDoc.includes('<script data-od-edit-bridge>'),
    false,
    'Read-only preview runtime must NOT inject Direct Edit bridge.ts script'
  );
  assert.equal(
    readOnlyDoc.includes('<style data-od-edit-bridge-style>'),
    false,
    'Read-only preview runtime must NOT inject Direct Edit bridge.ts stylesheet'
  );
  assert.equal(
    readOnlyDoc.includes('data-od-edit-keyboard-guard'),
    false,
    'Read-only preview runtime must NOT inject Direct Edit keyboard guard'
  );

  // Static import decoupling checks
  const [sharePageSrc, thumbCoverSrc, previewRuntimeSrc, openDesignAppSrc] = await Promise.all([
    fs.readFile(path.join(ROOT, 'apps/web/app/share/[slug]/page.tsx'), 'utf8'),
    fs.readFile(path.join(ROOT, 'apps/web/src/components/od/ProjectThumbnailCover.tsx'), 'utf8'),
    fs.readFile(
      path.join(ROOT, 'packages/open-design-kit/src/edit-mode/previewRuntime.ts'),
      'utf8'
    ),
    fs.readFile(path.join(ROOT, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);
  assert.equal(sharePageSrc.includes("from '@hidesign/open-design-kit/edit-mode'"), false);
  assert.ok(sharePageSrc.includes("from '@hidesign/open-design-kit/preview-runtime'"));
  assert.equal(previewRuntimeSrc.includes("from './bridge'"), false);
  assert.equal(thumbCoverSrc.includes("from './VersionVisualStage'"), false);
  assert.ok(thumbCoverSrc.includes("from './SketchShapeSvg'"));
  assert.equal(openDesignAppSrc.includes("from '@hidesign/open-design-kit'"), false);
});

test('P0-C4a: S3BlobStorage enforces AbortSignal.timeout, supports S3_FORCE_PATH_STYLE virtual-hosted vs path-style URLs, and isolates S3 outages from primary project saves', async () => {
  // 1. Virtual-hosted vs path-style URL resolution & AbortSignal timeout against hung S3 server
  let lastRequestUrl = '';
  let lastHostHeader = '';
  let shouldHang = false;

  const mockS3Server = http.createServer((req, res) => {
    lastRequestUrl = req.url || '';
    lastHostHeader = String(req.headers.host || '');
    if (shouldHang) {
      // Intentionally never respond so AbortSignal.timeout triggers
      return;
    }
    req.resume();
    req.on('end', () => {
      res.writeHead(200);
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockS3Server.listen(0, '127.0.0.1', resolve));
  const addr = mockS3Server.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;

  try {
    // Path-style on loopback endpoint
    const pathStyleS3 = new S3BlobStorage({
      endpoint: `http://127.0.0.1:${port}`,
      bucket: 'studio-artifacts',
      region: 'us-east-1',
      accessKeyId: 'AKIA_TEST',
      secretAccessKey: 'SECRET_TEST',
      forcePathStyle: true,
      requestTimeoutMs: 120,
    });
    await pathStyleS3.putObject('ws-1/proj-1/index.html', '<h1>Hello</h1>');
    assert.equal(lastRequestUrl, '/studio-artifacts/ws-1/proj-1/index.html');
    assert.equal(lastHostHeader, `127.0.0.1:${port}`);

    // Virtual-hosted style URL construction check (`forcePathStyle: false` on DNS domain)
    const virtualHostedS3 = new S3BlobStorage({
      endpoint: 'https://s3.us-east-1.example.com',
      bucket: 'studio-artifacts',
      region: 'us-east-1',
      accessKeyId: 'AKIA_TEST',
      secretAccessKey: 'SECRET_TEST',
      forcePathStyle: false,
      requestTimeoutMs: 120,
    });
    const signed = (
      virtualHostedS3 as unknown as {
        signRequest: (
          m: 'PUT',
          k: string,
          b: Buffer,
          ct?: string
        ) => { url: string; headers: Record<string, string> };
      }
    ).signRequest('PUT', 'ws-1/proj-1/index.html', Buffer.from('ok'));
    assert.equal(signed.url, 'https://studio-artifacts.s3.us-east-1.example.com/ws-1/proj-1/index.html');
    assert.equal(signed.headers.host, 'studio-artifacts.s3.us-east-1.example.com');

    // Hung S3 endpoint aborts quickly via AbortSignal.timeout
    shouldHang = true;
    const t0 = Date.now();
    await assert.rejects(
      () => pathStyleS3.putObject('ws-1/proj-1/hang.html', '<h1>Hang</h1>'),
      /TimeoutError|aborted|timed out/i
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2_500, `Expected S3 timeout within ~120ms, took ${elapsed}ms`);

    // Repository saveProject & updateProjectAtomic SUCCEED even when S3 mirror hangs/fails!
    await withIsolatedEnv(
      {
        HIDESIGN_AUTH_MODE: 'none',
        S3_ENDPOINT: `http://127.0.0.1:${port}`,
        S3_BUCKET: 'studio-artifacts',
        S3_REGION: 'us-east-1',
        S3_ACCESS_KEY_ID: 'AKIA_TEST',
        S3_SECRET_ACCESS_KEY: 'SECRET_TEST',
        S3_REQUEST_TIMEOUT_MS: '80',
      },
      async () => {
        const created = await createNewProject('S3 故障隔离测试', '主存储落盘不得被对象存储拖死', {
          workspaceId: 'ws-demo',
          stage: 'prototype',
        });
        const saved = await saveProject({
          ...created,
          files: { 'index.html': '<!doctype html><html><body>Primary Saved</body></html>' },
        });
        assert.equal(
          saved.files['index.html'],
          '<!doctype html><html><body>Primary Saved</body></html>'
        );

        const updated = await updateProjectAtomic(created.id, 'ws-demo', (curr) => ({
          ...curr,
          name: 'S3 超时后依然更新成功',
        }));
        assert.equal(updated?.name, 'S3 超时后依然更新成功');
      }
    );
  } finally {
    mockS3Server.closeAllConnections?.();
    await new Promise<void>((resolve) => mockS3Server.close(() => resolve()));
  }

  // Deep /api/health readiness check in local-fs mode vs unreachable PostgreSQL
  await withIsolatedEnv({ DATABASE_URL: undefined, HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const res = await healthGet();
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      status: string;
      service: string;
      checks: { storage: { driver: string; ok: boolean } };
    };
    assert.equal(json.ok, true);
    assert.equal(json.status, 'healthy');
    assert.equal(json.service, 'hidesign-web');
    assert.equal(json.checks.storage.driver, 'local-fs');
    assert.equal(json.checks.storage.ok, true);
  });

  const deadPort = await getFreePort();
  await withIsolatedEnv(
    {
      DATABASE_URL: `postgres://postgres:invalid@127.0.0.1:${deadPort}/nonexistent`,
      HIDESIGN_AUTH_MODE: 'accounts',
    },
    async () => {
      const res = await healthGet();
      assert.equal(res.status, 503);
      const json = (await res.json()) as {
        ok: boolean;
        status: string;
        checks: { storage: { driver: string; ok: boolean; error?: string } };
      };
      assert.equal(json.ok, false);
      assert.equal(json.status, 'unhealthy');
      assert.equal(json.checks.storage.error, 'database_unreachable');
      assert.equal(
        JSON.stringify(json).includes(String(deadPort)),
        false,
        '/api/health 503 must not leak internal database host/port strings'
      );
      assert.equal(json.checks.storage.driver, 'postgres');
      assert.equal(json.checks.storage.ok, false);
    }
  );
});

const CI_PG_URL = (process.env.HIDESIGN_CI_POSTGRES_URL || '').trim();
const LOCAL_PG_BINS = CI_PG_URL ? null : findPostgresBinaries();

test(
  'P0-C4b: Real PostgreSQL end-to-end verification (db-migrate 0000..0003, summary_json write & NULL backfill without state_json list scan, SQL cursor pagination, atomic quota, vault rotation, and deep /api/health)',
  {
    skip: (!CI_PG_URL && !LOCAL_PG_BINS) || process.env.SKIP_PG_E2E === '1',
  },
  async () => {
    let ephemeralRoot = '';
    let pgDataDir = '';
    let pgStarted = false;
    let activeDbUrl = CI_PG_URL;

    if (!activeDbUrl && LOCAL_PG_BINS) {
      ephemeralRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-p0c-pg-'));
      pgDataDir = path.join(ephemeralRoot, 'data');
      const pgSockDir = path.join(ephemeralRoot, 'sock');
      const pgLogFile = path.join(ephemeralRoot, 'postgres.log');
      await fs.mkdir(pgSockDir, { recursive: true });
      const pgPort = await getFreePort();

      execFileSync(
        LOCAL_PG_BINS.initdb,
        ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--no-locale', '--encoding=UTF8'],
        { stdio: 'pipe' }
      );
      execFileSync(
        LOCAL_PG_BINS.pgCtl,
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
      activeDbUrl = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;
    }

    try {
      // Run full db-migrate.mjs (0000..0003) idempotently
      execFileSync(process.execPath, [path.join(ROOT, 'scripts/db-migrate.mjs')], {
        env: { ...process.env, DATABASE_URL: activeDbUrl },
        stdio: 'pipe',
      });

      const wsId = `ws-p0c-pg-${Date.now()}`;
      await withIsolatedEnv(
        {
          DATABASE_URL: activeDbUrl,
          HIDESIGN_AUTH_MODE: 'accounts',
          HIDESIGN_DAILY_RUN_LIMIT: '3',
          HIDESIGN_ENCRYPTION_KEY: undefined,
        },
        async () => {
          assert.ok(getPgDb(), 'Expected active Drizzle PostgreSQL connection');

          // 1. Deep /api/health reports PostgreSQL healthy (HTTP 200)
          const healthRes = await healthGet();
          assert.equal(healthRes.status, 200);
          const healthJson = (await healthRes.json()) as {
            ok: boolean;
            checks: { storage: { driver: string; ok: boolean; latencyMs?: number } };
          };
          assert.equal(healthJson.ok, true);
          assert.equal(healthJson.checks.storage.driver, 'postgres');
          assert.equal(healthJson.checks.storage.ok, true);

          // 2. Save 4 projects in PostgreSQL (including 2 sharing identical updatedAt for tie-breaker cursor test)
          const createdIds: string[] = [];
          const timestamps = [
            '2026-12-20T10:00:00.000Z',
            '2026-12-21T10:00:00.000Z',
            '2026-12-21T10:00:00.000Z',
            '2026-12-22T10:00:00.000Z',
          ];
          for (let i = 0; i < 4; i += 1) {
            const p = await createNewProject(`PG 项目 ${i + 1}`, `PG 简报 ${i + 1}`, {
              workspaceId: wsId,
              stage: 'prototype',
            });
            const saved = await saveProject(
              {
                ...p,
                files: {
                  'index.html': `<!doctype html><html><body><h1>PG ${i + 1}</h1></body></html>`,
                  'sub.html': '<!doctype html><html><body>Sub</body></html>',
                },
                updatedAt: timestamps[i],
              },
              { preserveUpdatedAt: true }
            );
            createdIds.push(saved.id);
          }

          const rawSql = postgres(activeDbUrl, { max: 1 });
          try {
            // Confirm summary_json was populated on write
            const initialRows = await rawSql`
              SELECT id, (summary_json IS NOT NULL) AS has_summary
              FROM projects
              WHERE workspace_id = ${wsId}
            `;
            assert.equal(initialRows.length, 4);
            assert.ok(initialRows.every((r) => r.has_summary === true));

            // Simulate a pre-0003 legacy row by NULLing summary_json on the newest project
            await rawSql`
              UPDATE projects
              SET summary_json = NULL
              WHERE id = ${createdIds[3]}
            `;

            // Walk paginated summaries via PostgreSQL SQL cursor (limit=2) -> transparently backfills NULL row!
            const page1 = await listProjectSummariesPage(wsId, { limit: 2 });
            assert.equal(page1.items.length, 2);
            assert.equal(page1.hasMore, true);
            assert.ok(page1.nextCursor);
            assert.equal(page1.items[0].id, createdIds[3]);
            assert.equal(page1.items[0].screenCount, 2);

            const page2 = await listProjectSummariesPage(wsId, {
              limit: 2,
              cursor: page1.nextCursor,
            });
            assert.equal(page2.items.length, 2);
            assert.equal(page2.hasMore, false);
            assert.equal(page2.nextCursor, null);

            const combinedIds = [...page1.items, ...page2.items].map((s) => s.id);
            assert.equal(new Set(combinedIds).size, 4, 'SQL cursor pagination must visit all 4 rows uniquely');

            // Verify legacy NULL row was transparently backfilled in PostgreSQL!
            const [backfilledRow] = await rawSql`
              SELECT (summary_json IS NOT NULL) AS has_summary
              FROM projects
              WHERE id = ${createdIds[3]}
            `;
            assert.equal(backfilledRow?.has_summary, true);
          } finally {
            await rawSql.end({ timeout: 2 });
          }

          // 3. Real PostgreSQL atomic daily run quota reservation under concurrent burst
          const burst = await Promise.all(
            Array.from({ length: 7 }, () => reservePersistentWorkspaceRunQuota(wsId))
          );
          assert.equal(burst.filter((b) => b.allowed).length, 3);
          assert.equal(burst.filter((b) => !b.allowed).length, 4);
          const afterTokens = await recordIncrementalWorkspaceTokens(wsId, 2_450);
          assert.equal(afterTokens.agentRuns, 3);
          assert.equal(afterTokens.estimatedTokens, 2_450);

          // 4. Real PostgreSQL vault key rotation (none-mode local default key -> accounts-mode explicit production key)
          const fakeKey = ['sk-pg-rotate', 'test', '998877665544'].join('-');
          process.env.HIDESIGN_AUTH_MODE = 'none';
          await saveWorkspaceByokSecret(wsId, {
            provider: 'anthropic',
            model: 'claude-sonnet-4-20250514',
            apiKey: fakeKey,
          });
          process.env.HIDESIGN_AUTH_MODE = 'accounts';
          const newExplicitSecret = 'pg-production-master-key-2026-rotate-verified-99';
          const rotated = await rotateAllWorkspaceVaultKeys({
            newKey: newExplicitSecret,
          });
          assert.equal(rotated.backend, 'postgres');
          assert.ok(rotated.workspacesRotated >= 1);
          assert.ok(rotated.usedLegacyFallbackCount >= 1);
          process.env.HIDESIGN_ENCRYPTION_KEY = newExplicitSecret;
          const decryptedAfterPgRotate = await getWorkspaceByokConfig(wsId);
          assert.equal(decryptedAfterPgRotate?.apiKey, fakeKey);

          // 5. Real PostgreSQL users.preferred_locale & notifications.meta_json round-trip
          process.env.HIDESIGN_ALLOW_SIGNUP = 'true';
          const reg = await registerUser({
            email: `pg-en-${Date.now()}@example.com`,
            name: 'PG English Member',
            password: 'StrongPassword#2026',
            preferredLocale: 'en',
          });
          assert.equal(reg.user.preferredLocale, 'en');
          await createNotifications([
            {
              userId: reg.user.id,
              workspaceId: reg.user.workspaceId,
              type: 'comment_mention',
              title: 'Lin 在「「星河」冷链台」中 @提到了你',
              body: 'Check contrast',
              actorName: 'Lin',
              projectId: createdIds[0],
              projectName: '「星河」冷链台',
              meta: { isPublicShare: true },
            },
          ]);
          const listedNotifs = await listUserNotifications(reg.user.id);
          assert.equal(listedNotifs.notifications.length, 1);
          assert.equal(listedNotifs.notifications[0].meta?.isPublicShare, true);

          // 6. Review Regression: SQL keyset cursor pagination with identical updated_at timestamps & inverted created_at vs id order never skips rows
          const tieWs = 'ws-pg-tie-cursor';
          const tieIso = '2026-06-15T12:00:00.000Z';
          const tieA = await createNewProject('Tie Low ID', 'Newer created_at, lower lexical id', {
            workspaceId: tieWs,
          });
          const tieB = await createNewProject('Tie High ID', 'Older created_at, higher lexical id', {
            workspaceId: tieWs,
          });
          await saveProject(
            {
              ...tieA,
              id: 'proj-tie-100',
              shareSlug: 'tie-share-slug-100-unique-token-p0c',
              updatedAt: tieIso,
            },
            { preserveUpdatedAt: true }
          );
          await saveProject(
            {
              ...tieB,
              id: 'proj-tie-900',
              shareSlug: 'tie-share-slug-900-unique-token-p0c',
              updatedAt: tieIso,
            },
            { preserveUpdatedAt: true }
          );
          // Force inverted created_at in PostgreSQL: proj-tie-100 has NEWER created_at than proj-tie-900 while sharing identical updated_at!
          const tieSql = postgres(activeDbUrl, { max: 1 });
          try {
            await tieSql`DELETE FROM projects WHERE workspace_id = ${tieWs} AND id NOT IN ('proj-tie-100', 'proj-tie-900')`;
            await tieSql`UPDATE projects SET created_at = '2026-06-15T11:59:00.000Z', updated_at = ${tieIso} WHERE id = 'proj-tie-100'`;
            await tieSql`UPDATE projects SET created_at = '2026-06-15T11:01:00.000Z', updated_at = ${tieIso} WHERE id = 'proj-tie-900'`;
          } finally {
            await tieSql.end({ timeout: 2 });
          }

          const tiePage1 = await listProjectSummariesPage(tieWs, { limit: 1 });
          assert.equal(tiePage1.items.length, 1);
          assert.equal(tiePage1.items[0].id, 'proj-tie-900');
          assert.equal(tiePage1.hasMore, true);
          assert.ok(tiePage1.nextCursor);

          const tiePage2 = await listProjectSummariesPage(tieWs, {
            limit: 1,
            cursor: tiePage1.nextCursor,
          });
          assert.equal(
            tiePage2.items.length,
            1,
            'Second page must NOT skip equal-updatedAt sibling with inverted created_at'
          );
          assert.equal(tiePage2.items[0].id, 'proj-tie-100');
          assert.equal(tiePage2.hasMore, false);
        }
      );
    } finally {
      await closePgDb().catch(() => undefined);
      if (pgStarted && LOCAL_PG_BINS && pgDataDir) {
        try {
          execFileSync(LOCAL_PG_BINS.pgCtl, ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
            stdio: 'pipe',
          });
        } catch {
          // ignore shutdown errors
        }
      }
      if (ephemeralRoot) {
        await fs.rm(ephemeralRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
);
