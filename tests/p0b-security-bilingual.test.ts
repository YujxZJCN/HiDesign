import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import {
  applyProjectPatch,
  formatLocalizedNotification,
  normalizeProjectScreens,
  translateUiText,
  type NotificationRecord,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  addWorkspaceMemberByEmail,
  createNewProject,
  duplicateProject,
  encryptSecret,
  getPersistentWorkspaceUsage,
  getWorkspaceByokConfig,
  readLocalMailOutbox,
  recordIncrementalWorkspaceTokens,
  reencryptSecretPayload,
  registerUser,
  reservePersistentWorkspaceRunQuota,
  rotateAllWorkspaceVaultKeys,
  saveProject,
  saveWorkspaceByokSecret,
  sendMentionNotificationEmail,
  sendPasswordChangedEmail,
  sendPasswordResetEmail,
  SESSION_COOKIE_NAME,
  updateProjectShareSettings,
  updateUserProfile,
} from '../packages/db/src/index.ts';
import {
  buildPrototypeSandboxCspContent,
  injectHiDesignPreviewBridges,
} from '../packages/open-design-kit/src/edit-mode/index.ts';
import {
  buildClonedDesignSystemName,
  createCustomDesignSystem,
  resetMemoryRateLimitsForTests,
  startAgentRun,
} from '../packages/agent-core/src/index.ts';
import { middleware as csrfMiddleware } from '../apps/web/middleware.ts';
import {
  guardIncomingRequestBodyBytes,
  stampVerifiedSocketIpHeader,
} from '../apps/web/server.mjs';
import { POST as authLoginPost } from '../apps/web/app/api/auth/login/route.ts';
import { POST as forgotPasswordPost } from '../apps/web/app/api/auth/forgot-password/route.ts';
import { POST as projectCommentsPost } from '../apps/web/app/api/projects/[id]/comments/route.ts';
import { GET as projectGet, POST as projectActionPost, PUT as projectPut } from '../apps/web/app/api/projects/[id]/route.ts';
import { GET as shareGet, POST as sharePost } from '../apps/web/app/api/share/[slug]/route.ts';
import { DELETE as workspaceDelete } from '../apps/web/app/api/workspaces/[id]/route.ts';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  API_BODY_LIMIT_IMPORT_BYTES,
  API_BODY_LIMIT_MULTIMODAL_BYTES,
  readJsonBodyWithLimit,
  resolveApiBodyLimitBytes,
} from '../apps/web/src/lib/requestBodyLimit.ts';
import {
  attachVerifiedSocketIp,
  extractClientIp,
  INTERNAL_SOCKET_IP_HEADER,
  INTERNAL_SOCKET_SIG_HEADER,
} from '../apps/web/src/lib/requestClientIp.ts';
import {
  sanitizePublicProject,
  SHARE_PASSCODE_HEADER_NAME,
} from '../apps/web/src/lib/publicShare.ts';
import { buildVersionPreviewSrcDoc } from '../apps/web/src/lib/versionPreviewDoc.ts';
import { buildPrototypeThumbnailSrcDoc } from '../apps/web/src/lib/thumbnailScale.ts';
import { buildInteractiveMultiPageBundleHtml } from '../apps/web/src/lib/exporters.ts';
import { buildCompactProjectSyncPatch } from '../apps/web/src/lib/collabHub.ts';
import { I18nProvider } from '../apps/web/src/lib/i18n.tsx';
import { ShareHandoffModal } from '../apps/web/src/components/StudioModals.tsx';

const ROOT = process.cwd();

async function withIsolatedEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<T>
): Promise<T> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-p0b-'));
  const keys = new Set([
    'HIDESIGN_DATA_DIR',
    'DATABASE_URL',
    'NODE_ENV',
    'HIDESIGN_AUTH_MODE',
    'HIDESIGN_ACCESS_PASSWORD',
    'HIDESIGN_ENCRYPTION_KEY',
    'HIDESIGN_TRUST_PROXY',
    'HIDESIGN_TRUST_PROXY_USER_HEADER',
    'HIDESIGN_DAILY_RUN_LIMIT',
    'HIDESIGN_ALLOW_SIGNUP',
    'HIDESIGN_EMAIL_NOTIFICATIONS',
    ...Object.keys(overrides),
  ]);
  const saved = new Map<string, string | undefined>();
  for (const k of keys) {
    saved.set(k, process.env[k]);
  }
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn(tmpDir);
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

test('P0-B1: extractClientIp enforces isReverseProxyTrusted(), verifies HMAC socket IP from server.mjs, isolates direct clients, and throttles distributed password brute-force', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'password',
      HIDESIGN_ACCESS_PASSWORD: 'Correct-Horse-Battery-Staple-99!',
      HIDESIGN_AUTH_RATE_LIMIT_PER_MIN: '3',
      HIDESIGN_TRUST_PROXY: undefined,
      HIDESIGN_TRUST_PROXY_USER_HEADER: undefined,
    },
    async () => {
      // 1. Untrusted X-Forwarded-For & forged X-HiDesign-Socket-Ip headers are strictly ignored
      const spoof1 = new Request('http://localhost:3000/api/auth/login', {
        headers: {
          'x-forwarded-for': '198.51.100.10',
          'x-real-ip': '198.51.100.10',
          [INTERNAL_SOCKET_IP_HEADER]: '198.51.100.99',
          [INTERNAL_SOCKET_SIG_HEADER]: 'deadbeef'.repeat(8),
        },
      });
      assert.equal(extractClientIp(spoof1), 'local');

      // Trusted proxy mode honors X-Forwarded-For first IP
      assert.equal(extractClientIp(spoof1, { HIDESIGN_TRUST_PROXY: 'true' }), '198.51.100.10');

      // server.mjs stampVerifiedSocketIpHeader strips spoofed XFF and signs real socket IP
      const fakeIncoming = {
        headers: {
          'x-forwarded-for': '8.8.8.8',
          [INTERNAL_SOCKET_IP_HEADER]: '9.9.9.9',
        } as Record<string, string>,
        socket: { remoteAddress: '::ffff:203.0.113.42' },
      };
      stampVerifiedSocketIpHeader(fakeIncoming);
      assert.equal(fakeIncoming.headers['x-forwarded-for'], undefined);
      const verifiedReq = new Request('http://localhost:3000/api/auth/login', {
        headers: fakeIncoming.headers,
      });
      assert.equal(extractClientIp(verifiedReq), '203.0.113.42');

      // 2. Attacker rotating random X-Forwarded-For headers from one direct socket IP CANNOT bypass login rate limit
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const req = attachVerifiedSocketIp(
          new Request('http://localhost:3000/api/auth/login', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-forwarded-for': `10.0.${attempt}.${attempt}`,
            },
            body: JSON.stringify({ password: 'wrong-password' }),
          }),
          '192.0.2.50'
        );
        const res = await authLoginPost(req);
        assert.equal(res.status, 401);
      }
      const fourthSpoofed = attachVerifiedSocketIp(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': '10.0.99.99',
          },
          body: JSON.stringify({ password: 'wrong-password' }),
        }),
        '192.0.2.50'
      );
      const fourthRes = await authLoginPost(fourthSpoofed);
      assert.equal(fourthRes.status, 429, 'Spoofed X-Forwarded-For must not bypass per-socket rate limit');

      // 3. Another direct-connect user on a different socket IP (192.0.2.51) is NOT locked out!
      const legitimateNeighbor = attachVerifiedSocketIp(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'Correct-Horse-Battery-Staple-99!' }),
        }),
        '192.0.2.51'
      );
      const neighborRes = await authLoginPost(legitimateNeighbor);
      assert.equal(neighborRes.status, 200, 'Direct-connect neighbor IP must not share a locked bucket');

      // 4. Distributed botnet across many distinct IPs triggers password-mode global failed-attempt backoff
      let sawGlobal429 = false;
      for (let bot = 1; bot <= 25; bot += 1) {
        const botReq = attachVerifiedSocketIp(
          new Request('http://localhost:3000/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: 'botnet-wrong-password' }),
          }),
          `198.18.0.${bot}`
        );
        const botRes = await authLoginPost(botReq);
        if (botRes.status === 429) {
          sawGlobal429 = true;
          break;
        }
      }
      assert.equal(sawGlobal429, true, 'Distributed multi-IP wrong-password flood must hit global 429 backoff');
    }
  );
});

test('P0-B2: Tiered streaming request-body byte limits abort with 413 Payload Too Large before full memory buffering', async () => {
  assert.equal(resolveApiBodyLimitBytes('/api/auth/login', 'POST'), API_BODY_LIMIT_AUTH_BYTES);
  assert.equal(resolveApiBodyLimitBytes('/api/share/demo-slug', 'POST'), API_BODY_LIMIT_AUTH_BYTES);
  assert.equal(resolveApiBodyLimitBytes('/api/assets/import', 'POST'), API_BODY_LIMIT_IMPORT_BYTES);
  assert.equal(resolveApiBodyLimitBytes('/api/agent/stream', 'POST'), API_BODY_LIMIT_MULTIMODAL_BYTES);
  assert.equal(resolveApiBodyLimitBytes('/api/projects', 'GET'), null);

  // 1. Streaming ReadableStream without Content-Length cancels mid-stream BEFORE pulling trailing chunks!
  let chunksPulled = 0;
  const totalChunks = 12; // 12 * 16 KB = 192 KB (> 64 KB limit)
  const chunkPayload = new Uint8Array(16 * 1024).fill(0x61);
  const streamingBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled > totalChunks) {
        controller.close();
        return;
      }
      controller.enqueue(chunkPayload);
    },
  });

  const streamReq = new Request('http://localhost:3000/api/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept-Language': 'en-US',
    },
    body: streamingBody,
    // @ts-expect-error Node fetch duplex option required for streaming Request bodies
    duplex: 'half',
  });

  const streamRes = await readJsonBodyWithLimit(streamReq, { maxBytes: API_BODY_LIMIT_AUTH_BYTES });
  assert.equal(streamRes.ok, false);
  if (!streamRes.ok) {
    assert.equal(streamRes.status, 413);
    const errJson = (await streamRes.response.json()) as { error: string; code: string; maxBytes: number };
    assert.equal(errJson.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(errJson.maxBytes, 64 * 1024);
    assert.match(errJson.error, /exceeds size limit/i);
  }
  assert.ok(
    chunksPulled <= 6,
    `Stream must cancel early around 80KB without buffering all 12 chunks (pulled ${chunksPulled})`
  );

  // 2. server.mjs guardIncomingRequestBodyBytes rejects oversized Content-Length immediately with 413
  let recordedStatus = 0;
  let recordedBody = '';
  const mockReq = {
    url: '/api/share/public-slug',
    method: 'POST',
    headers: {
      host: 'localhost:3000',
      'content-length': String(128 * 1024),
    },
    resume() {},
    destroy() {},
    emit() {
      return false;
    },
  };
  const mockRes = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status: number) {
      recordedStatus = status;
      this.headersSent = true;
    },
    end(payload: string) {
      recordedBody = payload;
      this.writableEnded = true;
    },
  };
  const intercepted = guardIncomingRequestBodyBytes(mockReq, mockRes);
  assert.equal(intercepted, true);
  assert.equal(recordedStatus, 413);
  assert.match(recordedBody, /PAYLOAD_TOO_LARGE/);
});

test('P0-B3: Prototype sandbox srcdoc CSP enforces 4-CDN font allowlist (no wildcard font-src https:), honors project allowExternalAssets escape hatch, and binds explicit parentOrigin', async () => {
  const strictCsp = buildPrototypeSandboxCspContent({ allowExternalAssets: false });
  assert.ok(strictCsp.includes("connect-src 'none'"));
  assert.ok(strictCsp.includes('https://fonts.googleapis.com'));
  assert.ok(strictCsp.includes('https://fonts.gstatic.com'));
  assert.ok(strictCsp.includes('https://fonts.bunny.net'));
  assert.ok(strictCsp.includes('https://use.typekit.net'));
  assert.ok(strictCsp.includes('https://fonts.font.im'));
  assert.equal(
    /font-src[^;]*\shttps:(?:\s|;|$)/.test(strictCsp),
    false,
    'Strict CSP must NEVER contain wildcard font-src https:'
  );
  assert.equal(
    /img-src[^;]*\shttps:(?:\s|;|$)/.test(strictCsp),
    false,
    'Strict CSP must block external tracking images by default'
  );

  // Injected into both live preview bridges and Version Studio preview docs
  const injectedStrict = injectHiDesignPreviewBridges('<!doctype html><html><head></head><body>Hi</body></html>', {
    parentOrigin: 'https://design.company.example',
  });
  assert.ok(injectedStrict.includes('id="hidesign-sandbox-csp"'));
  assert.ok(injectedStrict.includes('"https://design.company.example"'));

  const vdiffStrict = buildVersionPreviewSrcDoc(
    '<!doctype html><html><head></head><body>V1</body></html>',
    ':root {}',
    { densityScale: 1, fontMood: 'design-system', darkMode: false },
    'slot-a'
  );
  assert.ok(vdiffStrict.includes('id="hidesign-sandbox-csp"'));

  // Escape hatch: allowExternalAssets=true relaxes HTTPS assets while keeping object/base/form/frame locked
  const relaxedCsp = buildPrototypeSandboxCspContent({ allowExternalAssets: true });
  assert.ok(/img-src[^;]*\shttps:/.test(relaxedCsp));
  assert.ok(/font-src[^;]*\shttps:/.test(relaxedCsp));
  assert.ok(relaxedCsp.includes("object-src 'none'"));
  assert.ok(relaxedCsp.includes("base-uri 'none'"));

  // allowExternalAssets persists cleanly through normalizeProjectScreens & applyProjectPatch
  const baseProj: ProjectRecord = normalizeProjectScreens({
    id: 'p-csp',
    workspaceId: 'ws-csp',
    name: 'CSP Project',
    slug: 'csp',
    activeStage: 'prototype',
    productGraph: {
      brief: 'CSP',
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-greybox',
      prototypeTemplateSlug: 'web-prototype',
      prototypeConfig: {
        architecture: 'single-spa',
        entryFilePath: 'index.html',
        allowExternalAssets: true,
      },
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [],
    },
    sketchSceneJson: '{}',
    activeScreenFilePath: 'index.html',
    files: { 'index.html': '<!doctype html><html><body>1</body></html>' },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    shareSlug: 's-csp',
    updatedAt: '2026-12-26T00:00:00.000Z',
  });
  assert.equal(baseProj.productGraph.prototypeConfig?.allowExternalAssets, true);
  const patchedProj = applyProjectPatch(baseProj, {
    productGraph: {
      ...baseProj.productGraph,
      prototypeConfig: {
        architecture: 'single-spa',
        allowExternalAssets: false,
      },
    },
  });
  assert.equal(patchedProj.productGraph.prototypeConfig?.allowExternalAssets, false);

  // Preview host files pass explicit parentOrigin derived from window.location.origin
  const [rightWsSrc, sharePageSrc] = await Promise.all([
    fs.readFile(path.join(ROOT, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(ROOT, 'apps/web/app/share/[slug]/page.tsx'), 'utf8'),
  ]);
  assert.match(rightWsSrc, /window\.location\?\.origin[\s\S]*?parentOrigin/);
  assert.match(sharePageSrc, /window\.location\?\.origin[\s\S]*?parentOrigin/);
});

test('P0-B4: docker-compose binds web port to 127.0.0.1 by default and vault:rotate-key smoothly upgrades none->accounts multi-model BYOK vaults', async () => {
  const composeYaml = await fs.readFile(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.ok(
    composeYaml.includes('"${HIDESIGN_BIND_ADDR:-127.0.0.1}:3000:3000"'),
    'docker-compose.yml must bind web 3000 to 127.0.0.1 by default'
  );
  assert.equal(composeYaml.includes('"3000:3000"'), false);

  await withIsolatedEnv(
    {
      NODE_ENV: 'development',
      HIDESIGN_AUTH_MODE: 'none',
      HIDESIGN_ENCRYPTION_KEY: undefined,
    },
    async () => {
      // 1. Seed multi-model BYOK vault in `none` mode (encrypted with default local dev fallback key)
      await saveWorkspaceByokSecret('ws-demo', {
        provider: 'openrouter',
        model: 'anthropic/claude-sonnet-4',
        apiKey: 'sk-or-v1-prod-upgrade-key-1111',
      });
      await saveWorkspaceByokSecret('ws-demo', {
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        apiKey: 'sk-ant-prod-upgrade-key-2222',
      });
      await saveWorkspaceByokSecret('ws-demo', {
        provider: 'local-claude',
        model: 'default',
        apiKey: '',
      });

      const strongProdKey = 'prod-strong-random-encryption-key-2026-abcdef012345';

      // 2. Switch to production accounts mode with strong key BEFORE rotation -> legacy fallback is blocked!
      process.env.NODE_ENV = 'production';
      process.env.HIDESIGN_AUTH_MODE = 'accounts';
      process.env.HIDESIGN_ENCRYPTION_KEY = strongProdKey;

      const beforeRotate = await getWorkspaceByokConfig('ws-demo', {
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
      });
      assert.equal(
        beforeRotate,
        undefined,
        'Production accounts mode must refuse unrotated dev-fallback ciphertexts'
      );

      // 3. Dry-run verifies decryptability without mutating vault.json
      const dryReport = await rotateAllWorkspaceVaultKeys({
        newKey: strongProdKey,
        dryRun: true,
      });
      assert.equal(dryReport.dryRun, true);
      assert.equal(dryReport.workspacesRotated, 1);
      assert.equal(dryReport.secretsRotated, 2);
      assert.equal(dryReport.usedLegacyFallbackCount, 2);

      // 4. Execute live rotation & verify idempotent 2nd run
      const liveReport = await rotateAllWorkspaceVaultKeys({
        newKey: strongProdKey,
      });
      assert.equal(liveReport.workspacesRotated, 1);
      assert.equal(liveReport.secretsRotated, 2);

      const secondRunReport = await rotateAllWorkspaceVaultKeys({
        newKey: strongProdKey,
      });
      assert.equal(secondRunReport.alreadyCurrentCount, 2);

      // Both cloud profiles now decrypt cleanly under strongProdKey in production accounts mode!
      const anthropicCfg = await getWorkspaceByokConfig('ws-demo', {
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
      });
      const openrouterCfg = await getWorkspaceByokConfig('ws-demo', {
        provider: 'openrouter',
        model: 'anthropic/claude-sonnet-4',
      });
      assert.equal(anthropicCfg?.apiKey, 'sk-ant-prod-upgrade-key-2222');
      assert.equal(openrouterCfg?.apiKey, 'sk-or-v1-prod-upgrade-key-1111');
    }
  );
});

test('P0-B5: Public share isolates internal team comments & @mention emails by default, and enforces pinnedVersionId, passcode, expiry, and allowComments controls', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_EMAIL_NOTIFICATIONS: 'true',
      HIDESIGN_TRUST_PROXY: 'true',
    },
    async () => {
      const owner = await registerUser({
        name: 'Alice',
        email: 'alice@share-sec.test',
        password: 'Password123!',
      });
      const bob = await registerUser({
        name: 'Bob',
        email: 'bob@share-sec.test',
        password: 'Password123!',
      });
      await addWorkspaceMemberByEmail(owner.user, owner.user.workspaceId, {
        email: bob.user.email,
        role: 'editor',
      });
      const ownerCookie = `hidesign_session=${encodeURIComponent(owner.token)}`;

      const proj = await createNewProject('内部保密评审台', '测试公开分享权限控制', {
        workspaceId: owner.user.workspaceId,
      });
      proj.versions = [
        {
          id: 'ver-v1-frozen',
          projectId: proj.id,
          parentVersionId: null,
          branchName: 'main',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: 'V1 对外评审定稿',
          content: '<!doctype html><html><body><h1>V1 Pinned Release</h1></body></html>',
          createdAt: '2026-12-25T10:00:00.000Z',
        },
      ];
      proj.files = {
        'index.html': '<!doctype html><html><body><h1>V2 Unreleased Internal WIP</h1></body></html>',
      };
      await saveProject(proj);

      // 1. Internal team member posts internal comment mentioning @Bob (triggers 1 internal email)
      const internalCmtRes = await projectCommentsPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: ownerCookie },
          body: JSON.stringify({
            filePath: 'index.html',
            body: '内部讨论：@Bob 下周迭代再开放暗色配置，暂不对外披露',
          }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(internalCmtRes.status, 201);

      // 2. Enable public share pinned to `ver-v1-frozen` + passcode `Review-2026`
      const enableRes = await projectActionPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: ownerCookie },
          body: JSON.stringify({
            action: 'update-share',
            shareEnabled: true,
            pinnedVersionId: 'ver-v1-frozen',
            passcode: 'Review-2026',
            allowComments: true,
          }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(enableRes.status, 200);
      const enabledJson = (await enableRes.json()) as { project: ProjectRecord };
      const slug = enabledJson.project.shareSlug;
      assert.equal(enabledJson.project.shareConfig?.hasPasscode, true);
      assert.equal(
        'passcodeHash' in (enabledJson.project.shareConfig || {}),
        false,
        'passcodeHash must NEVER be serialized to workspace clients'
      );

      // Editor PUT /api/projects/[id] cannot tamper with or clear shareConfig
      const putAttempt = await projectPut(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: ownerCookie },
          body: JSON.stringify({
            name: '内部保密评审台',
            shareConfig: { hasPasscode: false, passcodeHash: null },
          }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(putAttempt.status, 200);
      const checkWorkspaceGet = await projectGet(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          headers: { cookie: ownerCookie },
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      const checkWorkspaceJson = (await checkWorkspaceGet.json()) as { project: ProjectRecord };
      assert.equal(checkWorkspaceJson.project.shareConfig?.hasPasscode, true);

      // 3. Unauthenticated GET without passcode returns 401 SHARE_PASSCODE_REQUIRED with zero leaked data
      const lockedGet = await shareGet(
        new Request(`http://localhost:3000/api/share/${slug}`),
        { params: Promise.resolve({ slug }) }
      );
      assert.equal(lockedGet.status, 401);
      const lockedBody = (await lockedGet.json()) as Record<string, unknown>;
      assert.equal(lockedBody.code, 'SHARE_PASSCODE_REQUIRED');
      assert.equal('project' in lockedBody, false);

      // Wrong passcode rejected with 401
      const wrongUnlock = await sharePost(
        new Request(`http://localhost:3000/api/share/${slug}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.81' },
          body: JSON.stringify({ action: 'unlock', passcode: 'Wrong-Pass' }),
        }),
        { params: Promise.resolve({ slug }) }
      );
      assert.equal(wrongUnlock.status, 401);

      // Correct passcode unlocks, sets HttpOnly cookie, serves PINNED V1 HTML, and hides internal comments!
      const okUnlock = await sharePost(
        new Request(`http://localhost:3000/api/share/${slug}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.81' },
          body: JSON.stringify({ action: 'unlock', passcode: 'Review-2026' }),
        }),
        { params: Promise.resolve({ slug }) }
      );
      assert.equal(okUnlock.status, 200);
      const unlockCookie = (okUnlock.headers.get('set-cookie') || '').split(';')[0]!;
      assert.ok(unlockCookie.startsWith('hidesign_share_unlock='));
      const unlockedJson = (await okUnlock.json()) as {
        project: ProjectRecord;
        shareMeta: { isPinnedSnapshot: boolean; allowComments: boolean };
      };
      assert.equal(unlockedJson.shareMeta.isPinnedSnapshot, true);
      assert.ok(unlockedJson.project.files['index.html'].includes('V1 Pinned Release'));
      assert.equal(unlockedJson.project.files['index.html'].includes('V2 Unreleased'), false);
      assert.equal(
        unlockedJson.project.comments.length,
        0,
        'Internal team comments must be isolated from public share by default'
      );

      // 4. Guest posts review comment mentioning @Alice -> succeeds (201), visible on share, sends ZERO external emails!
      const outboxBeforeGuest = (await readLocalMailOutbox()).filter(
        (m) => m.kind === 'comment_mention'
      ).length;
      const guestCmtRes = await sharePost(
        new Request(`http://localhost:3000/api/share/${slug}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            cookie: unlockCookie,
            'x-forwarded-for': '203.0.113.82',
          },
          body: JSON.stringify({
            author: '外部合作方',
            filePath: 'index.html',
            text: '建议 @Alice 调整首屏标题字重',
          }),
        }),
        { params: Promise.resolve({ slug }) }
      );
      assert.equal(guestCmtRes.status, 201);
      const guestCmtJson = (await guestCmtRes.json()) as { project: ProjectRecord };
      assert.equal(guestCmtJson.project.comments.length, 1);
      assert.equal(
        'mentions' in guestCmtJson.project.comments[0],
        false,
        'Resolved internal member directory mentions must be stripped from public share response'
      );
      const outboxAfterGuest = (await readLocalMailOutbox()).filter(
        (m) => m.kind === 'comment_mention'
      ).length;
      assert.equal(
        outboxAfterGuest,
        outboxBeforeGuest,
        'Anonymous public share guest comments must NEVER trigger outbound @mention emails'
      );

      // 5. Disable guest comments -> POST comment returns 403 SHARE_COMMENTS_DISABLED
      await updateProjectShareSettings(proj.id, owner.user.workspaceId, {
        allowComments: false,
      });
      const disabledCmtRes = await sharePost(
        new Request(`http://localhost:3000/api/share/${slug}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [SHARE_PASSCODE_HEADER_NAME]: 'Review-2026',
            'x-forwarded-for': '203.0.113.83',
          },
          body: JSON.stringify({ author: 'Guest', text: 'Should be blocked' }),
        }),
        { params: Promise.resolve({ slug }) }
      );
      assert.equal(disabledCmtRes.status, 403);

      // 6. Expired share -> GET returns 410 Gone
      await updateProjectShareSettings(proj.id, owner.user.workspaceId, {
        expiresAt: '2020-01-01T00:00:00.000Z',
      });
      const expiredGet = await shareGet(
        new Request(`http://localhost:3000/api/share/${slug}`, {
          headers: { [SHARE_PASSCODE_HEADER_NAME]: 'Review-2026' },
        }),
        { params: Promise.resolve({ slug }) }
      );
      assert.equal(expiredGet.status, 410);
    }
  );
});

test('P0-B6: Atomic daily run quota reservation blocks concurrent bursts and bills tokens across step-level & mid-run aborts', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_DAILY_RUN_LIMIT: '2',
    },
    async () => {
      // 1. Fire 6 concurrent reservations against a 2-run daily cap -> strictly 2 allowed, 4 denied!
      const results = await Promise.all(
        Array.from({ length: 6 }, () => reservePersistentWorkspaceRunQuota('ws-atomic-quota'))
      );
      const allowedCount = results.filter((r) => r.allowed).length;
      const deniedCount = results.filter((r) => !r.allowed).length;
      assert.equal(allowedCount, 2);
      assert.equal(deniedCount, 4);

      const usageAfterBurst = await getPersistentWorkspaceUsage('ws-atomic-quota');
      assert.equal(usageAfterBurst.agentRuns, 2);
      assert.equal(usageAfterBurst.remainingRuns, 0);

      // 2. Step-level token persistence survives mid-run user Stop (abort)
      const proj = await createNewProject('Token Accounting Project', 'Step billing', {
        workspaceId: 'ws-abort-billing',
      });
      const preReserve = await reservePersistentWorkspaceRunQuota('ws-abort-billing');
      assert.equal(preReserve.allowed, true);

      let settledResolve!: () => void;
      const settledDone = new Promise<void>((resolve) => {
        settledResolve = resolve;
      });

      const { run } = startAgentRun({
        project: proj,
        request: {
          projectId: proj.id,
          stage: 'idea',
          prompt: '生成方案并在中途点击停止',
        },
        workspaceId: 'ws-abort-billing',
        persistProject: async (_before, res) => res.project,
        onStepTokenUsage: async (stepTokens) => {
          await recordIncrementalWorkspaceTokens('ws-abort-billing', stepTokens);
        },
        onSettled: async () => {
          settledResolve();
        },
        executeRun: async (_project, _req, emit, signal, _ovr, _actor, _onAct, onStepTokens) => {
          // Step 1 finishes and reports 1,450 consumed tokens
          onStepTokens?.(1450);
          emit({ type: 'text_delta', delta: '已完成第一步推理...' });
          // Step 2 hangs until user aborts
          await new Promise<void>((_res, rej) => {
            signal?.addEventListener('abort', () => rej(new Error('Aborted by user')), {
              once: true,
            });
          });
          throw new Error('unreachable');
        },
      });

      // Wait briefly for Step 1 to report tokens, then cancel run (simulating Stop button)
      await new Promise((r) => setTimeout(r, 30));
      const { cancelAgentRun } = await import('../packages/agent-core/src/runManager.ts');
      cancelAgentRun(run.runId, 'ws-abort-billing');
      await settledDone;

      const billedUsage = await getPersistentWorkspaceUsage('ws-abort-billing');
      assert.equal(billedUsage.agentRuns, 1, 'Aborted run must keep its pre-reserved run count');
      assert.equal(billedUsage.estimatedTokens, 1450, 'Step 1 tokens must be billed despite Step 2 abort');
    }
  );
});

test('P0-B7: Remaining 4 bilingual gaps — preferredLocale emails, CSRF 403 i18n, cloned Design System (Copy), and nested 「」 notification titles', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_EMAIL_NOTIFICATIONS: 'true',
      HIDESIGN_TRUST_PROXY: 'true',
    },
    async () => {
      // 1. Direct bilingual mailer templates + user preferredLocale end-to-end
      const enResetMail = await sendPasswordResetEmail({
        to: 'en-user@studio.test',
        userName: 'Claire',
        resetUrl: 'https://studio.test/reset-password?token=abc',
        expiresInMinutes: 30,
        locale: 'en',
      });
      assert.equal(enResetMail.ok, true);

      const enChangedMail = await sendPasswordChangedEmail({
        to: 'en-user@studio.test',
        userName: 'Claire',
        locale: 'en',
      });
      assert.equal(enChangedMail.ok, true);

      const enMentionMail = await sendMentionNotificationEmail({
        to: 'en-user@studio.test',
        recipientName: 'Claire',
        actorName: 'Lin',
        projectName: 'Cold Chain Hub',
        screenFilePath: 'index.html',
        commentBody: 'Please @Claire check the header typography',
        projectUrl: 'https://studio.test/p/proj-1',
        locale: 'en',
      });
      assert.ok(enMentionMail?.ok);

      // Register an English-preferred member and trigger forgot-password (even from a zh request header, user.preferredLocale='en' wins!)
      const enMember = await registerUser({
        name: 'Claire',
        email: 'claire@bilingual.test',
        password: 'Password123!',
        preferredLocale: 'en',
      });
      assert.equal(enMember.user.preferredLocale, 'en');
      const updatedEn = await updateUserProfile(enMember.user, { preferredLocale: 'en' });
      assert.equal(updatedEn.preferredLocale, 'en');

      const forgotRes = await forgotPasswordPost(
        new Request('http://localhost:3000/api/auth/forgot-password', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept-Language': 'zh-CN',
            'x-forwarded-for': '198.51.100.201',
          },
          body: JSON.stringify({ email: 'claire@bilingual.test' }),
        })
      );
      assert.equal(forgotRes.status, 200);

      const outbox = await readLocalMailOutbox();
      const claireForgotMail = outbox.find(
        (m) => m.kind === 'password_reset' && m.to === 'claire@bilingual.test'
      );
      assert.ok(claireForgotMail);
      assert.match(claireForgotMail.subject, /Reset your sign-in password/);
      assert.match(claireForgotMail.html || '', /<html lang="en">/);

      const mentionEntry = outbox.find(
        (m) => m.kind === 'comment_mention' && m.to === 'en-user@studio.test'
      );
      assert.ok(mentionEntry);
      assert.match(mentionEntry.subject, /Lin mentioned you in "Cold Chain Hub"/);

      // 2. CSRF 403 error dictionary & localized middleware response
      assert.equal(
        translateUiText('跨站请求已被安全策略拦截（Origin/Host 不同源）', 'en'),
        'Cross-origin request blocked by security policy (Origin/Host mismatch)'
      );
      const csrfNextReq = new NextRequest('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: {
          host: 'localhost:3000',
          origin: 'https://evil.attacker.example',
          'accept-language': 'en-US,en;q=0.9',
        },
      });
      const csrfRes = csrfMiddleware(csrfNextReq);
      assert.equal(csrfRes.status, 403);
      const csrfJson = (await csrfRes.json()) as { error: string; code: string };
      assert.equal(csrfJson.code, 'CSRF_ORIGIN_MISMATCH');
      assert.equal(
        csrfJson.error,
        'Cross-origin request blocked by security policy (Origin/Host mismatch)'
      );

      // 3. Cloned Design System locale suffix: `(Copy)` / `(Copy 2)` in EN vs `（副本）` in ZH
      const existingEn = new Set<string>(['claude (copy)']);
      assert.equal(buildClonedDesignSystemName('Claude', new Set(), 'en'), 'Claude (Copy)');
      assert.equal(buildClonedDesignSystemName('Claude (Copy)', existingEn, 'en'), 'Claude (Copy 2)');
      assert.equal(buildClonedDesignSystemName('Claude', new Set(), 'zh'), 'Claude（副本）');

      const clonedEnDs = await createCustomDesignSystem(
        { cloneFromSlug: 'claude', locale: 'en' },
        'ws-clone-en'
      );
      assert.match(clonedEnDs.name, /\(Copy\)$/);
      const clonedEnDs2 = await createCustomDesignSystem(
        { cloneFromSlug: 'claude', locale: 'en' },
        'ws-clone-en'
      );
      assert.match(clonedEnDs2.name, /\(Copy 2\)$/);

      // 4. Structured & greedy notification title localization NEVER truncates on nested `」`
      const trickyProjName = '「星河」冷链调度台 · 第二期';
      const trickyWsName = '「极昼」设计中台';

      const mentionNtf: NotificationRecord = {
        id: 'ntf-tricky-1',
        userId: 'u-1',
        workspaceId: 'ws-1',
        workspaceName: trickyWsName,
        type: 'comment_mention',
        title: `陈工 在「${trickyProjName}」中 @提到了你`,
        body: '请确认弹窗层级',
        actorName: '陈工',
        projectId: 'p-1',
        projectName: trickyProjName,
        meta: { isPublicShare: false },
        readAt: null,
        createdAt: new Date().toISOString(),
      };
      const localizedMention = formatLocalizedNotification(mentionNtf, 'en');
      assert.equal(
        localizedMention.title,
        `陈工 mentioned you in "${trickyProjName}"`
      );
      // Even legacy persisted string translation without structured meta preserves full nested `」` title!
      assert.equal(
        translateUiText(mentionNtf.title, 'en'),
        `陈工 mentioned you in "${trickyProjName}"`
      );

      const wsAddNtf: NotificationRecord = {
        id: 'ntf-tricky-2',
        userId: 'u-1',
        workspaceId: 'ws-1',
        workspaceName: trickyWsName,
        type: 'member_added',
        title: `Alice 将你加入了空间「${trickyWsName}」`,
        body: '你的空间角色为「编辑者」，可在右上角账户与空间管理中随时切换进入。',
        actorName: 'Alice',
        meta: { roleLabel: '编辑者' },
        readAt: null,
        createdAt: new Date().toISOString(),
      };
      const localizedWsAdd = formatLocalizedNotification(wsAddNtf, 'en');
      assert.equal(
        localizedWsAdd.title,
        `Alice added you to workspace "${trickyWsName}"`
      );
      assert.match(localizedWsAdd.body, /Your role is "Editor"/);
      assert.equal(
        translateUiText(wsAddNtf.title, 'en'),
        `Alice added you to workspace "${trickyWsName}"`
      );
    }
  );
});

test('P0-B8 (Review Regressions): password-mode lockout blocks valid-password oracle, chunked >64KB guard never crashes without error listener, workspace DELETE enforces 64KB cap, 5 preview hosts enforce CSP/parentOrigin, and deleted pinnedVersionId fails closed', async () => {
  // 1. Password-mode global failure lockout must block even the VALID password once globalFailLimit is reached (zero 200-vs-429 oracle)
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'password',
      HIDESIGN_ACCESS_PASSWORD: 'TopSecretStudioPassword#2026',
      HIDESIGN_AUTH_RATE_LIMIT_PER_MIN: '5',
    },
    async () => {
      resetMemoryRateLimitsForTests();
      // globalFailLimit = Math.max(5 * 4, 20) = 20
      for (let i = 1; i <= 20; i += 1) {
        const req = attachVerifiedSocketIp(
          new Request('http://localhost:3000/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: `wrong-guess-${i}` }),
          }),
          `198.51.100.${i}`
        );
        const res = await authLoginPost(req);
        assert.equal(res.status, 401);
      }

      // Attempt #21 from a brand-new IP with the ACTUAL CORRECT PASSWORD MUST return 429, NEVER 200!
      const oracleReq = attachVerifiedSocketIp(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'TopSecretStudioPassword#2026' }),
        }),
        '203.0.113.250'
      );
      const oracleRes = await authLoginPost(oracleReq);
      assert.equal(
        oracleRes.status,
        429,
        'Locked-out password window must reject even the valid password before verification (no 200-vs-429 oracle)'
      );
    }
  );

  // 2. Real chunked Transfer-Encoding (>64KB, no Content-Length) against guardIncomingRequestBodyBytes with 0 error listeners returns 413 cleanly
  const chunkServer = http.createServer((req, res) => {
    if (guardIncomingRequestBodyBytes(req, res)) return;
    setTimeout(() => {
      req.on('data', () => {});
    }, 5);
  });
  await new Promise<void>((resolve) => chunkServer.listen(0, '127.0.0.1', () => resolve()));
  try {
    const addr = chunkServer.address() as { port: number };
    const chunkedResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          path: '/api/auth/login',
          method: 'POST',
          headers: {
            'Transfer-Encoding': 'chunked',
            'Content-Type': 'application/json',
            'x-hidesign-locale': 'en',
          },
        },
        (res) => {
          let acc = '';
          res.on('data', (c) => {
            acc += c.toString();
          });
          res.on('end', () => resolve({ status: res.statusCode || 0, body: acc }));
        }
      );
      req.on('error', reject);
      req.write(`{"password":"${'a'.repeat(40_000)}`);
      setTimeout(() => {
        req.write(`${'b'.repeat(40_000)}"}`);
        req.end();
      }, 15);
    });
    assert.equal(chunkedResult.status, 413);
    assert.match(chunkedResult.body, /PAYLOAD_TOO_LARGE/);
    assert.match(chunkedResult.body, /Request payload exceeds size limit/);
  } finally {
    await new Promise<void>((resolve) => chunkServer.close(() => resolve()));
  }

  // 3. DELETE /api/workspaces/[id] enforces 64KB streaming limit instead of unguarded request.text()
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_ENCRYPTION_KEY: 'p0b8-strong-encryption-secret-key-2026-verified',
    },
    async () => {
      const reg = await registerUser({
        email: 'ws-del-limit@example.com',
        name: 'WS Limit Owner',
        password: 'StrongPassword#2026',
      });
      let chunksPulled = 0;
      const hugeDeleteStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          if (chunksPulled > 20) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(16 * 1024).fill(65));
        },
      });
      const delRes = await workspaceDelete(
        new Request(`http://localhost:3000/api/workspaces/${reg.user.workspaceId}`, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            cookie: `${SESSION_COOKIE_NAME}=${reg.token}`,
          },
          body: hugeDeleteStream,
          // @ts-expect-error Node fetch duplex option for streaming body
          duplex: 'half',
        }),
        { params: Promise.resolve({ id: reg.user.workspaceId }) }
      );
      assert.equal(delRes.status, 413);
      assert.ok(chunksPulled <= 6, `Expected early abort <= 6 chunks, pulled ${chunksPulled}`);
    }
  );

  // 4. All 5 preview hosts inject CSP + honor allowExternalAssets + bind explicit PARENT_ORIGIN in bridge.ts & versionPreviewDoc.ts
  const sampleHtml = '<!doctype html><html><head></head><body><h1>Preview</h1></body></html>';
  const strictThumb = buildPrototypeThumbnailSrcDoc({
    html: sampleHtml,
    allowExternalAssets: false,
  });
  assert.ok(strictThumb.includes('id="hidesign-sandbox-csp"'));
  assert.ok(strictThumb.includes("connect-src 'none'"));
  const relaxedThumb = buildPrototypeThumbnailSrcDoc({
    html: sampleHtml,
    allowExternalAssets: true,
  });
  assert.ok(relaxedThumb.includes('connect-src https:'));

  const editBridgeDoc = injectHiDesignPreviewBridges(sampleHtml, {
    editModeEnabled: true,
    parentOrigin: 'https://studio.hidesign.example',
  });
  assert.ok(
    editBridgeDoc.includes('var PARENT_ORIGIN = "https://studio.hidesign.example"'),
    'Direct Edit bridge.ts must bind explicit PARENT_ORIGIN'
  );

  const vdiffDoc = buildVersionPreviewSrcDoc(sampleHtml, '', undefined, 'preview', {
    parentOrigin: 'https://studio.hidesign.example',
    allowExternalAssets: true,
  });
  assert.ok(vdiffDoc.includes('var PARENT_ORIGIN = "https://studio.hidesign.example"'));
  assert.ok(vdiffDoc.includes('connect-src https:'));

  // 5. Public share pinnedVersionId fails closed (410 Gone) when pinned version is deleted, duplicateProject clears shareConfig, and ShareHandoffModal SSR renders controls
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const proj = await createNewProject('锁定版本删除防泄密', '验证 P0-B5 闭合失败', {
      workspaceId: 'ws-demo',
      stage: 'prototype',
    });
    const saved = await saveProject({
      ...proj,
      files: { 'index.html': '<!doctype html><html><body>SECRET DRAFT V2</body></html>' },
      versions: [
        {
          id: 'ver-approved-v1',
          projectId: proj.id,
          parentVersionId: null,
          branchName: 'main',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: 'Approved v1',
          content: '<!doctype html><html><body>PUBLIC APPROVED V1</body></html>',
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const shared = await updateProjectShareSettings(saved.id, 'ws-demo', {
      shareEnabled: true,
      pinnedVersionId: 'ver-approved-v1',
      passcode: 'review-2026',
      allowComments: false,
    });
    assert.ok(shared);

    // Interactive bundle export respects allowExternalAssets
    const bundleHtml = buildInteractiveMultiPageBundleHtml(
      {
        ...shared,
        productGraph: {
          ...shared.productGraph,
          prototypeConfig: { architecture: 'multi-page', allowExternalAssets: true },
        },
      },
      '',
      'en'
    );
    assert.ok(bundleHtml.includes('connect-src https:'));

    // Duplicate project MUST strip shareConfig (no leaked passcodeHash or dangling pinnedVersionId)
    const cloned = await duplicateProject(shared.id, 'ws-demo', { locale: 'en' });
    assert.ok(cloned);
    assert.equal(cloned.shareEnabled, false);
    assert.equal(cloned.shareConfig, undefined);

    // Collab compact sync patch carries shareConfig
    const compactPatch = buildCompactProjectSyncPatch(shared, [
      'shareEnabled',
      'shareSlug',
      'shareConfig',
    ]);
    assert.ok(compactPatch?.shareConfig);

    // ShareHandoffModal SSR renders fine-grained share controls in English
    const modalHtmlEn = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(ShareHandoffModal, {
          open: true,
          project: {
            ...shared,
            shareConfig: {
              pinnedVersionId: 'ver-approved-v1',
              hasPasscode: true,
              allowComments: false,
            },
          },
          designMd: '',
          tokensCss: '',
          canShareProject: true,
          onClose: () => {},
          onDigestComments: () => {},
          onUpdateShareSettings: async () => {},
        })
      )
    );
    assert.ok(modalHtmlEn.includes('data-hidesign-share-controls="true"'));
    assert.ok(modalHtmlEn.includes('Access &amp; Privacy Controls'));
    assert.ok(modalHtmlEn.includes('Passcode Active'));

    // Delete the pinned version -> public share MUST fail closed with 410 (NEVER leak SECRET DRAFT V2!)
    const afterVerDeleted = await saveProject({
      ...shared,
      versions: [],
    });
    const sanitizedAfterDelete = sanitizePublicProject(afterVerDeleted);
    assert.deepEqual(sanitizedAfterDelete.files, {});
    assert.equal(
      JSON.stringify(sanitizedAfterDelete).includes('SECRET DRAFT V2'),
      false,
      'Deleted pinnedVersionId must NEVER fall back to live draft screens'
    );

    const getDeletedPinRes = await shareGet(
      new Request(`http://localhost:3000/api/share/${afterVerDeleted.shareSlug}`, {
        headers: {
          [SHARE_PASSCODE_HEADER_NAME]: 'review-2026',
          'x-hidesign-locale': 'en',
        },
      }),
      { params: Promise.resolve({ slug: afterVerDeleted.shareSlug }) }
    );
    assert.equal(getDeletedPinRes.status, 410);
    const errBody = (await getDeletedPinRes.json()) as { code?: string; error?: string };
    assert.equal(errBody.code, 'SHARE_PINNED_VERSION_MISSING');
    assert.match(errBody.error || '', /historical version pinned/i);
  });

  // 6. Vault key rotation seamlessly upgrades secrets encrypted under HIDESIGN_AUTH_SECRET to dedicated HIDESIGN_ENCRYPTION_KEY
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_AUTH_SECRET: 'legacy-auth-secret-also-used-for-vault-key-2026',
      HIDESIGN_ENCRYPTION_KEY: undefined,
    },
    async () => {
      const cipherFromAuthSecret = encryptSecret('sk-from-auth-secret-123456');
      const newMasterKey = 'dedicated-vault-encryption-master-key-2026-strong';
      const rotated = reencryptSecretPayload(cipherFromAuthSecret, { newKey: newMasterKey });
      assert.equal(rotated.usedLegacyFallback, false);
      assert.equal(rotated.alreadyCurrent, false);
    }
  );
});
