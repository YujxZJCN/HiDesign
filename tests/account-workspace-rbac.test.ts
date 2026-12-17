import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  canAssignWorkspaceRole,
  canDeleteProjectComment,
  canModifyWorkspaceMember,
  evaluateStageWorkflow,
  getWorkspacePermissions,
  getWorkspaceRoleDescription,
  getWorkspaceRoleLabel,
  hasWorkspacePermission,
  type AssetCatalog,
  type AuthCapabilities,
  type AuthUser,
  type DesignSystemCatalogItem,
  type ProjectRecord,
  type WorkspaceInviteInfo,
  type WorkspaceMemberInfo,
  type WorkspaceSummary,
} from '../packages/shared/src/index.ts';
import { encryptSecret, hashPasswordAsync } from '../packages/db/src/crypto.ts';
import {
  clearRevokedSessionsForTests,
  DEFAULT_WORKSPACE_ID,
  getAuthCapabilities,
  getWorkspaceByokConfig,
  getWorkspaceByokStatus,
  resolveRequestUser,
  saveWorkspaceByokSecret,
  SESSION_COOKIE_NAME,
} from '../packages/db/src/auth.ts';
import { readLocalAuthStore } from '../packages/db/src/authStore.ts';
import {
  createNewProject,
  flushPendingProjectStoreWrites,
  getProjectById,
  listProjects,
} from '../packages/db/src/repository.ts';
import {
  getCustomDsRecord,
  listCustomDsRecords,
} from '../packages/db/src/customDesignSystems.ts';
import {
  getPersistentWorkspaceUsage,
  recordPersistentWorkspaceUsage,
} from '../packages/db/src/usage.ts';
import { resetRateLimitStoreForTests } from '../packages/agent-core/src/index.ts';
import { GET as authMeGet } from '../apps/web/app/api/auth/me/route.ts';
import { POST as authLoginPost } from '../apps/web/app/api/auth/login/route.ts';
import { POST as authRegisterPost } from '../apps/web/app/api/auth/register/route.ts';
import { PATCH as authProfilePatch } from '../apps/web/app/api/auth/profile/route.ts';
import { POST as authPasswordPost } from '../apps/web/app/api/auth/password/route.ts';
import {
  DELETE as authSessionsDelete,
  GET as authSessionsGet,
} from '../apps/web/app/api/auth/sessions/route.ts';
import { DELETE as authAccountDelete } from '../apps/web/app/api/auth/account/route.ts';
import {
  GET as workspacesGet,
  POST as workspacesPost,
} from '../apps/web/app/api/workspaces/route.ts';
import { POST as workspacesJoinPost } from '../apps/web/app/api/workspaces/join/route.ts';
import {
  DELETE as workspaceDelete,
  PATCH as workspacePatch,
} from '../apps/web/app/api/workspaces/[id]/route.ts';
import { POST as workspaceSwitchPost } from '../apps/web/app/api/workspaces/[id]/switch/route.ts';
import {
  GET as membersGet,
  POST as membersPost,
} from '../apps/web/app/api/workspaces/[id]/members/route.ts';
import {
  DELETE as memberDelete,
  PATCH as memberPatch,
} from '../apps/web/app/api/workspaces/[id]/members/[userId]/route.ts';
import {
  DELETE as invitesDelete,
  GET as invitesGet,
  POST as invitesPost,
} from '../apps/web/app/api/workspaces/[id]/invites/route.ts';
import {
  GET as projectsGet,
  POST as projectsPost,
} from '../apps/web/app/api/projects/route.ts';
import {
  DELETE as projectDelete,
  GET as projectGet,
  POST as projectActionPost,
  PUT as projectPut,
} from '../apps/web/app/api/projects/[id]/route.ts';
import { GET as projectExportGet } from '../apps/web/app/api/projects/[id]/export/route.ts';
import {
  PATCH as commentsPatch,
  POST as commentsPost,
} from '../apps/web/app/api/projects/[id]/comments/route.ts';
import {
  DELETE as shuffleDelete,
  POST as shufflePost,
} from '../apps/web/app/api/projects/[id]/shuffle-tension/route.ts';
import {
  DELETE as assetsDelete,
  GET as assetsGet,
  POST as assetsPost,
  PUT as assetsPut,
} from '../apps/web/app/api/assets/route.ts';
import {
  DELETE as byokDelete,
  GET as byokGet,
  PATCH as byokPatch,
  POST as byokPost,
} from '../apps/web/app/api/settings/byok/route.ts';
import { POST as byokTestPost } from '../apps/web/app/api/settings/byok/test/route.ts';
import { GET as localRuntimesGet } from '../apps/web/app/api/settings/local-runtimes/route.ts';
import { POST as agentStreamPost } from '../apps/web/app/api/agent/stream/route.ts';
import { DELETE as agentRunDelete } from '../apps/web/app/api/agent/runs/[runId]/route.ts';
import {
  AuthModal,
  CritiqueDrawer,
  ModelSettingsModal,
  ShareHandoffModal,
} from '../apps/web/src/components/StudioModals.tsx';
import { DesignSystemPreviewModal } from '../apps/web/src/components/od/DesignSystemModals.tsx';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView.tsx';
import { ProjectChatPane } from '../apps/web/src/components/od/ProjectChatPane.tsx';
import { ProjectRightWorkspace } from '../apps/web/src/components/od/ProjectRightWorkspace.tsx';
import { WorkspaceChrome } from '../apps/web/src/components/od/WorkspaceChrome.tsx';
import { CommandPaletteModal } from '../apps/web/src/components/od/CommandPaletteModal.tsx';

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
  'HIDESIGN_ENABLE_LOCAL_CLI',
  'HIDESIGN_ENCRYPTION_KEY',
  'HIDESIGN_AUTH_RATE_LIMIT_PER_MIN',
  'HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN',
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
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-rbac-'));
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
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    resetRateLimitStoreForTests();
    clearRevokedSessionsForTests();
    for (const key of MANAGED_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
  return match ? `${SESSION_COOKIE_NAME}=${match[1]}` : '';
}

async function registerViaApi(input: {
  name: string;
  email: string;
  password: string;
  inviteCode?: string;
  ip?: string;
}): Promise<{ user: AuthUser; cookie: string; res: Response }> {
  const res = await authRegisterPost(
    new Request('http://localhost:3000/api/auth/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': input.ip || `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
      },
      body: JSON.stringify({
        name: input.name,
        email: input.email,
        password: input.password,
        ...(input.inviteCode ? { inviteCode: input.inviteCode } : {}),
      }),
    })
  );
  const json = (await res.json()) as { user: AuthUser };
  return { user: json.user, cookie: extractSessionCookie(res), res };
}

async function loginViaApi(input: {
  email: string;
  password: string;
  ip?: string;
}): Promise<{ user: AuthUser; cookie: string; res: Response }> {
  const res = await authLoginPost(
    new Request('http://localhost:3000/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': input.ip || `198.51.101.${Math.floor(Math.random() * 200) + 1}`,
      },
      body: JSON.stringify({ email: input.email, password: input.password }),
    })
  );
  const json = (await res.json()) as { user: AuthUser };
  return { user: json.user, cookie: extractSessionCookie(res), res };
}

test('Shared RBAC permission matrix enforces strict role separation and escalation rules', () => {
  // Viewer: read, export, create comment, read vault only
  assert.equal(hasWorkspacePermission('viewer', 'project:read'), true);
  assert.equal(hasWorkspacePermission('viewer', 'comment:create'), true);
  assert.equal(hasWorkspacePermission('viewer', 'vault:read'), true);
  assert.equal(hasWorkspacePermission('viewer', 'project:write'), false);
  assert.equal(hasWorkspacePermission('viewer', 'project:delete'), false);
  assert.equal(hasWorkspacePermission('viewer', 'project:share'), false);
  assert.equal(hasWorkspacePermission('viewer', 'comment:manage'), false);
  assert.equal(hasWorkspacePermission('viewer', 'design_system:write'), false);
  assert.equal(hasWorkspacePermission('viewer', 'vault:manage'), false);
  assert.equal(hasWorkspacePermission('viewer', 'workspace:update'), false);
  assert.equal(hasWorkspacePermission('viewer', 'workspace:manage_members'), false);
  assert.equal(hasWorkspacePermission('viewer', 'workspace:delete'), false);

  // Editor: project & DS & share & comment management, NO vault or workspace admin
  assert.equal(hasWorkspacePermission('editor', 'project:write'), true);
  assert.equal(hasWorkspacePermission('editor', 'project:delete'), true);
  assert.equal(hasWorkspacePermission('editor', 'project:share'), true);
  assert.equal(hasWorkspacePermission('editor', 'design_system:write'), true);
  assert.equal(hasWorkspacePermission('editor', 'comment:manage'), true);
  assert.equal(hasWorkspacePermission('editor', 'vault:manage'), false);
  assert.equal(hasWorkspacePermission('editor', 'workspace:update'), false);
  assert.equal(hasWorkspacePermission('editor', 'workspace:manage_members'), false);
  assert.equal(hasWorkspacePermission('editor', 'workspace:delete'), false);

  // Non-owner admin: vault & rename & members, NO workspace delete or ownership transfer
  assert.equal(hasWorkspacePermission('admin', 'vault:manage'), true);
  assert.equal(hasWorkspacePermission('admin', 'workspace:update'), true);
  assert.equal(hasWorkspacePermission('admin', 'workspace:manage_members'), true);
  assert.equal(hasWorkspacePermission('admin', 'workspace:delete'), false);
  assert.equal(hasWorkspacePermission('admin', 'workspace:transfer_ownership'), false);

  // Bootstrap admin who owns workspace gets full owner permissions
  assert.equal(
    hasWorkspacePermission('admin', 'workspace:delete', { isWorkspaceOwner: true }),
    true
  );
  assert.equal(
    hasWorkspacePermission('admin', 'workspace:transfer_ownership', { isWorkspaceOwner: true }),
    true
  );
  assert.deepEqual(
    getWorkspacePermissions('admin', { isWorkspaceOwner: true }),
    getWorkspacePermissions('owner')
  );

  // Escalation rules
  assert.equal(canAssignWorkspaceRole('owner', 'admin'), true);
  assert.equal(canAssignWorkspaceRole('owner', 'owner'), false);
  assert.equal(canAssignWorkspaceRole('admin', 'admin'), false);
  assert.equal(canAssignWorkspaceRole('admin', 'editor'), true);
  assert.equal(canAssignWorkspaceRole('admin', 'viewer'), true);
  assert.equal(canAssignWorkspaceRole('editor', 'viewer'), false);

  assert.equal(canModifyWorkspaceMember('owner', 'admin'), true);
  assert.equal(canModifyWorkspaceMember('owner', 'owner'), false);
  assert.equal(canModifyWorkspaceMember('admin', 'admin'), false);
  assert.equal(canModifyWorkspaceMember('admin', 'editor'), true);
  assert.equal(canModifyWorkspaceMember('admin', 'owner'), false);
  assert.equal(
    canModifyWorkspaceMember('admin', 'admin', { targetIsWorkspaceOwner: true }),
    false
  );

  // Comment delete check
  assert.equal(
    canDeleteProjectComment({ id: 'u1', role: 'viewer' }, { authorUserId: 'u1' }),
    true
  );
  assert.equal(
    canDeleteProjectComment({ id: 'u1', role: 'viewer' }, { authorUserId: 'u2' }),
    false
  );
  assert.equal(
    canDeleteProjectComment({ id: 'u1', role: 'editor' }, { authorUserId: 'u2' }),
    true
  );
});

test('Workspace full lifecycle: create, list, switch, rename, delete with cascade cleanup, last-space & shared-default guards, and member fallback', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '30',
    },
    async () => {
      const alice = await registerViaApi({
        name: 'Alice',
        email: 'alice@ws.test',
        password: 'Password123!',
      });
      assert.equal(alice.res.status, 201);
      const initialWsId = alice.user.workspaceId;

      // Cannot delete last remaining workspace (409)
      const delLastRes = await workspaceDelete(
        new Request(`http://localhost:3000/api/workspaces/${initialWsId}`, {
          method: 'DELETE',
          headers: { cookie: alice.cookie },
        }),
        { params: Promise.resolve({ id: initialWsId }) }
      );
      assert.equal(delLastRes.status, 409);

      // Create second workspace -> auto-switches session to it
      const createRes = await workspacesPost(
        new Request('http://localhost:3000/api/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ name: '产品设计部', switchToNew: true }),
        })
      );
      assert.equal(createRes.status, 201);
      const createdJson = (await createRes.json()) as {
        workspace: WorkspaceSummary;
        user: AuthUser;
        workspaces: WorkspaceSummary[];
      };
      const teamWsId = createdJson.workspace.id;
      assert.equal(createdJson.workspace.name, '产品设计部');
      assert.equal(createdJson.workspace.role, 'owner');
      assert.equal(createdJson.user.workspaceId, teamWsId);
      assert.equal(createdJson.workspaces.length, 2);

      // Populate teamWsId with a project, custom DS, BYOK secret, and usage record
      const proj = await createNewProject('团队原型', '验证级联清理', { workspaceId: teamWsId });
      await saveWorkspaceByokSecret(teamWsId, {
        provider: 'openai',
        model: 'gpt-4o',
        apiKey: 'sk-team-secret-123456',
      });
      await recordPersistentWorkspaceUsage(teamWsId, 420);
      const dsRes = await assetsPost(
        new Request('http://localhost:3000/api/assets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ name: 'Team Brand DS', skipLlmEnrichment: true }),
        })
      );
      assert.equal(dsRes.status, 201);
      const dsSlug = ((await dsRes.json()) as { designSystem: { slug: string } }).designSystem.slug;

      // Rename workspace
      const renameRes = await workspacePatch(
        new Request(`http://localhost:3000/api/workspaces/${teamWsId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ name: '核心设计部' }),
        }),
        { params: Promise.resolve({ id: teamWsId }) }
      );
      assert.equal(renameRes.status, 200);
      const renamedJson = (await renameRes.json()) as { workspace: WorkspaceSummary };
      assert.equal(renamedJson.workspace.name, '核心设计部');

      // Switch back to initialWsId -> verify project isolation
      const switchRes = await workspaceSwitchPost(
        new Request(`http://localhost:3000/api/workspaces/${initialWsId}/switch`, {
          method: 'POST',
          headers: { cookie: alice.cookie },
        }),
        { params: Promise.resolve({ id: initialWsId }) }
      );
      assert.equal(switchRes.status, 200);
      const meAfterSwitch = await authMeGet(
        new Request('http://localhost:3000/api/auth/me', { headers: { cookie: alice.cookie } })
      );
      const meJson = (await meAfterSwitch.json()) as {
        user: AuthUser;
        workspaces: WorkspaceSummary[];
      };
      assert.equal(meJson.user.workspaceId, initialWsId);
      assert.equal(meJson.workspaces.length, 2);
      assert.equal((await listProjects(initialWsId)).length, 0);

      // Invite Bob directly into teamWsId as sole workspace via workspace invite code!
      const invRes = await invitesPost(
        new Request(`http://localhost:3000/api/workspaces/${teamWsId}/invites`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ role: 'editor', maxUses: 1 }),
        }),
        { params: Promise.resolve({ id: teamWsId }) }
      );
      assert.equal(invRes.status, 201);
      const inviteCode = ((await invRes.json()) as { invite: WorkspaceInviteInfo }).invite.code;
      const bob = await registerViaApi({
        name: 'Bob',
        email: 'bob@ws.test',
        password: 'Password123!',
        inviteCode,
      });
      assert.equal(bob.res.status, 201);
      assert.equal(bob.user.workspaceId, teamWsId);

      // Delete teamWsId with mismatched confirmName -> 400
      const badConfirm = await workspaceDelete(
        new Request(`http://localhost:3000/api/workspaces/${teamWsId}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ confirmName: '错误名称' }),
        }),
        { params: Promise.resolve({ id: teamWsId }) }
      );
      assert.equal(badConfirm.status, 400);

      // Switch Alice back into teamWsId, then delete teamWsId with exact confirmName
      await workspaceSwitchPost(
        new Request(`http://localhost:3000/api/workspaces/${teamWsId}/switch`, {
          method: 'POST',
          headers: { cookie: alice.cookie },
        }),
        { params: Promise.resolve({ id: teamWsId }) }
      );
      const okDel = await workspaceDelete(
        new Request(`http://localhost:3000/api/workspaces/${teamWsId}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ confirmName: '核心设计部' }),
        }),
        { params: Promise.resolve({ id: teamWsId }) }
      );
      assert.equal(okDel.status, 200);
      const delJson = (await okDel.json()) as { user: AuthUser; workspaces: WorkspaceSummary[] };
      assert.equal(delJson.user.workspaceId, initialWsId);
      assert.equal(delJson.workspaces.length, 1);

      // Verify full cascade cleanup: project, custom DS, BYOK vault, and usage are all gone
      assert.equal(await getProjectById(proj.id), null);
      assert.equal(await getCustomDsRecord(dsSlug), null);
      assert.equal((await listCustomDsRecords(teamWsId)).length, 0);
      assert.equal((await getWorkspaceByokStatus(teamWsId)).configured, false);
      assert.equal((await getPersistentWorkspaceUsage(teamWsId)).agentRuns, 0);

      // Verify Bob (whose ONLY workspace was deleted) automatically got a clean personal fallback workspace & re-homed session!
      const bobResolved = await resolveRequestUser(
        new Request('http://localhost:3000/api/projects', { headers: { cookie: bob.cookie } })
      );
      assert.ok(bobResolved);
      assert.notEqual(bobResolved.workspaceId, teamWsId);
      assert.equal(bobResolved.role, 'owner');
    }
  );

  // Shared default workspace `ws-demo` cannot be deleted while HIDESIGN_SHARED_WORKSPACE=true
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_SHARED_WORKSPACE: 'true',
      HIDESIGN_ALLOW_SIGNUP: 'true',
    },
    async () => {
      const admin = await registerViaApi({
        name: 'SharedOwner',
        email: 'owner@shared.test',
        password: 'Password123!',
      });
      await workspacesPost(
        new Request('http://localhost:3000/api/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: admin.cookie },
          body: JSON.stringify({ name: '个人空间' }),
        })
      );
      const delShared = await workspaceDelete(
        new Request('http://localhost:3000/api/workspaces/ws-demo', {
          method: 'DELETE',
          headers: { cookie: admin.cookie },
        }),
        { params: Promise.resolve({ id: 'ws-demo' }) }
      );
      assert.equal(delShared.status, 409);
    }
  );
});

test('End-to-end API RBAC enforcement for owner, admin, editor, and viewer across projects, comments, assets, BYOK, agent, and workspace admin', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '30',
    },
    async () => {
      const owner = await registerViaApi({
        name: 'OwnerUser',
        email: 'owner@rbac.test',
        password: 'Password123!',
      });
      const adminUser = await registerViaApi({
        name: 'AdminUser',
        email: 'admin@rbac.test',
        password: 'Password123!',
      });
      const editorUser = await registerViaApi({
        name: 'EditorUser',
        email: 'editor@rbac.test',
        password: 'Password123!',
      });
      const viewerUser = await registerViaApi({
        name: 'ViewerUser',
        email: 'viewer@rbac.test',
        password: 'Password123!',
      });

      const wsId = owner.user.workspaceId;

      // Owner adds admin, editor, viewer to wsId
      for (const [email, role] of [
        ['admin@rbac.test', 'admin'],
        ['editor@rbac.test', 'editor'],
        ['viewer@rbac.test', 'viewer'],
      ] as const) {
        const addRes = await membersPost(
          new Request(`http://localhost:3000/api/workspaces/${wsId}/members`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
            body: JSON.stringify({ email, role }),
          }),
          { params: Promise.resolve({ id: wsId }) }
        );
        assert.equal(addRes.status, 201, `owner should add ${role}`);
      }

      // Switch all 3 teammates into wsId
      for (const cookie of [adminUser.cookie, editorUser.cookie, viewerUser.cookie]) {
        const sw = await workspaceSwitchPost(
          new Request(`http://localhost:3000/api/workspaces/${wsId}/switch`, {
            method: 'POST',
            headers: { cookie },
          }),
          { params: Promise.resolve({ id: wsId }) }
        );
        assert.equal(sw.status, 200);
      }

      // Owner creates a project, custom DS, and BYOK config in wsId
      const createProj = await projectsPost(
        new Request('http://localhost:3000/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ name: 'RBAC 测试项目', brief: '验证角色权限' }),
        })
      );
      assert.equal(createProj.status, 201);
      const proj = ((await createProj.json()) as { project: ProjectRecord }).project;

      const ownerCommentRes = await commentsPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ body: '所有者的批注' }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(ownerCommentRes.status, 201);
      const ownerCommentId = (
        (await ownerCommentRes.json()) as { project: ProjectRecord }
      ).project.comments[0].id;

      // --- VIEWER PERMISSIONS ---
      // Allowed: list, get, export, assets GET, byok GET, comment POST
      assert.equal(
        (await projectsGet(new Request('http://localhost:3000/api/projects', { headers: { cookie: viewerUser.cookie } }))).status,
        200
      );
      assert.equal(
        (
          await projectGet(
            new Request(`http://localhost:3000/api/projects/${proj.id}`, {
              headers: { cookie: viewerUser.cookie },
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        200
      );
      assert.equal(
        (
          await projectExportGet(
            new Request(`http://localhost:3000/api/projects/${proj.id}/export?format=zip`, {
              headers: { cookie: viewerUser.cookie },
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        200
      );
      assert.equal(
        (await assetsGet(new Request('http://localhost:3000/api/assets', { headers: { cookie: viewerUser.cookie } }))).status,
        200
      );
      assert.equal(
        (await byokGet(new Request('http://localhost:3000/api/settings/byok', { headers: { cookie: viewerUser.cookie } }))).status,
        200
      );

      // Viewer posts comment (server must enforce real name AND role label, blocking spoofed role!)
      const viewerCmtRes = await commentsPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
          body: JSON.stringify({ author: '伪造者', role: '管理员', body: '查看者评审意见' }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(viewerCmtRes.status, 201);
      const afterViewerCmt = ((await viewerCmtRes.json()) as { project: ProjectRecord }).project;
      const viewerComment = afterViewerCmt.comments.find((c) => c.body === '查看者评审意见');
      assert.ok(viewerComment);
      assert.equal(viewerComment.author, 'ViewerUser');
      assert.equal(viewerComment.role, '评审成员');
      assert.equal(viewerComment.authorUserId, viewerUser.user.id);

      // Viewer CANNOT resolve comments or delete Owner's comment (403), CAN delete OWN comment (200)
      assert.equal(
        (
          await commentsPatch(
            new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ commentId: ownerCommentId, status: 'resolved_by_agent' }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await commentsPatch(
            new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ commentId: ownerCommentId, delete: true }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await commentsPatch(
            new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ commentId: viewerComment.id, delete: true }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        200
      );

      // Viewer BLOCKED (403) on ALL mutating endpoints
      assert.equal(
        (
          await projectsPost(
            new Request('http://localhost:3000/api/projects', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ name: '非法项目' }),
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await projectPut(
            new Request(`http://localhost:3000/api/projects/${proj.id}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ name: '篡改名称' }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await projectActionPost(
            new Request(`http://localhost:3000/api/projects/${proj.id}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ action: 'duplicate' }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await projectActionPost(
            new Request(`http://localhost:3000/api/projects/${proj.id}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ action: 'update-share', shareEnabled: true }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await projectDelete(
            new Request(`http://localhost:3000/api/projects/${proj.id}`, {
              method: 'DELETE',
              headers: { cookie: viewerUser.cookie },
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await agentStreamPost(
            new Request('http://localhost:3000/api/agent/stream', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ projectId: proj.id, stage: 'idea', prompt: 'hi' }),
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await agentRunDelete(
            new Request('http://localhost:3000/api/agent/runs/run-123', {
              method: 'DELETE',
              headers: { cookie: viewerUser.cookie },
            }),
            { params: Promise.resolve({ runId: 'run-123' }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await shufflePost(
            new Request(`http://localhost:3000/api/projects/${proj.id}/shuffle-tension`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ tensionId: 't1' }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await shuffleDelete(
            new Request(`http://localhost:3000/api/projects/${proj.id}/shuffle-tension?jobId=j1`, {
              method: 'DELETE',
              headers: { cookie: viewerUser.cookie },
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await assetsPost(
            new Request('http://localhost:3000/api/assets', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ name: 'Unauthorized DS', skipLlmEnrichment: true }),
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await assetsPut(
            new Request('http://localhost:3000/api/assets', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ slug: 'custom-x', name: 'Hack' }),
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await assetsDelete(
            new Request('http://localhost:3000/api/assets?slug=custom-x', {
              method: 'DELETE',
              headers: { cookie: viewerUser.cookie },
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await byokPost(
            new Request('http://localhost:3000/api/settings/byok', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: viewerUser.cookie },
              body: JSON.stringify({ provider: 'openai', model: 'gpt-4o', apiKey: 'sk-123456' }),
            })
          )
        ).status,
        403
      );

      // --- EDITOR PERMISSIONS ---
      // Allowed: edit project, toggle share, create custom DS
      assert.equal(
        (
          await projectPut(
            new Request(`http://localhost:3000/api/projects/${proj.id}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', cookie: editorUser.cookie },
              body: JSON.stringify({ name: '编辑者修改项目' }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        200
      );
      assert.equal(
        (
          await assetsPost(
            new Request('http://localhost:3000/api/assets', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: editorUser.cookie },
              body: JSON.stringify({ name: 'Editor Brand', skipLlmEnrichment: true }),
            })
          )
        ).status,
        201
      );
      // Blocked (403): BYOK save/switch/delete/test, workspace rename, invite creation
      assert.equal(
        (
          await byokPost(
            new Request('http://localhost:3000/api/settings/byok', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: editorUser.cookie },
              body: JSON.stringify({ provider: 'openai', model: 'gpt-4o', apiKey: 'sk-123456' }),
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await byokPatch(
            new Request('http://localhost:3000/api/settings/byok', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', cookie: editorUser.cookie },
              body: JSON.stringify({ modelId: 'openai::gpt-4o' }),
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await byokDelete(
            new Request('http://localhost:3000/api/settings/byok', {
              method: 'DELETE',
              headers: { cookie: editorUser.cookie },
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await byokTestPost(
            new Request('http://localhost:3000/api/settings/byok/test', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: editorUser.cookie },
              body: JSON.stringify({ provider: 'openai', model: 'gpt-4o', apiKey: 'sk-123456' }),
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await workspacePatch(
            new Request(`http://localhost:3000/api/workspaces/${wsId}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', cookie: editorUser.cookie },
              body: JSON.stringify({ name: '编辑者改名' }),
            }),
            { params: Promise.resolve({ id: wsId }) }
          )
        ).status,
        403
      );

      // --- ADMIN (NON-OWNER) PERMISSIONS ---
      // Allowed: manage BYOK vault, rename workspace, demote editor -> viewer
      assert.equal(
        (
          await byokPost(
            new Request('http://localhost:3000/api/settings/byok', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', cookie: adminUser.cookie },
              body: JSON.stringify({ provider: 'openai', model: 'gpt-4o', apiKey: 'sk-admin-key-999' }),
            })
          )
        ).status,
        200
      );
      assert.equal(
        (
          await memberPatch(
            new Request(`http://localhost:3000/api/workspaces/${wsId}/members/${editorUser.user.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', cookie: adminUser.cookie },
              body: JSON.stringify({ role: 'viewer' }),
            }),
            { params: Promise.resolve({ id: wsId, userId: editorUser.user.id }) }
          )
        ).status,
        200
      );
      // Editor was just demoted to viewer -> IMMEDIATELY blocked on PUT project!
      assert.equal(
        (
          await projectPut(
            new Request(`http://localhost:3000/api/projects/${proj.id}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', cookie: editorUser.cookie },
              body: JSON.stringify({ name: '降权后尝试写入' }),
            }),
            { params: Promise.resolve({ id: proj.id }) }
          )
        ).status,
        403
      );

      // Admin CANNOT promote to admin, CANNOT demote/remove owner, CANNOT transfer ownership, CANNOT delete workspace
      assert.equal(
        (
          await memberPatch(
            new Request(`http://localhost:3000/api/workspaces/${wsId}/members/${viewerUser.user.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', cookie: adminUser.cookie },
              body: JSON.stringify({ role: 'admin' }),
            }),
            { params: Promise.resolve({ id: wsId, userId: viewerUser.user.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await memberPatch(
            new Request(`http://localhost:3000/api/workspaces/${wsId}/members/${owner.user.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', cookie: adminUser.cookie },
              body: JSON.stringify({ role: 'viewer' }),
            }),
            { params: Promise.resolve({ id: wsId, userId: owner.user.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await memberDelete(
            new Request(`http://localhost:3000/api/workspaces/${wsId}/members/${owner.user.id}`, {
              method: 'DELETE',
              headers: { cookie: adminUser.cookie },
            }),
            { params: Promise.resolve({ id: wsId, userId: owner.user.id }) }
          )
        ).status,
        403
      );
      assert.equal(
        (
          await workspaceDelete(
            new Request(`http://localhost:3000/api/workspaces/${wsId}`, {
              method: 'DELETE',
              headers: { cookie: adminUser.cookie },
            }),
            { params: Promise.resolve({ id: wsId }) }
          )
        ).status,
        403
      );

      // Removing viewer IMMEDIATELY revokes viewer's active session access to wsId!
      const removeRes = await memberDelete(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/members/${viewerUser.user.id}`, {
          method: 'DELETE',
          headers: { cookie: adminUser.cookie },
        }),
        { params: Promise.resolve({ id: wsId, userId: viewerUser.user.id }) }
      );
      assert.equal(removeRes.status, 200);

      const viewerProjAfterKick = await projectGet(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          headers: { cookie: viewerUser.cookie },
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(viewerProjAfterKick.status, 404, 'kicked member must immediately lose workspace project access');

      // Owner cannot leave workspace before transferring ownership (409)
      await workspacesPost(
        new Request('http://localhost:3000/api/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ name: '所有者备用空间', switchToNew: false }),
        })
      );
      const ownerLeaveBlocked = await memberDelete(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/members/${owner.user.id}`, {
          method: 'DELETE',
          headers: { cookie: owner.cookie },
        }),
        { params: Promise.resolve({ id: wsId, userId: owner.user.id }) }
      );
      assert.equal(ownerLeaveBlocked.status, 409);

      // Owner transfers ownership to adminUser -> adminUser becomes owner, old owner becomes non-owner admin and CAN now leave!
      const transferRes = await memberPatch(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/members/${adminUser.user.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ action: 'transfer-ownership' }),
        }),
        { params: Promise.resolve({ id: wsId, userId: adminUser.user.id }) }
      );
      assert.equal(transferRes.status, 200);
      const transferJson = (await transferRes.json()) as {
        user: AuthUser;
        members: WorkspaceMemberInfo[];
      };
      assert.equal(transferJson.user.role, 'admin');
      assert.equal(transferJson.user.isWorkspaceOwner, false);
      assert.equal(
        transferJson.members.find((m) => m.userId === adminUser.user.id)?.isOwner,
        true
      );

      // Old owner can now leave wsId cleanly
      const oldOwnerLeave = await memberDelete(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/members/${owner.user.id}`, {
          method: 'DELETE',
          headers: { cookie: owner.cookie },
        }),
        { params: Promise.resolve({ id: wsId, userId: owner.user.id }) }
      );
      assert.equal(oldOwnerLeave.status, 200);
    }
  );
});

test('Per-workspace invite codes: closed signup invite registration, maxUses exhaustion, existing user join, and revocation', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'false',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '30',
    },
    async () => {
      // 1st user bootstraps admin
      const founder = await registerViaApi({
        name: 'Founder',
        email: 'founder@inv.test',
        password: 'Password123!',
      });
      const wsId = founder.user.workspaceId;

      // Initially no workspace invites -> workspaceInviteAvailable is falsy & public signup blocked
      const capsBefore = await getAuthCapabilities();
      assert.equal(Boolean(capsBefore.workspaceInviteAvailable), false);

      // Create a 1-use viewer invite code
      const createInv = await invitesPost(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/invites`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ role: 'viewer', maxUses: 1, expiresInHours: 24 }),
        }),
        { params: Promise.resolve({ id: wsId }) }
      );
      assert.equal(createInv.status, 201);
      const inv1 = ((await createInv.json()) as { invite: WorkspaceInviteInfo }).invite;
      assert.match(inv1.code, /^WS-[0-9A-F]{12}$/);

      // Capabilities now advertise workspaceInviteAvailable
      const capsWithInvite = await getAuthCapabilities();
      assert.equal(capsWithInvite.workspaceInviteAvailable, true);

      // Registering with inv1 succeeds EVEN THOUGH HIDESIGN_ALLOW_SIGNUP=false!
      const guestReg = await registerViaApi({
        name: 'Reviewer',
        email: 'reviewer@inv.test',
        password: 'Password123!',
        inviteCode: inv1.code,
      });
      assert.equal(guestReg.res.status, 201);
      assert.equal(guestReg.user.workspaceId, wsId);
      assert.equal(guestReg.user.role, 'viewer');

      // Exhausted 1-use invite code MUST fail on 2nd use
      const exhaustedReg = await registerViaApi({
        name: 'Latecomer',
        email: 'late@inv.test',
        password: 'Password123!',
        inviteCode: inv1.code,
      });
      assert.equal(exhaustedReg.res.status, 403);

      // Founder creates a 2nd workspace and invites Reviewer (existing user) to join as editor
      const ws2Res = await workspacesPost(
        new Request('http://localhost:3000/api/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ name: '二期评审组' }),
        })
      );
      const ws2Id = ((await ws2Res.json()) as { workspace: WorkspaceSummary }).workspace.id;

      const inv2Res = await invitesPost(
        new Request(`http://localhost:3000/api/workspaces/${ws2Id}/invites`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ role: 'editor', maxUses: 5 }),
        }),
        { params: Promise.resolve({ id: ws2Id }) }
      );
      const inv2 = ((await inv2Res.json()) as { invite: WorkspaceInviteInfo }).invite;

      // Existing user joins ws2 via POST /api/workspaces/join
      const joinRes = await workspacesJoinPost(
        new Request('http://localhost:3000/api/workspaces/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: guestReg.cookie },
          body: JSON.stringify({ inviteCode: inv2.code }),
        })
      );
      assert.equal(joinRes.status, 200);
      const joinJson = (await joinRes.json()) as { workspace: WorkspaceSummary; user: AuthUser };
      assert.equal(joinJson.workspace.id, ws2Id);
      assert.equal(joinJson.user.workspaceId, ws2Id);
      assert.equal(joinJson.user.role, 'editor');

      // Duplicate join returns 409
      const dupJoin = await workspacesJoinPost(
        new Request('http://localhost:3000/api/workspaces/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: guestReg.cookie },
          body: JSON.stringify({ inviteCode: inv2.code }),
        })
      );
      assert.equal(dupJoin.status, 409);

      // List & revoke invite -> revoked invite rejected
      const listInv = await invitesGet(
        new Request(`http://localhost:3000/api/workspaces/${ws2Id}/invites`, {
          headers: { cookie: founder.cookie },
        }),
        { params: Promise.resolve({ id: ws2Id }) }
      );
      assert.equal(listInv.status, 200);

      const revokeRes = await invitesDelete(
        new Request(`http://localhost:3000/api/workspaces/${ws2Id}/invites?inviteId=${inv2.id}`, {
          method: 'DELETE',
          headers: { cookie: founder.cookie },
        }),
        { params: Promise.resolve({ id: ws2Id }) }
      );
      assert.equal(revokeRes.status, 200);

      const revokedJoin = await registerViaApi({
        name: 'RevokedTry',
        email: 'revoked@inv.test',
        password: 'Password123!',
        inviteCode: inv2.code,
      });
      assert.equal(revokedJoin.res.status, 403);
    }
  );
});

test('Account self-management: profile & avatar XSS guard, password change revokes other sessions, session listing/revocation, and safe account deletion', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '30',
      HIDESIGN_AUTH_RATE_LIMIT_PER_MIN: '30',
    },
    async () => {
      const alice = await registerViaApi({
        name: 'Alice Original',
        email: 'alice@acct.test',
        password: 'OldPassword1!',
      });
      const bob = await registerViaApi({
        name: 'Bob',
        email: 'bob@acct.test',
        password: 'BobPassword1!',
      });
      // Login Alice on a 2nd and 3rd device
      const device2 = await loginViaApi({ email: 'alice@acct.test', password: 'OldPassword1!' });
      const device3 = await loginViaApi({ email: 'alice@acct.test', password: 'OldPassword1!' });

      // 1. Profile update + avatarUrl XSS rejection
      const badAvatar = await authProfilePatch(
        new Request('http://localhost:3000/api/auth/profile', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ name: 'Alice Lin', avatarUrl: 'javascript:alert(1)' }),
        })
      );
      assert.equal(badAvatar.status, 400);

      const okProfile = await authProfilePatch(
        new Request('http://localhost:3000/api/auth/profile', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ name: '林溪', avatarUrl: 'https://example.com/avatar.png' }),
        })
      );
      assert.equal(okProfile.status, 200);
      const profJson = (await okProfile.json()) as { user: AuthUser };
      assert.equal(profJson.user.name, '林溪');
      assert.equal(profJson.user.avatarUrl, 'https://example.com/avatar.png');

      // 2. Sessions list returns opaque IDs (never raw cookie/tokenHash) & single revocation works
      const sessRes = await authSessionsGet(
        new Request('http://localhost:3000/api/auth/sessions', {
          headers: { cookie: alice.cookie },
        })
      );
      assert.equal(sessRes.status, 200);
      const sessJson = (await sessRes.json()) as {
        sessions: Array<{ id: string; isCurrent: boolean }>;
      };
      assert.equal(sessJson.sessions.length, 3);
      assert.equal(sessJson.sessions.filter((s) => s.isCurrent).length, 1);
      for (const s of sessJson.sessions) {
        assert.match(s.id, /^sess_[0-9a-f]{16}$/);
      }

      const otherSess = sessJson.sessions.find((s) => !s.isCurrent)!;
      const revokeOne = await authSessionsDelete(
        new Request(`http://localhost:3000/api/auth/sessions?sessionId=${otherSess.id}`, {
          method: 'DELETE',
          headers: { cookie: alice.cookie },
        })
      );
      assert.equal(revokeOne.status, 200);

      // 3. Password change revokes ALL other remaining devices while keeping current session valid
      const wrongPw = await authPasswordPost(
        new Request('http://localhost:3000/api/auth/password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ currentPassword: 'WrongPassword!', newPassword: 'NewPassword2!' }),
        })
      );
      assert.equal(wrongPw.status, 401);

      const okPw = await authPasswordPost(
        new Request('http://localhost:3000/api/auth/password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ currentPassword: 'OldPassword1!', newPassword: 'NewPassword2!' }),
        })
      );
      assert.equal(okPw.status, 200);
      const pwJson = (await okPw.json()) as { revokedOtherSessions: number };
      assert.equal(pwJson.revokedOtherSessions, 1);

      // Both device2 & device3 are now invalid; alice.cookie remains valid!
      assert.equal(
        await resolveRequestUser(new Request('http://localhost:3000/api/projects', { headers: { cookie: device2.cookie } })),
        null
      );
      assert.equal(
        await resolveRequestUser(new Request('http://localhost:3000/api/projects', { headers: { cookie: device3.cookie } })),
        null
      );
      assert.ok(
        await resolveRequestUser(new Request('http://localhost:3000/api/projects', { headers: { cookie: alice.cookie } }))
      );

      // Old password rejected, new password accepted
      assert.equal(
        (await loginViaApi({ email: 'alice@acct.test', password: 'OldPassword1!' })).res.status,
        401
      );
      assert.equal(
        (await loginViaApi({ email: 'alice@acct.test', password: 'NewPassword2!' })).res.status,
        200
      );

      // 4. Account deletion blocked when Alice owns a workspace that has Bob as member (409)
      const sharedWsId = alice.user.workspaceId;
      await membersPost(
        new Request(`http://localhost:3000/api/workspaces/${sharedWsId}/members`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ email: 'bob@acct.test', role: 'editor' }),
        }),
        { params: Promise.resolve({ id: sharedWsId }) }
      );

      const blockedDel = await authAccountDelete(
        new Request('http://localhost:3000/api/auth/account', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ password: 'NewPassword2!' }),
        })
      );
      assert.equal(blockedDel.status, 409);

      // Create a solo workspace with a project for Alice, transfer sharedWsId to Bob, then delete Alice's account
      const soloRes = await workspacesPost(
        new Request('http://localhost:3000/api/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ name: 'Alice 独享空间' }),
        })
      );
      const soloWsId = ((await soloRes.json()) as { workspace: WorkspaceSummary }).workspace.id;
      const soloProj = await createNewProject('独享项目', '注销时一并清理', { workspaceId: soloWsId });

      await memberPatch(
        new Request(`http://localhost:3000/api/workspaces/${sharedWsId}/members/${bob.user.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ action: 'transfer-ownership' }),
        }),
        { params: Promise.resolve({ id: sharedWsId, userId: bob.user.id }) }
      );

      // Wrong password still rejected (401)
      assert.equal(
        (
          await authAccountDelete(
            new Request('http://localhost:3000/api/auth/account', {
              method: 'DELETE',
              headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
              body: JSON.stringify({ password: 'WrongPassword!' }),
            })
          )
        ).status,
        401
      );

      // Valid password deletes account + solo workspace + solo project + clears cookie
      const okDel = await authAccountDelete(
        new Request('http://localhost:3000/api/auth/account', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', cookie: alice.cookie },
          body: JSON.stringify({ password: 'NewPassword2!' }),
        })
      );
      assert.equal(okDel.status, 200);
      assert.match(okDel.headers.get('set-cookie') || '', /Max-Age=0/i);
      assert.equal(await getProjectById(soloProj.id), null);
      assert.equal(
        await resolveRequestUser(new Request('http://localhost:3000/api/projects', { headers: { cookie: alice.cookie } })),
        null
      );

      // Bob still owns sharedWsId cleanly!
      const bobWsList = await workspacesGet(
        new Request('http://localhost:3000/api/workspaces', { headers: { cookie: bob.cookie } })
      );
      const bobWsJson = (await bobWsList.json()) as { workspaces: WorkspaceSummary[] };
      assert.ok(bobWsJson.workspaces.some((w) => w.id === sharedWsId && w.isOwner));
    }
  );
});

test('Legacy auth.json lossless memberships hydration, non-accounts mode guards, PG schema parity, and permission-aware UI SSR contracts', async () => {
  // 1. Legacy auth.json without `memberships` or `invites` hydrates losslessly AND preserves `vaults`
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'accounts', HIDESIGN_ALLOW_SIGNUP: 'true' }, async (tmpDir) => {
    const encryptedKey = encryptSecret('sk-legacy-vault-keep-9999');
    const nowIso = new Date().toISOString();
    await fs.writeFile(
      path.join(tmpDir, 'auth.json'),
      JSON.stringify(
        {
          users: [
            {
              id: 'usr-legacy-1',
              email: 'legacy@old.test',
              name: 'Legacy Owner',
              passwordHash: 'scrypt:00112233445566778899aabbccddeeff:' + '00'.repeat(64),
              workspaceId: 'ws-legacy-1',
              role: 'owner',
              createdAt: nowIso,
            },
          ],
          workspaces: [
            {
              id: 'ws-legacy-1',
              name: '历史空间',
              slug: 'legacy-1',
              ownerUserId: 'usr-legacy-1',
              createdAt: nowIso,
            },
          ],
          sessions: [],
          vaults: {
            'ws-legacy-1': {
              workspaceId: 'ws-legacy-1',
              provider: 'openai',
              model: 'gpt-4o',
              encryptedApiKey: encryptedKey,
              keyPreview: 'sk-le•••9999',
              updatedAt: nowIso,
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    // Legacy vault reads cleanly
    assert.equal((await getWorkspaceByokConfig('ws-legacy-1'))?.apiKey, 'sk-legacy-vault-keep-9999');

    // New user registers -> legacy auth.json rewrites with memberships hydrated AND vaults intact
    const fresh = await registerViaApi({
      name: 'Fresh',
      email: 'fresh@new.test',
      password: 'Password123!',
    });
    assert.equal(fresh.res.status, 201);
    assert.equal((await getWorkspaceByokConfig('ws-legacy-1'))?.apiKey, 'sk-legacy-vault-keep-9999');
    const rawAfter = JSON.parse(await fs.readFile(path.join(tmpDir, 'auth.json'), 'utf8')) as {
      memberships: Array<{ workspaceId: string; userId: string }>;
    };
    assert.ok(
      rawAfter.memberships.some(
        (m) => m.workspaceId === 'ws-legacy-1' && m.userId === 'usr-legacy-1'
      )
    );
  });

  // 2. In `none` mode, multi-workspace creation returns 403 while GET /api/workspaces returns local ws-demo
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const getRes = await workspacesGet(new Request('http://localhost:3000/api/workspaces'));
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as { workspaces: WorkspaceSummary[] };
    assert.equal(getJson.workspaces.length, 1);
    assert.equal(getJson.workspaces[0].id, 'ws-demo');

    const createBlocked = await workspacesPost(
      new Request('http://localhost:3000/api/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Should Block' }),
      })
    );
    assert.equal(createBlocked.status, 403);
  });

  // 3. PG schema & SQL migration parity check
  const [schemaSrc, sqlSrc] = await Promise.all([
    fs.readFile(path.resolve(process.cwd(), 'packages/db/src/schema.ts'), 'utf8'),
    fs.readFile(path.resolve(process.cwd(), 'packages/db/drizzle/0000_initial.sql'), 'utf8'),
  ]);
  assert.match(schemaSrc, /export const workspaceInvites = pgTable\('workspace_invites'/);
  assert.match(sqlSrc, /CREATE TABLE IF NOT EXISTS workspace_invites/);

  // 4. UI SSR checks: signed-in AuthModal Hub, read-only ModelSettingsModal, viewer ShareHandoffModal, WorkspaceChrome & CommandPaletteModal
  const sampleUser: AuthUser = {
    id: 'usr-1',
    email: 'owner@demo.test',
    name: '林溪',
    workspaceId: 'ws-a',
    workspaceName: '核心设计部',
    role: 'owner',
    isWorkspaceOwner: true,
    isGuest: false,
    authSource: 'session',
  };
  const sampleWorkspaces: WorkspaceSummary[] = [
    {
      id: 'ws-a',
      name: '核心设计部',
      slug: 'core-a',
      ownerUserId: 'usr-1',
      role: 'owner',
      isOwner: true,
      isCurrent: true,
      memberCount: 3,
      projectCount: 4,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'ws-b',
      name: '增长实验组',
      slug: 'growth-b',
      ownerUserId: 'usr-2',
      role: 'editor',
      isOwner: false,
      isCurrent: false,
      memberCount: 2,
      projectCount: 1,
      createdAt: new Date().toISOString(),
    },
  ];
  const accountCaps: AuthCapabilities = {
    mode: 'accounts',
    authRequired: true,
    passwordConfigured: false,
    allowSignup: false,
    inviteRequired: false,
    sharedWorkspace: false,
    proxyHeaderEnabled: false,
    workspaceInviteAvailable: true,
  };

  const authHubHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      open: true,
      user: sampleUser,
      workspaces: sampleWorkspaces,
      authMode: 'accounts',
      authRequired: true,
      authCapabilities: accountCaps,
      onAuthed: () => {},
      onLogout: async () => {},
      onClose: () => {},
    })
  );
  assert.ok(authHubHtml.includes('空间管理'));
  assert.ok(authHubHtml.includes('成员与权限'));
  assert.ok(authHubHtml.includes('账号与安全'));
  assert.ok(authHubHtml.includes('核心设计部'));
  assert.ok(authHubHtml.includes('增长实验组'));
  assert.ok(authHubHtml.includes('新建工作空间'));
  assert.ok(authHubHtml.includes('通过空间邀请码加入'));
  assert.ok(authHubHtml.includes('退出登录'));

  const readOnlyVaultHtml = renderToStaticMarkup(
    React.createElement(ModelSettingsModal, {
      open: true,
      config: { provider: 'openai', model: 'gpt-4o', apiKey: '' },
      vaultStatus: { configured: true, provider: 'openai', model: 'gpt-4o', keyPreview: 'sk-12•••9999' },
      usage: null,
      canManageVault: false,
      userRoleLabel: '编辑者',
      onSaveVault: async () => {},
      onClearVault: async () => {},
      onClose: () => {},
    })
  );
  assert.ok(readOnlyVaultHtml.includes('data-vault-readonly-notice="true"'));
  assert.equal(readOnlyVaultHtml.includes('保存配置'), false);
  assert.equal(readOnlyVaultHtml.includes('清除密钥'), false);

  const mockProject: ProjectRecord = {
    id: 'p1',
    workspaceId: 'ws-a',
    name: 'Demo',
    slug: 'demo',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'abcdefghijklmnopqrstuvwxyz',
    shareEnabled: false,
    sketchSceneJson: '{}',
    productGraph: {
      brief: 'test',
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [],
    },
    files: {},
    versions: [],
    comments: [
      {
        id: 'c1',
        projectId: 'p1',
        filePath: 'index.html',
        author: 'Owner',
        authorUserId: 'usr-1',
        role: '所有者',
        elementId: 'e1',
        elementLabel: 'Hero',
        body: 'hi',
        status: 'open',
        createdAt: new Date().toISOString(),
      },
    ],
    critiques: [],
    messages: [],
    updatedAt: new Date().toISOString(),
  };

  const viewerShareHtml = renderToStaticMarkup(
    React.createElement(ShareHandoffModal, {
      open: true,
      project: mockProject,
      designMd: '',
      tokensCss: '',
      canShareProject: false,
      canManageComments: false,
      currentUserId: 'usr-viewer',
      onClose: () => {},
      onDigestComments: () => {},
      onUpdateShareSettings: async () => {},
    })
  );
  assert.equal(viewerShareHtml.includes('data-hidesign-share-toggle'), false);
  assert.equal(viewerShareHtml.includes('开启公开链接'), false);
  assert.equal(viewerShareHtml.includes('批量消化批注'), false);

  const chromeHtml = renderToStaticMarkup(
    React.createElement(WorkspaceChrome, {
      activeView: 'home',
      activeProjectId: null,
      openProjectIds: [],
      projects: [],
      railOpen: true,
      isLiveModel: true,
      modelLabel: 'gpt-4o',
      authMode: 'accounts',
      authRequired: true,
      user: sampleUser,
      canWriteProject: false,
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
  assert.ok(chromeHtml.includes('核心设计部 · 林溪'));
  assert.equal(chromeHtml.includes('title="新建项目"'), false);

  const paletteHtml = renderToStaticMarkup(
    React.createElement(CommandPaletteModal, {
      open: true,
      projects: [],
      activeProject: null,
      designSystems: [],
      authMode: 'accounts',
      authRequired: true,
      workspaces: sampleWorkspaces,
      onSwitchWorkspace: () => {},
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
  assert.ok(paletteHtml.includes('切换空间：增长实验组'));
});

test('Review regressions: local-runtimes RBAC, self-session revocation cookie clear, owner labels, lowercase WS invites, empty-membership login recovery, and read-only modal/chat SSR', async () => {
  // 1. Bootstrap owner (`role: 'admin', isWorkspaceOwner: true`) labels & descriptions resolve as Owner
  assert.equal(getWorkspaceRoleLabel('admin', { isWorkspaceOwner: true }), '所有者');
  assert.equal(getWorkspaceRoleLabel('admin', { isWorkspaceOwner: false }), '管理员');
  assert.ok(
    getWorkspaceRoleDescription('admin', { isWorkspaceOwner: true }).includes('空间删除')
  );

  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '30',
      HIDESIGN_AUTH_RATE_LIMIT_PER_MIN: '30',
    },
    async (tmpDir) => {
      const founder = await registerViaApi({
        name: 'FounderOwner',
        email: 'founder@reg.test',
        password: 'Password123!',
      });
      assert.equal(founder.user.role, 'admin');
      assert.equal(founder.user.isWorkspaceOwner, true);

      const editor = await registerViaApi({
        name: 'Ed',
        email: 'ed@reg.test',
        password: 'Password123!',
      });
      const viewer = await registerViaApi({
        name: 'Vw',
        email: 'vw@reg.test',
        password: 'Password123!',
      });

      const wsId = founder.user.workspaceId;
      await membersPost(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/members`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ email: 'ed@reg.test', role: 'editor' }),
        }),
        { params: Promise.resolve({ id: wsId }) }
      );
      await membersPost(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/members`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ email: 'vw@reg.test', role: 'viewer' }),
        }),
        { params: Promise.resolve({ id: wsId }) }
      );
      for (const cookie of [editor.cookie, viewer.cookie]) {
        await workspaceSwitchPost(
          new Request(`http://localhost:3000/api/workspaces/${wsId}/switch`, {
            method: 'POST',
            headers: { cookie },
          }),
          { params: Promise.resolve({ id: wsId }) }
        );
      }

      // 2. GET /api/settings/local-runtimes enforces vault:manage (blocks viewer & editor, allows owner/admin)
      assert.equal(
        (
          await localRuntimesGet(
            new Request('http://localhost:3000/api/settings/local-runtimes', {
              headers: { cookie: viewer.cookie },
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await localRuntimesGet(
            new Request('http://localhost:3000/api/settings/local-runtimes', {
              headers: { cookie: editor.cookie },
            })
          )
        ).status,
        403
      );
      assert.equal(
        (
          await localRuntimesGet(
            new Request('http://localhost:3000/api/settings/local-runtimes', {
              headers: { cookie: founder.cookie },
            })
          )
        ).status,
        200
      );

      // 3. Founder comment role resolves as '空间所有者' & invalid PATCH comment returns 400
      const proj = await createNewProject('Owner Comment Test', 'brief', { workspaceId: wsId });
      const cmtRes = await commentsPost(
        new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ body: '所有者批注' }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(cmtRes.status, 201);
      const cmtProj = ((await cmtRes.json()) as { project: ProjectRecord }).project;
      assert.equal(cmtProj.comments[0].role, '空间所有者');

      const badPatch = await commentsPatch(
        new Request(`http://localhost:3000/api/projects/${proj.id}/comments`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ commentId: cmtProj.comments[0].id }),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(badPatch.status, 400);

      // 4. Lowercase WS- invite code works for both registration and existing-user join
      const invRes = await invitesPost(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/invites`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ role: 'editor', maxUses: 2 }),
        }),
        { params: Promise.resolve({ id: wsId }) }
      );
      const invCode = ((await invRes.json()) as { invite: WorkspaceInviteInfo }).invite.code;
      const lowerJoinReg = await registerViaApi({
        name: 'LowerReg',
        email: 'lower-reg@reg.test',
        password: 'Password123!',
        inviteCode: invCode.toLowerCase(),
      });
      assert.equal(lowerJoinReg.res.status, 201);
      assert.equal(lowerJoinReg.user.workspaceId, wsId);

      const another = await registerViaApi({
        name: 'Another',
        email: 'another@reg.test',
        password: 'Password123!',
      });
      const lowerJoinExisting = await workspacesJoinPost(
        new Request('http://localhost:3000/api/workspaces/join', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: another.cookie },
          body: JSON.stringify({ inviteCode: invCode.toLowerCase() }),
        })
      );
      assert.equal(lowerJoinExisting.status, 200);

      // 5. Revoking current session via DELETE /api/auth/sessions?sessionId=<current> clears cookie & marks revokedCurrent
      const listSess = await authSessionsGet(
        new Request('http://localhost:3000/api/auth/sessions', {
          headers: { cookie: another.cookie },
        })
      );
      const sessList = ((await listSess.json()) as {
        sessions: Array<{ id: string; isCurrent: boolean }>;
      }).sessions;
      const currentSess = sessList.find((s) => s.isCurrent)!;
      const revokeSelf = await authSessionsDelete(
        new Request(`http://localhost:3000/api/auth/sessions?sessionId=${currentSess.id}`, {
          method: 'DELETE',
          headers: { cookie: another.cookie },
        })
      );
      assert.equal(revokeSelf.status, 200);
      assert.match(revokeSelf.headers.get('set-cookie') || '', /Max-Age=0/i);
      const revokeSelfJson = (await revokeSelf.json()) as { revokedCurrent?: boolean };
      assert.equal(revokeSelfJson.revokedCurrent, true);
      assert.equal(
        await resolveRequestUser(
          new Request('http://localhost:3000/api/projects', { headers: { cookie: another.cookie } })
        ),
        null
      );

      // 6. Defensive login recovery when a user record has zero memberships
      const authPath = path.join(tmpDir, 'auth.json');
      const rawAuth = JSON.parse(await fs.readFile(authPath, 'utf8')) as {
        memberships: Array<{ userId: string }>;
      };
      rawAuth.memberships = rawAuth.memberships.filter((m) => m.userId !== another.user.id);
      await fs.writeFile(authPath, JSON.stringify(rawAuth, null, 2), 'utf8');
      const recoveredLogin = await loginViaApi({
        email: 'another@reg.test',
        password: 'Password123!',
      });
      assert.equal(recoveredLogin.res.status, 200);
      const resolvedAfterRecovery = await resolveRequestUser(
        new Request('http://localhost:3000/api/projects', {
          headers: { cookie: recoveredLogin.cookie },
        })
      );
      assert.ok(resolvedAfterRecovery);
      assert.equal(resolvedAfterRecovery.id, another.user.id);
    }
  );

  // 7. Read-only UI SSR contracts for DesignSystemPreviewModal, ProjectChatPane, CommandPaletteModal, CritiqueDrawer, and bootstrap-owner AuthModal
  const customDs: DesignSystemCatalogItem = {
    id: 'custom-brand-1',
    slug: 'custom-brand-1',
    name: '品牌规范 A',
    category: '自定义品牌',
    description: '测试自定义规范',
    swatch: { accent: '#181715', bg: '#ffffff', ink: '#181715' },
    files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
    hasComponentsHtml: true,
    isCustom: true,
  };
  const dsViewerHtml = renderToStaticMarkup(
    React.createElement(DesignSystemPreviewModal, {
      open: true,
      item: customDs,
      initialTab: 'edit',
      canWriteDesignSystem: false,
      canApply: false,
      onApply: () => {},
      onDuplicated: () => {},
      onDeleted: () => {},
      onClose: () => {},
    })
  );
  assert.ok(dsViewerHtml.includes('自定义 · 只读'));
  assert.equal(dsViewerHtml.includes('编辑规范'), false);
  assert.equal(dsViewerHtml.includes('复制副本'), false);
  assert.equal(dsViewerHtml.includes('应用此设计规范'), false);

  const mockProject: ProjectRecord = {
    id: 'p-ro',
    workspaceId: 'ws-a',
    name: 'Readonly Demo',
    slug: 'readonly-demo',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'abcdefghijklmnopqrstuvwxyz',
    shareEnabled: false,
    sketchSceneJson: '{}',
    productGraph: {
      brief: 'test',
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'custom-brand-1',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [{ id: 's1', title: '首页', filePath: 'index.html', purpose: '' }],
    },
    files: { 'index.html': '<!doctype html><html><body><h1>Hi</h1></body></html>' },
    versions: [],
    comments: [],
    critiques: [
      {
        id: 'cr-1',
        personaName: '设计师',
        personaRole: '审查',
        severity: 'warning',
        title: '对比度建议',
        comment: '提升文字对比度',
        resolved: false,
      },
    ],
    messages: [],
    updatedAt: new Date().toISOString(),
  };

  const chatViewerHtml = renderToStaticMarkup(
    React.createElement(ProjectChatPane, {
      project: mockProject,
      stage: 'prototype',
      workflow: evaluateStageWorkflow(mockProject),
      activeFilePath: 'index.html',
      catalog: null,
      byok: { provider: 'openai', model: 'gpt-4o', apiKey: '' },
      streaming: { active: false, thinking: '', toolSteps: [], text: '' },
      queuedItems: [],
      quotedContext: null,
      canWriteProject: false,
      canManageVault: false,
      onClearQuote: () => {},
      onSetQuote: () => {},
      onCollapse: () => {},
      onSelectDesignSystem: () => {},
      onOpenDesignSystemPreview: () => {},
      onOpenCreateDesignSystem: () => {},
      onRespondGenUI: () => {},
      onSendMessage: async () => {},
      onEnqueueMessage: () => {},
      onRemoveQueuedItem: () => {},
      onStopStreaming: () => {},
      onSelectSavedModel: () => {},
      onOpenModelSettings: () => {},
    })
  );
  assert.ok(chatViewerHtml.includes('data-chat-readonly-notice="true"'));
  assert.ok(chatViewerHtml.includes('只读角色不可向 AI 发送修改指令'));

  const viewerPaletteHtml = renderToStaticMarkup(
    React.createElement(CommandPaletteModal, {
      open: true,
      projects: [mockProject],
      activeProject: mockProject,
      designSystems: [customDs],
      canWriteProject: false,
      canWriteDesignSystem: false,
      onEditDesignSystem: () => {},
      onSetThemePolarity: () => {},
      onClose: () => {},
      onOpenProject: () => {},
      onNewProject: () => {},
      onChangeStage: () => {},
      onSelectDesignSystem: () => {},
      onOpenModelSettings: () => {},
      onOpenShare: () => {},
    })
  );
  assert.equal(viewerPaletteHtml.includes('编辑当前设计规范'), false);
  assert.equal(viewerPaletteHtml.includes('应用规范'), false);
  assert.equal(viewerPaletteHtml.includes('主题极性'), false);

  const viewerCritiqueHtml = renderToStaticMarkup(
    React.createElement(CritiqueDrawer, {
      open: true,
      critiques: mockProject.critiques,
      hasPrototypeFiles: true,
      canWriteProject: false,
      onRunReview: () => {},
      onFixCritique: () => {},
      onFixAllCritiques: () => {},
      onToggleResolveCritique: () => {},
      onClose: () => {},
    })
  );
  assert.equal(viewerCritiqueHtml.includes('全部采纳并修改'), false);
  assert.equal(viewerCritiqueHtml.includes('采纳并修改'), false);
  assert.equal(viewerCritiqueHtml.includes('标已解'), false);

  // Bootstrap admin who is workspace owner displays as 所有者 (not 管理员)
  const bootstrapOwnerHtml = renderToStaticMarkup(
    React.createElement(AuthModal, {
      open: true,
      user: {
        id: 'usr-first',
        email: 'first@demo.test',
        name: '首任创建者',
        workspaceId: 'ws-first',
        workspaceName: '初始空间',
        role: 'admin',
        isWorkspaceOwner: true,
        isGuest: false,
        authSource: 'session',
      },
      workspaces: [
        {
          id: 'ws-first',
          name: '初始空间',
          slug: 'first',
          ownerUserId: 'usr-first',
          role: 'admin',
          isOwner: true,
          isCurrent: true,
          memberCount: 1,
          projectCount: 0,
          createdAt: new Date().toISOString(),
        },
      ],
      authMode: 'accounts',
      authRequired: true,
      onAuthed: () => {},
      onLogout: async () => {},
      onClose: () => {},
    })
  );
  assert.ok(bootstrapOwnerHtml.includes('所有者'));
});

test('Round 2 Fix 1: shared workspace first-creation ownership (register + login recovery) and legacy auth.json owner hydration + backfill', async () => {
  // 1a. Non-first user creating ws-demo for the first time under HIDESIGN_SHARED_WORKSPACE=true gets 'owner', never ownerless 'editor'
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_SHARED_WORKSPACE: 'false',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '30',
      HIDESIGN_AUTH_RATE_LIMIT_PER_MIN: '30',
    },
    async (tmpDir) => {
      // User 1 registers in isolated mode -> gets personal workspace (ws-demo does not exist yet)
      const isolatedUser = await registerViaApi({
        name: 'IsolatedFirst',
        email: 'isolated@shared.test',
        password: 'Password123!',
      });
      assert.equal(isolatedUser.res.status, 201);
      assert.notEqual(isolatedUser.user.workspaceId, DEFAULT_WORKSPACE_ID);

      // Operator enables shared workspace mode
      process.env.HIDESIGN_SHARED_WORKSPACE = 'true';

      // User 2 registers while isFirstUser=false -> creates ws-demo for the first time
      const sharedCreator = await registerViaApi({
        name: 'SharedCreator',
        email: 'creator@shared.test',
        password: 'Password123!',
      });
      assert.equal(sharedCreator.res.status, 201);
      assert.equal(sharedCreator.user.workspaceId, DEFAULT_WORKSPACE_ID);
      assert.equal(sharedCreator.user.role, 'owner');
      assert.equal(sharedCreator.user.isWorkspaceOwner, true);

      // User 2 can actually manage ws-demo (rename, create invite, save BYOK)
      const renameRes = await workspacePatch(
        new Request(`http://localhost:3000/api/workspaces/${DEFAULT_WORKSPACE_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: sharedCreator.cookie },
          body: JSON.stringify({ name: '团队共享设计空间' }),
        }),
        { params: Promise.resolve({ id: DEFAULT_WORKSPACE_ID }) }
      );
      assert.equal(renameRes.status, 200);

      const invRes = await invitesPost(
        new Request(`http://localhost:3000/api/workspaces/${DEFAULT_WORKSPACE_ID}/invites`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: sharedCreator.cookie },
          body: JSON.stringify({ role: 'editor', maxUses: 5 }),
        }),
        { params: Promise.resolve({ id: DEFAULT_WORKSPACE_ID }) }
      );
      assert.equal(invRes.status, 201);

      const byokRes = await byokPost(
        new Request('http://localhost:3000/api/settings/byok', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: sharedCreator.cookie },
          body: JSON.stringify({
            provider: 'openai',
            model: 'gpt-4o',
            apiKey: 'sk-shared-creator-key-123456',
          }),
        })
      );
      assert.equal(byokRes.status, 200);

      // User 3 registers after ws-demo already exists -> gets 'editor' (not owner)
      const sharedEditor = await registerViaApi({
        name: 'SharedEditor',
        email: 'editor@shared.test',
        password: 'Password123!',
      });
      assert.equal(sharedEditor.res.status, 201);
      assert.equal(sharedEditor.user.workspaceId, DEFAULT_WORKSPACE_ID);
      assert.equal(sharedEditor.user.role, 'editor');
      assert.equal(sharedEditor.user.isWorkspaceOwner, false);

      // Editor cannot rename ws-demo or create invites
      const editorRename = await workspacePatch(
        new Request(`http://localhost:3000/api/workspaces/${DEFAULT_WORKSPACE_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: sharedEditor.cookie },
          body: JSON.stringify({ name: 'ShouldFail' }),
        }),
        { params: Promise.resolve({ id: DEFAULT_WORKSPACE_ID }) }
      );
      assert.equal(editorRename.status, 403);

      // 1b. loginUser recovery creating ws-demo for the first time grants 'owner' (never ownerless 'editor')
      const authPath = path.join(tmpDir, 'auth.json');
      const rawAuth = JSON.parse(await fs.readFile(authPath, 'utf8')) as {
        workspaces: Array<{ id: string }>;
        memberships: Array<{ userId: string; workspaceId: string }>;
      };
      rawAuth.workspaces = rawAuth.workspaces.filter((w) => w.id !== DEFAULT_WORKSPACE_ID);
      rawAuth.memberships = rawAuth.memberships.filter(
        (m) => m.userId !== isolatedUser.user.id && m.workspaceId !== DEFAULT_WORKSPACE_ID
      );
      await fs.writeFile(authPath, JSON.stringify(rawAuth, null, 2), 'utf8');

      const recoveredCreator = await loginViaApi({
        email: 'isolated@shared.test',
        password: 'Password123!',
      });
      assert.equal(recoveredCreator.res.status, 200);
      assert.equal(recoveredCreator.user.workspaceId, DEFAULT_WORKSPACE_ID);
      assert.equal(recoveredCreator.user.role, 'owner');
      assert.equal(recoveredCreator.user.isWorkspaceOwner, true);

      // Subsequent recovery user joining already-created ws-demo gets 'editor'
      const recoveredPeer = await loginViaApi({
        email: 'editor@shared.test',
        password: 'Password123!',
      });
      assert.equal(recoveredPeer.res.status, 200);
      assert.equal(recoveredPeer.user.workspaceId, DEFAULT_WORKSPACE_ID);
      assert.equal(recoveredPeer.user.role, 'editor');
      assert.equal(recoveredPeer.user.isWorkspaceOwner, false);
    }
  );

  // 1c. Legacy auth.json (no `memberships` key): owner-with-editor hydration + missing ownerUserId backfill
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_SHARED_WORKSPACE: 'true',
      HIDESIGN_AUTH_RATE_LIMIT_PER_MIN: '30',
    },
    async (tmpDir) => {
      const pwHash = await hashPasswordAsync('Password123!');
      const legacyAuth = {
        users: [
          {
            id: 'usr-wsdemo-owner',
            email: 'wsdemo-owner@legacy.test',
            name: '旧版共享空间创建者',
            passwordHash: pwHash,
            workspaceId: DEFAULT_WORKSPACE_ID,
            role: 'editor',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'usr-wsdemo-peer',
            email: 'wsdemo-peer@legacy.test',
            name: '旧版普通成员',
            passwordHash: pwHash,
            workspaceId: DEFAULT_WORKSPACE_ID,
            role: 'editor',
            createdAt: '2026-01-02T00:00:00.000Z',
          },
          {
            id: 'usr-noowner-editor',
            email: 'noowner-editor@legacy.test',
            name: '最早的编辑者',
            passwordHash: pwHash,
            workspaceId: 'ws-legacy-no-owner',
            role: 'editor',
            createdAt: '2025-12-01T00:00:00.000Z',
          },
          {
            id: 'usr-noowner-admin-late',
            email: 'noowner-admin-late@legacy.test',
            name: '较晚的管理员',
            passwordHash: pwHash,
            workspaceId: 'ws-legacy-no-owner',
            role: 'admin',
            createdAt: '2026-01-05T00:00:00.000Z',
          },
          {
            id: 'usr-noowner-admin-early',
            email: 'noowner-admin-early@legacy.test',
            name: '最早的管理员',
            passwordHash: pwHash,
            workspaceId: 'ws-legacy-no-owner',
            role: 'admin',
            createdAt: '2026-01-03T00:00:00.000Z',
          },
        ],
        workspaces: [
          {
            id: DEFAULT_WORKSPACE_ID,
            name: 'Legacy Shared',
            slug: 'team-workspace',
            ownerUserId: 'usr-wsdemo-owner',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'ws-legacy-no-owner',
            name: 'Legacy Without Owner',
            slug: 'legacy-no-owner',
            createdAt: '2025-12-01T00:00:00.000Z',
          },
        ],
        sessions: [],
      };
      await fs.writeFile(path.join(tmpDir, 'auth.json'), JSON.stringify(legacyAuth, null, 2), 'utf8');

      const hydrated = await readLocalAuthStore();
      const wsDemoOwnerMem = hydrated.memberships.find(
        (m) => m.workspaceId === DEFAULT_WORKSPACE_ID && m.userId === 'usr-wsdemo-owner'
      );
      const wsDemoPeerMem = hydrated.memberships.find(
        (m) => m.workspaceId === DEFAULT_WORKSPACE_ID && m.userId === 'usr-wsdemo-peer'
      );
      assert.equal(wsDemoOwnerMem?.role, 'owner');
      assert.equal(wsDemoPeerMem?.role, 'editor');

      const noOwnerWs = hydrated.workspaces.find((w) => w.id === 'ws-legacy-no-owner');
      assert.equal(noOwnerWs?.ownerUserId, 'usr-noowner-admin-early');

      // Login as hydrated owner and verify workspace management works end-to-end
      const ownerLogin = await loginViaApi({
        email: 'wsdemo-owner@legacy.test',
        password: 'Password123!',
      });
      assert.equal(ownerLogin.res.status, 200);
      assert.equal(ownerLogin.user.role, 'owner');
      assert.equal(ownerLogin.user.isWorkspaceOwner, true);

      const renameHydrated = await workspacePatch(
        new Request(`http://localhost:3000/api/workspaces/${DEFAULT_WORKSPACE_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: ownerLogin.cookie },
          body: JSON.stringify({ name: '已恢复管理的共享空间' }),
        }),
        { params: Promise.resolve({ id: DEFAULT_WORKSPACE_ID }) }
      );
      assert.equal(renameHydrated.status, 200);

      // Login as backfilled owner admin on ws-legacy-no-owner
      const backfilledLogin = await loginViaApi({
        email: 'noowner-admin-early@legacy.test',
        password: 'Password123!',
      });
      assert.equal(backfilledLogin.res.status, 200);
      assert.equal(backfilledLogin.user.workspaceId, 'ws-legacy-no-owner');
      assert.equal(backfilledLogin.user.isWorkspaceOwner, true);
    }
  );

  // 1d. Legacy hydration preserves legacy user.workspaceName & backfills dangling ownerUserId
  await withIsolatedEnv(
    { HIDESIGN_AUTH_MODE: 'accounts', HIDESIGN_ALLOW_SIGNUP: 'true' },
    async (tmpDir) => {
      const pwHash = await hashPasswordAsync('Password123!');
      await fs.writeFile(
        path.join(tmpDir, 'auth.json'),
        JSON.stringify(
          {
            users: [
              {
                id: 'usr-named-ws',
                email: 'named@legacy.test',
                name: 'Hi',
                workspaceName: '定制历史工作坊',
                passwordHash: pwHash,
                workspaceId: 'ws-custom-legacy',
                role: 'owner',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
              {
                id: 'usr-dangling-admin',
                email: 'admin@dangling.test',
                name: '存活管理员',
                passwordHash: pwHash,
                workspaceId: 'ws-dangling',
                role: 'admin',
                createdAt: '2026-01-02T00:00:00.000Z',
              },
            ],
            workspaces: [
              {
                id: 'ws-dangling',
                name: '悬空所有者空间',
                slug: 'dangling',
                ownerUserId: 'usr-deleted-ghost',
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
            sessions: [],
          },
          null,
          2
        ),
        'utf8'
      );

      const hydrated = await readLocalAuthStore();
      assert.equal(
        hydrated.workspaces.find((w) => w.id === 'ws-custom-legacy')?.name,
        '定制历史工作坊'
      );
      assert.equal(
        hydrated.workspaces.find((w) => w.id === 'ws-dangling')?.ownerUserId,
        'usr-dangling-admin'
      );
    }
  );

  // 1e. PostgreSQL parity static check: both registerUser and loginUser PG branches use atomic
  //     `.onConflictDoNothing().returning()`, shared `pgLockWorkspace`, and `NOT EXISTS` reclaim guard
  const authSrc = await fs.readFile(path.resolve(process.cwd(), 'packages/db/src/auth.ts'), 'utf8');
  const returningMatches = authSrc.match(/\.onConflictDoNothing\(\)\s*\.returning\(\)/g) || [];
  assert.ok(
    returningMatches.length >= 2,
    `Expected at least 2 atomic onConflictDoNothing().returning() calls in auth.ts, found ${returningMatches.length}`
  );
  const wsLockMatches = authSrc.match(/pgLockWorkspace\(tx,\s*DEFAULT_WORKSPACE_ID\)/g) || [];
  assert.ok(
    wsLockMatches.length >= 2,
    `Expected pgLockWorkspace(tx, DEFAULT_WORKSPACE_ID) in both registerUser and loginUser PG recovery, found ${wsLockMatches.length}`
  );
  const notExistsReclaimMatches =
    authSrc.match(/NOT EXISTS \(SELECT 1 FROM workspace_members WHERE workspace_id = \$\{DEFAULT_WORKSPACE_ID\}\)/g) || [];
  assert.ok(
    notExistsReclaimMatches.length >= 2,
    `Expected atomic NOT EXISTS reclaim guard in both registerUser and loginUser PG paths, found ${notExistsReclaimMatches.length}`
  );
});

test('Round 2 Fix 2: deleteUserAccount preserves default shared ws-demo and all shared data under HIDESIGN_SHARED_WORKSPACE=true', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_SHARED_WORKSPACE: 'true',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '30',
      HIDESIGN_AUTH_RATE_LIMIT_PER_MIN: '30',
    },
    async () => {
      const founder = await registerViaApi({
        name: 'SoloFounder',
        email: 'solo-founder@shared.test',
        password: 'Password123!',
      });
      assert.equal(founder.res.status, 201);
      assert.equal(founder.user.workspaceId, DEFAULT_WORKSPACE_ID);
      assert.equal(founder.user.isWorkspaceOwner, true);

      // Seed shared project, custom DS, and BYOK in ws-demo
      const sharedProj = await createNewProject('团队核心项目', 'shared brief', {
        workspaceId: DEFAULT_WORKSPACE_ID,
      });
      const sharedDsRes = await assetsPost(
        new Request('http://localhost:3000/api/assets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({
            name: '团队品牌规范',
            description: '必须保留的共享规范',
            accent: '#b84a27',
            bg: '#fcfbf9',
            ink: '#181715',
          }),
        })
      );
      assert.equal(sharedDsRes.status, 201);
      const sharedDsSlug = (
        (await sharedDsRes.json()) as { designSystem: DesignSystemCatalogItem }
      ).designSystem.slug;
      await saveWorkspaceByokSecret(DEFAULT_WORKSPACE_ID, {
        provider: 'openai',
        model: 'gpt-4o',
        apiKey: 'sk-shared-preserve-987654',
      });

      // Also create a personal solo workspace with its own project & BYOK (this one SHOULD be deleted)
      const personalWsRes = await workspacesPost(
        new Request('http://localhost:3000/api/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ name: '个人临时空间', switchToNew: false }),
        })
      );
      assert.equal(personalWsRes.status, 201);
      const personalWsId = ((await personalWsRes.json()) as { workspace: WorkspaceSummary }).workspace.id;
      const personalProj = await createNewProject('个人草稿项目', 'personal brief', {
        workspaceId: personalWsId,
      });
      await saveWorkspaceByokSecret(personalWsId, {
        provider: 'openai',
        model: 'gpt-4o-mini',
        apiKey: 'sk-personal-delete-111111',
      });

      // Delete founder account (memberCount === 1 in both ws-demo and personalWsId)
      const delRes = await authAccountDelete(
        new Request('http://localhost:3000/api/auth/account', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', cookie: founder.cookie },
          body: JSON.stringify({ password: 'Password123!' }),
        })
      );
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as { deletedWorkspaceIds: string[] };
      assert.ok(delJson.deletedWorkspaceIds.includes(personalWsId));
      assert.equal(delJson.deletedWorkspaceIds.includes(DEFAULT_WORKSPACE_ID), false);

      // Personal solo workspace data WAS cascade-deleted
      assert.equal(await getProjectById(personalProj.id, personalWsId), null);
      assert.equal(await getWorkspaceByokConfig(personalWsId), undefined);

      // Default shared ws-demo record & ALL shared artifacts MUST be preserved, with ownerUserId cleared
      const storeAfter = await readLocalAuthStore();
      const wsDemoAfter = storeAfter.workspaces.find((w) => w.id === DEFAULT_WORKSPACE_ID);
      assert.ok(wsDemoAfter, 'ws-demo workspace record must remain');
      assert.equal(wsDemoAfter?.ownerUserId, undefined);
      assert.equal(
        storeAfter.memberships.filter((m) => m.workspaceId === DEFAULT_WORKSPACE_ID).length,
        0
      );

      assert.ok(await getProjectById(sharedProj.id, DEFAULT_WORKSPACE_ID));
      assert.ok(await getCustomDsRecord(sharedDsSlug, DEFAULT_WORKSPACE_ID));
      assert.equal(
        (await getWorkspaceByokConfig(DEFAULT_WORKSPACE_ID))?.apiKey,
        'sk-shared-preserve-987654'
      );

      // Next user registering under shared mode reclaims ownership of preserved ws-demo cleanly
      const successor = await registerViaApi({
        name: 'SuccessorOwner',
        email: 'successor@shared.test',
        password: 'Password123!',
      });
      assert.equal(successor.res.status, 201);
      assert.equal(successor.user.workspaceId, DEFAULT_WORKSPACE_ID);
      assert.equal(successor.user.isWorkspaceOwner, true);
      const successorProjects = await listProjects(DEFAULT_WORKSPACE_ID);
      assert.ok(successorProjects.some((p) => p.id === sharedProj.id));

      // Verify multi-member ws-demo STILL blocks owner account deletion until ownership is transferred
      const peer = await registerViaApi({
        name: 'TeamPeer',
        email: 'peer@shared.test',
        password: 'Password123!',
      });
      assert.equal(peer.res.status, 201);
      assert.equal(peer.user.workspaceId, DEFAULT_WORKSPACE_ID);
      const blockedDel = await authAccountDelete(
        new Request('http://localhost:3000/api/auth/account', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', cookie: successor.cookie },
          body: JSON.stringify({ password: 'Password123!' }),
        })
      );
      assert.equal(blockedDel.status, 409);
    }
  );

  // Verify PostgreSQL branch of deleteUserAccount also protects DEFAULT_WORKSPACE_ID and clears ownerUserId
  const wsSrc = await fs.readFile(path.resolve(process.cwd(), 'packages/db/src/workspaces.ts'), 'utf8');
  const delAccSection = wsSrc.slice(wsSrc.indexOf('export async function deleteUserAccount('));
  const sharedGuardMatches =
    delAccSection.match(/sharedDefaultEnabled\s*&&\s*ws\.id\s*===\s*DEFAULT_WORKSPACE_ID/g) || [];
  assert.equal(
    sharedGuardMatches.length,
    2,
    `Expected shared default protection in both PG and local branches of deleteUserAccount, found ${sharedGuardMatches.length}`
  );
  assert.match(delAccSection, /set\(\{\s*ownerUserId:\s*null/);
});

test('Round 2 Fix 3: complete viewer read-only SSR contracts for EntryHomeView, ProjectRightWorkspace (all 3 stages + code editor), and ProjectChatPane', async () => {
  const customDs: DesignSystemCatalogItem = {
    id: 'custom-brand-ro',
    slug: 'custom-brand-ro',
    name: '品牌规范 RO',
    category: '自定义品牌',
    description: '测试自定义规范',
    swatch: { accent: '#b84a27', bg: '#fcfbf9', ink: '#181715' },
    files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
    hasComponentsHtml: true,
    isCustom: true,
  };
  const builtinDs: DesignSystemCatalogItem = {
    id: 'claude',
    slug: 'claude',
    name: 'Claude',
    category: 'AI / 极简',
    description: '温暖极简规范',
    swatch: { accent: '#181715', bg: '#fcfbf9', ink: '#181715' },
    files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
    hasComponentsHtml: true,
    isCustom: false,
  };
  const mockCatalog: AssetCatalog = {
    designSystems: [customDs, builtinDs],
    templates: [
      { id: 'wireframe-sketch', name: '手绘线框', stage: 'sketch', description: '', path: '' },
      { id: 'wireframe-greybox', name: '灰盒结构', stage: 'sketch', description: '', path: '' },
    ],
    packs: [],
  };

  // --- 3a. EntryHomeView read-only contracts (home, empty projects, design-systems) ---
  const baseHomeProps = {
    railOpen: true,
    projects: [] as ProjectRecord[],
    catalog: mockCatalog,
    tokensBySlug: {},
    isLiveModel: false,
    modelLabel: '未配置模型',
    creating: false,
    selectedDesignSystemSlug: 'custom-brand-ro',
    onChangeSection: () => {},
    onOpenProject: () => {},
    onRenameProject: async () => {},
    onDuplicateProject: async () => {},
    onDeleteProject: async () => {},
    onCreateFromHero: async () => {},
    onPreviewDesignSystem: () => {},
    onEditDesignSystem: () => {},
    onDuplicateDesignSystem: () => {},
    onOpenCreateDesignSystem: () => {},
    onOpenModelSettings: () => {},
    canWriteProject: false,
    canDeleteProject: false,
    canWriteDesignSystem: false,
    canManageVault: false,
  };

  const homeViewerHtml = renderToStaticMarkup(
    React.createElement(EntryHomeView, { ...baseHomeProps, section: 'home' })
  );
  // Reference upload, stage switchers, DS select, and QUICK_STARTERS are all disabled
  assert.match(homeViewerHtml, /<button[^>]*disabled=""[^>]*>[\s\S]*?参考图/);
  assert.match(homeViewerHtml, /<button[^>]*disabled=""[^>]*>1 想法<\/button>/);
  assert.match(homeViewerHtml, /<button[^>]*disabled=""[^>]*>2 草图<\/button>/);
  assert.match(homeViewerHtml, /<button[^>]*disabled=""[^>]*>3 原型<\/button>/);
  assert.match(homeViewerHtml, /<select[^>]*disabled=""[^>]*aria-label="选择设计规范"/);
  assert.match(homeViewerHtml, /<button[^>]*disabled=""[^>]*>[\s\S]*?社区烘焙预约与自提/);
  // Hero custom-DS edit icon falls back to preview when !canWriteDesignSystem
  assert.ok(homeViewerHtml.includes('aria-label="预览当前设计规范"'));
  assert.equal(homeViewerHtml.includes('aria-label="编辑当前设计规范"'), false);
  // !isLiveModel && !canManageVault hides "去配置" and renders role-appropriate hint
  assert.equal(homeViewerHtml.includes('>去配置<'), false);
  assert.ok(homeViewerHtml.includes('data-vault-readonly-hint="true"'));

  // Contrast: admin with canManageVault=true still sees "去配置"
  const homeAdminHtml = renderToStaticMarkup(
    React.createElement(EntryHomeView, {
      ...baseHomeProps,
      section: 'home',
      canWriteProject: true,
      canWriteDesignSystem: true,
      canManageVault: true,
    })
  );
  assert.ok(homeAdminHtml.includes('>去配置<'));
  assert.ok(homeAdminHtml.includes('aria-label="编辑当前设计规范"'));

  // Empty projects section hides "去新建项目" and adapts copy
  const projectsEmptyViewerHtml = renderToStaticMarkup(
    React.createElement(EntryHomeView, { ...baseHomeProps, section: 'projects' })
  );
  assert.equal(projectsEmptyViewerHtml.includes('去新建项目'), false);
  assert.ok(projectsEmptyViewerHtml.includes('等待有编辑权限的成员创建'));

  // Design-systems section hides "选用", "新建品牌规范", and custom DS "编辑", while keeping "预览"
  const dsViewerHtml = renderToStaticMarkup(
    React.createElement(EntryHomeView, { ...baseHomeProps, section: 'design-systems' })
  );
  assert.equal(dsViewerHtml.includes('新建品牌规范'), false);
  assert.equal(dsViewerHtml.includes('>选用<'), false);
  assert.equal(dsViewerHtml.includes('编辑</button>'), false);
  assert.ok(dsViewerHtml.includes('预览'));

  // --- 3b. ProjectRightWorkspace read-only contracts across all 3 stages + HTML code editor ---
  const sketchSceneWithFrame = JSON.stringify({
    elements: [
      { id: 'f1', type: 'rectangle', x: 0, y: 0, width: 390, height: 800, isDeleted: false },
      { id: 't1', type: 'text', x: 20, y: 20, width: 100, height: 24, text: '首页', isDeleted: false },
    ],
    appState: { viewBackgroundColor: '#ffffff' },
  });
  const richProject: ProjectRecord = {
    id: 'p-ro-full',
    workspaceId: 'ws-a',
    name: '只读完整项目',
    slug: 'ro-full',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'abcdefghijklmnopqrstuvwxyz',
    shareEnabled: false,
    sketchSceneJson: sketchSceneWithFrame,
    stageSync: {
      sketchSyncedIdeaRev: 'old-idea-rev',
      prototypeSyncedIdeaRev: 'old-idea-rev',
      prototypeSyncedSketchRev: 'old-sketch-rev',
      prototypeSyncedDesignSystemSlug: 'claude',
    },
    productGraph: {
      brief: '这是一个用于验证只读权限的完整多阶段项目简报。',
      activeTensionId: 't-1',
      tensionCards: [
        {
          id: 't-1',
          title: '效率优先方向',
          tagline: '快速完成核心流程',
          persona: '高频团队用户',
          differentiator: '极简操作路径',
          accentHint: '#b84a27',
          recommendedDesignSystem: 'custom-brand-ro',
        },
      ],
      genuiSurfaces: [
        {
          id: 'scope-1',
          stage: 'idea',
          kind: 'multi-choice',
          title: '首版功能范围',
          options: [
            { id: 'm1', label: '首页看板', description: '数据总览' },
            { id: 'm2', label: '任务列表', description: '快速筛选' },
          ],
          defaultSelected: ['m1'],
          resolvedValue: ['m1'],
        },
        {
          id: 'proto-q1',
          stage: 'prototype',
          kind: 'choice',
          title: '原型导航交互确认',
          options: [
            { id: 'nav-top', label: '顶部导航' },
            { id: 'nav-side', label: '侧栏导航' },
          ],
          defaultSelected: ['nav-top'],
        },
      ],
      designSystemSlug: 'custom-brand-ro',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      prototypeConfig: { architecture: 'single-spa' },
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [
        { id: 's1', title: '首页', filePath: 'index.html', purpose: '入口' },
        { id: 's2', title: '详情页', filePath: 'detail.html', purpose: '详情' },
      ],
    },
    files: {
      'index.html':
        '<!doctype html><html><body><h1>Home</h1><a href="missing-page.html">Broken</a></body></html>',
      'detail.html': '<!doctype html><html><body><h1>Detail</h1></body></html>',
    },
    versions: [],
    comments: [
      {
        id: 'cmt-1',
        projectId: 'p-ro-full',
        filePath: 'index.html',
        author: '评审员',
        authorUserId: 'usr-other',
        role: '查看者',
        elementId: 'e1',
        elementLabel: 'Hero',
        body: '按钮间距可以再宽松一些',
        status: 'open',
        createdAt: new Date().toISOString(),
      },
    ],
    critiques: [],
    messages: [
      {
        id: 'msg-assist-1',
        role: 'assistant',
        stage: 'idea',
        content: '我已梳理完方案，可以切到草图阶段继续。',
        stageProposal: {
          targetStage: 'sketch',
          reason: '需要绘制低保真线框',
          buttonLabel: '切到草图并生成',
          prompt: '请生成草图',
          executed: false,
        },
        createdAt: new Date().toISOString(),
      },
      {
        id: 'msg-err-1',
        role: 'assistant',
        stage: 'prototype',
        content: '',
        error: '请求失败｜模型超时',
        retryPrompt: '重新生成页面',
        createdAt: new Date().toISOString(),
      },
    ],
    updatedAt: new Date().toISOString(),
  };

  const baseWorkspaceProps = {
    project: richProject,
    workflow: evaluateStageWorkflow(richProject),
    chatCollapsed: false,
    catalog: mockCatalog,
    designMd: '# Design MD',
    tokensCss: ':root { --accent: #b84a27; }',
    saving: false,
    agentBusy: false,
    isLiveModel: true,
    openCritiqueCount: 0,
    onOpenModelSettings: () => {},
    onExpandChat: () => {},
    onChangeStage: () => {},
    onSelectTension: () => {},
    onUpdateTension: () => {},
    onShuffleTension: async () => {},
    onSelectDesignSystem: () => {},
    onPreviewDesignSystem: () => {},
    onEditDesignSystem: () => {},
    onDuplicateDesignSystem: () => {},
    onOpenCreateDesignSystem: () => {},
    onSelectWireframeTemplate: () => {},
    onChangeWireframeConfig: () => {},
    onUpdateBrief: () => {},
    onGenerateIdeaSpec: async () => {},
    onUpdateIdeaScope: () => {},
    onUpdateIdeaScopeOption: () => {},
    onAddIdeaScopeOption: () => {},
    onDeleteIdeaScopeOption: () => {},
    onRefineIdeaScope: () => {},
    onSyncSketchFromIdea: async () => {},
    onSyncPrototypeFromIdea: async () => {},
    onSyncPrototypeFromSketch: async () => {},
    onDismissSketchDrift: () => {},
    onDismissPrototypeDrift: () => {},
    onGenerateWireframeSketch: async () => {},
    onFixRuntimeError: async () => {},
    onSketchSceneChange: () => {},
    onSaveSketch: async () => {},
    onSelectScreenFile: () => {},
    onAddScreenFile: () => {},
    onRenameScreenFile: () => {},
    onDeleteScreenFile: () => {},
    onReorderScreens: () => {},
    onDuplicateScreenFile: () => {},
    onSetEntryScreen: () => {},
    onUpdatePrototypeConfig: () => {},
    onSplitToMultiPage: () => {},
    onMergeToSinglePage: () => {},
    onCollapseToSinglePage: () => {},
    onFillMissingStatesWithAi: () => {},
    onCreateBrokenLinkScreen: () => {},
    onConvertBrokenLinksToInPage: () => {},
    onUpdateTweaks: () => {},
    onCommitManualEdit: () => {},
    onSubmitDrawAnnotation: async () => {},
    onCreateCanvasComment: async () => {},
    onResolveComment: async () => {},
    onDeleteComment: async () => {},
    onQuoteToChat: () => {},
    onDigestAllComments: () => {},
    onToggleCritique: () => {},
    onToggleVersions: () => {},
    onOpenShare: () => {},
    onStopAgent: () => {},
    canWriteProject: false,
    canWriteDesignSystem: false,
    canManageComments: false,
    canManageVault: false,
    currentUserId: 'usr-viewer',
  };

  // Stage 1 (想法) read-only assertions
  const ideaViewerHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, { ...baseWorkspaceProps, stage: 'idea' })
  );
  assert.equal(ideaViewerHtml.includes('编辑简报'), false);
  assert.equal(ideaViewerHtml.includes('重新梳理方向与功能'), false);
  assert.equal(ideaViewerHtml.includes('data-tension-edit='), false);
  assert.equal(ideaViewerHtml.includes('data-tension-shuffle='), false);
  assert.match(ideaViewerHtml, /data-tension-card="t-1"[^>]*aria-disabled="true"|aria-disabled="true"[^>]*data-tension-card="t-1"/);
  assert.ok(ideaViewerHtml.includes('data-genui-readonly="true"'));
  assert.equal(ideaViewerHtml.includes('data-scope-edit='), false);
  assert.equal(ideaViewerHtml.includes('data-scope-add-trigger='), false);
  assert.equal(ideaViewerHtml.includes('按已选功能细化简报'), false);
  assert.equal(ideaViewerHtml.includes('编辑规范'), false);
  assert.equal(ideaViewerHtml.includes('新建规范'), false);
  assert.equal(ideaViewerHtml.includes('复制并自定义'), false);
  assert.ok(ideaViewerHtml.includes('组件预览'));
  assert.equal(ideaViewerHtml.includes('按新想法更新草图'), false);
  assert.equal(ideaViewerHtml.includes('跳过草图，直接更新原型'), false);
  assert.equal(ideaViewerHtml.includes('定稿并生成草图'), false);
  assert.ok(ideaViewerHtml.includes('查看草图'));
  assert.ok(ideaViewerHtml.includes('查看原型'));

  // Stage 2 (草图) read-only assertions
  const sketchViewerHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWorkspaceProps,
      stage: 'sketch',
      agentStage: 'sketch',
    })
  );
  assert.equal(sketchViewerHtml.includes('data-hidesign-top-region="sketch-drift-banner"'), false);
  assert.equal(sketchViewerHtml.includes('保持当前草图'), false);
  assert.match(sketchViewerHtml, /<button[^>]*disabled=""[^>]*data-hidesign-wireframe-style=/);
  assert.match(sketchViewerHtml, /<button[^>]*disabled=""[^>]*data-hidesign-wireframe-device=/);
  assert.match(sketchViewerHtml, /<button[^>]*disabled=""[^>]*data-hidesign-wireframe-layout=/);
  assert.equal(sketchViewerHtml.includes('按当前配置重新生成'), false);
  assert.equal(sketchViewerHtml.includes('生成线框'), false);
  assert.ok(sketchViewerHtml.includes('data-sketch-readonly-badge="true"'));
  assert.equal(sketchViewerHtml.includes('按草图生成可交互原型'), false);
  assert.equal(sketchViewerHtml.includes('按修改后的草图更新原型'), false);
  assert.equal(sketchViewerHtml.includes('按当前草图重绘原型'), false);
  assert.equal(sketchViewerHtml.includes('>停止<'), false);
  // SketchCanvasHost SSR shell MUST also hide write stamp/clear/save controls and show 只读预览
  assert.ok(sketchViewerHtml.includes('只读预览'));
  assert.equal(sketchViewerHtml.includes('桌面框架'), false);
  assert.equal(sketchViewerHtml.includes('移动框架'), false);
  assert.equal(sketchViewerHtml.includes('双栏布局'), false);
  assert.equal(sketchViewerHtml.includes('保存草图快照'), false);

  // Verify HiDesignSketchCanvas keeps Excalidraw onChange wired in readOnly mode (so canvasViewportReady turns true)
  // while blocking mutations & Cmd+S in readOnly mode
  const sketchCanvasSrc = await fs.readFile(
    path.resolve(process.cwd(), 'packages/open-design-kit/src/sketch/HiDesignSketchCanvas.tsx'),
    'utf8'
  );
  assert.match(sketchCanvasSrc, /onChange=\{handleChange\}/);
  assert.equal(sketchCanvasSrc.includes('onChange={readOnly ? undefined : handleChange}'), false);
  assert.match(sketchCanvasSrc, /if \(readOnlyRef\.current\) return;/);
  assert.match(sketchCanvasSrc, /if \(readOnly\) return;\s*const onKey/);

  // Editor without vault management (!isLiveModel && !canManageVault) must not see actionable "配置模型后同步/转换" buttons
  const editorNoVaultSketchHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWorkspaceProps,
      stage: 'sketch',
      isLiveModel: false,
      canWriteProject: true,
      canWriteDesignSystem: true,
      canManageVault: false,
    })
  );
  assert.equal(editorNoVaultSketchHtml.includes('配置模型后同步'), false);
  assert.equal(editorNoVaultSketchHtml.includes('配置模型后转换'), false);
  assert.ok(editorNoVaultSketchHtml.includes('data-vault-readonly-hint="true"'));

  const editorNoVaultProtoHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWorkspaceProps,
      stage: 'prototype',
      isLiveModel: false,
      canWriteProject: true,
      canWriteDesignSystem: true,
      canManageVault: false,
    })
  );
  assert.equal(editorNoVaultProtoHtml.includes('配置模型后同步'), false);
  assert.ok(editorNoVaultProtoHtml.includes('data-vault-readonly-hint="true"'));

  // Contrast: admin with canManageVault=true still sees "配置模型后同步"
  const adminNoModelProtoHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWorkspaceProps,
      stage: 'prototype',
      isLiveModel: false,
      canWriteProject: true,
      canWriteDesignSystem: true,
      canManageVault: true,
    })
  );
  assert.ok(adminNoModelProtoHtml.includes('配置模型后同步'));

  // CritiqueDrawer: editor without vault management sees read-only hint when !isLiveModel
  const critiqueEditorNoVaultHtml = renderToStaticMarkup(
    React.createElement(CritiqueDrawer, {
      open: true,
      critiques: [],
      hasPrototypeFiles: true,
      isLiveModel: false,
      canWriteProject: true,
      canManageVault: false,
      onRunReview: () => {},
      onFixCritique: () => {},
      onClose: () => {},
    })
  );
  assert.equal(critiqueEditorNoVaultHtml.includes('先配置模型后走查'), false);
  assert.ok(critiqueEditorNoVaultHtml.includes('data-vault-readonly-hint="true"'));

  // Stage 3 (原型) read-only assertions (with Pages & Links sidebar open + non-populated viewState)
  const protoViewerHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWorkspaceProps,
      stage: 'prototype',
      defaultShowFiles: true,
      viewState: 'empty',
      agentStage: 'prototype',
    })
  );
  assert.equal(protoViewerHtml.includes('data-hidesign-top-region="prototype-drift-banner"'), false);
  assert.equal(protoViewerHtml.includes('暂不更新'), false);
  assert.equal(protoViewerHtml.includes('title="新建页面"'), false);
  assert.equal(protoViewerHtml.includes('外观微调 (Tweaks)'), false);
  assert.equal(protoViewerHtml.includes('>直改<'), false);
  assert.equal(protoViewerHtml.includes('>圈选<'), false);
  assert.ok(protoViewerHtml.includes('>图钉<'));
  assert.equal(protoViewerHtml.includes('让 AI 补全真实业务态'), false);
  assert.ok(protoViewerHtml.includes('返回正常态'));
  assert.equal(protoViewerHtml.includes('批量消化批注'), false);
  assert.equal(protoViewerHtml.includes('data-hidesign-prototype-arch-group'), false);
  assert.equal(protoViewerHtml.includes('data-hidesign-arch-action'), false);
  assert.equal(protoViewerHtml.includes('draggable="true"'), false);
  assert.equal(protoViewerHtml.includes('title="设为入口页"'), false);
  assert.equal(protoViewerHtml.includes('title="复制此页"'), false);
  assert.equal(protoViewerHtml.includes('title="编辑标题与文件名"'), false);
  assert.equal(protoViewerHtml.includes('title="删除页面"'), false);
  assert.equal(protoViewerHtml.includes('data-hidesign-broken-link-action="convert-in-page"'), false);
  assert.equal(protoViewerHtml.includes('建空白页'), false);
  assert.equal(protoViewerHtml.includes('AI 补全此页'), false);
  assert.equal(protoViewerHtml.includes('>停止<'), false);

  // Stage 3 HTML Code Editor read-only assertions
  const protoCodeViewerHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWorkspaceProps,
      stage: 'prototype',
      defaultShowCode: true,
    })
  );
  assert.ok(protoCodeViewerHtml.includes('data-code-readonly-badge="true"'));
  assert.ok(protoCodeViewerHtml.includes('data-code-editor-readonly="true"'));
  assert.match(protoCodeViewerHtml, /<textarea[^>]*readonly=""[^>]*>/i);
  assert.equal(protoCodeViewerHtml.includes('保存并应用'), false);

  // Stage 3 Blank Canvas read-only assertions
  const blankProtoProject: ProjectRecord = {
    ...richProject,
    files: {},
    productGraph: { ...richProject.productGraph, screens: [] },
  };
  const protoBlankViewerHtml = renderToStaticMarkup(
    React.createElement(ProjectRightWorkspace, {
      ...baseWorkspaceProps,
      project: blankProtoProject,
      workflow: evaluateStageWorkflow(blankProtoProject),
      stage: 'prototype',
    })
  );
  assert.equal(protoBlankViewerHtml.includes('data-hidesign-blank-arch'), false);
  assert.equal(protoBlankViewerHtml.includes('+ 新建空白页'), false);
  assert.equal(protoBlankViewerHtml.includes('按想法从零生成首屏'), false);

  // Verify keyboard & postMessage & runtime-error guards in ProjectRightWorkspace.tsx
  const rightWsSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/ProjectRightWorkspace.tsx'),
    'utf8'
  );
  assert.match(rightWsSrc, /if \(stage !== 'prototype' \|\| !canWriteProject\) return;/);
  assert.match(rightWsSrc, /if \(msg\.type === 'od-edit-text-commit'\)\s*\{\s*if \(!state\.canWriteProject\) return;/);
  assert.match(rightWsSrc, /if \(msg\.type === 'od-edit-drag-commit'\)\s*\{\s*if \(!state\.canWriteProject\) return;/);
  assert.match(rightWsSrc, /canWriteProject && isLiveModel && onFixRuntimeError/);

  // --- 3c. ProjectChatPane read-only contracts (stageProposal, GenUI in chat, stop-streaming observer) ---
  const chatViewerStreamingHtml = renderToStaticMarkup(
    React.createElement(ProjectChatPane, {
      project: richProject,
      stage: 'prototype',
      workflow: evaluateStageWorkflow(richProject),
      activeFilePath: 'index.html',
      catalog: mockCatalog,
      byok: { provider: 'openai', model: 'gpt-4o', apiKey: 'vault-configured' },
      streaming: {
        active: true,
        runId: 'run-obs-1',
        projectId: richProject.id,
        stage: 'prototype',
        thinking: '正在分析...',
        toolSteps: [],
        text: '正在更新页面...',
      },
      queuedItems: [],
      quotedContext: null,
      canWriteProject: false,
      canWriteDesignSystem: false,
      canManageVault: false,
      onClearQuote: () => {},
      onSetQuote: () => {},
      onCollapse: () => {},
      onSwitchStage: () => {},
      onExecuteStageProposal: () => {},
      onSelectDesignSystem: () => {},
      onOpenDesignSystemPreview: () => {},
      onOpenCreateDesignSystem: () => {},
      onRespondGenUI: () => {},
      onSendMessage: async () => {},
      onEnqueueMessage: () => {},
      onRemoveQueuedItem: () => {},
      onStopStreaming: () => {},
      onRetryPrompt: () => {},
      onSelectSavedModel: () => {},
      onOpenModelSettings: () => {},
    })
  );
  // stageProposal execute button hidden, "仅切换查看" still available
  assert.equal(chatViewerStreamingHtml.includes('data-hidesign-stage-proposal-execute'), false);
  assert.equal(chatViewerStreamingHtml.includes('切到草图并生成'), false);
  assert.ok(chatViewerStreamingHtml.includes('仅切换查看'));
  // GenUI surface in chat is read-only (no confirm button)
  assert.ok(chatViewerStreamingHtml.includes('data-genui-readonly="true"'));
  assert.ok(chatViewerStreamingHtml.includes('只读角色不可提交选择'));
  assert.equal(chatViewerStreamingHtml.includes('确认已选'), false);
  // Stop streaming button hidden for viewer observer (both live turn and bottom composer)
  assert.equal(chatViewerStreamingHtml.includes('data-hidesign-stop-streaming'), false);
  assert.equal(chatViewerStreamingHtml.includes('>停止<'), false);
  // Quote and retry buttons hidden for viewer
  assert.equal(chatViewerStreamingHtml.includes('title="引用继续追问"'), false);
  assert.equal(chatViewerStreamingHtml.includes('重试上一条'), false);
});
