import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  resolveAuthMode,
  type AuthCapabilities,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  assertEncryptionKeySecurity,
  encryptSecret,
  hashPassword,
  hashPasswordAsync,
  isEncryptionKeyWeakOrDefault,
  verifyPasswordAsync,
} from '../packages/db/src/crypto.ts';
import {
  buildVaultStatusFromEntry,
  clearRevokedSessionsForTests,
  computeNextVaultEntryOnActivate,
  computeNextVaultEntryOnDeleteModel,
  computeNextVaultEntryOnSave,
  deleteWorkspaceByokSecret,
  getAuthCapabilities,
  getRevokedTokenCountForTests,
  getSessionUserByToken,
  getWorkspaceByokConfig,
  getWorkspaceByokStatus,
  loginUser,
  pgRowToStoredVaultEntry,
  pruneExpiredSessions,
  registerUser,
  resolveByokConfigFromEntry,
  resolveProxyHeaderUser,
  resolveRequestUser,
  resolveUserFromHeadersAndToken,
  revokeSessionToken,
  saveWorkspaceByokSecret,
  SESSION_COOKIE_NAME,
  unlockWithAccessPassword,
} from '../packages/db/src/auth.ts';
import { listCustomDsRecords } from '../packages/db/src/customDesignSystems.ts';
import {
  createNewProject,
  duplicateProject,
  getProjectById,
  saveProject,
} from '../packages/db/src/repository.ts';
import {
  getPersistentWorkspaceUsage,
  recordPersistentWorkspaceUsage,
} from '../packages/db/src/usage.ts';
import {
  assertSafeByokBaseUrl,
  clearLocalCliRuntimeCacheForTests,
  createCustomDesignSystem,
  createSafeByokFetch,
  getLocalCliAccessPolicy,
  resetRateLimitStoreForTests,
  validateByokBaseUrlSync,
} from '../packages/agent-core/src/index.ts';
import { GET as authMeGet } from '../apps/web/app/api/auth/me/route.ts';
import { POST as authLoginPost } from '../apps/web/app/api/auth/login/route.ts';
import { POST as authRegisterPost } from '../apps/web/app/api/auth/register/route.ts';
import { POST as authLogoutPost } from '../apps/web/app/api/auth/logout/route.ts';
import {
  POST as projectActionPost,
  PUT as projectUpdatePut,
} from '../apps/web/app/api/projects/[id]/route.ts';
import {
  PATCH as commentsPatch,
  POST as commentsPost,
} from '../apps/web/app/api/projects/[id]/comments/route.ts';
import {
  GET as shareGet,
  POST as sharePost,
} from '../apps/web/app/api/share/[slug]/route.ts';
import { POST as byokSavePost } from '../apps/web/app/api/settings/byok/route.ts';
import { POST as byokTestPost } from '../apps/web/app/api/settings/byok/test/route.ts';
import { POST as assetsPost } from '../apps/web/app/api/assets/route.ts';
import { POST as agentStreamPost } from '../apps/web/app/api/agent/stream/route.ts';
import { POST as shuffleTensionPost } from '../apps/web/app/api/projects/[id]/shuffle-tension/route.ts';
import { sanitizePublicProject } from '../apps/web/src/lib/publicShare.ts';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome.tsx';
import { CommandPaletteModal } from '../apps/web/src/components/od/CommandPaletteModal.tsx';
import {
  AuthModal,
  ModelSettingsModal,
  ShareHandoffModal,
} from '../apps/web/src/components/StudioModals.tsx';

const MANAGED_ENV_KEYS = [
  'HIDESIGN_DATA_DIR',
  'HIDESIGN_AUTH_MODE',
  'HIDESIGN_REQUIRE_AUTH',
  'HIDESIGN_ACCESS_PASSWORD',
  'HIDESIGN_ALLOW_SIGNUP',
  'HIDESIGN_INVITE_CODE',
  'HIDESIGN_SHARED_WORKSPACE',
  'HIDESIGN_SHARED_WORKSPACE_NAME',
  'HIDESIGN_TRUST_PROXY_USER_HEADER',
  'HIDESIGN_TRUST_PROXY_EMAIL_HEADER',
  'HIDESIGN_TRUST_PROXY_NAME_HEADER',
  'HIDESIGN_ENABLE_LOCAL_CLI',
  'HIDESIGN_ENCRYPTION_KEY',
  'HIDESIGN_AUTH_SECRET',
  'HIDESIGN_ALLOW_PRIVATE_BASE_URL',
  'HIDESIGN_AUTH_RATE_LIMIT_PER_MIN',
  'HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN',
  'HIDESIGN_SHARE_COMMENT_RATE_LIMIT_PER_MIN',
  'HIDESIGN_BYOK_TEST_RATE_LIMIT_PER_MIN',
  'HIDESIGN_ASSETS_RATE_LIMIT_PER_MIN',
  'HIDESIGN_DAILY_RUN_LIMIT',
  'DATABASE_URL',
  'NODE_ENV',
] as const;

async function withIsolatedEnv<T>(
  overrides: Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string | undefined>>,
  fn: (tmpDir: string) => Promise<T>
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of MANAGED_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-route-b-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetRateLimitStoreForTests();
  clearRevokedSessionsForTests();
  try {
    return await fn(tmpDir);
  } finally {
    const flushPending = (
      globalThis as { __hidesignFlushPendingProjectStoreWrites?: () => Promise<void> }
    ).__hidesignFlushPendingProjectStoreWrites;
    if (typeof flushPending === 'function') {
      await flushPending().catch(() => undefined);
    }
    resetRateLimitStoreForTests();
    clearRevokedSessionsForTests();
    for (const key of MANAGED_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await fs
      .rm(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 })
      .catch(() => undefined);
  }
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return match ? `${SESSION_COOKIE_NAME}=${match[1]}` : '';
}

test('Unified resolveAuthMode & local CLI decoupling respect all 3 modes and legacy HIDESIGN_REQUIRE_AUTH', () => {
  // Auth mode resolution
  assert.equal(resolveAuthMode({}), 'none');
  assert.equal(resolveAuthMode({ HIDESIGN_REQUIRE_AUTH: 'false' }), 'none');
  assert.equal(resolveAuthMode({ HIDESIGN_REQUIRE_AUTH: 'true' }), 'accounts');
  assert.equal(resolveAuthMode({ HIDESIGN_ACCESS_PASSWORD: 'secret' }), 'password');
  assert.equal(
    resolveAuthMode({ HIDESIGN_REQUIRE_AUTH: 'true', HIDESIGN_ACCESS_PASSWORD: 'secret' }),
    'password'
  );
  assert.equal(
    resolveAuthMode({
      HIDESIGN_AUTH_MODE: 'none',
      HIDESIGN_REQUIRE_AUTH: 'true',
      HIDESIGN_ACCESS_PASSWORD: 'secret',
    }),
    'none'
  );
  assert.equal(resolveAuthMode({ HIDESIGN_AUTH_MODE: 'password' }), 'password');
  assert.equal(resolveAuthMode({ HIDESIGN_AUTH_MODE: 'accounts' }), 'accounts');
  // Unrecognized explicit HIDESIGN_AUTH_MODE fails closed (never opens as none)
  assert.equal(resolveAuthMode({ HIDESIGN_AUTH_MODE: 'account-typo' }), 'accounts');

  // Local CLI decoupling across all 3 modes
  assert.equal(getLocalCliAccessPolicy({ HIDESIGN_AUTH_MODE: 'none' }).allowed, true);
  assert.equal(
    getLocalCliAccessPolicy({ HIDESIGN_AUTH_MODE: 'none', HIDESIGN_ENABLE_LOCAL_CLI: 'false' })
      .allowed,
    false
  );
  assert.equal(
    getLocalCliAccessPolicy({ HIDESIGN_AUTH_MODE: 'password', HIDESIGN_ACCESS_PASSWORD: 'pw' })
      .allowed,
    true
  );
  assert.equal(
    getLocalCliAccessPolicy({
      HIDESIGN_AUTH_MODE: 'password',
      HIDESIGN_ACCESS_PASSWORD: 'pw',
      HIDESIGN_ENABLE_LOCAL_CLI: 'false',
    }).allowed,
    false
  );
  assert.equal(getLocalCliAccessPolicy({ HIDESIGN_AUTH_MODE: 'accounts' }).allowed, false);
  assert.equal(
    getLocalCliAccessPolicy({
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ENABLE_LOCAL_CLI: 'true',
    }).allowed,
    true
  );
});

test('Mode `none`: zero-friction guest access, register blocked, and chrome/palette hide auth controls', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const meRes = await authMeGet(new Request('http://localhost:3000/api/auth/me'));
    assert.equal(meRes.status, 200);
    const meJson = (await meRes.json()) as {
      user: { isGuest?: boolean; workspaceId: string } | null;
      authMode: string;
      authRequired: boolean;
    };
    assert.equal(meJson.authMode, 'none');
    assert.equal(meJson.authRequired, false);
    assert.equal(meJson.user?.workspaceId, 'ws-demo');
    assert.equal(meJson.user?.isGuest, true);

    const regRes = await authRegisterPost(
      new Request('http://localhost:3000/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.com', password: 'password123' }),
      })
    );
    assert.equal(regRes.status, 403);

    // UI SSR verification: top-right account/lock triggers & ⌘K auth commands hidden in `none` mode
    const chromeHtml = renderToStaticMarkup(
      React.createElement(WorkspaceChrome, {
        activeView: 'home',
        activeProjectId: null,
        openProjectIds: [],
        projects: [],
        railOpen: true,
        isLiveModel: false,
        modelLabel: '',
        authMode: 'none',
        authRequired: false,
        user: null,
        onToggleRail: () => {},
        onGoHome: () => {},
        onSelectProjectTab: () => {},
        onCloseProjectTab: () => {},
        onOpenNewProject: () => {},
        onOpenCommandPalette: () => {},
        onOpenModelSettings: () => {},
        onOpenAuth: () => {},
      })
    );
    assert.equal(chromeHtml.includes('data-hidesign-account-trigger'), false);
    assert.equal(chromeHtml.includes('data-hidesign-access-gate-trigger'), false);

    const paletteHtml = renderToStaticMarkup(
      React.createElement(CommandPaletteModal, {
        open: true,
        projects: [],
        activeProject: null,
        designSystems: [],
        authMode: 'none',
        authRequired: false,
        onClose: () => {},
        onOpenProject: () => {},
        onNewProject: () => {},
        onChangeStage: () => {},
        onSelectDesignSystem: () => {},
        onOpenModelSettings: () => {},
        onOpenShare: () => {},
        onOpenAuth: () => {},
      })
    );
    assert.equal(paletteHtml.includes('账户与工作空间'), false);
    assert.equal(paletteHtml.includes('锁定工作空间'), false);
  });
});

test('Mode `password`: fail-closed empty password, unlock/cookie/logout revocation, password rotation, and rate limiting', async () => {
  // Misconfigured empty password in explicit password mode must fail closed
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'password' }, async () => {
    const anon = await resolveRequestUser(new Request('http://localhost:3000/api/projects'));
    assert.equal(anon, null);
    assert.throws(() => unlockWithAccessPassword('anything'), /HIDESIGN_ACCESS_PASSWORD/);
  });

  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'password',
      HIDESIGN_ACCESS_PASSWORD: 'Studio-Gate-Password-2026!',
      HIDESIGN_AUTH_RATE_LIMIT_PER_MIN: '3',
    },
    async () => {
      // Unauthenticated request blocked
      const meLocked = await authMeGet(new Request('http://localhost:3000/api/auth/me'));
      const lockedJson = (await meLocked.json()) as {
        user: null;
        authMode: string;
        authRequired: boolean;
      };
      assert.equal(lockedJson.user, null);
      assert.equal(lockedJson.authMode, 'password');
      assert.equal(lockedJson.authRequired, true);

      // Wrong password rejected (1st attempt)
      const badLogin = await authLoginPost(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
          body: JSON.stringify({ password: 'wrong' }),
        })
      );
      assert.equal(badLogin.status, 401);

      // Correct password unlocks with HttpOnly cookie (2nd attempt)
      const okLogin = await authLoginPost(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
          body: JSON.stringify({ password: 'Studio-Gate-Password-2026!' }),
        })
      );
      assert.equal(okLogin.status, 200);
      const setCookie = okLogin.headers.get('set-cookie') || '';
      assert.match(setCookie, /HttpOnly/i);
      const cookieHeader = extractSessionCookie(okLogin);
      assert.ok(cookieHeader.startsWith(`${SESSION_COOKIE_NAME}=pw1.`));

      // Cookie authenticates shared ws-demo workspace
      const authedMe = await authMeGet(
        new Request('http://localhost:3000/api/auth/me', {
          headers: { cookie: cookieHeader },
        })
      );
      const authedJson = (await authedMe.json()) as {
        user: { workspaceId: string; authSource: string; isGuest: boolean } | null;
      };
      assert.equal(authedJson.user?.workspaceId, 'ws-demo');
      assert.equal(authedJson.user?.authSource, 'password');
      assert.equal(authedJson.user?.isGuest, false);

      // Rate limit triggers on 4th attempt within 60s window
      await authLoginPost(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
          body: JSON.stringify({ password: 'wrong' }),
        })
      );
      const throttled = await authLoginPost(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.10' },
          body: JSON.stringify({ password: 'wrong' }),
        })
      );
      assert.equal(throttled.status, 429);
      assert.ok(Number(throttled.headers.get('retry-after')) >= 1);

      // Logout revokes token immediately even if cookie is replayed
      const logoutRes = await authLogoutPost(
        new Request('http://localhost:3000/api/auth/logout', {
          method: 'POST',
          headers: { cookie: cookieHeader },
        })
      );
      assert.equal(logoutRes.status, 200);
      assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/i);

      const replayedUser = await resolveRequestUser(
        new Request('http://localhost:3000/api/projects', {
          headers: { cookie: cookieHeader },
        })
      );
      assert.equal(replayedUser, null);

      // Rotating HIDESIGN_ACCESS_PASSWORD invalidates existing tokens
      const fresh = unlockWithAccessPassword('Studio-Gate-Password-2026!');
      assert.ok(await getSessionUserByToken(fresh.token));
      process.env.HIDESIGN_ACCESS_PASSWORD = 'Rotated-Password-2027!';
      assert.equal(await getSessionUserByToken(fresh.token), null);
    }
  );
});

test('Mode `accounts`: signup gating, first-user admin bootstrap, invite code, shared workspace, and server-side comment attribution', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_SHARED_WORKSPACE: 'true',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '20',
    },
    async () => {
      // Initially 0 users -> first-user bootstrap enabled
      const capsBefore = await getAuthCapabilities();
      assert.equal(capsBefore.mode, 'accounts');
      assert.equal(capsBefore.allowSignup, false);
      assert.equal(capsBefore.isFirstUserBootstrap, true);
      assert.equal(capsBefore.sharedWorkspace, true);

      // 1st user registers via API and automatically becomes admin in shared ws-demo
      const reg1 = await authRegisterPost(
        new Request('http://localhost:3000/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.1' },
          body: JSON.stringify({
            name: '林溪',
            email: 'admin@team.test',
            password: 'StrongPassword1!',
          }),
        })
      );
      assert.equal(reg1.status, 201);
      const reg1Json = (await reg1.json()) as {
        user: { role: string; workspaceId: string; name: string };
      };
      assert.equal(reg1Json.user.role, 'admin');
      assert.equal(reg1Json.user.workspaceId, 'ws-demo');
      const aliceCookie = extractSessionCookie(reg1);
      assert.ok(aliceCookie);

      // Now signup is closed by default -> 2nd user is rejected with 403
      const capsAfter = await getAuthCapabilities();
      assert.equal(capsAfter.isFirstUserBootstrap, false);

      const blockedReg = await authRegisterPost(
        new Request('http://localhost:3000/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.2' },
          body: JSON.stringify({
            name: '路人',
            email: 'stranger@team.test',
            password: 'StrongPassword2!',
          }),
        })
      );
      assert.equal(blockedReg.status, 403);

      // Enable invite code -> wrong code rejected (403), right code accepted (201) into shared ws-demo
      process.env.HIDESIGN_INVITE_CODE = 'TEAM-INVITE-9981';

      const badInvite = await authRegisterPost(
        new Request('http://localhost:3000/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.3' },
          body: JSON.stringify({
            name: '陈默',
            email: 'bob@team.test',
            password: 'StrongPassword2!',
            inviteCode: 'WRONG-CODE',
          }),
        })
      );
      assert.equal(badInvite.status, 403);

      const okInvite = await authRegisterPost(
        new Request('http://localhost:3000/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.4' },
          body: JSON.stringify({
            name: '陈默',
            email: 'bob@team.test',
            password: 'StrongPassword2!',
            inviteCode: 'TEAM-INVITE-9981',
          }),
        })
      );
      assert.equal(okInvite.status, 201);
      const bobJson = (await okInvite.json()) as {
        user: { role: string; workspaceId: string; name: string };
      };
      assert.equal(bobJson.user.role, 'editor');
      assert.equal(bobJson.user.workspaceId, 'ws-demo');
      const bobCookie = extractSessionCookie(okInvite);

      // Alice creates a project in shared ws-demo; Bob & Alice concurrently comment on it!
      const project = await createNewProject('团队协作项目', '共享空间协作验证', {
        workspaceId: 'ws-demo',
      });

      // Server-side attribution MUST override spoofed client `author` in `accounts` mode
      const [c1Res, c2Res] = await Promise.all([
        commentsPost(
          new Request(`http://localhost:3000/api/projects/${project.id}/comments`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie: bobCookie },
            body: JSON.stringify({
              author: '伪造管理员名字',
              body: '请增大卡片留白',
              elementId: 'card-1',
            }),
          }),
          { params: Promise.resolve({ id: project.id }) }
        ),
        commentsPost(
          new Request(`http://localhost:3000/api/projects/${project.id}/comments`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie: aliceCookie },
            body: JSON.stringify({
              author: '任意伪造名',
              body: '同意，顺便统一圆角',
              elementId: 'card-2',
            }),
          }),
          { params: Promise.resolve({ id: project.id }) }
        ),
      ]);
      assert.equal(c1Res.status, 201);
      assert.equal(c2Res.status, 201);

      const reloaded = await getProjectById(project.id, 'ws-demo');
      assert.equal(reloaded?.comments.length, 2, 'atomic concurrent comments must not overwrite each other');
      const authors = reloaded!.comments.map((c) => c.author).sort();
      assert.deepEqual(authors, ['林溪', '陈默']);
      assert.equal(
        reloaded!.comments.some((c) => c.author.includes('伪造')),
        false,
        'client-supplied author spoofing must be blocked in accounts mode'
      );

      // Atomic PATCH resolve & delete comments
      const targetId = reloaded!.comments[0].id;
      const patchRes = await commentsPatch(
        new Request(`http://localhost:3000/api/projects/${project.id}/comments`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: aliceCookie },
          body: JSON.stringify({ commentId: targetId, status: 'resolved_by_agent' }),
        }),
        { params: Promise.resolve({ id: project.id }) }
      );
      assert.equal(patchRes.status, 200);
      const patchedJson = (await patchRes.json()) as { project: ProjectRecord };
      assert.equal(
        patchedJson.project.comments.find((c) => c.id === targetId)?.status,
        'resolved_by_agent'
      );
    }
  );
});

test('Reverse-proxy SSO (`HIDESIGN_TRUST_PROXY_USER_HEADER`) supports shared & isolated workspaces and stays disabled when unset', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'accounts' }, async () => {
    // When HIDESIGN_TRUST_PROXY_USER_HEADER is unset, forged Remote-User header MUST NOT authenticate
    const forged = await resolveRequestUser(
      new Request('http://localhost:3000/api/projects', {
        headers: { 'Remote-User': 'attacker@evil.test' },
      })
    );
    assert.equal(forged, null);

    // Enable trusted proxy header in isolated workspace mode
    process.env.HIDESIGN_TRUST_PROXY_USER_HEADER = 'Remote-User';
    process.env.HIDESIGN_TRUST_PROXY_EMAIL_HEADER = 'Remote-Email';
    process.env.HIDESIGN_TRUST_PROXY_NAME_HEADER = 'Remote-Name';

    const isolatedUser = resolveProxyHeaderUser({
      'remote-user': 'alice_sso\r\n',
      'remote-email': 'alice@corp.io',
      'remote-name': 'Alice Lin',
    });
    assert.ok(isolatedUser);
    assert.equal(isolatedUser.authSource, 'proxy');
    assert.equal(isolatedUser.email, 'alice@corp.io');
    assert.equal(isolatedUser.name, 'Alice Lin');
    assert.match(isolatedUser.workspaceId, /^ws-proxy-[0-9a-f]{12}$/);

    // Also works via SSR header + cookie resolver
    const ssrResolved = await resolveUserFromHeadersAndToken(
      new Headers({ 'Remote-User': 'bob@corp.io' }),
      undefined
    );
    assert.ok(ssrResolved);
    assert.equal(ssrResolved.email, 'bob@corp.io');
    assert.equal(ssrResolved.name, 'bob');
    assert.notEqual(ssrResolved.workspaceId, isolatedUser.workspaceId);

    // With HIDESIGN_SHARED_WORKSPACE=true, proxy users share ws-demo
    process.env.HIDESIGN_SHARED_WORKSPACE = 'true';
    const sharedProxyUser = await resolveRequestUser(
      new Request('http://localhost:3000/api/projects', {
        headers: { 'Remote-User': 'bob@corp.io', 'Remote-Name': 'Bob Chen' },
      })
    );
    assert.ok(sharedProxyUser);
    assert.equal(sharedProxyUser.workspaceId, 'ws-demo');
    assert.equal(sharedProxyUser.name, 'Bob Chen');
    assert.equal(sharedProxyUser.authSource, 'proxy');
  });
});

test('Async scrypt verification, expired session pruning, lossless legacy auth.json vault compatibility, PG multi-model parity, and prod encryption key guard', async () => {
  // 1. Non-blocking async scrypt cross-verifies with legacy sync hashPassword
  const [asyncHash1, asyncHash2] = await Promise.all([
    hashPasswordAsync('SecretPass#1'),
    hashPasswordAsync('SecretPass#2'),
  ]);
  assert.ok(asyncHash1.startsWith('scrypt:'));
  assert.equal(await verifyPasswordAsync('SecretPass#1', asyncHash1), true);
  assert.equal(await verifyPasswordAsync('wrong', asyncHash1), false);
  assert.equal(await verifyPasswordAsync('SecretPass#2', asyncHash2), true);
  const legacySyncHash = hashPassword('LegacyPass#9');
  assert.equal(await verifyPasswordAsync('LegacyPass#9', legacySyncHash), true);
  assert.equal(await verifyPasswordAsync('anything', 'scrypt:salt:not-hex'), false);

  // 2. Production HIDESIGN_ENCRYPTION_KEY guard
  assert.equal(isEncryptionKeyWeakOrDefault(''), true);
  assert.equal(isEncryptionKeyWeakOrDefault('replace-with-strong-32-byte-random-secret'), true);
  assert.equal(isEncryptionKeyWeakOrDefault('change-me-in-production-32-bytes'), true);
  assert.equal(isEncryptionKeyWeakOrDefault('short-key'), true);
  const strongKey = 'a9f8c7d6e5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a392';
  assert.equal(isEncryptionKeyWeakOrDefault(strongKey), false);

  // Guard throws in production + protected auth mode with weak/empty key
  assert.throws(
    () =>
      assertEncryptionKeySecurity({
        NODE_ENV: 'production',
        HIDESIGN_AUTH_MODE: 'password',
        HIDESIGN_ACCESS_PASSWORD: 'pw',
        HIDESIGN_ENCRYPTION_KEY: 'replace-with-strong-32-byte-random-secret',
      }),
    /HIDESIGN_ENCRYPTION_KEY/
  );
  assert.throws(
    () =>
      assertEncryptionKeySecurity({
        NODE_ENV: 'production',
        HIDESIGN_AUTH_MODE: 'accounts',
      }),
    /HIDESIGN_ENCRYPTION_KEY/
  );
  // Passes with strong 32+ char key OR in local `none` mode OR in non-production
  assert.doesNotThrow(() =>
    assertEncryptionKeySecurity({
      NODE_ENV: 'production',
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ENCRYPTION_KEY: strongKey,
    })
  );
  assert.doesNotThrow(() =>
    assertEncryptionKeySecurity({
      NODE_ENV: 'production',
      HIDESIGN_AUTH_MODE: 'none',
    })
  );

  // 3. Lossless legacy auth.json vault compatibility + expired session cleanup
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'accounts', HIDESIGN_ALLOW_SIGNUP: 'true' }, async (tmpDir) => {
    const encryptedLegacyKey = encryptSecret('sk-legacy-preserved-key-778899');
    const nowIso = new Date().toISOString();
    const expiredIso = new Date(Date.now() - 60_000).toISOString();

    const legacyAuthJson = {
      users: [],
      workspaces: [],
      sessions: [
        {
          tokenHash: 'deadbeef-expired-session',
          userId: 'usr-old',
          workspaceId: 'ws-demo',
          expiresAt: expiredIso,
          createdAt: expiredIso,
        },
      ],
      vaults: {
        'ws-demo': {
          workspaceId: 'ws-demo',
          provider: 'openai',
          model: 'gpt-5.2',
          baseUrl: 'https://relay.example.com/v1',
          encryptedApiKey: encryptedLegacyKey,
          keyPreview: 'sk-le•••8899',
          visionSupported: true,
          updatedAt: nowIso,
          profiles: [
            {
              id: 'openai::gpt-5.2',
              provider: 'openai',
              model: 'gpt-5.2',
              baseUrl: 'https://relay.example.com/v1',
              encryptedApiKey: encryptedLegacyKey,
              keyPreview: 'sk-le•••8899',
              visionSupported: true,
              updatedAt: nowIso,
            },
            {
              id: 'local-codex::default',
              provider: 'local-codex',
              model: 'default',
              encryptedApiKey: 'local-cli:none',
              keyPreview: '本地 CLI 授权',
              updatedAt: nowIso,
            },
          ],
        },
      },
    };
    await fs.writeFile(
      path.join(tmpDir, 'auth.json'),
      JSON.stringify(legacyAuthJson, null, 2),
      'utf8'
    );

    // Seamless fallback read from legacy auth.json without vault.json existing
    const legacyStatus = await getWorkspaceByokStatus('ws-demo');
    assert.equal(legacyStatus.configured, true);
    assert.equal(legacyStatus.model, 'gpt-5.2');
    assert.equal(legacyStatus.savedModels?.length, 2);
    const legacyCfg = await getWorkspaceByokConfig('ws-demo');
    assert.equal(legacyCfg?.apiKey, 'sk-legacy-preserved-key-778899');

    // Registering a new user & pruning expired sessions MUST preserve legacy auth.json `vaults`
    const prunedCount = await pruneExpiredSessions();
    assert.equal(prunedCount, 1);
    const reg = await registerUser({
      email: 'keeper@team.test',
      password: 'Password123!',
      name: 'Keeper',
    });
    assert.ok(reg.token);
    const afterRegCfg = await getWorkspaceByokConfig('ws-demo');
    assert.equal(afterRegCfg?.apiKey, 'sk-legacy-preserved-key-778899');

    // Writing a new model migrates cleanly to vault.json; deleting all never resurrects legacy auth.json
    await saveWorkspaceByokSecret('ws-demo', {
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      apiKey: 'sk-ant-new-secret-1122',
    });
    const migratedStatus = await getWorkspaceByokStatus('ws-demo');
    assert.equal(migratedStatus.savedModels?.length, 3);

    await deleteWorkspaceByokSecret('ws-demo');
    const clearedStatus = await getWorkspaceByokStatus('ws-demo');
    assert.equal(clearedStatus.configured, false);
  });

  // 4. PostgreSQL `profiles` JSONB multi-model parity helpers + SQL migration invariants
  const saved1 = computeNextVaultEntryOnSave('ws-pg', undefined, {
    provider: 'openai',
    model: 'gpt-4o',
    apiKey: 'sk-pg-openai-11111111',
    baseUrl: 'https://relay.example.com/v1',
  });
  assert.ok(saved1);
  const pgRow1 = {
    workspaceId: saved1.workspaceId,
    provider: saved1.provider,
    model: saved1.model,
    baseUrl: saved1.baseUrl || null,
    encryptedApiKey: saved1.encryptedApiKey,
    keyPreview: saved1.keyPreview,
    visionSupported: null,
    profiles: saved1.profiles,
    updatedAt: new Date(saved1.updatedAt),
  };
  const hydrated1 = pgRowToStoredVaultEntry(pgRow1);
  const saved2 = computeNextVaultEntryOnSave('ws-pg', hydrated1, {
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    apiKey: '',
    baseUrl: 'https://relay.example.com/v1',
  });
  assert.ok(saved2);
  assert.equal(buildVaultStatusFromEntry(saved2).savedModels?.length, 2);

  // Switch active model in PG parity path & verify decrypted key reuse
  const activated = computeNextVaultEntryOnActivate('ws-pg', saved2, 'openai::gpt-4o');
  assert.ok(activated);
  assert.equal(activated.provider, 'openai');
  assert.equal(resolveByokConfigFromEntry(activated)?.apiKey, 'sk-pg-openai-11111111');
  assert.equal(
    resolveByokConfigFromEntry(activated, { provider: 'anthropic', model: 'claude-sonnet-4' })
      ?.apiKey,
    'sk-pg-openai-11111111'
  );

  // Delete one saved model in PG parity path -> falls back cleanly to remaining model
  const afterDelPg = computeNextVaultEntryOnDeleteModel('ws-pg', activated, 'openai::gpt-4o');
  assert.ok(afterDelPg);
  assert.equal(afterDelPg.provider, 'anthropic');
  assert.equal(buildVaultStatusFromEntry(afterDelPg).savedModels?.length, 1);

  const [schemaSrc, sqlSrc] = await Promise.all([
    fs.readFile(path.resolve(process.cwd(), 'packages/db/src/schema.ts'), 'utf8'),
    fs.readFile(path.resolve(process.cwd(), 'packages/db/drizzle/0000_initial.sql'), 'utf8'),
  ]);
  assert.match(schemaSrc, /profiles:\s*jsonb\('profiles'\)/);
  assert.match(sqlSrc, /ALTER TABLE workspace_vault_secrets ADD COLUMN IF NOT EXISTS profiles JSONB;/);
});

test('SSRF guard blocks loopback/private/link-local/cloud metadata/DNS rebinding in protected modes and protects API endpoints', async () => {
  const protectedEnv = { HIDESIGN_AUTH_MODE: 'accounts' };
  const localEnv = { HIDESIGN_AUTH_MODE: 'none' };

  // Non-HTTP(S) & credentialed URLs always rejected
  assert.equal(validateByokBaseUrlSync('file:///etc/passwd', localEnv).ok, false);
  assert.equal(validateByokBaseUrlSync('ftp://example.com/v1', localEnv).ok, false);
  assert.equal(validateByokBaseUrlSync('https://user:pass@api.example.com/v1', localEnv).ok, false);

  // Cloud metadata targets blocked even in local mode
  for (const metaUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.170.2/v2/credentials',
    'http://100.100.100.200/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/',
  ]) {
    assert.equal(validateByokBaseUrlSync(metaUrl, localEnv).ok, false, `must block ${metaUrl}`);
    assert.equal(validateByokBaseUrlSync(metaUrl, protectedEnv).ok, false, `must block ${metaUrl}`);
  }

  // Loopback / RFC1918 / ULA / bare internal service names blocked in protected modes, allowed in local mode
  const privateTargets = [
    'http://127.0.0.1:11434/v1',
    'http://localhost:1234/v1',
    'http://[::1]:11434/v1',
    'http://0.0.0.0:8080/v1',
    'http://10.0.0.5:8000/v1',
    'http://172.16.0.10/v1',
    'http://192.168.1.25/v1',
    'http://[::ffff:127.0.0.1]:8080/v1',
    'http://postgres:5432/v1',
    'http://gateway.internal/v1',
  ];
  for (const target of privateTargets) {
    assert.equal(
      validateByokBaseUrlSync(target, protectedEnv).ok,
      false,
      `protected mode must block ${target}`
    );
  }
  assert.equal(validateByokBaseUrlSync('http://127.0.0.1:11434/v1', localEnv).ok, true);
  assert.equal(
    validateByokBaseUrlSync('http://127.0.0.1:11434/v1', {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_PRIVATE_BASE_URL: 'true',
    }).ok,
    true
  );

  // DNS rebinding / nip.io check via injectable lookup
  await assert.rejects(
    () =>
      assertSafeByokBaseUrl('https://evil.nip.io/v1', {
        env: protectedEnv,
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    /SSRF/
  );
  await assert.rejects(
    () =>
      assertSafeByokBaseUrl('https://rebind.example.com/v1', {
        env: protectedEnv,
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    /SSRF/
  );
  const safeUrl = await assertSafeByokBaseUrl('https://openrouter.ai/api/v1', {
    env: protectedEnv,
    lookup: async () => [{ address: '104.18.2.115', family: 4 }],
  });
  assert.equal(safeUrl, 'https://openrouter.ai/api/v1');

  // API route enforcement: SSRF rejected with 400 + rate-limit & quota return 429
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'password',
      HIDESIGN_ACCESS_PASSWORD: 'Secret-Gate-Password!',
      HIDESIGN_BYOK_TEST_RATE_LIMIT_PER_MIN: '2',
      HIDESIGN_ASSETS_RATE_LIMIT_PER_MIN: '2',
      HIDESIGN_DAILY_RUN_LIMIT: '1',
    },
    async () => {
      const loginRes = await authLoginPost(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'Secret-Gate-Password!' }),
        })
      );
      const cookie = extractSessionCookie(loginRes);

      const ssrfSave = await byokSavePost(
        new Request('http://localhost:3000/api/settings/byok', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({
            provider: 'openai',
            model: 'gpt-4o',
            apiKey: 'sk-test-123456',
            baseUrl: 'http://169.254.169.254/latest/meta-data',
          }),
        })
      );
      assert.equal(ssrfSave.status, 400);

      const ssrfTest = await byokTestPost(
        new Request('http://localhost:3000/api/settings/byok/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie, 'x-forwarded-for': '198.51.100.9' },
          body: JSON.stringify({
            provider: 'openai',
            model: 'gpt-4o',
            apiKey: 'sk-test-123456',
            baseUrl: 'http://127.0.0.1:11434/v1',
          }),
        })
      );
      assert.equal(ssrfTest.status, 400);

      // Consume the remaining rate limit slot on byok/test, then 3rd call hits 429
      await byokTestPost(
        new Request('http://localhost:3000/api/settings/byok/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie, 'x-forwarded-for': '198.51.100.9' },
          body: JSON.stringify({ provider: 'openai', model: 'gpt-4o', apiKey: '' }),
        })
      );
      const rateLimitedTest = await byokTestPost(
        new Request('http://localhost:3000/api/settings/byok/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie, 'x-forwarded-for': '198.51.100.9' },
          body: JSON.stringify({ provider: 'openai', model: 'gpt-4o', apiKey: '' }),
        })
      );
      assert.equal(rateLimitedTest.status, 429);

      // Exhaust daily quota (limit=1) -> shuffle-tension returns 429
      await recordPersistentWorkspaceUsage('ws-demo', 500);
      const proj = await createNewProject('配额测试', '测试每日额度拦截', { workspaceId: 'ws-demo' });
      proj.productGraph.tensionCards = [
        {
          id: 't1',
          title: '方向一',
          tagline: '简短描述',
          persona: '设计师',
          differentiator: '聚焦主任务',
          accentHint: '#181715',
          recommendedDesignSystem: 'claude',
        },
      ];
      await saveProject(proj);

      const quotaShuffle = await shuffleTensionPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}/shuffle-tension`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ tensionId: 't1' }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(quotaShuffle.status, 429);

      // Rate limit on POST /api/assets
      await assetsPost(
        new Request('http://localhost:3000/api/assets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ name: 'Brand A', skipLlmEnrichment: true }),
        })
      );
      await assetsPost(
        new Request('http://localhost:3000/api/assets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ name: 'Brand B', skipLlmEnrichment: true }),
        })
      );
      const rlAssets = await assetsPost(
        new Request('http://localhost:3000/api/assets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ name: 'Brand C', skipLlmEnrichment: true }),
        })
      );
      assert.equal(rlAssets.status, 429);
    }
  );
});

test('Public share defaults private with high-entropy slug, supports enable/rotate/disable, strips workspaceId, and rate-limits guest comments', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'none',
      HIDESIGN_SHARE_COMMENT_RATE_LIMIT_PER_MIN: '2',
    },
    async () => {
      const proj = await createNewProject('公开评审项目', '测试显式分享开关与重置', {
        workspaceId: 'ws-demo',
      });
      assert.equal(proj.shareEnabled, false);
      assert.ok(proj.shareSlug.length >= 20, 'shareSlug must use 128-bit high-entropy token');

      const clone = await duplicateProject(proj.id, 'ws-demo');
      assert.ok(clone);
      assert.equal(clone.shareEnabled, false);
      assert.notEqual(clone.shareSlug, proj.shareSlug);

      // Private by default -> GET /api/share/[slug] returns 404
      const privateGet = await shareGet(
        new Request(`http://localhost:3000/api/share/${proj.shareSlug}`),
        { params: Promise.resolve({ slug: proj.shareSlug }) }
      );
      assert.equal(privateGet.status, 404);

      // Enable sharing explicitly via POST /api/projects/[id]
      const enableRes = await projectActionPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'update-share', shareEnabled: true }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(enableRes.status, 200);

      // Public GET succeeds & strips workspaceId
      const publicGet = await shareGet(
        new Request(`http://localhost:3000/api/share/${proj.shareSlug}`),
        { params: Promise.resolve({ slug: proj.shareSlug }) }
      );
      assert.equal(publicGet.status, 200);
      const pubJson = (await publicGet.json()) as { project: Record<string, unknown> };
      assert.equal('workspaceId' in pubJson.project, false);
      assert.equal('workspaceId' in sanitizePublicProject(proj), false);

      // Guest comment rate limit (2/min allowed, 3rd returns 429)
      for (let i = 0; i < 2; i++) {
        const okCmt = await sharePost(
          new Request(`http://localhost:3000/api/share/${proj.shareSlug}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.55' },
            body: JSON.stringify({ author: '访客', text: `反馈 ${i}` }),
          }),
          { params: Promise.resolve({ slug: proj.shareSlug }) }
        );
        assert.equal(okCmt.status, 201);
      }
      const limitedCmt = await sharePost(
        new Request(`http://localhost:3000/api/share/${proj.shareSlug}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.55' },
          body: JSON.stringify({ author: '访客', text: '超出限流' }),
        }),
        { params: Promise.resolve({ slug: proj.shareSlug }) }
      );
      assert.equal(limitedCmt.status, 429);

      // Rotate slug -> old slug immediately 404, new slug 200
      const oldSlug = proj.shareSlug;
      const rotateRes = await projectActionPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'update-share', rotateSlug: true }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      const rotatedJson = (await rotateRes.json()) as { project: ProjectRecord };
      const newSlug = rotatedJson.project.shareSlug;
      assert.notEqual(newSlug, oldSlug);

      const oldAfterRotate = await shareGet(
        new Request(`http://localhost:3000/api/share/${oldSlug}`),
        { params: Promise.resolve({ slug: oldSlug }) }
      );
      assert.equal(oldAfterRotate.status, 404);

      const newAfterRotate = await shareGet(
        new Request(`http://localhost:3000/api/share/${newSlug}`),
        { params: Promise.resolve({ slug: newSlug }) }
      );
      assert.equal(newAfterRotate.status, 200);

      // Disable sharing -> immediately 404
      await projectActionPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'update-share', shareEnabled: false }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      const afterDisable = await shareGet(
        new Request(`http://localhost:3000/api/share/${newSlug}`),
        { params: Promise.resolve({ slug: newSlug }) }
      );
      assert.equal(afterDisable.status, 404);

      // ShareHandoffModal SSR reflects toggle & reset controls accurately
      const privateModalHtml = renderToStaticMarkup(
        React.createElement(ShareHandoffModal, {
          open: true,
          project: { ...proj, shareEnabled: false },
          designMd: '',
          tokensCss: '',
          onClose: () => {},
          onDigestComments: () => {},
          onUpdateShareSettings: async () => {},
        })
      );
      assert.ok(privateModalHtml.includes('开启公开链接'));
      assert.equal(privateModalHtml.includes('重置链接'), false);

      const enabledModalHtml = renderToStaticMarkup(
        React.createElement(ShareHandoffModal, {
          open: true,
          project: { ...proj, shareEnabled: true, shareSlug: newSlug },
          designMd: '',
          tokensCss: '',
          onClose: () => {},
          onDigestComments: () => {},
          onUpdateShareSettings: async () => {},
        })
      );
      assert.ok(enabledModalHtml.includes('关闭公开链接'));
      assert.ok(enabledModalHtml.includes('重置链接'));
      assert.ok(enabledModalHtml.includes(newSlug));
    }
  );
});

test('UI logout/401 state clearing, AuthModal modes, and Docker / env hygiene contracts', async () => {
  // 1. AuthModal SSR across password, invite-gated accounts, closed signup, and proxy SSO
  const pwCaps: AuthCapabilities = {
    mode: 'password',
    authRequired: true,
    passwordConfigured: true,
    allowSignup: false,
    inviteRequired: false,
    sharedWorkspace: false,
    proxyHeaderEnabled: false,
  };
  const pwModalHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      open: true,
      user: null,
      authMode: 'password',
      authRequired: true,
      authCapabilities: pwCaps,
      onAuthed: () => {},
      onLogout: async () => {},
      onClose: () => {},
    })
  );
  assert.ok(pwModalHtml.includes('解锁 HiDesign'));
  assert.equal(pwModalHtml.includes('注册账号'), false);

  const inviteCaps: AuthCapabilities = {
    mode: 'accounts',
    authRequired: true,
    passwordConfigured: false,
    allowSignup: false,
    inviteRequired: true,
    sharedWorkspace: true,
    proxyHeaderEnabled: false,
    isFirstUserBootstrap: true,
  };
  const inviteModalHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      open: true,
      user: null,
      authMode: 'accounts',
      authRequired: true,
      authCapabilities: inviteCaps,
      onAuthed: () => {},
      onLogout: async () => {},
      onClose: () => {},
    })
  );
  assert.ok(inviteModalHtml.includes('团队邀请码'));
  assert.ok(inviteModalHtml.includes('初始化管理员'));
  assert.ok(inviteModalHtml.includes('注册并加入团队空间'));

  const proxyUserHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      open: true,
      user: {
        id: 'proxy-1',
        email: 'sso@corp.io',
        name: 'SSO User',
        workspaceId: 'ws-demo',
        workspaceName: '团队空间',
        role: 'editor',
        isGuest: false,
        authSource: 'proxy',
      },
      authMode: 'accounts',
      authRequired: true,
      authCapabilities: { ...inviteCaps, proxyHeaderEnabled: true },
      onAuthed: () => {},
      onLogout: async () => {},
      onClose: () => {},
    })
  );
  assert.ok(proxyUserHtml.includes('反向代理 SSO'));
  assert.equal(proxyUserHtml.includes('退出登录'), false);

  // 2. Source-level regressions: no `.then(onClose)` logout bug, stale client state reset, Docker & docs hygiene
  const root = process.cwd();
  const [modalsSrc, appSrc, pkgSrc, dockerfileSrc, composeSrc, envExampleSrc, readmeSrc] =
    await Promise.all([
      fs.readFile(path.join(root, 'apps/web/src/components/StudioModals.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
      fs.readFile(path.join(root, 'package.json'), 'utf8'),
      fs.readFile(path.join(root, 'Dockerfile'), 'utf8'),
      fs.readFile(path.join(root, 'docker-compose.yml'), 'utf8'),
      fs.readFile(path.join(root, '.env.example'), 'utf8'),
      fs.readFile(path.join(root, 'README.md'), 'utf8'),
    ]);

  assert.equal(modalsSrc.includes('onLogout().then(onClose)'), false);
  assert.match(modalsSrc, /if \(!authRequired\)\s*\{\s*onClose\(\);/);

  assert.match(appSrc, /const clearWorkspaceSessionState = useCallback/);
  assert.match(appSrc, /setVaultStatus\(\{ configured: false \}\)/);
  assert.match(appSrc, /setByok\(DEFAULT_BYOK\)/);
  assert.match(appSrc, /setUsage\(null\)/);
  assert.match(appSrc, /setOpenProjectIds\(\[\]\)/);
  assert.match(appSrc, /setActiveProjectId\(null\)/);
  assert.match(appSrc, /const handleUnauthorized = useCallback/);

  // Zero dead preview-edge references across Docker / package.json / docs
  assert.equal(pkgSrc.includes('preview-edge'), false);
  assert.equal(dockerfileSrc.includes('preview-edge'), false);
  assert.equal(composeSrc.includes('preview-edge'), false);
  assert.equal(composeSrc.includes('change-me-in-production-32-bytes'), false);
  assert.equal(composeSrc.includes('HIDESIGN_REQUIRE_AUTH: ${HIDESIGN_REQUIRE_AUTH:-true}'), false);
  assert.match(composeSrc, /minio-init:/);
  assert.match(composeSrc, /minio:\s*\n\s*condition:\s*service_healthy/);
  assert.match(composeSrc, /minio-init:\s*\n\s*condition:\s*service_completed_successfully/);
  assert.match(composeSrc, /env_file:/);

  assert.match(envExampleSrc, /HIDESIGN_AUTH_MODE=/);
  assert.match(envExampleSrc, /HIDESIGN_ACCESS_PASSWORD/);
  assert.match(envExampleSrc, /HIDESIGN_ALLOW_SIGNUP=/);
  assert.match(envExampleSrc, /HIDESIGN_INVITE_CODE/);
  assert.match(envExampleSrc, /HIDESIGN_SHARED_WORKSPACE=/);
  assert.match(envExampleSrc, /HIDESIGN_TRUST_PROXY_USER_HEADER/);
  assert.match(envExampleSrc, /HIDESIGN_ENABLE_LOCAL_CLI/);
  assert.match(readmeSrc, /HIDESIGN_AUTH_MODE/);
  assert.equal(readmeSrc.includes('preview-edge'), false);
});

test('Security hardening regressions: redirect SSRF & IPv6 bypasses, logout memory DoS, legacy custom DS isolation, legacy shareSlug upgrade, and malformed JSON 400s', async () => {
  const protectedEnv = { HIDESIGN_AUTH_MODE: 'accounts' };
  const allowPrivateEnv = {
    HIDESIGN_AUTH_MODE: 'accounts',
    HIDESIGN_ALLOW_PRIVATE_BASE_URL: 'true',
  };

  // 1. Cloud metadata MUST remain blocked even when HIDESIGN_ALLOW_PRIVATE_BASE_URL=true (for LAN Ollama)
  assert.equal(
    validateByokBaseUrlSync('http://169.254.169.254/latest/meta-data/', allowPrivateEnv).ok,
    false
  );
  assert.equal(
    validateByokBaseUrlSync('http://metadata.google.internal/computeMetadata/v1/', allowPrivateEnv).ok,
    false
  );
  assert.equal(
    validateByokBaseUrlSync('http://[fd00:ec2::254]/latest/meta-data/', allowPrivateEnv).ok,
    false
  );
  await assert.rejects(
    () =>
      assertSafeByokBaseUrl('https://metadata-alias.example.com/v1', {
        env: allowPrivateEnv,
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    /SSRF/
  );
  // Private LAN Ollama still works when HIDESIGN_ALLOW_PRIVATE_BASE_URL=true
  assert.equal(
    validateByokBaseUrlSync('http://192.168.1.25:11434/v1', allowPrivateEnv).ok,
    true
  );

  // 2. IPv4-translated, local NAT64, Teredo, discard-only, and 6to4 relay anycast ranges blocked
  for (const bypassUrl of [
    'http://[::ffff:0:127.0.0.1]/v1',
    'http://[64:ff9b:1::127.0.0.1]/v1',
    'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/v1',
    'http://[100::1]/v1',
    'http://192.88.99.1/v1',
  ]) {
    assert.equal(
      validateByokBaseUrlSync(bypassUrl, protectedEnv).ok,
      false,
      `must block IPv6/IPv4 bypass ${bypassUrl}`
    );
  }

  // 3. createSafeByokFetch blocks 307 redirect to IMDS/loopback and strips auth headers across public origins
  const publicLookup = async (h: string) => {
    if (h === 'relay-a.example.com') return [{ address: '93.184.216.34', family: 4 }];
    if (h === 'relay-b.example.com') return [{ address: '93.184.216.35', family: 4 }];
    return [{ address: '127.0.0.1', family: 4 }];
  };

  const ssrfRedirectFetch = createSafeByokFetch({
    env: protectedEnv,
    lookup: publicLookup,
    baseFetch: async () =>
      new Response(null, {
        status: 307,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
  });
  await assert.rejects(
    () =>
      ssrfRedirectFetch('https://relay-a.example.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer sk-secret' },
      }),
    /SSRF/
  );

  let forwardedHeaders: Headers | null = null;
  const crossOriginFetch = createSafeByokFetch({
    env: protectedEnv,
    lookup: publicLookup,
    baseFetch: async (url, init) => {
      const u = String(url);
      if (u.startsWith('https://relay-a.example.com/')) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://relay-b.example.com/v1/chat/completions' },
        });
      }
      forwardedHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const okRedirectRes = await crossOriginFetch('https://relay-a.example.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer sk-should-not-leak',
      'x-api-key': 'sk-ant-should-not-leak',
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(okRedirectRes.status, 200);
  assert.equal(forwardedHeaders!.get('authorization'), null);
  assert.equal(forwardedHeaders!.get('x-api-key'), null);

  // 4. Forged logout cookies must NOT grow revokedTokenHashes memory (DoS protection)
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'password',
      HIDESIGN_ACCESS_PASSWORD: 'Real-Password-123!',
    },
    async (tmpDir) => {
      assert.equal(getRevokedTokenCountForTests(), 0);
      for (let i = 0; i < 20; i++) {
        await revokeSessionToken(`pw1.9999999999999.forged${i}.${'a'.repeat(64)}`);
      }
      assert.equal(
        getRevokedTokenCountForTests(),
        0,
        'forged pw1 tokens must not be stored in revokedTokenHashes'
      );

      // Real signed token IS revoked
      const valid = unlockWithAccessPassword('Real-Password-123!');
      await revokeSessionToken(valid.token);
      assert.equal(getRevokedTokenCountForTests(), 1);
      assert.equal(await getSessionUserByToken(valid.token), null);

      // 5. Legacy local custom design system without meta.json must stay isolated to ws-demo
      const legacyDsDir = path.join(tmpDir, 'custom-design-systems', 'custom-legacy-no-meta');
      await fs.mkdir(legacyDsDir, { recursive: true });
      await fs.writeFile(
        path.join(legacyDsDir, 'manifest.json'),
        JSON.stringify({
          id: 'custom-legacy-no-meta',
          slug: 'custom-legacy-no-meta',
          name: 'Legacy Private DS',
          category: '自定义',
          description: 'no meta.json',
          swatch: { accent: '#111', bg: '#fff', ink: '#111' },
          files: [],
        }),
        'utf8'
      );
      assert.equal((await listCustomDsRecords('__public__')).length, 0);
      assert.equal((await listCustomDsRecords('ws-other-tenant')).length, 0);
      assert.equal((await listCustomDsRecords('ws-demo')).length, 1);

      // 6. Legacy weak shareSlug automatically upgrades to high-entropy token on first enable,
      //    and PUT /api/projects/[id] strips client shareSlug & returns 400 on malformed JSON
      const cookie = extractSessionCookie(
        await authLoginPost(
          new Request('http://localhost:3000/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: 'Real-Password-123!' }),
          })
        )
      );
      const proj = await createNewProject('旧链接项目', '测试弱 slug 升级', {
        workspaceId: 'ws-demo',
      });
      await saveProject({ ...proj, shareSlug: 'legacy-app-live', shareEnabled: undefined });

      const enabledRes = await projectActionPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ action: 'update-share', shareEnabled: true }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(enabledRes.status, 200);
      const enabledJson = (await enabledRes.json()) as { project: ProjectRecord };
      assert.notEqual(enabledJson.project.shareSlug, 'legacy-app-live');
      assert.ok(enabledJson.project.shareSlug.length >= 20);

      const forgedPut = await projectUpdatePut(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ name: '改名后', shareSlug: 'weak' }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(forgedPut.status, 200);
      const putJson = (await forgedPut.json()) as { project: ProjectRecord };
      assert.equal(putJson.project.name, '改名后');
      assert.equal(
        putJson.project.shareSlug,
        enabledJson.project.shareSlug,
        'PUT /api/projects/[id] must not allow overwriting server-minted shareSlug'
      );

      // Non-object JSON payloads (`null` / `[]` / invalid JSON) return clean 400 (never 500 TypeError)
      const nullLogin = await authLoginPost(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.77' },
          body: 'null',
        })
      );
      assert.equal(nullLogin.status, 400);

      const badPut = await projectUpdatePut(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie },
          body: '{broken',
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(badPut.status, 400);

      const nullShare = await sharePost(
        new Request(`http://localhost:3000/api/share/${enabledJson.project.shareSlug}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.78' },
          body: 'null',
        }),
        { params: Promise.resolve({ slug: enabledJson.project.shareSlug }) }
      );
      assert.equal(nullShare.status, 400);

      const badStream = await agentStreamPost(
        new Request('http://localhost:3000/api/agent/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: '[]',
        })
      );
      assert.equal(badStream.status, 400);

      const nullByok = await byokSavePost(
        new Request('http://localhost:3000/api/settings/byok', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: 'null',
        })
      );
      assert.equal(nullByok.status, 400);
    }
  );
});

test('Opt-in daily run limit (default unlimited), accurate usage accounting, byok/test non-lockout, and ModelSettingsModal usage rendering', async () => {
  const savedAmbientKeys = {
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    GOOGLE_GENERATIVE_AI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  };
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;

  // Ephemeral local mock OpenAI-compatible server for real end-to-end route accounting verification
  const mockServer = http.createServer((req, res) => {
    const reqUrl = req.url || '';
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      if (reqUrl.startsWith('/fail-401/')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'Invalid API key provided', type: 'invalid_request_error' },
          })
        );
        return;
      }
      if (reqUrl.startsWith('/short-200/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-short',
            object: 'chat.completion',
            created: 1700000000,
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Too short' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
          })
        );
        return;
      }
      if (reqUrl.startsWith('/no-usage-200/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-no-usage',
            object: 'chat.completion',
            created: 1700000000,
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content:
                    '# Slate Studio — 自定义视觉设计规范\n\n采用 85% 中性灰白背景与层次清晰的卡片边界（--bg、--surface、--fg、--muted、--border），主色 --accent 仅用于核心主操作与聚焦态，圆角使用 --radius-md，避免模板化装饰与高饱和渐变。',
                },
                finish_reason: 'stop',
              },
            ],
          })
        );
        return;
      }
      if (reqUrl.startsWith('/ok-200/')) {
        const isConnectivityProbe = raw.includes('Reply with a single word: OK') || raw.includes('Reply OK');
        const content = isConnectivityProbe
          ? 'OK'
          : '# Aurora Studio — 自定义视觉设计规范\n\n本设计规范采用冷静克制的 85% 中性背景与表面层级（--bg、--surface、--fg、--muted、--border），主色 --accent 仅用于核心行动按钮与焦点状态，圆角遵循 --radius-md，避免模板化渐变和冗余装饰。';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-ok',
            object: 'chat.completion',
            created: 1700000000,
            model: 'gpt-4o',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 80, completion_tokens: 120, total_tokens: 200 },
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockServer.address();
  assert.ok(addr && typeof addr === 'object');
  const mockOrigin = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Default unlimited (unset, empty, <= 0) never blocks with daily-quota 429, while recording stats & keeping short-window rate limits
    await withIsolatedEnv(
      {
        HIDESIGN_AUTH_MODE: 'none',
        HIDESIGN_ALLOW_PRIVATE_BASE_URL: 'true',
        HIDESIGN_DAILY_RUN_LIMIT: undefined,
        HIDESIGN_BYOK_TEST_RATE_LIMIT_PER_MIN: '10',
        HIDESIGN_ASSETS_RATE_LIMIT_PER_MIN: '10',
      },
      async () => {
        const proj = await createNewProject('无限额测试项目', '默认无每日上限验证', {
          workspaceId: 'ws-demo',
        });
        proj.productGraph.tensionCards = [
          {
            id: 't-unlimited',
            title: '克制效率方向',
            tagline: '核心任务直达',
            persona: '产品设计师',
            differentiator: '无多余干扰',
            accentHint: '#181715',
            recommendedDesignSystem: 'claude',
          },
        ];
        await saveProject(proj);

        // Record several runs while unset / empty / 0 / -1 -> never blocks with daily-quota 429
        for (const rawLimit of [undefined, '', '0', '-5']) {
          if (rawLimit === undefined) delete process.env.HIDESIGN_DAILY_RUN_LIMIT;
          else process.env.HIDESIGN_DAILY_RUN_LIMIT = rawLimit;

          await recordPersistentWorkspaceUsage('ws-demo', 250);
          const meRes = await authMeGet(new Request('http://localhost:3000/api/auth/me'));
          assert.equal(meRes.status, 200);
          const meJson = (await meRes.json()) as {
            usage?: {
              agentRuns: number;
              estimatedTokens: number;
              dailyRunLimit: number | null;
              remainingRuns: number | null;
            };
          };
          assert.ok(meJson.usage && meJson.usage.agentRuns >= 1);
          assert.equal(meJson.usage?.dailyRunLimit, null);
          assert.equal(meJson.usage?.remainingRuns, null);

          // Should reach 428 MODEL_NOT_CONFIGURED (NOT 429 daily quota)
          const streamRes = await agentStreamPost(
            new Request('http://localhost:3000/api/agent/stream', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ projectId: proj.id, stage: 'idea', prompt: '继续设计' }),
            })
          );
          assert.equal(streamRes.status, 428);

          const shuffleRes = await shuffleTensionPost(
            new Request(`http://localhost:3000/api/projects/${proj.id}/shuffle-tension`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ tensionId: 't-unlimited' }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          );
          assert.equal(shuffleRes.status, 428);
        }

        // Accounting accuracy: failed byok/test (401 with latencyMs set) must NOT increment runs or tokens
        const beforeFailedTest = await getPersistentWorkspaceUsage('ws-demo');
        const failedTestRes = await byokTestPost(
          new Request('http://localhost:3000/api/settings/byok/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: 'openai',
              model: 'gpt-4o',
              apiKey: 'sk-invalid-key',
              baseUrl: `${mockOrigin}/fail-401/v1`,
            }),
          })
        );
        assert.equal(failedTestRes.status, 200);
        const failedTestJson = (await failedTestRes.json()) as {
          result: { ok: boolean; latencyMs?: number };
          usage?: unknown;
        };
        assert.equal(failedTestJson.result.ok, false);
        assert.equal(typeof failedTestJson.result.latencyMs, 'number');
        assert.equal(failedTestJson.usage, undefined);
        const afterFailedTest = await getPersistentWorkspaceUsage('ws-demo');
        assert.equal(afterFailedTest.agentRuns, beforeFailedTest.agentRuns);
        assert.equal(afterFailedTest.estimatedTokens, beforeFailedTest.estimatedTokens);

        // Successful byok/test DOES increment runs (+1) and tokens (+32) and returns updated usage
        const okTestRes = await byokTestPost(
          new Request('http://localhost:3000/api/settings/byok/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: 'openai',
              model: 'gpt-4o',
              apiKey: 'sk-valid-key',
              baseUrl: `${mockOrigin}/ok-200/v1`,
            }),
          })
        );
        assert.equal(okTestRes.status, 200);
        const okTestJson = (await okTestRes.json()) as {
          result: { ok: boolean };
          usage?: { agentRuns: number; estimatedTokens: number; dailyRunLimit: number | null };
        };
        assert.equal(okTestJson.result.ok, true);
        assert.equal(okTestJson.usage?.agentRuns, beforeFailedTest.agentRuns + 1);
        assert.equal(okTestJson.usage?.estimatedTokens, beforeFailedTest.estimatedTokens + 32);
        assert.equal(okTestJson.usage?.dailyRunLimit, null);

        // Accounting accuracy: failed LLM fallback in POST /api/assets (401 -> deterministic DESIGN.md) must NOT increment usage
        const beforeFailedAsset = await getPersistentWorkspaceUsage('ws-demo');
        const failedAssetRes = await assetsPost(
          new Request('http://localhost:3000/api/assets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'Fallback Brand 401',
              description: '测试失败回退不计次',
              byok: {
                provider: 'openai',
                model: 'gpt-4o',
                apiKey: 'sk-invalid-key',
                baseUrl: `${mockOrigin}/fail-401/v1`,
              },
            }),
          })
        );
        assert.equal(failedAssetRes.status, 201);
        const afterFailedAsset = await getPersistentWorkspaceUsage('ws-demo');
        assert.equal(afterFailedAsset.agentRuns, beforeFailedAsset.agentRuns);
        assert.equal(afterFailedAsset.estimatedTokens, beforeFailedAsset.estimatedTokens);

        // Short LLM output (<= 60 chars -> deterministic DESIGN.md fallback) must ALSO not increment usage
        const shortAssetRes = await assetsPost(
          new Request('http://localhost:3000/api/assets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'Fallback Brand Short',
              description: '测试短输出回退不计次',
              byok: {
                provider: 'openai',
                model: 'gpt-4o',
                apiKey: 'sk-valid-key',
                baseUrl: `${mockOrigin}/short-200/v1`,
              },
            }),
          })
        );
        assert.equal(shortAssetRes.status, 201);
        const afterShortAsset = await getPersistentWorkspaceUsage('ws-demo');
        assert.equal(afterShortAsset.agentRuns, beforeFailedAsset.agentRuns);
        assert.equal(afterShortAsset.estimatedTokens, beforeFailedAsset.estimatedTokens);

        // Direct callback contract: short LLM output with non-zero usage must emit { succeeded: false, estimatedTokens: 0 }
        let shortCallbackMeta: { succeeded: boolean; estimatedTokens?: number } | undefined;
        await createCustomDesignSystem(
          {
            name: 'Direct Short Contract',
            description: '验证短输出回调不传递非零 tokens',
            byok: {
              provider: 'openai',
              model: 'gpt-4o',
              apiKey: 'sk-valid-key',
              baseUrl: `${mockOrigin}/short-200/v1`,
            },
          },
          'ws-demo',
          {
            onLlmEnrichmentResult: (meta) => {
              shortCallbackMeta = meta;
            },
          }
        );
        assert.deepEqual(shortCallbackMeta, { succeeded: false, estimatedTokens: 0 });

        // Successful LLM enrichment in POST /api/assets DOES increment runs (+1) and tokens
        const okAssetRes = await assetsPost(
          new Request('http://localhost:3000/api/assets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'Enriched Brand OK',
              description: '测试成功 LLM 增强计次',
              byok: {
                provider: 'openai',
                model: 'gpt-4o',
                apiKey: 'sk-valid-key',
                baseUrl: `${mockOrigin}/ok-200/v1`,
              },
            }),
          })
        );
        assert.equal(okAssetRes.status, 201);
        const afterOkAsset = await getPersistentWorkspaceUsage('ws-demo');
        assert.equal(afterOkAsset.agentRuns, beforeFailedAsset.agentRuns + 1);
        assert.equal(afterOkAsset.estimatedTokens, beforeFailedAsset.estimatedTokens + 200);

        // Cloud provider omitting `usage` completely still meters via character-length fallback estimator
        const noUsageAssetRes = await assetsPost(
          new Request('http://localhost:3000/api/assets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'Enriched Brand No Usage',
              description: '测试缺少 provider usage 时的字符估算计次',
              byok: {
                provider: 'openai',
                model: 'gpt-4o',
                apiKey: 'sk-valid-key',
                baseUrl: `${mockOrigin}/no-usage-200/v1`,
              },
            }),
          })
        );
        assert.equal(noUsageAssetRes.status, 201);
        const afterNoUsageAsset = await getPersistentWorkspaceUsage('ws-demo');
        assert.equal(afterNoUsageAsset.agentRuns, afterOkAsset.agentRuns + 1);
        assert.ok(afterNoUsageAsset.estimatedTokens > afterOkAsset.estimatedTokens);
      }
    );

    // 2. Opt-in positive integer daily cap (floored via Math.floor) blocks agent/shuffle/LLM-assets with 429,
    //    but NEVER locks out POST /api/settings/byok/test (which retains short-window rate limits)
    await withIsolatedEnv(
      {
        HIDESIGN_AUTH_MODE: 'none',
        HIDESIGN_ALLOW_PRIVATE_BASE_URL: 'true',
        HIDESIGN_DAILY_RUN_LIMIT: '1.9',
        HIDESIGN_BYOK_TEST_RATE_LIMIT_PER_MIN: '2',
        HIDESIGN_ASSETS_RATE_LIMIT_PER_MIN: '10',
      },
      async () => {
        const proj = await createNewProject('显式配额测试', '验证 opt-in 每日限额', {
          workspaceId: 'ws-demo',
        });
        proj.productGraph.tensionCards = [
          {
            id: 't-capped',
            title: '方向甲',
            tagline: '简短描述',
            persona: '设计师',
            differentiator: '聚焦任务',
            accentHint: '#181715',
            recommendedDesignSystem: 'claude',
          },
        ];
        await saveProject(proj);

        await recordPersistentWorkspaceUsage('ws-demo', 300);

        const cappedStream = await agentStreamPost(
          new Request('http://localhost:3000/api/agent/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId: proj.id, stage: 'idea', prompt: '继续' }),
          })
        );
        assert.equal(cappedStream.status, 429);
        assert.match(await cappedStream.text(), /已达到今日额度上限 \(1 次\)/);

        const cappedShuffle = await shuffleTensionPost(
          new Request(`http://localhost:3000/api/projects/${proj.id}/shuffle-tension`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tensionId: 't-capped' }),
          }),
          { params: Promise.resolve({ id: proj.id }) }
        );
        assert.equal(cappedShuffle.status, 429);

        const cappedAssets = await assetsPost(
          new Request('http://localhost:3000/api/assets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'Quota Blocked Brand',
              byok: {
                provider: 'openai',
                model: 'gpt-4o',
                apiKey: 'sk-valid-key',
                baseUrl: `${mockOrigin}/ok-200/v1`,
              },
            }),
          })
        );
        assert.equal(cappedAssets.status, 429);

        // Non-LLM POST /api/assets (skipLlmEnrichment / cloneFromSlug) remains allowed when daily quota is exhausted
        const skippedAssetRes = await assetsPost(
          new Request('http://localhost:3000/api/assets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'Deterministic Only Brand',
              skipLlmEnrichment: true,
              byok: {
                provider: 'openai',
                model: 'gpt-4o',
                apiKey: 'sk-valid-key',
                baseUrl: `${mockOrigin}/ok-200/v1`,
              },
            }),
          })
        );
        assert.equal(skippedAssetRes.status, 201);
        const clonedAssetRes = await assetsPost(
          new Request('http://localhost:3000/api/assets', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cloneFromSlug: 'claude', name: 'Claude 副本配额验证' }),
          })
        );
        assert.equal(clonedAssetRes.status, 201);
        assert.equal((await getPersistentWorkspaceUsage('ws-demo')).agentRuns, 1);

        // POST /api/settings/byok/test MUST NOT be locked out by daily quota even when agentRuns >= dailyRunLimit
        const byokTestAllowed1 = await byokTestPost(
          new Request('http://localhost:3000/api/settings/byok/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: 'openai',
              model: 'gpt-4o',
              apiKey: 'sk-invalid-key',
              baseUrl: `${mockOrigin}/fail-401/v1`,
            }),
          })
        );
        assert.equal(byokTestAllowed1.status, 200);

        const byokTestAllowed2 = await byokTestPost(
          new Request('http://localhost:3000/api/settings/byok/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: 'openai',
              model: 'gpt-4o',
              apiKey: 'sk-valid-key',
              baseUrl: `${mockOrigin}/ok-200/v1`,
            }),
          })
        );
        assert.equal(byokTestAllowed2.status, 200);

        // Short-window per-minute checkRateLimit still protects byok/test (3rd call hits 429)
        const byokTestRateLimited = await byokTestPost(
          new Request('http://localhost:3000/api/settings/byok/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              provider: 'openai',
              model: 'gpt-4o',
              apiKey: 'sk-valid-key',
              baseUrl: `${mockOrigin}/ok-200/v1`,
            }),
          })
        );
        assert.equal(byokTestRateLimited.status, 429);
      }
    );

    // 2b. Local CLI (`local-codex`) connectivity tests are NOT locked out when daily quota is exhausted,
    //     failed CLI probes charge 0 runs, and passing CLI probes charge +1 run and return `usage`.
    await withIsolatedEnv(
      {
        HIDESIGN_AUTH_MODE: 'none',
        HIDESIGN_ENABLE_LOCAL_CLI: 'true',
        HIDESIGN_DAILY_RUN_LIMIT: '1',
        HIDESIGN_BYOK_TEST_RATE_LIMIT_PER_MIN: '10',
      },
      async (tmpDir) => {
        const savedCodexBin = process.env.HIDESIGN_CODEX_BIN;
        const fakeCodexBin = path.join(tmpDir, 'fake-codex');
        await fs.writeFile(
          fakeCodexBin,
          `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.42.0'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }
const modelIdx = args.indexOf('-m');
const model = modelIdx >= 0 ? args[modelIdx + 1] : '';
if (model === 'fail-cli-model') {
  console.error('Simulated CLI failure');
  process.exit(1);
}
const outIdx = args.indexOf('-o');
if (outIdx >= 0 && args[outIdx + 1]) {
  fs.writeFileSync(args[outIdx + 1], 'OK', 'utf8');
}
console.log('OK');
`,
          { mode: 0o755 }
        );
        process.env.HIDESIGN_CODEX_BIN = fakeCodexBin;
        clearLocalCliRuntimeCacheForTests();
        try {
          await recordPersistentWorkspaceUsage('ws-demo', 200);
          const beforeCli = await getPersistentWorkspaceUsage('ws-demo');
          assert.equal(beforeCli.agentRuns, 1);
          assert.equal(beforeCli.remainingRuns, 0);

          // Failing local CLI probe (with latencyMs set): NOT blocked by 429 and charges 0 runs
          const failedCliRes = await byokTestPost(
            new Request('http://localhost:3000/api/settings/byok/test', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'local-codex', model: 'fail-cli-model' }),
            })
          );
          assert.equal(failedCliRes.status, 200);
          const failedCliJson = (await failedCliRes.json()) as {
            result: { ok: boolean; latencyMs?: number };
            usage?: unknown;
          };
          assert.equal(failedCliJson.result.ok, false);
          assert.equal(typeof failedCliJson.result.latencyMs, 'number');
          assert.equal(failedCliJson.usage, undefined);
          const afterFailedCli = await getPersistentWorkspaceUsage('ws-demo');
          assert.equal(afterFailedCli.agentRuns, beforeCli.agentRuns);
          assert.equal(afterFailedCli.estimatedTokens, beforeCli.estimatedTokens);

          // Passing local CLI probe: NOT blocked by 429, increments +1 run / +32 tokens, returns usage
          const okCliRes = await byokTestPost(
            new Request('http://localhost:3000/api/settings/byok/test', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ provider: 'local-codex', model: 'default' }),
            })
          );
          assert.equal(okCliRes.status, 200);
          const okCliJson = (await okCliRes.json()) as {
            result: { ok: boolean; provider: string };
            usage?: { agentRuns: number; estimatedTokens: number; dailyRunLimit: number | null; remainingRuns: number | null };
          };
          assert.equal(okCliJson.result.ok, true);
          assert.equal(okCliJson.result.provider, 'local-codex');
          assert.equal(okCliJson.usage?.agentRuns, beforeCli.agentRuns + 1);
          assert.equal(okCliJson.usage?.estimatedTokens, beforeCli.estimatedTokens + 32);
          assert.equal(okCliJson.usage?.dailyRunLimit, 1);
          assert.equal(okCliJson.usage?.remainingRuns, 0);
        } finally {
          if (savedCodexBin === undefined) delete process.env.HIDESIGN_CODEX_BIN;
          else process.env.HIDESIGN_CODEX_BIN = savedCodexBin;
          clearLocalCliRuntimeCacheForTests();
        }
      }
    );

    // 3. ModelSettingsModal renders unlimited vs limited usage accurately and refreshes /api/auth/me on open
    const unlimitedModalHtml = renderToStaticMarkup(
      React.createElement(ModelSettingsModal, {
        open: true,
        config: { provider: 'openai', model: 'gpt-4o', apiKey: '' },
        vaultStatus: { configured: true, provider: 'openai', model: 'gpt-4o', keyPreview: 'sk-12•••9999' },
        usage: {
          workspaceId: 'ws-demo',
          windowDate: '2026-12-01',
          agentRuns: 3,
          estimatedTokens: 1450,
          dailyRunLimit: null,
          remainingRuns: null,
        },
        onSaveVault: async () => {},
        onClearVault: async () => {},
        onClose: () => {},
      })
    );
    assert.ok(unlimitedModalHtml.includes('今日运行：3 次'));
    assert.ok(unlimitedModalHtml.includes('≈ 1450 tokens'));
    assert.equal(unlimitedModalHtml.includes('/ 200'), false);
    assert.equal(unlimitedModalHtml.includes('今日运行次数：'), false);

    const limitedModalHtml = renderToStaticMarkup(
      React.createElement(ModelSettingsModal, {
        open: true,
        config: { provider: 'openai', model: 'gpt-4o', apiKey: '' },
        vaultStatus: { configured: true, provider: 'openai', model: 'gpt-4o', keyPreview: 'sk-12•••9999' },
        usage: {
          workspaceId: 'ws-demo',
          windowDate: '2026-12-01',
          agentRuns: 3,
          estimatedTokens: 1450,
          dailyRunLimit: 50,
          remainingRuns: 47,
        },
        onSaveVault: async () => {},
        onClearVault: async () => {},
        onClose: () => {},
      })
    );
    assert.ok(limitedModalHtml.includes('今日运行次数：3 / 50'));
    assert.ok(limitedModalHtml.includes('≈ 1450 tokens'));

    const modalSrc = await fs.readFile(
      path.resolve(process.cwd(), 'apps/web/src/components/StudioModals.tsx'),
      'utf8'
    );
    assert.match(modalSrc, /fetch\('\/api\/auth\/me',\s*\{\s*cache:\s*'no-store',\s*signal:\s*controller\.signal\s*\}\)/);
    assert.match(modalSrc, /usageSeqRef/);
    assert.match(modalSrc, /usageFetchAbortRef/);
    assert.match(modalSrc, /j\.authRequired\s*&&\s*!j\.user/);
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    for (const [k, v] of Object.entries(savedAmbientKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
