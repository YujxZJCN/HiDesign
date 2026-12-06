import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandPaletteModal } from '../apps/web/src/components/od/CommandPaletteModal.tsx';
import {
  DesignSystemSubscriptionsModal,
  doesSubscriptionUrlMatchExample,
  EXAMPLE_SUBSCRIPTION_SOURCES,
  ExtractUrlDesignSystemModal,
  ImportDesignSystemModal,
} from '../apps/web/src/components/od/DesignSystemAcquireModals.tsx';
import { DesignSystemPreviewModal } from '../apps/web/src/components/od/DesignSystemModals.tsx';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView.tsx';
import { copyTextToClipboard } from '../apps/web/src/lib/clipboard.ts';
import {
  analyzeWebsiteDesignSignals,
  applyGroundedLlmWebsiteSynthesis,
  assertSafeOutboundUrl,
  captureRenderedWebsiteDesign,
  cleanFontFamilyList,
  createAndSyncSubscription,
  createCustomDesignSystem,
  executeExtractDesignSystemFromUrlTool,
  extractDesignSystemFromWebsite,
  fetchRemoteDesignSystemSource,
  findHeadlessBrowserBinary,
  importDesignSystems,
  loadAssetCatalog,
  loadDesignSystemBundle,
  parseGithubSourceSpec,
  parseImportedDesignSystems,
  readResponseTextWithLimit,
  resolveSubscriptionCandidateUrls,
  safeFetchExternalUrl,
  samplePngVisualColors,
  syncDueWorkspaceSubscriptions,
  syncWorkspaceSubscription,
} from '../packages/agent-core/src/index';
import {
  addWorkspaceMemberByEmail,
  cascadeCleanupWorkspaceData,
  clearRevokedSessionsForTests,
  createNewProject,
  createWorkspaceForUser,
  listDsSubscriptions,
  registerUser,
  SESSION_COOKIE_NAME,
  switchUserWorkspace,
  upsertDsSubscription,
} from '../packages/db/src/index';
import {
  buildDesignSystemExportPackage,
  BUILTIN_DESIGN_SYSTEM_CATEGORY_BY_SLUG,
  classifyDesignSystemPolarity,
  computeContrastRatio,
  DESIGN_SYSTEM_CATEGORIES,
  inferDesignSystemCategoryFromText,
  parseTokensCssVars,
  resolveDesignSystemCategoryId,
  type AssetCatalog,
  type DesignSystemCatalogItem,
  type DesignSystemSubscriptionRecord,
  type ExtractWebsiteDesignSystemResponse,
  type ImportDesignSystemResponse,
} from '../packages/shared/src/index';
import {
  computeDesignSystemCategoryFacets,
  groupDesignSystemsForSelect,
  matchesDesignSystemFilters,
} from '../apps/web/src/lib/designSystemDisplay';
import { GET as assetsGet } from '../apps/web/app/api/assets/route';
import { POST as extractUrlPost } from '../apps/web/app/api/assets/extract-url/route';
import { POST as importPost } from '../apps/web/app/api/assets/import/route';
import {
  DELETE as subsDelete,
  GET as subsGet,
  POST as subsPost,
  PUT as subsPut,
} from '../apps/web/app/api/assets/subscriptions/route';

async function withIsolatedDataEnv<T>(
  envOverrides: Record<string, string | undefined>,
  fn: (dataDir: string) => Promise<T>
): Promise<T> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-ds-lib-test-'));
  const saved: Record<string, string | undefined> = {};
  const keys = new Set<string>([
    'HIDESIGN_DATA_DIR',
    'DATABASE_URL',
    'HIDESIGN_AUTH_MODE',
    'HIDESIGN_ACCESS_PASSWORD',
    'HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL',
    'HIDESIGN_ALLOW_FAKE_IP_PROXY',
    'HIDESIGN_ASSETS_EXTRACT_RATE_LIMIT_PER_MIN',
    'HIDESIGN_ASSETS_IMPORT_RATE_LIMIT_PER_MIN',
    'HIDESIGN_ASSETS_SUB_RATE_LIMIT_PER_MIN',
    ...Object.keys(envOverrides),
  ]);
  for (const k of keys) {
    saved[k] = process.env[k];
  }
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  delete process.env.HIDESIGN_ACCESS_PASSWORD;
  process.env.HIDESIGN_ASSETS_EXTRACT_RATE_LIMIT_PER_MIN = '1000';
  process.env.HIDESIGN_ASSETS_IMPORT_RATE_LIMIT_PER_MIN = '1000';
  process.env.HIDESIGN_ASSETS_SUB_RATE_LIMIT_PER_MIN = '1000';
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  clearRevokedSessionsForTests();

  try {
    return await fn(tmpDir);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearRevokedSessionsForTests();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function withMockHttpServer<T>(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Requirement 1: Deterministic website signal extraction handles CSS vars, shadcn HSL, Tailwind, WCAG floor, and XSS sanitization', () => {
  // 1A: Dark developer website with CSS custom properties, var() indirection, Google Fonts & radius
  const darkHtml = `<!doctype html>
  <html lang="en">
    <head>
      <title>Linearity — Issue Tracking for Modern Teams</title>
      <meta property="og:site_name" content="Linearity" />
      <meta name="description" content="High-speed developer issue tracking and sprint planning platform." />
      <meta name="theme-color" content="#0b0d12" />
      <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;600;700&family=JetBrains+Mono&display=swap" />
      <style>
        :root {
          --brand-violet: #6e56cf;
          --bg: #0b0d12;
          --surface: #141722;
          --foreground: #f3f5fa;
          --muted-foreground: #8f96aa;
          --primary: var(--brand-violet);
          --radius-md: 10px;
        }
        body { background-color: var(--bg); color: var(--foreground); font-family: "Plus Jakarta Sans", sans-serif; }
        .card { background: var(--surface); border-radius: 10px; border: 1px solid rgba(255,255,255,0.09); }
        button.primary { background: var(--primary); color: #ffffff; border-radius: 8px; }
      </style>
    </head>
    <body><main class="card"><h1>Linearity</h1><button class="primary">Start</button></main></body>
  </html>`;

  const darkRes = analyzeWebsiteDesignSignals({
    sourceUrl: 'https://linearity.dev/',
    finalUrl: 'https://linearity.dev/',
    html: darkHtml,
    stylesheets: [],
  });

  assert.equal(darkRes.draft.name, 'Linearity 风格');
  assert.equal(darkRes.draft.styleMood, 'dark');
  assert.equal(darkRes.draft.bgColor.toLowerCase(), '#0b0d12');
  assert.equal(darkRes.draft.accentColor.toLowerCase(), '#6e56cf');
  assert.ok(
    computeContrastRatio(darkRes.draft.inkColor, darkRes.draft.bgColor) >= 4.5,
    'extracted ink color must satisfy WCAG AA contrast against bg'
  );
  assert.equal(darkRes.draft.radiusPx, 10);
  assert.ok(darkRes.evidence.detectedFonts.some((f) => /Plus Jakarta Sans/i.test(f)));
  assert.match(darkRes.draft.fontBody, /PingFang SC|Noto Sans SC/);
  assert.equal(darkRes.draft.category, 'AI 与开发');
  assert.match(darkRes.draft.tokensCss, /--accent:\s*#6e56cf/i);
  assert.match(darkRes.draft.designMd, /设计规范防火墙/);

  // 1B: Shadcn bare HSL triplets + Tailwind classes + warm editorial palette
  const shadcnHtml = `<!doctype html>
  <html>
    <head>
      <title>Atelier Journal</title>
      <style>
        :root {
          --background: 40 33% 98%;
          --card: 40 20% 95%;
          --foreground: 20 14% 12%;
          --primary: 142 71% 35%;
          --radius: 0.75rem;
        }
      </style>
    </head>
    <body class="bg-stone-50 text-stone-900 rounded-xl">
      <article class="rounded-xl p-6"><button class="bg-emerald-600 rounded-lg">Read</button></article>
    </body>
  </html>`;

  const shadcnRes = analyzeWebsiteDesignSignals({
    sourceUrl: 'https://atelier-journal.design/',
    finalUrl: 'https://atelier-journal.design/',
    html: shadcnHtml,
    stylesheets: [],
  });
  assert.notEqual(shadcnRes.draft.styleMood, 'dark');
  assert.match(shadcnRes.draft.bgColor, /^#[0-9a-f]{6}$/i);
  assert.match(shadcnRes.draft.accentColor, /^#[0-9a-f]{6}$/i);
  assert.equal(shadcnRes.draft.radiusPx, 12);
  assert.ok(computeContrastRatio(shadcnRes.draft.inkColor, shadcnRes.draft.bgColor) >= 4.5);

  // 1C: Hostile XSS/CSS breakout & low-contrast broken site
  const hostileHtml = `<!doctype html>
  <html>
    <head>
      <title>Evil</style><script>alert(1)</script></title>
      <style>
        body { background: #fefefe; color: #ffffff; font-family: "Bad</style><img src=x>", sans-serif; }
      </style>
    </head>
    <body>Hello</body>
  </html>`;

  const hostileRes = analyzeWebsiteDesignSignals({
    sourceUrl: 'https://hostile.example.com/',
    finalUrl: 'https://hostile.example.com/',
    html: hostileHtml,
    stylesheets: [],
  });
  assert.ok(
    computeContrastRatio(hostileRes.draft.inkColor, hostileRes.draft.bgColor) >= 4.5,
    'WCAG contrast floor must rescue white-on-near-white sites'
  );
  assert.equal(hostileRes.draft.tokensCss.includes('</style>'), false);
  assert.equal(hostileRes.draft.tokensCss.includes('<script>'), false);
  assert.equal(hostileRes.draft.fontDisplay.includes('</style>'), false);
});

test('Requirement 1: Outbound URL SSRF guard enforces metadata, private IP, redirect-hop, and Fake-IP proxy rules', async () => {
  // Always block cloud metadata even if allowPrivate=true
  for (const metaUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://[fd00:ec2::254]/latest/meta-data/',
  ]) {
    await assert.rejects(
      () => assertSafeOutboundUrl(metaUrl, { allowPrivate: true }),
      /SSRF/
    );
  }

  // Block non-HTTP(S) schemes & credentials
  await assert.rejects(() => assertSafeOutboundUrl('file:///etc/passwd', { allowPrivate: true }), /仅支持|SSRF/);
  await assert.rejects(() => assertSafeOutboundUrl('javascript:alert(1)', { allowPrivate: true }), /仅支持|SSRF/);
  await assert.rejects(
    () => assertSafeOutboundUrl('https://user:secret@example.com/feed.json', { allowPrivate: true }),
    /不允许包含|SSRF/
  );

  // Protected mode (`accounts`) blocks localhost, loopback, private LAN, single-label hosts, and DNS rebinding
  const protectedEnv = { HIDESIGN_AUTH_MODE: 'accounts' };
  for (const bad of [
    'http://127.0.0.1:8080/',
    'http://localhost:3000/',
    'http://10.0.0.5/',
    'http://192.168.1.10/',
    'http://[::1]:3000/',
    'http://redis:6379/',
  ]) {
    await assert.rejects(
      () => assertSafeOutboundUrl(bad, { env: protectedEnv }),
      /SSRF/
    );
  }

  await assert.rejects(
    () =>
      assertSafeOutboundUrl('https://rebind.example.com/', {
        env: protectedEnv,
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    /SSRF/
  );

  // Transparent proxy Fake-IP (198.18.0.0/15) allowed for public FQDNs when enabled, but reserved anchor 198.18.0.1 still blocked
  const fakeIpEnv = {
    HIDESIGN_AUTH_MODE: 'accounts',
    HIDESIGN_ALLOW_FAKE_IP_PROXY: 'true',
  };
  const okFakeIp = await assertSafeOutboundUrl('https://linear.app/', {
    env: fakeIpEnv,
    lookup: async () => [{ address: '198.18.0.42', family: 4 }],
  });
  assert.equal(okFakeIp, 'https://linear.app/');

  await assert.rejects(
    () =>
      assertSafeOutboundUrl('https://anchor.example.com/', {
        env: fakeIpEnv,
        lookup: async () => [{ address: '198.18.0.1', family: 4 }],
      }),
    /SSRF/
  );

  // Per-hop redirect SSRF protection blocks redirect to AWS IMDS
  await assert.rejects(
    () =>
      safeFetchExternalUrl('https://public.example.com/start', {
        env: protectedEnv,
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        baseFetch: async () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
          }),
      }),
    /SSRF/
  );
});

test('Requirement 1: End-to-end POST /api/assets/extract-url, linked stylesheet fetching, Stage 1 AI tool, and viewer RBAC', async () => {
  await withMockHttpServer(
    (req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
          <html>
            <head>
              <title>Aurora Finance — Treasury Workspace</title>
              <meta property="og:site_name" content="Aurora" />
              <meta name="description" content="Fintech treasury & payment dashboard" />
              <link rel="stylesheet" href="/styles/brand.css" />
            </head>
            <body><main class="panel"><h1>Aurora</h1><button class="cta">Transfer</button></main></body>
          </html>`);
        return;
      }
      if (req.url === '/styles/brand.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(`:root {
          --bg: #f8fafc;
          --surface: #ffffff;
          --fg: #0f172a;
          --accent: #0284c7;
          --radius: 8px;
        }
        body { background: var(--bg); color: var(--fg); }
        .cta { background: #0284c7; color: #fff; border-radius: 8px; }`);
        return;
      }
      if (req.url === '/image.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    },
    async (baseUrl) => {
      await withIsolatedDataEnv({}, async () => {
        // 1. Preview mode returns 200 without persisting
        const previewRes = await extractUrlPost(
          new Request('http://localhost/api/assets/extract-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: baseUrl, previewOnly: true, useAiEnhancement: false }),
          })
        );
        assert.equal(previewRes.status, 200);
        const previewJson = (await previewRes.json()) as ExtractWebsiteDesignSystemResponse;
        assert.equal(previewJson.evidence.stylesheetsAnalyzed, 1);
        assert.equal(previewJson.draft.accentColor.toLowerCase(), '#0284c7');
        assert.equal(previewJson.draft.bgColor.toLowerCase(), '#f8fafc');
        assert.equal(previewJson.draft.category, '金融与商业');
        assert.equal(previewJson.designSystem, undefined);

        // 2. Commit mode persists custom DS with source.type='url-extract'
        const commitRes = await extractUrlPost(
          new Request('http://localhost/api/assets/extract-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: baseUrl,
              name: '极光金融规范',
              category: '金融与商业',
              previewOnly: false,
              useAiEnhancement: false,
            }),
          })
        );
        assert.equal(commitRes.status, 201);
        const commitJson = (await commitRes.json()) as ExtractWebsiteDesignSystemResponse;
        assert.ok(commitJson.designSystem);
        assert.equal(commitJson.designSystem.name, '极光金融规范');
        assert.equal(commitJson.designSystem.source?.type, 'url-extract');
        assert.ok(commitJson.designSystem.source?.url?.startsWith(baseUrl));
        assert.ok(commitJson.catalog?.designSystems.some((d) => d.slug === commitJson.designSystem!.slug));

        const bundle = await loadDesignSystemBundle(commitJson.designSystem.slug, 'ws-demo');
        assert.match(bundle.tokensCss, /#0284c7/i);
        assert.match(bundle.designMd, /极光金融规范/);

        // 3. Rejects non-HTML & SSRF metadata URLs with HTTP 400
        const imgRes = await extractUrlPost(
          new Request('http://localhost/api/assets/extract-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: `${baseUrl}/image.png`, previewOnly: true, useAiEnhancement: false }),
          })
        );
        assert.equal(imgRes.status, 400);

        const ssrfRes = await extractUrlPost(
          new Request('http://localhost/api/assets/extract-url', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: 'http://169.254.169.254/latest/meta-data/',
              previewOnly: true,
              useAiEnhancement: false,
            }),
          })
        );
        assert.equal(ssrfRes.status, 400);

        // 4. Stage 1 AI Tool executeExtractDesignSystemFromUrlTool extracts, persists & applies to project
        const proj = await createNewProject('URL Extract Test Project', 'Treasury app', {
          workspaceId: 'ws-demo',
          designSystemSlug: 'claude',
        });
        const emittedEvents: string[] = [];
        const actionsTaken: string[] = [];
        const toolRes = await executeExtractDesignSystemFromUrlTool(
          proj,
          { url: baseUrl, name: 'AI 提炼极光', applyToProject: true },
          {
            emit: (ev) => emittedEvents.push(ev.type),
            actionsTaken,
          }
        );
        assert.equal(toolRes.ok, true);
        assert.ok(toolRes.slug);
        assert.equal(proj.productGraph.designSystemSlug, toolRes.slug);
        assert.equal(proj.productGraph.designSystemLocked, true);
        assert.ok(emittedEvents.includes('catalog_update'));
        assert.ok(emittedEvents.includes('project_update'));
        assert.ok(actionsTaken.some((a) => a.includes('AI 提炼极光')));
      });

      // 5. Viewer RBAC enforcement in accounts mode
      await withIsolatedDataEnv(
        { HIDESIGN_AUTH_MODE: 'accounts', HIDESIGN_ALLOW_SIGNUP: 'true' },
        async () => {
        const owner = await registerUser({
          email: 'owner-extract@example.com',
          password: 'Password123!',
          name: 'Owner',
        });
        const viewer = await registerUser({
          email: 'viewer-extract@example.com',
          password: 'Password123!',
          name: 'Viewer',
        });
        await addWorkspaceMemberByEmail(owner.user, owner.user.workspaceId, {
          email: viewer.user.email,
          role: 'viewer',
        });
        await switchUserWorkspace(viewer.user, owner.user.workspaceId, viewer.token);

        const forbiddenRes = await extractUrlPost(
          new Request('http://localhost/api/assets/extract-url', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Cookie: `${SESSION_COOKIE_NAME}=${viewer.token}`,
            },
            body: JSON.stringify({ url: 'https://example.com', previewOnly: true }),
          })
        );
        assert.equal(forbiddenRes.status, 403);
      });
    }
  );
});

test('Requirement 2: Multi-format Import (HiDesign JSON export round-trip, W3C DTCG, Tokens Studio, CSS, Tailwind @theme, DESIGN.md, multi-file bundle, remote URL) + RBAC', async () => {
  await withMockHttpServer(
    (req, res) => {
      if (req.url === '/remote-theme.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end(`:root { --bg: #0e1117; --surface: #161b22; --fg: #e6edf3; --accent: #58a6ff; --radius-md: 6px; }`);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    },
    async (baseUrl) => {
      await withIsolatedDataEnv({}, async () => {
        // 1. Export built-in `stripe` via GET /api/assets?export=stripe & verify 404 on nonexistent slug
        const exportRes = await assetsGet(new Request('http://localhost/api/assets?export=stripe'));
        assert.equal(exportRes.status, 200);
        assert.match(exportRes.headers.get('content-disposition') || '', /stripe\.hidesign-ds\.json/);
        const exportedPkgText = await exportRes.text();
        const exportedPkg = JSON.parse(exportedPkgText) as {
          format: string;
          designSystem: { name: string; tokensCss: string };
        };
        assert.equal(exportedPkg.format, 'hidesign-design-system/v1');
        assert.equal(exportedPkg.designSystem.name, 'Stripe');
        assert.ok(exportedPkg.designSystem.tokensCss.length > 20);

        const missingRes = await assetsGet(new Request('http://localhost/api/assets?export=definitely-missing-slug'));
        assert.equal(missingRes.status, 404);

        // 2. Round-trip import of exported HiDesign v1 package via POST /api/assets/import
        const rtPreview = await importPost(
          new Request('http://localhost/api/assets/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: exportedPkgText, previewOnly: true }),
          })
        );
        assert.equal(rtPreview.status, 200);
        const rtPreviewJson = (await rtPreview.json()) as ImportDesignSystemResponse;
        assert.equal(rtPreviewJson.detectedFormat, 'hidesign-json');
        assert.equal(rtPreviewJson.drafts.length, 1);
        assert.equal(rtPreviewJson.drafts[0].name, 'Stripe');

        const rtCommit = await importPost(
          new Request('http://localhost/api/assets/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: exportedPkgText, previewOnly: false }),
          })
        );
        assert.equal(rtCommit.status, 201);
        const rtCommitJson = (await rtCommit.json()) as ImportDesignSystemResponse;
        assert.equal(rtCommitJson.imported?.length, 1);
        assert.equal(rtCommitJson.imported?.[0].source?.type, 'import');
        assert.equal(rtCommitJson.imported?.[0].source?.format, 'hidesign-json');

        // 3. W3C DTCG .tokens.json with {alias} resolution
        const dtcgPayload = JSON.stringify({
          $name: 'Nordic Studio DTCG',
          color: {
            brand: {
              primary: { $value: '#2563eb', $type: 'color' },
            },
            bg: { $value: '#f8fafc', $type: 'color' },
            surface: { $value: '#ffffff', $type: 'color' },
            text: { $value: '#0f172a', $type: 'color' },
            accent: { $value: '{color.brand.primary}', $type: 'color' },
          },
          radius: {
            md: { $value: '12px', $type: 'dimension' },
          },
        });
        const dtcgParsed = parseImportedDesignSystems({
          content: dtcgPayload,
          fileName: 'nordic.tokens.json',
        });
        assert.equal(dtcgParsed.detectedFormat, 'w3c-dtcg');
        assert.equal(dtcgParsed.drafts[0].swatch.accent.toLowerCase(), '#2563eb');
        assert.equal(dtcgParsed.drafts[0].swatch.bg.toLowerCase(), '#f8fafc');
        assert.match(dtcgParsed.drafts[0].tokensCss, /--radius-md:\s*12px/);

        // 4. Tailwind v4 @theme CSS
        const twParsed = parseImportedDesignSystems({
          content: `@theme {
            --color-background: #0a0a0f;
            --color-surface: #14141f;
            --color-foreground: #f4f4f8;
            --color-primary: #10b981;
            --radius-md: 0.5rem;
          }`,
          fileName: 'tailwind-theme.css',
        });
        assert.equal(twParsed.detectedFormat, 'tailwind-config');
        assert.equal(twParsed.drafts[0].swatch.accent.toLowerCase(), '#10b981');
        assert.equal(twParsed.drafts[0].styleMood, 'dark');

        // 5. Markdown DESIGN.md
        const mdParsed = parseImportedDesignSystems({
          content: `# Terracotta Editorial\n\nWarm paper editorial system.\n\n- Background: #faf6f0\n- Text: #1f1b18\n- Accent: #c2410c\n- Font: "Newsreader", serif`,
          fileName: 'DESIGN.md',
        });
        assert.equal(mdParsed.detectedFormat, 'design-md');
        assert.equal(mdParsed.drafts[0].name, 'Terracotta Editorial');
        assert.equal(mdParsed.drafts[0].swatch.accent.toLowerCase(), '#c2410c');

        // 6. Multi-file complementary bundle (manifest.json + tokens.css + DESIGN.md -> 1 merged draft)
        const multiRes = await importPost(
          new Request('http://localhost/api/assets/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              files: [
                {
                  name: 'manifest.json',
                  content: JSON.stringify({
                    name: 'Cobalt Workspace',
                    category: '效率与企业',
                    description: 'Compact enterprise cobalt palette',
                  }),
                },
                {
                  name: 'tokens.css',
                  content: ':root { --bg: #ffffff; --surface: #f4f6fa; --fg: #101828; --accent: #1d4ed8; --radius-md: 6px; }',
                },
                {
                  name: 'DESIGN.md',
                  content: '# Cobalt Workspace\n\nStrict 1px hairline enterprise system.',
                },
              ],
              previewOnly: false,
            }),
          })
        );
        assert.equal(multiRes.status, 201);
        const multiJson = (await multiRes.json()) as ImportDesignSystemResponse;
        assert.equal(multiJson.imported?.length, 1);
        assert.equal(multiJson.imported?.[0].name, 'Cobalt Workspace');
        assert.equal(multiJson.imported?.[0].swatch.accent.toLowerCase(), '#1d4ed8');

        // 7. Batch catalog selective import (selectedIndices: [1])
        const batchJson = JSON.stringify({
          designSystems: [
            {
              slug: 'alpha-one',
              name: 'Alpha One',
              swatch: { accent: '#ef4444', bg: '#ffffff', ink: '#111111' },
            },
            {
              slug: 'beta-two',
              name: 'Beta Two',
              swatch: { accent: '#8b5cf6', bg: '#09090b', ink: '#fafafa' },
            },
          ],
        });
        const selectiveRes = await importPost(
          new Request('http://localhost/api/assets/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              content: batchJson,
              selectedIndices: [1],
              previewOnly: false,
            }),
          })
        );
        assert.equal(selectiveRes.status, 201);
        const selectiveData = (await selectiveRes.json()) as ImportDesignSystemResponse;
        assert.equal(selectiveData.imported?.length, 1);
        assert.equal(selectiveData.imported?.[0].name, 'Beta Two');

        // 8. Remote URL import
        const remoteRes = await importPost(
          new Request('http://localhost/api/assets/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              url: `${baseUrl}/remote-theme.css`,
              previewOnly: false,
            }),
          })
        );
        assert.equal(remoteRes.status, 201);
        const remoteData = (await remoteRes.json()) as ImportDesignSystemResponse;
        assert.equal(remoteData.imported?.[0].swatch.accent.toLowerCase(), '#58a6ff');

        // 9. Empty / malformed input returns 400
        const emptyRes = await importPost(
          new Request('http://localhost/api/assets/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: '   ' }),
          })
        );
        assert.equal(emptyRes.status, 400);
      });
    }
  );
});

test('Requirement 2: Design System Subscriptions lifecycle (GitHub normalization, sibling hydration, idempotent re-sync, failure resilience, detach vs delete, isolation, cascade cleanup, RBAC, PG migration)', async () => {
  // 1. GitHub URL normalization
  const ghShort = resolveSubscriptionCandidateUrls('github:acme/design-tokens');
  assert.equal(ghShort.canonicalUrl, 'https://github.com/acme/design-tokens');
  assert.ok(ghShort.candidates[0].startsWith('https://raw.githubusercontent.com/acme/design-tokens/main/'));

  const ghBlob = resolveSubscriptionCandidateUrls(
    'https://github.com/acme/design-tokens/blob/main/feeds/catalog.json'
  );
  assert.deepEqual(ghBlob.candidates, [
    'https://raw.githubusercontent.com/acme/design-tokens/main/feeds/catalog.json',
  ]);

  const ghTree = resolveSubscriptionCandidateUrls(
    'https://github.com/acme/design-tokens/tree/dev/themes'
  );
  assert.ok(ghTree.candidates.includes('https://raw.githubusercontent.com/acme/design-tokens/dev/themes/catalog.json'));

  assert.throws(() => resolveSubscriptionCandidateUrls(''), /请输入/);

  // 2. Live subscription feed server with mutable state
  let feedVersion = 1;
  let forceServerFailure = false;
  let hydratedTokensCssHits = 0;

  await withMockHttpServer(
    (req, res) => {
      if (forceServerFailure) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Upstream outage');
        return;
      }
      if (req.url === '/feed/catalog.json' || req.url === '/feed2/catalog.json') {
        const items =
          feedVersion === 1
            ? [
                {
                  slug: 'ocean-desk',
                  name: 'Ocean Desk',
                  category: '效率与企业',
                  description: 'Calm ocean blue workspace v1',
                  swatch: { accent: '#0369a1', bg: '#f8fafc', ink: '#0f172a' },
                  tokensUrl: './themes/ocean/tokens.css',
                  designMdUrl: './themes/ocean/DESIGN.md',
                },
              ]
            : [
                {
                  slug: 'ocean-desk',
                  name: 'Ocean Desk v2',
                  category: '效率与企业',
                  description: 'Updated cobalt workspace v2',
                  swatch: { accent: '#2563eb', bg: '#f8fafc', ink: '#0f172a' },
                  tokensUrl: './themes/ocean/tokens.css',
                  designMdUrl: './themes/ocean/DESIGN.md',
                },
                {
                  slug: 'amber-ledger',
                  name: 'Amber Ledger',
                  category: '金融与商业',
                  description: 'Warm financial ledger',
                  swatch: { accent: '#d97706', bg: '#fffbeb', ink: '#1c1917' },
                },
              ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            title: req.url === '/feed/catalog.json' ? 'Acme Design Feed' : 'Second Feed',
            description: 'Curated community specs',
            designSystems: items,
          })
        );
        return;
      }
      if (req.url === '/feed/themes/ocean/tokens.css' || req.url === '/feed2/themes/ocean/tokens.css') {
        hydratedTokensCssHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/css' });
        const accent = feedVersion === 1 ? '#0369a1' : '#2563eb';
        res.end(
          `:root { --bg: #f8fafc; --surface: #ffffff; --fg: #0f172a; --accent: ${accent}; --radius-md: 8px; --ocean-hydrated-marker: ${feedVersion}; }`
        );
        return;
      }
      if (req.url === '/feed/themes/ocean/DESIGN.md' || req.url === '/feed2/themes/ocean/DESIGN.md') {
        res.writeHead(200, { 'Content-Type': 'text/markdown' });
        res.end(`# Ocean Desk v${feedVersion}\n\nHydrated sibling markdown from feed.`);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    },
    async (baseUrl) => {
      await withIsolatedDataEnv({}, async () => {
        // Create subscription #1
        const createRes = await subsPost(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: `${baseUrl}/feed/catalog.json` }),
          })
        );
        assert.equal(createRes.status, 201);
        const createJson = (await createRes.json()) as {
          result: { subscription: DesignSystemSubscriptionRecord; created: DesignSystemCatalogItem[] };
          subscriptions: DesignSystemSubscriptionRecord[];
          catalog: AssetCatalog;
        };
        const sub1 = createJson.result.subscription;
        assert.equal(sub1.name, 'Acme Design Feed');
        assert.equal(sub1.status, 'synced');
        assert.equal(createJson.result.created.length, 1);
        const oceanSlug = createJson.result.created[0].slug;
        assert.equal(createJson.result.created[0].source?.type, 'subscription');
        assert.equal(createJson.result.created[0].source?.subscriptionId, sub1.id);

        // Verify sibling tokens.css & DESIGN.md were genuinely hydrated (not synthesized from swatch)
        assert.ok(hydratedTokensCssHits >= 1, 'tokensUrl must be fetched during hydration');
        const oceanBundleV1 = await loadDesignSystemBundle(oceanSlug, 'ws-demo');
        assert.match(oceanBundleV1.tokensCss, /#0369a1/i);
        assert.match(oceanBundleV1.tokensCss, /--ocean-hydrated-marker:\s*1/i);
        assert.match(oceanBundleV1.designMd, /Ocean Desk v1/);

        // Duplicate URL rejected with 400
        const dupRes = await subsPost(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: `${baseUrl}/feed/catalog.json` }),
          })
        );
        assert.equal(dupRes.status, 400);

        // Upstream evolves to v2 -> sync updates oceanSlug IN PLACE and creates amber-ledger
        feedVersion = 2;
        const syncRes = await subsPost(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'sync', id: sub1.id }),
          })
        );
        assert.equal(syncRes.status, 200);
        const syncJson = (await syncRes.json()) as {
          result: {
            subscription: DesignSystemSubscriptionRecord;
            created: DesignSystemCatalogItem[];
            updated: DesignSystemCatalogItem[];
          };
        };
        assert.equal(syncJson.result.updated.length, 1);
        assert.equal(syncJson.result.updated[0].slug, oceanSlug, 're-sync must preserve existing slug in place');
        assert.equal(syncJson.result.updated[0].name, 'Ocean Desk v2');
        assert.equal(syncJson.result.created.length, 1);
        assert.equal(syncJson.result.created[0].name, 'Amber Ledger');
        assert.equal(syncJson.result.subscription.itemCount, 2);

        const oceanBundleV2 = await loadDesignSystemBundle(oceanSlug, 'ws-demo');
        assert.match(oceanBundleV2.tokensCss, /#2563eb/i);
        assert.match(oceanBundleV2.designMd, /Ocean Desk v2/);

        // Upstream outage records error status (HTTP 502) WITHOUT deleting already-synced items
        forceServerFailure = true;
        const failSyncRes = await subsPost(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'sync', id: sub1.id }),
          })
        );
        assert.equal(failSyncRes.status, 502);
        const failSyncJson = (await failSyncRes.json()) as {
          error?: string;
          subscriptions?: DesignSystemSubscriptionRecord[];
        };
        assert.ok(failSyncJson.error);
        const erroredSub = failSyncJson.subscriptions?.find((s) => s.id === sub1.id);
        assert.equal(erroredSub?.status, 'error');
        assert.ok(erroredSub?.lastError);
        const catalogAfterErr = await loadAssetCatalog('ws-demo');
        assert.ok(
          catalogAfterErr.designSystems.some((d) => d.slug === oceanSlug),
          'upstream failure must never delete previously synced items'
        );

        // Update subscription metadata via PUT
        const putRes = await subsPut(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: sub1.id, name: 'Acme 重命名源', autoSync: true }),
          })
        );
        assert.equal(putRes.status, 200);
        const putJson = (await putRes.json()) as { subscription: DesignSystemSubscriptionRecord };
        assert.equal(putJson.subscription.name, 'Acme 重命名源');
        assert.equal(putJson.subscription.autoSync, true);

        // Delete with removeItems=false detaches synced items to standalone editable local copies
        const detachRes = await subsDelete(
          new Request(`http://localhost/api/assets/subscriptions?id=${encodeURIComponent(sub1.id)}&removeItems=false`, {
            method: 'DELETE',
          })
        );
        assert.equal(detachRes.status, 200);
        const catalogAfterDetach = await loadAssetCatalog('ws-demo');
        const detachedOcean = catalogAfterDetach.designSystems.find((d) => d.slug === oceanSlug);
        assert.ok(detachedOcean, 'detached design system must remain in catalog');
        assert.equal(detachedOcean.source?.type, 'manual');
        assert.equal(detachedOcean.source?.subscriptionId, undefined);

        // Create second subscription & delete with removeItems=true removes its synced design systems
        forceServerFailure = false;
        feedVersion = 1;
        const sub2Res = await subsPost(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: `${baseUrl}/feed2/catalog.json` }),
          })
        );
        assert.equal(sub2Res.status, 201);
        const sub2Json = (await sub2Res.json()) as {
          result: { subscription: DesignSystemSubscriptionRecord; created: DesignSystemCatalogItem[] };
        };
        const sub2Slug = sub2Json.result.created[0].slug;
        const removeRes = await subsDelete(
          new Request(
            `http://localhost/api/assets/subscriptions?id=${encodeURIComponent(sub2Json.result.subscription.id)}&removeItems=true`,
            { method: 'DELETE' }
          )
        );
        assert.equal(removeRes.status, 200);
        const catalogAfterRemove = await loadAssetCatalog('ws-demo');
        assert.equal(
          catalogAfterRemove.designSystems.some((d) => d.slug === sub2Slug),
          false,
          'removeItems=true must delete synced items belonging to that subscription'
        );
      });

      // 3. Multi-workspace isolation, viewer RBAC, and cascade workspace cleanup
      await withIsolatedDataEnv(
        {
          HIDESIGN_AUTH_MODE: 'accounts',
          HIDESIGN_ALLOW_SIGNUP: 'true',
          HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL: 'true',
        },
        async () => {
          const ownerA = await registerUser({
            email: 'owner-sub-a@example.com',
            password: 'Password123!',
            name: 'Owner A',
          });
          const ownerB = await registerUser({
            email: 'owner-sub-b@example.com',
            password: 'Password123!',
            name: 'Owner B',
          });
          const viewerA = await registerUser({
            email: 'viewer-sub-a@example.com',
            password: 'Password123!',
            name: 'Viewer A',
          });
          await addWorkspaceMemberByEmail(ownerA.user, ownerA.user.workspaceId, {
            email: viewerA.user.email,
            role: 'viewer',
          });
          await switchUserWorkspace(viewerA.user, ownerA.user.workspaceId, viewerA.token);

          // Owner A subscribes
          const createA = await subsPost(
            new Request('http://localhost/api/assets/subscriptions', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: `${SESSION_COOKIE_NAME}=${ownerA.token}`,
              },
              body: JSON.stringify({ url: `${baseUrl}/feed/catalog.json` }),
            })
          );
          assert.equal(createA.status, 201);
          const subA = ((await createA.json()) as {
            result: { subscription: DesignSystemSubscriptionRecord };
          }).result.subscription;

          // Owner B cannot see or delete Owner A's subscription
          const listB = await subsGet(
            new Request('http://localhost/api/assets/subscriptions', {
              headers: { Cookie: `${SESSION_COOKIE_NAME}=${ownerB.token}` },
            })
          );
          assert.equal(listB.status, 200);
          assert.equal(((await listB.json()) as { subscriptions: unknown[] }).subscriptions.length, 0);

          const delB = await subsDelete(
            new Request(`http://localhost/api/assets/subscriptions?id=${encodeURIComponent(subA.id)}`, {
              method: 'DELETE',
              headers: { Cookie: `${SESSION_COOKIE_NAME}=${ownerB.token}` },
            })
          );
          assert.equal(delB.status, 404);

          // Viewer A can GET (200) but gets 403 on POST/PUT/DELETE and POST /api/assets/import
          const listViewer = await subsGet(
            new Request('http://localhost/api/assets/subscriptions', {
              headers: { Cookie: `${SESSION_COOKIE_NAME}=${viewerA.token}` },
            })
          );
          assert.equal(listViewer.status, 200);
          assert.equal(((await listViewer.json()) as { subscriptions: unknown[] }).subscriptions.length, 1);

          const postViewer = await subsPost(
            new Request('http://localhost/api/assets/subscriptions', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: `${SESSION_COOKIE_NAME}=${viewerA.token}`,
              },
              body: JSON.stringify({ action: 'sync', id: subA.id }),
            })
          );
          assert.equal(postViewer.status, 403);

          const delViewer = await subsDelete(
            new Request(`http://localhost/api/assets/subscriptions?id=${encodeURIComponent(subA.id)}`, {
              method: 'DELETE',
              headers: { Cookie: `${SESSION_COOKIE_NAME}=${viewerA.token}` },
            })
          );
          assert.equal(delViewer.status, 403);

          const importViewer = await importPost(
            new Request('http://localhost/api/assets/import', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: `${SESSION_COOKIE_NAME}=${viewerA.token}`,
              },
              body: JSON.stringify({
                content: ':root { --bg: #fff; --fg: #111; --accent: #2563eb; }',
                previewOnly: true,
              }),
            })
          );
          assert.equal(importViewer.status, 403);

          // Cross-workspace custom export blocked with 403
          const customA = await createCustomDesignSystem(
            { name: 'Workspace A Private', accentColor: '#111827' },
            ownerA.user.workspaceId
          );
          const exportCross = await assetsGet(
            new Request(`http://localhost/api/assets?export=${encodeURIComponent(customA.slug)}`, {
              headers: { Cookie: `${SESSION_COOKIE_NAME}=${ownerB.token}` },
            })
          );
          assert.equal(exportCross.status, 403);

          // Workspace cascade cleanup removes subscriptions
          const extraCreated = await createWorkspaceForUser(ownerA.user, {
            name: 'Temp Sub Workspace',
            switchSessionToken: ownerA.token,
          });
          const createExtra = await subsPost(
            new Request('http://localhost/api/assets/subscriptions', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Cookie: `${SESSION_COOKIE_NAME}=${ownerA.token}`,
              },
              body: JSON.stringify({ url: `${baseUrl}/feed2/catalog.json` }),
            })
          );
          assert.equal(createExtra.status, 201);
          assert.equal((await listDsSubscriptions(extraCreated.workspace.id)).length, 1);

          await cascadeCleanupWorkspaceData(extraCreated.workspace.id);
          assert.equal((await listDsSubscriptions(extraCreated.workspace.id)).length, 0);
        }
      );
    }
  );

  // 4. PG schema & SQL migration parity check
  const [schemaSrc, migSql] = await Promise.all([
    fs.readFile(path.resolve(process.cwd(), 'packages/db/src/schema.ts'), 'utf8'),
    fs.readFile(
      path.resolve(process.cwd(), 'packages/db/drizzle/0001_design_system_subscriptions.sql'),
      'utf8'
    ),
  ]);
  assert.match(schemaSrc, /designSystemSubscriptions = pgTable\('design_system_subscriptions'/);
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS "?design_system_subscriptions"?/);
  assert.match(migSql, /idx_ds_subscriptions_workspace/);
});

test('Requirement 3 & 4: Unified taxonomy, multi-axis facets/filters, select optgroups, and cross-app UI integration contracts', async () => {
  // 1. All 35 built-ins map cleanly into canonical Chinese taxonomy
  const catalogRaw = JSON.parse(
    await fs.readFile(path.resolve(process.cwd(), 'assets/catalog.json'), 'utf8')
  ) as AssetCatalog;
  assert.equal(catalogRaw.designSystems.length, 35);
  assert.equal(catalogRaw.designSystems[0].slug, 'claude');

  const validLabels = new Set(DESIGN_SYSTEM_CATEGORIES.map((c) => c.label));
  for (const ds of catalogRaw.designSystems) {
    assert.ok(
      BUILTIN_DESIGN_SYSTEM_CATEGORY_BY_SLUG[ds.slug],
      `built-in slug ${ds.slug} missing from authoritative taxonomy map`
    );
    assert.ok(
      validLabels.has(ds.category),
      `built-in ${ds.slug} has non-canonical category "${ds.category}"`
    );
    assert.ok(Array.isArray(ds.tags) && ds.tags.length >= 2, `built-in ${ds.slug} must include curated tags`);
  }

  // Legacy English & Chinese categories resolve deterministically
  assert.equal(resolveDesignSystemCategoryId({ category: 'AI & Dev' }), 'ai-dev');
  assert.equal(resolveDesignSystemCategoryId({ category: 'Fintech' }), 'fintech-commerce');
  assert.equal(resolveDesignSystemCategoryId({ category: 'Editorial' }), 'design-editorial');
  assert.equal(resolveDesignSystemCategoryId({ category: 'Minimal' }), 'minimal-layout');
  assert.equal(resolveDesignSystemCategoryId({ category: '自定义品牌' }), 'custom-brand');

  // 2. Facets & multi-axis filters + select grouping
  const mixedCatalog: DesignSystemCatalogItem[] = [
    ...catalogRaw.designSystems,
    {
      slug: 'custom-linear-url',
      name: 'Linear 提炼',
      category: 'AI 与开发',
      description: 'Dark developer UI extracted from linear.app',
      isCustom: true,
      tags: ['深色', '开发者', '网址提取'],
      source: { type: 'url-extract', url: 'https://linear.app' },
      swatch: { accent: '#5e6ad2', bg: '#08090a', ink: '#f7f8f8' },
    },
    {
      slug: 'custom-sub-kit',
      name: 'Brand Kit Sub',
      category: '品牌定制',
      description: 'Subscribed corporate tokens',
      isCustom: true,
      source: {
        type: 'subscription',
        subscriptionId: 'sub-1',
        subscriptionName: 'Design Ops Feed',
        url: 'https://tokens.example.com/feed.json',
      },
      swatch: { accent: '#0f766e', bg: '#ffffff', ink: '#111827' },
    },
  ];

  const facets = computeDesignSystemCategoryFacets(mixedCatalog);
  // All 8 canonical categories represented (7 built-in + custom-brand) with ZERO truncation
  assert.equal(facets.categories.length, 8);
  assert.equal(facets.sourceCounts.builtin, 35);
  assert.equal(facets.sourceCounts['url-extract'], 1);
  assert.equal(facets.sourceCounts.subscription, 1);
  assert.ok(facets.polarityCounts.dark >= 5);
  assert.ok(facets.polarityCounts.light >= 10);
  assert.ok(facets.polarityCounts.warm >= 2);

  // Filter by source + polarity + hostname search
  const urlFiltered = mixedCatalog.filter((ds) =>
    matchesDesignSystemFilters(ds, {
      category: 'ai-dev',
      source: 'url-extract',
      polarity: 'dark',
      query: 'linear.app',
    })
  );
  assert.deepEqual(
    urlFiltered.map((d) => d.slug),
    ['custom-linear-url']
  );

  // Polarity classifier handles dark, warm, light cleanly
  assert.equal(classifyDesignSystemPolarity({ bg: '#0b0d12', accent: '#6e56cf', ink: '#ffffff' }), 'dark');
  assert.equal(classifyDesignSystemPolarity({ bg: '#f7f4ec', accent: '#c96442', ink: '#141413' }), 'warm');
  assert.equal(classifyDesignSystemPolarity({ bg: '#ffffff', accent: '#0070f3', ink: '#111111' }), 'light');

  // Grouped select puts workspace items first, followed by canonical categories
  const selectGroups = groupDesignSystemsForSelect(mixedCatalog);
  assert.equal(selectGroups[0].id, '__workspace__');
  assert.equal(selectGroups[0].items.length, 2);
  assert.equal(selectGroups.length, 8); // workspace + 7 built-in categories

  // Export package builder produces valid v1 schema
  const pkg = buildDesignSystemExportPackage({
    item: mixedCatalog[0],
    tokensCss: ':root { --bg: #faf9f5; }',
    designMd: '# Claude',
  });
  assert.equal(pkg.format, 'hidesign-design-system/v1');
  assert.equal(pkg.designSystem.slug, 'claude');

  // 3. Cross-app UI integration & terminology checks
  const read = (rel: string) => fs.readFile(path.resolve(process.cwd(), rel), 'utf8');
  const [homeSrc, rightSrc, chatSrc, cmdSrc, dsModalsSrc, acquireSrc, appSrc] = await Promise.all([
    read('apps/web/src/components/od/EntryHomeView.tsx'),
    read('apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    read('apps/web/src/components/od/ProjectChatPane.tsx'),
    read('apps/web/src/components/od/CommandPaletteModal.tsx'),
    read('apps/web/src/components/od/DesignSystemModals.tsx'),
    read('apps/web/src/components/od/DesignSystemAcquireModals.tsx'),
    read('apps/web/src/components/od/OpenDesignApp.tsx'),
  ]);

  assert.match(homeSrc, /onOpenExtractUrlDesignSystem/);
  assert.match(homeSrc, /onOpenImportDesignSystem/);
  assert.match(homeSrc, /onOpenSubscriptionsModal/);
  assert.match(homeSrc, /computeDesignSystemCategoryFacets/);
  assert.equal(homeSrc.includes('.slice(0, 7)'), false, 'Home design system categories must no longer truncate at 7');

  assert.match(rightSrc, /onOpenExtractUrlDesignSystem/);
  assert.match(rightSrc, /onOpenImportDesignSystem/);
  assert.match(rightSrc, /computeDesignSystemCategoryFacets/);
  assert.match(rightSrc, /groupDesignSystemsForSelect/);
  assert.equal(rightSrc.includes('<summary'), false, 'ProjectRightWorkspace must not nest buttons inside <summary>');
  assert.match(rightSrc, /aria-expanded=\{ideaDesignMdOpen\}/);

  assert.match(chatSrc, /onOpenExtractUrlDesignSystem/);
  assert.match(chatSrc, /matchesDesignSystemCatalogSearch/);

  assert.match(cmdSrc, /从网址提炼设计规范/);
  assert.match(cmdSrc, /导入设计规范/);
  assert.match(cmdSrc, /管理设计规范订阅/);

  assert.match(dsModalsSrc, /DesignSystemCategoryField/);
  assert.match(dsModalsSrc, /导出规范包/);

  assert.match(appSrc, /ExtractUrlDesignSystemModal/);
  assert.match(appSrc, /ImportDesignSystemModal/);
  assert.match(appSrc, /DesignSystemSubscriptionsModal/);
  assert.match(appSrc, /\/api\/assets\/subscriptions/);

  // Ensure zero legacy "首版" copy and zero Sparkles icons in new acquire modals
  assert.equal(/首版/.test(acquireSrc), false);
  assert.equal(/Sparkles/.test(acquireSrc), false);
});

test('Requirement 4: Real React SSR rendering of acquire modals, preview provenance/export, Home multi-axis library, and Command Palette (writable vs viewer read-only)', async () => {
  const catalogRaw = JSON.parse(
    await fs.readFile(path.resolve(process.cwd(), 'assets/catalog.json'), 'utf8')
  ) as AssetCatalog;
  const urlItem: DesignSystemCatalogItem = {
    slug: 'custom-linear-url',
    name: 'Linear 风格',
    category: 'AI 与开发',
    description: 'Extracted dark workspace',
    isCustom: true,
    tags: ['深色', '开发工具'],
    source: { type: 'url-extract', url: 'https://linear.app' },
    swatch: { accent: '#5e6ad2', bg: '#08090a', ink: '#f7f8f8' },
  };
  const subRecord: DesignSystemSubscriptionRecord = {
    id: 'sub-ssr-1',
    workspaceId: 'ws-demo',
    name: 'Acme Community Feed',
    url: 'https://example.com/catalog.json',
    autoSync: true,
    status: 'synced',
    lastSyncedAt: new Date().toISOString(),
    itemCount: 3,
    syncedSlugs: ['custom-linear-url'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // 1. ExtractUrlDesignSystemModal SSR
  const extractHtml = renderToStaticMarkup(
    React.createElement(ExtractUrlDesignSystemModal, {
      open: true,
      isLiveModel: true,
      onCreated: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.match(extractHtml, /从网址提炼设计规范/);
  assert.match(extractHtml, /开始提炼/);
  assert.match(extractHtml, /linear\.app/);

  const assertNoNestedButtons = (html: string, label: string) => {
    const tokenRe = /<(\/?)(button|summary|a)(?=[\s>\/])(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
    const stack: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(html)) !== null) {
      const isClosing = match[1] === '/';
      const tag = match[2].toLowerCase();
      if (!isClosing) {
        if ((tag === 'button' || tag === 'a') && stack.length > 0) {
          assert.fail(`${label}: invalid nested <${tag}> inside <${stack[stack.length - 1]}>`);
        }
        stack.push(tag);
      } else {
        const idx = stack.lastIndexOf(tag);
        if (idx >= 0) stack.splice(idx, 1);
      }
    }
  };

  assertNoNestedButtons(extractHtml, 'ExtractUrlDesignSystemModal');
  assert.equal(extractHtml.includes('`'), false, 'ExtractUrlDesignSystemModal must not render literal markdown backticks');

  // 2. ImportDesignSystemModal SSR
  const importHtml = renderToStaticMarkup(
    React.createElement(ImportDesignSystemModal, {
      open: true,
      onImported: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.match(importHtml, /导入设计规范/);
  assert.match(importHtml, /上传 \/ 拖入文件/);
  assert.match(importHtml, /粘贴 JSON \/ CSS \/ MD/);
  assert.match(importHtml, /远程文件链接/);
  assert.equal(importHtml.includes('`'), false, 'ImportDesignSystemModal must not render literal markdown backticks');
  assert.match(importHtml, /<code[^>]*>\.hidesign-ds\.json<\/code>/);
  assert.match(importHtml, /<code[^>]*>\.tokens\.json<\/code>/);
  assert.match(importHtml, /<code[^>]*>tokens\.css<\/code>/);
  assert.match(importHtml, /<code[^>]*>DESIGN\.md<\/code>/);
  assertNoNestedButtons(importHtml, 'ImportDesignSystemModal');

  // 3. DesignSystemSubscriptionsModal SSR (writable collapsed, expanded guide, empty state, and viewer read-only)
  const subWriteHtml = renderToStaticMarkup(
    React.createElement(DesignSystemSubscriptionsModal, {
      open: true,
      subscriptions: [subRecord],
      canWriteDesignSystem: true,
      onSubscriptionsChanged: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.match(subWriteHtml, /Acme Community Feed/);
  assert.match(subWriteHtml, /添加新订阅源/);
  assert.match(subWriteHtml, /全部同步/);
  assert.match(subWriteHtml, /取消订阅/);
  const findAccordionPair = (html: string) => {
    const buttons = Array.from(html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi));
    const idx = buttons.findIndex((m) => m[2].includes('查看支持的订阅源格式与自建 JSON 模板'));
    assert.ok(idx >= 0, 'Accordion toggle button must exist');
    const toggle = buttons[idx];
    const copy = buttons[idx + 1];
    assert.ok(copy && copy[2].includes('复制 JSON 模板'), 'Copy JSON Template button must be the next sibling button');
    const between = html.slice((toggle.index ?? 0) + toggle[0].length, copy.index ?? 0);
    assert.equal(between.trim(), '', 'Toggle and Copy buttons must be direct siblings inside the same flex header <div>');
    assert.equal(toggle[2].includes('复制 JSON 模板'), false, 'Toggle button must not contain Copy JSON Template');
    return { toggleAttrs: toggle[1], copyAttrs: copy[1] };
  };

  // Verify the accordion toggle button specifically has aria-expanded="false", no dangling aria-controls,
  // and sits as a direct sibling before the copy button rather than wrapping it.
  const collapsedAccordion = findAccordionPair(subWriteHtml);
  assert.match(collapsedAccordion.toggleAttrs, /\baria-expanded="false"/);
  assert.equal(
    /\baria-controls=/.test(collapsedAccordion.toggleAttrs),
    false,
    'Collapsed accordion toggle must not emit a dangling aria-controls reference'
  );
  assert.equal(subWriteHtml.includes('<summary'), false, 'DesignSystemSubscriptionsModal must not nest copy button inside <summary>');
  assert.equal(subWriteHtml.includes('`'), false, 'DesignSystemSubscriptionsModal must not render literal markdown backticks');
  assertNoNestedButtons(subWriteHtml, 'DesignSystemSubscriptionsModal(populated)');

  // 3b. Expanded guide panel SSR (aria-expanded="true", linked region, inline <code>, zero backticks outside <pre>)
  const subExpandedHtml = renderToStaticMarkup(
    React.createElement(DesignSystemSubscriptionsModal, {
      open: true,
      defaultGuideOpen: true,
      subscriptions: [subRecord],
      canWriteDesignSystem: true,
      onSubscriptionsChanged: () => undefined,
      onClose: () => undefined,
    })
  );
  const expandedAccordion = findAccordionPair(subExpandedHtml);
  assert.match(expandedAccordion.toggleAttrs, /\baria-expanded="true"/);
  const btnIdMatch = expandedAccordion.toggleAttrs.match(/\bid="([^"]+)"/);
  const controlsMatch = expandedAccordion.toggleAttrs.match(/\baria-controls="([^"]+)"/);
  assert.ok(btnIdMatch && controlsMatch, 'Expanded toggle must specify id and aria-controls');
  assert.ok(
    subExpandedHtml.includes(`id="${controlsMatch[1]}"`) &&
      subExpandedHtml.includes('role="region"') &&
      subExpandedHtml.includes(`aria-labelledby="${btnIdMatch[1]}"`),
    'Expanded guide panel must match aria-controls id, role="region", and aria-labelledby'
  );
  const expandedWithoutPre = subExpandedHtml.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/g, '');
  assert.equal(
    expandedWithoutPre.includes('`'),
    false,
    'Expanded subscription guide prose must not render literal markdown backticks'
  );
  assert.match(expandedWithoutPre, /<code[^>]*>designSystems<\/code>/);
  assert.match(expandedWithoutPre, /<code[^>]*>github:owner\/repo<\/code>/);
  assert.match(expandedWithoutPre, /<code[^>]*>raw\.githubusercontent\.com<\/code>/);
  assert.match(expandedWithoutPre, /<code[^>]*>\.tokens\.json<\/code>/);
  assert.match(expandedWithoutPre, /<code[^>]*>tokens\.css<\/code>/);
  assert.match(expandedWithoutPre, /<code[^>]*>DESIGN\.md<\/code>/);
  assertNoNestedButtons(subExpandedHtml, 'DesignSystemSubscriptionsModal(expanded)');

  const subEmptyHtml = renderToStaticMarkup(
    React.createElement(DesignSystemSubscriptionsModal, {
      open: true,
      subscriptions: [],
      canWriteDesignSystem: true,
      onSubscriptionsChanged: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.match(subEmptyHtml, /暂无已订阅的设计规范源/);
  assert.equal(subEmptyHtml.includes('`'), false, 'DesignSystemSubscriptionsModal empty state must not render literal markdown backticks');
  assert.match(subEmptyHtml, /<code[^>]*>\.json<\/code>/);
  assertNoNestedButtons(subEmptyHtml, 'DesignSystemSubscriptionsModal(empty)');

  const subReadOnlyHtml = renderToStaticMarkup(
    React.createElement(DesignSystemSubscriptionsModal, {
      open: true,
      subscriptions: [subRecord],
      canWriteDesignSystem: false,
      onSubscriptionsChanged: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.match(subReadOnlyHtml, /Acme Community Feed/);
  assert.equal(subReadOnlyHtml.includes('添加新订阅源'), false);
  assert.equal(subReadOnlyHtml.includes('全部同步'), false);
  assert.equal(subReadOnlyHtml.includes('取消订阅'), false);
  assertNoNestedButtons(subReadOnlyHtml, 'DesignSystemSubscriptionsModal(readonly)');

  // 4. DesignSystemPreviewModal SSR shows provenance & export button
  const previewHtml = renderToStaticMarkup(
    React.createElement(DesignSystemPreviewModal, {
      open: true,
      item: urlItem,
      onClose: () => undefined,
    })
  );
  assert.match(previewHtml, /导出规范包/);
  assert.match(previewHtml, /linear\.app/);
  assertNoNestedButtons(previewHtml, 'DesignSystemPreviewModal');

  // 5. EntryHomeView Design Systems section SSR (writable vs viewer read-only)
  const fullCatalog: AssetCatalog = {
    ...catalogRaw,
    designSystems: [urlItem, ...catalogRaw.designSystems],
  };
  const noopAsync = async () => undefined;
  const baseHomeProps = {
    railOpen: false,
    section: 'design-systems' as const,
    projects: [],
    catalog: fullCatalog,
    tokensBySlug: {},
    isLiveModel: true,
    modelLabel: 'Test Model',
    creating: false,
    onChangeSection: () => undefined,
    onOpenProject: () => undefined,
    onRenameProject: noopAsync,
    onDuplicateProject: noopAsync,
    onDeleteProject: noopAsync,
    onCreateFromHero: noopAsync,
    onPreviewDesignSystem: () => undefined,
    onOpenCreateDesignSystem: () => undefined,
    onOpenExtractUrlDesignSystem: () => undefined,
    onOpenImportDesignSystem: () => undefined,
    onOpenSubscriptionsModal: () => undefined,
    onSyncAllSubscriptions: () => undefined,
    subscriptions: [subRecord],
    onOpenModelSettings: () => undefined,
  };

  const homeWriteHtml = renderToStaticMarkup(
    React.createElement(EntryHomeView, {
      ...baseHomeProps,
      canWriteProject: true,
      canWriteDesignSystem: true,
    })
  );
  assert.match(homeWriteHtml, /网址提炼/);
  assert.match(homeWriteHtml, /导入/);
  assert.match(homeWriteHtml, /订阅/);
  assert.match(homeWriteHtml, /AI 与开发/);
  assert.match(homeWriteHtml, /质感与先锋/);
  assert.match(homeWriteHtml, /网址提取/);
  assertNoNestedButtons(homeWriteHtml, 'EntryHomeView(writable)');

  const homeViewerHtml = renderToStaticMarkup(
    React.createElement(EntryHomeView, {
      ...baseHomeProps,
      canWriteProject: false,
      canWriteDesignSystem: false,
    })
  );
  assert.equal(homeViewerHtml.includes('网址提炼'), false);
  assert.equal(homeViewerHtml.includes('新建规范'), false);
  assert.match(homeViewerHtml, /质感与先锋/);
  assertNoNestedButtons(homeViewerHtml, 'EntryHomeView(viewer)');

  // 6. CommandPaletteModal SSR (writable vs viewer read-only)
  const cmdWriteHtml = renderToStaticMarkup(
    React.createElement(CommandPaletteModal, {
      open: true,
      projects: [],
      activeProject: null,
      designSystems: fullCatalog.designSystems,
      canWriteProject: true,
      canWriteDesignSystem: true,
      onClose: () => undefined,
      onOpenProject: () => undefined,
      onNewProject: () => undefined,
      onChangeStage: () => undefined,
      onSelectDesignSystem: () => undefined,
      onOpenDesignSystems: () => undefined,
      onOpenExtractUrlDesignSystem: () => undefined,
      onOpenImportDesignSystem: () => undefined,
      onOpenSubscriptionsModal: () => undefined,
      onOpenModelSettings: () => undefined,
      onOpenShare: () => undefined,
    })
  );
  assert.match(cmdWriteHtml, /从网址提炼设计规范/);
  assert.match(cmdWriteHtml, />导入设计规范<\/span>/);
  assert.match(cmdWriteHtml, /JSON \/ CSS \/ MD \/ DTCG/);
  assert.equal(cmdWriteHtml.includes('导入设计规范（JSON / CSS / MD / DTCG）'), false);
  assert.match(cmdWriteHtml, /管理设计规范订阅/);
  assertNoNestedButtons(cmdWriteHtml, 'CommandPaletteModal');

  const cmdViewerHtml = renderToStaticMarkup(
    React.createElement(CommandPaletteModal, {
      open: true,
      projects: [],
      activeProject: null,
      designSystems: fullCatalog.designSystems,
      canWriteProject: false,
      canWriteDesignSystem: false,
      onClose: () => undefined,
      onOpenProject: () => undefined,
      onNewProject: () => undefined,
      onChangeStage: () => undefined,
      onSelectDesignSystem: () => undefined,
      onOpenDesignSystems: () => undefined,
      onOpenExtractUrlDesignSystem: () => undefined,
      onOpenImportDesignSystem: () => undefined,
      onOpenSubscriptionsModal: () => undefined,
      onOpenModelSettings: () => undefined,
      onOpenShare: () => undefined,
    })
  );
  assert.equal(cmdViewerHtml.includes('从网址提炼设计规范'), false);
  assert.equal(cmdViewerHtml.includes('导入设计规范'), false);
  assert.match(cmdViewerHtml, /管理设计规范订阅/);
  assertNoNestedButtons(cmdViewerHtml, 'CommandPaletteModal(viewer)');
  assert.match(subWriteHtml, /自动同步/);

  // 7. Clipboard helper safely handles success, Clipboard API rejection -> execCommand fallback, and total failure
  const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origDocumentDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origHTMLElementDesc = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
  try {
    let copiedViaNative = '';
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedViaNative = text;
          },
        },
      },
    });
    assert.equal(await copyTextToClipboard('hello-native'), true);
    assert.equal(copiedViaNative, 'hello-native');

    // Rejecting Clipboard API falls back to hidden textarea + document.execCommand('copy')
    let execCmdCalledWith = '';
    let removed = false;
    let textareaVal = '';
    class MockHTMLElement {}
    Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: MockHTMLElement });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error('NotAllowedError: Document is not focused.');
          },
        },
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        activeElement: null,
        body: {
          appendChild: (el: { value: string }) => {
            textareaVal = el.value;
          },
        },
        createElement: () => ({
          value: '',
          style: {},
          setAttribute: () => undefined,
          focus: () => undefined,
          select: () => undefined,
          setSelectionRange: () => undefined,
          remove: () => {
            removed = true;
          },
        }),
        execCommand: (cmd: string) => {
          execCmdCalledWith = cmd;
          return true;
        },
      },
    });
    assert.equal(await copyTextToClipboard('fallback-json'), true);
    assert.equal(execCmdCalledWith, 'copy');
    assert.equal(textareaVal, 'fallback-json');
    assert.equal(removed, true);

    // Both Clipboard API and execCommand unavailable/failing returns false without throwing
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        activeElement: null,
        body: { appendChild: () => undefined },
        createElement: () => ({
          value: '',
          style: {},
          setAttribute: () => undefined,
          focus: () => undefined,
          select: () => undefined,
          setSelectionRange: () => undefined,
          remove: () => undefined,
        }),
        execCommand: () => false,
      },
    });
    assert.equal(await copyTextToClipboard('denied-copy'), false);
  } finally {
    if (origNavigatorDesc) Object.defineProperty(globalThis, 'navigator', origNavigatorDesc);
    else delete (globalThis as Record<string, unknown>).navigator;
    if (origDocumentDesc) Object.defineProperty(globalThis, 'document', origDocumentDesc);
    else delete (globalThis as Record<string, unknown>).document;
    if (origHTMLElementDesc) Object.defineProperty(globalThis, 'HTMLElement', origHTMLElementDesc);
    else delete (globalThis as Record<string, unknown>).HTMLElement;
  }
});

test('Regression suite: dark/light CSS scoping, GBK charset, slow-drip body timeout, @import/<base>, import edge formats, subscription mutex/dedup/autoSync, and UI state hygiene', async () => {
  // 1. Light site with @media (prefers-color-scheme: dark) + @keyframes must stay LIGHT
  const lightWithDarkMq = analyzeWebsiteDesignSignals({
    finalUrl: 'https://docs.example.com/',
    html: `<!doctype html><html><head><title>Light Docs</title></head><body><h1>Light Docs</h1></body></html>`,
    stylesheets: [
      `
      :root { --bg: #ffffff; --surface: #f8fafc; --fg: #0f172a; --accent: #2563eb; }
      body { background: var(--bg); color: var(--fg); }
      @keyframes shimmer { from { background: #000000; } to { background: #111111; } }
      @media (prefers-color-scheme: dark) {
        :root { --bg: #09090b; --surface: #18181b; --fg: #fafafa; --accent: #60a5fa; }
        body { background: #09090b; color: #fafafa; }
      }
      `,
    ],
  });
  assert.equal(lightWithDarkMq.draft.bgColor, '#ffffff');
  assert.equal(lightWithDarkMq.draft.accentColor, '#2563eb');

  // 2. Dark-first Shadcn/Next.js site (<html class="dark"> + .dark override) must extract DARK
  const darkShadcn = analyzeWebsiteDesignSignals({
    finalUrl: 'https://studio.example.com/',
    html: `<!doctype html><html class="dark"><head><title>Dark Studio</title></head><body><h1>Dark Studio</h1></body></html>`,
    stylesheets: [
      `
      :root { --background: 0 0% 100%; --card: 0 0% 98%; --foreground: 222.2 84% 4.9%; --primary: 221.2 83.2% 53.3%; }
      .dark { --background: 222.2 84% 4.9%; --card: 217.2 32.6% 17.5%; --foreground: 210 40% 98%; --primary: 217.2 91.2% 59.8%; }
      body { background-color: var(--page-bg, rgba(15, 23, 42, 0.96)); }
      `,
    ],
  });
  assert.equal(
    classifyDesignSystemPolarity({
      bg: darkShadcn.draft.bgColor,
      accent: darkShadcn.draft.accentColor,
      ink: darkShadcn.draft.inkColor,
    }),
    'dark'
  );
  assert.ok(computeContrastRatio(darkShadcn.draft.inkColor, darkShadcn.draft.bgColor) >= 4.5);

  // 3. Live HTTP server tests: <base href>, CSS @import, GBK Chinese encoding, slow-drip body timeout
  await withMockHttpServer(
    (req, res) => {
      if (req.url === '/base-import') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><html><head><base href="/static/theme/"><title>Base Import App</title><link rel="stylesheet" href="entry.css"></head><body><h1>Base Import</h1></body></html>`
        );
        return;
      }
      if (req.url === '/static/theme/entry.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end(`@import url("palette.css"); body { font-family: "Inter", sans-serif; }`);
        return;
      }
      if (req.url === '/static/theme/palette.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end(`:root { --bg: #0b1020; --surface: #141c33; --fg: #f8fafc; --accent: #f97316; --radius: 14px; }`);
        return;
      }
      if (req.url === '/gbk-site') {
        // GBK bytes for "中文设计平台" -> d6 d0 ce c4 c9 e8 bc c6 c6 bd cc a8
        const gbkTitle = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xc9, 0xe8, 0xbc, 0xc6, 0xc6, 0xbd, 0xcc, 0xa8]);
        const head = Buffer.from('<!doctype html><html><head><title>', 'ascii');
        const tail = Buffer.from('</title></head><body style="background:#ffffff;color:#111111"><h1>Hi</h1></body></html>', 'ascii');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
        res.end(Buffer.concat([head, gbkTitle, tail]));
        return;
      }
      if (req.url === '/slow-body') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.write('chunk-1 ');
        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end('chunk-2');
        }, 2500);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    },
    async (baseUrl) => {
      await withIsolatedDataEnv({ HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL: 'true' }, async () => {
        // <base href> + CSS @import
        const baseExtracted = await extractDesignSystemFromWebsite({
          url: `${baseUrl}/base-import`,
          previewOnly: true,
        });
        assert.equal(baseExtracted.draft.bgColor, '#0b1020');
        assert.equal(baseExtracted.draft.accentColor, '#f97316');
        assert.equal(baseExtracted.draft.radiusPx, 14);

        // GBK Chinese charset decoding (no mojibake)
        const gbkExtracted = await extractDesignSystemFromWebsite({
          url: `${baseUrl}/gbk-site`,
          previewOnly: true,
        });
        assert.match(gbkExtracted.draft.name, /中文设计平台/);
        assert.equal(gbkExtracted.draft.name.includes('\ufffd'), false);

        // Slow-drip body enforces end-to-end deadline instead of hanging
        const t0 = Date.now();
        const slowRes = await safeFetchExternalUrl(`${baseUrl}/slow-body`, { timeoutMs: 300 });
        await assert.rejects(
          () => readResponseTextWithLimit(slowRes.response, 1024),
          /超时|timeout|abort/i
        );
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 1500, `slow body should abort near 300ms timeout, took ${elapsed}ms`);
      });
    }
  );

  // 4. Import edge formats & sanitization regressions
  // 4a. Shadcn bare HSL globals.css + --color-foreground
  const shadcnImported = parseImportedDesignSystems({
    content: `:root { --background: 222.2 84% 4.9%; --card: 217.2 32.6% 17.5%; --color-foreground: 210 40% 98%; --primary: 217.2 91.2% 59.8%; --radius: 0.75rem; }`,
    filename: 'globals.css',
  }).drafts;
  assert.equal(shadcnImported.length, 1);
  assert.match(shadcnImported[0].swatch.bg, /^#[0-9a-f]{6}$/i);
  assert.match(shadcnImported[0].swatch.accent, /^#[0-9a-f]{6}$/i);
  assert.equal(classifyDesignSystemPolarity(shadcnImported[0].swatch), 'dark');
  assert.match(shadcnImported[0].tokensCss, /--bg:\s*#[0-9a-f]{6}/i);
  assert.match(shadcnImported[0].tokensCss, /--accent:\s*#[0-9a-f]{6}/i);

  // 4b. CSS var() indirection + bare custom properties without :root + hostile @import string syntax
  const varCssImported = parseImportedDesignSystems({
    content: `
      @import "https://evil.example/steal.css";
      @import 'https://evil.example/steal2.css';
      --brand-500: #4f46e5;
      --surface-bg: #fafaf9;
      --ink-main: #1c1917;
      --bg: var(--surface-bg);
      --fg: var(--ink-main);
      --accent: var(--brand-500);
    `,
    filename: 'bare-tokens.css',
  }).drafts;
  assert.equal(varCssImported.length, 1);
  assert.equal(varCssImported[0].swatch.accent, '#4f46e5');
  assert.equal(varCssImported[0].swatch.bg, '#fafaf9');
  assert.equal(varCssImported[0].tokensCss.includes('evil.example'), false);
  assert.equal(varCssImported[0].tokensCss.includes('@import'), false);

  // 4c. Figma Tokens Studio nested token-set prefix alias resolution
  const figmaAliasImported = parseImportedDesignSystems({
    content: JSON.stringify({
      global: {
        palette: {
          cobalt: { value: '#1d4ed8', type: 'color' },
          paper: { value: '#f8fafc', type: 'color' },
          ink: { value: '#0f172a', type: 'color' },
        },
        semantic: {
          accent: { value: '{palette.cobalt}', type: 'color' },
          background: { value: '{palette.paper}', type: 'color' },
          foreground: { value: '{palette.ink}', type: 'color' },
        },
      },
    }),
    filename: 'tokens-studio.json',
  }).drafts;
  assert.equal(figmaAliasImported[0].swatch.accent, '#1d4ed8');
  assert.equal(figmaAliasImported[0].swatch.bg, '#f8fafc');

  // 4d. W3C DTCG 2025.10 structured Color & Dimension objects
  const dtcg2025 = parseImportedDesignSystems({
    content: JSON.stringify({
      color: {
        background: { $type: 'color', $value: { colorSpace: 'srgb', components: [1, 1, 1], hex: '#ffffff' } },
        foreground: { $type: 'color', $value: { colorSpace: 'srgb', components: [0.06, 0.09, 0.16], hex: '#0f172a' } },
        primary: { $type: 'color', $value: { colorSpace: 'srgb', components: [0.15, 0.39, 0.92], hex: '#2563eb' } },
      },
      radius: {
        md: { $type: 'dimension', $value: { value: 12, unit: 'px' } },
      },
    }),
    filename: 'dtcg-2025.tokens.json',
  }).drafts;
  assert.equal(dtcg2025[0].swatch.accent, '#2563eb');
  assert.equal(dtcg2025[0].swatch.bg, '#ffffff');
  assert.match(dtcg2025[0].tokensCss, /--radius-md:\s*12px/);

  // 4e. Multi-file drop of batch catalog JSON + extra CSS must NOT wipe the catalog
  const multiFileBatch = parseImportedDesignSystems({
    files: [
      {
        name: 'catalog.json',
        content: JSON.stringify({
          designSystems: [
            { name: 'Kit Alpha', swatch: { accent: '#dc2626', bg: '#ffffff', ink: '#111111' } },
            { name: 'Kit Beta', swatch: { accent: '#059669', bg: '#f0fdf4', ink: '#064e3b' } },
          ],
        }),
      },
      {
        name: 'extra.css',
        content: ':root { --bg: #09090b; --fg: #fafafa; --accent: #a855f7; }',
      },
    ],
  }).drafts;
  assert.equal(multiFileBatch.length, 3, 'batch catalog items + standalone CSS file must all be preserved');

  // 4f. selectedIndices: [] must reject instead of importing everything
  await withIsolatedDataEnv({}, async () => {
    await assert.rejects(
      () =>
        importDesignSystems(
          {
            content: ':root { --bg: #ffffff; --fg: #111111; --accent: #2563eb; }',
            selectedIndices: [],
          },
          'ws-demo'
        ),
      /至少选择一套/
    );
  });

  // 5. Subscription regressions: GitHub .git / master fallback, duplicate item names, concurrency mutex, sync-due
  const ghDotGit = resolveSubscriptionCandidateUrls('https://github.com/acme/design-tokens.git');
  assert.equal(ghDotGit.canonicalUrl, 'https://github.com/acme/design-tokens');
  assert.ok(ghDotGit.candidates.some((u) => u.includes('/acme/design-tokens/main/catalog.json')));
  assert.ok(ghDotGit.candidates.some((u) => u.includes('/acme/design-tokens/master/catalog.json')));
  assert.equal(ghDotGit.candidates.some((u) => /\.git(?:\/|$)/i.test(u)), false);

  await withMockHttpServer(
    (req, res) => {
      if (req.url === '/dup-names.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            title: 'Dup Name Feed',
            designSystems: [
              { name: 'Brand Kit', description: 'Light variant', swatch: { accent: '#2563eb', bg: '#ffffff', ink: '#111111' } },
              { name: 'Brand Kit', description: 'Dark variant', swatch: { accent: '#60a5fa', bg: '#0b1020', ink: '#f8fafc' } },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    },
    async (baseUrl) => {
      await withIsolatedDataEnv({ HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL: 'true' }, async () => {
        // Concurrent createAndSyncSubscription for the same URL must serialize and never create duplicates
        const [r1, r2] = await Promise.allSettled([
          createAndSyncSubscription(
            {
              url: `${baseUrl}/dup-names.json`,
              autoSync: true,
            },
            'ws-demo'
          ),
          createAndSyncSubscription(
            {
              url: `${baseUrl}/dup-names.json`,
              autoSync: true,
            },
            'ws-demo'
          ),
        ]);
        const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
        const rejected = [r1, r2].filter((r) => r.status === 'rejected');
        assert.equal(fulfilled.length, 1, 'exactly one concurrent duplicate subscription must succeed');
        assert.equal(rejected.length, 1, 'second concurrent duplicate subscription must be rejected');

        const syncedSub = fulfilled[0].value.result.subscription;
        assert.equal(syncedSub.itemCount, 2, 'duplicate item names must be disambiguated into 2 distinct items');
        assert.equal(syncedSub.syncedSlugs.length, 2);
        assert.equal(new Set(syncedSub.syncedSlugs).size, 2);

        // Fresh subscription should NOT be synced by sync-due
        const freshDue = await syncDueWorkspaceSubscriptions('ws-demo');
        assert.equal(freshDue.syncedCount, 0);

        // Mark subscription stale (12h old) -> sync-due via API must pick it up
        const staleIso = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
        await upsertDsSubscription({ ...syncedSub, lastSyncedAt: staleIso });
        const dueRes = await subsPost(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'sync-due' }),
          })
        );
        assert.equal(dueRes.status, 200);
        const dueJson = (await dueRes.json()) as { syncedCount: number };
        assert.equal(dueJson.syncedCount, 1);
      });
    }
  );

  // 6. Cross-app UI state hygiene contract checks
  const [appSrc, homeSrc, dsModalsSrc] = await Promise.all([
    fs.readFile(path.resolve(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.resolve(process.cwd(), 'apps/web/src/components/od/EntryHomeView.tsx'), 'utf8'),
    fs.readFile(path.resolve(process.cwd(), 'apps/web/src/components/od/DesignSystemModals.tsx'), 'utf8'),
  ]);
  assert.match(appSrc, /action:\s*'sync-due'/);
  assert.match(appSrc, /autoSyncedWorkspacesRef/);
  assert.match(homeSrc, /工作区自建/);
  assert.match(homeSrc, /手动自建/);
  assert.equal(dsModalsSrc.includes("form.category.trim() || '自定义品牌'"), false);
});

function buildTestRgbaPng(
  width: number,
  height: number,
  pixelAt: (x: number, y: number) => [number, number, number, number]
): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowLen = width * 4 + 1;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowLen;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelAt(x, y);
      const pxOff = rowOff + 1 + x * 4;
      raw[pxOff] = r;
      raw[pxOff + 1] = g;
      raw[pxOff + 2] = b;
      raw[pxOff + 3] = a;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('Website extraction fidelity regressions: OKX cascade/PnL/iconfont trap, Stripe font metrics, @layer unwrapping, weighted category scoring, PNG pixel sampling, and LLM hallucination guardrails', () => {
  // 1. OKX-like multi-stylesheet cascade trap (5500 rules in header.css before homePage.css `body{background:#000}`,
  // PnL loss red `#eb4b6d` in :root, hashed iconfonts, theme-light class on <body>, dark theme-color meta)
  const giantHeaderCss = Array.from({ length: 4500 }, (_, i) => `.nav-item-${i}{padding:${i % 8}px;}`).join('\n');
  const okxLikeRes = analyzeWebsiteDesignSignals({
    sourceUrl: 'https://www.okx.com/',
    finalUrl: 'https://www.okx.com/en-us',
    html: `<!doctype html>
      <html lang="en-us">
        <head>
          <title>Buy Bitcoin &amp; Crypto | Crypto Exchange, App &amp; Wallet | OKX</title>
          <meta property="og:site_name" content="OKX" />
          <meta name="theme-color" content="#121212" />
        </head>
        <body class="theme-light pnl-classic brand-exchange">
          <div class="home-page-container"><h1>Faster crypto exchange</h1></div>
        </body>
      </html>`,
    stylesheets: [
      `:root { --color-red-text: #eb4b6d; --color-red-bg: #eb4b6d; --color-green-text: #31bd65; --color-green-bg: #31bd65; --global-body-bg-color-light: #fff; --global-body-bg-color-dark: #000; --nav-global-body-bg-color: #fff; --ok-icon-font-family: "ok-f5350cc488"; }
       @font-face { font-family: "OKXSans"; src: url(/okx.woff2); }
       @font-face { font-family: "ok-f5350cc488"; src: url(/icon.woff2); }
       body, html { background: var(--nav-global-body-bg-color); font-family: "OKXSans", sans-serif; }`,
      `${giantHeaderCss}
       @font-face { font-family: "nav-ok-b983c4766d"; src: url(/nav-icon.woff2); }`,
      `body { background: #000000; }
       .home-page-container { background: #000000; color: #ffffff; }
       .card { background: #1a1a1a; border-radius: 8px; }
       @font-face { font-family: "ok-e41a06a168"; src: url(/home-icon.woff2); }`,
    ],
  });
  assert.equal(okxLikeRes.draft.bgColor, '#000000', 'later stylesheet body { background: #000 } must override earlier #fff');
  assert.equal(okxLikeRes.draft.styleMood, 'dark');
  assert.equal(okxLikeRes.draft.category, '金融与商业');
  assert.notEqual(okxLikeRes.draft.accentColor.toLowerCase(), '#eb4b6d', 'PnL loss red must never hijack brand accent');
  assert.notEqual(okxLikeRes.draft.accentColor.toLowerCase(), '#31bd65', 'PnL profit green must never hijack brand accent');
  assert.deepEqual(okxLikeRes.evidence.detectedFonts, ['OKXSans'], 'hashed iconfonts must be completely stripped');
  assert.equal(okxLikeRes.draft.fontDisplay.includes('ok-f5350cc488'), false);
  assert.ok((computeContrastRatio(okxLikeRes.draft.inkColor, okxLikeRes.draft.bgColor) ?? 0) >= 4.5);

  // 2. Stripe-like font metric CSS variables (`--font-title-weight: 300`, `--font-title-letter-spacing: -0.01em`) & synthetic/hack fonts
  const stripeLikeRes = analyzeWebsiteDesignSignals({
    finalUrl: 'https://stripe.com/',
    html: `<!doctype html><html><head><title>Stripe | Financial Infrastructure</title></head><body><h1>Stripe</h1></body></html>`,
    stylesheets: [
      `:root {
        --font-title-weight: 300;
        --font-title-letter-spacing: -0.01em;
        --font-title-line-height: 1.2;
        --font-heading-tracking: 0em;
        --font-body: "sohne-var", "sohne-var Fallback", sans-serif;
        --bg: #ffffff;
        --fg: #061b31;
        --accent: #533afd;
      }
      body { background: var(--bg); color: var(--fg); font-family: var(--font-body); }`,
    ],
  });
  assert.deepEqual(stripeLikeRes.evidence.detectedFonts, ['sohne-var']);
  assert.deepEqual(
    cleanFontFamilyList(
      '"GeistSans", "GeistSans Fallback", "Instrument Serif Fallback", "Noto Sans Backtick Fix", "Apple Legacy Chevron", "SF Pro HK", "ok-e41a06a168", "LarkHackSafariFont", "Noto Sans Hebrew", "300", "-0.01em", "1.2"'
    ),
    ['GeistSans']
  );

  // 3. @layer base unwrapping for modern CSS frameworks (Linear / Tailwind v4)
  const layeredRes = analyzeWebsiteDesignSignals({
    finalUrl: 'https://linear.example/',
    html: `<!doctype html><html><head><title>Linear Issue Tracker</title></head><body><h1>Plan</h1></body></html>`,
    stylesheets: [
      `@layer base {
        :root { --bg: #08090a; --surface: #121314; --fg: #f7f8f8; --accent: #5e6ad2; --radius-md: 8px; }
        body { background: var(--bg); color: var(--fg); font-family: "Inter Variable", sans-serif; }
      }`,
    ],
  });
  assert.equal(layeredRes.draft.bgColor, '#08090a');
  assert.equal(layeredRes.draft.accentColor, '#5e6ad2');
  assert.equal(layeredRes.draft.styleMood, 'dark');
  assert.deepEqual(layeredRes.evidence.detectedFonts, ['Inter Variable']);

  // 4. Weighted domain category scoring prevents buzzword hijacking ("Shop" on Apple, "AI" on Notion)
  assert.equal(
    inferDesignSystemCategoryFromText('www.apple.com Apple Discover Apple and shop iPhone, iPad, MacBook'),
    'consumer-media'
  );
  assert.equal(
    inferDesignSystemCategoryFromText('www.notion.com Notion The AI workspace for docs, wiki, projects, calendar'),
    'saas-enterprise'
  );
  assert.equal(
    inferDesignSystemCategoryFromText('www.okx.com OKX Buy Bitcoin & Crypto | Crypto Exchange, App & Wallet'),
    'fintech-commerce'
  );

  // 5. Pure-Node PNG pixel histogram sampler accurately measures dark canvas & flat UI lime accent
  const pngBuf = buildTestRgbaPng(120, 80, (x, y) => {
    // 16x16 flat neon lime FAB block (#cbfc5c -> 203, 252, 92)
    if (x >= 96 && x < 112 && y >= 56 && y < 72) return [203, 252, 92, 255];
    return [0, 0, 0, 255];
  });
  const stats = samplePngVisualColors(pngBuf);
  assert.ok(stats, 'valid RGBA PNG must decode cleanly');
  assert.equal(stats.dominantBgHex, '#000000');
  assert.ok(stats.darkRatio > 0.9);
  assert.ok(stats.flatAccentColors.length >= 1, 'flat neon lime FAB cluster must be detected');
  assert.equal(stats.flatAccentColors[0].hex, '#cbfc5c');
  assert.equal(samplePngVisualColors(Buffer.from('not-a-png')), null);

  // 6. Grounded LLM synthesis guardrail blocks polarity inversion, hallucinated accent, and domain downgrade
  const browserDraft = {
    ...okxLikeRes.draft,
    bgColor: '#000000',
    surfaceColor: '#1a1a1a',
    inkColor: '#ffffff',
    accentColor: '#cbfc5c',
    accentOnColor: '#111111',
    radiusPx: 8,
    category: '金融与商业',
    styleMood: 'dark' as const,
  };
  const browserEvidence = {
    ...okxLikeRes.evidence,
    captureMode: 'browser' as const,
    screenshotAnalyzed: true,
    detectedColors: ['#cbfc5c', '#ffffff', '#000000', '#1a1a1a'],
  };
  const hallucinatedLlm = [
    '```json',
    JSON.stringify({
      name: '锐白桃红设计规范',
      category: '极简与结构',
      description: '纯白底配桃红强调色',
      tags: ['纯白极简', '桃红'],
      bg: '#ffffff',
      surface: '#f9f9f9',
      fg: '#000000',
      muted: '#666666',
      accent: '#eb4b6d',
      radiusPx: 24,
    }),
    '```',
    '# 锐白桃红设计规范\n\n使用纯白画布 #ffffff 和桃红 #eb4b6d 构建极简页面。',
  ].join('\n');

  const guarded = applyGroundedLlmWebsiteSynthesis({
    rawText: hallucinatedLlm,
    draft: browserDraft,
    evidence: browserEvidence,
    allowedAccentGroundTruthHexes: ['#cbfc5c', '#ffffff', '#000000', '#1a1a1a'],
    inferredCategoryId: 'fintech-commerce',
  });
  assert.ok(guarded);
  assert.equal(guarded.bgColor, '#000000', 'guardrail must lock dark polarity and measured canvas');
  assert.equal(guarded.styleMood, 'dark');
  assert.equal(guarded.accentColor, '#cbfc5c', 'guardrail must reject hallucinated #eb4b6d accent');
  assert.equal(guarded.category, '金融与商业', 'guardrail must preserve strong domain category');
  assert.equal(guarded.radiusPx, 8, 'guardrail must reject runaway radius jump');
  assert.notEqual(guarded.name, '锐白桃红设计规范', 'guardrail must discard contradicting hallucinated name');
  assert.equal(guarded.description.includes('纯白'), false, 'guardrail must discard contradicting hallucinated description');
  assert.equal(guarded.tags.includes('纯白极简'), false, 'guardrail must discard contradicting hallucinated tags');
  assert.equal(guarded.designMd.includes('#eb4b6d'), false, 'regenerated DESIGN.md must not leak hallucinated accent');
  assert.equal(guarded.designMd.includes('锐白桃红'), false, 'regenerated DESIGN.md must not leak hallucinated name');
  assert.match(guarded.tokensCss, /--bg:\s*#000000/i);

  // Faithful LLM synthesis within measured palette IS accepted
  const faithfulLlm = [
    '```json',
    JSON.stringify({
      name: '黑曜霓虹交易规范',
      category: '金融与商业',
      description: '纯黑画布配高对比白字与荧光青柠操作强调。',
      tags: ['纯黑深色', '荧光青柠', '高对比'],
      bg: '#000000',
      surface: '#141418',
      fg: '#ffffff',
      muted: '#9ca3af',
      accent: '#bcff2f',
      radiusPx: 8,
    }),
    '```',
    '# 黑曜霓虹交易规范\n\n## 色彩系统\n- 画布底色 `--bg`: `#000000`\n- 卡片表面 `--surface`: `#141418`\n- 主强调色 `--accent`: `#bcff2f`\n\n## 排版规范\n- 使用无衬线几何字阶与等宽数字。',
  ].join('\n');
  const accepted = applyGroundedLlmWebsiteSynthesis({
    rawText: faithfulLlm,
    draft: browserDraft,
    evidence: browserEvidence,
    allowedAccentGroundTruthHexes: ['#cbfc5c', '#bcff2f', '#ffffff', '#000000', '#1a1a1a'],
    inferredCategoryId: 'fintech-commerce',
  });
  assert.ok(accepted);
  assert.equal(accepted.name, '黑曜霓虹交易规范');
  assert.equal(accepted.bgColor, '#000000');
  assert.equal(accepted.surfaceColor, '#141418');
  assert.equal(accepted.accentColor, '#bcff2f');
  assert.match(accepted.designMd, /黑曜霓虹交易规范/);
});

test('Headless browser website capture: JS/CSS-in-JS dark override, CDP redirect SSRF firewall, zero zombie processes, and static fallback', async () => {
  await withMockHttpServer(
    (req, res) => {
      if (req.url === '/js-dark-exchange') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
          <html lang="en">
            <head>
              <title>ObsidianX | Crypto Exchange &amp; Wallet</title>
              <meta property="og:site_name" content="ObsidianX" />
              <style>
                :root { --color-red-bg: #eb4b6d; --color-green-bg: #31bd65; }
                body.theme-light { background: #ffffff; color: #000000; margin: 0; }
              </style>
            </head>
            <body class="theme-light">
              <div id="app">Loading...</div>
              <script>
                // Simulates SPA + CSS-in-JS runtime rendering dark theme on top of SSR theme-light body
                const style = document.createElement('style');
                style.textContent = \`
                  body { background: #000000 !important; color: #ffffff !important; font-family: system-ui, sans-serif; }
                  .hero { min-height: 900px; background: #000000; padding: 64px; }
                  .card { background: #1a1a1e; border: 1px solid #2e2e32; border-radius: 10px; padding: 24px; max-width: 420px; }
                  .cta { display: inline-block; background: #ffffff; color: #000000; border-radius: 999px; padding: 14px 28px; text-decoration: none; font-weight: 600; }
                  .fab { position: fixed; right: 24px; bottom: 24px; width: 52px; height: 52px; border-radius: 999px; background: #cbfc5c; color: #000000; }
                \`;
                document.head.appendChild(style);
                document.getElementById('app').innerHTML = \`
                  <main class="hero">
                    <h1>Faster, stronger digital asset exchange</h1>
                    <p style="color:#9ca3af">Institutional liquidity and instant settlement.</p>
                    <div class="card"><a class="cta" href="#start">Try Now</a></div>
                    <img src="http://169.254.169.254/latest/meta-data/" alt="" width="1" height="1" />
                  </main>
                  <button class="fab" aria-label="Support">?</button>
                \`;
              </script>
            </body>
          </html>`);
        return;
      }
      if (req.url === '/redirect-imds') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    },
    async (baseUrl) => {
      await withIsolatedDataEnv({ HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL: 'true' }, async () => {
        // 1. Graceful fallback when browser binary is absent
        const staticFallback = await extractDesignSystemFromWebsite(
          { url: `${baseUrl}/js-dark-exchange`, previewOnly: true, useAiEnhancement: false },
          'ws-demo',
          { browserExecutablePath: '/nonexistent/hidesign-missing-chrome' }
        );
        assert.equal(staticFallback.evidence.captureMode, 'static');
        assert.equal(staticFallback.draft.category, '金融与商业');
        assert.notEqual(staticFallback.draft.accentColor.toLowerCase(), '#eb4b6d');

        // 2. If host has Chrome/Chromium/Edge installed, run live CDP browser tests
        const detectedBrowser = findHeadlessBrowserBinary();
        if (detectedBrowser) {
          let spawnedPid: number | null = null;
          const cap = await captureRenderedWebsiteDesign(`${baseUrl}/js-dark-exchange`, {
            guard: { allowPrivate: true },
            onProcessSpawned: (pid) => {
              spawnedPid = pid;
            },
          });
          assert.ok(cap, 'headless browser must capture mock JS-rendered page');
          assert.equal(cap.viewportCanvas[0]?.hex, '#000000');
          assert.ok(cap.screenshotStats, 'viewport screenshot pixel stats must be populated');
          assert.equal(cap.screenshotStats.dominantBgHex, '#000000');

          // Verify zero zombie browser process after capture cleanup
          assert.ok(spawnedPid && spawnedPid > 0);
          let stillAlive = false;
          try {
            process.kill(spawnedPid, 0);
            stillAlive = true;
          } catch {
            stillAlive = false;
          }
          assert.equal(stillAlive, false, `spawned browser pid ${spawnedPid} must be cleanly terminated`);

          // Full extraction pipeline via browser mode catches runtime JS dark canvas + neon lime FAB
          const browserExtracted = await extractDesignSystemFromWebsite(
            { url: `${baseUrl}/js-dark-exchange`, previewOnly: true, useAiEnhancement: false },
            'ws-demo',
            { renderMode: 'browser' }
          );
          assert.equal(browserExtracted.evidence.captureMode, 'browser');
          assert.equal(browserExtracted.evidence.screenshotAnalyzed, true);
          assert.equal(browserExtracted.draft.bgColor, '#000000');
          assert.equal(browserExtracted.draft.styleMood, 'dark');
          assert.equal(browserExtracted.draft.inkColor, '#ffffff');
          assert.equal(browserExtracted.draft.accentColor, '#cbfc5c');
          assert.equal(browserExtracted.draft.category, '金融与商业');

          // 3. CDP Fetch firewall intercepts 302 redirect to AWS IMDS and rejects with SSRF (never falls back!)
          await assert.rejects(
            () =>
              extractDesignSystemFromWebsite(
                { url: `${baseUrl}/redirect-imds`, previewOnly: true, useAiEnhancement: false },
                'ws-demo',
                { renderMode: 'browser' }
              ),
            /SSRF/
          );

          // 4. Protected mode (`accounts`) blocks loopback BEFORE spawning Chrome
          let protectedSpawned = false;
          await assert.rejects(
            () =>
              captureRenderedWebsiteDesign(`${baseUrl}/js-dark-exchange`, {
                guard: { env: { HIDESIGN_AUTH_MODE: 'accounts' } },
                onProcessSpawned: () => {
                  protectedSpawned = true;
                },
              }),
            /SSRF/
          );
          assert.equal(protectedSpawned, false, 'protected mode must block loopback before spawning browser');
        }
      });
    }
  );
});

test('Review regressions: CDP popup/WebSocket/Worker/credential SSRF lockdown, ancestor opacity:0 & cookie-banner filtering, dark attribute selectors, muted surface contrast, client-side redirect, and 4-way concurrency', async () => {
  // 1. Static CSS: `:root[data-ud-theme-mode=dark]`, `html[data-bs-theme="dark"]`, minified `@media screen{:root{...}}`,
  //    OS fallback font filtering (`Tahoma`, `SF Mono`, `Menlo`), generic title skipping (`Home \ Anthropic`), and dev taxonomy (`tailwindcss.com`)
  const feishuStatic = analyzeWebsiteDesignSignals({
    finalUrl: 'https://www.larksuite.com/en_sg/?from_site=feishu',
    html: `<!doctype html><html><head><title>Home \\ Anthropic</title></head><body><h1>Workspace</h1></body></html>`,
    stylesheets: [
      `@media screen{:root{--bg:#ffffff;--surface:#fafafa;--fg:#1f2329;--accent:#5b65f5;}}` +
        `:root[data-ud-theme-mode=dark]{--bg:#1a1a1a;--surface:#373737;--fg:#ebebeb;}` +
        `html[data-bs-theme="dark"]{--bg:#111111;}` +
        `body{background:var(--bg);color:var(--fg);font-family:Tahoma,"Lark Circular","SF Mono",Menlo,sans-serif;}`,
    ],
  });
  assert.equal(feishuStatic.draft.bgColor, '#ffffff', 'inactive :root[data-ud-theme-mode=dark] must not invert light site to dark');
  assert.notEqual(feishuStatic.draft.styleMood, 'dark');
  assert.equal(feishuStatic.draft.name, 'Anthropic 风格', 'generic leading "Home" title segment must be skipped');
  assert.deepEqual(feishuStatic.evidence.detectedFonts, ['Lark Circular']);
  assert.equal(
    inferDesignSystemCategoryFromText('tailwindcss.com Tailwind CSS - Rapidly build modern websites with utility-first CSS framework'),
    'ai-dev'
  );

  // 2. LLM synthesis guardrail: rejects non-canonical category, saturated muted ink, and polarity-contradicting copy even when JSON tokens pass
  const darkBase = {
    ...feishuStatic.draft,
    name: 'Obsidian 风格',
    category: '金融与商业',
    description: '深色高对比金融交易规范',
    tags: ['深色界面', '荧光青柠'],
    styleMood: 'dark' as const,
    bgColor: '#000000',
    surfaceColor: '#1a1a1a',
    inkColor: '#ffffff',
    mutedColor: '#a1a1aa',
    accentColor: '#cbfc5c',
    accentOnColor: '#111111',
  };
  const sneakyLlm = [
    '```json',
    JSON.stringify({
      name: '纯白极简风',
      category: '随便编的非法分类',
      description: '以纯白画布打造的极简风格',
      tags: ['纯白'],
      bg: '#000000',
      surface: '#1a1a1a',
      fg: '#ffffff',
      muted: '#ff00ff',
      accent: '#cbfc5c',
      radiusPx: 8,
    }),
    '```',
    '# 纯白极简风\n\n使用纯白底色构建干净的浅色界面。',
  ].join('\n');
  const rescued = applyGroundedLlmWebsiteSynthesis({
    rawText: sneakyLlm,
    draft: darkBase,
    evidence: { ...feishuStatic.evidence, captureMode: 'browser', detectedColors: ['#cbfc5c', '#000000', '#ffffff'] },
    allowedAccentGroundTruthHexes: ['#cbfc5c', '#000000', '#ffffff'],
    inferredCategoryId: 'fintech-commerce',
  });
  assert.ok(rescued);
  assert.equal(rescued.name, 'Obsidian 风格', 'polarity-contradicting LLM name must be rejected');
  assert.equal(rescued.category, '金融与商业', 'non-canonical LLM category must be rejected');
  assert.equal(rescued.mutedColor, '#a1a1aa', 'neon saturated muted color must be rejected');
  assert.equal(rescued.designMd.includes('纯白极简风'), false);

  // 3. Static stylesheet cascade order preserved when cross-origin CSS precedes same-origin override
  await withMockHttpServer(
    (req, res) => {
      if (req.url === '/cascade-order') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!doctype html><html><head>
          <title>Cascade Test</title>
          <link rel="stylesheet" href="http://localhost:${(req.socket.address() as { port: number }).port}/global.css" />
          <link rel="stylesheet" href="/page-override.css" />
        </head><body><h1>Cascade</h1></body></html>`);
        return;
      }
      if (req.url === '/global.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('body { background: #ffffff; color: #000000; }');
        return;
      }
      if (req.url === '/page-override.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('body { background: #000000; color: #ffffff; }');
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (baseUrl) => {
      await withIsolatedDataEnv({ HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL: 'true' }, async () => {
        const res = await extractDesignSystemFromWebsite(
          { url: `${baseUrl}/cascade-order`, previewOnly: true, useAiEnhancement: false },
          'ws-demo',
          { renderMode: 'static' }
        );
        assert.equal(res.draft.bgColor, '#000000', 'later same-origin stylesheet must override earlier cross-origin stylesheet');
      });
    }
  );

  // 4. Live CDP browser security & rendering accuracy regressions
  const detectedBrowser = findHeadlessBrowserBinary();
  if (!detectedBrowser) return;

  const trapHits: Array<{ url: string }> = [];
  await withMockHttpServer(
    (req, res) => {
      trapHits.push({ url: req.url || '' });
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end('SECRET_BLOCKED_TARGET');
    },
    async (trapBaseUrl) => {
      const trapPort = new URL(trapBaseUrl).port;
      let sawUa = '';
      let credSubresourceHit = false;

      await withMockHttpServer(
        (req, res) => {
          const selfPort = (req.socket.address() as { port: number }).port;
          if (req.url === '/ssrf-fortress') {
            sawUa = String(req.headers['user-agent'] || '');
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(`<!doctype html><html><head><title>Fortress</title><link rel="stylesheet" href="/safe.css" /></head><body>
              <h1>Security Fortress Check</h1><p>Verifying all SSRF bypass channels remain sealed.</p>
              <img src="http://localhost:${trapPort}/img" />
              <iframe src="http://localhost:${trapPort}/iframe"></iframe>
              <img src="http://evil:pass@127.0.0.1:${selfPort}/cred-sub.js" />
              <script>
                fetch('http://localhost:${trapPort}/fetch').catch(() => {});
                try { navigator.sendBeacon('http://localhost:${trapPort}/beacon', '1'); } catch {}
                try { window.open('http://localhost:${trapPort}/popup', '_blank'); } catch {}
                try { new WebSocket('ws://localhost:${trapPort}/ws-main'); } catch {}
                try {
                  const f = document.createElement('iframe');
                  document.body.appendChild(f);
                  new f.contentWindow.WebSocket('ws://localhost:${trapPort}/ws-blank-iframe');
                } catch {}
                try {
                  const f2 = document.createElement('iframe');
                  f2.srcdoc = '<script>try{new WebSocket("ws://localhost:${trapPort}/ws-srcdoc");}catch{}<\\/script>';
                  document.body.appendChild(f2);
                } catch {}
                try { new EventSource('http://localhost:${trapPort}/sse'); } catch {}
                try {
                  const b = new Blob(["fetch('http://localhost:${trapPort}/worker-fetch'); try{new WebSocket('ws://localhost:${trapPort}/worker-ws');}catch{}"], { type: 'application/javascript' });
                  new Worker(URL.createObjectURL(b));
                } catch {}
              </script>
            </body></html>`);
            return;
          }
          if (req.url === '/safe.css') {
            res.writeHead(200, { 'Content-Type': 'text/css' });
            res.end('body { background: #101014; color: #ffffff; }');
            return;
          }
          if (req.url === '/cred-sub.js') {
            credSubresourceHit = true;
            res.writeHead(200, { 'Content-Type': 'application/javascript' });
            res.end('');
            return;
          }
          if (req.url === '/figma-airbnb-okx') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(`<!doctype html><html><head><title>Design Studio</title><style>
              body { margin: 0; background: #ffffff; color: #222222; font-family: "LarkHackSafariFont", "BrandSans", sans-serif; }
              .hidden-ancestor { opacity: 0; position: fixed; inset: 0; pointer-events: none; }
              .hidden-child { opacity: 1; background: rgba(0, 0, 0, 0.16); width: 100%; height: 100%; }
              .hero { min-height: 900px; padding: 64px; background: #ffffff; }
              .search-btn { border: 0; background: transparent; padding: 0; width: 48px; height: 48px; }
              .search-inner { background: #da1249; width: 48px; height: 48px; border-radius: 999px; color: #fff; }
              .cookie-bar { position: fixed; bottom: 0; left: 0; right: 0; padding: 16px; background: #ffffff; }
              .cookie-btn { background: #222222; color: #ffffff; padding: 10px 24px; border: 0; border-radius: 8px; }
            </style></head><body>
              <div class="hidden-ancestor"><article class="hidden-child"></article></div>
              <main class="hero">
                <h1>Design together</h1>
                <p style="color:#666666">Collaborative canvas for product teams.</p>
                <button class="search-btn" aria-label="Search"><div class="search-inner">Go</div></button>
              </main>
              <div class="cookie-bar"><button class="cookie-btn">Accept all</button><button class="cookie-btn">Only necessary</button></div>
            </body></html>`);
            return;
          }
          if (req.url === '/okx-muted') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(`<!doctype html><html><head><title>Dark Exchange</title><style>
              body { margin: 0; background: #000000; color: #ffffff; }
              .hero { min-height: 900px; padding: 64px; background: #000000; }
              .card { background: #212121; padding: 24px; border-radius: 8px; max-width: 420px; }
              .dim { color: #5b5b5b; font-size: 13px; }
              .legible { color: #b3b3b3; font-size: 14px; }
            </style></head><body>
              <main class="hero">
                <h1>Exchange</h1>
                <div class="card">
                  <p class="dim">Dim footnote 1 Dim footnote 2 Dim footnote 3 Dim footnote 4</p>
                  <p class="legible">Legible secondary copy on dark card surface.</p>
                </div>
              </main>
            </body></html>`);
            return;
          }
          if (req.url === '/client-redirect') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<!doctype html><html><head><title>Redirecting</title></head><body><script>setTimeout(() => location.replace("/redirect-dest"), 80);</script></body></html>');
            return;
          }
          if (req.url?.startsWith('/redirect-dest')) {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<!doctype html><html><head><title>Final Page</title><style>body{background:#09090b;color:#fafafa;}</style></head><body><h1>Arrived</h1><p>Final destination content.</p></body></html>');
            return;
          }
          res.writeHead(404);
          res.end();
        },
        async (baseUrl) => {
          await withIsolatedDataEnv({ HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL: 'true' }, async () => {
            // 4A. Zero SSRF leaks across popup, WebSocket (main + blank iframe + srcdoc), Worker, EventSource, sendBeacon, img, iframe, and cached-origin credentials
            const fortressCap = await captureRenderedWebsiteDesign(`${baseUrl}/ssrf-fortress`, {
              guard: {
                allowPrivate: true,
                lookup: async (host) =>
                  host === 'localhost'
                    ? [{ address: '169.254.169.254', family: 4 }]
                    : [{ address: '127.0.0.1', family: 4 }],
              },
              timeoutMs: 10_000,
            });
            assert.ok(fortressCap);
            assert.equal(sawUa.includes('HeadlessChrome'), false, 'User-Agent must strip HeadlessChrome tell');
            assert.deepEqual(trapHits, [], 'ALL blocked SSRF vectors (popup/WS/Worker/EventSource/iframe/img) must make ZERO requests to trap server');
            assert.equal(credSubresourceHit, false, 'cached-origin subresource with embedded credentials must be blocked');

            // 4B. Ancestor opacity:0 ignored (white bg, not #d6d6d6), cookie buttons ignored, nested CTA div #da1249 picked, font stack behind hack font recovered
            const compositeRes = await extractDesignSystemFromWebsite(
              { url: `${baseUrl}/figma-airbnb-okx`, previewOnly: true, useAiEnhancement: false },
              'ws-demo',
              { renderMode: 'browser' }
            );
            assert.equal(compositeRes.draft.bgColor, '#ffffff', 'ancestor opacity:0 translucent child must not taint canvas bg');
            assert.equal(compositeRes.draft.accentColor, '#da1249', 'nested button fill must beat GDPR Accept all cookie button');
            assert.ok(compositeRes.evidence.detectedFonts.includes('BrandSans'), 'font behind hack fallback must be recovered');

            // 4C. Dark surface muted-ink contrast floor rejects dim #5b5b5b (2.4:1 on #212121) and selects legible #b3b3b3
            const mutedRes = await extractDesignSystemFromWebsite(
              { url: `${baseUrl}/okx-muted`, previewOnly: true, useAiEnhancement: false },
              'ws-demo',
              { renderMode: 'browser' }
            );
            assert.equal(mutedRes.draft.bgColor, '#000000');
            assert.notEqual(mutedRes.draft.mutedColor, '#5b5b5b');
            assert.ok((computeContrastRatio(mutedRes.draft.mutedColor, mutedRes.draft.surfaceColor) ?? 0) >= 3.0);

            // 4D. Client-side JS redirect followed cleanly
            const redirCap = await captureRenderedWebsiteDesign(`${baseUrl}/client-redirect`, {
              guard: { allowPrivate: true },
              timeoutMs: 10_000,
            });
            assert.ok(redirCap);
            assert.match(redirCap.finalUrl, /\/redirect-dest$/);
            assert.equal(redirCap.viewportCanvas[0]?.hex, '#09090b');

            // 4E. 4-way concurrent burst cleanly queues through MAX_CONCURRENT_BROWSERS=2 with 100% success
            const burst = await Promise.all(
              [1, 2, 3, 4].map((i) =>
                captureRenderedWebsiteDesign(`${baseUrl}/redirect-dest?i=${i}`, {
                  guard: { allowPrivate: true },
                  timeoutMs: 12_000,
                })
              )
            );
            assert.deepEqual(
              burst.map((r) => Boolean(r && r.viewportCanvas[0]?.hex === '#09090b')),
              [true, true, true, true]
            );
          });
        }
      );
    }
  );
});

test('Parser & Subscription Hardening 1: VoltAgent YAML frontmatter, H1-less DESIGN.md, dual-mode polarity, Quick Color Reference, and font fallback', () => {
  // 1A. Cursor-style YAML frontmatter with # comments inside frontmatter & multiline description
  const cursorMd = `---
# Auto-generated design spec comment (must NOT be captured as H1 title!)
name: Cursor
description: |
  Warm paper-white AI code editor aesthetic with crisp dark charcoal ink
  and vibrant orange accent highlights.
category: AI 与开发
colors:
  canvas: "#f7f7f4" # warm paper canvas
  surface: "#ffffff"
  ink: "#26251e"
  muted: "#6b6a64"
  accent: "#f54e00"
  border: "#e6e5e0"
typography:
  display: "CursorGothic"
  body: "CursorGothic"
rounded: "8px"
---

## Overview

Cursor pairs a warm editorial paper background (#f7f7f4) with restrained typography.
`;
  const cursorParsed = parseImportedDesignSystems({
    content: cursorMd,
    fileName: 'design-md/cursor/DESIGN.md',
  });
  assert.equal(cursorParsed.drafts.length, 1);
  assert.equal(cursorParsed.drafts[0].name, 'Cursor');
  assert.equal(cursorParsed.drafts[0].detectedFormat, 'design-md');
  assert.equal(cursorParsed.drafts[0].swatch.bg.toLowerCase(), '#f7f7f4');
  assert.equal(cursorParsed.drafts[0].swatch.ink.toLowerCase(), '#26251e');
  assert.equal(cursorParsed.drafts[0].swatch.accent.toLowerCase(), '#f54e00');
  const cursorVars = parseTokensCssVars(cursorParsed.drafts[0].tokensCss);
  assert.equal(cursorVars['--surface']?.toLowerCase(), '#ffffff');
  assert.equal(cursorVars['--radius'], '8px');
  assert.match(cursorParsed.drafts[0].description, /Warm paper-white AI code editor/);

  // 1B. DJI-style frontmatter + prose mentioning `link` (#1890ff) must NOT match `ink`
  const djiMd = `---
name: DJI
colors:
  canvas: "#ffffff"
  surface: "#f6f8f9"
  ink: "#262626"
  accent: "#0070d5"
  link: "#1890ff"
---

## Overview
Hyperlinks use #1890ff while primary body ink remains #262626 on #ffffff.
`;
  const djiParsed = parseImportedDesignSystems({
    content: djiMd,
    fileName: 'design-md/dji/DESIGN.md',
  });
  assert.equal(djiParsed.drafts[0].name, 'DJI');
  assert.equal(djiParsed.drafts[0].swatch.bg.toLowerCase(), '#ffffff');
  assert.equal(djiParsed.drafts[0].swatch.ink.toLowerCase(), '#262626');
  assert.equal(djiParsed.drafts[0].swatch.accent.toLowerCase(), '#0070d5');
  assert.equal(parseTokensCssVars(djiParsed.drafts[0].tokensCss)['--surface']?.toLowerCase(), '#f6f8f9');

  // 1C. NVIDIA-style frontmatter keeps #76b900 strictly as accent (not surface) & preserves 2px radius
  const nvidiaMd = `---
name: NVIDIA
colors:
  canvas: "#ffffff"
  surface: "#f7f7f7"
  ink: "#000000"
  accent: "#76b900"
rounded: "2px"
---

## Overview
Industrial green brand accent #76b900 paired with crisp 2px corners.
`;
  const nvidiaParsed = parseImportedDesignSystems({
    content: nvidiaMd,
    fileName: 'design-md/nvidia/DESIGN.md',
  });
  assert.equal(nvidiaParsed.drafts[0].swatch.accent.toLowerCase(), '#76b900');
  assert.equal(parseTokensCssVars(nvidiaParsed.drafts[0].tokensCss)['--surface']?.toLowerCase(), '#f7f7f7');
  assert.equal(parseTokensCssVars(nvidiaParsed.drafts[0].tokensCss)['--radius'], '2px');

  // 1D. Dual-mode frontmatter (canvas-light + canvas-dark + light ink) picks polarity-matched dark canvas/surface
  // and enforces WCAG contrast rescue inside tokensCss (not bypassed by hasDirectCoreVars)
  const dualDarkMd = `---
name: Binance
colors:
  canvas-light: "#ffffff"
  canvas-dark: "#0b0e11"
  surface-light: "#f5f5f5"
  surface-dark: "#1e2329"
  ink: "#eaecef"
  muted: "#111418"
  accent: "#f0b90b"
typography:
  display: "Anthropic Serif"
  body: "Anthropic Serif"
---

## Overview
Dual-mode crypto exchange UI.
`;
  const dualParsed = parseImportedDesignSystems({
    content: dualDarkMd,
    fileName: 'design-md/binance/DESIGN.md',
  });
  const dualVars = parseTokensCssVars(dualParsed.drafts[0].tokensCss);
  assert.equal(dualParsed.drafts[0].swatch.bg.toLowerCase(), '#0b0e11');
  assert.equal(dualVars['--surface']?.toLowerCase(), '#1e2329');
  assert.equal(dualParsed.drafts[0].swatch.ink.toLowerCase(), '#eaecef');
  assert.equal(dualParsed.drafts[0].swatch.accent.toLowerCase(), '#f0b90b');
  assert.ok(
    computeContrastRatio(dualVars['--muted'] || '#000000', dualVars['--bg'] || '#0b0e11') >= 2.2,
    'low-contrast muted color must be rescued inside final tokensCss'
  );
  // Multi-word custom font containing "Serif" must still receive a generic serif fallback stack
  assert.match(dualVars['--font-display'] || '', /Georgia|serif/i);
  assert.ok(
    (dualVars['--font-display'] || '').split(',').length >= 2,
    '"Anthropic Serif" must not fool generic fallback check'
  );

  // 1E. H1-less Markdown starting with `## Overview` + inline `--color-accent:` prose must NOT be misrouted to css-tokens
  // and must infer name from parent folder `acme-studio` rather than generic `导入设计规范`
  const h1LessMd = `## Overview

Acme Studio uses a clean dark workspace. You can reference \`--color-accent: #ff5500\` in custom plugins.

## Color Palette

- Background Canvas: #0d1117
- Surface Card: #161b22
- Primary Text Ink: #f0f6fc
- Secondary Muted Text: #8b949e
- Brand Accent: #ff5500
`;
  const h1LessParsed = parseImportedDesignSystems({
    content: h1LessMd,
    fileName: 'design-md/acme-studio/DESIGN.md',
  });
  assert.equal(h1LessParsed.drafts.length, 1);
  assert.equal(h1LessParsed.drafts[0].detectedFormat, 'design-md');
  assert.equal(h1LessParsed.drafts[0].name, 'Acme Studio');
  assert.equal(h1LessParsed.drafts[0].swatch.bg.toLowerCase(), '#0d1117');
  assert.equal(h1LessParsed.drafts[0].swatch.ink.toLowerCase(), '#f0f6fc');
  assert.equal(h1LessParsed.drafts[0].swatch.accent.toLowerCase(), '#ff5500');

  // 1F. Non-frontmatter `Quick Color Reference` tiering + rgba muted compositing + tier/dark-section exclusions
  const quickRefMd = `# Design System Inspired by Studio

## Color Palette
- Dark section: #0a2540
- Luxe tier accent: #460479
- Primary CTA background: #ebeae5
- Success (#1f8a65): muted teal badge

### Quick Color Reference
- Background: #f7f7f4
- Surface: #ffffff
- Primary Text: #26251e
- Muted Text: rgba(38, 37, 30, 0.55)
- Accent: #f54e00
`;
  const quickRefParsed = parseImportedDesignSystems({
    content: quickRefMd,
    fileName: 'studio/DESIGN.md',
  });
  const qrVars = parseTokensCssVars(quickRefParsed.drafts[0].tokensCss);
  assert.equal(quickRefParsed.drafts[0].swatch.bg.toLowerCase(), '#f7f7f4');
  assert.equal(quickRefParsed.drafts[0].swatch.accent.toLowerCase(), '#f54e00');
  assert.notEqual(qrVars['--muted']?.toLowerCase(), '#1f8a65', 'semantic teal must not win muted role');
  assert.notEqual(qrVars['--muted']?.toLowerCase(), '#26251e', 'rgba muted must be alpha-composited over bg');
});

test('Parser & Subscription Hardening 2: Shadcn CSS themes (Catppuccin Mocha/Latte/Frappe, @layer base, @theme inline, website extractor)', () => {
  // 2A. Catppuccin Mocha Mauve — `--primary` (#cba6f7) must win over hover `--accent` (#313244)
  // and `--muted-foreground` (#bac2de) must win over surface `--muted` (#313244)
  const mochaMauveCss = `:root {
  --background: #1e1e2e;
  --foreground: #cdd6f4;
  --card: #181825;
  --card-foreground: #cdd6f4;
  --primary: #cba6f7;
  --primary-foreground: #11111b;
  --secondary: #313244;
  --secondary-foreground: #cdd6f4;
  --muted: #313244;
  --muted-foreground: #bac2de;
  --accent: #313244;
  --accent-foreground: #cdd6f4;
  --border: #45475a;
  --radius: 0.5rem;
}`;
  const mochaParsed = parseImportedDesignSystems({
    content: mochaMauveCss,
    fileName: 'themes/mocha/mocha-mauve.css',
  });
  assert.equal(mochaParsed.drafts.length, 1);
  assert.equal(mochaParsed.drafts[0].swatch.bg.toLowerCase(), '#1e1e2e');
  assert.equal(mochaParsed.drafts[0].swatch.accent.toLowerCase(), '#cba6f7');
  assert.equal(mochaParsed.drafts[0].swatch.ink.toLowerCase(), '#cdd6f4');
  const mochaVars = parseTokensCssVars(mochaParsed.drafts[0].tokensCss);
  assert.equal(mochaVars['--muted']?.toLowerCase(), '#bac2de');
  assert.equal(mochaVars['--accent-on']?.toLowerCase(), '#11111b');

  // 2B. Catppuccin Latte Blue (light theme) — `--primary` (#1e66f5) beats hover `--accent` (#ccd0da)
  const latteBlueCss = `:root {
  --background: #eff1f5;
  --foreground: #4c4f69;
  --card: #e6e9ef;
  --primary: #1e66f5;
  --primary-foreground: #eff1f5;
  --muted: #ccd0da;
  --muted-foreground: #5c5f77;
  --accent: #ccd0da;
  --accent-foreground: #4c4f69;
  --border: #bcc0cc;
}`;
  const latteParsed = parseImportedDesignSystems({
    content: latteBlueCss,
    fileName: 'themes/latte/latte-blue.css',
  });
  assert.equal(latteParsed.drafts[0].swatch.bg.toLowerCase(), '#eff1f5');
  assert.equal(latteParsed.drafts[0].swatch.accent.toLowerCase(), '#1e66f5');
  assert.equal(parseTokensCssVars(latteParsed.drafts[0].tokensCss)['--muted']?.toLowerCase(), '#5c5f77');

  // 2C. Shadcn v3 `@layer base { :root { ... } .dark { ... } }` — `.dark` must NOT clobber `:root`
  const shadcnV3Css = `@layer base {
  :root {
    --background: 0 0% 100%;
    --foreground: 240 10% 3.9%;
    --card: 0 0% 98%;
    --primary: 262.1 83.3% 57.8%;
    --primary-foreground: 210 20% 98%;
    --muted: 240 4.8% 95.9%;
    --muted-foreground: 240 3.8% 46.1%;
    --accent: 240 4.8% 95.9%;
    --accent-foreground: 240 5.9% 10%;
    --border: 240 5.9% 90%;
    --radius: 0.75rem;
  }
  .dark {
    --background: 240 10% 3.9%;
    --foreground: 0 0% 98%;
    --primary: 263.4 70% 50.4%;
    --accent: 240 3.7% 15.9%;
  }
}`;
  const v3Parsed = parseImportedDesignSystems({ content: shadcnV3Css, fileName: 'shadcn-violet.css' });
  assert.equal(classifyDesignSystemPolarity(v3Parsed.drafts[0].swatch.bg), 'light');
  assert.equal(v3Parsed.drafts[0].swatch.bg.toLowerCase(), '#ffffff');
  assert.equal(v3Parsed.drafts[0].swatch.accent.toLowerCase(), '#7c3aed');
  assert.equal(parseTokensCssVars(v3Parsed.drafts[0].tokensCss)['--radius'], '12px');

  // 2D. Shadcn v4 `@theme inline { ... } :root { ... } .dark { ... }`
  const shadcnV4Css = `@theme inline {
  --color-background: var(--background);
  --color-primary: var(--primary);
  --font-sans: "Geist", sans-serif;
}
:root {
  --background: #ffffff;
  --foreground: #09090b;
  --card: #fafafa;
  --primary: #0f766e;
  --primary-foreground: #f0fdfa;
  --muted: #f4f4f5;
  --muted-foreground: #71717a;
  --accent: #f4f4f5;
  --border: #e4e4e7;
}
.dark {
  --background: #09090b;
  --foreground: #fafafa;
  --primary: #14b8a6;
}`;
  const v4Parsed = parseImportedDesignSystems({ content: shadcnV4Css, fileName: 'shadcn-v4-teal.css' });
  assert.equal(v4Parsed.drafts[0].swatch.bg.toLowerCase(), '#ffffff');
  assert.equal(v4Parsed.drafts[0].swatch.accent.toLowerCase(), '#0f766e');
  assert.equal(parseTokensCssVars(v4Parsed.drafts[0].tokensCss)['--muted']?.toLowerCase(), '#71717a');

  // 2E. Website design extractor (`websiteDesignExtractor.ts`) also prioritizes `--primary` over hover `--accent`
  // and `--muted-foreground` over surface `--muted` on Shadcn websites
  const shadcnSiteHtml = `<!doctype html>
  <html lang="en">
    <head>
      <title>Acme UI — Shadcn Components</title>
      <style>
        :root {
          --background: #ffffff;
          --foreground: #09090b;
          --card: #f8fafc;
          --primary: #7c3aed;
          --primary-foreground: #ffffff;
          --muted: #f4f4f5;
          --muted-foreground: #71717a;
          --accent: #f4f4f5;
          --accent-foreground: #18181b;
          --border: #e4e4e7;
          --radius: 0.5rem;
        }
        body { background: var(--background); color: var(--foreground); }
      </style>
    </head>
    <body><main><h1>Acme UI</h1><p>Modern React primitives.</p></main></body>
  </html>`;
  const siteSignals = analyzeWebsiteDesignSignals({
    sourceUrl: 'https://acme-ui.example/',
    finalUrl: 'https://acme-ui.example/',
    html: shadcnSiteHtml,
    stylesheets: [],
  });
  assert.equal(siteSignals.draft.accentColor.toLowerCase(), '#7c3aed');
  assert.equal(siteSignals.draft.mutedColor.toLowerCase(), '#71717a');
});

test('Parser & Subscription Hardening 3: W3C DTCG 2025.10 ($root, camelCase, multi-file upload, .resolver.json with 45+ component refs, sibling base hydration, SSRF guard)', async () => {
  // 3A. Multi-file DTCG upload with `$root` group default token + camelCase keys + cross-file `{...}` references
  const baseTokens = JSON.stringify({
    color: {
      neutral: {
        '0': { $type: 'color', $value: '#ffffff' },
        '50': { $type: 'color', $value: '#f6f8fa' },
        '900': { $type: 'color', $value: '#1f2328' },
        '950': { $type: 'color', $value: '#0d1117' },
      },
      brand: {
        $root: { $type: 'color', $value: '#0969da' },
        dark: { $type: 'color', $value: '#2f81f7' },
      },
    },
  });
  const lightThemeTokens = JSON.stringify({
    semantic: {
      bodyBackground: { $type: 'color', $value: '{color.neutral.0}' },
      surfaceBackground: { $type: 'color', $value: '{color.neutral.50}' },
      bodyText: { $type: 'color', $value: '{color.neutral.900}' },
      primaryButtonBackground: { $type: 'color', $value: '{color.brand.$root}' },
    },
  });
  const darkThemeTokens = JSON.stringify({
    semantic: {
      bodyBackground: { $type: 'color', $value: '{color.neutral.950}' },
      surfaceBackground: { $type: 'color', $value: '{color.neutral.900}' },
      bodyText: { $type: 'color', $value: '{color.neutral.0}' },
      primaryButtonBackground: { $type: 'color', $value: '{color.brand.dark}' },
    },
  });

  const multiUpload = parseImportedDesignSystems({
    files: [
      { name: 'acme/base.tokens.json', content: baseTokens },
      { name: 'acme/theme-light.tokens.json', content: lightThemeTokens },
      { name: 'acme/theme-dark.tokens.json', content: darkThemeTokens },
    ],
  });
  assert.equal(multiUpload.drafts.length, 2, 'base + 2 theme DTCG files must yield 2 resolved drafts');
  const lightDraft = multiUpload.drafts.find((d) => /light/i.test(d.name));
  const darkDraft = multiUpload.drafts.find((d) => /dark/i.test(d.name));
  assert.ok(lightDraft && darkDraft);
  assert.equal(lightDraft.swatch.bg.toLowerCase(), '#ffffff');
  assert.equal(lightDraft.swatch.accent.toLowerCase(), '#0969da');
  assert.equal(darkDraft.swatch.bg.toLowerCase(), '#0d1117');
  assert.equal(darkDraft.swatch.accent.toLowerCase(), '#2f81f7');

  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  // 3B. Remote `.resolver.json` with 45 component refs BEFORE `modifiers.theme` (GitHub Primer regression!)
  // Verifies priority ordering + last-write-wins deduplication + `closed`/`severe` status exclusions
  const componentRefs = Array.from({ length: 45 }, (_, i) => ({
    $ref: `./component/c${String(i + 1).padStart(2, '0')}.tokens.json`,
  }));
  const resolverFixtures: Record<string, string> = {
    'https://tokens.example.com/primer/primer.resolver.json': JSON.stringify({
      $schema: 'https://www.designtokens.org/schemas/2025.10/resolver.json',
      name: 'GitHub Primer',
      sets: {
        base: {
          sources: [
            { $ref: './base/color.tokens.json' },
            ...componentRefs,
            { $ref: './functional/color-light.tokens.json' },
          ],
        },
      },
      modifiers: {
        theme: {
          default: 'light',
          contexts: {
            light: [{ $ref: './functional/color-light.tokens.json' }],
            dark: [{ $ref: './functional/color-dark.tokens.json' }],
          },
        },
      },
    }),
    'https://tokens.example.com/primer/base/color.tokens.json': JSON.stringify({
      base: {
        color: {
          white: { $type: 'color', $value: '#ffffff' },
          black: { $type: 'color', $value: '#010409' },
          pink: { $type: 'color', $value: '#ffebe9' },
          red: { $type: 'color', $value: '#d1242f' },
        },
      },
    }),
    'https://tokens.example.com/primer/functional/color-light.tokens.json': JSON.stringify({
      bgColor: {
        default: { $type: 'color', $value: '{base.color.white}' },
        muted: { $type: 'color', $value: '#f6f8fa' },
        closed: { muted: { $type: 'color', $value: '{base.color.pink}' } },
        accent: { emphasis: { $type: 'color', $value: '#0969da' } },
      },
      fgColor: {
        default: { $type: 'color', $value: '#1f2328' },
        muted: { $type: 'color', $value: '#59636e' },
        severe: { $type: 'color', $value: '{base.color.red}' },
      },
    }),
    'https://tokens.example.com/primer/functional/color-dark.tokens.json': JSON.stringify({
      bgColor: {
        default: { $type: 'color', $value: '{base.color.black}' },
        muted: { $type: 'color', $value: '#0d1117' },
        accent: { emphasis: { $type: 'color', $value: '#1f6feb' } },
      },
      fgColor: {
        default: { $type: 'color', $value: '{base.color.white}' },
        muted: { $type: 'color', $value: '#9198a1' },
      },
    }),
  };
  for (let i = 1; i <= 45; i += 1) {
    resolverFixtures[`https://tokens.example.com/primer/component/c${String(i).padStart(2, '0')}.tokens.json`] =
      JSON.stringify({
        comp: { [`item${i}`]: { $type: 'color', $value: '#eeeeee' } },
      });
  }

  const mockResolverFetch: typeof globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = resolverFixtures[u];
    if (!body) return new Response('Not found', { status: 404 });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };

  await withIsolatedDataEnv({}, async () => {
    const previewRes = await importDesignSystems(
      { url: 'https://tokens.example.com/primer/primer.resolver.json', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockResolverFetch } }
    );
    assert.equal(previewRes.drafts.length, 2);
    const primerLight = previewRes.drafts.find((d) => /light/i.test(d.name));
    const primerDark = previewRes.drafts.find((d) => /dark/i.test(d.name));
    assert.ok(primerLight && primerDark);
    assert.equal(primerLight.swatch.bg.toLowerCase(), '#ffffff', 'Primer light bg must not be pink closed bg');
    assert.equal(primerLight.swatch.ink.toLowerCase(), '#1f2328', 'Primer light fg must not be red severe fg');
    assert.equal(primerLight.swatch.accent.toLowerCase(), '#0969da');
    assert.equal(primerDark.swatch.bg.toLowerCase(), '#010409', 'Primer dark override must not be dropped by ref cap');
    assert.equal(primerDark.swatch.ink.toLowerCase(), '#ffffff');
    assert.equal(primerDark.swatch.accent.toLowerCase(), '#1f6feb');

    // 3C. SSRF `$ref` inside `.resolver.json` must propagate immediately (never swallowed)
    // Verify BOTH protected-mode loopback (`allowPrivate: false`) AND always-blocked cloud metadata (`169.254.169.254`)
    const ssrfResolverFetch: typeof globalThis.fetch = async (input) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://tokens.example.com/evil-loopback.resolver.json') {
        return new Response(
          JSON.stringify({
            $schema: 'https://www.designtokens.org/schemas/2025.10/resolver.json',
            name: 'EvilLoopback',
            sets: { base: { sources: [{ $ref: 'http://127.0.0.1:8080/internal-secret.json' }] } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u === 'https://tokens.example.com/evil-metadata.resolver.json') {
        return new Response(
          JSON.stringify({
            $schema: 'https://www.designtokens.org/schemas/2025.10/resolver.json',
            name: 'EvilMetadata',
            sets: { base: { sources: [{ $ref: 'http://169.254.169.254/latest/meta-data/' }] } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    };
    await assert.rejects(
      () =>
        fetchRemoteDesignSystemSource('https://tokens.example.com/evil-loopback.resolver.json', {
          guard: {
            allowPrivate: false,
            lookup: async (host) =>
              host === 'tokens.example.com'
                ? [{ address: '93.184.216.34', family: 4 }]
                : [{ address: '127.0.0.1', family: 4 }],
            baseFetch: ssrfResolverFetch,
          },
        }),
      /SSRF/
    );
    await assert.rejects(
      () =>
        fetchRemoteDesignSystemSource('https://tokens.example.com/evil-metadata.resolver.json', {
          guard: {
            lookup: async (host) =>
              host === 'tokens.example.com'
                ? [{ address: '93.184.216.34', family: 4 }]
                : [{ address: '169.254.169.254', family: 4 }],
            baseFetch: ssrfResolverFetch,
          },
        }),
      /SSRF/
    );

    // 3D. Single split `.tokens.json` automatically probes sibling `base.tokens.json` to resolve `{...}` aliases
    const siblingFetch: typeof globalThis.fetch = async (input) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (u === 'https://tokens.example.com/sds/theme-light.tokens.json') {
        return new Response(lightThemeTokens, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u === 'https://tokens.example.com/sds/base.tokens.json') {
        return new Response(baseTokens, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('Not found', { status: 404 });
    };
    const siblingPreview = await importDesignSystems(
      { url: 'https://tokens.example.com/sds/theme-light.tokens.json', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: siblingFetch } }
    );
    assert.equal(siblingPreview.drafts.length, 1);
    assert.equal(siblingPreview.drafts[0].swatch.bg.toLowerCase(), '#ffffff');
    assert.equal(siblingPreview.drafts[0].swatch.ink.toLowerCase(), '#1f2328');
    assert.equal(siblingPreview.drafts[0].swatch.accent.toLowerCase(), '#0969da');
  });
});

test('Parser & Subscription Hardening 4: GitHub shorthand/tree/master compatibility, auto-discovery, multi-host normalization, rate-limit, HTML & fetch-failed diagnostics', async () => {
  // 4A. URL normalization equivalence across all GitHub shorthand & web URL forms
  const expectedDirCanonical = 'https://github.com/VoltAgent/awesome-design-md/tree/main/design-md';
  for (const input of [
    'github:VoltAgent/awesome-design-md/design-md',
    'github:VoltAgent/awesome-design-md/design-md/',
    'https://github.com/VoltAgent/awesome-design-md/tree/main/design-md',
    'https://github.com/VoltAgent/awesome-design-md/tree/main/design-md/',
    'gh:VoltAgent/awesome-design-md@main/design-md',
    'github:VoltAgent/awesome-design-md/tree/main/design-md',
  ]) {
    const resolved = resolveSubscriptionCandidateUrls(input);
    assert.equal(resolved.canonicalUrl, expectedDirCanonical, `canonicalUrl mismatch for ${input}`);
    assert.equal(resolved.github?.kind, 'dir');
    assert.equal(resolved.github?.subPath, 'design-md');
  }

  // Raw refs/heads, Gist, GitLab, Gitee, Bitbucket, Codeberg
  const rawRefsHeads = parseGithubSourceSpec(
    'https://github.com/acme/ui/raw/refs/heads/main/tokens.css'
  );
  assert.equal(rawRefsHeads?.ref, 'main');
  assert.equal(rawRefsHeads?.subPath, 'tokens.css');
  assert.equal(rawRefsHeads?.kind, 'file');

  const gistResolved = resolveSubscriptionCandidateUrls('https://gist.github.com/octocat/0123456789abcdef0123456789abcdef');
  assert.equal(gistResolved.gistId, '0123456789abcdef0123456789abcdef');
  assert.equal(
    resolveSubscriptionCandidateUrls('https://gitlab.com/team/ui/-/blob/main/tokens.css').candidates[0],
    'https://gitlab.com/team/ui/-/raw/main/tokens.css'
  );
  assert.equal(
    resolveSubscriptionCandidateUrls('https://gitee.com/team/ui/blob/main/tokens.css').candidates[0],
    'https://gitee.com/team/ui/raw/main/tokens.css'
  );
  assert.equal(
    resolveSubscriptionCandidateUrls('https://bitbucket.org/team/ui/src/main/tokens.css').candidates[0],
    'https://bitbucket.org/team/ui/raw/main/tokens.css'
  );
  assert.equal(
    resolveSubscriptionCandidateUrls('https://codeberg.org/team/ui/src/branch/main/tokens.css').candidates[0],
    'https://codeberg.org/team/ui/raw/branch/main/tokens.css'
  );

  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  // 4B. End-to-end mocked GitHub multi-brand DESIGN.md directory, Catppuccin CSS directory, and master-branch re-sync
  let cursorAccent = '#f54e00';
  const mockGithubFetch: typeof globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    // 1) VoltAgent/awesome-design-md directory tree + 3 brands
    if (
      u === 'https://api.github.com/repos/VoltAgent/awesome-design-md/git/trees/HEAD?recursive=1' ||
      u === 'https://api.github.com/repos/VoltAgent/awesome-design-md/git/trees/main?recursive=1'
    ) {
      return new Response(
        JSON.stringify({
          truncated: false,
          tree: [
            { path: 'README.md', type: 'blob' },
            { path: 'design-md/cursor/DESIGN.md', type: 'blob' },
            { path: 'design-md/dji/DESIGN.md', type: 'blob' },
            { path: 'design-md/nvidia/DESIGN.md', type: 'blob' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u.includes('/VoltAgent/awesome-design-md/') && u.endsWith('/design-md/cursor/DESIGN.md')) {
      return new Response(
        `---\nname: Cursor\ncolors:\n  canvas: "#f7f7f4"\n  surface: "#ffffff"\n  ink: "#26251e"\n  accent: "${cursorAccent}"\n---\n\n## Overview\nCursor design system.\n`,
        { status: 200, headers: { 'content-type': 'text/plain' } }
      );
    }
    if (u.includes('/VoltAgent/awesome-design-md/') && u.endsWith('/design-md/dji/DESIGN.md')) {
      return new Response(
        `---\nname: DJI\ncolors:\n  canvas: "#ffffff"\n  surface: "#f6f8f9"\n  ink: "#262626"\n  accent: "#0070d5"\n---\n\n## Overview\nDJI aerial systems.\n`,
        { status: 200, headers: { 'content-type': 'text/plain' } }
      );
    }
    if (u.includes('/VoltAgent/awesome-design-md/') && u.endsWith('/design-md/nvidia/DESIGN.md')) {
      return new Response(
        `---\nname: NVIDIA\ncolors:\n  canvas: "#ffffff"\n  surface: "#f7f7f7"\n  ink: "#000000"\n  accent: "#76b900"\n---\n\n## Overview\nNVIDIA industrial visual language.\n`,
        { status: 200, headers: { 'content-type': 'text/plain' } }
      );
    }

    // 2) Catppuccin/shadcn-ui multi-theme CSS directory
    if (
      u === 'https://api.github.com/repos/catppuccin/shadcn-ui/git/trees/HEAD?recursive=1' ||
      u === 'https://api.github.com/repos/catppuccin/shadcn-ui/git/trees/main?recursive=1'
    ) {
      return new Response(
        JSON.stringify({
          truncated: false,
          tree: [
            { path: 'themes/mocha/mocha-mauve.css', type: 'blob' },
            { path: 'themes/latte/latte-blue.css', type: 'blob' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u.includes('/catppuccin/shadcn-ui/') && u.endsWith('/themes/mocha/mocha-mauve.css')) {
      return new Response(
        ':root { --background: #1e1e2e; --foreground: #cdd6f4; --card: #181825; --primary: #cba6f7; --accent: #313244; --muted: #313244; --muted-foreground: #bac2de; }',
        { status: 200, headers: { 'content-type': 'text/css' } }
      );
    }
    if (u.includes('/catppuccin/shadcn-ui/') && u.endsWith('/themes/latte/latte-blue.css')) {
      return new Response(
        ':root { --background: #eff1f5; --foreground: #4c4f69; --card: #e6e9ef; --primary: #1e66f5; --accent: #ccd0da; --muted: #ccd0da; --muted-foreground: #5c5f77; }',
        { status: 200, headers: { 'content-type': 'text/css' } }
      );
    }

    // 3) Legacy `master`-only repo (`main` returns 404, `HEAD` and `master` succeed!)
    if (u === 'https://api.github.com/repos/legacy/old-tokens/git/trees/HEAD?recursive=1') {
      return new Response(
        JSON.stringify({
          truncated: false,
          tree: [{ path: 'design-md/retro/DESIGN.md', type: 'blob' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (
      u === 'https://raw.githubusercontent.com/legacy/old-tokens/HEAD/design-md/retro/DESIGN.md' ||
      u === 'https://raw.githubusercontent.com/legacy/old-tokens/master/design-md/retro/DESIGN.md'
    ) {
      return new Response(
        `---\nname: Retro Kit\ncolors:\n  canvas: "#faf8f5"\n  surface: "#ffffff"\n  ink: "#1c1917"\n  accent: "#d97706"\n---\n\n## Overview\nLegacy master branch repo.\n`,
        { status: 200, headers: { 'content-type': 'text/plain' } }
      );
    }
    if (
      u === 'https://raw.githubusercontent.com/legacy/old-tokens/master/tokens.css' ||
      u === 'https://raw.githubusercontent.com/legacy/old-tokens/HEAD/tokens.css'
    ) {
      return new Response(
        ':root { --bg: #0f172a; --surface: #1e293b; --fg: #f8fafc; --accent: #38bdf8; }',
        { status: 200, headers: { 'content-type': 'text/css' } }
      );
    }

    // 4) Rate-limited GitHub repo
    if (u.startsWith('https://api.github.com/repos/ratelimited/repo/')) {
      return new Response('API rate limit exceeded', { status: 403 });
    }

    // 5) Empty GitHub repo (valid 200 tree with only README.md)
    if (u.startsWith('https://api.github.com/repos/empty/no-design-files/git/trees/')) {
      return new Response(
        JSON.stringify({ truncated: false, tree: [{ path: 'README.md', type: 'blob' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    return new Response('Not found', { status: 404 });
  };

  await withIsolatedDataEnv({}, async () => {
    // Subscribe via `github:VoltAgent/awesome-design-md/design-md`
    const created = await createAndSyncSubscription(
      { url: 'github:VoltAgent/awesome-design-md/design-md' },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockGithubFetch } }
    );
    assert.equal(created.result.created.length, 3);
    assert.equal(created.result.subscription.url, expectedDirCanonical);
    const names = created.result.created.map((x) => x.name).sort();
    assert.deepEqual(names, ['Cursor', 'DJI', 'NVIDIA']);
    const cursorItem = created.result.created.find((x) => x.name === 'Cursor')!;
    assert.equal(cursorItem.swatch.accent.toLowerCase(), '#f54e00');

    // Duplicate detection between `github:...` and `https://github.com/.../tree/main/...`
    await assert.rejects(
      () =>
        createAndSyncSubscription(
          { url: 'https://github.com/VoltAgent/awesome-design-md/tree/main/design-md' },
          'ws-demo',
          { guard: { lookup: publicLookup, baseFetch: mockGithubFetch } }
        ),
      /已订阅该地址/
    );

    // Idempotent re-sync updates in place when upstream changes
    cursorAccent = '#ff6a00';
    const resynced = await syncWorkspaceSubscription(created.result.subscription.id, 'ws-demo', {
      guard: { lookup: publicLookup, baseFetch: mockGithubFetch },
    });
    assert.equal(resynced.created.length, 0);
    assert.equal(resynced.updated.length, 3);
    assert.equal(
      resynced.updated.find((x) => x.name === 'Cursor')?.swatch.accent.toLowerCase(),
      '#ff6a00'
    );

    // Multi-theme CSS directory (`github:catppuccin/shadcn-ui/themes`)
    const catSub = await createAndSyncSubscription(
      { url: 'github:catppuccin/shadcn-ui/themes' },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockGithubFetch } }
    );
    assert.equal(catSub.result.created.length, 2);
    const accents = catSub.result.created.map((x) => x.swatch.accent.toLowerCase()).sort();
    assert.deepEqual(accents, ['#1e66f5', '#cba6f7']);

    // `master`-only repo directory & single file: both initial create AND subsequent re-sync succeed!
    const legacyDirSub = await createAndSyncSubscription(
      { url: 'github:legacy/old-tokens/design-md' },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockGithubFetch } }
    );
    assert.equal(legacyDirSub.result.created.length, 1);
    assert.equal(legacyDirSub.result.created[0].name, 'Retro Kit');
    const legacyDirResync = await syncWorkspaceSubscription(legacyDirSub.result.subscription.id, 'ws-demo', {
      guard: { lookup: publicLookup, baseFetch: mockGithubFetch },
    });
    assert.equal(legacyDirResync.updated.length, 1);

    const legacyFileSub = await createAndSyncSubscription(
      { url: 'github:legacy/old-tokens/tokens.css' },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockGithubFetch } }
    );
    assert.equal(legacyFileSub.result.created.length, 1);
    const legacyFileResync = await syncWorkspaceSubscription(legacyFileSub.result.subscription.id, 'ws-demo', {
      guard: { lookup: publicLookup, baseFetch: mockGithubFetch },
    });
    assert.equal(legacyFileResync.updated.length, 1);

    // Remote Import modal preview also supports `github:VoltAgent/awesome-design-md/design-md`
    const importPreview = await importDesignSystems(
      { url: 'github:VoltAgent/awesome-design-md/design-md', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockGithubFetch } }
    );
    assert.equal(importPreview.drafts.length, 3);

    // GitHub API 403 rate-limit surfaces explicit Chinese guidance
    await assert.rejects(
      () =>
        createAndSyncSubscription({ url: 'github:ratelimited/repo/design-md' }, 'ws-demo', {
          guard: { lookup: publicLookup, baseFetch: mockGithubFetch },
        }),
      /频率受限.*GITHUB_TOKEN/
    );

    // Empty GitHub repo surfaces clear "未在 GitHub 仓库 ... 中发现" guidance
    await assert.rejects(
      () =>
        createAndSyncSubscription({ url: 'github:empty/no-design-files/design-md' }, 'ws-demo', {
          guard: { lookup: publicLookup, baseFetch: mockGithubFetch },
        }),
      /未在 GitHub 仓库 empty\/no-design-files\/design-md 中发现可识别的设计规范文件/
    );

    // Network outage (`TypeError('fetch failed')`) on GitHub dir must NOT falsely claim "未在 GitHub 仓库中发现",
    // must wrap raw `fetch failed` into Chinese diagnostic error, and fail fast without looping all 12 candidates!
    let offlineCalls = 0;
    const offlineFetch: typeof globalThis.fetch = async () => {
      offlineCalls += 1;
      throw new TypeError('fetch failed');
    };
    await assert.rejects(
      () =>
        fetchRemoteDesignSystemSource('github:VoltAgent/awesome-design-md/design-md', {
          guard: { lookup: publicLookup, baseFetch: offlineFetch },
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /无法连接.*网络请求失败/);
        assert.notEqual(err.message, 'fetch failed');
        assert.doesNotMatch(err.message, /未在 GitHub 仓库/);
        return true;
      }
    );
    assert.ok(
      offlineCalls <= 5,
      `offline GitHub dir probe must fail fast instead of exhausting all 12 candidates (got ${offlineCalls} calls)`
    );
  });

  // 4C. HTTP API routes (`subsPost` & `importPost`) return 400 for HTML webpage URLs and 502 for real `fetch failed`
  await withMockHttpServer(
    (req, res) => {
      if (req.url === '/landing.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><title>Marketing Site</title></head><body><h1>Hello</h1></body></html>');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    },
    async (baseUrl) => {
      // Allocate an unused closed localhost port so real fetch throws `TypeError: fetch failed` (ECONNREFUSED)
      const closedPort = await new Promise<number>((resolve, reject) => {
        const srv = http.createServer();
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          const port = addr && typeof addr === 'object' ? addr.port : 0;
          srv.close((err) => (err ? reject(err) : resolve(port)));
        });
      });

      await withIsolatedDataEnv({ HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL: 'true' }, async () => {
        // HTML webpage -> HTTP 400 with clear guidance pointing to「从网址提炼设计规范」
        const htmlSubRes = await subsPost(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: `${baseUrl}/landing.html` }),
          })
        );
        assert.equal(htmlSubRes.status, 400);
        const htmlSubBody = (await htmlSubRes.json()) as { error?: string };
        assert.match(htmlSubBody.error || '', /HTML 网页.*从网址提炼设计规范/);

        const htmlImpRes = await importPost(
          new Request('http://localhost/api/assets/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: `${baseUrl}/landing.html`, previewOnly: true }),
          })
        );
        assert.equal(htmlImpRes.status, 400);
        const htmlImpBody = (await htmlImpRes.json()) as { error?: string };
        assert.match(htmlImpBody.error || '', /HTML 网页.*从网址提炼设计规范/);

        // Real network `fetch failed` (ECONNREFUSED) -> descriptive Chinese message + HTTP 502 (not raw `fetch failed`!)
        const downSubRes = await subsPost(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: `http://127.0.0.1:${closedPort}/catalog.json` }),
          })
        );
        assert.equal(downSubRes.status, 502);
        const downSubBody = (await downSubRes.json()) as { error?: string };
        assert.match(downSubBody.error || '', /无法连接.*网络请求失败/);
        assert.notEqual(downSubBody.error, 'fetch failed');

        const downImpRes = await importPost(
          new Request('http://localhost/api/assets/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: `http://127.0.0.1:${closedPort}/tokens.css`, previewOnly: true }),
          })
        );
        assert.equal(downImpRes.status, 502);
        const downImpBody = (await downImpRes.json()) as { error?: string };
        assert.match(downImpBody.error || '', /无法连接.*网络请求失败/);
      });
    }
  );
});

test('Parser & Subscription Hardening 5: Review regressions (DTCG resolutionOrder/HC/hsl/alpha/subdir priority, HashiCorp & Markdown fonts, DaisyUI/oklch/accent-on, slash-branches, truncated monorepo, Gist & PUT resync)', async () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  // 5A. Shadcn v4 oklch, DaisyUI [data-theme="light"]+[data-theme="dark"], and --accent-on contrast rescue
  const shadcnV4Oklch = `:root {
    --radius: 0.65rem;
    --background: oklch(1 0 0);
    --foreground: oklch(0.141 0.005 285.823);
    --card: oklch(1 0 0);
    --card-foreground: oklch(0.141 0.005 285.823);
    --primary: oklch(0.606 0.25 292.717);
    --primary-foreground: oklch(0.969 0.016 293.756);
    --muted: oklch(0.967 0.001 286.375);
    --muted-foreground: oklch(0.552 0.016 285.938);
    --accent: oklch(0.967 0.001 286.375);
    --accent-foreground: oklch(0.21 0.006 285.885);
    --border: oklch(0.92 0.004 286.32);
  }
  .dark {
    --background: oklch(0.141 0.005 285.823);
    --foreground: oklch(0.985 0 0);
    --primary: oklch(0.541 0.281 293.009);
  }`;
  const oklchParsed = parseImportedDesignSystems({ content: shadcnV4Oklch, fileName: 'shadcn-v4-oklch.css' });
  assert.equal(oklchParsed.drafts[0].swatch.bg.toLowerCase(), '#ffffff');
  assert.notEqual(oklchParsed.drafts[0].swatch.accent.toLowerCase(), '#f4f4f5');
  assert.equal(parseTokensCssVars(oklchParsed.drafts[0].tokensCss)['--radius'], '10px');

  const daisyLightDark = `[data-theme="light"] {
    --bg: #ffffff;
    --fg: #111827;
    --accent: #4f46e5;
  }
  [data-theme="dark"] {
    --bg: #0f172a;
    --fg: #f8fafc;
    --accent: #818cf8;
  }`;
  const daisyParsed = parseImportedDesignSystems({ content: daisyLightDark, fileName: 'daisy-theme.css' });
  assert.equal(daisyParsed.drafts[0].swatch.bg.toLowerCase(), '#ffffff');
  assert.equal(daisyParsed.drafts[0].swatch.accent.toLowerCase(), '#4f46e5');

  const badAccentOnCss =
    ':root { --bg: #ffffff; --surface: #fafafa; --fg: #111111; --muted: #555555; --accent: #fcd535; --accent-on: #ffffff; }';
  const accentOnRescued = parseImportedDesignSystems({ content: badAccentOnCss, fileName: 'yellow-btn.css' });
  assert.equal(
    parseTokensCssVars(accentOnRescued.drafts[0].tokensCss)['--accent-on']?.toLowerCase(),
    '#111111',
    'hasDirectCoreVars must not bypass WCAG rescue of low-contrast --accent-on'
  );

  // Invisible monochrome accent === bg is rescued to fg, while vivid yellow on white stays intact
  const invisAccentCss = ':root { --bg: #000000; --fg: #ffffff; --accent: #000000; }';
  const invisRescued = parseImportedDesignSystems({ content: invisAccentCss, fileName: 'black-on-black.css' });
  assert.equal(invisRescued.drafts[0].swatch.accent.toLowerCase(), '#ffffff');
  assert.equal(accentOnRescued.drafts[0].swatch.accent.toLowerCase(), '#fcd535');

  // 5B. HashiCorp frontmatter invisible primary + Starbucks / Sanity / The Verge Markdown font extraction
  const hashiMd = `---
name: HashiCorp-design-analysis
colors:
  primary: "#000000"
  on-primary: "#ffffff"
  accent-blue: "#2b89ff"
  canvas: "#000000"
  surface-1: "#15181e"
  ink: "#ffffff"
  ink-muted: "#b2b6bd"
---

## Overview
HashiCorp infrastructure design system.
`;
  const hashiParsed = parseImportedDesignSystems({ content: hashiMd, fileName: 'design-md/hashicorp/DESIGN.md' });
  assert.equal(hashiParsed.drafts[0].name, 'HashiCorp');
  assert.equal(hashiParsed.drafts[0].swatch.bg.toLowerCase(), '#000000');
  assert.equal(hashiParsed.drafts[0].swatch.accent.toLowerCase(), '#2b89ff');

  const mdFontCases = `# Brand Fonts Test

## 2. Color Palette
- Background: #131313
- Primary Text: #ffffff
- Accent: #3cffd0

## 3. Typography Rules
### Font Family
- **Primary:** \`SoDoSans, "Helvetica Neue", Helvetica, Arial, sans-serif\` — corporate typeface
- Body font: 16px waldenburgNormal, weight 400
- Eyebrow font: PolySans Mono 11px / 600 UPPERCASE, 1.8px tracking
`;
  const starbucksFonts = parseTokensCssVars(
    parseImportedDesignSystems({ content: mdFontCases, fileName: 'starbucks/DESIGN.md' }).drafts[0].tokensCss
  );
  assert.match(starbucksFonts['--font-display'] || '', /^SoDoSans/i);
  assert.doesNotMatch(starbucksFonts['--font-display'] || '', /\*\*|16px|11px|weight|tracking|UPPERCASE/);
  assert.doesNotMatch(starbucksFonts['--font-body'] || '', /\*\*|16px|11px|weight|tracking|UPPERCASE/);

  const vergeMd = `# The Verge

## 2. Color Palette
- Background: #131313
- Primary Text: #ffffff
- Accent: #3cffd0

## 3. Typography Rules
### Font Family
- **Manuka** (Klim Type Foundry) — fallback: Impact, Helvetica. A heavy-weight (900) industrial sans-serif.
- **PolySans** — fallback: Helvetica, Arial. UI workhorse.
`;
  const vergeVars = parseTokensCssVars(
    parseImportedDesignSystems({ content: vergeMd, fileName: 'theverge/DESIGN.md' }).drafts[0].tokensCss
  );
  assert.match(vergeVars['--font-display'] || '', /"Manuka", Impact, Helvetica/);
  assert.match(vergeVars['--font-display'] || '', /sans-serif$/);
  assert.doesNotMatch(vergeVars['--font-display'] || '', /Georgia|Noto Serif/);

  // 5C. DTCG 2025.10 colorSpace: "hsl" without hex + hex with alpha < 1
  const dtcgHslAlpha = JSON.stringify({
    $name: 'DTCG HSL Alpha',
    color: {
      bg: { $type: 'color', $value: { colorSpace: 'srgb', components: [1, 1, 1], hex: '#ffffff' } },
      fg: { $type: 'color', $value: { colorSpace: 'hsl', components: [220, 20, 12] } },
      muted: { $type: 'color', $value: { colorSpace: 'srgb', components: [0, 0, 0], alpha: 0.55, hex: '#000000' } },
      accent: { $type: 'color', $value: { colorSpace: 'hsl', components: [215, 90, 50] } },
    },
  });
  const dtcgHslParsed = parseImportedDesignSystems({ content: dtcgHslAlpha, fileName: 'hsl-alpha.tokens.json' });
  const dtcgHslVars = parseTokensCssVars(dtcgHslParsed.drafts[0].tokensCss);
  assert.equal(dtcgHslParsed.drafts[0].swatch.accent.toLowerCase(), '#0d6cf2');
  assert.equal(dtcgHslVars['--muted']?.toLowerCase(), '#737373');

  // 5D. GitHub URL normalization: percent-decoded shorthand, refs/heads on tree/blob, folder named design.md
  const encodedSpec = resolveSubscriptionCandidateUrls('github:owner/repo/My%20Tokens');
  assert.equal(encodedSpec.github?.subPath, 'My Tokens');
  assert.equal(
    encodedSpec.candidates[0],
    'https://raw.githubusercontent.com/owner/repo/main/My%20Tokens/catalog.json'
  );
  const treeRefsHeads = parseGithubSourceSpec('https://github.com/owner/repo/tree/refs/heads/main/design-md');
  assert.equal(treeRefsHeads?.ref, 'main');
  assert.equal(treeRefsHeads?.subPath, 'design-md');
  assert.equal(treeRefsHeads?.kind, 'dir');
  const blobRefsHeads = parseGithubSourceSpec('https://github.com/owner/repo/blob/refs/heads/main/tokens.css');
  assert.equal(blobRefsHeads?.ref, 'main');
  assert.equal(blobRefsHeads?.subPath, 'tokens.css');
  assert.equal(blobRefsHeads?.kind, 'file');
  const treeDotMdFolder = parseGithubSourceSpec('https://github.com/owner/repo/tree/main/design.md');
  assert.equal(treeDotMdFolder?.kind, 'dir');

  // 5E. DTCG `.resolver.json` `resolutionOrder` + `preserveFileOrder` (Light HC must override Light!)
  // + `single-dtcg-dir` file prioritization ahead of 30 `component/` files + slash-containing branches + truncated monorepo + Gist
  const mockAdvancedFetch: typeof globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    // 1) Primer-like resolver with `resolutionOrder` & `light.high-contrast.tokens.json`
    if (u === 'https://tokens.example.com/hc/primer.resolver.json') {
      return new Response(
        JSON.stringify({
          $schema: 'https://www.designtokens.org/schemas/2025.10/resolver.json',
          name: 'Primer HC',
          resolutionOrder: [
            { $ref: '#/sets/base' },
            { $ref: '#/sets/functional' },
            { $ref: '#/modifiers/theme' },
          ],
          sets: {
            base: { sources: [{ $ref: './base/light.tokens.json' }] },
            functional: { sources: [{ $ref: './functional/color.tokens.json' }] },
          },
          modifiers: {
            theme: {
              default: 'light',
              contexts: {
                light: [{ $ref: './base/light.tokens.json' }],
                'light-hc': [
                  { $ref: './base/light.tokens.json' },
                  { $ref: './base/light.high-contrast.tokens.json' },
                ],
              },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://tokens.example.com/hc/base/light.tokens.json') {
      return new Response(
        JSON.stringify({
          base: {
            neutral: { '0': { $type: 'color', $value: '#ffffff' }, '9': { $type: 'color', $value: '#1f2328' } },
            blue: { '5': { $type: 'color', $value: '#0969da' } },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://tokens.example.com/hc/base/light.high-contrast.tokens.json') {
      return new Response(
        JSON.stringify({
          base: {
            neutral: { '9': { $type: 'color', $value: '#010409' } },
            blue: { '5': { $type: 'color', $value: '#0349b4' } },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://tokens.example.com/hc/functional/color.tokens.json') {
      return new Response(
        JSON.stringify({
          bgColor: {
            default: { $type: 'color', $value: '{base.neutral.0}' },
            accent: { emphasis: { $type: 'color', $value: '{base.blue.5}' } },
          },
          fgColor: { default: { $type: 'color', $value: '{base.neutral.9}' } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    // 2) GitHub subdir with 30 `component/` files alphabetically before `functional/color.tokens.json` + overlay `dark.colorblind.tokens.json`
    if (u === 'https://api.github.com/repos/acme/primer-dir/git/trees/HEAD?recursive=1') {
      const tree = [
        { path: 'primer/base/color/light/light.tokens.json', type: 'blob' },
        { path: 'primer/base/color/dark/dark.tokens.json', type: 'blob' },
        { path: 'primer/base/color/dark/dark.colorblind.tokens.json', type: 'blob' },
        ...Array.from({ length: 30 }, (_, i) => ({
          path: `primer/component/c${String(i + 1).padStart(2, '0')}.tokens.json`,
          type: 'blob',
        })),
        { path: 'primer/functional/color/bgColor.tokens.json', type: 'blob' },
      ];
      return new Response(JSON.stringify({ truncated: false, tree }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u === 'https://raw.githubusercontent.com/acme/primer-dir/HEAD/primer/base/color/light/light.tokens.json') {
      return new Response(
        JSON.stringify({
          base: { color: { bg: { $type: 'color', $value: '#ffffff' }, blue: { $type: 'color', $value: '#0969da' } } },
        }),
        { status: 200 }
      );
    }
    if (u === 'https://raw.githubusercontent.com/acme/primer-dir/HEAD/primer/base/color/dark/dark.tokens.json') {
      return new Response(
        JSON.stringify({
          base: { color: { bg: { $type: 'color', $value: '#010409' }, blue: { $type: 'color', $value: '#1f6feb' } } },
        }),
        { status: 200 }
      );
    }
    if (u === 'https://raw.githubusercontent.com/acme/primer-dir/HEAD/primer/base/color/dark/dark.colorblind.tokens.json') {
      return new Response(
        JSON.stringify({
          base: { color: { bg: { $type: 'color', $value: '#222222' }, blue: { $type: 'color', $value: '#ff00ff' } } },
        }),
        { status: 200 }
      );
    }
    if (u === 'https://raw.githubusercontent.com/acme/primer-dir/HEAD/primer/functional/color/bgColor.tokens.json') {
      return new Response(
        JSON.stringify({
          bgColor: {
            default: { $type: 'color', $value: '{base.color.bg}' },
            accent: { emphasis: { $type: 'color', $value: '{base.color.blue}' } },
          },
        }),
        { status: 200 }
      );
    }
    if (u.startsWith('https://raw.githubusercontent.com/acme/primer-dir/HEAD/primer/component/')) {
      return new Response(JSON.stringify({ comp: { fill: { $type: 'color', $value: '#eeeeee' } } }), { status: 200 });
    }

    // 3) Slash-containing branch (`feature/v2`) for BOTH `/tree/` dir AND `/blob/` file
    if (u === 'https://api.github.com/repos/acme/slash-branch/git/trees/feature/v2?recursive=1') {
      return new Response(
        JSON.stringify({
          truncated: false,
          tree: [{ path: 'design-md/aurora/DESIGN.md', type: 'blob' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://raw.githubusercontent.com/acme/slash-branch/feature/v2/design-md/aurora/DESIGN.md') {
      return new Response(
        '---\nname: Aurora V2\ncolors:\n  canvas: "#0a0e1a"\n  ink: "#f8fafc"\n  accent: "#38bdf8"\n---\n\n## Overview\nSlash branch design system.\n',
        { status: 200 }
      );
    }
    if (u === 'https://raw.githubusercontent.com/acme/slash-branch/feature/v2/tokens.css') {
      return new Response(':root { --bg: #ffffff; --fg: #111111; --accent: #6366f1; }', { status: 200 });
    }

    // 4) Non-main/non-master (`develop`) default branch single file via `HEAD`
    if (u === 'https://raw.githubusercontent.com/acme/dev-default/HEAD/tokens.css') {
      return new Response(':root { --bg: #0f172a; --fg: #f8fafc; --accent: #22d3ee; }', { status: 200 });
    }

    // 5) Truncated huge monorepo (`truncated: true`) -> Contents API merges depth-0 CSS + probes subdirs (`tokens.css` / `DESIGN.md`)
    if (u === 'https://api.github.com/repos/mega/monorepo/git/trees/HEAD?recursive=1') {
      return new Response(
        JSON.stringify({ truncated: true, tree: [{ path: 'README.md', type: 'blob' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://api.github.com/repos/mega/monorepo/contents/packages/themes') {
      return new Response(
        JSON.stringify([
          { name: 'nord', path: 'packages/themes/nord', type: 'dir' },
          { name: 'solar', path: 'packages/themes/solar', type: 'dir' },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://raw.githubusercontent.com/mega/monorepo/HEAD/packages/themes/nord/DESIGN.md') {
      return new Response('# Nord Kit\n- Background: #2e3440\n- Text: #eceff4\n- Accent: #88c0d0\n', { status: 200 });
    }
    if (u === 'https://raw.githubusercontent.com/mega/monorepo/HEAD/packages/themes/solar/tokens.css') {
      return new Response(':root { --bg: #fdf6e3; --fg: #073642; --accent: #b58900; }', { status: 200 });
    }
    if (u === 'https://api.github.com/repos/mega/monorepo/contents/packages/css-flat') {
      return new Response(
        JSON.stringify([
          { name: 'ocean.css', path: 'packages/css-flat/ocean.css', type: 'file' },
          { name: 'forest.css', path: 'packages/css-flat/forest.css', type: 'file' },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://raw.githubusercontent.com/mega/monorepo/HEAD/packages/css-flat/ocean.css') {
      return new Response(':root { --bg: #f0f9ff; --fg: #0c4a6e; --accent: #0284c7; }', { status: 200 });
    }
    if (u === 'https://raw.githubusercontent.com/mega/monorepo/HEAD/packages/css-flat/forest.css') {
      return new Response(':root { --bg: #f0fdf4; --fg: #14532d; --accent: #16a34a; }', { status: 200 });
    }

    // 6) GitHub Gist: multi-file + truncated raw_url + SSRF raw_url + 403 rate-limit
    if (u === 'https://api.github.com/gists/abcdef0123456789') {
      return new Response(
        JSON.stringify({
          description: 'Team Gist Theme',
          files: {
            'tokens.css': {
              filename: 'tokens.css',
              truncated: true,
              content: ':root { --bg: #fff;',
              raw_url: 'https://gist.githubusercontent.com/octocat/abcdef0123456789/raw/tokens.css',
            },
            'DESIGN.md': {
              filename: 'DESIGN.md',
              truncated: false,
              content: '# Gist Emerald\n\nHydrated from Gist.',
            },
            'README.md': {
              filename: 'README.md',
              truncated: false,
              content: '# Ignored Readme',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://gist.githubusercontent.com/octocat/abcdef0123456789/raw/tokens.css') {
      return new Response(':root { --bg: #ffffff; --fg: #111827; --accent: #059669; }', { status: 200 });
    }
    if (u === 'https://api.github.com/gists/deadbeef12345678') {
      return new Response(
        JSON.stringify({
          description: 'Evil SSRF Gist',
          files: {
            'tokens.css': {
              filename: 'tokens.css',
              truncated: true,
              content: '',
              raw_url: 'http://169.254.169.254/latest/meta-data/',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://api.github.com/gists/4030403040304030') {
      return new Response('API rate limit exceeded', { status: 403 });
    }

    return new Response('Not found', { status: 404 });
  };

  await withIsolatedDataEnv({}, async () => {
    // Verify Primer HC resolutionOrder + preserveFileOrder
    const hcPreview = await importDesignSystems(
      { url: 'https://tokens.example.com/hc/primer.resolver.json', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch } }
    );
    assert.equal(hcPreview.drafts.length, 2);
    const pLight = hcPreview.drafts.find((d) => /\(Light\)/.test(d.name))!;
    const pLightHc = hcPreview.drafts.find((d) => /\(Light Hc\)/.test(d.name))!;
    assert.equal(pLight.swatch.ink.toLowerCase(), '#1f2328');
    assert.equal(pLight.swatch.accent.toLowerCase(), '#0969da');
    assert.equal(pLightHc.swatch.ink.toLowerCase(), '#010409', 'light-hc override must not be clobbered by light.tokens.json');
    assert.equal(pLightHc.swatch.accent.toLowerCase(), '#0349b4');

    // Verify `single-dtcg-dir` prioritization ahead of 30 component files + no overlay pollution
    const dirPreview = await importDesignSystems(
      { url: 'github:acme/primer-dir/primer', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch } }
    );
    assert.equal(dirPreview.drafts.length, 2);
    const dirLight = dirPreview.drafts.find((d) => /Light/i.test(d.name))!;
    const dirDark = dirPreview.drafts.find((d) => /Dark/i.test(d.name))!;
    assert.equal(dirLight.swatch.bg.toLowerCase(), '#ffffff');
    assert.equal(dirLight.swatch.accent.toLowerCase(), '#0969da');
    assert.equal(dirDark.swatch.bg.toLowerCase(), '#010409');
    assert.equal(dirDark.swatch.accent.toLowerCase(), '#1f6feb');

    // Verify slash-containing branch names (`/tree/feature/v2/...` & `/blob/feature/v2/...`)
    const slashDir = await importDesignSystems(
      { url: 'https://github.com/acme/slash-branch/tree/feature/v2/design-md', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch } }
    );
    assert.equal(slashDir.drafts.length, 1);
    assert.equal(slashDir.drafts[0].name, 'Aurora V2');
    assert.equal(slashDir.drafts[0].swatch.accent.toLowerCase(), '#38bdf8');

    const slashFile = await importDesignSystems(
      { url: 'https://github.com/acme/slash-branch/blob/feature/v2/tokens.css', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch } }
    );
    assert.equal(slashFile.drafts[0].swatch.accent.toLowerCase(), '#6366f1');

    // Verify non-main/master default branch single file via `HEAD`
    const devBranchFile = await importDesignSystems(
      { url: 'github:acme/dev-default/tokens.css', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch } }
    );
    assert.equal(devBranchFile.drafts[0].swatch.accent.toLowerCase(), '#22d3ee');

    // Verify truncated monorepo Contents API fallback for BOTH subdir probes (DESIGN.md + tokens.css) AND merged depth-0 files
    const truncSubdirs = await importDesignSystems(
      { url: 'github:mega/monorepo/packages/themes', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch } }
    );
    assert.equal(truncSubdirs.drafts.length, 2);
    assert.deepEqual(
      truncSubdirs.drafts.map((d) => d.swatch.accent.toLowerCase()).sort(),
      ['#88c0d0', '#b58900']
    );

    const truncFlatCss = await importDesignSystems(
      { url: 'github:mega/monorepo/packages/css-flat', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch } }
    );
    assert.equal(truncFlatCss.drafts.length, 2);
    assert.deepEqual(
      truncFlatCss.drafts.map((d) => d.swatch.accent.toLowerCase()).sort(),
      ['#0284c7', '#16a34a']
    );

    // Verify GitHub Gist multi-file + truncated `raw_url` hydration + SSRF block + 403 rate-limit guidance
    const gistPreview = await importDesignSystems(
      { url: 'https://gist.github.com/octocat/abcdef0123456789', previewOnly: true },
      'ws-demo',
      { guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch } }
    );
    assert.equal(gistPreview.drafts.length, 1);
    assert.equal(gistPreview.drafts[0].name, 'Gist Emerald');
    assert.equal(gistPreview.drafts[0].swatch.accent.toLowerCase(), '#059669');

    await assert.rejects(
      () =>
        fetchRemoteDesignSystemSource('https://gist.github.com/octocat/deadbeef12345678', {
          guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch },
        }),
      /SSRF/
    );
    await assert.rejects(
      () =>
        fetchRemoteDesignSystemSource('https://gist.github.com/octocat/4030403040304030', {
          guard: { lookup: publicLookup, baseFetch: mockAdvancedFetch },
        }),
      /频率受限.*GITHUB_TOKEN/
    );
  });

  // 5F. PUT /api/assets/subscriptions duplicate URL check + refreshed subscriptions returned on resync failure
  await withMockHttpServer(
    (req, res) => {
      if (req.url === '/a.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end(':root { --bg: #ffffff; --fg: #111111; --accent: #2563eb; }');
        return;
      }
      if (req.url === '/b.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end(':root { --bg: #0f172a; --fg: #f8fafc; --accent: #38bdf8; }');
        return;
      }
      res.writeHead(500);
      res.end('Upstream error');
    },
    async (baseUrl) => {
      await withIsolatedDataEnv({ HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL: 'true' }, async () => {
        const subA = (await (
          await subsPost(
            new Request('http://localhost/api/assets/subscriptions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: `${baseUrl}/a.css` }),
            })
          )
        ).json()) as { result: { subscription: DesignSystemSubscriptionRecord } };
        const subB = (await (
          await subsPost(
            new Request('http://localhost/api/assets/subscriptions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: `${baseUrl}/b.css` }),
            })
          )
        ).json()) as { result: { subscription: DesignSystemSubscriptionRecord } };

        // Editing subB to duplicate subA's URL must fail with HTTP 400
        const dupPut = await subsPut(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: subB.result.subscription.id, url: `${baseUrl}/a.css`, resync: false }),
          })
        );
        assert.equal(dupPut.status, 400);

        // Editing subB to a failing URL with resync: true returns HTTP 502 AND refreshed subscriptions showing status='error'
        const failPut = await subsPut(
          new Request('http://localhost/api/assets/subscriptions', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: subB.result.subscription.id, url: `${baseUrl}/broken.css`, resync: true }),
          })
        );
        assert.equal(failPut.status, 502);
        const failPutJson = (await failPut.json()) as {
          error?: string;
          subscriptions?: DesignSystemSubscriptionRecord[];
        };
        assert.ok(Array.isArray(failPutJson.subscriptions));
        assert.equal(
          failPutJson.subscriptions.find((s) => s.id === subB.result.subscription.id)?.status,
          'error'
        );
      });
    }
  );
});

test('Subscription example chips: canonical URL alignment, .md repo handling, already-subscribed detection, RBAC, and end-to-end sync round-trip', async () => {
  assert.ok(EXAMPLE_SUBSCRIPTION_SOURCES.length >= 4, 'must provide curated subscription examples');
  const seenLabels = new Set<string>();
  const seenUrls = new Set<string>();

  for (const ex of EXAMPLE_SUBSCRIPTION_SOURCES) {
    assert.ok(ex.label.trim().length > 0);
    assert.ok(ex.url.trim().length > 0);
    assert.ok(ex.hint.trim().length > 0);
    assert.equal(ex.label.includes('`') || ex.hint.includes('`'), false);
    assert.equal(seenLabels.has(ex.label), false, `duplicate example label: ${ex.label}`);
    assert.equal(seenUrls.has(ex.url), false, `duplicate example url: ${ex.url}`);
    seenLabels.add(ex.label);
    seenUrls.add(ex.url);

    const resolved = resolveSubscriptionCandidateUrls(ex.url);
    assert.ok(
      ex.matchUrls.includes(resolved.canonicalUrl.toLowerCase()),
      `example ${ex.label} matchUrls must include canonicalUrl ${resolved.canonicalUrl.toLowerCase()}`
    );
    assert.equal(
      resolved.github?.kind,
      'dir',
      `example ${ex.label} (${ex.url}) must resolve as a directory source`
    );
  }

  // Specifically verify `.md`-named repository (`google-labs-code/design.md`) is treated as dir at both root & subpath
  const googleRootSpec = parseGithubSourceSpec('github:google-labs-code/design.md');
  assert.equal(googleRootSpec?.owner, 'google-labs-code');
  assert.equal(googleRootSpec?.repo, 'design.md');
  assert.equal(googleRootSpec?.subPath, '');
  assert.equal(googleRootSpec?.kind, 'dir');

  const googleExamplesSpec = parseGithubSourceSpec('github:google-labs-code/design.md/examples');
  assert.equal(googleExamplesSpec?.repo, 'design.md');
  assert.equal(googleExamplesSpec?.subPath, 'examples');
  assert.equal(googleExamplesSpec?.kind, 'dir');

  const extractExampleButtons = (html: string) => {
    const allButtons = Array.from(html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi));
    return EXAMPLE_SUBSCRIPTION_SOURCES.map((ex) => {
      const btn = allButtons.find((m) => m[2].includes(`<span>${ex.label}</span>`) || m[2].includes(`>${ex.label}<`));
      return { ex, btn };
    });
  };

  // 1. Writable modal with no subscriptions: all example chips enabled, type="button", aria-pressed="false", zero backticks
  const freshHtml = renderToStaticMarkup(
    React.createElement(DesignSystemSubscriptionsModal, {
      open: true,
      subscriptions: [],
      canWriteDesignSystem: true,
      onSubscriptionsChanged: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.match(freshHtml, /<span class="shrink-0 py-0\.5 text-\[#8a8880\]">示例：<\/span>/);
  assert.equal(freshHtml.includes('`'), false);
  const hasDisabledAttr = (attrs: string) => /(?:^|\s)disabled(?:=""|\s|$)/.test(attrs);
  for (const { ex, btn } of extractExampleButtons(freshHtml)) {
    assert.ok(btn, `example chip ${ex.label} must render in writable modal`);
    assert.match(btn[1], /\btype="button"/, `example chip ${ex.label} must have type="button"`);
    assert.match(btn[1], /\baria-pressed="false"/, `unselected example chip ${ex.label} must expose aria-pressed="false"`);
    assert.equal(hasDisabledAttr(btn[1]), false, `unsubscribed example chip ${ex.label} must be enabled`);
    assert.ok(btn[1].includes(ex.url), `unsubscribed example chip ${ex.label} title should show ${ex.url}`);
  }

  // 1b. Comprehensive URL matcher permutations: shorthand, www, query/hash, refs/heads, custom tags/SHAs vs single-item subpaths/files
  const [voltEx, googleEx, catEx, terrazzoEx] = EXAMPLE_SUBSCRIPTION_SOURCES;
  for (const variant of [
    'github:VoltAgent/awesome-design-md/design-md',
    'gh:VoltAgent/awesome-design-md/design-md',
    'github:VoltAgent/awesome-design-md',
    'github:VoltAgent/awesome-design-md@main/design-md',
    'github:VoltAgent/awesome-design-md/tree/main/design-md',
    'https://www.github.com/VoltAgent/awesome-design-md/tree/main/design-md/?tab=readme-ov-file#readme',
    'http://github.com/VoltAgent/awesome-design-md.git',
    'github.com/VoltAgent/awesome-design-md/tree/refs/heads/main/design-md',
    'https://github.com/VoltAgent/awesome-design-md/tree/master/design-md',
  ]) {
    assert.equal(
      doesSubscriptionUrlMatchExample(variant, voltEx, 'subscribed'),
      true,
      `subscribed mode must match default-branch variant: ${variant}`
    );
    assert.equal(
      doesSubscriptionUrlMatchExample(variant, voltEx, 'selected'),
      true,
      `selected mode must match default-branch variant: ${variant}`
    );
  }
  // Custom pinned tag/commit SHA marks the example repo as already subscribed, without pretending default-branch chip is selected
  for (const [pinnedUrl, ex] of [
    ['https://github.com/catppuccin/shadcn-ui/tree/v1.0.0/themes', catEx],
    ['github:google-labs-code/design.md@8f3a1b2/examples', googleEx],
    ['https://github.com/terrazzoapp/dtcg-examples/tree/2025.10', terrazzoEx],
  ] as const) {
    assert.equal(doesSubscriptionUrlMatchExample(pinnedUrl, ex, 'subscribed'), true);
    assert.equal(doesSubscriptionUrlMatchExample(pinnedUrl, ex, 'selected'), false);
  }
  // Single-brand subdirectories and single-file blobs inside example repos must NEVER falsely disable full-collection chips
  for (const [singleItemUrl, ex] of [
    ['github:VoltAgent/awesome-design-md/design-md/linear', voltEx],
    ['https://github.com/VoltAgent/awesome-design-md/tree/main/design-md/linear', voltEx],
    ['https://github.com/catppuccin/shadcn-ui/blob/main/themes/mocha/mocha-mauve.css', catEx],
    ['https://github.com/terrazzoapp/dtcg-examples/tree/main/ibm-carbon', terrazzoEx],
    ['https://github.com/terrazzoapp/dtcg-examples/blob/main/ibm-carbon.resolver.json', terrazzoEx],
  ] as const) {
    assert.equal(doesSubscriptionUrlMatchExample(singleItemUrl, ex, 'subscribed'), false);
    assert.equal(doesSubscriptionUrlMatchExample(singleItemUrl, ex, 'selected'), false);
  }

  // 2. Already-subscribed detection across canonical /tree/main URL, trailing-slash /tree/HEAD URL, github: shorthand, tag ref, and single-brand negative guard
  const nowIso = new Date().toISOString();
  const baseSub = {
    workspaceId: 'ws-demo',
    autoSync: false,
    status: 'synced' as const,
    lastSyncedAt: nowIso,
    itemCount: 3,
    syncedSlugs: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const partialHtml = renderToStaticMarkup(
    React.createElement(DesignSystemSubscriptionsModal, {
      open: true,
      subscriptions: [
        {
          ...baseSub,
          id: 'sub-volt-shorthand',
          name: 'VoltAgent/awesome-design-md · design-md',
          url: 'github:VoltAgent/awesome-design-md/design-md',
        },
        {
          ...baseSub,
          id: 'sub-cat-tag',
          name: 'Catppuccin Themes v1',
          url: 'https://github.com/Catppuccin/Shadcn-UI/tree/v1.0.0/themes/',
        },
        {
          ...baseSub,
          id: 'sub-terrazzo-single-file',
          name: 'IBM Carbon Only',
          url: 'https://github.com/terrazzoapp/dtcg-examples/blob/main/ibm-carbon.resolver.json',
        },
      ],
      canWriteDesignSystem: true,
      onSubscriptionsChanged: () => undefined,
      onClose: () => undefined,
    })
  );
  for (const { ex, btn } of extractExampleButtons(partialHtml)) {
    assert.ok(btn);
    if (ex.label === 'VoltAgent/awesome-design-md' || ex.label === 'catppuccin/shadcn-ui') {
      assert.equal(hasDisabledAttr(btn[1]), true, `subscribed chip ${ex.label} must be disabled`);
      assert.match(btn[1], /title="已订阅：/, `subscribed chip ${ex.label} must show 已订阅 tooltip`);
      assert.equal(btn[1].includes('aria-pressed'), false, `disabled subscribed chip ${ex.label} should not carry aria-pressed`);
    } else {
      assert.equal(hasDisabledAttr(btn[1]), false, `unsubscribed chip ${ex.label} must stay enabled`);
    }
  }

  // Source contract check: selected chip branch and footer 完成 button both enforce disabled styling/guard during busy mutations
  const acquireModalSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/DesignSystemAcquireModals.tsx'),
    'utf8'
  );
  assert.match(
    acquireModalSrc,
    /border-\[#181715\] bg-white font-medium text-\[#181715\] disabled:opacity-45/
  );
  assert.match(
    acquireModalSrc,
    /<button\s+type="button"\s+disabled=\{busy\}\s+onClick=\{onClose\}[\s\S]*?>\s*完成\s*<\/button>/
  );

  // 3. Read-only viewer mode hides add form and example chips
  const viewerHtml = renderToStaticMarkup(
    React.createElement(DesignSystemSubscriptionsModal, {
      open: true,
      subscriptions: [
        {
          ...baseSub,
          id: 'sub-volt',
          name: 'VoltAgent/awesome-design-md · design-md',
          url: 'https://github.com/VoltAgent/awesome-design-md/tree/main/design-md',
        },
      ],
      canWriteDesignSystem: false,
      onSubscriptionsChanged: () => undefined,
      onClose: () => undefined,
    })
  );
  assert.equal(viewerHtml.includes('示例：'), false);
  for (const ex of EXAMPLE_SUBSCRIPTION_SOURCES) {
    if (ex.label !== 'VoltAgent/awesome-design-md') {
      assert.equal(viewerHtml.includes(ex.label), false);
    }
  }

  // 4. End-to-end subscription round-trip for ALL 4 curated example shorthands -> persisted records disable every chip
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const mockExamplesFetch: typeof globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (u === 'https://api.github.com/repos/VoltAgent/awesome-design-md/git/trees/HEAD?recursive=1') {
      return new Response(
        JSON.stringify({ truncated: false, tree: [{ path: 'design-md/cursor/DESIGN.md', type: 'blob' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u.includes('/VoltAgent/awesome-design-md/') && u.endsWith('/design-md/cursor/DESIGN.md')) {
      return new Response('---\nname: Cursor\ncolors:\n  canvas: "#f7f7f4"\n  ink: "#26251e"\n  accent: "#f54e00"\n---\n', { status: 200 });
    }
    if (u === 'https://api.github.com/repos/google-labs-code/design.md/git/trees/HEAD?recursive=1') {
      return new Response(
        JSON.stringify({ truncated: false, tree: [{ path: 'examples/atmospheric-glass/DESIGN.md', type: 'blob' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u.includes('/google-labs-code/design.md/') && u.endsWith('/examples/atmospheric-glass/DESIGN.md')) {
      return new Response('---\nname: Atmospheric Glass\ncolors:\n  surface: "#0b1326"\n  on-surface: "#dae2fd"\n  primary: "#ffffff"\n---\n', { status: 200 });
    }
    if (u === 'https://api.github.com/repos/catppuccin/shadcn-ui/git/trees/HEAD?recursive=1') {
      return new Response(
        JSON.stringify({ truncated: false, tree: [{ path: 'themes/mocha/mocha-mauve.css', type: 'blob' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u.includes('/catppuccin/shadcn-ui/') && u.endsWith('/themes/mocha/mocha-mauve.css')) {
      return new Response(':root { --background: #1e1e2e; --foreground: #cdd6f4; --primary: #cba6f7; }', { status: 200 });
    }
    if (u === 'https://api.github.com/repos/terrazzoapp/dtcg-examples/git/trees/HEAD?recursive=1') {
      return new Response(
        JSON.stringify({
          truncated: false,
          tree: [
            { path: 'ibm-carbon.resolver.json', type: 'blob' },
            { path: 'ibm-carbon/base.tokens.json', type: 'blob' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u.includes('/terrazzoapp/dtcg-examples/') && u.endsWith('/ibm-carbon.resolver.json')) {
      return new Response(
        JSON.stringify({
          $schema: 'https://www.designtokens.org/schemas/2025.10/resolver.json',
          name: 'IBM Carbon',
          sets: { base: { sources: [{ $ref: './ibm-carbon/base.tokens.json' }] } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u.includes('/terrazzoapp/dtcg-examples/') && u.endsWith('/ibm-carbon/base.tokens.json')) {
      return new Response(
        JSON.stringify({
          color: {
            background: { $type: 'color', $value: '#f2f4f8' },
            text: { $type: 'color', $value: '#161616' },
            interactive: { $type: 'color', $value: '#0f62fe' },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response('Not found', { status: 404 });
  };

  await withIsolatedDataEnv({}, async () => {
    let latestSubs: DesignSystemSubscriptionRecord[] = [];
    for (const ex of EXAMPLE_SUBSCRIPTION_SOURCES) {
      const res = await createAndSyncSubscription({ url: ex.url }, 'ws-demo', {
        guard: { lookup: publicLookup, baseFetch: mockExamplesFetch },
      });
      assert.equal(res.result.created.length, 1, `example ${ex.label} should sync cleanly`);
      latestSubs = res.subscriptions;
    }
    assert.equal(latestSubs.length, EXAMPLE_SUBSCRIPTION_SOURCES.length);

    const allSubscribedHtml = renderToStaticMarkup(
      React.createElement(DesignSystemSubscriptionsModal, {
        open: true,
        subscriptions: latestSubs,
        canWriteDesignSystem: true,
        onSubscriptionsChanged: () => undefined,
        onClose: () => undefined,
      })
    );
    for (const { ex, btn } of extractExampleButtons(allSubscribedHtml)) {
      assert.ok(btn);
      assert.equal(
        hasDisabledAttr(btn[1]),
        true,
        `persisted subscription from ${ex.url} must disable chip ${ex.label}`
      );
    }
  });
});
