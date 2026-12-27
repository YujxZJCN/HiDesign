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
  ensureEnglishExactCatalogLoaded,
  type AssetCatalog,
  type ProjectRecord,
  type WorkspaceBrandAssetRecord,
} from '../packages/shared/src/index';
import {
  createNewProject,
  createPersonalAccessToken,
  flushPendingProjectStoreWrites,
  restoreTrashedProject,
  saveProject,
  softDeleteProject,
} from '../packages/db/src/index';
import { findHeadlessBrowserBinary } from '../packages/agent-core/src/websiteBrowserCapture';
import { buildManualEditBridge } from '../packages/open-design-kit/src/edit-mode/bridge';
import { buildFigmaPasteableSvgFromTarget } from '../packages/open-design-kit/src/edit-mode/figmaSvg';
import type { ManualEditTarget } from '../packages/open-design-kit/src/edit-mode/types';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import {
  buildInteractiveNextJsBundle,
  buildInteractiveVue3Bundle,
  screenFilePathToRoute,
} from '../apps/web/src/lib/interactiveCodeExporter';
import {
  buildHiDesignProjectArchiveJson,
  buildMergedProductSpecDocument,
  buildStructuredPrdMarkdown,
} from '../apps/web/src/lib/productSpecExporter';
import {
  API_BODY_LIMIT_ASSETS_BYTES,
  API_BODY_LIMIT_AUTH_BYTES,
  API_BODY_LIMIT_IMPORT_BYTES,
  API_BODY_LIMIT_MULTIMODAL_BYTES,
  resolveApiBodyLimitBytes,
} from '../apps/web/src/lib/requestBodyLimit';
// @ts-expect-error server.mjs is plain ESM JS
import { resolveServerApiBodyLimitBytes } from '../apps/web/server.mjs';
import { GET as exportProjectGet } from '../apps/web/app/api/projects/[id]/export/route';
import { POST as aiTranspilePost } from '../apps/web/app/api/projects/[id]/export/ai-transpile/route';
import { POST as importProjectPost } from '../apps/web/app/api/projects/import/route';
import { POST as mcpPost } from '../apps/web/app/api/mcp/route';
import { AccountWorkspacePanel } from '../apps/web/src/components/od/AccountWorkspacePanel';
import { BrandAssetsModal } from '../apps/web/src/components/od/BrandAssetsModal';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView';
import { ManualEditPanel } from '../apps/web/src/components/od/ManualEditPanel';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace';
import { PrototypeFlowCanvas } from '../apps/web/src/components/od/PrototypeFlowCanvas';
import { ShareHandoffModal } from '../apps/web/src/components/StudioModals';

const CJK_RE = /[\u4e00-\u9fff]/;

const ISOLATED_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'hidesign-p1b-cross-audit-')
);
process.env.HIDESIGN_DATA_DIR = ISOLATED_DATA_DIR;

test.after(async () => {
  await flushPendingProjectStoreWrites(ISOLATED_DATA_DIR).catch(() => undefined);
  await fsp.rm(ISOLATED_DATA_DIR, { recursive: true, force: true }).catch(() => undefined);
});

function assertZeroCjkMarkup(label: string, html: string): void {
  const cleaned = html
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

test('Cross-PR Audit 1: /api/mcp supports JSON-RPC 2.0 batch arrays, notifications-only 202, CORS parse errors, and 30-day Trash soft-delete isolation', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-p1b-mcp-trash-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';

  try {
    const createdProj = await createNewProject(
      'Cross-PR Handoff App',
      'Unified PM + Designer + FE handoff workspace',
      { workspaceId: 'ws-demo', stage: 'prototype', designSystemSlug: 'claude' }
    );
    const seeded = await saveProject({
      ...createdProj,
      lifecycleStatus: 'in_review',
      folder: 'Core Platform',
      tags: ['p1b', 'mcp'],
      productGraph: {
        ...createdProj.productGraph,
        screens: [
          {
            id: 'scr-1',
            code: '01',
            title: 'Home',
            filePath: 'index.html',
            route: '/',
            purpose: 'Landing dashboard',
          },
        ],
      },
      files: {
        'index.html':
          '<!doctype html><html><body><main><h1 data-od-id="hero-h1">Initial Heading</h1><button data-od-id="cta-btn">Launch</button></main></body></html>',
      },
    });

    const { token: pat } = await createPersonalAccessToken({
      userId: 'self-hosted-owner',
      workspaceId: 'ws-demo',
      name: 'Audit Write PAT',
      scopes: ['read', 'write'],
      expiresInDays: 30,
    });

    // 1. JSON-RPC 2.0 batch array mixing requests + notification
    const batchRes = await mcpPost(
      new Request('http://localhost:3000/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat}`,
        },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'list_projects', arguments: {} },
          },
        ]),
      })
    );
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.headers.get('access-control-allow-origin'), '*');
    const batchJson = (await batchRes.json()) as Array<{
      id: number;
      result?: any;
      error?: any;
    }>;
    assert.ok(Array.isArray(batchJson));
    assert.equal(batchJson.length, 3, 'Notification in batch must not emit a response entry');
    assert.deepEqual(
      batchJson.map((r) => r.id),
      [1, 2, 3]
    );
    assert.equal(batchJson[0].result.serverInfo.name, 'hidesign-mcp-handoff');
    assert.ok(Array.isArray(batchJson[1].result.tools));
    const listedPayload = JSON.parse(batchJson[2].result.content[0].text);
    assert.equal(listedPayload.projects.length, 1);
    assert.equal(listedPayload.projects[0].id, seeded.id);

    // 2. Notifications-only batch returns 202 Accepted
    const notifBatchRes = await mcpPost(
      new Request('http://localhost:3000/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat}`,
        },
        body: JSON.stringify([
          { jsonrpc: '2.0', method: 'notifications/initialized' },
        ]),
      })
    );
    assert.equal(notifBatchRes.status, 202);
    assert.equal(notifBatchRes.headers.get('access-control-allow-origin'), '*');

    // 3. Invalid primitive inside batch + malformed JSON parse error carry CORS headers and JSON-RPC error codes
    const mixedInvalidRes = await mcpPost(
      new Request('http://localhost:3000/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat}`,
        },
        body: JSON.stringify([123, { jsonrpc: '2.0', id: 9, method: 'ping' }]),
      })
    );
    assert.equal(mixedInvalidRes.status, 200);
    const mixedInvalidJson = (await mixedInvalidRes.json()) as Array<any>;
    assert.equal(mixedInvalidJson.length, 2);
    assert.equal(mixedInvalidJson[0].error.code, -32600);
    assert.equal(mixedInvalidJson[1].id, 9);

    const badJsonRes = await mcpPost(
      new Request('http://localhost:3000/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat}`,
          'X-HiDesign-Locale': 'en',
        },
        body: '{broken-json',
      })
    );
    assert.equal(badJsonRes.status, 400);
    assert.equal(badJsonRes.headers.get('access-control-allow-origin'), '*');
    const badJsonPayload = (await badJsonRes.json()) as any;
    assert.equal(badJsonPayload.error.code, -32700);
    assert.equal(CJK_RE.test(badJsonPayload.error.message), false);

    // 4. Soft-deleting project into 30-day Trash Bin (#36) immediately isolates it from MCP (#38), Export (#36/#37/#38), and AI-Transpile (#38)
    await softDeleteProject(seeded.id, 'ws-demo');

    const mcpAfterTrash = await mcpPost(
      new Request('http://localhost:3000/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat}`,
        },
        body: JSON.stringify([
          {
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: { name: 'list_projects', arguments: {} },
          },
          {
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: {
              name: 'patch_screen_element',
              arguments: { projectId: seeded.id, odId: 'hero-h1', text: 'Should Reject' },
            },
          },
        ]),
      })
    );
    const afterTrashBatch = (await mcpAfterTrash.json()) as Array<any>;
    assert.equal(JSON.parse(afterTrashBatch[0].result.content[0].text).projects.length, 0);
    assert.equal(afterTrashBatch[1].result.isError, true);

    const exportTrashedRes = await exportProjectGet(
      new Request(`http://localhost:3000/api/projects/${seeded.id}/export?format=nextjs-zip`),
      { params: Promise.resolve({ id: seeded.id }) }
    );
    assert.equal(exportTrashedRes.status, 404);

    const transpileTrashedRes = await aiTranspilePost(
      new Request(`http://localhost:3000/api/projects/${seeded.id}/export/ai-transpile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ framework: 'react-nextjs' }),
      }),
      { params: Promise.resolve({ id: seeded.id }) }
    );
    assert.equal(transpileTrashedRes.status, 404);

    // 5. Restoring from Trash (#36) re-enables MCP live patching (#38) & `.hidesign.json` archive round-trip
    await restoreTrashedProject(seeded.id, 'ws-demo');
    const patchAfterRestore = await mcpPost(
      new Request('http://localhost:3000/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'patch_screen_element',
            arguments: { projectId: seeded.id, odId: 'hero-h1', text: 'Restored & Synced' },
          },
        }),
      })
    );
    const patchAfterRestoreJson = (await patchAfterRestore.json()) as any;
    assert.equal(patchAfterRestoreJson.result.isError, undefined);

    const archiveExportRes = await exportProjectGet(
      new Request(`http://localhost:3000/api/projects/${seeded.id}/export?format=hidesign-json`),
      { params: Promise.resolve({ id: seeded.id }) }
    );
    assert.equal(archiveExportRes.status, 200);
    const archiveText = await archiveExportRes.text();
    const importRes = await importProjectPost(
      new Request('http://localhost:3000/api/projects/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archive: JSON.parse(archiveText) }),
      })
    );
    assert.equal(importRes.status, 201);
    const importedBody = (await importRes.json()) as { project: ProjectRecord };
    assert.equal(importedBody.project.lifecycleStatus, 'in_review');
    assert.equal(importedBody.project.folder, 'Core Platform');
    assert.deepEqual(importedBody.project.tags, ['p1b', 'mcp']);
    assert.match(importedBody.project.files['index.html'], /Restored &amp; Synced|Restored & Synced/);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Cross-PR Audit 2: Split-View CodeMirror 6 inspectOnly bridge contract & ProjectRightWorkspace editMode write guards', () => {
  const bridgeScript = buildManualEditBridge(false, 'http://localhost:3000');
  assert.match(bridgeScript, /var inspectOnly = false;/);
  assert.match(bridgeScript, /inspectOnly = !!ev\.data\.inspectOnly;/);
  assert.match(
    bridgeScript,
    /document\.documentElement\.toggleAttribute\('data-od-inspect-only', enabled && inspectOnly\);/
  );
  assert.match(bridgeScript, /if \(!enabled \|\| inspectOnly \|\| activeTextEdit\) return;/);
  assert.match(bridgeScript, /document\.addEventListener\('dblclick', function\(ev\)\{\s*if \(!enabled \|\| inspectOnly\) return;/);
  assert.match(bridgeScript, /window\.addEventListener\('keydown', function\(ev\)\{\s*if \(!enabled \|\| inspectOnly\) return;/);
  assert.match(bridgeScript, /document\.addEventListener\('drop', function\(ev\)\{\s*if \(!enabled \|\| inspectOnly \|\| !ev\.dataTransfer\) return;/);

  const prwSource = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  assert.match(prwSource, /const isIframeInspectOnly = effectiveIframeInspectMode && !isIframeDirectEditWritable;/);
  assert.match(prwSource, /type: 'od-edit-mode',\s*enabled: effectiveIframeInspectMode,\s*inspectOnly: isIframeInspectOnly/);
  for (const msgType of [
    'od-edit-text-session',
    'od-edit-text-input',
    'od-edit-text-commit',
    'od-edit-drag-commit',
    'od-edit-history-hotkey',
    'od-edit-delete-hotkey',
    'od-edit-duplicate-hotkey',
    'od-edit-reorder-commit',
    'od-edit-drop-insert',
  ]) {
    const escaped = msgType.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const guardRe = new RegExp(
      `msg\\.type === '${escaped}'[\\s\\S]{0,180}!state\\.canWriteProject[\\s\\S]{0,60}!state\\.editMode`
    );
    assert.match(prwSource, guardRe, `Expected !state.editMode guard on ${msgType}`);
  }

  const modalsSource = fs.readFileSync(
    path.join(process.cwd(), 'apps/web/src/components/StudioModals.tsx'),
    'utf8'
  );
  assert.match(
    modalsSource,
    /\$\{project\.id\}::react-nextjs::\$\{effectiveFilePath\}::\$\{activeHtmlSig\}/,
    'Expected ShareHandoffModal AI transpile cache key to isolate project.id and activeHtmlSig'
  );
});

test('Cross-PR Audit 3: Custom entry screen Next.js/Vue 3 route uniqueness, Figma root <svg> normalization, and API body limit parity', () => {
  // 1. Custom entryFilePath !== 'index.html' must never map both screens to '/'
  assert.equal(screenFilePathToRoute('dashboard.html', 'dashboard.html'), '/');
  assert.equal(screenFilePathToRoute('index.html', 'dashboard.html'), '/index');
  assert.equal(screenFilePathToRoute('index.html', 'index.html'), '/');

  const nowIso = new Date().toISOString();
  const customEntryProject: ProjectRecord = {
    id: 'proj-custom-entry',
    workspaceId: 'ws-demo',
    name: 'Custom Entry Suite',
    slug: 'custom-entry-suite',
    activeStage: 'prototype',
    activeScreenFilePath: 'dashboard.html',
    shareSlug: 'share-custom-entry-1234567890',
    shareEnabled: false,
    sketchSceneJson: '{}',
    productGraph: {
      brief: 'Multi-page app with dashboard.html set as entry screen',
      activeTensionId: '',
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      prototypeConfig: {
        architecture: 'multi-page',
        entryFilePath: 'dashboard.html',
      },
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      tensionCards: [],
      genuiSurfaces: [],
      screens: [
        {
          id: 's-dash',
          code: '01',
          title: 'Dashboard',
          filePath: 'dashboard.html',
          route: '/',
          purpose: 'Custom primary entry',
        },
        {
          id: 's-idx',
          code: '02',
          title: 'Legacy Landing',
          filePath: 'index.html',
          route: '/index',
          purpose: 'Secondary marketing page',
        },
      ],
    },
    files: {
      'dashboard.html':
        '<!doctype html><html><body><main><h1>Primary Dashboard</h1><a href="index.html">Landing</a></main></body></html>',
      'index.html':
        '<!doctype html><html><body><main><h1>Marketing Index</h1><a href="dashboard.html">Enter App</a></main></body></html>',
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: nowIso,
  };

  const nextEntries = buildInteractiveNextJsBundle({
    project: customEntryProject,
    tokensCss: ':root { --bg: #ffffff; --fg: #181715; }',
  });
  const nextEntryNames = nextEntries.map((e) => e.name);
  assert.equal(
    new Set(nextEntryNames).size,
    nextEntryNames.length,
    `Next.js ZIP entries must have zero duplicate paths: ${nextEntryNames.join(', ')}`
  );
  assert.ok(nextEntryNames.includes('nextjs/app/page.tsx'));
  assert.ok(nextEntryNames.includes('nextjs/app/index/page.tsx'));

  const vueEntries = buildInteractiveVue3Bundle({
    project: customEntryProject,
    tokensCss: ':root { --bg: #ffffff; --fg: #181715; }',
  });
  const vueRouter = vueEntries.find((e) => e.name === 'vue/src/router/index.ts')?.content || '';
  assert.match(vueRouter, /path: "\/"/);
  assert.match(vueRouter, /path: "\/index"/);

  // 2. Figma SVG copy on root <svg> with child <rect width="20"> must still inject root width/height & strip scripts/data-od-*
  const svgTarget: ManualEditTarget = {
    id: 'od-el-7',
    kind: 'container',
    label: 'Brand Icon',
    tagName: 'svg',
    className: 'h-6 w-6',
    text: '',
    rect: { x: 0, y: 0, width: 32, height: 32 },
    fields: {},
    attributes: {},
    styles: {
      color: '#d97757',
    } as any,
    isLayoutContainer: false,
    outerHtml:
      '<svg viewBox="0 0 24 24" data-od-id="od-el-7" data-od-edit-selected="true" onclick="alert(1)"><script>evil()</script><rect x="2" y="2" width="20" height="20" stroke="currentColor" /></svg>',
  };
  const figmaSvg = buildFigmaPasteableSvgFromTarget(svgTarget);
  assert.match(figmaSvg, /^<svg\b[^>]*\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(figmaSvg, /^<svg\b[^>]*\bwidth="32"/);
  assert.match(figmaSvg, /^<svg\b[^>]*\bheight="32"/);
  assert.doesNotMatch(figmaSvg, /<script/i);
  assert.doesNotMatch(figmaSvg, /onclick=/i);
  assert.doesNotMatch(figmaSvg, /data-od-/i);
  assert.match(figmaSvg, /stroke="#d97757"/);

  // 2b. Legacy persisted ProjectRecords missing tensionCards / genuiSurfaces / comments / critiques never throw in PRD/Spec/Archive exporters
  const legacyPersistedProject = {
    id: 'proj-legacy-shape',
    workspaceId: 'ws-demo',
    name: 'Legacy Persisted Project',
    slug: 'legacy-persisted-project',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'share-legacy-shape-12345',
    shareEnabled: true,
    sketchSceneJson: '{}',
    productGraph: {
      brief: 'Legacy project saved before tensionCards array',
      designSystemSlug: 'linear.app',
      tweaks: { themePolarity: 'auto', darkMode: false },
      designTensions: [
        {
          id: 'legacy-t1',
          title: 'Compact Ops',
          tagline: 'High density',
          persona: 'SRE',
          differentiator: 'Fast triage',
          recommendedDesignSystem: 'linear.app',
        },
      ],
      activeTensionId: 'legacy-t1',
      screens: [
        { id: 's1', code: '01', title: 'Overview', filePath: 'index.html', route: '/', purpose: 'Main' },
      ],
    },
    files: {
      'index.html': '<!doctype html><html><body><h1>Legacy Ops</h1></body></html>',
    },
    updatedAt: nowIso,
  } as unknown as ProjectRecord;

  const legacyPrd = buildStructuredPrdMarkdown(legacyPersistedProject, {
    tokensCss: ':root { --bg: #fff; }',
    locale: 'en',
  });
  assert.match(legacyPrd, /Compact Ops/);
  const legacySpec = buildMergedProductSpecDocument(legacyPersistedProject, {
    tokensCss: ':root { --bg: #fff; }',
    locale: 'en',
  });
  assert.match(legacySpec.html, /Legacy Persisted Project/);
  const legacyArchive = JSON.parse(buildHiDesignProjectArchiveJson(legacyPersistedProject));
  assert.equal(legacyArchive.project.productGraph.tensionCards.length, 1);

  // 3. API body limit parity between Next.js route helper and custom production server.mjs
  const checkedRoutes: Array<[string, string, number | null]> = [
    ['/api/mcp', 'POST', API_BODY_LIMIT_IMPORT_BYTES],
    ['/api/workspace/brand-assets', 'POST', API_BODY_LIMIT_ASSETS_BYTES],
    ['/api/workspace/brand-assets/ba-1', 'DELETE', API_BODY_LIMIT_DEFAULT_OR_CHECK()],
    ['/api/projects/import', 'POST', API_BODY_LIMIT_MULTIMODAL_BYTES],
    ['/api/projects/trash', 'DELETE', API_BODY_LIMIT_MULTIMODAL_BYTES],
    ['/api/settings/pats', 'POST', API_BODY_LIMIT_AUTH_BYTES],
    ['/api/settings/pats/pat-1', 'DELETE', API_BODY_LIMIT_AUTH_BYTES],
    ['/api/projects/proj-1/export/ai-transpile', 'POST', API_BODY_LIMIT_AUTH_BYTES],
  ];
  for (const [pathname, method, expected] of checkedRoutes) {
    assert.equal(resolveApiBodyLimitBytes(pathname, method), expected, `requestBodyLimit ${pathname}`);
    assert.equal(
      resolveServerApiBodyLimitBytes(pathname, method),
      expected,
      `server.mjs ${pathname}`
    );
  }
});

function API_BODY_LIMIT_DEFAULT_OR_CHECK(): number {
  return 1024 * 1024;
}

test('Cross-PR Audit 4: Bilingual zh/en zero-CJK SSR parity & Viewer RBAC PAT scope across all P1-B UI surfaces', async () => {
  await ensureEnglishExactCatalogLoaded();

  const nowIso = new Date().toISOString();
  const sampleProj: ProjectRecord = {
    id: 'proj-i18n-p1b',
    workspaceId: 'ws-1',
    name: 'Nova Studio',
    slug: 'nova-studio',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'share-nova-studio-123456789012345',
    shareEnabled: true,
    lifecycleStatus: 'in_review',
    folder: 'Growth',
    tags: ['q1', 'web'],
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: 'Product growth & conversion workspace.',
      activeTensionId: '',
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      tensionCards: [],
      genuiSurfaces: [],
      screens: [
        { id: 's1', code: '01', title: 'Overview', filePath: 'index.html', route: '/', purpose: 'Home' },
        { id: 's2', code: '02', title: 'Billing', filePath: 'billing.html', route: '/billing', purpose: 'Plans' },
      ],
    },
    files: {
      'index.html':
        '<!doctype html><html><body><a href="billing.html">Billing</a><a href="missing.html">Missing</a></body></html>',
      'billing.html':
        '<!doctype html><html><body><a href="index.html">Overview</a></body></html>',
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: nowIso,
  };
  const trashedProj: ProjectRecord = {
    ...sampleProj,
    id: 'proj-trashed-p1b',
    name: 'Retired Experiment',
    deletedAt: nowIso,
  };
  const brandAssets: WorkspaceBrandAssetRecord[] = [
    {
      id: 'ba-logo',
      workspaceId: 'ws-1',
      kind: 'logo',
      name: 'Nova Mark',
      slug: 'nova-mark',
      mimeType: 'image/svg+xml',
      byteSize: 640,
      dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'ba-font',
      workspaceId: 'ws-1',
      kind: 'font',
      name: 'Nova Sans',
      slug: 'nova-sans',
      fontFamily: 'Nova Sans',
      mimeType: 'font/woff2',
      byteSize: 4096,
      dataUrl: 'data:font/woff2;base64,AAAA',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
  const catalog: AssetCatalog = {
    designSystems: [
      {
        id: 'claude',
        slug: 'claude',
        name: 'Claude Editorial',
        category: 'Editorial',
        description: 'Warm editorial system',
        swatch: { accent: '#d97757', bg: '#faf9f6', ink: '#141413' },
        files: ['DESIGN.md', 'tokens.css'],
      },
    ],
    templates: [],
  };
  const noop = () => {};
  const asyncNoop = async () => {};

  const renderEn = (node: React.ReactElement) =>
    renderToStaticMarkup(React.createElement(I18nProvider, { initialLocale: 'en' }, node));

  assertZeroCjkMarkup(
    'EntryHomeView:home',
    renderEn(
      React.createElement(EntryHomeView, {
        railOpen: true,
        onCloseRail: noop,
        section: 'home',
        projects: [sampleProj],
        trashedProjects: [trashedProj],
        trashedCount: 1,
        trashLoading: false,
        catalog,
        tokensBySlug: {},
        isLiveModel: true,
        modelLabel: 'Claude',
        creating: false,
        projectSort: 'updated-desc',
        onChangeProjectSort: noop,
        projectSearch: '',
        onChangeProjectSearch: noop,
        heroSelectedDs: 'claude',
        onChangeHeroSelectedDs: noop,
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
        importingProject: false,
        onCreateFromHero: asyncNoop,
        onPreviewDesignSystem: noop,
        onOpenCreateDesignSystem: noop,
        onOpenBrandAssetsModal: noop,
        brandAssetCount: 2,
      })
    )
  );

  assertZeroCjkMarkup(
    'EntryHomeView:trash',
    renderEn(
      React.createElement(EntryHomeView, {
        railOpen: true,
        onCloseRail: noop,
        section: 'trash',
        projects: [sampleProj],
        trashedProjects: [trashedProj],
        trashedCount: 1,
        trashLoading: false,
        catalog,
        tokensBySlug: {},
        isLiveModel: true,
        modelLabel: 'Claude',
        creating: false,
        projectSort: 'updated-desc',
        onChangeProjectSort: noop,
        projectSearch: '',
        onChangeProjectSearch: noop,
        heroSelectedDs: 'claude',
        onChangeHeroSelectedDs: noop,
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
        importingProject: false,
        onCreateFromHero: asyncNoop,
        onPreviewDesignSystem: noop,
        onOpenCreateDesignSystem: noop,
        onOpenBrandAssetsModal: noop,
        brandAssetCount: 2,
      })
    )
  );

  assertZeroCjkMarkup(
    'BrandAssetsModal',
    renderEn(
      React.createElement(BrandAssetsModal, {
        open: true,
        assets: brandAssets,
        canWrite: true,
        activeTargetTag: 'img',
        onApplyAssetToTarget: noop,
        onUploadAsset: asyncNoop,
        onDeleteAsset: asyncNoop,
        onClose: noop,
      })
    )
  );

  assertZeroCjkMarkup(
    'PrototypeFlowCanvas',
    renderEn(
      React.createElement(PrototypeFlowCanvas, {
        project: sampleProj,
        activeFilePath: 'index.html',
        tokensCss: ':root { --bg: #fff; --accent: #111; }',
        canWriteProject: true,
        isLiveModel: true,
        agentBusy: false,
        onSelectScreen: noop,
        onCreateBrokenLinkScreen: noop,
      })
    )
  );

  assertZeroCjkMarkup(
    'ManualEditPanel',
    renderEn(
      React.createElement(ManualEditPanel, {
        target: {
          id: 'od-el-1',
          kind: 'text',
          label: 'Primary CTA',
          tagName: 'button',
          className: 'btn',
          text: 'Get Started',
          isLayoutContainer: true,
          rect: { x: 0, y: 0, width: 140, height: 42 },
          styles: { color: '#111111', backgroundColor: '#ffffff', fontSize: '14px', borderRadius: '8px' } as any,
          fields: { text: 'Get Started' },
          attributes: {},
          ancestors: [],
          children: [],
          outerHtml: '<button class="btn">Get Started</button>',
        },
        selectedIds: ['od-el-1', 'od-el-2'],
        tokensCss: ':root { --bg: #ffffff; --fg: #111111; --accent: #d97757; --radius-md: 8px; }',
        componentsHtml: '<button class="btn">Button</button>',
        brandAssets,
        flowReorderMode: true,
        onToggleFlowReorderMode: noop,
        onOpenBrandAssetsModal: noop,
        contextKey: 'proj-i18n-p1b:index.html',
        historyRev: 1,
        onPreviewStyles: noop,
        onPreviewText: noop,
        onPreviewAttributes: noop,
        onPreviewImage: noop,
        onApplyPatch: noop,
        onSelectTargetById: noop,
        onRemoveTarget: noop,
        onQuoteTarget: noop,
        canUndo: true,
        canRedo: true,
        onUndo: noop,
        onRedo: noop,
        onClose: noop,
      })
    )
  );

  assertZeroCjkMarkup(
    'ProjectRightWorkspace:splitCode',
    renderEn(
      React.createElement(ProjectRightWorkspace, {
        project: sampleProj,
        stage: 'prototype',
        chatCollapsed: false,
        catalog,
        designMd: '# Design',
        tokensCss: ':root { --bg: #fff; }',
        brandAssets,
        onOpenBrandAssetsModal: noop,
        saving: false,
        agentBusy: false,
        openCritiqueCount: 0,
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
        defaultShowCode: true,
        defaultShowFiles: true,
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

  assertZeroCjkMarkup(
    'ShareHandoffModal',
    renderEn(
      React.createElement(ShareHandoffModal, {
        open: true,
        project: sampleProj,
        designSystem: catalog.designSystems[0],
        designMd: '# Design',
        tokensCss: ':root { --bg: #fff; }',
        onClose: noop,
      })
    )
  );

  const viewerAccountHtml = renderEn(
    React.createElement(AccountWorkspacePanel, {
      open: true,
      initialTab: 'account',
      authMode: 'accounts',
      user: {
        id: 'u-viewer',
        email: 'viewer@nova.dev',
        name: 'Viewer User',
        workspaceId: 'ws-1',
        workspaceName: 'Nova Workspace',
        role: 'viewer',
        isWorkspaceOwner: false,
        isGuest: false,
        authSource: 'session',
      },
      workspaces: [
        {
          id: 'ws-1',
          name: 'Nova Workspace',
          slug: 'nova-workspace',
          role: 'viewer',
          isOwner: false,
          isCurrent: true,
          isDefaultShared: false,
          memberCount: 2,
          projectCount: 1,
          createdAt: nowIso,
        },
      ],
      onClose: noop,
      onWorkspaceSwitched: noop,
      onWorkspaceUpdated: noop,
      onUserUpdated: noop,
      onLoggedOut: noop,
    })
  );
  assertZeroCjkMarkup('AccountWorkspacePanel:viewer', viewerAccountHtml);
  assert.doesNotMatch(
    viewerAccountHtml,
    /<option value="write">/,
    'Read-only Viewer must not be offered a misleading write PAT option'
  );
});

test(
  'Real Headless Chrome Full-Stack Production E2E (RUN_CHROME_E2E=1): P1-B1 (Lifecycle + Trash + Spec PDF/PRD/Archive), P1-B2 (Brand Assets + Flow Canvas + Direct Edit + DTCG), and P1-B3 (CodeMirror 6 Split Sync + inspectOnly Guard + Next.js/Vue 3 + Live PAT /api/mcp + Zero-CJK EN)',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const browser = findHeadlessBrowserBinary();
    assert.ok(browser, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fs.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const userProjectsPath = path.join(process.cwd(), '.hidesign-data/projects.json');
    const userProjectsMtimeBefore = fs.existsSync(userProjectsPath)
      ? fs.statSync(userProjectsPath).mtimeMs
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

    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-p1b-prod-e2e-data-'));
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-p1b-prod-e2e-chrome-'));
    const nextPort = await allocFreePort();
    const cdpPort = await allocFreePort();

    const nowIso = new Date().toISOString();
    const mainProjId = 'proj-p1b-e2e-main';
    const trashCandidateId = 'proj-p1b-e2e-trash';

    const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Aurora Cloud Console</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: var(--bg, #faf9f6); color: var(--fg, #181715); padding: 32px; }
    .hero-card { border: 1px solid rgba(0,0,0,0.12); border-radius: 12px; padding: 24px; background: #ffffff; }
    .cta-row { display: flex; gap: 12px; margin-top: 16px; }
    .btn { padding: 10px 16px; border-radius: 8px; background: #181715; color: #ffffff; text-decoration: none; border: none; cursor: pointer; }
  </style>
</head>
<body>
  <main class="hero-card" data-od-id="hero-main">
    <h1 id="hero-heading" data-od-id="hero-title">Aurora Cloud Console</h1>
    <p data-od-id="hero-desc">Unified telemetry and deployment control plane.</p>
    <div class="cta-row" data-od-id="cta-row">
      <a href="deployments.html" class="btn" data-od-id="nav-deployments">View Deployments</a>
      <a href="missing-audit.html" class="btn" data-od-id="nav-broken">Audit Trail</a>
    </div>
  </main>
</body>
</html>`;

    const deploymentsHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Deployments</title></head>
<body style="padding:32px;font-family:system-ui,sans-serif">
  <main data-od-id="dep-main">
    <h1 data-od-id="dep-title">Active Deployments</h1>
    <a href="index.html" data-od-id="back-home">Back to Console</a>
  </main>
</body>
</html>`;

    const mainProject: ProjectRecord = {
      id: mainProjId,
      workspaceId: 'ws-demo',
      name: 'Aurora Cloud Console',
      slug: 'aurora-cloud-console',
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      shareSlug: 'share-aurora-p1b-e2e-1234567890',
      shareEnabled: true,
      lifecycleStatus: 'in_review',
      folder: 'Platform V2',
      tags: ['cloud', 'handoff'],
      sketchSceneJson: JSON.stringify({
        elements: [
          { id: 'f1', type: 'frame', name: 'Console Home', x: 40, y: 40, width: 480, height: 320, isDeleted: false },
          { id: 'r1', type: 'rectangle', x: 64, y: 80, width: 420, height: 180, isDeleted: false },
        ],
        appState: null,
        files: {},
      }),
      productGraph: {
        brief: 'Multi-region deployment & observability control plane.',
        activeTensionId: '',
        designSystemSlug: 'claude',
        wireframeTemplateSlug: 'wireframe-sketch',
        prototypeTemplateSlug: 'web-prototype',
        prototypeConfig: {
          architecture: 'multi-page',
          entryFilePath: 'index.html',
        },
        tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
        tensionCards: [],
        genuiSurfaces: [],
        screens: [
          { id: 's1', code: '01', title: 'Console Overview', filePath: 'index.html', route: '/', purpose: 'Entry overview' },
          { id: 's2', code: '02', title: 'Deployments', filePath: 'deployments.html', route: '/deployments', purpose: 'Release list' },
        ],
      },
      files: {
        'index.html': indexHtml,
        'deployments.html': deploymentsHtml,
      },
      versions: [],
      comments: [
        {
          id: 'cmt-e2e-1',
          projectId: mainProjId,
          filePath: 'index.html',
          author: 'PM Lead',
          role: 'Owner',
          elementId: 'hero-title',
          elementLabel: 'Aurora Cloud Console',
          body: 'Verify region selector placement before GA.',
          status: 'open',
          createdAt: nowIso,
        },
      ],
      critiques: [],
      messages: [],
      updatedAt: nowIso,
    };

    const trashCandidate: ProjectRecord = {
      ...mainProject,
      id: trashCandidateId,
      name: 'Legacy Sandbox Draft',
      slug: 'legacy-sandbox-draft',
      shareSlug: 'share-legacy-p1b-e2e-0987654321',
      lifecycleStatus: 'draft',
      comments: [],
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
    };

    await fsp.writeFile(
      path.join(tmpDataDir, 'projects.json'),
      JSON.stringify({ projects: [mainProject, trashCandidate] }, null, 2)
    );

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
          HIDESIGN_AUTH_MODE: 'none',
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

      // Upload a real SVG Brand Asset via API before launching UI checks
      const svgLogoBase64 = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="20" fill="#d97757"/></svg>',
        'utf8'
      ).toString('base64');
      const brandUploadRes = await fetch(`http://127.0.0.1:${nextPort}/api/workspace/brand-assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'logo',
          name: 'Aurora Mark',
          dataUrl: `data:image/svg+xml;base64,${svgLogoBase64}`,
        }),
      });
      assert.equal(brandUploadRes.status, 201);

      // Soft-delete trashCandidate via DELETE /api/projects/[id], verify in /api/projects/trash, then restore
      const softDelRes = await fetch(
        `http://127.0.0.1:${nextPort}/api/projects/${trashCandidateId}`,
        { method: 'DELETE' }
      );
      assert.equal(softDelRes.status, 200);
      const trashListRes = await fetch(`http://127.0.0.1:${nextPort}/api/projects/trash`);
      const trashListJson = (await trashListRes.json()) as { projects: Array<{ id: string }> };
      assert.equal(trashListJson.projects.length, 1);
      assert.equal(trashListJson.projects[0].id, trashCandidateId);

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
          `--remote-debugging-port=${cdpPort}`,
          'about:blank',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );

      let wsUrl = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
          const page = list.find((p) => p.type === 'page');
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(wsUrl, 'Failed to attach to Headless Chrome CDP');

      const ws = new WebSocket(wsUrl);
      await new Promise((res, rej) => {
        ws.addEventListener('open', res, { once: true });
        ws.addEventListener('error', rej, { once: true });
      });

      let seq = 0;
      const pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message: string };
        };
        if (msg.id && pending.has(msg.id)) {
          const h = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) h.reject(new Error(msg.error.message));
          else h.resolve(msg.result);
        }
      });

      const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
        const id = ++seq;
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });
      };

      const evalInPage = async <T = unknown>(expression: string): Promise<T> => {
        const res = (await sendCdp('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
        if (res.exceptionDetails) {
          throw new Error(`Browser eval exception: ${JSON.stringify(res.exceptionDetails)}`);
        }
        return res.result?.value as T;
      };

      const waitForCondition = async (
        label: string,
        predicateExpr: string,
        timeoutMs = 15_000
      ): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const ok = await evalInPage<boolean>(`Boolean(${predicateExpr})`);
          if (ok) return;
          await new Promise((r) => setTimeout(r, 150));
        }
        throw new Error(`Timed out waiting for condition [${label}]: ${predicateExpr}`);
      };

      // 1. Navigate to Stage 3 project workspace
      await sendCdp('Page.enable');
      await sendCdp('Runtime.enable');
      await sendCdp('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/${mainProjId}`,
      });

      await waitForCondition(
        'Stage 3 Flow Canvas toggle enabled after project hydration',
        `(() => { const b = document.querySelector('[data-hidesign-flow-canvas-toggle="true"]:not([disabled])'); return Boolean(b && Object.keys(b).some((k) => k.startsWith('__reactProps'))); })()`
      );

      // 2. Toggle Stage 3 Flow Canvas (#37) & verify live screen nodes + broken-link ghost card
      await evalInPage(`document.querySelector('[data-hidesign-flow-canvas-toggle="true"]').click()`);
      await waitForCondition(
        'Flow Canvas mounted with broken link ghost node',
        `document.querySelector('[data-hidesign-flow-canvas="true"]') && document.querySelector('[data-flow-broken-node="missing-audit.html"]')`
      );
      const flowStats = await evalInPage<{
        screenCards: number;
        brokenEdges: number;
        validEdges: number;
      }>(`(() => ({
        screenCards: document.querySelectorAll('[data-flow-screen]').length,
        brokenEdges: document.querySelectorAll('[data-flow-edge-broken="true"]').length,
        validEdges: document.querySelectorAll('[data-flow-edge-broken="false"]').length,
      }))()`);
      assert.equal(flowStats.screenCards, 2);
      assert.equal(flowStats.brokenEdges, 1);
      assert.equal(flowStats.validEdges, 2);

      // Exit Flow Canvas back to normal preview
      await evalInPage(`document.querySelector('[data-hidesign-flow-canvas-toggle="true"]').click()`);
      await waitForCondition(
        'Flow Canvas closed and preview iframe active',
        `!document.querySelector('[data-hidesign-flow-canvas="true"]') && document.querySelector('iframe[title*="index.html"], iframe')`
      );

      // 3. Open Lazy CodeMirror 6 Split Editor (#38) & verify inspectOnly + bidirectional data-od-id sync
      await evalInPage(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const codeBtn = btns.find((b) => {
          const ttl = b.getAttribute('title') || '';
          const txt = b.textContent || '';
          return ttl.includes('HTML') || txt.includes('源码') || txt.includes('Code');
        });
        if (!codeBtn) throw new Error('Code button not found');
        codeBtn.click();
      })()`);
      await waitForCondition(
        'Lazy CodeMirror 6 split editor mounted',
        `document.querySelector('[data-hidesign-code-split-pane="true"] [data-codemirror-editor="true"] .cm-editor')`
      );

      // Wait for split preview iframe to finish rendering beside CodeMirror 6
      await waitForCondition(
        'Split preview iframe mounted beside CodeMirror 6',
        `(() => {
          const frames = Array.from(document.querySelectorAll('[data-hidesign-code-canvas-stage="true"] iframe'));
          return frames.some((f) => {
            const r = f.getBoundingClientRect();
            return r.width > 120 && r.height > 120;
          });
        })()`
      );
      await new Promise((r) => setTimeout(r, 450));

      const iframeBox = await evalInPage<{ left: number; top: number; width: number; height: number }>(`(() => {
        const frames = Array.from(document.querySelectorAll('[data-hidesign-code-canvas-stage="true"] iframe'));
        const visible = frames.find((f) => {
          const r = f.getBoundingClientRect();
          return r.width > 120 && r.height > 120;
        });
        if (!visible) throw new Error('No visible split preview iframe');
        const r = visible.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      })()`);

      const clickX = Math.round(iframeBox.left + 96);
      const clickY = Math.round(iframeBox.top + 72);

      // Dispatch real CDP double-click + typing + drag on the opaque-origin sandboxed preview iframe:
      // inspectOnly must block inline contenteditable & drag commits while single-click highlights matching tag in CodeMirror 6!
      await sendCdp('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: clickX,
        y: clickY,
        button: 'left',
        clickCount: 1,
      });
      await sendCdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: clickX,
        y: clickY,
        button: 'left',
        clickCount: 1,
      });
      await sendCdp('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: clickX,
        y: clickY,
        button: 'left',
        clickCount: 2,
      });
      await sendCdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: clickX,
        y: clickY,
        button: 'left',
        clickCount: 2,
      });
      await sendCdp('Input.insertText', { text: 'MUTATION_ATTEMPT' }).catch(() => undefined);
      await sendCdp('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
      });
      await sendCdp('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
      });

      // Attempt drag gesture on split preview iframe
      await sendCdp('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: clickX,
        y: clickY,
        button: 'left',
        clickCount: 1,
      });
      await sendCdp('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: clickX + 60,
        y: clickY + 40,
        button: 'left',
        buttons: 1,
      });
      await sendCdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: clickX + 60,
        y: clickY + 40,
        button: 'left',
        clickCount: 1,
      });

      await waitForCondition(
        'Clicking element in split preview highlights matching data-od-id tag in CodeMirror 6',
        `Boolean(document.querySelector('.cm-hd-canvas-target'))`
      );

      const cmTextAfterInspectClicks = await evalInPage<string>(
        `document.querySelector('[data-codemirror-editor="true"] .cm-content')?.textContent || ''`
      );
      assert.equal(
        cmTextAfterInspectClicks.includes('MUTATION_ATTEMPT'),
        false,
        'Split CodeMirror 6 preview inspectOnly guard must prevent double-click inline text mutation'
      );
      assert.equal(
        cmTextAfterInspectClicks.includes('translate('),
        false,
        'Split CodeMirror 6 preview inspectOnly guard must prevent drag transform commits'
      );

      // Switch to English in live browser and verify zero leaked CJK across Split CodeMirror 6, Flow Canvas, Share/Export Modal, and Home!
      await evalInPage(`document.querySelector('[data-hidesign-lang-switcher="true"]').click()`);
      await waitForCondition(
        'English UI active in CodeMirror 6 split toolbar',
        `(document.querySelector('[data-hidesign-code-split-pane="true"]')?.textContent || '').includes('Split Sync')`
      );

      const scanDomLeaks = () =>
        evalInPage<string[]>(`(() => {
          const CJK = /[\\u4e00-\\u9fff]/;
          const ALLOW = new Set(['中', '中文', '简体中文', '切换到中文']);
          const leaks = [];
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          let n;
          while ((n = walker.nextNode())) {
            const p = n.parentElement;
            if (!p) continue;
            if (p.closest('[data-i18n-raw="true"], [data-hidesign-lang-switcher="true"], script, style')) continue;
            const txt = (n.nodeValue || '').trim();
            if (!txt || ALLOW.has(txt)) continue;
            if (CJK.test(txt)) leaks.push(txt.slice(0, 80));
          }
          return leaks;
        })()`);

      assert.deepEqual(await scanDomLeaks(), [], 'Expected 0 CJK leaks in English Split CodeMirror 6 view');

      // 4. Open Share & Handoff Modal -> mint PAT -> call live /api/mcp batch + patch -> verify exports
      await evalInPage(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const closeCode = btns.find((b) => (b.textContent || '').includes('Back to Canvas'));
        if (closeCode) closeCode.click();
      })()`);
      await waitForCondition(
        'Returned to canvas from CodeMirror 6',
        `!document.querySelector('[data-hidesign-code-split-pane="true"]')`
      );

      await evalInPage(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const shareBtn = btns.find((b) => (b.textContent || '').includes('Share') || (b.getAttribute('title') || '').includes('Share'));
        if (!shareBtn) throw new Error('Share button not found');
        shareBtn.click();
      })()`);
      await waitForCondition(
        'Share & Export modal opened',
        `document.querySelector('[role="dialog"]')`
      );

      // Step through Export Bundles, PRD & Spec PDF, React / Next.js, Vue 3 SFC, DESIGN.md & CSS, MCP Manifest in English and verify 0 CJK leaks!
      for (const tabLabel of [
        'Export Bundles',
        'PRD & Spec PDF',
        'React / Next.js',
        'Vue 3 SFC',
        'DESIGN.md & CSS',
        'MCP Manifest',
      ]) {
        await evalInPage(`(() => {
          const dialog = document.querySelector('[role="dialog"]');
          const btn = Array.from(dialog.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === ${JSON.stringify(tabLabel)});
          if (!btn) throw new Error('Missing modal tab: ' + ${JSON.stringify(tabLabel)});
          btn.click();
        })()`);
        await new Promise((r) => setTimeout(r, 120));
        assert.deepEqual(
          await scanDomLeaks(),
          [],
          `Expected 0 CJK leaks on ShareHandoffModal tab "${tabLabel}"`
        );
      }

      // Mint PAT right inside the MCP Manifest tab!
      await evalInPage(`document.querySelector('[data-hidesign-mint-mcp-pat="true"]').click()`);
      await waitForCondition(
        'PAT token minted in ShareHandoffModal',
        `Array.from(document.querySelectorAll('[role="dialog"] code')).some((c) => (c.textContent || '').trim().startsWith('hd_pat_'))`
      );
      const mintedPat = await evalInPage<string>(`(() => {
        const el = Array.from(document.querySelectorAll('[role="dialog"] code')).find((c) => (c.textContent || '').trim().startsWith('hd_pat_'));
        return el ? el.textContent.trim() : '';
      })()`);
      assert.ok(mintedPat.startsWith('hd_pat_'));
      assert.deepEqual(await scanDomLeaks(), [], 'Expected 0 CJK leaks after PAT mint banner');

      // Use the browser-minted PAT to call live HTTP /api/mcp (batch + patch_screen_element + resolve_review_feedback)
      const liveMcpBatchRes = await fetch(`http://127.0.0.1:${nextPort}/api/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mintedPat}`,
        },
        body: JSON.stringify([
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'get_design_tokens', arguments: { projectId: mainProjId } },
          },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'patch_screen_element',
              arguments: {
                projectId: mainProjId,
                filePath: 'index.html',
                odId: 'hero-title',
                text: 'Aurora Cloud Console v2 (MCP Synced)',
              },
            },
          },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: {
              name: 'resolve_review_feedback',
              arguments: { projectId: mainProjId, commentIds: ['cmt-e2e-1'] },
            },
          },
        ]),
      });
      assert.equal(liveMcpBatchRes.status, 200);
      const liveMcpBatchJson = (await liveMcpBatchRes.json()) as Array<any>;
      assert.equal(liveMcpBatchJson.length, 3);
      assert.ok(JSON.parse(liveMcpBatchJson[0].result.content[0].text).dtcgTokens);
      assert.equal(JSON.parse(liveMcpBatchJson[1].result.content[0].text).ok, true);
      assert.equal(JSON.parse(liveMcpBatchJson[2].result.content[0].text).resolvedComments, 1);

      // Verify all binary & structured exports over live HTTP
      const [nextjsZipRes, vue3ZipRes, dtcgRes, prdRes, specPdfRes, archiveRes] = await Promise.all([
        fetch(`http://127.0.0.1:${nextPort}/api/projects/${mainProjId}/export?format=nextjs-zip`),
        fetch(`http://127.0.0.1:${nextPort}/api/projects/${mainProjId}/export?format=vue3-zip`),
        fetch(`http://127.0.0.1:${nextPort}/api/projects/${mainProjId}/export?format=dtcg-tokens`),
        fetch(`http://127.0.0.1:${nextPort}/api/projects/${mainProjId}/export?format=prd-markdown&locale=en`),
        fetch(`http://127.0.0.1:${nextPort}/api/projects/${mainProjId}/export?format=spec-pdf&locale=en`),
        fetch(`http://127.0.0.1:${nextPort}/api/projects/${mainProjId}/export?format=hidesign-json`),
      ]);
      assert.equal(nextjsZipRes.status, 200);
      const nextZipBuf = Buffer.from(await nextjsZipRes.arrayBuffer());
      assert.equal(nextZipBuf.subarray(0, 2).toString('utf8'), 'PK');

      assert.equal(vue3ZipRes.status, 200);
      const vueZipBuf = Buffer.from(await vue3ZipRes.arrayBuffer());
      assert.equal(vueZipBuf.subarray(0, 2).toString('utf8'), 'PK');

      assert.equal(dtcgRes.status, 200);
      const dtcgJson = JSON.parse(await dtcgRes.text());
      assert.ok(dtcgJson.$extensions || dtcgJson.color || dtcgJson.tokens || Object.keys(dtcgJson).length > 0);

      assert.equal(prdRes.status, 200);
      const prdText = await prdRes.text();
      assert.match(prdText, /Aurora Cloud Console/);
      assert.equal(CJK_RE.test(prdText), false);

      assert.equal(specPdfRes.status, 200);
      const pdfBuf = Buffer.from(await specPdfRes.arrayBuffer());
      assert.equal(pdfBuf.subarray(0, 5).toString('utf8'), '%PDF-');

      assert.equal(archiveRes.status, 200);
      const archiveObj = JSON.parse(await archiveRes.text());
      assert.equal(archiveObj.format, 'hidesign-project-archive/v1');

      // 5. Navigate to Home in English -> verify All Projects lifecycle filter, Design Systems Brand Assets Modal, and Trash Bin with 0 CJK leaks!
      await sendCdp('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      await waitForCondition(
        'Home view loaded and hydrated in English',
        `(() => { const b = document.querySelector('[data-home-nav-section="projects"]'); return Boolean(b && Object.keys(b).some((k) => k.startsWith('__reactProps')) && document.body.innerText.includes('Aurora Cloud Console')); })()`
      );
      assert.deepEqual(await scanDomLeaks(), [], 'Expected 0 CJK leaks on English Home view');

      // Switch to All Projects section -> verify lifecycle status filter pills & zero CJK
      await evalInPage(`document.querySelector('aside [data-home-nav-section="projects"]').click()`);
      await waitForCondition(
        'All Projects section mounted in English',
        `document.querySelector('[data-project-status-filter="approved"]')`
      );
      assert.deepEqual(await scanDomLeaks(), [], 'Expected 0 CJK leaks on English All Projects view');

      // Switch to Design Systems section -> open Brand Assets Modal (#37) -> verify zero CJK
      await evalInPage(`document.querySelector('aside [data-home-nav-section="design-systems"]').click()`);
      await waitForCondition(
        'Design Systems section mounted with Brand Assets button',
        `document.querySelector('[data-hidesign-open-brand-assets="true"]')`
      );
      await evalInPage(`document.querySelector('[data-hidesign-open-brand-assets="true"]').click()`);
      await waitForCondition(
        'Brand Assets Modal opened cleanly via dynamic import',
        `document.querySelector('[role="dialog"]')`
      );
      assert.deepEqual(await scanDomLeaks(), [], 'Expected 0 CJK leaks in English Brand Assets Modal');
      await evalInPage(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitForCondition(
        'Brand Assets Modal closed',
        `!document.querySelector('[role="dialog"]')`
      );

      // Switch to Trash Bin section (#36) -> verify zero CJK
      await evalInPage(`document.querySelector('aside [data-home-nav-section="trash"]').click()`);
      await waitForCondition(
        'Trash Bin section mounted in English',
        `document.body.innerText.includes('Trash')`
      );
      assert.deepEqual(await scanDomLeaks(), [], 'Expected 0 CJK leaks on English Trash Bin view');

      ws.close();

      if (userProjectsMtimeBefore !== null) {
        assert.equal(
          fs.statSync(userProjectsPath).mtimeMs,
          userProjectsMtimeBefore,
          'Redline violated: .hidesign-data/projects.json was touched during E2E test!'
        );
      }
    } finally {
      try {
        chromeProc?.kill('SIGKILL');
      } catch {
        // ignore
      }
      try {
        nextProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 250));
      try {
        nextProc.kill('SIGKILL');
      } catch {
        // ignore
      }
      await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
);
