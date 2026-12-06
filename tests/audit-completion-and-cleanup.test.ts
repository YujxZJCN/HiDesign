import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  getTrustProxyAdminUsersFromEnv,
  getWorkspaceRoleLabel,
  hasWorkspacePermission,
  type AuthUser,
  type ProjectRecord,
} from '@hidesign/shared';
import {
  createNewProject,
  inferBlobContentType,
  listWorkspaceMembers,
  resolveRequestUser,
  revokeSessionToken,
  S3BlobStorage,
  saveProject,
  unlockWithAccessPassword,
  updateProjectAtomic,
  updateWorkspaceMemberRole,
  createWorkspaceForUser,
  changeUserPassword,
} from '@hidesign/db';
import {
  buildSanitizedCliEnv,
  loadCraftGuide,
  streamCloudDesignAgent,
} from '@hidesign/agent-core';
import { GenUISurfaceCard } from '@hidesign/open-design-kit/genui';
import {
  applyManualEditPatch,
  buildManualEditBridge,
  type ManualEditTarget,
} from '@hidesign/open-design-kit/edit-mode';
import {
  buildReactAppRouter,
  buildReactTailwindComponent,
  buildReactZipStarterFiles,
  buildZipArchive,
  crc32,
} from '../apps/web/src/lib/exporters';
import {
  isTransparentCssColor,
  ManualEditPanel,
  parseInlineStyleMap,
  parseOpacityValue,
  rgbToHex,
} from '../apps/web/src/components/od/ManualEditPanel';
import { AccountWorkspacePanel } from '../apps/web/src/components/od/AccountWorkspacePanel';
import { GET as exportProjectGet } from '../apps/web/app/api/projects/[id]/export/route';

const REPO_ROOT = path.resolve(process.cwd());

async function withTempEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<T>
): Promise<T> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-audit-test-'));
  const prev: Record<string, string | undefined> = {};
  const keys = new Set(['HIDESIGN_DATA_DIR', ...Object.keys(overrides)]);
  for (const k of keys) {
    prev[k] = process.env[k];
  }
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn(tmpDir);
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Minimal ZIP parser verifying local headers, compression method, CRC32, and inflating DEFLATE entries. */
function parseZipEntries(zipBytes: Uint8Array): Map<string, { method: number; content: string; compressedLen: number; uncompressedLen: number }> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();
  const result = new Map<string, { method: number; content: string; compressedLen: number; uncompressedLen: number }>();
  let offset = 0;
  while (offset + 4 <= zipBytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const method = view.getUint16(offset + 8, true);
    const expectedCrc = view.getUint32(offset + 14, true);
    const compressedLen = view.getUint32(offset + 18, true);
    const uncompressedLen = view.getUint32(offset + 22, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen));
    const payload = zipBytes.subarray(dataStart, dataStart + compressedLen);
    const raw =
      method === 8
        ? new Uint8Array(zlib.inflateRawSync(payload))
        : method === 0
          ? payload
          : (() => {
              throw new Error(`Unexpected ZIP compression method: ${method}`);
            })();
    assert.equal(raw.length, uncompressedLen, `Uncompressed length mismatch for ${name}`);
    assert.equal(crc32(raw), expectedCrc, `CRC32 mismatch for ${name}`);
    result.set(name, {
      method,
      content: decoder.decode(raw),
      compressedLen,
      uncompressedLen,
    });
    offset = dataStart + compressedLen;
  }
  return result;
}

// ============================================================================
// A2: Object storage content-type, deleteObject error handling, orphan S3 cleanup
// ============================================================================

test('A2: inferBlobContentType, S3BlobStorage error handling, and orphan S3 key deletion on page rename/delete', async () => {
  assert.equal(inferBlobContentType('projects/p1/index.html'), 'text/html; charset=utf-8');
  assert.equal(inferBlobContentType('projects/p1/styles.css?v=2'), 'text/css; charset=utf-8');
  assert.equal(inferBlobContentType('projects/p1/app.js'), 'application/javascript; charset=utf-8');
  assert.equal(inferBlobContentType('projects/p1/data.json'), 'application/json; charset=utf-8');
  assert.equal(inferBlobContentType('projects/p1/icon.svg'), 'image/svg+xml');
  assert.equal(inferBlobContentType('projects/p1/photo.webp'), 'image/webp');
  assert.equal(inferBlobContentType('projects/p1/archive.bin'), 'application/octet-stream');
  assert.equal(inferBlobContentType(''), 'application/octet-stream');

  // Spin up a local mock S3 HTTP server
  const requests: Array<{ method: string; url: string; contentType?: string; auth?: string; body: string }> = [];
  const store = new Map<string, string>();
  let forceDeleteStatus: number | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = req.url || '/';
      requests.push({
        method: req.method || 'GET',
        url,
        contentType: req.headers['content-type'],
        auth: req.headers.authorization,
        body,
      });
      if (req.method === 'PUT') {
        store.set(url, body);
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const found = store.get(url);
        if (found === undefined) {
          res.writeHead(404);
          res.end();
        } else {
          res.writeHead(200);
          res.end(found);
        }
        return;
      }
      if (req.method === 'DELETE') {
        if (forceDeleteStatus !== null) {
          res.writeHead(forceDeleteStatus);
          res.end('Forced error');
          return;
        }
        const existed = store.delete(url);
        res.writeHead(existed ? 204 : 404);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const endpoint = `http://127.0.0.1:${addr.port}`;

  try {
    const s3 = new S3BlobStorage({
      endpoint,
      bucket: 'test-bucket',
      region: 'us-east-1',
      accessKeyId: 'AKIA_TEST',
      secretAccessKey: 'SECRET_TEST',
    });

    await s3.putObject("assets/hero (1)'s*!.css", 'body { color: #111; }');
    const encodedPut = requests.find((r) => r.method === 'PUT' && r.url.includes('hero%20%281%29%27s%2A%21.css'));
    assert.ok(encodedPut, 'Expected RFC 3986 percent-encoding of !\'()* in S3 SigV4 path');
    assert.equal(encodedPut.contentType, 'text/css; charset=utf-8');

    await s3.putObject('assets/theme.css', 'body { color: #111; }');
    const cssPut = requests.find((r) => r.method === 'PUT' && r.url.endsWith('/assets/theme.css'));
    assert.ok(cssPut, 'Expected PUT request for theme.css');
    assert.equal(cssPut.contentType, 'text/css; charset=utf-8');
    assert.ok(cssPut.auth?.startsWith('AWS4-HMAC-SHA256 '), 'Expected SigV4 Authorization header');

    // deleteObject succeeds on 204 and is idempotent on 404
    await s3.deleteObject('assets/theme.css');
    await s3.deleteObject('assets/nonexistent.css');

    // deleteObject throws on non-404 error (e.g., 500)
    forceDeleteStatus = 500;
    await assert.rejects(() => s3.deleteObject('assets/boom.css'), /S3 deleteObject failed \(500\)/);
    forceDeleteStatus = null;

    // Repository integration: saveProject + updateProjectAtomic removes orphan S3 keys on rename/delete
    await withTempEnv(
      {
        DATABASE_URL: undefined,
        HIDESIGN_AUTH_MODE: 'none',
        S3_ENDPOINT: endpoint,
        S3_BUCKET: 'test-bucket',
        S3_REGION: 'us-east-1',
        S3_ACCESS_KEY_ID: 'AKIA_TEST',
        S3_SECRET_ACCESS_KEY: 'SECRET_TEST',
      },
      async () => {
        requests.length = 0;
        const created = await createNewProject('S3 Orphan Test', 'test', { workspaceId: 'ws-demo' });
        const withPages: ProjectRecord = {
          ...created,
          files: {
            'index.html': '<!doctype html><html><body>Home</body></html>',
            'about.html': '<!doctype html><html><body>About</body></html>',
            'styles.css': 'body { margin: 0; }',
          },
        };
        await saveProject(withPages);

        // Verify inferred content-types on PUT
        const putHtml = requests.find((r) => r.method === 'PUT' && r.url.endsWith('/index.html'));
        const putCss = requests.find((r) => r.method === 'PUT' && r.url.endsWith('/styles.css'));
        assert.equal(putHtml?.contentType, 'text/html; charset=utf-8');
        assert.equal(putCss?.contentType, 'text/css; charset=utf-8');

        // Rename about.html -> pricing.html and delete styles.css via updateProjectAtomic
        requests.length = 0;
        await updateProjectAtomic(created.id, 'ws-demo', (curr) => ({
          ...curr,
          files: {
            'index.html': curr.files['index.html'],
            'pricing.html': '<!doctype html><html><body>Pricing</body></html>',
          },
        }));

        const deletedUrls = requests.filter((r) => r.method === 'DELETE').map((r) => r.url);
        assert.ok(
          deletedUrls.some((u) => u.endsWith(`/ws-demo/${created.id}/about.html`)),
          `Expected orphan about.html to be deleted from S3, got: ${deletedUrls.join(', ')}`
        );
        assert.ok(
          deletedUrls.some((u) => u.endsWith(`/ws-demo/${created.id}/styles.css`)),
          `Expected deleted styles.css to be deleted from S3, got: ${deletedUrls.join(', ')}`
        );
      }
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ============================================================================
// A3: Exporters (DEFLATE ZIP, JSX brace escaping & attrs & stubs, runnable React scaffold, Print CSS)
// ============================================================================

test('A3: DEFLATE ZIP roundtrip, JSX text brace escaping & migration stubs, and runnable React ZIP export route', async () => {
  const repeatedHtml = `<!doctype html><html><body>${'<section><h1>设计系统组件预览</h1><p>内容区块重复测试</p></section>'.repeat(40)}</body></html>`;
  const entries = [
    { name: '中文页面/index.html', content: repeatedHtml },
    { name: 'empty.txt', content: '' },
    { name: 'tiny.txt', content: 'hi' },
  ];

  const storeZip = buildZipArchive(entries);
  const deflateZip = buildZipArchive(entries, { deflateRaw: (data) => zlib.deflateRawSync(data) });
  assert.ok(
    deflateZip.length < storeZip.length * 0.5,
    `Expected DEFLATE ZIP (${deflateZip.length}B) to be much smaller than STORE ZIP (${storeZip.length}B)`
  );

  const parsed = parseZipEntries(deflateZip);
  assert.equal(parsed.get('中文页面/index.html')?.method, 8);
  assert.equal(parsed.get('中文页面/index.html')?.content, repeatedHtml);
  assert.equal(parsed.get('empty.txt')?.method, 0);
  assert.equal(parsed.get('empty.txt')?.content, '');
  assert.equal(parsed.get('tiny.txt')?.content, 'hi');

  // JSX conversion: braces & angle brackets in text, CSS custom props & escapes, extended HTML/SVG attributes, void tags, script/on* stubs
  const interactiveHtml = `<!doctype html>
<html>
<head><title>定价页</title><style>.hero { padding: 24px; } .bullet::before { content: "\\2022"; } .w-1\\/2 { width: 50%; }</style></head>
<body class="antialiased">
  <style>.inline-body-style > .card { color: red; }</style>
  <main tabindex="0" class="hero p-6 flex" data-for="pricing" data-class="main-wrap" style="--accent: #d97757; background-color: #fff; -ms-transform: scale(1);">
    <h1>价格模板：{planName} / {price} (&gt; $10 &amp; < $99)</h1>
    <p>流程：A -> B</p>
    <a href="/checkout?for=pro&class=top">去结算</a>
    <input type="email" readonly="readonly" disabled="disabled" maxlength="64" size="30" placeholder="name@example.com">
    <input type="checkbox" checked="checked">
    <select><option value="pro" selected>Pro</option></select>
    <textarea rows="4" cols="40"></textarea>
    <table border="0"><tr><td colspan="2" rowspan="1">单元</td></tr></table>
    <br>
    <svg viewbox="0 0 24 24" preserveaspectratio="xMidYMid meet"><path d="M0 0h24" stroke-width="2" fill-rule="evenodd"></path></svg>
    <button onclick="openCheckout()">立即订阅</button>
  </main>
  <script>function openCheckout() { console.log('buy'); }</script>
</body>
</html>`;

  const tsx = buildReactTailwindComponent({
    componentName: 'PricingPage',
    html: interactiveHtml,
    tokensCss: ':root { --bg: #ffffff; --fg: #181715; }',
    tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
    designSystemSlug: 'claude',
    designSystemLabel: 'Claude',
  });
  assert.ok(tsx.includes("{'{'}planName{'}'} / {'{'}price{'}'}"), 'Braces in text nodes must be escaped for valid JSX');
  assert.ok(tsx.includes("A -{'>'} B"), 'Angle brackets in text nodes must be escaped for valid JSX');
  assert.ok(tsx.includes('tabIndex={0}'), 'tabindex must convert to numeric JSX expression tabIndex={0}');
  assert.ok(tsx.includes('readOnly') && !tsx.includes('readOnly="readonly"'), 'readonly must convert to boolean JSX shorthand');
  assert.ok(tsx.includes('disabled') && !tsx.includes('disabled="disabled"'), 'disabled must convert to boolean JSX shorthand');
  assert.ok(tsx.includes('maxLength={64}'), 'maxlength must convert to numeric JSX expression maxLength={64}');
  assert.ok(tsx.includes('rows={4}') && tsx.includes('cols={40}'), 'textarea rows/cols must convert to numeric JSX expressions');
  assert.ok(tsx.includes('colSpan={2}') && tsx.includes('rowSpan={1}'), 'colspan/rowspan must convert to numeric JSX expressions');
  assert.ok(tsx.includes('data-for="pricing"') && tsx.includes('data-class="main-wrap"'), 'data-* attributes must never be mangled by HTML->JSX renaming');
  assert.ok(tsx.includes('href="/checkout?for=pro&class=top"'), 'Attribute values containing for=/class= must never be mangled');
  assert.ok(tsx.includes('as React.CSSProperties'), 'Inline CSS custom properties must cast to React.CSSProperties for strict TypeScript');
  assert.ok(tsx.includes('msTransform: "scale(1)"'), '-ms-* vendor prefix must camelCase to ms*');
  assert.ok(tsx.includes('viewBox="0 0 24 24"') && tsx.includes('preserveAspectRatio="xMidYMid meet"'), 'SVG attributes must convert to camelCase');
  assert.ok(tsx.includes('strokeWidth="2"'), 'stroke-width must convert to strokeWidth');
  assert.ok(tsx.includes('fillRule="evenodd"'), 'fill-rule must convert to fillRule');
  assert.ok(/<input[^>]*\/>/.test(tsx), 'void <input> tag must be self-closed');
  assert.ok(/<br\s*\/>/.test(tsx), 'void <br> tag must be self-closed');
  assert.ok(!tsx.includes('onclick='), 'inline onclick attribute must be stripped');
  assert.ok(tsx.includes('useEffect'), 'Stripped script/handlers should emit useEffect migration stub');
  assert.ok(tsx.includes('Migration Notes:') && tsx.includes('onclick'), 'Stripped script/handlers should include migration notes');

  // Static HTML without scripts/on* should NOT emit unnecessary useEffect stub
  const staticTsx = buildReactTailwindComponent({
    componentName: 'StaticPage',
    html: '<!doctype html><html><body><div>纯静态页面</div></body></html>',
    tokensCss: ':root { --bg: #ffffff; --fg: #181715; }',
    tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
    designSystemSlug: 'claude',
  });
  assert.ok(!staticTsx.includes('useEffect'), 'Pure static HTML should not emit unused useEffect stub');

  // Runnable React + Tailwind CSS v4 starter files
  const starter = buildReactZipStarterFiles({
    projectName: '测试项目',
    projectSlug: 'test-project',
    entryBaseName: 'index',
    hasMultiPageRouter: true,
  });
  const starterPaths = starter.map((f) => f.name);
  for (const expected of [
    'react/package.json',
    'react/vite.config.ts',
    'react/tsconfig.json',
    'react/index.css',
    'react/index.html',
    'react/main.tsx',
    'react/README.md',
  ]) {
    assert.ok(starterPaths.includes(expected), `Missing starter file ${expected}`);
  }
  const pkgJson = JSON.parse(starter.find((f) => f.name === 'react/package.json')!.content) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.ok(pkgJson.scripts.dev && pkgJson.scripts.build);
  assert.ok(pkgJson.dependencies.react && pkgJson.dependencies['react-dom']);
  assert.ok(pkgJson.devDependencies.tailwindcss && pkgJson.devDependencies['@tailwindcss/vite'], 'Starter must wire Tailwind CSS v4');

  // End-to-end API route /api/projects/[id]/export?format=zip + REAL `tsc --noEmit` verification on extracted react/
  await withTempEnv({ DATABASE_URL: undefined, HIDESIGN_AUTH_MODE: 'none' }, async (tmpDir) => {
    const project = await createNewProject('导出验证项目', 'ZIP导出', { workspaceId: 'ws-demo' });
    await saveProject({
      ...project,
      productGraph: {
        ...project.productGraph,
        screens: [
          { id: 's1', filePath: 'index.html', title: '定价页', code: 'S1' },
          { id: 's2', filePath: 'detail.html', title: '详情页', code: 'S2' },
          // Deliberate ghost screen absent from `files` — AppRouter must skip it so tsc succeeds
          { id: 's3', filePath: 'ghost.html', title: '未生成页面', code: 'S3' },
        ],
      },
      files: {
        'index.html': interactiveHtml,
        'detail.html': '<!doctype html><html><body><h2>详情页 {id}</h2><a data-nav-target="index.html">返回</a></body></html>',
      },
    });
    const res = await exportProjectGet(
      new Request(`http://localhost:3000/api/projects/${project.id}/export?format=zip`),
      { params: Promise.resolve({ id: project.id }) }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    const bytes = new Uint8Array(await res.arrayBuffer());
    const zipEntries = parseZipEntries(bytes);
    assert.ok(zipEntries.has('react/package.json'));
    assert.ok(zipEntries.has('react/vite.config.ts'));
    assert.ok(zipEntries.has('react/index.css'));
    assert.ok(zipEntries.has('react/main.tsx'));
    assert.ok(zipEntries.has('react/AppRouter.tsx'));
    assert.ok(!zipEntries.get('react/AppRouter.tsx')!.content.includes('ghost'), 'AppRouter must skip screens missing from files');
    assert.ok(zipEntries.has('index.html'));
    assert.ok(zipEntries.has('detail.html'));
    assert.ok(zipEntries.has('hidesign-handoff.mcp.json'));
    // Verify at least one substantial entry used real DEFLATE method 8
    const methods = Array.from(zipEntries.values()).map((v) => v.method);
    assert.ok(methods.includes(8), 'Server ZIP export should compress entries with DEFLATE (method 8)');

    // Extract react/ from ZIP and run REAL TypeScript compiler (`tsc --noEmit`) with strict mode!
    const extractDir = path.join(tmpDir, 'extracted');
    for (const [entryName, entryVal] of zipEntries.entries()) {
      if (!entryName.startsWith('react/')) continue;
      const dest = path.join(extractDir, entryName);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, entryVal.content, 'utf8');
    }
    const reactDir = path.join(extractDir, 'react');
    await fs.symlink(path.join(REPO_ROOT, 'node_modules'), path.join(reactDir, 'node_modules'));
    execFileSync(path.join(REPO_ROOT, 'node_modules/.bin/tsc'), ['--noEmit', '-p', path.join(reactDir, 'tsconfig.json')], {
      stdio: 'pipe',
    });
  });

  // Verify Print/PDF export injects print-color-adjust CSS
  const studioModalsSrc = await fs.readFile(path.join(REPO_ROOT, 'apps/web/src/components/StudioModals.tsx'), 'utf8');
  assert.ok(studioModalsSrc.includes('print-color-adjust: exact'), 'Print/PDF modal should inject exact color print rules');
});

// ============================================================================
// A4: Reverse-proxy SSO JIT provisioning, admin bootstrap, RBAC & SSR
// ============================================================================

test('A4: Reverse-proxy SSO JIT provisioning supports shared/isolated workspaces, explicit admin bootstrap, persisted role changes, and safe UI SSR', async () => {
  const adminSet = getTrustProxyAdminUsersFromEnv({
    HIDESIGN_TRUST_PROXY_ADMIN_USERS: ' Ops.Admin , lead@corp.example ',
  });
  assert.ok(adminSet.has('ops.admin'));
  assert.ok(adminSet.has('lead@corp.example'));

  // 4.1 Shared workspace mode: non-admin visits first (editor, no owner escalation), configured admin claims owner, second admin gets admin
  await withTempEnv(
    {
      DATABASE_URL: undefined,
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_SHARED_WORKSPACE: 'true',
      HIDESIGN_TRUST_PROXY_USER_HEADER: 'x-remote-user',
      HIDESIGN_TRUST_PROXY_NAME_HEADER: 'x-remote-name',
      HIDESIGN_TRUST_PROXY_EMAIL_HEADER: 'x-remote-email',
      HIDESIGN_TRUST_PROXY_ADMIN_USERS: 'ops.admin,lead@corp.example',
    },
    async () => {
      const editorReq = new Request('http://localhost:3000/api/auth/me', {
        headers: {
          'x-remote-user': 'alice',
          'x-remote-name': 'Alice Designer',
          'x-remote-email': 'alice@corp.example',
        },
      });
      const alice = await resolveRequestUser(editorReq);
      assert.ok(alice);
      assert.equal(alice.authSource, 'proxy');
      assert.equal(alice.role, 'editor');
      assert.equal(alice.workspaceId, 'ws-demo');
      assert.equal(hasWorkspacePermission(alice.role, 'vault:manage', { isWorkspaceOwner: alice.isWorkspaceOwner }), false);

      // Configured admin visits second -> claims ws-demo owner
      const ownerReq = new Request('http://localhost:3000/api/auth/me', {
        headers: {
          'x-remote-user': 'ops.admin',
          'x-remote-name': 'Ops Owner',
          'x-remote-email': 'ops.admin@corp.example',
        },
      });
      const opsOwner = await resolveRequestUser(ownerReq);
      assert.ok(opsOwner);
      assert.equal(opsOwner.role, 'owner');
      assert.equal(opsOwner.isWorkspaceOwner, true);
      assert.equal(hasWorkspacePermission(opsOwner.role, 'vault:manage', { isWorkspaceOwner: opsOwner.isWorkspaceOwner }), true);
      assert.equal(hasWorkspacePermission(opsOwner.role, 'workspace:manage_members', { isWorkspaceOwner: opsOwner.isWorkspaceOwner }), true);

      // Second configured admin gets admin role
      const leadReq = new Request('http://localhost:3000/api/auth/me', {
        headers: {
          'x-remote-user': 'lead.sso',
          'x-remote-name': 'Tech Lead',
          'x-remote-email': 'lead@corp.example',
        },
      });
      const lead = await resolveRequestUser(leadReq);
      assert.ok(lead);
      assert.equal(lead.role, 'admin');
      assert.equal(hasWorkspacePermission(lead.role, 'vault:manage', { isWorkspaceOwner: lead.isWorkspaceOwner }), true);

      // Workspace members directory includes all 3 JIT-provisioned SSO users (enabling @mentions & team management)
      const members = await listWorkspaceMembers(opsOwner, 'ws-demo');
      assert.equal(members.length, 3);
      assert.ok(members.some((m) => m.userId === alice.id && m.role === 'editor'));

      // Owner demotes Alice to viewer -> persisted across subsequent requests
      await updateWorkspaceMemberRole(opsOwner, 'ws-demo', alice.id, 'viewer');
      const aliceReloaded = await resolveRequestUser(editorReq);
      assert.equal(aliceReloaded?.role, 'viewer');

      // Session-only operations (creating extra workspaces / changing local password) stay properly blocked for proxy actors
      await assert.rejects(() => createWorkspaceForUser(opsOwner, { name: 'Forbidden Space' }), /仅已登录的本地账号会话/);
      await assert.rejects(
        () => changeUserPassword(opsOwner, { currentPassword: 'old', newPassword: 'NewPassword123!' }),
        /仅已登录的本地账号会话/
      );

      // SSR of AccountWorkspacePanel for proxy SSO owner shows SSO badge & team management, NEVER 退出登录
      const html = renderToStaticMarkup(
        React.createElement(AccountWorkspacePanel, {
          open: true,
          user: opsOwner,
          workspaces: [
            {
              id: 'ws-demo',
              name: opsOwner.workspaceName,
              slug: 'team-workspace',
              role: opsOwner.role,
              isCurrent: true,
              isOwner: true,
              memberCount: 3,
              projectCount: 0,
              createdAt: new Date().toISOString(),
            },
          ],
          onWorkspaceSync: () => {},
          onProfileUpdated: () => {},
          onLogout: async () => {},
          onAccountDeleted: async () => {},
        })
      );
      assert.ok(html.includes('反向代理 SSO'), 'Proxy SSO badge must render');
      assert.ok(
        html.includes(getWorkspaceRoleLabel('owner', { isWorkspaceOwner: true })),
        'Proxy SSO owner role label must render'
      );
      assert.ok(!html.includes('退出登录'), 'Logout button must not render for reverse-proxy SSO');
      const panelSrc = await fs.readFile(
        path.join(REPO_ROOT, 'apps/web/src/components/od/AccountWorkspacePanel.tsx'),
        'utf8'
      );
      assert.ok(
        panelSrc.includes('canManageProxyMembers') && panelSrc.includes('空间成员（{members.length}）'),
        'Proxy SSO panel must expose team member role management UI for owners/admins'
      );
    }
  );

  // 4.2 Isolated workspace mode: each SSO user owns their own workspace
  await withTempEnv(
    {
      DATABASE_URL: undefined,
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_SHARED_WORKSPACE: 'false',
      HIDESIGN_TRUST_PROXY_USER_HEADER: 'x-remote-user',
    },
    async () => {
      const bob = await resolveRequestUser(
        new Request('http://localhost:3000/api/auth/me', {
          headers: { 'x-remote-user': 'bob.solo' },
        })
      );
      assert.ok(bob);
      assert.equal(bob.role, 'owner');
      assert.ok(bob.workspaceId.startsWith('ws-proxy-'));
      assert.equal(hasWorkspacePermission(bob.role, 'vault:manage', { isWorkspaceOwner: bob.isWorkspaceOwner }), true);
    }
  );
});

// ============================================================================
// A5 & A6: Migration toolchain & Notifications/Mail cleanup
// ============================================================================

test('A5 & A6: Broken drizzle.config.ts removed, db:migrate fails cleanly without DATABASE_URL, and workspace_invite dead type removed', async () => {
  await assert.rejects(() => fs.access(path.join(REPO_ROOT, 'packages/db/drizzle.config.ts')));
  const rootPkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.equal(rootPkg.scripts['db:migrate'], 'node scripts/db-migrate.mjs');

  let threw = false;
  try {
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts/db-migrate.mjs')], {
      env: { ...process.env, DATABASE_URL: '' },
      stdio: 'pipe',
    });
  } catch (err: unknown) {
    threw = true;
    const stderr = (err as { stderr?: Buffer }).stderr?.toString('utf8') || '';
    assert.ok(stderr.includes('DATABASE_URL'), `Expected DATABASE_URL error, got: ${stderr}`);
  }
  assert.ok(threw, 'db-migrate.mjs must fail cleanly when DATABASE_URL is missing');

  // A6 checks
  const collabCrdtSrc = await fs.readFile(path.join(REPO_ROOT, 'packages/shared/src/collabCrdt.ts'), 'utf8');
  const mailerSrc = await fs.readFile(path.join(REPO_ROOT, 'packages/db/src/mailer.ts'), 'utf8');
  const studioModalsSrc = await fs.readFile(path.join(REPO_ROOT, 'apps/web/src/components/StudioModals.tsx'), 'utf8');
  assert.ok(!collabCrdtSrc.includes("'workspace_invite'"), 'Dangling workspace_invite must be removed from NotificationType');
  assert.ok(!mailerSrc.includes("'workspace_invite'"), 'Dangling workspace_invite must be removed from SendMailInput');
  assert.ok(
    studioModalsSrc.includes('.hidesign-data/mail-outbox.json'),
    'StudioModals should accurately reference server filesystem mail-outbox.json'
  );
});

// ============================================================================
// A7: CLI env sanitization, real token usage, persistent password revocation, shutdown hooks
// ============================================================================

test('A7: CLI env strips SMTP/PG/Resend/AWS secrets, Agent captures real tokenUsage, password revocation persists on disk, and shutdown hooks exist', async () => {
  const sanitized = buildSanitizedCliEnv(undefined, {
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    SMTP_PASS: 'smtp-secret',
    SMTP_USER: 'smtp-user',
    POSTGRES_PASSWORD: 'pg-secret',
    PGPASSWORD: 'pg-secret-2',
    RESEND_API_KEY: 're_secret',
    AWS_ACCESS_KEY_ID: 'AKIA_SECRET',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    AWS_SESSION_TOKEN: 'aws-token',
    HIDESIGN_ENCRYPTION_KEY: 'enc-secret',
    OPENAI_API_KEY: 'sk-secret',
  });
  for (const leaked of [
    'SMTP_PASS',
    'SMTP_USER',
    'POSTGRES_PASSWORD',
    'PGPASSWORD',
    'RESEND_API_KEY',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'HIDESIGN_ENCRYPTION_KEY',
    'OPENAI_API_KEY',
  ]) {
    assert.equal(sanitized[leaked], undefined, `Secret env ${leaked} must be stripped from CLI subprocess env`);
  }
  assert.ok(sanitized.PATH?.startsWith('/usr/bin'), 'PATH should be preserved');
  assert.equal(sanitized['0'], undefined, 'extraEnv should never inject numeric string indices');

  // Real token usage capture in streamCloudDesignAgent via mock AI SDK v1 model
  const mockModel = {
    specificationVersion: 'v1',
    provider: 'mock-provider',
    modelId: 'mock-model',
    defaultObjectGenerationMode: 'json',
    async doGenerate() {
      throw new Error('not used');
    },
    async doStream() {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'text-delta', textDelta: '收到，已完成分析。' });
          controller.enqueue({
            type: 'finish',
            finishReason: 'stop',
            usage: { promptTokens: 321, completionTokens: 89 },
          });
          controller.close();
        },
      });
      return { stream, rawCall: { rawPrompt: null, rawSettings: {} } };
    },
  };

  const dummyProject = await withTempEnv({ DATABASE_URL: undefined, HIDESIGN_AUTH_MODE: 'none' }, () =>
    createNewProject('Usage Test', 'brief', { workspaceId: 'ws-demo', stage: 'idea' })
  );

  const result = await streamCloudDesignAgent(
    dummyProject,
    {
      projectId: dummyProject.id,
      stage: 'idea',
      prompt: '分析需求',
    },
    () => {},
    undefined,
    {
      model: mockModel as never,
      provider: 'openai',
      modelId: 'gpt-5.2',
      supportsVision: false,
      label: 'Mock OpenAI',
    }
  );
  assert.ok(result.tokenUsage, 'Expected tokenUsage on AgentRunResponse');
  assert.equal(result.tokenUsage.promptTokens, 321);
  assert.equal(result.tokenUsage.completionTokens, 89);
  assert.equal(result.tokenUsage.totalTokens, 410);

  // Persistent password-mode session revocation across disk file
  await withTempEnv(
    {
      DATABASE_URL: undefined,
      HIDESIGN_AUTH_MODE: 'password',
      HIDESIGN_ACCESS_PASSWORD: 'MyStrongPassword!23',
      HIDESIGN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
    },
    async (tmpDir) => {
      const unlocked = unlockWithAccessPassword('MyStrongPassword!23');
      assert.ok(unlocked.token.startsWith('pw1.'));
      const reqWithCookie = () =>
        new Request('http://localhost:3000/api/projects', {
          headers: { cookie: `hidesign_session=${encodeURIComponent(unlocked.token)}` },
        });
      assert.ok(await resolveRequestUser(reqWithCookie()), 'Fresh password token must authenticate');

      await revokeSessionToken(unlocked.token);
      assert.equal(await resolveRequestUser(reqWithCookie()), null, 'Revoked password token must be rejected');

      // Verify persistence file exists on disk
      const revokedRaw = await fs.readFile(path.join(tmpDir, 'revoked-password-tokens.json'), 'utf8');
      const revokedJson = JSON.parse(revokedRaw) as { tokens: Record<string, number> };
      assert.equal(Object.keys(revokedJson.tokens).length, 1);
    }
  );

  // collabRuntime shutdown() & server.mjs / pgClient.ts wiring
  const { getCollabRuntime } = await import('../apps/web/src/lib/collabRuntime.mjs');
  const runtime = getCollabRuntime();
  assert.equal(typeof runtime.shutdown, 'function');
  runtime.shutdown();

  const serverSrc = await fs.readFile(path.join(REPO_ROOT, 'apps/web/server.mjs'), 'utf8');
  const pgClientSrc = await fs.readFile(path.join(REPO_ROOT, 'packages/db/src/pgClient.ts'), 'utf8');
  assert.ok(serverSrc.includes('runtime.shutdown'), 'server.mjs shutdown must call runtime.shutdown()');
  assert.ok(serverSrc.includes('__hidesignClosePgDb'), 'server.mjs shutdown must close PG pool');
  assert.ok(pgClientSrc.includes('__hidesignClosePgDb'), 'pgClient.ts must register global close hook');
});

// ============================================================================
// A8: ManualEditPanel transparent color, 0% opacity, missing controls, unified image edit
// ============================================================================

test('A8: ManualEditPanel handles transparent colors, exact 0 opacity, lineHeight/flex alignment controls, and unified image edit', () => {
  assert.equal(isTransparentCssColor(undefined), true);
  assert.equal(isTransparentCssColor(''), true);
  assert.equal(isTransparentCssColor('transparent'), true);
  assert.equal(isTransparentCssColor('rgba(0, 0, 0, 0)'), true);
  assert.equal(isTransparentCssColor('rgb(0 0 0 / 0%)'), true);
  assert.equal(isTransparentCssColor('hsla(120, 50%, 50%, 0)'), true);
  assert.equal(isTransparentCssColor('oklch(0.6 0.1 200 / 0)'), true);
  assert.equal(isTransparentCssColor('#0000'), true);
  assert.equal(isTransparentCssColor('#ffffff00'), true);
  assert.equal(isTransparentCssColor('rgba(0, 0, 0, 0.5)'), false);
  assert.equal(isTransparentCssColor('#000000'), false);

  assert.equal(rgbToHex('rgba(0, 0, 0, 0)'), '#ffffff');
  assert.equal(rgbToHex('transparent', '#fafafa'), '#fafafa');
  assert.equal(rgbToHex('rgb(17, 34, 51)'), '#112233');
  assert.equal(rgbToHex('rgb(24.6, 23.2, 20.9)'), '#191715');
  assert.equal(rgbToHex('#abc'), '#aabbcc');

  assert.deepEqual(
    parseInlineStyleMap('color: #d97757; border-radius: 12px; opacity: 0.8;'),
    { color: '#d97757', borderRadius: '12px', opacity: '0.8' }
  );

  assert.equal(parseOpacityValue('0'), 0);
  assert.equal(parseOpacityValue('0.0'), 0);
  assert.equal(parseOpacityValue('0.45'), 0.45);
  assert.equal(parseOpacityValue('1'), 1);
  assert.equal(parseOpacityValue(''), 1);
  assert.equal(parseOpacityValue(undefined), 1);
  assert.equal(parseOpacityValue('not-a-number'), 1);
  assert.equal(parseOpacityValue('2.5'), 1);
  assert.equal(parseOpacityValue('-0.2'), 0);

  const imgTarget = {
    id: 'img-1',
    kind: 'image',
    tagName: 'img',
    className: 'hero-img',
    label: 'Hero 图',
    text: '',
    outerHtml: '<img src="https://example.com/a.png" alt="横幅图" />',
    fields: { src: 'https://example.com/a.png', alt: '横幅图' },
    attributes: { src: 'https://example.com/a.png', alt: '横幅图', style: 'opacity: 0; color: #d97757;' },
    rect: { x: 0, y: 0, width: 320, height: 180 },
    isLayoutContainer: true,
    styles: {
      opacity: '0',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      lineHeight: '1.6',
      justifyContent: 'center',
      alignItems: 'center',
    },
    computedSummary: {
      display: 'flex',
      position: 'relative',
      fontFamily: 'sans-serif',
      fontSize: '16px',
      fontWeight: '500',
      lineHeight: '1.6',
      letterSpacing: '0px',
      color: 'rgb(32, 32, 32)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      borderColor: 'rgba(0, 0, 0, 0)',
      borderRadius: '8px',
      padding: '12px',
      margin: '0px',
    },
  } as ManualEditTarget;

  const html = renderToStaticMarkup(
    React.createElement(ManualEditPanel, {
      target: imgTarget,
      onPreviewStyles: () => {},
      onPreviewText: () => {},
      onPreviewImage: () => {},
      onApplyPatch: () => {},
      onApplyPatches: () => {},
      onQuoteToChat: () => {},
      onClose: () => {},
    })
  );
  assert.ok(html.includes('行高'), 'ManualEditPanel must expose lineHeight control');
  assert.ok(html.includes('主轴对齐'), 'ManualEditPanel must expose justifyContent control');
  assert.ok(html.includes('交叉对齐'), 'ManualEditPanel must expose alignItems control');
  assert.ok(html.includes('min="0"'), 'Opacity range slider must allow 0');
  assert.ok(html.includes('0%'), 'Opacity value 0 must display 0% (not coerced to 100%)');
  assert.ok(html.includes('https://example.com/a.png'), 'Image URL input must render');
  assert.ok(!html.includes('更新图片'), 'Legacy standalone image button bypassing unified preview/save must be gone');
});

// ============================================================================
// A9, A10 & B1-B8: Upstream cleanup, Craft, Design Systems, GenUI, Bridge, Docs & Hygiene
// ============================================================================

test('B1-B8, A9 & A10: Deprecated upstream modules removed, craft/design-systems/GenUI/edit-mode/docs polished, and repo hygiene verified', async () => {
  // B1: preview-pool deleted
  await assert.rejects(() => fs.access(path.join(REPO_ROOT, 'packages/open-design-kit/src/preview-pool')));
  const odkPkg = await fs.readFile(path.join(REPO_ROOT, 'packages/open-design-kit/package.json'), 'utf8');
  assert.ok(!odkPkg.includes('preview-pool'));

  // B2: only 2 real skills remain
  const skillDirs = (await fs.readdir(path.join(REPO_ROOT, 'assets/skills'), { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.deepEqual(skillDirs, ['frontend-design', 'impeccable-design-polish']);
  const catalog = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'assets/catalog.json'), 'utf8')) as {
    skills: Array<{ id: string }>;
    designSystems: Array<{ slug: string; description: string }>;
  };
  assert.deepEqual(
    catalog.skills.map((s) => s.id).sort(),
    ['frontend-design', 'impeccable-design-polish']
  );

  // B3: edit-mode bridge & source-patches cleaned and localized
  const bridgeScript = buildManualEditBridge(true);
  assert.ok(!bridgeScript.includes('annotateBrandKitRuntimeTargets'));
  assert.ok(!bridgeScript.includes('od-brand-payload'));
  assert.ok(!bridgeScript.includes('od-edit-screenshot-hotkey'));
  assert.ok(!bridgeScript.includes('guidesMemoryEl'));
  assert.ok(!bridgeScript.includes('od-edit-inspect-hover'));
  assert.ok(!bridgeScript.includes('od-edit-inspect-select'));
  assert.ok(!bridgeScript.includes('od-edit-capture-chrome'));
  assert.ok(bridgeScript.includes('od-edit-preview-image'), 'Bridge must support live image preview');
  assert.ok(bridgeScript.includes('javascript|vbscript'), 'Bridge must block javascript:/vbscript: preview image URLs');
  const sourcePatchesSrc = await fs.readFile(
    path.join(REPO_ROOT, 'packages/open-design-kit/src/edit-mode/source-patches.ts'),
    'utf8'
  );
  assert.ok(!sourcePatchesSrc.includes('Use the HTML tab instead'));
  assert.ok(!sourcePatchesSrc.includes('od-brand-payload'));
  assert.ok(sourcePatchesSrc.includes('该元素包含嵌套子节点，请切换到「代码」视图编辑其结构。'));
  const fullSrcRes = applyManualEditPatch('<html></html>', {
    kind: 'set-full-source',
    source: '<!doctype html><html><body>OK</body></html>',
  });
  assert.equal(fullSrcRes.ok, true);
  assert.ok(fullSrcRes.source.includes('OK'));

  // B4: 6 craft files complete, zero upstream OpenDesign/daemon branding, wired into prototype craft guide
  const craftFiles = (await fs.readdir(path.join(REPO_ROOT, 'assets/craft'))).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(craftFiles, [
    'accessibility-baseline.md',
    'animation-discipline.md',
    'anti-ai-slop.md',
    'color.md',
    'state-coverage.md',
    'typography.md',
  ]);
  for (const cf of craftFiles) {
    const body = await fs.readFile(path.join(REPO_ROOT, 'assets/craft', cf), 'utf8');
    assert.ok(!/\bOpenDesign\b/.test(body), `Craft file ${cf} should not contain upstream OpenDesign brand`);
    assert.ok(!body.includes('lint-artifact'), `Craft file ${cf} should not mention dead lint-artifact CLI`);
  }
  const protoGuide = await loadCraftGuide('prototype');
  assert.ok(protoGuide.includes('Animation discipline craft rules'), 'Prototype craft guide must include animation-discipline');
  assert.ok(protoGuide.includes('Accessibility baseline craft rules'), 'Prototype craft guide must include accessibility-baseline');

  // B5: all 35 built-in design systems have real descriptions and zero unused files
  assert.equal(catalog.designSystems.length, 35);
  for (const ds of catalog.designSystems) {
    assert.ok(ds.description.trim().length >= 12, `Design system ${ds.slug} needs a real description`);
    assert.ok(!ds.description.startsWith('Bundled OpenDesign package'), `Design system ${ds.slug} still has stub description`);
    const dsDir = path.join(REPO_ROOT, 'assets/design-systems', ds.slug);
    for (const removed of ['DESIGN-zh.md', 'USAGE.md', 'design-tokens.json', 'tailwind-v4.css']) {
      await assert.rejects(
        () => fs.access(path.join(dsDir, removed)),
        `${ds.slug}/${removed} should have been removed`
      );
    }
  }

  // B6: schemaDigest deleted; GenUISurfaceCard renders confirmation kind distinctly
  await assert.rejects(() => fs.access(path.join(REPO_ROOT, 'packages/open-design-kit/src/genui/schemaDigest.ts')));
  const confirmHtml = renderToStaticMarkup(
    React.createElement(GenUISurfaceCard, {
      spec: {
        id: 'confirm-1',
        kind: 'confirmation',
        title: '确认进入高保真原型阶段？',
        options: [
          { id: 'yes', label: '确认进入' },
          { id: 'revise', label: '先调整线框' },
        ],
      },
      onRespond: () => {},
    })
  );
  assert.ok(confirmHtml.includes('data-genui-kind="confirmation"'));
  assert.ok(confirmHtml.includes('确认并继续'));

  // Zero-option confirmation card must remain clickable (not permanently disabled)
  const emptyConfirmHtml = renderToStaticMarkup(
    React.createElement(GenUISurfaceCard, {
      spec: {
        id: 'confirm-empty',
        kind: 'confirmation',
        title: '确认按当前方案继续？',
        options: [],
      },
      onRespond: () => {},
    })
  );
  assert.ok(emptyConfirmHtml.includes('确认并继续'));
  assert.ok(!emptyConfirmHtml.includes('disabled=""'), 'Zero-option confirmation CTA must not be permanently disabled');

  // B7: sketch-model stripped of v1 non-Excalidraw code and rebranded
  const sketchModelSrc = await fs.readFile(
    path.join(REPO_ROOT, 'packages/open-design-kit/src/sketch/sketch-model.ts'),
    'utf8'
  );
  assert.ok(!sketchModelSrc.includes('parseSketchDocument'));
  assert.ok(!sketchModelSrc.includes('isSketchJsonFileName'));
  assert.ok(!sketchModelSrc.includes('https://open-design.ai/sketch'));
  assert.ok(sketchModelSrc.includes('hidesign/sketch'));

  // B8: 522 MB upstream clone removed
  await assert.rejects(() => fs.access(path.join(REPO_ROOT, 'open-design')));

  // A9: dead exports / enum values removed
  const sharedSrc = await fs.readFile(path.join(REPO_ROOT, 'packages/shared/src/index.ts'), 'utf8');
  const orchestratorSrc = await fs.readFile(path.join(REPO_ROOT, 'packages/agent-core/src/orchestrator.ts'), 'utf8');
  const exportersSrc = await fs.readFile(path.join(REPO_ROOT, 'apps/web/src/lib/exporters.ts'), 'utf8');
  const collabHubSrc = await fs.readFile(path.join(REPO_ROOT, 'apps/web/src/lib/collabHub.ts'), 'utf8');
  assert.ok(!sharedSrc.includes("'wireframe_html'"));
  assert.ok(!sharedSrc.includes("'tokens_css'"));
  assert.ok(!sharedSrc.includes('schemaDigest'));
  assert.ok(!orchestratorSrc.includes('export async function runCloudDesignAgent'));
  assert.ok(!exportersSrc.includes('export const buildTweaksOverridesCss'));
  assert.ok(!collabHubSrc.includes('isCollabWebSocketEnabled'));
  assert.ok(!collabHubSrc.includes('verifyCollabTicket'));
  assert.ok(!collabHubSrc.includes('getCollabRoomPeers'));
  assert.ok(typeof buildReactAppRouter === 'function');

  // A10: README attributions, .env.example, and repo hygiene
  const readmeAttributions = await fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
  assert.ok(!readmeAttributions.includes('owner-anchor.ts'), 'Nonexistent owner-anchor.ts must not appear in README');
  assert.ok(!readmeAttributions.includes('preview-pool'), 'Removed preview-pool must not appear in README');
  assert.ok(readmeAttributions.includes('MiSans'), 'MiSans font attribution must exist in README');
  assert.ok(readmeAttributions.includes('anthropics/skills'), 'Anthropic skills attribution must exist in README');
  assert.ok(readmeAttributions.includes('impeccable'), 'Impeccable attribution must exist in README');
  assert.ok(readmeAttributions.includes('refero_skill'), 'refero_skill attribution must exist in README');

  const envExample = await fs.readFile(path.join(REPO_ROOT, '.env.example'), 'utf8');
  for (const key of [
    'HIDESIGN_DATA_DIR',
    'HIDESIGN_TRUST_PROXY',
    'HIDESIGN_TRUST_PROXY_ADMIN_USERS',
    'HIDESIGN_AUTH_SECRET',
    'POSTGRES_PASSWORD',
    'SMTP_HELO_HOST',
    'SMTP_TLS_REJECT_UNAUTHORIZED',
    'RESEND_API_BASE_URL',
    'NEXT_PUBLIC_APP_URL',
  ]) {
    assert.ok(envExample.includes(key), `.env.example must document ${key}`);
  }

  for (const junk of ['.DS_Store', 'assets/.DS_Store', 'assets/skills/.DS_Store', 'apps/.DS_Store']) {
    await assert.rejects(() => fs.access(path.join(REPO_ROOT, junk)), `Junk file ${junk} should be removed`);
  }
  const gitignore = await fs.readFile(path.join(REPO_ROOT, '.gitignore'), 'utf8');
  assert.ok(gitignore.includes('*.tsbuildinfo') && gitignore.includes('.DS_Store'));
});
