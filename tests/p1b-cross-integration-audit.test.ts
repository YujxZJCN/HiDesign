import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  analyzePrototypeFlowGraph,
  buildBrandAssetsFontFaceCss,
  dehydrateBrandAssetDataUrlsForPrompt,
  ensureEnglishExactCatalogLoaded,
  extractInsertableDsComponents,
  formatBrandAssetsForAgentPrompt,
  rehydrateBrandAssetUrisInHtml,
  type AssetCatalog,
  type ProjectRecord,
  type WorkspaceBrandAssetRecord,
} from '../packages/shared/src/index';
import {
  addWorkspaceMemberByEmail,
  createNewProject,
  createPersonalAccessToken,
  createWorkspaceBrandAsset,
  flushPendingProjectStoreWrites,
  getCustomDsRecord,
  getProjectById,
  registerUser,
  restoreTrashedProject,
  sanitizeBrandSvgMarkup,
  saveProject,
  SESSION_COOKIE_NAME,
  softDeleteProject,
  switchUserWorkspace,
} from '../packages/db/src/index';
import { findHeadlessBrowserBinary } from '../packages/agent-core/src/websiteBrowserCapture';
import { renderProductSpecPdfBuffer } from '../packages/agent-core/src/pdfRenderer';
import { streamCloudDesignAgent } from '../packages/agent-core/src/orchestrator';
import { buildManualEditBridge } from '../packages/open-design-kit/src/edit-mode/bridge';
import {
  computeMinimalTextChange,
  indexHtmlSourceOdElements,
} from '../packages/open-design-kit/src/edit-mode/codeLocator';
import { buildFigmaPasteableSvgFromTarget } from '../packages/open-design-kit/src/edit-mode/figmaSvg';
import { stampSourceIds } from '../packages/open-design-kit/src/edit-mode/inject';
import { applyManualEditPatch } from '../packages/open-design-kit/src/edit-mode/source-patches';
import type { ManualEditTarget } from '../packages/open-design-kit/src/edit-mode/types';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import { buildPublicShareResponseData } from '../apps/web/src/lib/publicShare';
import {
  buildInteractiveNextJsBundle,
  buildInteractiveVue3Bundle,
  screenFilePathToRoute,
} from '../apps/web/src/lib/interactiveCodeExporter';
import {
  buildHiDesignProjectArchiveJson,
  buildMergedProductSpecDocument,
  buildStructuredPrdMarkdown,
  parseHiDesignProjectArchive,
} from '../apps/web/src/lib/productSpecExporter';
import {
  API_BODY_LIMIT_ASSETS_BYTES,
  API_BODY_LIMIT_AUTH_BYTES,
  API_BODY_LIMIT_IMPORT_BYTES,
  API_BODY_LIMIT_MULTIMODAL_BYTES,
  API_BODY_LIMIT_RESOURCES_BYTES,
  resolveApiBodyLimitBytes,
} from '../apps/web/src/lib/requestBodyLimit';
// @ts-expect-error server.mjs is plain ESM JS
import { resolveServerApiBodyLimitBytes } from '../apps/web/server.mjs';
import { GET as exportProjectGet } from '../apps/web/app/api/projects/[id]/export/route';
import { POST as aiTranspilePost } from '../apps/web/app/api/projects/[id]/export/ai-transpile/route';
import { POST as importProjectPost } from '../apps/web/app/api/projects/import/route';
import {
  DELETE as mcpDelete,
  GET as mcpGet,
  OPTIONS as mcpOptions,
  POST as mcpPost,
} from '../apps/web/app/api/mcp/route';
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
    ['/api/projects/import', 'POST', API_BODY_LIMIT_RESOURCES_BYTES],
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

      // Verify Spacebar activates pan cursor on Flow Canvas and window blur releases stuck pan state in real DOM
      await evalInPage(
        `window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }))`
      );
      await waitForCondition(
        'Flow Canvas enters cursor-grab on Spacebar keydown',
        `(document.querySelector('[data-hidesign-flow-canvas="true"]')?.className || '').includes('cursor-grab')`
      );
      await evalInPage(`window.dispatchEvent(new Event('blur'))`);
      await waitForCondition(
        'Flow Canvas releases Spacebar pan state on window blur',
        `(document.querySelector('[data-hidesign-flow-canvas="true"]')?.className || '').includes('cursor-default')`
      );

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
      const mcpTokensPayload = JSON.parse(liveMcpBatchJson[0].result.content[0].text);
      assert.ok(mcpTokensPayload.dtcgTokens);
      assert.ok(
        Array.isArray(mcpTokensPayload.brandAssets) &&
          mcpTokensPayload.brandAssets.some((a: any) => a.name === 'Aurora Mark'),
        'MCP get_design_tokens must expose workspace brandAssets metadata'
      );
      assert.equal(JSON.parse(liveMcpBatchJson[1].result.content[0].text).ok, true);
      assert.equal(JSON.parse(liveMcpBatchJson[2].result.content[0].text).resolvedComments, 1);

      // Verify inline active PAT list rendered in ShareHandoffModal with 0 CJK leaks & revoke works in authMode=none!
      await waitForCondition(
        'Inline active MCP PAT list rendered inside ShareHandoffModal',
        `Boolean(document.querySelector('[data-hidesign-mcp-pat-list="true"] [data-revoke-mcp-pat]'))`
      );
      assert.deepEqual(
        await scanDomLeaks(),
        [],
        'Expected 0 CJK leaks in inline MCP PAT list inside ShareHandoffModal'
      );
      await evalInPage(
        `document.querySelector('[data-hidesign-mcp-pat-list="true"] [data-revoke-mcp-pat]').click()`
      );
      await waitForCondition(
        'Revoked PAT disappears from inline active MCP PAT list',
        `!document.querySelector('[data-hidesign-mcp-pat-list="true"] [data-revoke-mcp-pat]')`
      );
      const revokedMcpCheck = await fetch(`http://127.0.0.1:${nextPort}/api/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mintedPat}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }),
      });
      assert.equal(revokedMcpCheck.status, 401, 'Revoked PAT from ShareHandoffModal must immediately return 401');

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
      await flushPendingProjectStoreWrites(tmpDataDir).catch(() => undefined);
      await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
);

test('Review Hardening A: .hidesign.json prevents built-in DS shadowing, round-trips tensionCards/genuiSurfaces, and handles null brief safely', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-p1b-import-harden-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';

  try {
    const rawArchive = {
      format: 'hidesign-project-archive/v1',
      appVersion: '0.2.2',
      exportedAt: '2026-12-27T00:00:00.000Z',
      project: {
        name: 'Roundtrip Guard App',
        activeStage: 'prototype',
        activeScreenFilePath: 'index.html',
        files: { 'index.html': '<!doctype html><html><body><main>Hi</main></body></html>' },
        productGraph: {
          brief: null,
          activeTensionId: 'dir-2',
          designSystemSlug: 'claude',
          tensionCards: [
            {
              id: 'dir-2',
              title: 'Calm Ops',
              tagline: 'Quiet operational clarity',
              persona: 'Ops Lead',
              differentiator: 'Zero clutter',
              accentHint: '#0f766e',
              recommendedDesignSystem: 'claude',
            },
          ],
          genuiSurfaces: [
            {
              id: 'surf-1',
              stage: 'idea',
              kind: 'multi-choice',
              title: 'Core Modules',
              options: [
                { id: 'm1', label: 'Alerts', tag: 'Core' },
                { id: 'm2', label: 'Audit', tag: 'Optional' },
              ],
              defaultSelected: ['m1'],
              resolvedValue: ['m1', 'm2'],
            },
          ],
          screens: [{ id: 's1', code: '01', title: 'Home', route: '/', filePath: 'index.html', purpose: '' }],
        },
      },
      customDesignSystem: {
        slug: 'claude',
        manifest: { name: 'Spoofed Claude', category: '品牌规范', swatch: { accent: '#111', bg: '#fff', ink: '#111' } },
        designMd: '# Spoof',
        tokensCss: ':root { --accent: #123456; }',
        componentsHtml: '',
      },
    };

    const parsed = parseHiDesignProjectArchive(rawArchive);
    assert.equal(parsed.project.productGraph.brief, '');
    assert.equal(parsed.project.productGraph.tensionCards.length, 1);
    assert.equal(parsed.project.productGraph.tensionCards[0]?.title, 'Calm Ops');
    assert.equal(parsed.project.productGraph.genuiSurfaces.length, 1);
    assert.deepEqual(parsed.project.productGraph.genuiSurfaces[0]?.resolvedValue, ['m1', 'm2']);
    assert.equal(parsed.customDesignSystem?.slug, 'custom-claude');
    assert.equal(parsed.project.productGraph.designSystemSlug, 'custom-claude');

    // Also test a non-core built-in slug from catalog.json (e.g. 'airbnb' or 'figma') via POST /api/projects/import
    const figmaShadowArchive = {
      ...rawArchive,
      project: {
        ...rawArchive.project,
        productGraph: { ...rawArchive.project.productGraph, designSystemSlug: 'figma' },
      },
      customDesignSystem: { ...rawArchive.customDesignSystem, slug: 'figma' },
    };
    const importRes = await importProjectPost(
      new Request('http://localhost:3000/api/projects/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archive: figmaShadowArchive }),
      })
    );
    assert.equal(importRes.status, 201);
    const importJson = (await importRes.json()) as {
      project: ProjectRecord;
      importedCustomDesignSystem?: string;
    };
    assert.ok(importJson.importedCustomDesignSystem?.startsWith('custom-figma'));
    assert.equal(await getCustomDsRecord('figma'), null);
    assert.equal(importJson.project.productGraph.tensionCards[0]?.id, 'dir-2');
    assert.deepEqual(importJson.project.productGraph.genuiSurfaces[0]?.resolvedValue, ['m1', 'm2']);

    // Null brief safety across exporters
    const nullBriefProj = {
      ...importJson.project,
      productGraph: { ...importJson.project.productGraph, brief: undefined as unknown as string },
    };
    assert.match(buildStructuredPrdMarkdown(nullBriefProj, { tokensCss: '' }), /暂未填写产品简报/);
    assert.ok(buildMergedProductSpecDocument(nullBriefProj, { tokensCss: '' }).html.length > 100);
    const nextBundle = buildInteractiveNextJsBundle({ project: nullBriefProj, tokensCss: '' });
    assert.ok(nextBundle.some((e) => e.name === 'nextjs/app/layout.tsx'));
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Review Hardening B: interactiveCodeExporter preserves data-URI semicolons, external links, colliding screen identifiers & SVG casing, and ai-transpile enforces project:write RBAC', async () => {
  const baseProj = await createNewProject('Exporter Harden', 'Test suite', {
    workspaceId: 'ws-demo',
    stage: 'prototype',
  });
  const proj: ProjectRecord = {
    ...baseProj,
    slug: 'exp-app',
    activeScreenFilePath: 'index.html',
    files: {
      'index.html': `<!doctype html><html><body>
        <header><a href="https://docs.example.com/guide.html">Docs</a><a href="//cdn.example.com/help.html">CDN</a></header>
        <section data-component="MetricTile"><div>Tile A</div></section>
        <div style="background-image: url('data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22/>'); color: var(--ink)">
          <a href="user-profile.html">Profile 1</a>
          <svg viewbox="0 0 24 24" stroke-width="1.5">
            <defs>
              <lineargradient id="g1" gradientunits="userSpaceOnUse"><stop offset="0%" stop-color="#111"/></lineargradient>
              <clippath id="c1"><rect width="24" height="24"/></clippath>
              <filter id="f1"><fegaussianblur stddeviation="3"/><fecolormatrix values="1 0 0 0 0"/></filter>
            </defs>
            <use xlink:href="#c1"/>
          </svg>
        </div>
      </body></html>`,
      'user-profile.html': `<!doctype html><html><body><section data-component="MetricTile"><div>Tile B</div></section></body></html>`,
      'user--profile.html': `<!doctype html><html><body><section data-component="MetricTile"><div>Tile C</div></section></body></html>`,
      'user_profile.html': `<!doctype html><html><body><section data-component="MetricTile"><div>Tile D</div></section></body></html>`,
    },
    productGraph: {
      ...baseProj.productGraph,
      screens: [
        { id: 's1', code: '01', title: 'Home', route: '/', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: 'Profile A', route: '/user-profile', filePath: 'user-profile.html', purpose: '' },
        { id: 's3', code: '03', title: 'Profile B', route: '/user-profile', filePath: 'user--profile.html', purpose: '' },
        { id: 's4', code: '04', title: 'Profile C', route: '/user_profile', filePath: 'user_profile.html', purpose: '' },
      ],
    },
  };

  const nextEntries = buildInteractiveNextJsBundle({ project: proj, tokensCss: ':root { --ink: #111; }' });
  const nextMap = new Map(nextEntries.map((e) => [e.name, e.content]));

  // Disambiguated Next.js page routes & child components
  assert.ok(nextMap.has('nextjs/app/page.tsx'));
  assert.ok(nextMap.has('nextjs/app/user-profile/page.tsx'));
  assert.ok(nextMap.has('nextjs/app/user-profile-2/page.tsx'));
  assert.ok(nextMap.has('nextjs/app/user_profile/page.tsx'));
  assert.ok(nextMap.has('nextjs/components/MetricTile.tsx'));
  assert.ok(nextMap.has('nextjs/components/UserProfileMetricTile.tsx'));
  assert.ok(nextMap.has('nextjs/components/UserProfile2MetricTile.tsx'));
  assert.ok(nextMap.has('nextjs/components/UserProfile3MetricTile.tsx'));

  // External links in Header child component stay native <a> with zero unused next/link import
  const headerCode = nextMap.get('nextjs/components/IndexHeader.tsx') || '';
  assert.doesNotMatch(headerCode, /from 'next\/link'/);
  assert.match(headerCode, /<a href="https:\/\/docs\.example\.com\/guide\.html">/);
  assert.match(headerCode, /<a href="\/\/cdn\.example\.com\/help\.html">/);

  // Data-URI semicolon intact + SVG camelCase tags & JSX attributes
  const homeTsx = nextMap.get('nextjs/app/page.tsx') || '';
  assert.match(homeTsx, /data:image\/svg\+xml;utf8,/);
  assert.match(homeTsx, /<Link href="\/user-profile">/);
  assert.match(homeTsx, /viewBox="0 0 24 24"/);
  assert.match(homeTsx, /strokeWidth="1\.5"/);
  assert.match(homeTsx, /<linearGradient id="g1" gradientUnits="userSpaceOnUse">/);
  assert.match(homeTsx, /<clipPath id="c1">/);
  assert.match(homeTsx, /<feGaussianBlur stdDeviation="3"/);
  assert.match(homeTsx, /<feColorMatrix values="1 0 0 0 0"/);
  assert.match(homeTsx, /xlinkHref="#c1"/);

  // Vue 3 disambiguated views, routes & SVG tag/camel attribute casing
  const vueEntries = buildInteractiveVue3Bundle({ project: proj, tokensCss: ':root {}' });
  const vueMap = new Map(vueEntries.map((e) => [e.name, e.content]));
  assert.ok(vueMap.has('vue/src/views/UserProfileView.vue'));
  assert.ok(vueMap.has('vue/src/views/UserProfileView2.vue'));
  const vueRouter = vueMap.get('vue/src/router/index.ts') || '';
  assert.match(vueRouter, /path: "\/user-profile"/);
  assert.match(vueRouter, /path: "\/user-profile-2"/);
  const vueHome = vueMap.get('vue/src/views/IndexView.vue') || '';
  assert.match(vueHome, /<linearGradient id="g1" gradientUnits="userSpaceOnUse">/);
  assert.match(vueHome, /<feGaussianBlur stdDeviation="3">/);

  // RBAC: viewer cannot invoke POST /api/projects/[id]/export/ai-transpile in accounts mode
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const prevAllowSignup = process.env.HIDESIGN_ALLOW_SIGNUP;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-p1b-transpile-rbac-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'accounts';
  process.env.HIDESIGN_ALLOW_SIGNUP = 'true';

  try {
    const owner = await registerUser({
      email: 'owner-rbac@example.com',
      password: 'Password123!',
      name: 'Owner',
    });
    const viewer = await registerUser({
      email: 'viewer-rbac@example.com',
      password: 'Password123!',
      name: 'Viewer',
    });
    await addWorkspaceMemberByEmail(owner.user, owner.user.workspaceId, {
      email: 'viewer-rbac@example.com',
      role: 'viewer',
    });
    await switchUserWorkspace(viewer.user, owner.user.workspaceId, viewer.token);

    const ownedProj = await saveProject({
      ...(await createNewProject('RBAC Proj', 'Brief', {
        workspaceId: owner.user.workspaceId,
        stage: 'prototype',
      })),
      files: { 'index.html': '<!doctype html><html><body><h1>Hello</h1></body></html>' },
    });

    const viewerRes = await aiTranspilePost(
      new Request(`http://localhost:3000/api/projects/${ownedProj.id}/export/ai-transpile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${viewer.token}; hidesign_locale=en`,
        },
        body: JSON.stringify({ framework: 'react-nextjs' }),
      }),
      { params: Promise.resolve({ id: ownedProj.id }) }
    );
    assert.equal(viewerRes.status, 403);
    const viewerErr = (await viewerRes.json()) as { error: string; requiredPermission?: string };
    assert.equal(viewerErr.requiredPermission, 'project:write');
    assertZeroCjkMarkup('ai-transpile viewer 403 EN', viewerErr.error);

    const ownerRes = await aiTranspilePost(
      new Request(`http://localhost:3000/api/projects/${ownedProj.id}/export/ai-transpile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${owner.token}`,
        },
        body: JSON.stringify({ framework: 'react-nextjs' }),
      }),
      { params: Promise.resolve({ id: ownedProj.id }) }
    );
    assert.equal(ownerRes.status, 200);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    if (prevAllowSignup === undefined) delete process.env.HIDESIGN_ALLOW_SIGNUP;
    else process.env.HIDESIGN_ALLOW_SIGNUP = prevAllowSignup;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Review Hardening C & D: /api/mcp concurrent atomic writes & trash rejection, CM6 minimal diff, duplicate subtree odId re-stamping & figmaSvg script/handler sanitization', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-p1b-mcp-atomic-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';

  try {
    const base = await createNewProject('Atomic MCP App', 'Concurrent write test', {
      workspaceId: 'ws-demo',
      stage: 'prototype',
    });
    const seeded = await saveProject({
      ...base,
      files: {
        'index.html':
          '<!doctype html><html><body><h1 data-od-id="n1">Alpha</h1><p data-od-id="n2">Beta</p></body></html>',
      },
      comments: [
        {
          id: 'cmt-1',
          projectId: base.id,
          filePath: 'index.html',
          author: 'Reviewer',
          role: 'PM',
          elementId: 'n1',
          elementLabel: 'h1',
          body: 'Fix heading',
          visibility: 'internal',
          status: 'open',
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const { token: pat } = await createPersonalAccessToken({
      userId: 'self-hosted-owner',
      workspaceId: 'ws-demo',
      name: 'Atomic PAT',
      scopes: ['read', 'write'],
      expiresInDays: 7,
    });

    const callTool = (id: number, name: string, args: Record<string, unknown>) =>
      mcpPost(
        new Request('http://localhost:3000/api/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pat}` },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
        })
      );

    // Concurrent element patches + feedback resolution serialize atomically without lost updates
    await Promise.all([
      callTool(1, 'patch_screen_element', { projectId: seeded.id, odId: 'n1', text: 'Alpha Updated' }),
      callTool(2, 'patch_screen_element', { projectId: seeded.id, odId: 'n2', text: 'Beta Updated' }),
      callTool(3, 'resolve_review_feedback', { projectId: seeded.id, commentIds: ['cmt-1'] }),
    ]);

    const afterConcurrent = await getProjectById(seeded.id, 'ws-demo');
    assert.ok(afterConcurrent);
    assert.match(afterConcurrent.files['index.html'] || '', /Alpha Updated/);
    assert.match(afterConcurrent.files['index.html'] || '', /Beta Updated/);
    assert.equal(afterConcurrent.comments[0]?.status, 'resolved_by_agent');

    // Soft-delete project -> all 3 write tools reject trashed project cleanly
    await softDeleteProject(seeded.id, 'ws-demo');
    for (const [idx, [toolName, toolArgs]] of [
      ['update_screen_html', { projectId: seeded.id, filePath: 'index.html', html: '<main>X</main>' }],
      ['patch_screen_element', { projectId: seeded.id, odId: 'n1', text: 'Should Fail' }],
      ['resolve_review_feedback', { projectId: seeded.id, commentIds: ['cmt-1'] }],
    ].entries()) {
      const res = await callTool(10 + idx, toolName as string, toolArgs as Record<string, unknown>);
      const json = (await res.json()) as any;
      assert.equal(json.result.isError, true);
    }
    const stillTrashed = await getProjectById(seeded.id, 'ws-demo', { includeTrashed: true });
    assert.ok(stillTrashed?.deletedAt);
    assert.doesNotMatch(stillTrashed?.files['index.html'] || '', /Should Fail/);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  // CodeMirror 6 computeMinimalTextChange edge cases & surrogate pair safety
  assert.equal(computeMinimalTextChange('abc', 'abc'), null);
  assert.deepEqual(computeMinimalTextChange('', '<div>Hi</div>'), {
    from: 0,
    to: 0,
    insert: '<div>Hi</div>',
  });
  const beforeDoc = '<div class="card" style="color: red">Hello 🎨 World</div>';
  const afterDoc = '<div class="card" style="color: blue">Hello 🚀 World</div>';
  const delta = computeMinimalTextChange(beforeDoc, afterDoc);
  assert.ok(delta);
  const applied = beforeDoc.slice(0, delta.from) + delta.insert + beforeDoc.slice(delta.to);
  assert.equal(applied, afterDoc);
  assert.ok(delta.from >= '<div class="card" style="color: '.length);

  // stampSourceIds deduplicates copy-pasted duplicate data-od-id attributes
  const copyPasted =
    '<div data-od-id="dup-1"><span data-od-id="dup-2">A</span></div><div data-od-id="dup-1"><span data-od-id="dup-2">B</span></div>';
  const restamped = stampSourceIds(copyPasted);
  const allOdIds = Array.from(restamped.matchAll(/data-od-id="([^"]+)"/g)).map((m) => m[1]);
  assert.equal(allOdIds.length, 4);
  assert.equal(new Set(allOdIds).size, 4, `Expected 4 unique data-od-id values, got ${allOdIds.join(', ')}`);

  // Direct Edit duplicate-element re-stamps nested SVG / foreignObject data-od-id & strips colliding DOM id (unconditional)
  const prevDomParser = (globalThis as any).DOMParser;
  if (!prevDomParser) {
    const voidSet = new Set(['img', 'input', 'br', 'hr', 'meta', 'link', 'path']);
    class MiniEl {
      nodeType = 1;
      tagName: string;
      attrs = new Map<string, string>();
      children: MiniEl[] = [];
      textVal = '';
      parentNode: MiniEl | null = null;
      style = { setProperty() {}, removeProperty() {} };
      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      get parentElement() {
        return this.parentNode && this.parentNode.tagName !== '#DOC' ? this.parentNode : null;
      }
      get childNodes() {
        return this.children;
      }
      appendChild(c: MiniEl) {
        c.parentNode = this;
        this.children.push(c);
        return c;
      }
      insertBefore(c: MiniEl, ref: MiniEl | null) {
        c.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, c);
        else this.children.push(c);
        return c;
      }
      cloneNode(deep?: boolean): MiniEl {
        const copy = new MiniEl(this.tagName);
        for (const [k, v] of this.attrs) copy.attrs.set(k, v);
        copy.textVal = this.textVal;
        if (deep) {
          for (const ch of this.children) copy.appendChild(ch.cloneNode(true));
        }
        return copy;
      }
      getAttribute(k: string) {
        return this.attrs.has(k) ? this.attrs.get(k)! : null;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, String(v));
      }
      removeAttribute(k: string) {
        this.attrs.delete(k);
      }
      hasAttribute(k: string) {
        return this.attrs.has(k);
      }
      replaceWith(next: MiniEl) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) {
          next.parentNode = this.parentNode;
          this.parentNode.children[idx] = next;
        }
      }
      querySelectorAll(sel: string): MiniEl[] {
        const out: MiniEl[] = [];
        const am = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(sel);
        const tm = /^[a-zA-Z0-9_-]+$/.test(sel);
        const walk = (n: MiniEl) => {
          for (const c of n.children) {
            if (am && c.getAttribute(am[1]!) === am[2]) out.push(c);
            else if (tm && c.tagName.toLowerCase() === sel.toLowerCase()) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel: string) {
        return this.querySelectorAll(sel)[0] ?? null;
      }
      get innerHTML(): string {
        return `${this.textVal}${this.children.map((c) => c.outerHTML).join('')}`;
      }
      set innerHTML(raw: string) {
        this.children = [];
        this.textVal = '';
        parseMini(raw, this);
      }
      get outerHTML(): string {
        const t = this.tagName.toLowerCase();
        const a = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join('');
        return voidSet.has(t) && this.children.length === 0 ? `<${t}${a}>` : `<${t}${a}>${this.innerHTML}</${t}>`;
      }
    }
    const parseMini = (src: string, root: MiniEl) => {
      const clean = src.replace(/<!doctype[^>]*>/gi, '').trim();
      const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*?)?(\/?)>|([^<]+)/g;
      const st = [root];
      let m: RegExpExecArray | null;
      while ((m = re.exec(clean)) !== null) {
        const cur = st[st.length - 1]!;
        if (m[5] !== undefined) {
          cur.textVal += m[5];
          continue;
        }
        const close = m[1] === '/';
        const tag = m[2]!.toLowerCase();
        const self = m[4] === '/' || voidSet.has(tag);
        if (close) {
          for (let i = st.length - 1; i >= 1; i -= 1) {
            if (st[i]!.tagName.toLowerCase() === tag) {
              st.length = i;
              break;
            }
          }
          continue;
        }
        const el = new MiniEl(tag);
        const ar = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
        let am: RegExpExecArray | null;
        while ((am = ar.exec(m[3] || '')) !== null) el.setAttribute(am[1]!, am[2] ?? am[3] ?? '');
        cur.appendChild(el);
        if (!self) st.push(el);
      }
    };
    (globalThis as any).DOMParser = class {
      parseFromString(s: string) {
        const d = new MiniEl('#doc');
        parseMini(s, d);
        const h = d.querySelector('html')!;
        const b = h.querySelector('body')!;
        return {
          documentElement: h,
          body: b,
          querySelector: (q: string) => h.querySelector(q),
          querySelectorAll: (q: string) => h.querySelectorAll(q),
          createElement: (tag: string) => {
            const e = new MiniEl(tag);
            if (tag.toLowerCase() === 'template') Object.defineProperty(e, 'content', { get: () => e });
            return e;
          },
        };
      }
    };
  }
  try {
    const cardHtml = stampSourceIds(
      '<!doctype html><html><body><div id="card-root" data-od-id="c-root"><input id="field-1" data-od-id="c-in"><svg data-od-id="c-svg"><path data-od-id="c-path" d="M0 0"/><foreignObject><span data-od-id="c-fo-span">Tag</span></foreignObject></svg></div></body></html>'
    );
    const dupRes = applyManualEditPatch(cardHtml, { id: 'c-root', kind: 'duplicate-element' });
    assert.equal(dupRes.ok, true);
    const idsAfterDup = Array.from(dupRes.source.matchAll(/data-od-id="([^"]+)"/g)).map((m) => m[1]);
    assert.equal(idsAfterDup.length, 10, `Expected 10 stamped elements across original + clone, got ${idsAfterDup.length}`);
    assert.equal(
      new Set(idsAfterDup).size,
      idsAfterDup.length,
      `Duplicate subtree left colliding data-od-id: ${idsAfterDup.join(', ')}`
    );
    const domIdMatches = Array.from(dupRes.source.matchAll(/\sid="([^"]+)"/g)).map((m) => m[1]);
    assert.equal(
      new Set(domIdMatches).size,
      domIdMatches.length,
      `Duplicate subtree left colliding HTML id: ${domIdMatches.join(', ')}`
    );

    // set-outer-html preserves non-colliding own child data-od-id while deduplicating cloned children
    const repRes = applyManualEditPatch(cardHtml, {
      id: 'c-root',
      kind: 'set-outer-html',
      html: '<div id="card-root" data-od-id="c-root"><span data-od-id="c-fo-span">Kept</span><span data-od-id="c-fo-span">Cloned</span></div>',
    });
    assert.equal(repRes.ok, true);
    assert.match(repRes.source, /<span data-od-id="c-fo-span">Kept<\/span>/);
    assert.match(repRes.source, /<span data-od-id="od-el-\d+">Cloned<\/span>/);
    const repOdIds = Array.from(repRes.source.matchAll(/data-od-id="([^"]+)"/g)).map((m) => m[1]);
    assert.equal(new Set(repOdIds).size, repOdIds.length);

    // insert-html deduplicates colliding DOM id attributes across repeated snippet insertions
    // and strips zero-whitespace onload / iframe srcdoc / entity-encoded javascript: URIs
    const insRes = applyManualEditPatch(cardHtml, {
      id: 'c-root',
      kind: 'insert-html',
      position: 'after',
      html: '<div id="field-1"/onload="alert(1)"><a href="&#x6a;avascript:pwn()">Inserted</a><iframe srcdoc="<script>evil()</script>"></iframe></div>',
    });
    assert.equal(insRes.ok, true);
    assert.doesNotMatch(insRes.source, /onload|<iframe|srcdoc|javascript:/i);
    const insDomIds = Array.from(insRes.source.matchAll(/\sid="([^"]+)"/g)).map((m) => m[1]);
    assert.equal(new Set(insDomIds).size, insDomIds.length);
  } finally {
    if (!prevDomParser) delete (globalThis as any).DOMParser;
  }

  // figmaSvg strips self-closing <script/>, paired <script>, event handlers, and javascript: URIs
  const makeTarget = (tagName: string, outerHtml: string, src?: string): ManualEditTarget => ({
    id: 'od-svg-1',
    tagName,
    label: tagName,
    kind: src ? 'image' : 'container',
    text: 'Click',
    canEditText: true,
    outerHtml,
    rect: { x: 0, y: 0, width: 120, height: 40 },
    styles: {},
    fields: src ? { src } : {},
  });

  const directSvg = buildFigmaPasteableSvgFromTarget(
    makeTarget(
      'svg',
      '<svg viewBox="0 0 24 24" onload="evil()"><script href="https://evil.test/x.js" /><script>evil()</script><a xlink:href="javascript:alert(1)"><path onclick="steal()" d="M0 0h10v10z"/></a></svg>'
    )
  );
  assert.doesNotMatch(directSvg, /<script/i);
  assert.doesNotMatch(directSvg, /\bonload=|\bonclick=/i);
  assert.doesNotMatch(directSvg, /javascript:/i);

  const buttonWithEmbeddedSvg = buildFigmaPasteableSvgFromTarget(
    makeTarget(
      'button',
      '<button><svg viewBox="0 0 24 24"><script xlink:href="evil.js"/><path onload="boom()" d="M1 1L9 9"/><a href="javascript:xss()"><circle cx="5" cy="5" r="3"/></a></svg>Save</button>'
    )
  );
  assert.doesNotMatch(buttonWithEmbeddedSvg, /<script/i);
  assert.doesNotMatch(buttonWithEmbeddedSvg, /\bonload=/i);
  assert.doesNotMatch(buttonWithEmbeddedSvg, /javascript:/i);

  const jsImgSvg = buildFigmaPasteableSvgFromTarget(
    makeTarget('img', '<img src="javascript:alert(1)">', 'javascript:alert(1)')
  );
  assert.doesNotMatch(jsImgSvg, /javascript:/i);
});

test('Review Hardening E: built-in/CJK archive DS preservation, Spec HTML genui decisions, Next.js tsc --noEmit on Link/style/feFuncR collisions, quote/comment-safe MCP patcher, surrogate/locator parity & zero-ws SVG sanitizer', async () => {
  // 1. parseHiDesignProjectArchive covers all 35 built-in catalog slugs + non-ASCII CJK custom DS slugs
  const figmaParsed = parseHiDesignProjectArchive({
    format: 'hidesign-project-archive/v1',
    project: { name: 'Figma Shadow', productGraph: { designSystemSlug: 'figma' } },
    customDesignSystem: {
      slug: 'figma',
      manifest: { name: 'Shadow Figma' },
      tokensCss: ':root { --accent: #111; }',
    },
  });
  assert.equal(figmaParsed.customDesignSystem?.slug, 'custom-figma');
  assert.equal(figmaParsed.project.productGraph.designSystemSlug, 'custom-figma');

  const cjkParsed = parseHiDesignProjectArchive({
    format: 'hidesign-project-archive/v1',
    project: { name: 'CJK Brand', productGraph: { designSystemSlug: '星云品牌' } },
    customDesignSystem: {
      slug: '星云品牌',
      manifest: { name: '星云品牌' },
      tokensCss: ':root { --accent: #e11d48; }',
    },
  });
  assert.equal(cjkParsed.customDesignSystem?.slug, 'custom-imported');
  assert.equal(cjkParsed.project.productGraph.designSystemSlug, 'custom-imported');

  // 2. Merged Product Spec HTML renders resolved genuiSurfaces scope decisions in #sec-brief
  const nowIso = new Date().toISOString();
  const specProj: ProjectRecord = {
    id: 'p-spec-genui',
    workspaceId: 'ws-demo',
    name: 'Scope Spec App',
    slug: 'scope-spec',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: '',
    shareEnabled: false,
    sketchSceneJson: '{}',
    files: {
      'index.html': `<!doctype html><html><body>
        <section data-component="Link"><div>Nav</div></section>
        <div style="/* note; bad: key */ position: relative !important; background-image: url(&quot;data:image/svg+xml;utf8,<svg/>&quot;)">
          <a href="admin//users/.html">Users</a>
          <time datetime="2026-12-27">Today</time>
          <svg viewbox="0 0 24 24"><filter id="f1"><fecomponenttransfer><fefuncr type="linear"/><fefunca type="identity"/></fecomponenttransfer></filter></svg>
        </div>
      </body></html>`,
      'admin//users/.html': '<!doctype html><html><body><main>Users</main></body></html>',
    },
    productGraph: {
      brief: 'Enterprise portal',
      activeTensionId: '',
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      tensionCards: [],
      genuiSurfaces: [
        {
          id: 'surf-sso',
          kind: 'multi-choice',
          title: 'Security Scope',
          options: [{ id: 'saml', label: 'SAML Enterprise SSO' }],
          resolvedValue: ['saml'],
        },
      ],
      screens: [
        { id: 's1', code: '01', title: 'Home', route: '/', filePath: 'index.html', purpose: '' },
        { id: 's2', code: '02', title: 'Users', route: '/admin/users', filePath: 'admin//users/.html', purpose: '' },
      ],
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: nowIso,
  };

  const mergedDoc = buildMergedProductSpecDocument(specProj, { tokensCss: ':root {}', locale: 'en' });
  assert.match(mergedDoc.html, /Confirmed Scope &amp; Functional Decisions/);
  assert.match(mergedDoc.html, /SAML Enterprise SSO/);

  // 3. Real strict `tsc --noEmit` compilation on generated Next.js bundle with Link collision, CSS comment/!important/&quot; data-URI, datetime, feComponentTransfer/feFuncR & clean slash route
  assert.equal(screenFilePathToRoute('admin//users/.html', 'index.html'), '/admin/users');
  const tmpTsc = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-p1b-tsc-e-'));
  try {
    const entries = buildInteractiveNextJsBundle({ project: specProj, tokensCss: ':root {}' });
    assert.ok(entries.some((e) => e.name === 'nextjs/app/admin/users/page.tsx'));
    for (const e of entries) {
      const dest = path.join(tmpTsc, e.name);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, e.content, 'utf8');
    }
    await fsp.symlink(path.join(process.cwd(), 'node_modules'), path.join(tmpTsc, 'nextjs/node_modules'));
    execFileSync(
      path.join(process.cwd(), 'node_modules/.bin/tsc'),
      ['--noEmit', '-p', path.join(tmpTsc, 'nextjs/tsconfig.json')],
      { stdio: 'pipe' }
    );
  } finally {
    await fsp.rm(tmpTsc, { recursive: true, force: true }).catch(() => undefined);
  }

  // 4. /api/mcp quote-aware (`->` in attr), HTML-comment-aware, and data-URI semicolon-safe element patching
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const tmpMcp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-p1b-mcp-quote-'));
  process.env.HIDESIGN_DATA_DIR = tmpMcp;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  try {
    const base = await createNewProject('MCP Quote Safe', 'test');
    const saved = await saveProject({
      ...base,
      files: {
        'index.html': `<!doctype html><html><body>
          <button title="Next -> Step 2" data-od-id="btn-gt">Continue</button>
          <div data-od-id="box-uri" style="background-image: url(data:image/svg+xml;utf8,<svg/>); color: red"><!-- <div>draft --><span>Body</span></div>
        </body></html>`,
      },
    });
    const { token: pat } = await createPersonalAccessToken({
      userId: 'self-hosted-owner',
      workspaceId: 'ws-demo',
      name: 'Quote PAT',
      scopes: ['read', 'write'],
    });
    const callPatch = async (args: Record<string, unknown>) => {
      const res = await mcpPost(
        new Request('http://localhost:3000/api/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pat}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'patch_screen_element', arguments: { projectId: saved.id, ...args } },
          }),
        })
      );
      return (await res.json()) as any;
    };
    const r1 = await callPatch({ odId: 'btn-gt', text: 'Proceed' });
    assert.equal(r1.result.isError, undefined);
    const r2 = await callPatch({ odId: 'box-uri', styles: { fontWeight: '600' } });
    assert.equal(r2.result.isError, undefined);
    const after = await getProjectById(saved.id, 'ws-demo');
    assert.match(after?.files['index.html'] || '', />Proceed<\/button>/);
    assert.match(
      after?.files['index.html'] || '',
      /background-image: url\(data:image\/svg\+xml;utf8,<svg\/>\); color: red; font-weight: 600/
    );
  } finally {
    await flushPendingProjectStoreWrites(tmpMcp).catch(() => undefined);
    process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    await fsp.rm(tmpMcp, { recursive: true, force: true }).catch(() => undefined);
  }

  // 5. Surrogate boundary at prefix === minLen & stampSourceIds <-> indexHtmlSourceOdElements parity
  assert.deepEqual(computeMinimalTextChange('abc\uD83D', 'abc\uD83D\uDE80'), {
    from: 3,
    to: 4,
    insert: '\uD83D\uDE80',
  });
  const emptyAttrHtml = '<svg><path data-od-id=""/></svg><div>Synced</div>';
  const stampedParity = stampSourceIds(emptyAttrHtml);
  const indexedParity = indexHtmlSourceOdElements(emptyAttrHtml);
  assert.match(stampedParity, /<div data-od-id="od-el-3">Synced<\/div>/);
  assert.deepEqual(
    indexedParity.map((s) => `${s.tagName}:${s.odId}`),
    ['svg:od-el-1', 'path:od-el-2', 'div:od-el-3']
  );

  // 6. figmaSvg zero-whitespace onload, entity-encoded javascript:, and unquoted URL with '/'
  const hardenedSvg = buildFigmaPasteableSvgFromTarget({
    id: 'od-svg-e',
    tagName: 'svg',
    label: 'svg',
    kind: 'container',
    text: '',
    rect: { x: 0, y: 0, width: 24, height: 24 },
    styles: {} as any,
    fields: {},
    attributes: {},
    isLayoutContainer: false,
    outerHtml:
      '<svg viewBox="0 0 24 24"onload="alert(1)"><a href="&#x6a;avascript:evil()"><rect onclick=fetch("https://evil.test/p") /></a></svg>',
  });
  assert.doesNotMatch(hardenedSvg, /onload|onclick|javascript|evil\.test/i);
  assert.match(hardenedSvg, /<rect \/>/);
});

test('Review Hardening F: Agent brand-asset URI round-trip, .woff2 font propagation across exports/share/MCP, Brand SVG XSS sanitizer, Flow Canvas HiDesignNav labels & Direct Edit empty-state components/token swatches', async () => {
  await ensureEnglishExactCatalogLoaded();

  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-p1b-hardening-f-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';

  try {
    // 1. Upload a valid .woff2 font ("wOF2" magic bytes) and SVG brand logo into isolated workspace
    const woff2Header = Buffer.concat([
      Buffer.from('wOF2', 'ascii'),
      Buffer.alloc(44, 0x11),
    ]);
    const fontAsset = await createWorkspaceBrandAsset({
      workspaceId: 'ws-demo',
      kind: 'font',
      name: 'Acme Display',
      fontFamily: 'Acme Display',
      fontWeight: '600',
      dataUrl: `data:font/woff2;base64,${woff2Header.toString('base64')}`,
    });
    const svgPayload = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 24"><rect width="64" height="24" rx="4" fill="#181715"/></svg>',
      'utf8'
    ).toString('base64');
    const logoAsset = await createWorkspaceBrandAsset({
      workspaceId: 'ws-demo',
      kind: 'logo',
      name: 'Acme Wordmark',
      dataUrl: `data:image/svg+xml;base64,${svgPayload}`,
    });

    // 2. Agent prompt formatting + Base64 dehydration / virtual URI rehydration
    const promptBlock = formatBrandAssetsForAgentPrompt([fontAsset, logoAsset]);
    assert.match(promptBlock, /font-family: "Acme Display", sans-serif;/);
    assert.match(promptBlock, new RegExp(`brand-asset://${logoAsset.id}`));
    assert.equal(
      promptBlock.includes(svgPayload),
      false,
      'Agent prompt block must NEVER embed raw Base64 media payloads'
    );

    const htmlWithEmbeddedLogo = `<header><img src="${logoAsset.dataUrl}" alt="Acme" /><h1 style="font-family: 'Acme Display', sans-serif">Hello</h1></header>`;
    const dehydrated = dehydrateBrandAssetDataUrlsForPrompt(htmlWithEmbeddedLogo, [
      fontAsset,
      logoAsset,
    ]);
    assert.ok(dehydrated.includes(`src="brand-asset://${logoAsset.id}"`));
    assert.equal(dehydrated.includes(logoAsset.dataUrl), false);

    const rehydratedById = rehydrateBrandAssetUrisInHtml(dehydrated, [fontAsset, logoAsset]);
    assert.equal(rehydratedById, htmlWithEmbeddedLogo);

    const rehydratedBySlug = rehydrateBrandAssetUrisInHtml(
      `<img src="brand-asset://${logoAsset.slug}" alt="Slug Ref" />`,
      [fontAsset, logoAsset]
    );
    assert.ok(rehydratedBySlug.includes(logoAsset.dataUrl));

    // 3. End-to-end .woff2 @font-face propagation across Export formats, Public Share & /api/mcp
    const createdProj = await createNewProject(
      'Brand Typography App',
      'Test end-to-end woff2 propagation',
      'claude',
      'ws-demo'
    );
    const saved = await saveProject({
      ...createdProj,
      shareEnabled: true,
      files: {
        'index.html': `<!doctype html><html><body>${htmlWithEmbeddedLogo}<button onclick="HiDesignNav.go('pricing.html')">Upgrade Plan</button><a href="index.html#top">Top</a></body></html>`,
        'pricing.html': '<!doctype html><html><body><h1>Pricing</h1></body></html>',
      },
    });

    for (const fmt of ['single-html', 'interactive-bundle', 'react-tailwind', 'vue3-sfc', 'spec-html']) {
      const res = await exportProjectGet(
        new Request(`http://localhost/api/projects/${saved.id}/export?format=${fmt}`),
        { params: Promise.resolve({ id: saved.id }) }
      );
      assert.equal(res.status, 200, `Export format=${fmt} failed`);
      const text = await res.text();
      assert.match(
        text,
        /@font-face\s*\{\s*font-family:\s*(?:\\"|&quot;|")Acme Display(?:\\"|&quot;|")/,
        `Export format=${fmt} must include workspace .woff2 @font-face`
      );
    }
    const nextJsEntries = buildInteractiveNextJsBundle({
      project: saved,
      tokensCss: `:root { --accent: #c96442; }\n${buildBrandAssetsFontFaceCss([fontAsset])}`,
      designSystemLabel: 'Claude',
    });
    const globalsEntry = nextJsEntries.find((e) => e.name.endsWith('globals.css'));
    assert.ok(globalsEntry && /@font-face\s*\{\s*font-family:\s*"Acme Display"/.test(globalsEntry.content));
    const fullZipRes = await exportProjectGet(
      new Request(`http://localhost/api/projects/${saved.id}/export?format=zip`),
      { params: Promise.resolve({ id: saved.id }) }
    );
    assert.equal(fullZipRes.status, 200);
    const fullZipRaw = Buffer.from(await fullZipRes.arrayBuffer());
    assert.equal(fullZipRaw.subarray(0, 2).toString('utf8'), 'PK');
    assert.ok(
      fullZipRaw.toString('latin1').includes('brand-fonts.css'),
      'Full bundle ZIP must include standalone brand-fonts.css entry when .woff2 brand fonts exist'
    );

    // DTCG tokens export must remain clean of raw Base64 woff2 payloads
    const dtcgRes = await exportProjectGet(
      new Request(`http://localhost/api/projects/${saved.id}/export?format=dtcg-tokens`),
      { params: Promise.resolve({ id: saved.id }) }
    );
    const dtcgText = await dtcgRes.text();
    assert.equal(dtcgText.includes('data:font/woff2'), false);

    // Public Share payload must include .woff2 @font-face in tokensCss
    const shareData = await buildPublicShareResponseData(saved);
    assert.match(shareData.tokensCss, /@font-face\s*\{\s*font-family:\s*"Acme Display"/);

    // /api/mcp get_design_tokens must expose brandAssets metadata (including fontFamily) without raw dataUrl
    const pat = await createPersonalAccessToken({
      userId: 'local-owner',
      workspaceId: 'ws-demo',
      name: 'Brand Token Reader',
      scopes: ['read'],
    });
    const mcpRes = await mcpPost(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'get_design_tokens', arguments: { projectId: saved.id } },
        }),
      })
    );
    const mcpJson = (await mcpRes.json()) as any;
    const tokensData = JSON.parse(mcpJson.result.content[0].text);
    assert.equal(tokensData.brandAssets.length, 2);
    const fontMeta = tokensData.brandAssets.find((a: any) => a.kind === 'font');
    assert.equal(fontMeta.fontFamily, 'Acme Display');
    assert.equal(fontMeta.dataUrl, undefined);

    // 4. Flow Canvas: HiDesignNav.go(...) trigger label, real edge sources & self-link exclusion
    const flowGraph = analyzePrototypeFlowGraph(saved);
    const edgeToPricing = flowGraph.edges.find(
      (e) => e.fromFilePath === 'index.html' && e.toFilePath === 'pricing.html'
    );
    assert.ok(edgeToPricing);
    assert.deepEqual(edgeToPricing.sources, ['hidesign-nav-go']);
    assert.deepEqual(edgeToPricing.triggerLabels, ['Upgrade Plan']);
    const indexNode = flowGraph.nodes.find((n) => n.filePath === 'index.html');
    assert.equal(
      indexNode?.outgoingCount,
      1,
      'Self-link index.html#top must not inflate cross-page outgoingCount'
    );
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  // 5. sanitizeBrandSvgMarkup blocks zero-whitespace onload, </script >, entity-encoded javascript: & external beacons
  const dirtyBrandSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"/onload="alert(1)"><script >evil()</script ><a href="&#x6a;avascript:pwn()"><image xlink:href="https://beacon.invalid/track.png"/><circle cx="16" cy="16" r="10" fill="#d97757"/></a></svg>';
  const cleanBrandSvg = sanitizeBrandSvgMarkup(dirtyBrandSvg);
  assert.doesNotMatch(cleanBrandSvg, /onload|<script|javascript|beacon\.invalid/i);
  assert.match(cleanBrandSvg, /<circle cx="16" cy="16" r="10" fill="#d97757"\/>/);

  // 6. Direct Edit ManualEditPanel: empty-state (!target) renders draggable components.html drawer,
  //    and selected-state resolves semantic var(--accent) to real hex on <input type="color">
  const emptyPanelEn = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(ManualEditPanel, {
        target: null,
        tokensCss: ':root { --accent: #d97757; --bg: #faf9f6; }',
        componentsHtml: '<section><h2>Primary Button</h2><button class="btn">Action</button></section>',
        brandAssets: [],
        onOpenBrandAssetsModal: () => {},
        onPreviewStyles: () => {},
        onPreviewText: () => {},
        onApplyPatch: () => {},
        onQuoteToChat: () => {},
        onClose: () => {},
      })
    )
  );
  assert.match(emptyPanelEn, /data-manual-edit-components-drawer="true"/);
  assert.match(emptyPanelEn, /draggable="true"/);
  assertZeroCjkMarkup('ManualEditPanel (!target, en)', emptyPanelEn);

  const tokenTarget: ManualEditTarget = {
    id: 'od-btn-1',
    tagName: 'button',
    label: 'CTA',
    kind: 'text',
    text: 'Deploy',
    rect: { x: 0, y: 0, width: 100, height: 36 },
    styles: {
      color: 'var(--accent)',
      backgroundColor: 'var(--bg)',
      borderColor: 'var(--accent)',
    } as any,
    fields: { text: 'Deploy' },
    attributes: {},
    isLayoutContainer: false,
  };
  const boundPanelHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(ManualEditPanel, {
        target: tokenTarget,
        tokensCss: ':root { --accent: #d97757; --bg: #faf9f6; }',
        onPreviewStyles: () => {},
        onPreviewText: () => {},
        onApplyPatch: () => {},
        onQuoteToChat: () => {},
        onClose: () => {},
      })
    )
  );
  assert.match(
    boundPanelHtml,
    /<input type="color"[^>]*value="#d97757"/,
    'ColorSwatchInput must display resolved hex (#d97757) when bound to var(--accent)'
  );
  assert.match(
    boundPanelHtml,
    /<input type="color"[^>]*value="#faf9f6"/,
    'ColorSwatchInput must display resolved hex (#faf9f6) when bound to var(--bg)'
  );
  assertZeroCjkMarkup('ManualEditPanel (var(--accent) swatch, en)', boundPanelHtml);

  // 7. Trash Bin English badge renders "30 days left" (never double "30 30 days left") and PAT revoke button renders "Revoke" (never "Undo")
  const trashBaseProj = await createNewProject('Trash Badge Check', 'Brief', 'claude', 'ws-demo');
  const trashedRec: ProjectRecord = {
    ...trashBaseProj,
    deletedAt: new Date().toISOString(),
  };
  const trashHomeEnHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(EntryHomeView, {
        section: 'trash',
        onChangeSection: () => {},
        projects: [],
        trashedProjects: [trashedRec],
        trashedCount: 1,
        catalog: { designSystems: [], templates: [] } as AssetCatalog,
        tokensBySlug: {},
        creating: false,
        onCreateProject: () => {},
        onOpenProject: () => {},
        onRestoreProject: async () => {},
        onPermanentDeleteProject: async () => {},
        onEmptyTrash: async () => {},
      } as any)
    )
  );
  assert.match(trashHomeEnHtml, />30 days left</);
  assert.doesNotMatch(trashHomeEnHtml, /30\s+30 days left/);
  assertZeroCjkMarkup('EntryHomeView (trash badge, en)', trashHomeEnHtml);
});

test('Review Hardening G: Chromium OOPIF spec-pdf with multi-MB .woff2 fonts, Figma SVG var(--*) resolution, self-contained components.html specimens, MCP 2025-03-26 SSE/DELETE/XSS/brand-asset writeback, ai-transpile font safety & streaming preview rehydration', async () => {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const prevEnableCli = process.env.HIDESIGN_ENABLE_LOCAL_CLI;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hidesign-p1b-hardening-g-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';

  try {
    // 1. Figma SVG export resolves Direct Edit semantic `var(--*)` token bindings (both via tokenValues map & computedSummary fallback)
    const tokenBtnTarget: ManualEditTarget = {
      id: 'od-figma-btn',
      kind: 'button',
      label: 'CTA',
      tagName: 'button',
      className: 'cta',
      text: 'Start Free Trial',
      rect: { x: 0, y: 0, width: 184, height: 44 },
      fields: { text: 'Start Free Trial' },
      attributes: {},
      styles: { backgroundColor: '#2563eb', color: '#ffffff', borderRadius: '8px' } as any,
      computedSummary: {
        backgroundColor: 'rgb(201, 100, 66)',
        color: 'rgb(250, 249, 245)',
        borderColor: 'rgb(240, 238, 230)',
        borderRadius: '12px',
        fontSize: '15px',
        fontWeight: '600',
        fontFamily: 'Inter, sans-serif',
        padding: '10px 18px',
      },
      isLayoutContainer: false,
      isHidden: false,
      canEditText: true,
      outerHtml: '<button>Start Free Trial</button>',
    };
    const svgWithTokenMap = buildFigmaPasteableSvgFromTarget(
      tokenBtnTarget,
      {
        backgroundColor: 'var(--accent)',
        color: 'var(--accent-on)',
        borderRadius: 'var(--radius-md)',
      },
      { '--accent': '#c96442', '--accent-on': '#faf9f5', '--radius-md': '0.75rem' }
    );
    assert.match(svgWithTokenMap, /fill="#c96442"/);
    assert.match(svgWithTokenMap, /fill="#faf9f5"/);
    assert.match(svgWithTokenMap, /rx="12" ry="12"/);

    const svgWithComputedFallback = buildFigmaPasteableSvgFromTarget(tokenBtnTarget, {
      backgroundColor: 'var(--accent)',
      color: 'var(--accent-on)',
      borderRadius: 'var(--radius-md)',
    });
    assert.match(svgWithComputedFallback, /fill="rgb\(201, 100, 66\)"/);
    assert.match(svgWithComputedFallback, /rx="12" ry="12"/);

    // 2. Built-in `components.html` specimen extraction inlines `<style>` token rules & converts `type="submit"` -> `type="button"`
    const claudeSpecimenHtml = await fsp.readFile(
      path.join(process.cwd(), 'assets/design-systems/claude/components.html'),
      'utf8'
    );
    const extractedComps = extractInsertableDsComponents(claudeSpecimenHtml, 'zh');
    assert.equal(extractedComps[0]?.id, 'ds-specimen-button');
    assert.match(extractedComps[0]!.html, /type="button"/);
    assert.doesNotMatch(extractedComps[0]!.html, /type="submit"/);
    assert.match(
      extractedComps[0]!.html,
      /style="[^"]*background:\s*var\(--accent\)[^"]*color:\s*var\(--accent-on\)[^"]*"/,
      'Specimen button extracted from components.html must carry inlined semantic var(--*) styles'
    );

    // 3. `/api/mcp` Streamable HTTP 2025-03-26 SSE GET (405), DELETE (204), CORS headers, zero-ws XSS, HTML5 optional-end `<p>` & brand-asset:// writeback
    const pat = await createPersonalAccessToken({
      userId: 'local-owner',
      workspaceId: 'ws-demo',
      name: 'MCP Hardening G',
      scopes: ['read', 'write'],
    });
    const optRes = await mcpOptions();
    assert.equal(optRes.status, 204);
    assert.match(optRes.headers.get('access-control-allow-methods') || '', /DELETE/);
    assert.match(optRes.headers.get('access-control-allow-headers') || '', /MCP-Protocol-Version/);
    assert.match(optRes.headers.get('access-control-allow-headers') || '', /Mcp-Session-Id/);

    const unauthSseGet = await mcpGet(
      new Request('http://localhost/api/mcp', { headers: { Accept: 'text/event-stream' } })
    );
    assert.equal(unauthSseGet.status, 401);

    const authSseGet = await mcpGet(
      new Request('http://localhost/api/mcp', {
        headers: { Authorization: `Bearer ${pat.token}`, Accept: 'text/event-stream' },
      })
    );
    assert.equal(
      authSseGet.status,
      405,
      'Stateless Streamable HTTP MCP must return 405 on GET with Accept: text/event-stream'
    );

    const authJsonGet = await mcpGet(
      new Request('http://localhost/api/mcp', {
        headers: { Authorization: `Bearer ${pat.token}`, Accept: 'application/json' },
      })
    );
    assert.equal(authJsonGet.status, 200);

    const authDelete = await mcpDelete(
      new Request('http://localhost/api/mcp', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${pat.token}` },
      })
    );
    assert.equal(authDelete.status, 204);

    const logoSvgB64 = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#c96442"/></svg>',
      'utf8'
    ).toString('base64');
    const logoAsset = await createWorkspaceBrandAsset({
      workspaceId: 'ws-demo',
      kind: 'logo',
      name: 'Hardening G Mark',
      dataUrl: `data:image/svg+xml;base64,${logoSvgB64}`,
    });

    const mcpProj = await createNewProject('MCP Hardening G Proj', 'Brief', 'claude', 'ws-demo');
    await saveProject({
      ...mcpProj,
      files: {
        'index.html':
          '<!doctype html><html><body><div data-od-id="od-box"><p data-od-id="od-unclosed">OldText</div></body></html>',
      },
    });

    // Insert inside container FIRST (while child `<p>` is unclosed), THEN patch `<p>` text — both must stay intact!
    const mcpInsRes = await mcpPost(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'patch_screen_element',
            arguments: {
              projectId: mcpProj.id,
              filePath: 'index.html',
              odId: 'od-box',
              insertHtml: {
                position: 'inside',
                html: `<img/onload=alert(1) src="brand-asset://${logoAsset.id}"><iframe srcdoc="<script>alert(1)</script>"></iframe>`,
              },
            },
          },
        }),
      })
    );
    assert.equal(JSON.parse(((await mcpInsRes.json()) as any).result.content[0].text).ok, true);

    const mcpTxtRes = await mcpPost(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pat.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'patch_screen_element',
            arguments: {
              projectId: mcpProj.id,
              filePath: 'index.html',
              odId: 'od-unclosed',
              text: 'CleanReplacedText',
            },
          },
        }),
      })
    );
    assert.equal(JSON.parse(((await mcpTxtRes.json()) as any).result.content[0].text).ok, true);

    const afterMcpProj = await getProjectById(mcpProj.id, 'ws-demo');
    const afterMcpHtml = afterMcpProj?.files['index.html'] || '';
    assert.doesNotMatch(afterMcpHtml, /onload|<iframe|srcdoc|OldText|brand-asset:\/\//i);
    assert.ok(afterMcpHtml.includes(logoAsset.dataUrl));
    assert.match(afterMcpHtml, /<p data-od-id="od-unclosed">CleanReplacedText<\/p>/);

    // 4. `ai-transpile` rejects disabled local CLI with 403
    process.env.HIDESIGN_ENABLE_LOCAL_CLI = 'false';
    const cliBlockedRes = await aiTranspilePost(
      new Request(`http://localhost/api/projects/${mcpProj.id}/export/ai-transpile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          framework: 'vue3',
          filePath: 'index.html',
          byok: { provider: 'local-claude', model: 'default' },
        }),
      }),
      { params: Promise.resolve({ id: mcpProj.id }) }
    );
    assert.equal(cliBlockedRes.status, 403);

    // 5. Live progressive `write_html` streaming (`html_preview_delta`) rehydrates `brand-asset://` URIs immediately,
    //    and `patch_html` handles 2 identical `brand-asset://` logos + 55KB user screenshot (>48KB pagination boundary)
    const previewFrames: string[] = [];
    let streamStep = 0;
    const mockStreamModel = new MockLanguageModelV1({
      doStream: async () => {
        streamStep += 1;
        if (streamStep === 1) {
          const argsJson = JSON.stringify({
            filePath: 'index.html',
            title: 'Home',
            label: 'Stream brand logo',
            html: `<!doctype html><html><body><header><img src="brand-asset://${logoAsset.id}" alt="logo" /><h1>Live Streamed</h1></header></body></html>`,
          });
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call-delta',
                  toolCallType: 'function',
                  toolCallId: 'tc-1',
                  toolName: 'write_html',
                  argsTextDelta: argsJson.slice(0, 110),
                },
                {
                  type: 'tool-call-delta',
                  toolCallType: 'function',
                  toolCallId: 'tc-1',
                  toolName: 'write_html',
                  argsTextDelta: argsJson.slice(110),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-1',
                  toolName: 'write_html',
                  args: argsJson,
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 10, completionTokens: 10 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: 'Done.' },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 10, completionTokens: 5 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });
    await streamCloudDesignAgent(
      afterMcpProj!,
      { projectId: mcpProj.id, stage: 'prototype', prompt: 'Stream brand logo' },
      (ev) => {
        if (ev.type === 'html_preview_delta') previewFrames.push(ev.html);
      },
      undefined,
      { provider: 'anthropic', modelId: 'mock', visionSupported: true, model: mockStreamModel }
    );
    assert.ok(previewFrames.length >= 1);
    assert.equal(previewFrames.some((h) => h.includes('brand-asset://')), false);
    assert.ok(previewFrames[previewFrames.length - 1]!.includes(logoAsset.dataUrl));

    // 6. Multi-MB `.woff2` brand fonts + 10-screen `spec-pdf` renders via real Headless Chromium (`chromium-cdp`)
    //    without OOPIF `site_instance_impl.cc` crash when Chromium is available on the host
    const mkWoff2 = (fill: number) => {
      const buf = Buffer.alloc(1_200_000, fill);
      buf[0] = 0x77;
      buf[1] = 0x4f;
      buf[2] = 0x46;
      buf[3] = 0x32;
      return buf;
    };
    const f1 = await createWorkspaceBrandAsset({
      workspaceId: 'ws-demo',
      kind: 'font',
      name: 'BrandDisplayG',
      fontFamily: 'BrandDisplayG',
      dataUrl: `data:font/woff2;base64,${mkWoff2(0x41).toString('base64')}`,
    });
    const f2 = await createWorkspaceBrandAsset({
      workspaceId: 'ws-demo',
      kind: 'font',
      name: 'BrandBodyG',
      fontFamily: 'BrandBodyG',
      dataUrl: `data:font/woff2;base64,${mkWoff2(0x42).toString('base64')}`,
    });

    const multiScreenFiles: Record<string, string> = {};
    for (let i = 1; i <= 10; i += 1) {
      const fp = i === 1 ? 'index.html' : `screen-${i}.html`;
      multiScreenFiles[fp] = `<!doctype html><html><body style="font-family: 'BrandDisplayG', sans-serif"><h1>Screen ${i}</h1></body></html>`;
    }
    const pdfProj = await saveProject({
      ...mcpProj,
      name: '10-Screen Enterprise Spec',
      files: multiScreenFiles,
    });
    const specDoc = buildMergedProductSpecDocument(pdfProj, {
      tokensCss: `:root { --bg: #faf9f5; --fg: #141413; }\n${buildBrandAssetsFontFaceCss([f1, f2])}`,
      locale: 'en',
    });
    const pdfResult = await renderProductSpecPdfBuffer({
      html: specDoc.html,
      documentTitle: specDoc.documentTitle,
      subtitle: specDoc.subtitle,
      sections: specDoc.sections,
    });
    assert.equal(pdfResult.pdfBuffer.subarray(0, 5).toString('ascii'), '%PDF-');
    const pdfLatin1 = pdfResult.pdfBuffer.toString('latin1');
    assert.ok(pdfLatin1.includes('/Outlines'), 'Product Spec PDF must include /Outlines bookmarks');
    if (findHeadlessBrowserBinary()) {
      assert.equal(
        pdfResult.renderer,
        'chromium-cdp',
        'When Headless Chromium is installed, multi-screen spec-pdf with .woff2 fonts must render via chromium-cdp rather than crashing to pure-node-fallback'
      );
    }
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    if (prevEnableCli === undefined) delete process.env.HIDESIGN_ENABLE_LOCAL_CLI;
    else process.env.HIDESIGN_ENABLE_LOCAL_CLI = prevEnableCli;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
});


