import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  addWorkspaceMemberByEmail,
  authenticatePersonalAccessToken,
  cascadeCleanupWorkspaceData,
  closePgDb,
  createNewProject,
  createPersonalAccessToken,
  createWorkspaceForUser,
  flushPendingProjectStoreWrites,
  getProjectById,
  listPersonalAccessTokens,
  registerUser,
  removeWorkspaceMember,
  revokePersonalAccessToken,
  saveProject,
  switchUserWorkspace,
} from '../packages/db/src/index';
import {
  indexHtmlSourceOdElements,
  locateOdIdInHtmlSource,
  resolveEnclosingOdIdAtOffset,
  stampSourceIds,
} from '../packages/open-design-kit/src/edit-mode/index';
import {
  evaluateStageWorkflow,
  registerEnglishExactCatalog,
  ZH_TO_EN_EXACT,
} from '../packages/shared/src/index';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import { verifySameOriginWriteRequest } from '../apps/web/src/lib/requestOrigin';
import {
  buildInteractiveNextJsScreen,
  buildInteractiveVue3Sfc,
} from '../apps/web/src/lib/interactiveCodeExporter';
import { GET as mcpGet, POST as mcpPost } from '../apps/web/app/api/mcp/route';
import { GET as projectExportGet } from '../apps/web/app/api/projects/[id]/export/route';
import { POST as aiTranspilePost } from '../apps/web/app/api/projects/[id]/export/ai-transpile/route';
import {
  GET as patsGet,
  POST as patsPost,
} from '../apps/web/app/api/settings/pats/route';
import { DELETE as patByIdDelete } from '../apps/web/app/api/settings/pats/[id]/route';
import { ShareHandoffModal } from '../apps/web/src/components/StudioModals';
import { AccountWorkspacePanel } from '../apps/web/src/components/od/AccountWorkspacePanel';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace';

const ROOT = path.resolve(process.cwd());
const CJK_RE = /[\u4e00-\u9fff]/;

registerEnglishExactCatalog(ZH_TO_EN_EXACT);

function assertZeroCjk(label: string, htmlOrText: string): void {
  const cleaned = htmlOrText
    .replace(
      /<button[^>]*data-hidesign-lang-switcher="true"[\s\S]*?<\/button>/g,
      '<button data-hidesign-lang-switcher="true"></button>'
    )
    .replace(/\ssrcDoc="[^"]*"/gi, '')
    .replace(/<textarea[^>]*data-i18n-raw="true"[\s\S]*?<\/textarea>/gi, '');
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
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p1b3-'));
  const saved = new Map<string, string | undefined>();
  const allKeys = new Set([
    'HIDESIGN_DATA_DIR',
    'DATABASE_URL',
    'HIDESIGN_AUTH_MODE',
    'HIDESIGN_ALLOW_SIGNUP',
    'HIDESIGN_ENCRYPTION_KEY',
    'HIDESIGN_MAX_PATS_PER_USER',
    ...Object.keys(overrides),
  ]);
  for (const k of allKeys) saved.set(k, process.env[k]);

  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  try {
    await closePgDb();
    await fn(tmpDir);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    await closePgDb();
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function parseZipEntries(bytes: Uint8Array): Map<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const out = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const method = view.getUint16(offset + 8, true);
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    const payload = bytes.subarray(dataStart, dataStart + compSize);
    const raw =
      method === 8 ? new Uint8Array(inflateRawSync(Buffer.from(payload))) : payload;
    out.set(name, decoder.decode(raw));
    offset = dataStart + compSize;
  }
  return out;
}

function findPostgresBinaries(): { initdb: string; pgCtl: string } | null {
  const candidates = [
    '/opt/homebrew/opt/postgresql@16/bin',
    '/opt/homebrew/opt/postgresql@17/bin',
    '/opt/homebrew/opt/postgresql@15/bin',
    '/usr/local/opt/postgresql@16/bin',
    '/usr/lib/postgresql/16/bin',
  ];
  for (const dir of candidates) {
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
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

const RICH_INTERACTIVE_HTML = `<!doctype html>
<html lang="en">
<head>
  <title>Workspace Billing</title>
  <style>.plan-grid { display: grid; gap: 16px; }</style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <a href="index.html" class="logo">Acme Cloud</a>
      <a href="invoices.html">View Invoices</a>
      <button type="button" data-modal-open="upgrade-modal">Upgrade Plan</button>
    </header>

    <aside class="sidebar">
      <nav><a href="invoices.html">Billing History</a></nav>
    </aside>

    <main>
      <div role="tablist">
        <button type="button" role="tab" data-tab="overview" aria-selected="true">Overview</button>
        <button type="button" role="tab" data-tab="usage" aria-selected="false">Usage</button>
      </div>

      <section data-tab-panel="overview">
        <div data-state-view="populated">
          <input name="searchFilter" placeholder="Filter seats..." value="engineering" />
          <input type="checkbox" name="annualToggle" checked />
          <button type="button" aria-pressed="false" data-toggle="compactRows">Compact View</button>
          <button type="button" data-nav-target="invoices.html">Open Invoice Table</button>
        </div>
        <div data-state-view="empty"><p>No active seats yet.</p></div>
        <div data-state-view="loading"><p>Loading seats...</p></div>
        <div data-state-view="error"><p>Failed to load billing summary.</p></div>
      </section>

      <section data-tab-panel="usage">
        <p>Token consumption metrics</p>
      </section>

      <section data-component="EnterpriseCallout">
        <h3>Dedicated VPC Cluster</h3>
        <p>Custom SLA &amp; SSO included.</p>
      </section>
    </main>

    <dialog id="upgrade-modal" data-modal="upgrade-modal">
      <div class="modal-box">
        <h2>Confirm Pro Upgrade</h2>
        <button type="button" data-modal-close>Cancel</button>
      </div>
    </dialog>
  </div>
  <script>
    const seats = HiDesignStore.get('seatCount', 12);
    HiDesignStore.set('planTier', 'pro');
  </script>
</body>
</html>`;

test('Interactive Next.js 15 App Router & Vue 3 SFC export compile real state machines, typed subcomponents, routing & pass strict tsc --noEmit', async () => {
  await withIsolatedEnv({}, async (tmpDir) => {
    const base = await createNewProject('Billing Portal', 'SaaS billing & usage portal');
    const project = await saveProject({
      ...base,
      slug: 'billing-portal',
      activeStage: 'prototype',
      activeScreenFilePath: 'index.html',
      files: {
        'index.html': RICH_INTERACTIVE_HTML,
        'invoices.html': `<!doctype html><html><body>
          <header><a href="index.html">Back to Overview</a></header>
          <main><h1>Invoices ({2026})</h1></main>
        </body></html>`,
      },
      productGraph: {
        ...base.productGraph,
        screens: [
          {
            id: 's1',
            code: '01',
            title: 'Billing Overview',
            filePath: 'index.html',
            route: '/',
            purpose: 'Manage seats and plan',
          },
          {
            id: 's2',
            code: '02',
            title: 'Invoices',
            filePath: 'invoices.html',
            route: '/invoices',
            purpose: 'Download monthly invoices',
          },
        ],
      },
    });

    const tokensCss = ':root { --bg: #ffffff; --fg: #181715; --accent: #4f46e5; }';

    // 1. Direct Next.js interactive compilation check
    const nextScreen = buildInteractiveNextJsScreen({
      project,
      filePath: 'index.html',
      tokensCss,
      designSystemLabel: 'Vercel',
    });
    assert.equal(
      nextScreen.pageTsx.includes('dangerouslySetInnerHTML'),
      false,
      'Next.js interactive export must NEVER fall back to dangerouslySetInnerHTML shells'
    );
    assert.match(nextScreen.pageTsx, /const \[viewState, setViewState\] = useState/);
    assert.match(nextScreen.pageTsx, /viewState === "populated" && \(/);
    assert.match(nextScreen.pageTsx, /const \[activeTab, setActiveTab\] = useState<string>\("overview"\)/);
    assert.match(nextScreen.pageTsx, /const \[openModal, setOpenModal\] = useState<string \| null>\(null\)/);
    assert.match(nextScreen.pageTsx, /const \[formState, setFormState\] = useState/);
    assert.match(nextScreen.pageTsx, /const \[toggles, setToggles\] = useState/);
    assert.match(nextScreen.pageTsx, /useHiDesignStore\("seatCount", 12\)/);
    assert.match(nextScreen.pageTsx, /useHiDesignStore\("planTier", "pro"\)/);
    assert.match(nextScreen.pageTsx, /router\.push\("\/invoices"\)/);

    // Extracted typed child components (Header, Sidebar, EnterpriseCallout, UpgradeModal)
    const childNames = nextScreen.childComponents.map((c) => c.componentName);
    assert.ok(
      childNames.some((n) => n.includes('Header')),
      `Expected extracted Header component in ${childNames.join(', ')}`
    );
    assert.ok(
      childNames.some((n) => n.includes('EnterpriseCallout')),
      `Expected extracted EnterpriseCallout component in ${childNames.join(', ')}`
    );
    const modalComp = nextScreen.childComponents.find((c) => c.componentName.includes('Modal'))!;
    assert.ok(modalComp, 'Expected extracted typed Modal component');
    assert.match(modalComp.code, /open: boolean;/);
    assert.match(modalComp.code, /onClose: \(\) => void;/);
    assert.match(modalComp.code, /e\.key === 'Escape'/);

    // 2. Direct Vue 3 <script setup lang="ts"> SFC interactive compilation check
    const vueScreen = buildInteractiveVue3Sfc({
      project,
      filePath: 'index.html',
      tokensCss,
      designSystemLabel: 'Vercel',
    });
    assert.match(vueScreen.sfcCode, /<script setup lang="ts">/);
    assert.match(vueScreen.sfcCode, /const viewState = ref<'populated' \| 'empty' \| 'loading' \| 'error'>\("populated"\)/);
    assert.match(vueScreen.sfcCode, /const activeTab = ref<string>\("overview"\)/);
    assert.match(vueScreen.sfcCode, /const openModal = ref<string \| null>\(null\)/);
    assert.match(vueScreen.sfcCode, /const formState = reactive\(/);
    assert.match(vueScreen.sfcCode, /v-if="viewState === 'populated'"/);
    assert.match(vueScreen.sfcCode, /v-model="formState\.searchFilter"/);
    assert.match(vueScreen.sfcCode, /@click="router\.push\('\/invoices'\)"/);
    assert.match(vueScreen.sfcCode, /useHiDesignStore\(\)/);
    const vueModal = vueScreen.childComponents.find((c) => c.componentName.includes('Modal'))!;
    assert.ok(vueModal);
    assert.match(vueModal.code, /defineProps<\{ open: boolean \}>\(\)/);
    assert.match(vueModal.code, /defineEmits<\{ close: \[\] \}>\(\)/);

    // 3. Export API routes (?format=nextjs-zip & ?format=vue3-zip) + REAL strict TypeScript compilation on nextjs/!
    const nextZipRes = await projectExportGet(
      new Request(`http://localhost:3000/api/projects/${project.id}/export?format=nextjs-zip`),
      { params: Promise.resolve({ id: project.id }) }
    );
    assert.equal(nextZipRes.status, 200);
    const nextZipMap = parseZipEntries(new Uint8Array(await nextZipRes.arrayBuffer()));
    assert.ok(nextZipMap.has('nextjs/app/page.tsx'));
    assert.ok(nextZipMap.has('nextjs/app/invoices/page.tsx'));
    assert.ok(nextZipMap.has('nextjs/app/layout.tsx'));
    assert.ok(nextZipMap.has('nextjs/app/globals.css'));
    assert.ok(nextZipMap.has('nextjs/lib/useHiDesignStore.ts'));

    // Extract nextjs/ to tmpDir, symlink workspace node_modules, and run REAL `tsc --noEmit`!
    const extractRoot = path.join(tmpDir, 'nextjs-compile-check');
    for (const [entryName, content] of nextZipMap.entries()) {
      const dest = path.join(extractRoot, entryName);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, content, 'utf8');
    }
    const nextAppDir = path.join(extractRoot, 'nextjs');
    await fs.symlink(path.join(ROOT, 'node_modules'), path.join(nextAppDir, 'node_modules'));
    execFileSync(
      path.join(ROOT, 'node_modules/.bin/tsc'),
      ['--noEmit', '-p', path.join(nextAppDir, 'tsconfig.json')],
      { stdio: 'pipe' }
    );

    const vueZipRes = await projectExportGet(
      new Request(`http://localhost:3000/api/projects/${project.id}/export?format=vue3-zip`),
      { params: Promise.resolve({ id: project.id }) }
    );
    assert.equal(vueZipRes.status, 200);
    const vueZipMap = parseZipEntries(new Uint8Array(await vueZipRes.arrayBuffer()));
    assert.ok(vueZipMap.has('vue/package.json'));
    assert.ok(vueZipMap.has('vue/src/router/index.ts'));
    assert.ok(vueZipMap.has('vue/src/composables/useHiDesignStore.ts'));
    assert.ok(vueZipMap.has('vue/src/views/IndexView.vue'));
    assert.ok(vueZipMap.has('vue/src/views/InvoicesView.vue'));

    // 4. AI Transpile endpoint falls back deterministically when no live AI key is configured
    const aiFallbackRes = await aiTranspilePost(
      new Request(`http://localhost:3000/api/projects/${project.id}/export/ai-transpile`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: 'hidesign_locale=en',
        },
        body: JSON.stringify({ framework: 'vue3', filePath: 'index.html' }),
      }),
      { params: Promise.resolve({ id: project.id }) }
    );
    assert.equal(aiFallbackRes.status, 200);
    const aiFallbackJson = (await aiFallbackRes.json()) as {
      usedAi: boolean;
      code: string;
    };
    assert.equal(aiFallbackJson.usedAi, false);
    assert.match(aiFallbackJson.code, /<script setup lang="ts">/);
  });
});

test('CodeMirror 6 bidirectional data-od-id locator maps unstamped & stamped HTML accurately and stays isolated from /share/[slug]', async () => {
  const unstampedHtml = [
    '<!doctype html>',
    '<html>',
    '<head>',
    '  <style>.btn { content: "<div>fake</div>"; }</style>',
    '</head>',
    '<body>',
    '  <!-- <div>ignored comment</div> -->',
    '  <header class="hdr" data-title="A > B">',
    '    <h1 data-od-id="custom-hero">Dashboard</h1>',
    '    <textarea placeholder="Notes"><p>not a tag</p></textarea>',
    '    <button class="cta">Deploy Now</button>',
    '  </header>',
    '  <script>const tpl = "<button>fake</button>";</script>',
    '</body>',
    '</html>',
  ].join('\n');

  // Verify 1-for-1 ID parity between indexHtmlSourceOdElements(unstamped) and stampSourceIds(unstamped)!
  const stamped = stampSourceIds(unstampedHtml);
  const unstampedSpans = indexHtmlSourceOdElements(unstampedHtml);
  const stampedSpans = indexHtmlSourceOdElements(stamped);
  assert.deepEqual(
    unstampedSpans.map((s) => ({ odId: s.odId, tagName: s.tagName, line: s.line })),
    stampedSpans.map((s) => ({ odId: s.odId, tagName: s.tagName, line: s.line })),
    'Unstamped HTML index must match stampSourceIds IDs and line numbers 1-for-1'
  );

  // Canvas -> Code lookup on unstamped draft
  const buttonSpan = unstampedSpans.find((s) => s.tagName === 'button')!;
  assert.ok(buttonSpan);
  const locatedBtn = locateOdIdInHtmlSource(unstampedHtml, buttonSpan.odId)!;
  assert.equal(locatedBtn.line, 11);
  assert.equal(
    unstampedHtml.slice(locatedBtn.from, locatedBtn.to),
    '<button class="cta">'
  );

  const locatedHero = locateOdIdInHtmlSource(unstampedHtml, 'custom-hero')!;
  assert.equal(locatedHero.line, 9);
  assert.equal(locatedHero.tagName, 'h1');

  // Code -> Canvas lookup from cursor position inside "Deploy Now" text
  const deployCursorIdx = unstampedHtml.indexOf('Deploy Now') + 3;
  const enclosingAtDeploy = resolveEnclosingOdIdAtOffset(unstampedHtml, deployCursorIdx)!;
  assert.equal(enclosingAtDeploy.odId, buttonSpan.odId);
  assert.equal(enclosingAtDeploy.tagName, 'button');
  assert.equal(enclosingAtDeploy.line, 11);

  // Verify /share/[slug] page source does NOT import CodeMirror or LazyCodeMirrorHtmlEditor
  const sharePageSrc = await fs.readFile(
    path.join(ROOT, 'apps/web/app/share/[slug]/page.tsx'),
    'utf8'
  );
  assert.equal(sharePageSrc.includes('@codemirror/'), false);
  assert.equal(sharePageSrc.includes('LazyCodeMirrorHtmlEditor'), false);

  // Verify ProjectRightWorkspace SSR in English with defaultShowCode: true renders Split Sync & zero CJK
  await withIsolatedEnv({}, async () => {
    const proj = await createNewProject('Code View Project', 'Split sync SSR check');
    const saved = await saveProject({
      ...proj,
      activeStage: 'prototype',
      files: { 'index.html': '<!doctype html><html><body><h1>Hello</h1></body></html>' },
    });
    const noop = () => {};
    const asyncNoop = async () => {};
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(ProjectRightWorkspace, {
          project: saved,
          stage: 'prototype',
          workflow: evaluateStageWorkflow(saved),
          chatCollapsed: false,
          catalog: null,
          designMd: '',
          tokensCss: ':root {}',
          saving: false,
          agentBusy: false,
          openCritiqueCount: 0,
          defaultShowCode: true,
          canWriteProject: false,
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
    assertZeroCjk('ProjectRightWorkspace (defaultShowCode + Viewer, en)', html);
    assert.match(html, /data-code-split-toggle="true"/);
    assert.match(html, /Split Sync/);
    assert.match(html, /data-code-readonly-badge="true"/);
    assert.match(html, /data-code-editor-readonly="true"/);
  });
});

test('Personal Access Tokens (hd_pat_*) & Online /api/mcp JSON-RPC 2.0 Server enforce scopes, RBAC, 0600 hash-only storage & PostgreSQL 16 parity', async (t) => {
  // 1. CSRF exemption applies ONLY to /api/mcp carrying hd_pat_ header, never cookie-only cross-origin POSTs
  const ideMcpReq = new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: {
      Origin: 'https://cursor.example.com',
      Host: 'localhost:3000',
      Authorization: 'Bearer hd_pat_testtoken1234567890abcdef',
    },
  });
  assert.equal(verifySameOriginWriteRequest(ideMcpReq).allowed, true);

  const cookieMcpCsrfReq = new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: {
      Origin: 'https://evil.example.com',
      Host: 'localhost:3000',
      Cookie: 'hidesign_session=abc',
    },
  });
  assert.equal(verifySameOriginWriteRequest(cookieMcpCsrfReq).allowed, false);

  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_ENCRYPTION_KEY:
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      HIDESIGN_MAX_PATS_PER_USER: '4',
    },
    async (tmpDir) => {
      const owner = await registerUser({
        email: 'mcp-owner@example.com',
        name: 'MCP Owner',
        password: 'Password123!',
      });
      const viewer = await registerUser({
        email: 'mcp-viewer@example.com',
        name: 'MCP Viewer',
        password: 'Password123!',
      });
      const editor = await registerUser({
        email: 'mcp-editor@example.com',
        name: 'MCP Editor',
        password: 'Password123!',
      });
      const wsId = owner.user.workspaceId;

      await addWorkspaceMemberByEmail(owner.user, wsId, {
        email: 'mcp-viewer@example.com',
        role: 'viewer',
      });
      await addWorkspaceMemberByEmail(owner.user, wsId, {
        email: 'mcp-editor@example.com',
        role: 'editor',
      });
      await switchUserWorkspace(viewer.user, wsId, viewer.token);
      await switchUserWorkspace(editor.user, wsId, editor.token);

      // Seed a project with an open comment and open critique
      const baseProj = await createNewProject('MCP Live Project', 'Two-way IDE handoff', {
        workspaceId: wsId,
      });
      const seeded = await saveProject({
        ...baseProj,
        activeStage: 'prototype',
        files: {
          'index.html': '<!doctype html><html><body><h1 data-od-id="hero-h1">Old Heading</h1></body></html>',
        },
        comments: [
          {
            id: 'cmt-1',
            filePath: 'index.html',
            elementId: 'hero-h1',
            elementLabel: 'h1',
            xPct: 20,
            yPct: 15,
            author: 'PM Alice',
            body: 'Change heading to Welcome to Cloud 2.0',
            status: 'open',
            createdAt: new Date().toISOString(),
          },
        ],
        critiques: [
          {
            id: 'crit-1',
            stage: 'prototype',
            personaName: 'Design Lead',
            personaRole: 'Staff Designer',
            severity: 'warning',
            title: 'Low heading contrast',
            comment: 'Increase heading contrast using --accent',
            fixPrompt: 'Bind heading color to var(--accent)',
            resolved: false,
          },
        ],
      });

      // Viewer cannot mint a write-scoped PAT (403, zero CJK in EN)
      const viewerWritePatRes = await patsPost(
        new Request('http://localhost:3000/api/settings/pats', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `hidesign_session=${viewer.token}; hidesign_locale=en`,
          },
          body: JSON.stringify({ name: 'Viewer Write Attempt', scopes: ['read', 'write'] }),
        })
      );
      assert.equal(viewerWritePatRes.status, 403);
      const viewerErr = (await viewerWritePatRes.json()) as { error: string };
      assertZeroCjk('Viewer write PAT 403 (en)', viewerErr.error);

      // Viewer CAN mint a read-only PAT
      const viewerReadPatRes = await patsPost(
        new Request('http://localhost:3000/api/settings/pats', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `hidesign_session=${viewer.token}`,
          },
          body: JSON.stringify({ name: 'Viewer Cursor Read', scopes: ['read'] }),
        })
      );
      assert.equal(viewerReadPatRes.status, 201);
      const viewerPat = (await viewerReadPatRes.json()) as {
        token: string;
        summary: { id: string; scopes: string[] };
      };
      assert.ok(viewerPat.token.startsWith('hd_pat_'));
      assert.deepEqual(viewerPat.summary.scopes, ['read']);

      // Editor mints a read+write PAT
      const editorPatRes = await patsPost(
        new Request('http://localhost:3000/api/settings/pats', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: `hidesign_session=${editor.token}`,
          },
          body: JSON.stringify({
            name: 'Editor Claude Code',
            scopes: ['read', 'write'],
            expiresInDays: 30,
          }),
        })
      );
      assert.equal(editorPatRes.status, 201);
      const editorPat = (await editorPatRes.json()) as {
        token: string;
        summary: { id: string; scopes: string[] };
      };

      // Verify pats.json has 0600 permissions AND never stores plaintext tokens!
      const patsFilePath = path.join(tmpDir, 'pats.json');
      const patsStat = await fs.stat(patsFilePath);
      assert.equal(patsStat.mode & 0o777, 0o600);
      const rawPatsDisk = await fs.readFile(patsFilePath, 'utf8');
      assert.equal(
        rawPatsDisk.includes(editorPat.token),
        false,
        'Plaintext PAT must NEVER be persisted to disk'
      );

      // Unauthenticated /api/mcp -> 401
      const unauthMcp = await mcpPost(
        new Request('http://localhost:3000/api/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-hidesign-locale': 'en',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        })
      );
      assert.equal(unauthMcp.status, 401);
      const unauthBody = await unauthMcp.json();
      assertZeroCjk('Unauthenticated MCP 401 (en)', JSON.stringify(unauthBody));

      // MCP initialize & tools/list
      const callMcp = async (pat: string, body: unknown) => {
        const res = await mcpPost(
          new Request('http://localhost:3000/api/mcp', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${pat}`,
              'x-hidesign-locale': 'en',
            },
            body: JSON.stringify(body),
          })
        );
        return {
          status: res.status,
          json: res.status === 202 ? null : await res.json(),
        };
      };

      const initRes = await callMcp(viewerPat.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
      });
      assert.equal(initRes.status, 200);
      assert.equal(initRes.json.result.serverInfo.name, 'hidesign-mcp-handoff');

      // Notification returns 202 Accepted
      const notifRes = await callMcp(viewerPat.token, {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });
      assert.equal(notifRes.status, 202);

      const toolsRes = await callMcp(viewerPat.token, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      });
      assert.deepEqual(
        toolsRes.json.result.tools.map((tool: { name: string }) => tool.name),
        [
          'list_projects',
          'get_project_handoff',
          'get_design_tokens',
          'get_screen_dom',
          'update_screen_html',
          'patch_screen_element',
          'resolve_review_feedback',
          'list_project_resources',
          'pull_resource_asset',
          'push_workspace_component',
        ]
      );

      // Read handoff, tokens & stamped DOM with read-only PAT
      const handoffRes = await callMcp(viewerPat.token, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_project_handoff', arguments: { projectId: seeded.id } },
      });
      const handoffData = JSON.parse(handoffRes.json.result.content[0].text);
      assert.equal(handoffData.openComments.length, 1);
      assert.equal(handoffData.openCritiques.length, 1);

      const tokensRes = await callMcp(viewerPat.token, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_design_tokens', arguments: { projectId: seeded.id } },
      });
      const tokensData = JSON.parse(tokensRes.json.result.content[0].text);
      assert.equal(
        tokensData.dtcgTokens.$schema,
        'https://www.designtokens.org/schemas/2025.10/format.json'
      );

      const domRes = await callMcp(viewerPat.token, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'get_screen_dom', arguments: { projectId: seeded.id } },
      });
      const domData = JSON.parse(domRes.json.result.content[0].text);
      assert.ok(domData.domOutline.some((n: any) => n.odId === 'hero-h1'));

      // Read-only PAT is blocked from write tools (-32003)
      const forbiddenWrite = await callMcp(viewerPat.token, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'patch_screen_element',
          arguments: {
            projectId: seeded.id,
            odId: 'hero-h1',
            text: 'Hijacked',
          },
        },
      });
      assert.equal(forbiddenWrite.json.error.code, -32003);
      assertZeroCjk('Read-only PAT write rejection (en)', forbiddenWrite.json.error.message);

      // Editor read+write PAT patches element by data-od-id & creates pre-overwrite Version Tree backup!
      const patchRes = await callMcp(editorPat.token, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'patch_screen_element',
          arguments: {
            projectId: seeded.id,
            odId: 'hero-h1',
            text: 'Welcome to Cloud 2.0',
            styles: { color: 'var(--accent)' },
            insertHtml: {
              position: 'after',
              html: '<p class="lead">Synced from Cursor MCP</p>',
            },
          },
        },
      });
      const patchData = JSON.parse(patchRes.json.result.content[0].text);
      assert.equal(patchData.ok, true);

      // Editor resolves open comment & critique via MCP
      const resolveRes = await callMcp(editorPat.token, {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'resolve_review_feedback',
          arguments: {
            projectId: seeded.id,
            commentIds: ['cmt-1'],
            critiqueIds: ['crit-1'],
          },
        },
      });
      const resolveData = JSON.parse(resolveRes.json.result.content[0].text);
      assert.equal(resolveData.resolvedComments, 1);
      assert.equal(resolveData.resolvedCritiques, 1);

      const updatedProj = (await getProjectById(seeded.id, wsId))!;
      assert.match(updatedProj.files['index.html']!, /Welcome to Cloud 2\.0/);
      assert.match(updatedProj.files['index.html']!, /color: var\(--accent\)/);
      assert.match(updatedProj.files['index.html']!, /Synced from Cursor MCP/);
      assert.ok(
        updatedProj.versions.length >= 2,
        'MCP write-back must record pre-overwrite backup + new version snapshot'
      );
      assert.equal(updatedProj.comments[0]?.status, 'resolved_by_agent');
      assert.equal(updatedProj.critiques[0]?.resolved, true);

      // Removing editor from workspace immediately invalidates editor's PAT!
      await removeWorkspaceMember(owner.user, wsId, editor.user.id);
      const kickedRes = await callMcp(editorPat.token, {
        jsonrpc: '2.0',
        id: 9,
        method: 'ping',
      });
      assert.equal(kickedRes.status, 401);

      // Explicit PAT revocation via DELETE /api/settings/pats/[id] invalidates viewer's PAT
      const listPatsRes = await patsGet(
        new Request('http://localhost:3000/api/settings/pats', {
          headers: { Cookie: `hidesign_session=${viewer.token}` },
        })
      );
      const listPatsJson = (await listPatsRes.json()) as { tokens: any[] };
      assert.equal(listPatsJson.tokens.length, 1);

      const revokeRes = await patByIdDelete(
        new Request(`http://localhost:3000/api/settings/pats/${viewerPat.summary.id}`, {
          method: 'DELETE',
          headers: { Cookie: `hidesign_session=${viewer.token}` },
        }),
        { params: Promise.resolve({ id: viewerPat.summary.id }) }
      );
      assert.equal(revokeRes.status, 200);

      const revokedPing = await mcpGet(
        new Request('http://localhost:3000/api/mcp', {
          headers: { Authorization: `Bearer ${viewerPat.token}` },
        })
      );
      assert.equal(revokedPing.status, 401);

      // English SSR zero-CJK check on ShareHandoffModal & AccountWorkspacePanel
      const noop = () => {};
      const asyncNoop = async () => {};
      const shareHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: 'en' },
          React.createElement(ShareHandoffModal, {
            open: true,
            project: updatedProj,
            designMd: '# Design',
            tokensCss: ':root { --accent: #000; }',
            onClose: noop,
            onDigestComments: noop,
          })
        )
      );
      assertZeroCjk('ShareHandoffModal (Next.js / Vue 3 / Live MCP tabs, en)', shareHtml);
      assert.match(shareHtml, /React \/ Next\.js/);
      assert.match(shareHtml, /Vue 3 SFC/);
      assert.match(shareHtml, /MCP Manifest/);

      const accountHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: 'en' },
          React.createElement(AccountWorkspacePanel, {
            open: true,
            user: owner.user,
            workspaces: [],
            onWorkspaceSync: noop,
            onProfileUpdated: noop,
            onLogout: asyncNoop,
            onAccountDeleted: asyncNoop,
          })
        )
      );
      assertZeroCjk('AccountWorkspacePanel (en)', accountHtml);
    }
  );

  // Live PostgreSQL 16 personal_access_tokens parity verification
  const externalUrl = process.env.HIDESIGN_CI_POSTGRES_URL?.trim();
  const pgBins = externalUrl ? null : findPostgresBinaries();
  if (!externalUrl && !pgBins) {
    t.diagnostic('Skipping PostgreSQL PAT sub-check (no local pg_ctl)');
    return;
  }

  let pgDataDir: string | null = null;
  let pgUrl = externalUrl || '';
  if (!externalUrl && pgBins) {
    pgDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-pg-p1b3-'));
    const port = await getFreePort();
    execFileSync(
      pgBins.initdb,
      ['-D', pgDataDir, '-U', 'postgres', '-A', 'trust', '--no-locale', '-E', 'UTF8'],
      { stdio: 'ignore' }
    );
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

    await withIsolatedEnv(
      {
        DATABASE_URL: pgUrl,
        HIDESIGN_AUTH_MODE: 'accounts',
        HIDESIGN_ALLOW_SIGNUP: 'true',
        HIDESIGN_ENCRYPTION_KEY:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      async () => {
        const pgOwner = await registerUser({
          email: `pg-pat-${Date.now()}@example.com`,
          name: 'PG PAT Owner',
          password: 'Password123!',
        });
        const { workspace: pgTempWs } = await createWorkspaceForUser(pgOwner.user, {
          name: 'PG MCP Workspace',
        });

        const minted = await createPersonalAccessToken({
          userId: pgOwner.user.id,
          workspaceId: pgTempWs.id,
          name: 'PG Cursor Token',
          scopes: ['read', 'write'],
          expiresInDays: 30,
        });
        const authed = await authenticatePersonalAccessToken(minted.token);
        assert.ok(authed);
        assert.equal(authed.user.workspaceId, pgTempWs.id);
        assert.deepEqual(authed.scopes, ['read', 'write']);

        const listed = await listPersonalAccessTokens(pgOwner.user.id, pgTempWs.id);
        assert.equal(listed.length, 1);

        const revoked = await revokePersonalAccessToken(
          minted.summary.id,
          pgOwner.user.id,
          pgTempWs.id
        );
        assert.equal(revoked, true);
        assert.equal(await authenticatePersonalAccessToken(minted.token), null);

        await cascadeCleanupWorkspaceData(pgTempWs.id);
        assert.equal(
          (await listPersonalAccessTokens(pgOwner.user.id, pgTempWs.id)).length,
          0
        );
      }
    );
  } finally {
    if (pgDataDir && pgBins) {
      try {
        execFileSync(pgBins.pgCtl, ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
          stdio: 'ignore',
        });
      } catch {
        // ignore
      }
      await fs.rm(pgDataDir, { recursive: true, force: true }).catch(() => {});
    }
  }
});
