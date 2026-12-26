import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import {
  evaluateStageWorkflow,
  lintPrototypeAntiSlop,
  stripProjectForListSummary,
  toProjectListSummary,
  type AuthUser,
} from '@hidesign/shared';
import {
  activateWorkspaceSavedModel,
  addWorkspaceMemberByEmail,
  computeIncrementalS3SyncPlan,
  createNewProject,
  deleteProject,
  deleteWorkspaceSavedModel,
  flushPendingProjectStoreWrites,
  getWorkspaceByokConfig,
  getWorkspaceByokStatus,
  listProjectSummaries,
  listProjects,
  makeModelProfileId,
  readLocalMailOutbox,
  registerUser,
  requestPasswordReset,
  resetS3SyncHashCacheForTests,
  saveProject,
  saveWorkspaceByokSecret,
  updateProjectAtomic,
} from '@hidesign/db';
import {
  DEFAULT_AGENT_STREAM_IDLE_TIMEOUT_MS,
  extractCliTokenUsage,
  resetAgentRunManagerForTests,
  resolveAgentStreamIdleTimeoutMs,
  startAgentRun,
  subscribeToAgentRun,
} from '@hidesign/agent-core';
import {
  compositeAnnotationOnViewportPng,
  injectHiDesignPreviewBridges,
  renderAnnotationSnapshotPng,
} from '@hidesign/open-design-kit';
import {
  resolveSafeAppOrigin,
  verifySameOriginWriteRequest,
} from '../apps/web/src/lib/requestOrigin.ts';
import { estimateIncrementalTurnTokens } from '../apps/web/src/lib/turnTokenMetering.ts';
import {
  buildStandaloneSketchSvgMarkup,
  rasterizeSketchSceneToPngDataUrl,
  shouldAutoRasterizeSketchForRun,
} from '../apps/web/src/lib/sketchRasterizer.ts';
import { middleware as apiCsrfMiddleware } from '../apps/web/middleware.ts';
import {
  isOriginAllowedForUpgrade,
  isSameOriginHttpWriteAllowed,
  parseCliArgs,
  resolveDefaultServerHostname,
} from '../apps/web/server.mjs';
import { GET as healthGet } from '../apps/web/app/api/health/route.ts';
import { GET as projectsGet } from '../apps/web/app/api/projects/route.ts';
import { PUT as projectByIdPut, GET as projectByIdGet } from '../apps/web/app/api/projects/[id]/route.ts';
import {
  GET as showcaseGet,
  POST as showcasePost,
} from '../apps/web/app/api/projects/showcase/route.ts';
import { POST as commentsPost } from '../apps/web/app/api/projects/[id]/comments/route.ts';
import { POST as shareCommentPost } from '../apps/web/app/api/share/[slug]/route.ts';
import { POST as agentStreamPost } from '../apps/web/app/api/agent/stream/route.ts';
import { POST as shuffleTensionPost } from '../apps/web/app/api/projects/[id]/shuffle-tension/route.ts';
import { POST as assetsPost } from '../apps/web/app/api/assets/route.ts';
import { POST as extractUrlPost } from '../apps/web/app/api/assets/extract-url/route.ts';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView.tsx';
import { shouldRunAutoDbMigrate } from '../scripts/docker-start.mjs';

const REPO_ROOT = path.resolve(process.cwd());

async function withIsolatedTestEnv(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<void>
): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-phase1-'));
  const savedEnv = new Map<string, string | undefined>();
  const allKeys = new Set([
    'HIDESIGN_DATA_DIR',
    'HIDESIGN_AUTH_MODE',
    'HIDESIGN_ENCRYPTION_KEY',
    'HIDESIGN_ALLOW_SIGNUP',
    'HIDESIGN_APP_URL',
    'NEXT_PUBLIC_APP_URL',
    'HIDESIGN_TRUST_PROXY',
    'HIDESIGN_TRUST_PROXY_USER_HEADER',
    'HIDESIGN_EMAIL_NOTIFICATIONS',
    'RESEND_API_KEY',
    'EMAIL_FROM',
    'SMTP_HOST',
    'S3_ENDPOINT',
    'S3_BUCKET',
    'S3_REGION',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    ...Object.keys(overrides),
  ]);

  for (const k of allKeys) {
    savedEnv.set(k, process.env[k]);
  }

  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_ENCRYPTION_KEY = 'phase1-test-high-entropy-encryption-key-0123456789abcdef';
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  try {
    await fn(tmpDir);
    await flushPendingProjectStoreWrites().catch(() => undefined);
  } finally {
    resetAgentRunManagerForTests();
    resetS3SyncHashCacheForTests();
    for (const [k, v] of savedEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const first = setCookie.split(';')[0]?.trim();
  assert.ok(first, 'Expected response to include Set-Cookie session token');
  return first;
}

test('Phase 1.1a: resolveSafeAppOrigin & @mention notification emails block Origin header poisoning and honor NEXT_PUBLIC_APP_URL / HIDESIGN_APP_URL', async () => {
  // 1. Unit matrix on resolveSafeAppOrigin
  const poisonedReq = new Request('http://localhost:3000/api/projects/p1/comments', {
    method: 'POST',
    headers: {
      host: 'team.example.com',
      origin: 'https://evil-phishing.attacker.com',
    },
  });
  assert.equal(resolveSafeAppOrigin(poisonedReq, {}), 'http://team.example.com');

  // Matching Origin preserves exact https scheme when Host matches
  const matchingOriginReq = new Request('http://team.example.com/api/projects/p1/comments', {
    method: 'POST',
    headers: {
      host: 'team.example.com',
      origin: 'https://team.example.com',
    },
  });
  assert.equal(resolveSafeAppOrigin(matchingOriginReq, {}), 'https://team.example.com');

  // NEXT_PUBLIC_APP_URL fallback & HIDESIGN_APP_URL precedence
  assert.equal(
    resolveSafeAppOrigin(poisonedReq, { NEXT_PUBLIC_APP_URL: 'https://public.example.com/' }),
    'https://public.example.com'
  );
  assert.equal(
    resolveSafeAppOrigin(poisonedReq, {
      HIDESIGN_APP_URL: 'https://primary.example.com/',
      NEXT_PUBLIC_APP_URL: 'https://public.example.com/',
    }),
    'https://primary.example.com'
  );

  // Untrusted X-Forwarded-Host is ignored unless HIDESIGN_TRUST_PROXY is enabled
  const spoofedForwardedReq = new Request('http://localhost:3000/api/share/s1', {
    method: 'POST',
    headers: {
      host: 'localhost:3000',
      'x-forwarded-host': 'spoofed.attacker.com',
      'x-forwarded-proto': 'https',
    },
  });
  assert.equal(resolveSafeAppOrigin(spoofedForwardedReq, {}), 'http://localhost:3000');
  assert.equal(
    resolveSafeAppOrigin(spoofedForwardedReq, { HIDESIGN_TRUST_PROXY: 'true' }),
    'https://spoofed.attacker.com'
  );

  // 2. End-to-end @mention emails on comments/route.ts & share/[slug]/route.ts
  await withIsolatedTestEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_EMAIL_NOTIFICATIONS: 'true',
      HIDESIGN_APP_URL: undefined,
      NEXT_PUBLIC_APP_URL: undefined,
      RESEND_API_KEY: undefined,
      SMTP_HOST: undefined,
    },
    async () => {
      const ownerReg = await registerUser({
        name: 'Alice',
        email: 'alice@roastery.test',
        password: 'Password123!',
      });
      const bobReg = await registerUser({
        name: 'Bob',
        email: 'bob@roastery.test',
        password: 'Password123!',
      });
      await addWorkspaceMemberByEmail(ownerReg.user, ownerReg.user.workspaceId, {
        email: 'bob@roastery.test',
        role: 'editor',
      });

      const proj = await createNewProject('安全评审项目', '测试邮件链接防钓鱼', {
        workspaceId: ownerReg.user.workspaceId,
      });
      proj.shareEnabled = true;
      proj.files = { 'index.html': '<!doctype html><html><body><h1>Safe</h1></body></html>' };
      await saveProject(proj);

      const ownerCookie = `hidesign_session=${encodeURIComponent(ownerReg.token)}`;

      // Internal comment @Bob with poisoned Origin header
      const commentRes = await commentsPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            host: 'localhost:3000',
            origin: 'https://evil-phishing.attacker.com',
            cookie: ownerCookie,
          },
          body: JSON.stringify({
            filePath: 'index.html',
            body: '请 @Bob 确认顶部按钮对比度',
          }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(commentRes.status, 201);

      // Public share guest comment @Alice with poisoned Origin header -> must NOT trigger external @mention email (P0-B anti-email-bombing)
      process.env.NEXT_PUBLIC_APP_URL = 'https://studio.example.com/';
      const shareRes = await shareCommentPost(
        new Request(`http://localhost:3000/api/share/${proj.shareSlug}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            host: 'localhost:3000',
            origin: 'https://evil-share-phish.attacker.com',
          },
          body: JSON.stringify({
            author: 'External Reviewer',
            filePath: 'index.html',
            text: '外部评审请 @Alice 跟进文案',
          }),
        }),
        { params: Promise.resolve({ slug: proj.shareSlug }) }
      );
      assert.equal(shareRes.status, 201);

      const outboxAfterGuest = await readLocalMailOutbox();
      assert.equal(
        outboxAfterGuest.filter((m) => m.kind === 'comment_mention').length,
        1,
        'Anonymous public share guest comments must not trigger external @mention emails'
      );

      // Authenticated internal comment with NEXT_PUBLIC_APP_URL configured + poisoned Origin header
      const secondInternalRes = await commentsPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            host: 'localhost:3000',
            origin: 'https://evil-share-phish.attacker.com',
            cookie: ownerCookie,
          },
          body: JSON.stringify({
            filePath: 'index.html',
            body: '内部同步请 @Bob 跟进文案',
          }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(secondInternalRes.status, 201);

      const outbox = await readLocalMailOutbox();
      const mentionMails = outbox.filter((m) => m.kind === 'comment_mention');
      assert.equal(mentionMails.length, 2);

      const firstBobMail = mentionMails.find((m) => (m.html || '').includes('顶部按钮'));
      assert.ok(firstBobMail);
      assert.equal(firstBobMail.to, bobReg.user.email);
      assert.equal((firstBobMail.html || '').includes('evil-phishing.attacker.com'), false);
      assert.ok(
        (firstBobMail.html || '').includes(`http://localhost:3000/p/${encodeURIComponent(proj.id)}`)
      );

      const secondBobMail = mentionMails.find((m) => (m.html || '').includes('跟进文案'));
      assert.ok(secondBobMail);
      assert.equal(secondBobMail.to, bobReg.user.email);
      assert.equal((secondBobMail.html || '').includes('evil-share-phish.attacker.com'), false);
      assert.ok(
        (secondBobMail.html || '').includes(
          `https://studio.example.com/p/${encodeURIComponent(proj.id)}`
        )
      );
    }
  );
});

test('Phase 1.1b: accounts-mode editor without vault:manage cannot inject body.byok across agent/stream, shuffle-tension, assets, or assets/extract-url', async () => {
  await withIsolatedTestEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
    },
    async () => {
      const ownerReg = await registerUser({
        name: 'Owner',
        email: 'owner@byok-guard.test',
        password: 'Password123!',
      });
      const editorReg = await registerUser({
        name: 'Editor',
        email: 'editor@byok-guard.test',
        password: 'Password123!',
      });
      await addWorkspaceMemberByEmail(ownerReg.user, ownerReg.user.workspaceId, {
        email: 'editor@byok-guard.test',
        role: 'editor',
      });

      // Switch editor's active session into owner's workspace via login/switch
      const { switchUserWorkspace } = await import('@hidesign/db');
      await switchUserWorkspace(editorReg.user, ownerReg.user.workspaceId, editorReg.token);
      const editorCookie = `hidesign_session=${encodeURIComponent(editorReg.token)}`;

      const proj = await createNewProject('网关管控测试', '测试非管理员禁止注入 byok', {
        workspaceId: ownerReg.user.workspaceId,
      });
      proj.productGraph.tensionCards = [
        {
          id: 't-1',
          title: '方向一',
          tagline: '描述',
          persona: '产品经理',
          differentiator: '克制清晰',
          accentHint: '#b84a27',
          recommendedDesignSystem: 'claude',
        },
      ];
      await saveProject(proj);

      const injectedCloudByok = {
        provider: 'openai',
        model: 'gpt-4o',
        apiKey: 'sk-rogue-bypass-key',
        baseUrl: 'https://api.openai.com/v1',
      };
      const injectedCliByok = {
        provider: 'local-codex',
        model: 'default',
        apiKey: '',
      };

      // 1. POST /api/agent/stream blocks both cloud and local-cli body.byok from editor with 403
      for (const rogueByok of [injectedCloudByok, injectedCliByok]) {
        const res = await agentStreamPost(
          new Request('http://localhost:3000/api/agent/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie: editorCookie },
            body: JSON.stringify({
              projectId: proj.id,
              stage: 'idea',
              prompt: '绕过网关',
              byok: rogueByok,
            }),
          })
        );
        assert.equal(res.status, 403);
        const json = (await res.json()) as { requiredPermission?: string };
        assert.equal(json.requiredPermission, 'vault:manage');
      }

      // Editor omitting body.byok is NOT blocked by 403 (reaches normal 428 MODEL_NOT_CONFIGURED)
      const cleanStreamRes = await agentStreamPost(
        new Request('http://localhost:3000/api/agent/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: editorCookie },
          body: JSON.stringify({
            projectId: proj.id,
            stage: 'idea',
            prompt: '正常使用空间模型',
          }),
        })
      );
      assert.equal(cleanStreamRes.status, 428);

      // 2. POST /api/projects/[id]/shuffle-tension blocks editor body.byok with 403
      const shuffleRes = await shuffleTensionPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}/shuffle-tension`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: editorCookie },
          body: JSON.stringify({ tensionId: 't-1', byok: injectedCloudByok }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(shuffleRes.status, 403);

      // 3. POST /api/assets blocks editor body.byok with 403
      const assetsRes = await assetsPost(
        new Request('http://localhost:3000/api/assets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: editorCookie },
          body: JSON.stringify({ name: 'Rogue DS', byok: injectedCloudByok }),
        })
      );
      assert.equal(assetsRes.status, 403);

      // 4. POST /api/assets/extract-url blocks editor body.byok with 403
      const extractRes = await extractUrlPost(
        new Request('http://localhost:3000/api/assets/extract-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: editorCookie },
          body: JSON.stringify({ url: 'https://vercel.com', byok: injectedCloudByok }),
        })
      );
      assert.equal(extractRes.status, 403);
    }
  );
});

test('Phase 1.1c: 127.0.0.1 default binding in none mode, global /api/* CSRF guard, and constant-status non-blocking password reset', async () => {
  // 1. Hostname binding rules in server.mjs
  assert.equal(resolveDefaultServerHostname({}), '127.0.0.1');
  assert.equal(resolveDefaultServerHostname({ HIDESIGN_AUTH_MODE: 'none' }), '127.0.0.1');
  assert.equal(
    resolveDefaultServerHostname({ HIDESIGN_AUTH_MODE: 'none', HOSTNAME: '0.0.0.0' }),
    '0.0.0.0'
  );
  assert.equal(resolveDefaultServerHostname({ HIDESIGN_AUTH_MODE: 'accounts' }), '0.0.0.0');
  assert.equal(resolveDefaultServerHostname({ HIDESIGN_AUTH_MODE: 'password' }), '0.0.0.0');
  assert.equal(
    parseCliArgs(['--prod', '--port', '3100'], { HIDESIGN_AUTH_MODE: 'none' }).hostname,
    '127.0.0.1'
  );
  assert.equal(
    parseCliArgs(['--hostname', '0.0.0.0'], { HIDESIGN_AUTH_MODE: 'none' }).hostname,
    '0.0.0.0'
  );

  // 2. Global /api/* CSRF guard (both Next.js middleware & server.mjs HTTP layer)
  const crossOriginPost = new NextRequest('http://localhost:3000/api/projects', {
    method: 'POST',
    headers: { host: 'localhost:3000', origin: 'https://evil.attacker.com' },
  });
  const mwBlocked = apiCsrfMiddleware(crossOriginPost);
  assert.equal(mwBlocked.status, 403);
  const mwBlockedJson = (await mwBlocked.json()) as { code?: string };
  assert.equal(mwBlockedJson.code, 'CSRF_ORIGIN_MISMATCH');

  // Null origin (sandboxed iframe form POST) & cross-site Sec-Fetch-Site without Origin are blocked
  assert.equal(
    verifySameOriginWriteRequest(
      new Request('http://localhost:3000/api/settings/byok', {
        method: 'DELETE',
        headers: { host: 'localhost:3000', origin: 'null' },
      }),
      {}
    ).allowed,
    false
  );
  assert.equal(
    verifySameOriginWriteRequest(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' },
      }),
      {}
    ).allowed,
    false
  );
  assert.equal(
    verifySameOriginWriteRequest(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { host: 'localhost:3000', 'sec-fetch-site': 'same-site' },
      }),
      {}
    ).allowed,
    false
  );
  // WebSocket upgrade origin check aligns with HIDESIGN_APP_URL / NEXT_PUBLIC_APP_URL and blocks Origin: null
  assert.equal(
    isOriginAllowedForUpgrade(
      { headers: { host: 'hidesign-web:3000', origin: 'https://design.example.com' } },
      { HIDESIGN_APP_URL: 'https://design.example.com' }
    ),
    true
  );
  assert.equal(
    isOriginAllowedForUpgrade(
      { headers: { host: 'localhost:3000', origin: 'null' } },
      {}
    ),
    false
  );
  assert.equal(
    isSameOriginHttpWriteAllowed(
      {
        method: 'PUT',
        url: '/api/projects/p1',
        headers: { host: 'localhost:3000', referer: 'https://evil.attacker.com/attack.html' },
      },
      {}
    ),
    false
  );

  // Same-origin POST, GET with cross-origin Referer, and CLI/non-browser POST without browser headers pass
  assert.equal(
    apiCsrfMiddleware(
      new NextRequest('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      })
    ).status,
    200
  );
  assert.equal(
    apiCsrfMiddleware(
      new NextRequest('http://localhost:3000/api/projects', {
        method: 'GET',
        headers: { host: 'localhost:3000', referer: 'https://github.com/YujxZJCN/HiDesign' },
      })
    ).status,
    200
  );
  assert.equal(
    isSameOriginHttpWriteAllowed(
      { method: 'POST', url: '/api/projects', headers: { host: 'localhost:3000' } },
      {}
    ),
    true
  );

  // 3. Password reset never leaks 502 or synchronous external mail latency
  await withIsolatedTestEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      RESEND_API_KEY: 're_mock_secret_key',
      EMAIL_FROM: 'noreply@example.com',
    },
    async () => {
      await registerUser({
        name: 'Member',
        email: 'registered@timing.test',
        password: 'Password123!',
      });

      const origFetch = globalThis.fetch;
      let resendCalls = 0;
      globalThis.fetch = (async () => {
        resendCalls += 1;
        await new Promise((r) => setTimeout(r, 350));
        return new Response('Upstream gateway failure', { status: 502 });
      }) as typeof fetch;

      try {
        const t0 = Date.now();
        const existingRes = await requestPasswordReset({ email: 'registered@timing.test' });
        const existingElapsed = Date.now() - t0;

        const t1 = Date.now();
        const missingRes = await requestPasswordReset({ email: 'unknown@timing.test' });
        const missingElapsed = Date.now() - t1;

        // Neither throws 502; both return identical response shape without awaiting the 350ms network call
        assert.deepEqual(existingRes, missingRes);
        assert.equal(existingRes.ok, true);
        assert.equal(resendCalls, 1);
        assert.ok(
          existingElapsed < 200,
          `Expected async external mail dispatch (<200ms), got ${existingElapsed}ms`
        );
        assert.ok(missingElapsed < 200);
        // Let background microtask settle cleanly before restoring fetch
        await new Promise((r) => setTimeout(r, 380));
      } finally {
        globalThis.fetch = origFetch;
      }
    }
  );
});

test('Phase 1.2: Stage 3 true-pixel annotation compositing + safe fallback & cross-entry automatic sketch SVG->PNG rasterization', async () => {
  // 1. Validate injected preview runtime bridge compiles cleanly as valid JS and includes upgraded capture helpers
  const injectedHtml = injectHiDesignPreviewBridges(
    '<!doctype html><html><body><h1>Hi</h1></body></html>',
    {
      filePath: 'index.html',
    }
  );
  assert.match(injectedHtml, /viewportScreenshotBase64/);
  assert.match(injectedHtml, /syncLiveStateAndSanitizeClone/);
  assert.match(injectedHtml, /collectAccessibleStylesheetRules/);
  assert.match(injectedHtml, /data-od-shadow-flattened/);
  const scriptMatches = [...injectedHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length >= 1);
  for (const [, scriptCode] of scriptMatches) {
    assert.doesNotThrow(() => new vm.Script(scriptCode));
  }

  // 2. Host true-pixel viewport compositing + timeout/error fallback in PreviewDrawOverlay
  const origDoc = (globalThis as Record<string, unknown>).document;
  const origImg = (globalThis as Record<string, unknown>).Image;
  const ops: string[] = [];

  try {
    (globalThis as Record<string, unknown>).document = {
      createElement: (tag: string) => {
        assert.equal(tag, 'canvas');
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 1,
            lineCap: 'butt',
            lineJoin: 'miter',
            font: '',
            drawImage: () => ops.push('drawImage:base'),
            fillRect: () => ops.push('fillRect'),
            strokeRect: () => ops.push('strokeRect'),
            save: () => {},
            restore: () => {},
            setLineDash: () => {},
            beginPath: () => {},
            moveTo: () => {},
            lineTo: () => {},
            stroke: () => ops.push('stroke'),
            closePath: () => {},
            fill: () => ops.push('fill'),
            measureText: (txt: string) => ({ width: txt.length * 8 }),
            fillText: () => ops.push('fillText'),
          }),
          toDataURL: () => 'data:image/png;base64,COMPOSITED_TRUE_PIXEL_PNG',
        };
      },
    };

    class MockSuccessImage {
      naturalWidth = 800;
      naturalHeight = 500;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    (globalThis as Record<string, unknown>).Image = MockSuccessImage;

    const composited = await compositeAnnotationOnViewportPng({
      viewportScreenshotBase64: 'data:image/png;base64,RAW_IFRAME_VIEWPORT',
      marks: [
        { id: 1, kind: 'box', x: 0.1, y: 0.1, width: 0.3, height: 0.2 },
        { id: 2, kind: 'arrow', x1: 0.2, y1: 0.2, x2: 0.4, y2: 0.4 },
      ],
      width: 800,
      height: 500,
    });
    assert.equal(composited, 'data:image/png;base64,COMPOSITED_TRUE_PIXEL_PNG');
    assert.equal(ops[0], 'drawImage:base', 'Must draw iframe pixel backdrop before overlaying marks');
    assert.ok(ops.includes('strokeRect') && ops.includes('fill'));

    // Hanging Image times out safely without throwing, falling back cleanly to renderAnnotationSnapshotPng
    class MockHangingImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        // intentionally never fires onload/onerror
      }
    }
    (globalThis as Record<string, unknown>).Image = MockHangingImage;
    const timedOut = await compositeAnnotationOnViewportPng({
      viewportScreenshotBase64: 'data:image/png;base64,HUNG',
      marks: [{ id: 1, kind: 'box', x: 0.1, y: 0.1, width: 0.2, height: 0.2 }],
      timeoutMs: 90,
    });
    assert.equal(timedOut, undefined);
    const fallbackPng = renderAnnotationSnapshotPng(
      [{ id: 1, kind: 'box', x: 0.1, y: 0.1, width: 0.2, height: 0.2 }],
      [{ id: 'hero-cta', tag: 'button', text: '立即订阅', htmlSnippet: '<button>立即订阅</button>' }],
      800,
      500
    );
    assert.equal(fallbackPng, 'data:image/png;base64,COMPOSITED_TRUE_PIXEL_PNG');

    // 3. Cross-entry Sketch SVG + PNG auto-rasterization (including Apple Pencil freedraw strokes)
    const pencilSketchJson = JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [
        {
          id: 'rect-1',
          type: 'rectangle',
          x: 40,
          y: 40,
          width: 260,
          height: 160,
          strokeColor: '#181715',
          backgroundColor: '#ffffff',
          fillStyle: 'solid',
          strokeWidth: 2,
          isDeleted: false,
        },
        {
          id: 'pencil-1',
          type: 'freedraw',
          x: 70,
          y: 80,
          width: 120,
          height: 45,
          strokeColor: '#b84a27',
          strokeWidth: 2.5,
          points: [
            [0, 0],
            [35, 18],
            [82, 6],
            [120, 42],
          ],
          isDeleted: false,
        },
        {
          id: 'txt-1',
          type: 'text',
          x: 80,
          y: 140,
          width: 140,
          height: 24,
          text: '手绘预约按钮',
          fontSize: 18,
          strokeColor: '#181715',
          isDeleted: false,
        },
      ],
    });

    const svgRes = buildStandaloneSketchSvgMarkup(pencilSketchJson);
    assert.ok(svgRes);
    assert.match(svgRes.svgMarkup, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svgRes.svgMarkup, /<polyline\b[^>]*points="70,80 105,98 152,86 190,122"/);
    assert.ok(svgRes.svgMarkup.includes('手绘预约按钮'));

    // Entry trigger matrix: Stage 3 blank "Generate from wireframe", handoff card, @Sketch chip, vs already-present PNG or fast-track idea
    assert.equal(
      shouldAutoRasterizeSketchForRun({
        sketchSceneJson: pencilSketchJson,
        stage: 'prototype',
        syncSource: 'initial',
        hasPrototypeFiles: false,
      }),
      true
    );
    // Stage 3 blank page "按现有草图生成" when Brief was edited (sketchStaleFromIdea: true) MUST still rasterize sketch!
    assert.equal(
      shouldAutoRasterizeSketchForRun({
        sketchSceneJson: pencilSketchJson,
        stage: 'prototype',
        syncSource: 'initial',
        hasPrototypeFiles: false,
        sketchStaleFromIdea: true,
      }),
      true
    );
    assert.equal(
      shouldAutoRasterizeSketchForRun({
        sketchSceneJson: pencilSketchJson,
        stage: 'idea',
        contextRefs: [{ id: 'c1', kind: 'sketch', label: '草图', value: 'sketch' }],
        hasPrototypeFiles: false,
      }),
      true
    );
    assert.equal(
      shouldAutoRasterizeSketchForRun({
        existingSketchPngBase64: 'data:image/png;base64,ALREADY_HAVE_IT',
        sketchSceneJson: pencilSketchJson,
        stage: 'prototype',
        syncSource: 'initial',
        hasPrototypeFiles: false,
      }),
      false
    );
    assert.equal(
      shouldAutoRasterizeSketchForRun({
        sketchSceneJson: pencilSketchJson,
        stage: 'prototype',
        syncSource: 'idea',
        hasPrototypeFiles: false,
      }),
      false
    );

    (globalThis as Record<string, unknown>).Image = MockSuccessImage;
    const rasterizedSketchPng = await rasterizeSketchSceneToPngDataUrl(pencilSketchJson);
    assert.equal(rasterizedSketchPng, 'data:image/png;base64,COMPOSITED_TRUE_PIXEL_PNG');
  } finally {
    if (origDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = origDoc;
    if (origImg === undefined) delete (globalThis as Record<string, unknown>).Image;
    else (globalThis as Record<string, unknown>).Image = origImg;
  }
});

test('Phase 1.3a: ProjectListSummary (?summary=1) cuts payload by >95%, S3 SHA-256 sync skips unchanged files, and ProjectThumbnailCover unmounts offscreen iframes', async () => {
  await withIsolatedTestEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const heavyBase64Img = `data:image/png;base64,${'A'.repeat(240_000)}`;
    const proj = await createNewProject('性能减负项目', '包含多张大图聊天历史与多页面原型', {
      workspaceId: 'ws-demo',
      stage: 'prototype',
    });
    proj.files = {
      'index.html': '<!doctype html><html><body><h1>Home Cover</h1></body></html>',
      'settings.html': `<!doctype html><html><body>${'<p>Secondary page</p>'.repeat(800)}</body></html>`,
      'analytics.html': `<!doctype html><html><body>${'<p>Charts page</p>'.repeat(800)}</body></html>`,
    };
    proj.activeScreenFilePath = 'index.html';
    proj.messages = [
      {
        id: 'm-1',
        role: 'user',
        stage: 'prototype',
        content: '参考这张高分辨率截图',
        attachments: [{ name: 'hero-ref.png', dataUrl: heavyBase64Img }],
        createdAt: new Date().toISOString(),
      },
    ];
    await saveProject(proj);

    const fullRes = await projectsGet(new Request('http://localhost:3000/api/projects?lite=1'));
    const fullText = await fullRes.text();

    const summaryRes = await projectsGet(
      new Request('http://localhost:3000/api/projects?lite=1&summary=1')
    );
    const summaryText = await summaryRes.text();
    const summaryJson = JSON.parse(summaryText) as {
      projects: Array<{
        id: string;
        listSummaryOnly?: boolean;
        screenCount?: number;
        messages: unknown[];
        files: Record<string, string>;
      }>;
      summaries: Array<{ id: string; screenCount: number; coverFilePath: string }>;
    };

    assert.equal(summaryJson.summaries.length, 1);
    assert.equal(summaryJson.summaries[0].screenCount, 3);
    assert.equal(summaryJson.summaries[0].coverFilePath, 'index.html');
    assert.equal(summaryJson.projects[0].listSummaryOnly, true);
    assert.equal(summaryJson.projects[0].screenCount, 3);
    assert.equal(summaryJson.projects[0].messages.length, 0);
    assert.deepEqual(Object.keys(summaryJson.projects[0].files), ['index.html']);
    assert.equal(summaryText.includes(heavyBase64Img.slice(0, 64)), false);
    assert.ok(
      summaryText.length < fullText.length * 0.05,
      `Expected ?summary=1 payload (${summaryText.length}B) to be <5% of ?lite=1 (${fullText.length}B)`
    );

    // Direct helper verification across stages
    const ideaSummary = stripProjectForListSummary(
      toProjectListSummary({ ...proj, activeStage: 'idea' })
    );
    assert.deepEqual(ideaSummary.files, {});
    assert.equal(ideaSummary.screenCount, 3);

    // Regression guard: saveProject rejects raw listSummaryOnly shells, and fast partial PUT (?compact=1)
    // before hydration completes NEVER overwrites unhydrated messages, secondary files, or full brief!
    await assert.rejects(() => saveProject(ideaSummary), /listSummaryOnly/);
    const longBrief = `完整产品需求简报：${'核心体验与约束细则。'.repeat(70)}`;
    await updateProjectAtomic(proj.id, 'ws-demo', (curr) => ({
      ...curr,
      productGraph: { ...curr.productGraph, brief: longBrief },
    }));
    const fastRenameRes = await projectByIdPut(
      new Request(`http://localhost:3000/api/projects/${proj.id}?compact=1&lite=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '快速改名不丢未水合数据', activeStage: 'idea' }),
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    assert.equal(fastRenameRes.status, 200);
    const hydratedAfterFastPutRes = await projectByIdGet(
      new Request(`http://localhost:3000/api/projects/${proj.id}?lite=1`),
      { params: Promise.resolve({ id: proj.id }) }
    );
    const hydratedAfterFastPut = ((await hydratedAfterFastPutRes.json()) as {
      project: typeof proj;
    }).project;
    assert.equal(hydratedAfterFastPut.name, '快速改名不丢未水合数据');
    assert.equal(hydratedAfterFastPut.activeStage, 'idea');
    assert.equal(hydratedAfterFastPut.productGraph.brief, longBrief);
    assert.equal(hydratedAfterFastPut.messages.length, 1);
    assert.deepEqual(Object.keys(hydratedAfterFastPut.files).sort(), [
      'analytics.html',
      'index.html',
      'settings.html',
    ]);

    const appSrc = await fs.readFile(
      path.join(REPO_ROOT, 'apps/web/src/components/od/OpenDesignApp.tsx'),
      'utf8'
    );
    assert.match(appSrc, /hydratingSummaryPromisesRef/);
    assert.match(appSrc, /SUMMARY_SAFE_SCALAR_KEYS/);
  });

  // 2. S3 SHA-256 Incremental Mirror Sync
  await withIsolatedTestEnv(
    {
      HIDESIGN_AUTH_MODE: 'none',
      S3_ENDPOINT: 'http://127.0.0.1:9000',
      S3_BUCKET: 'hidesign-artifacts',
      S3_REGION: 'us-east-1',
      S3_ACCESS_KEY_ID: 'hidesignadmin',
      S3_SECRET_ACCESS_KEY: 'hidesignsecret123',
    },
    async () => {
      const s3Ops: Array<{ method: string; url: string }> = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        s3Ops.push({
          method: (init?.method || 'GET').toUpperCase(),
          url: String(input),
        });
        return new Response('', { status: 200 });
      }) as typeof fetch;

      try {
        const p = await createNewProject('S3 增量同步', '测试 SHA-256 增量上传', {
          workspaceId: 'ws-demo',
          stage: 'prototype',
        });
        p.files = {
          'index.html': '<h1>V1 Index</h1>',
          'detail.html': '<h1>V1 Detail</h1>',
        };
        await saveProject(p);
        assert.equal(s3Ops.filter((o) => o.method === 'PUT').length, 2);

        // Save 2: Rename project without changing any file bytes -> ZERO S3 PUTs!
        s3Ops.length = 0;
        await updateProjectAtomic(p.id, 'ws-demo', (curr) => ({
          ...curr,
          name: 'S3 增量同步（仅改名）',
        }));
        assert.equal(
          s3Ops.length,
          0,
          `Expected 0 S3 requests when file SHA-256 hashes are unchanged, got ${JSON.stringify(s3Ops)}`
        );

        // Save 3: Modify ONLY detail.html -> ONLY 1 S3 PUT (index.html skipped)!
        s3Ops.length = 0;
        await updateProjectAtomic(p.id, 'ws-demo', (curr) => ({
          ...curr,
          files: {
            ...curr.files,
            'detail.html': '<h1>V2 Updated Detail</h1>',
          },
        }));
        assert.equal(s3Ops.length, 1);
        assert.equal(s3Ops[0].method, 'PUT');
        assert.ok(s3Ops[0].url.endsWith('/detail.html'));

        // Save 4: Delete detail.html -> 0 PUTs + 1 DELETE for orphan detail.html!
        s3Ops.length = 0;
        await updateProjectAtomic(p.id, 'ws-demo', (curr) => ({
          ...curr,
          files: { 'index.html': curr.files['index.html'] },
        }));
        assert.equal(s3Ops.length, 1);
        assert.equal(s3Ops[0].method, 'DELETE');
        assert.ok(s3Ops[0].url.endsWith('/detail.html'));
      } finally {
        globalThis.fetch = origFetch;
      }
    }
  );

  // 3. ProjectThumbnailCover offscreen iframe unload contract check
  const thumbSrc = await fs.readFile(
    path.join(REPO_ROOT, 'apps/web/src/components/od/ProjectThumbnailCover.tsx'),
    'utf8'
  );
  assert.match(thumbSrc, /setIsNearViewport\(false\)/);
  assert.doesNotMatch(
    thumbSrc,
    /setIsNearViewport\(true\);\s*io\.disconnect\(\)/,
    'IntersectionObserver must stay active so offscreen cards unmount their live iframes'
  );
});

test('Phase 1.3b: runManager idle watchdog releases hung locks, local CLI token usage & incremental fallback estimator are accurate, and vault distinguishes multi-baseUrl profiles compatibly', async () => {
  await withIsolatedTestEnv({ HIDESIGN_AUTH_MODE: 'none' }, async (tmpDir) => {
    const proj = await createNewProject('看门狗与计量测试', '测试流式超时熔断与增量计费', {
      workspaceId: 'ws-demo',
      stage: 'prototype',
    });
    proj.files = {
      'index.html': `<!doctype html><html><body>${'<div>Existing 45KB page</div>'.repeat(1600)}</body></html>`,
    };
    await saveProject(proj);

    // 1. Streaming idle watchdog terminates hung upstream stream & releases 409 lock
    assert.equal(DEFAULT_AGENT_STREAM_IDLE_TIMEOUT_MS, 300_000);
    assert.equal(resolveAgentStreamIdleTimeoutMs(undefined, {}), 300_000);
    assert.equal(
      resolveAgentStreamIdleTimeoutMs(undefined, { HIDESIGN_AGENT_STREAM_IDLE_TIMEOUT_MS: '180' }),
      180
    );

    let hungSignalAborted = false;
    const hungEvents: Array<{ type: string; message?: string }> = [];
    const started1 = startAgentRun({
      project: proj,
      request: { projectId: proj.id, stage: 'idea', prompt: '会卡住的请求', locale: 'zh' },
      workspaceId: 'ws-demo',
      idleTimeoutMs: 90,
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
      executeRun: async (_p, _req, _emit, signal) => {
        signal?.addEventListener('abort', () => {
          hungSignalAborted = true;
        });
        // Simulate permanently half-open TCP stream that never resolves
        return new Promise(() => {});
      },
    });
    assert.equal(started1.alreadyRunning, false);

    subscribeToAgentRun(started1.run.runId, 'ws-demo', (ev) => {
      hungEvents.push(ev as { type: string; message?: string });
    });

    await new Promise((r) => setTimeout(r, 170));
    assert.equal(hungSignalAborted, true, 'Watchdog must abort upstream AbortSignal');
    assert.ok(
      hungEvents.some((e) => e.type === 'error' && /自动熔断/.test(e.message || '')),
      'Watchdog must broadcast error event to SSE subscribers'
    );

    // Project lock MUST now be released so a subsequent run starts immediately (not 409 alreadyRunning)
    const started2 = startAgentRun({
      project: proj,
      request: { projectId: proj.id, stage: 'idea', prompt: '恢复后的新请求' },
      workspaceId: 'ws-demo',
      idleTimeoutMs: 120,
      journalDataRoot: tmpDir,
      persistProject: async (_b, r) => r.project,
      executeRun: async (p, _req, emit) => {
        await new Promise((r) => setTimeout(r, 50));
        emit({ type: 'text_delta', delta: '心跳1 ' });
        await new Promise((r) => setTimeout(r, 50));
        emit({ type: 'text_delta', delta: '心跳2 ' });
        await new Promise((r) => setTimeout(r, 50));
        return {
          project: p,
          reply: '心跳1 心跳2',
          toolSteps: [],
          agentBadge: 'HiDesign',
          actionsTaken: [],
          mode: 'live-llm',
        };
      },
    });
    assert.equal(
      started2.alreadyRunning,
      false,
      'Project lock must be immediately released after watchdog termination'
    );
    await new Promise((r) => setTimeout(r, 220));

    // 2. CLI real token usage parser (Claude stream-json + Codex app-server + Codex exec)
    assert.deepEqual(
      extractCliTokenUsage({
        input_tokens: 420,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 80,
        output_tokens: 250,
      }),
      { promptTokens: 600, completionTokens: 250, totalTokens: 850 }
    );
    assert.deepEqual(
      extractCliTokenUsage({
        total: {
          inputTokens: 1200,
          cachedInputTokens: 300,
          outputTokens: 450,
          totalTokens: 1650,
        },
      }),
      { promptTokens: 1200, completionTokens: 450, totalTokens: 1650 }
    );

    // 3. Incremental fallback token estimator does NOT re-bill 45KB of unchanged HTML on short chat turns
    const shortChatTokens = estimateIncrementalTurnTokens(
      proj,
      { project: proj, reply: '好的，已为您梳理简报要点。', thinking: '' },
      { prompt: '帮我总结一下当前简报' }
    );
    assert.ok(
      shortChatTokens < 50,
      `Unchanged 45KB HTML must NOT be billed on a 10-char chat turn (got ${shortChatTokens} tokens)`
    );

    const mutatedHtmlProj = {
      ...proj,
      files: {
        'index.html': `${proj.files['index.html']}\n<footer>Newly generated 350-char footer block ${'x'.repeat(300)}</footer>`,
      },
    };
    const htmlTurnTokens = estimateIncrementalTurnTokens(
      proj,
      { project: mutatedHtmlProj, reply: '已新增页脚。' },
      { prompt: '新增页脚' }
    );
    assert.ok(htmlTurnTokens > shortChatTokens + 80 && htmlTurnTokens < 500);

    // 4. Multi-baseUrl same-name model profile isolation & backward compatibility in vault.ts
    const idGatewayA = makeModelProfileId('openai', 'gpt-4o', 'https://gateway-a.example.com/v1/');
    const idGatewayB = makeModelProfileId('openai', 'gpt-4o', 'https://gateway-b.example.com/v1');
    const idDefault = makeModelProfileId('openai', 'gpt-4o');
    assert.notEqual(idGatewayA, idGatewayB);
    assert.equal(idDefault, 'openai::gpt-4o');

    const wsVault = 'ws-multi-gateway';
    const stA = await saveWorkspaceByokSecret(wsVault, {
      provider: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://gateway-a.example.com/v1',
      apiKey: 'sk-gateway-a-111111',
    });
    // First profile preserves legacy-compatible 2-segment ID
    assert.equal(stA.activeModelId, 'openai::gpt-4o');

    // Second profile with SAME provider & model but DIFFERENT baseUrl coexists without overwriting!
    const stB = await saveWorkspaceByokSecret(wsVault, {
      provider: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://gateway-b.example.com/v1',
      apiKey: 'sk-gateway-b-222222',
    });
    assert.equal(stB.savedModels?.length, 2);
    assert.equal(stB.activeModelId, idGatewayB);

    // Third profile on official endpoint (empty baseUrl) ALSO coexists!
    const stOfficial = await saveWorkspaceByokSecret(wsVault, {
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'sk-official-333333',
    });
    assert.equal(stOfficial.savedModels?.length, 3);

    // Switching back to Gateway A via either legacy ID or hashed ID restores Gateway A's exact key & baseUrl
    const backToA = await activateWorkspaceSavedModel(wsVault, idGatewayA);
    assert.ok(backToA);
    const cfgA = await getWorkspaceByokConfig(wsVault);
    assert.equal(cfgA?.baseUrl, 'https://gateway-a.example.com/v1');
    assert.equal(cfgA?.apiKey, 'sk-gateway-a-111111');

    // Targeted lookup by baseUrl resolves Gateway B's key while Gateway A is active
    const cfgB = await getWorkspaceByokConfig(wsVault, {
      provider: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://gateway-b.example.com/v1',
    });
    assert.equal(cfgB?.apiKey, 'sk-gateway-b-222222');

    // Deleting Gateway B leaves Gateway A and Official intact
    const afterDeleteB = await deleteWorkspaceSavedModel(wsVault, idGatewayB);
    assert.equal(afterDeleteB.savedModels?.length, 2);
    assert.equal((await getWorkspaceByokStatus(wsVault)).savedModels?.length, 2);
  });
});

test('Phase 1.4: /api/health, Docker/GHCR production contracts, and keyless 3-stage interactive Showcase lifecycle', async () => {
  // 1. /api/health & docker-start auto-migrate flag
  const healthRes = await healthGet();
  assert.equal(healthRes.status, 200);
  const healthJson = (await healthRes.json()) as { ok: boolean; status: string };
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.status, 'healthy');

  assert.equal(shouldRunAutoDbMigrate({}), false);
  assert.equal(shouldRunAutoDbMigrate({ DATABASE_URL: '   ' }), false);
  assert.equal(
    shouldRunAutoDbMigrate({ DATABASE_URL: 'postgres://postgres:postgres@postgres:5432/hidesign' }),
    true
  );
  assert.equal(
    shouldRunAutoDbMigrate({
      DATABASE_URL: 'postgres://postgres:postgres@postgres:5432/hidesign',
      HIDESIGN_SKIP_AUTO_MIGRATE: 'true',
    }),
    false
  );

  // 2. Dockerfile, docker-compose.yml, and GHCR workflow production hardening contracts
  const [dockerfileSrc, composeSrc, ghcrSrc] = await Promise.all([
    fs.readFile(path.join(REPO_ROOT, 'Dockerfile'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, '.github/workflows/docker-publish.yml'), 'utf8'),
  ]);
  assert.match(dockerfileSrc, /HOSTNAME=0\.0\.0\.0/);
  assert.match(dockerfileSrc, /HIDESIGN_BROWSER_NO_SANDBOX=1/);
  assert.match(dockerfileSrc, /--chown=node:node --from=builder \/app\/apps\/web/);
  assert.match(dockerfileSrc, /mkdir -p \/app\/apps\/web\/\.next\/cache/);
  assert.match(dockerfileSrc, /npm prune --omit=dev/);
  assert.match(dockerfileSrc, /\bchromium\b/);
  assert.match(dockerfileSrc, /\bfont-noto-cjk\b/);
  assert.match(dockerfileSrc, /^USER node$/m);
  assert.match(dockerfileSrc, /^HEALTHCHECK\b/m);
  assert.match(dockerfileSrc, /scripts\/docker-start\.mjs/);

  assert.doesNotMatch(composeSrc, /minio\/minio:latest/);
  assert.doesNotMatch(composeSrc, /minio\/mc:latest/);
  assert.match(composeSrc, /minio\/minio:RELEASE\./);
  assert.match(composeSrc, /minio\/mc:RELEASE\./);
  assert.match(composeSrc, /HOSTNAME:\s*0\.0\.0\.0/);

  assert.doesNotMatch(
    ghcrSrc,
    /setup-qemu-action/i,
    'Multi-arch GHCR publish must use native parallel runners without QEMU emulation'
  );
  assert.match(ghcrSrc, /^concurrency:/m);
  assert.match(ghcrSrc, /runner:\s*ubuntu-latest[\s\S]*?platform:\s*linux\/amd64/);
  assert.match(ghcrSrc, /runner:\s*ubuntu-24\.04-arm[\s\S]*?platform:\s*linux\/arm64/);
  assert.match(ghcrSrc, /push-by-digest=true/);
  assert.match(ghcrSrc, /name-canonical=true/);
  assert.match(ghcrSrc, /cache-from:\s*type=gha,scope=\$\{\{\s*matrix\.arch\s*\}\}/);
  assert.match(ghcrSrc, /cache-to:\s*type=gha,mode=max,scope=\$\{\{\s*matrix\.arch\s*\}\}/);
  assert.match(ghcrSrc, /needs:\s*(?:build|\[[^\]]*\bbuild\b[^\]]*\])/);
  assert.match(ghcrSrc, /docker buildx imagetools create/);
  assert.match(ghcrSrc, /tags:\s*\['v\*\.\*\.\*'\]/);
  assert.doesNotMatch(ghcrSrc, /branches:\s*\[main\]/);
  assert.doesNotMatch(ghcrSrc, /type=ref,event=branch/);
  assert.doesNotMatch(ghcrSrc, /type=sha,prefix=sha-/);
  assert.doesNotMatch(ghcrSrc, /pattern=\{\{major\}\}\.\{\{minor\}\}/);
  assert.match(ghcrSrc, /type=raw,value=\$\{\{\s*(?:steps\.release|needs\.prepare)\.outputs\.version\s*\}\}/);
  assert.match(ghcrSrc, /--tag "\$\{IMAGE_REPO\}:latest"/);
  assert.match(ghcrSrc, /docker logout ghcr\.io/);
  assert.match(ghcrSrc, /ghcr\.io/);
  assert.match(ghcrSrc, /packages:\s*write/);

  // 3. Keyless 3-stage interactive Showcase: zero auto-seeding, full 3-stage craft, zero anti-slop findings, zero resurrection
  await withIsolatedTestEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    // Fresh workspace remains strictly empty until user triggers showcase
    assert.deepEqual(await listProjects('ws-demo'), []);
    assert.deepEqual(await listProjectSummaries('ws-demo'), []);

    const catRes = await showcaseGet(new Request('http://localhost:3000/api/projects/showcase'));
    assert.equal(catRes.status, 200);
    const catJson = (await catRes.json()) as { showcases: Array<{ slug: string }> };
    assert.ok(catJson.showcases.length >= 1);

    const createRes = await showcasePost(
      new Request('http://localhost:3000/api/projects/showcase', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale: 'zh' }),
      })
    );
    assert.equal(createRes.status, 201);
    const { project } = (await createRes.json()) as {
      project: Awaited<ReturnType<typeof createNewProject>>;
    };

    // Stage 1 completeness
    assert.ok(project.productGraph.brief.length > 40);
    assert.equal(project.productGraph.tensionCards.length, 3);
    assert.equal(project.productGraph.genuiSurfaces.length, 1);
    assert.equal(project.productGraph.genuiSurfaces[0].resolvedValue?.length, 4);

    // Stage 2 multi-screen wireframe completeness
    const parsedSketch = JSON.parse(project.sketchSceneJson) as { elements: unknown[] };
    assert.ok(parsedSketch.elements.length >= 20);

    // Stage 3 multi-page interactive prototype + 4 states + dual theme + multi-branch versions
    assert.deepEqual(Object.keys(project.files).sort(), [
      'index.html',
      'orders.html',
      'subscription.html',
    ]);
    for (const [fp, html] of Object.entries(project.files)) {
      assert.match(html, /html\[data-theme="dark"\]/, `${fp} must support dark theme tokens`);
      for (const stateName of ['populated', 'empty', 'loading', 'error']) {
        assert.ok(
          html.includes(`data-hidesign-state-view="${stateName}"`),
          `${fp} must declare native "${stateName}" state slot`
        );
      }
      const findings = lintPrototypeAntiSlop(html);
      const errors = findings.filter((f) => f.severity === 'error');
      assert.deepEqual(errors, [], `${fp} must have zero anti-slop errors`);
    }

    assert.equal(project.versions.length, 6);
    assert.ok(project.versions.some((v) => v.branchName === 'compact-barista'));

    // Workflow sync check: zero stale drift banners out of the box
    const wf = evaluateStageWorkflow(project);
    assert.equal(wf.ideaReady, true);
    assert.equal(wf.hasSketch, true);
    assert.equal(wf.hasPrototype, true);
    assert.equal(wf.sketchStaleFromIdea, false);
    assert.equal(wf.prototypeStaleFromIdea, false);
    assert.equal(wf.prototypeStaleFromSketch, false);

    // EntryHomeView renders Showcase CTA cleanly when onCreateShowcase is wired
    const homeMarkup = renderToStaticMarkup(
      React.createElement(EntryHomeView, {
        railOpen: false,
        section: 'home',
        projects: [],
        catalog: null,
        tokensBySlug: {},
        isLiveModel: false,
        modelLabel: '',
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
        onCreateShowcase: async () => {},
      })
    );
    assert.ok(homeMarkup.includes('data-hidesign-showcase-cta="hero"'));
    assert.ok(homeMarkup.includes('data-hidesign-showcase-cta="home-empty"'));

    // Populated workspace with live model keeps Recent Projects header clean (no "载入三阶段示范" / "Try 3-Stage Showcase" clutter)
    const { I18nProvider } = await import('../apps/web/src/lib/i18n.tsx');
    const populatedHomeProps = {
      railOpen: false,
      section: 'home' as const,
      projects: [stripProjectForListSummary(toProjectListSummary(project))],
      catalog: null,
      tokensBySlug: {},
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
      onCreateShowcase: async () => {},
    };
    const populatedLiveHomeMarkup = renderToStaticMarkup(
      React.createElement(EntryHomeView, populatedHomeProps)
    );
    const populatedLiveHomeEnMarkup = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(EntryHomeView, populatedHomeProps)
      )
    );
    assert.equal(populatedLiveHomeMarkup.includes('data-hidesign-showcase-cta="recent-header"'), false);
    assert.equal(populatedLiveHomeMarkup.includes('载入三阶段示范'), false);
    assert.equal(populatedLiveHomeEnMarkup.includes('data-hidesign-showcase-cta="recent-header"'), false);
    assert.equal(populatedLiveHomeEnMarkup.includes('Try 3-Stage Showcase'), false);

    // Deleting 1 screen from the 3-screen Showcase updates screenCount accurately from 3 -> 2
    const afterScreenDelete = await updateProjectAtomic(project.id, 'ws-demo', (curr) => {
      const nextFiles = { ...curr.files };
      delete nextFiles['orders.html'];
      return { ...curr, files: nextFiles };
    });
    assert.ok(afterScreenDelete);
    assert.equal(toProjectListSummary(afterScreenDelete).screenCount, 2);

    // Deleting the showcase project leaves workspace permanently empty (zero resurrection)
    assert.equal(await deleteProject(project.id, 'ws-demo'), true);
    assert.deepEqual(await listProjects('ws-demo'), []);
  });
});

test('Phase 1.5: 120Hz Excalidraw zero-impact red line — zero global wheel/touchmove/pointermove listeners in Phase 1 modules', async () => {
  const phase1TouchedFiles = [
    'apps/web/src/lib/requestOrigin.ts',
    'apps/web/src/lib/turnTokenMetering.ts',
    'apps/web/src/lib/sketchRasterizer.ts',
    'apps/web/middleware.ts',
    'apps/web/src/components/od/ProjectThumbnailCover.tsx',
    'apps/web/src/components/od/EntryHomeView.tsx',
    'packages/shared/src/showcaseBlueprints.ts',
    'packages/db/src/showcaseProjects.ts',
  ];

  for (const rel of phase1TouchedFiles) {
    const src = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /(?:window|document)\.addEventListener\(\s*['"](?:wheel|touchmove|pointermove)['"]/,
      `${rel} must NEVER register global wheel/touchmove/pointermove listeners`
    );
  }
});
