import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  applyProjectPatch,
  buildVersionTreeGraph,
  computeProjectPatch,
  deleteScreenFromProject,
  getVersionAuthorKey,
  mergeAgentResultIntoLatestProject,
  removeVersionWithReparent,
  rewriteScreenReferencesInProject,
  type ArtifactVersionRecord,
  type AuthUser,
  type ProjectRecord,
  type VersionActorInfo,
} from '../packages/shared/src/index.ts';
import {
  clearRevokedSessionsForTests,
  SESSION_COOKIE_NAME,
} from '../packages/db/src/auth.ts';
import {
  resetRateLimitStoreForTests,
  startAgentRun,
  streamCloudDesignAgent,
  subscribeToAgentRun,
  resetAgentRunManagerForTests,
} from '../packages/agent-core/src/index.ts';
import { POST as authRegisterPost } from '../apps/web/app/api/auth/register/route.ts';
import { POST as workspacesPost } from '../apps/web/app/api/workspaces/route.ts';
import { POST as workspaceSwitchPost } from '../apps/web/app/api/workspaces/[id]/switch/route.ts';
import { POST as membersPost } from '../apps/web/app/api/workspaces/[id]/members/route.ts';
import { PATCH as memberRolePatch } from '../apps/web/app/api/workspaces/[id]/members/[userId]/route.ts';
import { POST as projectsPost } from '../apps/web/app/api/projects/route.ts';
import {
  GET as projectGet,
  POST as projectActionPost,
  PUT as projectPut,
} from '../apps/web/app/api/projects/[id]/route.ts';
import { POST as commentsPost } from '../apps/web/app/api/projects/[id]/comments/route.ts';
import { GET as shareGet } from '../apps/web/app/api/share/[slug]/route.ts';
import { sanitizePublicProject } from '../apps/web/src/lib/publicShare.ts';
import {
  resolveEffectiveVersionFilters,
  resolveNextVersionFilters,
  VersionTreeModal,
} from '../apps/web/src/components/od/VersionTreeModal.tsx';

const MANAGED_ENV_KEYS = [
  'HIDESIGN_DATA_DIR',
  'HIDESIGN_AUTH_MODE',
  'HIDESIGN_REQUIRE_AUTH',
  'HIDESIGN_ACCESS_PASSWORD',
  'HIDESIGN_ALLOW_SIGNUP',
  'HIDESIGN_INVITE_CODE',
  'HIDESIGN_SHARED_WORKSPACE',
  'HIDESIGN_TRUST_PROXY_USER_HEADER',
  'HIDESIGN_TRUST_PROXY_NAME_HEADER',
  'HIDESIGN_TRUST_PROXY_EMAIL_HEADER',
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
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-ver-acct-'));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetRateLimitStoreForTests();
  clearRevokedSessionsForTests();
  resetAgentRunManagerForTests();
  try {
    return await fn(tmpDir);
  } finally {
    resetRateLimitStoreForTests();
    clearRevokedSessionsForTests();
    resetAgentRunManagerForTests();
    for (const key of MANAGED_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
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
      }),
    })
  );
  const json = (await res.json()) as { user: AuthUser };
  return { user: json.user, cookie: extractSessionCookie(res), res };
}

function makeVersion(
  overrides: Partial<ArtifactVersionRecord> & { id: string }
): ArtifactVersionRecord {
  return {
    projectId: 'proj-acct-ver',
    parentVersionId: null,
    branchName: 'main',
    stage: 'prototype',
    kind: 'prototype_html',
    filePath: 'index.html',
    label: `快照 ${overrides.id}`,
    content: `<!doctype html><html><head><title>首页</title></head><body><h1>${overrides.id}</h1></body></html>`,
    createdAt: '2026-12-01T01:00:00.000Z',
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: 'proj-acct-ver',
    workspaceId: 'ws-team',
    name: '多账号版本测试项目',
    slug: 'acct-ver-test',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    shareSlug: 'acct-ver-high-entropy-share-slug',
    shareEnabled: false,
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '验证账号体系下的版本管理完整闭环',
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: false },
      screens: [
        {
          id: 'scr-1',
          code: '01',
          title: '首页',
          route: '/index',
          filePath: 'index.html',
          purpose: '主页面',
        },
      ],
    },
    files: {
      'index.html':
        '<!doctype html><html><head><title>首页</title></head><body><h1>Live V1</h1></body></html>',
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: '2026-12-01T01:00:00.000Z',
    ...overrides,
  };
}

test('End-to-end API version attribution, anti-spoofing, immutability, RBAC, workspace isolation, duplicate, and non-accounts stripping', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '30',
    },
    async () => {
      const owner = await registerViaApi({
        name: 'Alice Owner',
        email: 'alice@ver.test',
        password: 'Password123!',
      });
      const editor = await registerViaApi({
        name: 'Bob Editor',
        email: 'bob@ver.test',
        password: 'Password123!',
      });
      const viewer = await registerViaApi({
        name: 'Carol Viewer',
        email: 'carol@ver.test',
        password: 'Password123!',
      });
      const outsider = await registerViaApi({
        name: 'Dave Outsider',
        email: 'dave@ver.test',
        password: 'Password123!',
      });
      const wsId = owner.user.workspaceId;

      // Owner adds editor & viewer to team workspace and switches them in
      for (const [email, role, cookie] of [
        ['bob@ver.test', 'editor', editor.cookie],
        ['carol@ver.test', 'viewer', viewer.cookie],
      ] as const) {
        const addRes = await membersPost(
          new Request(`http://localhost:3000/api/workspaces/${wsId}/members`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
            body: JSON.stringify({ email, role }),
          }),
          { params: Promise.resolve({ id: wsId }) }
        );
        assert.equal(addRes.status, 201);
        const swRes = await workspaceSwitchPost(
          new Request(`http://localhost:3000/api/workspaces/${wsId}/switch`, {
            method: 'POST',
            headers: { cookie },
          }),
          { params: Promise.resolve({ id: wsId }) }
        );
        assert.equal(swRes.status, 200);
      }

      // Owner creates project
      const createProjRes = await projectsPost(
        new Request('http://localhost:3000/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ name: '协同版本项目', brief: '版本溯源与权限验证' }),
        })
      );
      assert.equal(createProjRes.status, 201);
      const baseProj = ((await createProjRes.json()) as { project: ProjectRecord }).project;

      // 1. Owner creates v1 while attempting to spoof createdBy* and projectId -> server overrides authoritatively!
      const htmlV1 = '<!doctype html><html><head><title>首页</title></head><body><h1>V1</h1></body></html>';
      const v1Draft: ArtifactVersionRecord = {
        id: 'ver-owner-1',
        projectId: 'proj-forged-other',
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: '首版设计稿',
        content: htmlV1,
        createdAt: '2026-12-01T01:00:00.000Z',
        createdByUserId: 'usr-fake-spoof',
        createdByName: '伪造用户',
        createdByRole: 'viewer',
      };
      const ownerPatch = computeProjectPatch(baseProj, {
        ...baseProj,
        files: { 'index.html': htmlV1 },
        versions: [v1Draft],
        activeVersionByKey: { 'index.html': 'ver-owner-1' },
      });
      const put1 = await projectPut(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify(ownerPatch),
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      assert.equal(put1.status, 200);
      const afterV1 = ((await put1.json()) as { project: ProjectRecord }).project;
      assert.equal(afterV1.versions.length, 1);
      assert.equal(afterV1.versions[0].projectId, baseProj.id);
      assert.equal(afterV1.versions[0].createdByUserId, owner.user.id);
      assert.equal(afterV1.versions[0].createdByName, 'Alice Owner');
      assert.equal(afterV1.versions[0].createdByRole, 'owner');
      // Transient patch fields must never leak
      assert.equal('addedVersionIds' in afterV1, false);
      assert.equal('updatedVersionIds' in afterV1, false);
      assert.equal('knownVersionIds' in afterV1, false);
      assert.equal('changedActiveVersionKeys' in afterV1, false);
      assert.equal('backupServerBeforeOverwrite' in afterV1, false);
      assert.equal('restoredFilePaths' in afterV1, false);

      // 2. Editor creates v2 (attempting to impersonate Owner) AND updates v1 metadata while attempting to tamper v1 content/creator!
      const htmlV2 = '<!doctype html><html><head><title>首页</title></head><body><h1>V2 by Bob</h1></body></html>';
      const v2Draft: ArtifactVersionRecord = {
        id: 'ver-editor-2',
        projectId: baseProj.id,
        parentVersionId: 'ver-owner-1',
        branchName: '方案-2',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: 'Bob 改版',
        content: htmlV2,
        createdAt: '2026-12-01T01:05:00.000Z',
        createdByUserId: owner.user.id,
        createdByName: 'Alice Owner',
        createdByRole: 'owner',
      };
      const tamperedV1: ArtifactVersionRecord = {
        ...afterV1.versions[0],
        label: '首版里程碑',
        pinned: true,
        note: '团队评审基线',
        content: '<html>HACKED CONTENT</html>',
        createdAt: '1999-01-01T00:00:00.000Z',
        createdByUserId: editor.user.id,
        createdByName: 'Bob Editor',
        createdByRole: 'editor',
      };
      const editorPatch = computeProjectPatch(afterV1, {
        ...afterV1,
        files: { 'index.html': htmlV2 },
        versions: [tamperedV1, v2Draft],
        activeVersionByKey: { 'index.html': 'ver-editor-2' },
      });
      const put2 = await projectPut(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: editor.cookie },
          body: JSON.stringify(editorPatch),
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      assert.equal(put2.status, 200);
      const afterV2 = ((await put2.json()) as { project: ProjectRecord }).project;
      const savedV1 = afterV2.versions.find((v) => v.id === 'ver-owner-1')!;
      const savedV2 = afterV2.versions.find((v) => v.id === 'ver-editor-2')!;
      // Mutable metadata updated, immutable fields & original creator strictly protected!
      assert.equal(savedV1.label, '首版里程碑');
      assert.equal(savedV1.pinned, true);
      assert.equal(savedV1.note, '团队评审基线');
      assert.equal(savedV1.content, htmlV1, 'existing version content must be immutable');
      assert.equal(savedV1.createdAt, '2026-12-01T01:00:00.000Z');
      assert.equal(savedV1.createdByUserId, owner.user.id, 'existing version creator ID must be immutable');
      assert.equal(savedV1.createdByName, 'Alice Owner', 'existing version creator name must be immutable');
      assert.equal(savedV1.createdByRole, 'owner');
      // New version v2 authoritatively stamped as Bob Editor
      assert.equal(savedV2.createdByUserId, editor.user.id);
      assert.equal(savedV2.createdByName, 'Bob Editor');
      assert.equal(savedV2.createdByRole, 'editor');

      // 3. Viewer CAN read versions via GET (200), CANNOT mutate/create/delete/restore versions via PUT (403)!
      const viewerGetRes = await projectGet(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          headers: { cookie: viewer.cookie },
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      assert.equal(viewerGetRes.status, 200);
      const viewerProj = ((await viewerGetRes.json()) as { project: ProjectRecord }).project;
      assert.equal(viewerProj.versions.length, 2);

      for (const forbiddenPayload of [
        { versions: [...afterV2.versions, makeVersion({ id: 'ver-viewer-bad', projectId: baseProj.id })] },
        { deletedVersionIds: ['ver-editor-2'] },
        { files: { 'index.html': htmlV1 }, activeVersionByKey: { 'index.html': 'ver-owner-1' }, backupServerBeforeOverwrite: true },
      ]) {
        const res = await projectPut(
          new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', cookie: viewer.cookie },
            body: JSON.stringify(forbiddenPayload),
          }),
          { params: Promise.resolve({ id: baseProj.id }) }
        );
        assert.equal(res.status, 403, 'viewer must be forbidden from all version mutations');
      }

      // 4. Cross-workspace isolation: outsider & owner switched to another workspace get 404 on GET & PUT
      const outsiderPut = await projectPut(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: outsider.cookie },
          body: JSON.stringify({ deletedVersionIds: ['ver-owner-1'] }),
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      assert.equal(outsiderPut.status, 404);

      const secondWsRes = await workspacesPost(
        new Request('http://localhost:3000/api/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ name: '第二空间', switchToNew: true }),
        })
      );
      assert.equal(secondWsRes.status, 201);
      const crossWsPut = await projectPut(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ deletedVersionIds: ['ver-owner-1'] }),
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      assert.equal(crossWsPut.status, 404, 'active workspace scoping must block cross-workspace version mutations');

      // Switch owner back to wsId and verify duplicateProject preserves version attribution & re-binds projectId
      await workspaceSwitchPost(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/switch`, {
          method: 'POST',
          headers: { cookie: owner.cookie },
        }),
        { params: Promise.resolve({ id: wsId }) }
      );
      const dupRes = await projectActionPost(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ action: 'duplicate' }),
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      assert.equal(dupRes.status, 201);
      const dupProj = ((await dupRes.json()) as { project: ProjectRecord }).project;
      assert.equal(dupProj.versions.length, 2);
      assert.equal(dupProj.versions[0].projectId, dupProj.id);
      assert.equal(dupProj.versions[0].createdByName, 'Alice Owner');
      assert.equal(dupProj.versions[1].createdByName, 'Bob Editor');

      // 5. Public share privacy: enable sharing and post a member comment, then verify public GET strips internal user IDs/creator info/notes!
      await commentsPost(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}/comments`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ body: '请评审首版视觉' }),
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      const shareEnableRes = await projectActionPost(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ action: 'update-share', shareEnabled: true }),
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      assert.equal(shareEnableRes.status, 200);
      const sharedProj = ((await shareEnableRes.json()) as { project: ProjectRecord }).project;

      const pubRes = await shareGet(
        new Request(`http://localhost:3000/api/share/${sharedProj.shareSlug}`),
        { params: Promise.resolve({ slug: sharedProj.shareSlug }) }
      );
      assert.equal(pubRes.status, 200);
      const pubProject = ((await pubRes.json()) as { project: ProjectRecord }).project;
      assert.equal(pubProject.versions.length, 2, 'versions.length preserved for comment anchoring');
      for (const pv of pubProject.versions) {
        assert.equal(pv.content, '');
        assert.equal('createdByUserId' in pv, false);
        assert.equal('createdByName' in pv, false);
        assert.equal('createdByRole' in pv, false);
        assert.equal('note' in pv, false);
        assert.equal('groupLabel' in pv, false);
      }
      assert.equal(
        pubProject.comments.length,
        0,
        'internal team comments are isolated from public share by default'
      );

      const exposeShareRes = await projectActionPost(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({
            action: 'update-share',
            shareEnabled: true,
            exposeInternalComments: true,
          }),
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      assert.equal(exposeShareRes.status, 200);
      const pubExposedRes = await shareGet(
        new Request(`http://localhost:3000/api/share/${sharedProj.shareSlug}`),
        { params: Promise.resolve({ slug: sharedProj.shareSlug }) }
      );
      assert.equal(pubExposedRes.status, 200);
      const pubExposedProject = ((await pubExposedRes.json()) as { project: ProjectRecord })
        .project;
      assert.equal(pubExposedProject.comments.length, 1);
      assert.equal(pubExposedProject.comments[0].author, 'Alice Owner');
      assert.equal('authorUserId' in pubExposedProject.comments[0], false);
    }
  );

  // 6. Mode `none`: untrusted client-supplied createdBy* on new versions is stripped by server
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const createRes = await projectsPost(
      new Request('http://localhost:3000/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '本地项目', brief: '测试非账号模式剥离' }),
      })
    );
    assert.equal(createRes.status, 201);
    const localProj = ((await createRes.json()) as { project: ProjectRecord }).project;
    const spoofed = makeVersion({
      id: 'ver-local-1',
      projectId: localProj.id,
      createdByUserId: 'usr-forged',
      createdByName: '伪造管理员',
      createdByRole: 'owner',
    });
    const patch = computeProjectPatch(localProj, { ...localProj, versions: [spoofed] });
    const putRes = await projectPut(
      new Request(`http://localhost:3000/api/projects/${localProj.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }),
      { params: Promise.resolve({ id: localProj.id }) }
    );
    assert.equal(putRes.status, 200);
    const saved = ((await putRes.json()) as { project: ProjectRecord }).project;
    assert.equal(saved.versions.length, 1);
    assert.equal(saved.versions[0].createdByUserId, undefined);
    assert.equal(saved.versions[0].createdByName, undefined);
    assert.equal(saved.versions[0].createdByRole, undefined);
  });
});

test('Multi-user concurrency: delta patches prevent metadata clobbering, deleted-version resurrection, lost teammate screens, and unarchived restore overwrites', () => {
  const htmlV1 = '<!doctype html><html><head><title>首页</title></head><body><h1>V1</h1></body></html>';
  const htmlV2 = '<!doctype html><html><head><title>首页</title></head><body><h1>V2</h1></body></html>';
  const htmlV3 = '<!doctype html><html><head><title>首页</title></head><body><h1>V3</h1></body></html>';
  const htmlBobUnsaved =
    '<!doctype html><html><head><title>首页</title></head><body><h1>Bob Unsaved Edit</h1></body></html>';
  const htmlPricing =
    '<!doctype html><html><head><title>定价页</title></head><body><h1>Pricing</h1></body></html>';

  const v1 = makeVersion({
    id: 'v1',
    label: '首版',
    content: htmlV1,
    createdByUserId: 'u-alice',
    createdByName: 'Alice',
    createdByRole: 'owner',
  });
  const v2 = makeVersion({
    id: 'v2',
    parentVersionId: 'v1',
    label: '次版',
    content: htmlV2,
    createdByUserId: 'u-bob',
    createdByName: 'Bob',
    createdByRole: 'editor',
  });
  const base = makeProject({
    files: { 'index.html': htmlV2 },
    versions: [v1, v2],
    activeVersionByKey: { 'index.html': 'v2' },
  });

  // 1. Concurrent metadata edit on v2 (Bob) + new version v3 & v1 rename (Alice with stale base)
  const bobEditedServer: ProjectRecord = {
    ...base,
    versions: [
      v1,
      { ...v2, label: 'Bob 评审定稿', pinned: true, note: '客户已确认' },
    ],
  };
  const v3 = makeVersion({
    id: 'v3',
    parentVersionId: 'v2',
    label: 'Alice 新增快照',
    content: htmlV3,
  });
  const aliceNext: ProjectRecord = {
    ...base,
    versions: [
      { ...v1, label: 'Alice 首版改名' },
      v2, // stale untouched copy in Alice's client state!
      v3,
    ],
    activeVersionByKey: { 'index.html': 'v3' },
  };
  const alicePatch = JSON.parse(JSON.stringify(computeProjectPatch(base, aliceNext)));
  // Delta patch transmits ONLY updated v1 + added v3, NOT untouched v2!
  assert.deepEqual(
    (alicePatch.versions as ArtifactVersionRecord[]).map((v) => v.id),
    ['v1', 'v3']
  );
  const aliceActor: VersionActorInfo = { userId: 'u-alice', userName: 'Alice', role: 'owner' };
  const afterConcurrentMeta = applyProjectPatch(bobEditedServer, alicePatch, { actor: aliceActor });
  assert.deepEqual(
    afterConcurrentMeta.versions.map((v) => v.id),
    ['v1', 'v2', 'v3']
  );
  assert.equal(afterConcurrentMeta.versions[0].label, 'Alice 首版改名');
  assert.equal(
    afterConcurrentMeta.versions[1].label,
    'Bob 评审定稿',
    'Alice stale patch must NEVER overwrite Bob concurrent rename on v2'
  );
  assert.equal(afterConcurrentMeta.versions[1].pinned, true);
  assert.equal(afterConcurrentMeta.versions[1].note, '客户已确认');
  assert.equal(afterConcurrentMeta.versions[2].createdByUserId, 'u-alice');

  // 2. Concurrent delete of v2 (Bob) + Alice creating v3 parented to v2 & renaming v2 -> NEVER resurrects v2, reparents v3 to v1!
  const bobDeletedV2 = removeVersionWithReparent(base, 'v2');
  const serverAfterBobDelete: ProjectRecord = {
    ...base,
    versions: bobDeletedV2.versions,
    activeVersionByKey: bobDeletedV2.activeVersionByKey,
  };
  const aliceCreateChildAndEditDeleted: ProjectRecord = {
    ...base,
    versions: [
      v1,
      { ...v2, label: 'Alice 误改已删节点' },
      makeVersion({ id: 'v3-child', parentVersionId: 'v2', label: '基于 v2 的新快照', content: htmlV3 }),
    ],
    activeVersionByKey: { 'index.html': 'v3-child' },
  };
  const aliceChildPatch = JSON.parse(
    JSON.stringify(computeProjectPatch(base, aliceCreateChildAndEditDeleted))
  );
  const afterDeleteRace = applyProjectPatch(serverAfterBobDelete, aliceChildPatch, {
    actor: aliceActor,
  });
  assert.deepEqual(
    afterDeleteRace.versions.map((v) => v.id),
    ['v1', 'v3-child'],
    'deleted v2 must NEVER be resurrected by another teammate stale PUT'
  );
  assert.equal(
    afterDeleteRace.versions[1].parentVersionId,
    'v1',
    'v3-child parented to concurrently deleted v2 must reparent cleanly to surviving v1'
  );

  // 3. Concurrent restore safety: Bob added pricing.html + sketch v-sk-1 + unsaved edit on index.html;
  //    Alice (stale base!) restores index.html -> v1 with backupServerBeforeOverwrite + restoredFilePaths!
  const vSk1 = makeVersion({
    id: 'v-sk-1',
    stage: 'sketch',
    kind: 'excalidraw_scene',
    branchName: 'sketch',
    filePath: 'sketch.excalidraw.json',
    label: 'Bob 草图',
    content: JSON.stringify({ elements: [{ id: 'r1', type: 'rectangle', x: 0, y: 0, width: 200, height: 120 }] }),
    createdByUserId: 'u-bob',
    createdByName: 'Bob',
    createdByRole: 'editor',
  });
  const serverWithBobWork: ProjectRecord = {
    ...base,
    files: {
      'index.html': htmlBobUnsaved,
      'pricing.html': htmlPricing,
    },
    productGraph: {
      ...base.productGraph,
      screens: [
        ...base.productGraph.screens,
        {
          id: 'scr-pricing',
          code: '02',
          title: '定价页',
          route: '/pricing',
          filePath: 'pricing.html',
          purpose: '套餐对比',
        },
      ],
    },
    versions: [v1, v2, vSk1],
    activeVersionByKey: { 'index.html': 'v2', sketch: 'v-sk-1' },
  };
  // Alice (stale: only has index.html at htmlV2 == v2) restores index.html to v1 (no local backup created!)
  const aliceRestoreState: ProjectRecord = {
    ...base,
    files: { 'index.html': htmlV1 },
    activeVersionByKey: { 'index.html': 'v1' },
  };
  const aliceRestorePatch = JSON.parse(
    JSON.stringify({
      ...computeProjectPatch(base, aliceRestoreState),
      backupServerBeforeOverwrite: true,
      restoredFilePaths: ['index.html'],
    })
  );
  const afterConcurrentRestore = applyProjectPatch(serverWithBobWork, aliceRestorePatch, {
    actor: aliceActor,
  });
  assert.equal(afterConcurrentRestore.files['index.html'], htmlV1, 'index.html restored to v1');
  assert.equal(
    afterConcurrentRestore.files['pricing.html'],
    htmlPricing,
    'Bob concurrently added pricing.html must NOT be wiped by Alice restoring index.html'
  );
  assert.ok(
    afterConcurrentRestore.productGraph.screens.some((s) => s.filePath === 'pricing.html'),
    'Bob pricing.html ScreenSpec must survive'
  );
  assert.equal(
    afterConcurrentRestore.activeVersionByKey?.['index.html'],
    'v1',
    'restored artifact active head updates to v1'
  );
  assert.equal(
    afterConcurrentRestore.activeVersionByKey?.sketch,
    'v-sk-1',
    'Bob concurrent sketch active head survives Alice pure prototype restore'
  );
  const serverSafetyBackup = afterConcurrentRestore.versions.find(
    (v) => v.branchName === 'backup' && v.filePath === 'index.html' && v.content === htmlBobUnsaved
  );
  assert.ok(
    serverSafetyBackup,
    'Bob unarchived live index.html edit must be atomically backed up before Alice restore overwrites it'
  );
  assert.equal(serverSafetyBackup.createdByUserId, 'u-alice');

  // 4. Single-user restore when client already created a backup creates ZERO duplicate backups
  const singleDirty = makeProject({
    files: { 'index.html': htmlBobUnsaved },
    versions: [v1, v2],
    activeVersionByKey: { 'index.html': 'v2' },
  });
  const clientBackup = makeVersion({
    id: 'ver-bak-client',
    parentVersionId: 'v2',
    branchName: 'backup',
    label: '恢复历史版本前自动备份（index.html）',
    content: htmlBobUnsaved,
  });
  const singleRestored: ProjectRecord = {
    ...singleDirty,
    files: { 'index.html': htmlV1 },
    versions: [v1, v2, clientBackup],
    activeVersionByKey: { 'index.html': 'v1' },
  };
  const singlePatch = JSON.parse(
    JSON.stringify({
      ...computeProjectPatch(singleDirty, singleRestored),
      backupServerBeforeOverwrite: true,
      restoredFilePaths: ['index.html'],
    })
  );
  const afterSingleRestore = applyProjectPatch(singleDirty, singlePatch, { actor: aliceActor });
  const backupCount = afterSingleRestore.versions.filter(
    (v) => v.content === htmlBobUnsaved && v.branchName === 'backup'
  ).length;
  assert.equal(backupCount, 1, 'must NEVER create duplicate backup when client already archived live state');
});

test('Agent run (streamCloudDesignAgent + startAgentRun + mergeAgentResultIntoLatestProject) stamps authenticated actor on all AI versions and auto-backups', async () => {
  const actor: VersionActorInfo = {
    userId: 'usr-editor-bob',
    userName: 'Bob Designer',
    role: 'editor',
  };
  const startProj = makeProject({
    files: {
      'index.html':
        '<!doctype html><html><head><title>首页</title></head><body><h1>Unsaved Live</h1></body></html>',
      'temp.html':
        '<!doctype html><html><head><title>临时页</title></head><body><h1>Temp Unsaved</h1></body></html>',
    },
    productGraph: {
      ...makeProject().productGraph,
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '首页' },
        { id: 's2', code: '02', title: '临时页', route: '/temp', filePath: 'temp.html', purpose: '临时' },
      ],
    },
    versions: [],
  });

  let callNum = 0;
  const mockModel = new MockLanguageModelV1({
    doStream: async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-write',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  title: '新版首页',
                  label: 'AI 重构首页',
                  html: '<!doctype html><html><head><title>新版首页</title></head><body><main><h1>Updated Home</h1></main></body></html>',
                }),
              },
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-del',
                toolName: 'delete_html',
                args: JSON.stringify({
                  filePath: 'temp.html',
                  reason: '移除冗余页面',
                }),
              },
              { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 10, completionTokens: 20 } },
            ],
          }),
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: '已完成首页重构并清理临时页。' },
            { type: 'finish', finishReason: 'stop', usage: { promptTokens: 10, completionTokens: 10 } },
          ],
        }),
      };
    },
  });

  const liveEmittedVersions: ArtifactVersionRecord[] = [];
  const res = await streamCloudDesignAgent(
    startProj,
    {
      projectId: startProj.id,
      stage: 'prototype',
      prompt: '重构首页并删除临时页',
    },
    (ev) => {
      if (ev.type === 'project_update') {
        liveEmittedVersions.splice(0, liveEmittedVersions.length, ...ev.project.versions);
      }
    },
    undefined,
    { model: mockModel, modelLabel: 'mock-model', provider: 'openai', visionSupported: false },
    actor
  );

  // Expect: backup of index.html + AI write of index.html + backup of deleted temp.html = 3 versions, ALL stamped with Bob Designer!
  assert.equal(res.project.versions.length, 3);
  assert.equal(liveEmittedVersions.length, 3);
  for (const v of res.project.versions) {
    assert.equal(v.createdByUserId, 'usr-editor-bob');
    assert.equal(v.createdByName, 'Bob Designer');
    assert.equal(v.createdByRole, 'editor');
  }

  // Defense-in-depth: mergeAgentResultIntoLatestProject also stamps any unstamped run-created versions while preserving existing creators
  const existingWithAlice = makeProject({
    versions: [
      makeVersion({
        id: 'v-alice-pre',
        createdByUserId: 'usr-alice',
        createdByName: 'Alice Owner',
        createdByRole: 'owner',
      }),
    ],
  });
  const unstampedAgentRes: ProjectRecord = {
    ...existingWithAlice,
    versions: [
      ...existingWithAlice.versions,
      makeVersion({ id: 'v-agent-unstamped', parentVersionId: 'v-alice-pre', label: 'AI 产出' }),
    ],
  };
  const merged = mergeAgentResultIntoLatestProject(
    existingWithAlice,
    unstampedAgentRes,
    'prototype',
    existingWithAlice,
    { actor }
  );
  assert.equal(merged.versions[0].createdByUserId, 'usr-alice', 'existing Alice version keeps Alice');
  assert.equal(merged.versions[1].createdByUserId, 'usr-editor-bob', 'new AI version stamped with Bob');
  assert.equal(merged.versions[1].createdByName, 'Bob Designer');
  assert.equal(merged.versions[1].createdByRole, 'editor');

  // Verify startAgentRun forwards actor cleanly to executeRun (isolated journal dir so repo .hidesign-data is never touched)
  const tmpJournalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-ver-journal-'));
  let forwardedActor: VersionActorInfo | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const { run } = startAgentRun({
        project: startProj,
        request: { projectId: startProj.id, stage: 'prototype', prompt: 'test' },
        workspaceId: startProj.workspaceId,
        actor,
        journalDataRoot: tmpJournalDir,
        persistProject: async (_base, result) => result.project,
        executeRun: async (proj, _req, _emit, _sig, _override, runActor) => {
          forwardedActor = runActor;
          return {
            project: proj,
            reply: 'ok',
            agentBadge: 'test',
            actionsTaken: [],
            modelUsed: 'mock',
            mode: 'live-llm',
          };
        },
      });
      const sub = subscribeToAgentRun(run.runId, startProj.workspaceId, (ev) => {
        if (ev.type === 'done') {
          sub?.unsubscribe();
          resolve();
        }
      });
      if (sub?.snapshot.status === 'completed') {
        sub.unsubscribe();
        resolve();
      }
      setTimeout(() => reject(new Error('startAgentRun timed out')), 2000);
    });
  } finally {
    await fs.rm(tmpJournalDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }
  assert.deepEqual(forwardedActor, actor);
});

test('buildVersionTreeGraph author aggregation (profile rename), filterAuthor, search, and cross-author burst separation', () => {
  const mkTs = (min: number) => `2026-12-01T01:${String(min).padStart(2, '0')}:00.000Z`;
  const versions: ArtifactVersionRecord[] = [
    makeVersion({
      id: 'v1',
      parentVersionId: null,
      label: '初始化',
      createdAt: mkTs(0),
      createdByUserId: 'u-alice',
      createdByName: 'Alice',
      createdByRole: 'owner',
    }),
    // Consecutive rapid edits within 1 min — alternating Alice & Bob must NOT collapse into 1 burst!
    makeVersion({
      id: 'v2',
      parentVersionId: 'v1',
      label: '微调 A1',
      createdAt: mkTs(1),
      createdByUserId: 'u-alice',
      createdByName: 'Alice',
    }),
    makeVersion({
      id: 'v3',
      parentVersionId: 'v2',
      label: '微调 B1',
      createdAt: mkTs(2),
      createdByUserId: 'u-bob',
      createdByName: 'Bob',
    }),
    makeVersion({
      id: 'v4',
      parentVersionId: 'v3',
      label: '微调 B2',
      createdAt: mkTs(3),
      createdByUserId: 'u-bob',
      createdByName: 'Bob',
    }),
    makeVersion({
      id: 'v5',
      parentVersionId: 'v4',
      label: '微调 B3',
      createdAt: mkTs(4),
      createdByUserId: 'u-bob',
      createdByName: 'Bob',
    }),
    // Alice renamed display name to "Alice Chen" -> same userId groups under latest name!
    makeVersion({
      id: 'v6',
      parentVersionId: 'v5',
      label: '终版确认',
      createdAt: mkTs(10),
      createdByUserId: 'u-alice',
      createdByName: 'Alice Chen',
      createdByRole: 'owner',
    }),
  ];

  const all = buildVersionTreeGraph(versions, { collapseMicroEdits: true });
  assert.equal(all.authors.length, 2, 'Alice (renamed) + Bob = 2 distinct authors');
  const aliceOpt = all.authors.find((a) => a.userId === 'u-alice')!;
  const bobOpt = all.authors.find((a) => a.userId === 'u-bob')!;
  assert.equal(aliceOpt.name, 'Alice Chen', 'uses latest display name after profile rename');
  assert.equal(aliceOpt.count, 3);
  assert.equal(bobOpt.name, 'Bob');
  assert.equal(bobOpt.count, 3);

  // Bob's 3 consecutive rapid micro-edits (v3/v4/v5) collapse into 1 burst, while Alice's v2 stays separate!
  const burstRows = all.rows.filter((r) => r.kind === 'burst');
  assert.equal(burstRows.length, 1);
  assert.deepEqual(
    burstRows[0].versions.map((v) => v.id),
    ['v5', 'v4', 'v3'],
    'only same-author consecutive rapid edits collapse; cross-author v2 (Alice) is never merged with Bob'
  );

  // Filter by Alice matches ALL 3 of Alice's versions across old & new names
  const onlyAlice = buildVersionTreeGraph(versions, {
    filterAuthor: getVersionAuthorKey(versions[0])!,
  });
  assert.equal(onlyAlice.filteredCount, 3);
  assert.equal(
    onlyAlice.rows.every((r) => r.kind === 'version' && r.meta.version.createdByUserId === 'u-alice'),
    true
  );

  // Search by author name matches Bob's versions
  const searchBob = buildVersionTreeGraph(versions, { searchQuery: 'bob' });
  assert.equal(searchBob.filteredCount, 3);

  // resolveEffectiveVersionFilters synchronously resets stale filterAuthor when filtered author disappears
  const onlyBobVersions = versions.filter((v) => v.createdByUserId === 'u-bob');
  const effStale = resolveEffectiveVersionFilters(onlyBobVersions, {
    filterStage: 'all',
    filterFilePath: 'all',
    filterBranch: 'all',
    filterAuthor: 'uid:u-alice',
    onlyPinned: false,
    hideBackups: false,
    collapseMicroEdits: false,
  });
  assert.equal(effStale.hasStaleAuthor, true);
  assert.equal(effStale.filterAuthor, 'all');

  const nextAfterAuthorAction = resolveNextVersionFilters(
    versions,
    {
      filterStage: 'all',
      filterFilePath: 'all',
      filterBranch: 'all',
      filterAuthor: 'all',
      onlyPinned: false,
      hideBackups: false,
      collapseMicroEdits: false,
    },
    { type: 'author', author: 'uid:u-bob' }
  );
  assert.equal(nextAfterAuthorAction.filterAuthor, 'uid:u-bob');
});

test('VersionTreeModal SSR contracts for Viewer read-only, multi-member accounts mode, single-user cleanliness, and OpenDesignApp safety guards', async () => {
  const htmlLive = '<!doctype html><html><head><title>首页</title></head><body><h1>Live</h1></body></html>';
  const htmlDeleted = '<!doctype html><html><head><title>活动页</title></head><body><h1>Removed</h1></body></html>';

  const multiAuthorVersions: ArtifactVersionRecord[] = [
    makeVersion({
      id: 'va1',
      filePath: 'index.html',
      label: 'Alice 首版',
      content: '<!doctype html><html><body><h1>Old</h1></body></html>',
      createdByUserId: 'u-alice',
      createdByName: 'Alice',
      createdByRole: 'owner',
    }),
    makeVersion({
      id: 'vb1',
      parentVersionId: 'va1',
      filePath: 'promo.html',
      label: 'Bob 活动页',
      content: htmlDeleted,
      createdByUserId: 'u-bob',
      createdByName: 'Bob',
      createdByRole: 'editor',
    }),
  ];

  const baseModalProps = {
    open: true,
    projectName: '协同版本工作台',
    versions: multiAuthorVersions,
    currentFiles: { 'index.html': htmlLive },
    currentSketchJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    activeStage: 'prototype' as const,
    activeScreenFilePath: 'index.html',
    activeVersionByKey: { 'index.html': 'va1' },
    tokensCss: ':root { --accent: #181715; }',
    tweaks: { densityScale: 1, fontMood: 'design-system' as const, darkMode: false },
    onClose: () => {},
    onRestore: () => {},
    onRestoreGroup: () => {},
    onFork: () => {},
    onCreateSnapshot: () => {},
    onUpdateVersion: () => {},
    onDeleteVersion: () => {},
    onRefreshVersions: () => {},
  };

  // 1. Viewer read-only SSR contract: badge shown, all write actions hidden, refresh + author filter + compare preserved, no broken restore copy!
  const viewerHtml = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      ...baseModalProps,
      canWriteProject: false,
      currentUserId: 'u-carol',
      authMode: 'accounts',
    })
  );
  assert.ok(viewerHtml.includes('data-versions-readonly-badge="true"'));
  assert.ok(viewerHtml.includes('只读对比'));
  assert.ok(viewerHtml.includes('data-versions-refresh-btn="true"'));
  assert.ok(viewerHtml.includes('aria-label="按作者筛选"'));
  assert.ok(viewerHtml.includes('全部成员 (2)'));
  assert.ok(viewerHtml.includes('data-version-author="Alice"'));
  assert.ok(viewerHtml.includes('data-version-author="Bob"'));
  assert.equal(viewerHtml.includes('保存当前快照'), false);
  assert.equal(viewerHtml.includes('立即留档'), false);
  assert.equal(viewerHtml.includes('拉出分支'), false);
  assert.equal(viewerHtml.includes('派生新方案'), false);
  assert.equal(viewerHtml.includes('data-version-more-trigger="true"'), false);
  assert.equal(viewerHtml.includes('恢复此版本'), false);
  assert.equal(viewerHtml.includes('恢复到此版本'), false);
  assert.equal(viewerHtml.includes('找回此页面'), false);
  assert.equal(viewerHtml.includes('点击右上角「找回此页面」'), false);
  assert.equal(viewerHtml.includes('重命名快照'), false);
  assert.equal(viewerHtml.includes('删除此快照'), false);

  // 2. Editor multi-member accounts SSR contract: shows write controls, `⋯` more menu trigger, primary restore CTA, author chip with (我), author dropdown
  const editorHtml = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      ...baseModalProps,
      canWriteProject: true,
      currentUserId: 'u-alice',
      authMode: 'accounts',
    })
  );
  assert.equal(editorHtml.includes('data-versions-readonly-badge="true"'), false);
  assert.ok(editorHtml.includes('保存当前快照'));
  assert.ok(editorHtml.includes('data-version-more-trigger="true"'));
  assert.ok(editorHtml.includes('aria-label="更多快照操作"'));
  assert.ok(editorHtml.includes('恢复到此版本'));
  assert.ok(editorHtml.includes('aria-label="按作者筛选"'));
  assert.ok(editorHtml.includes('Alice (我) (1)'));
  assert.ok(editorHtml.includes('data-version-author="Alice"'));
  assert.ok(editorHtml.includes('data-selected-version-author="'));

  // 3. Single-user / unattributed local mode stays 100% uncluttered (no author filter, no author badges, no readonly badge)
  const localUnattributed = [
    makeVersion({ id: 'v-loc-1', filePath: 'index.html', label: '本地版本', content: htmlLive }),
  ];
  const localHtml = renderToStaticMarkup(
    React.createElement(VersionTreeModal, {
      ...baseModalProps,
      versions: localUnattributed,
      canWriteProject: true,
      authMode: 'none',
      onRefreshVersions: undefined,
    })
  );
  assert.equal(localHtml.includes('aria-label="按作者筛选"'), false);
  assert.equal(localHtml.includes('data-version-author='), false);
  assert.equal(localHtml.includes('data-versions-readonly-badge="true"'), false);
  assert.equal(localHtml.includes('data-versions-refresh-btn="true"'), false);

  // 4. OpenDesignApp static contracts: version refresh on open, 403 role resync, optimistic actor & fork creator stripping, server safety backups
  const appSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );
  assert.match(appSrc, /onRefreshVersions=\{\(\) => refreshActiveProject\(activeProject\.id, \{ notifyResult: true \}\)\}/);
  assert.match(appSrc, /backupServerBeforeOverwrite:\s*true/);
  assert.match(appSrc, /restoredFilePaths:\s*\[ver\.filePath\]/);
  assert.match(appSrc, /createdByUserId:\s*_omittedParentCreatorId/);
  assert.match(appSrc, /if \(res\.status === 403\)[\s\S]{0,400}\/api\/auth\/me/);
  assert.match(appSrc, /if \(nextOpen\) \{\s*void refreshActiveProject\(/);
  assert.equal(
    'createdByUserId' in sanitizePublicProject(makeProject({ versions: multiAuthorVersions })).versions[0],
    false
  );
});


test('Review Regression 1: Field-level version metadata diffs preserve DAG integrity and prevent delete/rename/orthogonal edit clobbering', () => {
  const htmlV1 = '<!doctype html><html><head><title>首页</title></head><body><h1>V1</h1></body></html>';
  const htmlV2 = '<!doctype html><html><head><title>首页</title></head><body><h1>V2</h1></body></html>';
  const htmlV3 = '<!doctype html><html><head><title>首页</title></head><body><h1>V3</h1></body></html>';
  const htmlDetail = '<!doctype html><html><head><title>详情页</title></head><body><h1>Detail</h1></body></html>';

  const v1 = makeVersion({ id: 'v1', parentVersionId: null, label: '首版', content: htmlV1 });
  const v2 = makeVersion({ id: 'v2', parentVersionId: 'v1', label: '次版', content: htmlV2 });
  const v3 = makeVersion({ id: 'v3', parentVersionId: 'v2', label: '三版草稿', content: htmlV3 });
  const base = makeProject({
    files: { 'index.html': htmlV3 },
    versions: [v1, v2, v3],
    activeVersionByKey: { 'index.html': 'v3' },
  });

  // 1A. Alice deletes v2 (reparenting v3 locally) while Bob concurrently renamed, pinned, and annotated v3
  const bobEditedV3Server: ProjectRecord = {
    ...base,
    versions: [
      v1,
      v2,
      { ...v3, label: 'Bob 评审定稿', pinned: true, note: '客户确认通过' },
    ],
  };
  const aliceRemovedV2 = removeVersionWithReparent(base, 'v2');
  const aliceDeletePatch = JSON.parse(
    JSON.stringify(
      computeProjectPatch(base, {
        ...base,
        versions: aliceRemovedV2.versions,
        activeVersionByKey: aliceRemovedV2.activeVersionByKey,
      })
    )
  );
  // Deleting v2 must NOT mark v3 as metadata-updated just because parentVersionId reparented locally
  assert.deepEqual(aliceDeletePatch.updatedVersionIds, []);
  const afterDeleteRace = applyProjectPatch(bobEditedV3Server, aliceDeletePatch);
  assert.deepEqual(afterDeleteRace.versions.map((v) => v.id), ['v1', 'v3']);
  const survivedV3 = afterDeleteRace.versions.find((v) => v.id === 'v3')!;
  assert.equal(survivedV3.parentVersionId, 'v1', 'v3 must reparent to v1 on server');
  assert.equal(survivedV3.label, 'Bob 评审定稿', 'Bob concurrent rename on v3 must survive Alice deleting v2');
  assert.equal(survivedV3.pinned, true, 'Bob concurrent pin on v3 must survive Alice deleting v2');
  assert.equal(survivedV3.note, '客户确认通过', 'Bob concurrent note on v3 must survive Alice deleting v2');

  // 1B. Bob deletes v2 (reparenting v3 -> v1 on server), then Alice (stale base where v3.parent='v2') renames v3
  const bobDeletedV2 = removeVersionWithReparent(base, 'v2');
  const serverAfterBobDelete: ProjectRecord = {
    ...base,
    versions: bobDeletedV2.versions,
    activeVersionByKey: bobDeletedV2.activeVersionByKey,
  };
  const aliceRenameV3Patch = JSON.parse(
    JSON.stringify(
      computeProjectPatch(base, {
        ...base,
        versions: [v1, v2, { ...v3, label: 'Alice 改名三版' }],
      })
    )
  );
  const afterRenamePostDelete = applyProjectPatch(serverAfterBobDelete, aliceRenameV3Patch);
  const v3PostRename = afterRenamePostDelete.versions.find((v) => v.id === 'v3')!;
  assert.equal(v3PostRename.label, 'Alice 改名三版');
  assert.equal(
    v3PostRename.parentVersionId,
    'v1',
    'stale metadata update must NEVER overwrite reparented parentVersionId back to deleted v2'
  );

  // 1C. Orthogonal same-version metadata edits: Bob pins + adds note; Alice (stale base) only edits label
  const serverBobPinnedV1: ProjectRecord = {
    ...base,
    versions: [{ ...v1, pinned: true, note: 'QA 已验收' }, v2, v3],
  };
  const aliceLabelOnlyPatch = JSON.parse(
    JSON.stringify(
      computeProjectPatch(base, {
        ...base,
        versions: [{ ...v1, label: '首版（定稿标题）' }, v2, v3],
      })
    )
  );
  const afterOrthogonal = applyProjectPatch(serverBobPinnedV1, aliceLabelOnlyPatch);
  const mergedV1 = afterOrthogonal.versions.find((v) => v.id === 'v1')!;
  assert.equal(mergedV1.label, '首版（定稿标题）');
  assert.equal(mergedV1.pinned, true, 'orthogonal label edit must preserve teammate pinned flag');
  assert.equal(mergedV1.note, 'QA 已验收', 'orthogonal label edit must preserve teammate note');

  // 1D. Screen rename detail.html -> item.html preserves Bob's concurrent metadata edits & migrates Bob's concurrent new version on detail.html
  const vDetail1 = makeVersion({
    id: 'vd1',
    filePath: 'detail.html',
    label: '详情初版',
    content: htmlDetail,
  });
  const renameBase = makeProject({
    files: { 'index.html': htmlV1, 'detail.html': htmlDetail },
    productGraph: {
      ...base.productGraph,
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '首页' },
        { id: 's2', code: '02', title: '详情页', route: '/detail', filePath: 'detail.html', purpose: '详情' },
      ],
    },
    versions: [v1, vDetail1],
    activeVersionByKey: { 'index.html': 'v1', 'detail.html': 'vd1' },
  });
  const vDetailBob = makeVersion({
    id: 'vd-bob',
    parentVersionId: 'vd1',
    filePath: 'detail.html',
    label: 'Bob 并发详情更新',
    content: htmlDetail.replace('Detail', 'Detail V2'),
    createdByUserId: 'u-bob',
    createdByName: 'Bob',
    createdByRole: 'editor',
  });
  const serverBeforeRename: ProjectRecord = {
    ...renameBase,
    versions: [
      v1,
      { ...vDetail1, pinned: true, note: 'Bob 标星详情' },
      vDetailBob,
    ],
    activeVersionByKey: { 'index.html': 'v1', 'detail.html': 'vd-bob' },
  };
  const aliceRenamed = rewriteScreenReferencesInProject(renameBase, 'detail.html', {
    newFilePath: 'item.html',
    newTitle: '条目详情',
  });
  assert.equal(aliceRenamed.changed, true);
  const renamePatch = JSON.parse(JSON.stringify(computeProjectPatch(renameBase, aliceRenamed.project)));
  const afterScreenRename = applyProjectPatch(serverBeforeRename, renamePatch);
  assert.equal('detail.html' in afterScreenRename.files, false);
  assert.equal('item.html' in afterScreenRename.files, true);
  const vd1After = afterScreenRename.versions.find((v) => v.id === 'vd1')!;
  const vdBobAfter = afterScreenRename.versions.find((v) => v.id === 'vd-bob')!;
  assert.equal(vd1After.filePath, 'item.html');
  assert.equal(vd1After.pinned, true, 'screen rename must NOT wipe Bob concurrent pinned flag on version');
  assert.equal(vd1After.note, 'Bob 标星详情', 'screen rename must NOT wipe Bob concurrent note on version');
  assert.equal(vdBobAfter.filePath, 'item.html', 'Bob concurrent version on detail.html must migrate to item.html');
  assert.equal(
    afterScreenRename.activeVersionByKey?.['item.html'],
    'vd-bob',
    'Bob newer concurrent head must migrate cleanly to item.html'
  );
  assert.equal(afterScreenRename.activeVersionByKey?.['detail.html'], undefined);
});

test('Review Regression 2: Delta file patching, branch-switch force restore, concurrent delete backup, and concurrent Agent overwrite backup', () => {
  const htmlIndexV1 = '<!doctype html><html><head><title>首页</title></head><body><h1>Index V1</h1></body></html>';
  const htmlIndexEdited = '<!doctype html><html><head><title>首页</title></head><body><h1>Index Alice Edit</h1></body></html>';
  const htmlIndexBob = '<!doctype html><html><head><title>首页</title></head><body><h1>Index Bob Unsaved</h1></body></html>';
  const htmlOldV1 = '<!doctype html><html><head><title>旧页</title></head><body><h1>Old V1</h1></body></html>';
  const htmlOldBobUnsaved = '<!doctype html><html><head><title>旧页</title></head><body><h1>Old Bob Unsaved</h1></body></html>';
  const htmlPricing = '<!doctype html><html><head><title>定价页</title></head><body><h1>Pricing</h1></body></html>';
  const htmlAbout = '<!doctype html><html><head><title>关于</title></head><body><h1>About</h1></body></html>';

  const vIdx1 = makeVersion({ id: 'v-idx-1', filePath: 'index.html', label: '首页 V1', content: htmlIndexV1 });
  const vIdxAlt = makeVersion({
    id: 'v-idx-alt',
    parentVersionId: 'v-idx-1',
    branchName: '方案-2',
    filePath: 'index.html',
    label: '首页分支',
    content: htmlIndexV1, // same content as v-idx-1!
  });
  const vOld1 = makeVersion({ id: 'v-old-1', filePath: 'old.html', label: '旧页 V1', content: htmlOldV1 });
  const vPricing = makeVersion({
    id: 'v-pricing-1',
    filePath: 'pricing.html',
    label: 'Bob 定价页',
    content: htmlPricing,
    createdByUserId: 'u-bob',
    createdByName: 'Bob',
  });

  const base = makeProject({
    files: { 'index.html': htmlIndexV1, 'old.html': htmlOldV1 },
    productGraph: {
      ...makeProject().productGraph,
      screens: [
        { id: 's1', code: '01', title: '首页', route: '/index', filePath: 'index.html', purpose: '首页' },
        { id: 's2', code: '02', title: '旧页', route: '/old', filePath: 'old.html', purpose: '旧页' },
      ],
    },
    versions: [vIdx1, vIdxAlt, vOld1],
    activeVersionByKey: { 'index.html': 'v-idx-1', 'old.html': 'v-old-1' },
  });

  // Server has Bob's concurrently added pricing.html + Bob's unarchived edit on old.html
  const serverWithBob: ProjectRecord = {
    ...base,
    files: {
      'index.html': htmlIndexV1,
      'old.html': htmlOldBobUnsaved,
      'pricing.html': htmlPricing,
    },
    productGraph: {
      ...base.productGraph,
      screens: [
        ...base.productGraph.screens,
        { id: 's-pricing', code: '03', title: '定价页', route: '/pricing', filePath: 'pricing.html', purpose: '定价' },
      ],
    },
    versions: [vIdx1, vIdxAlt, vOld1, vPricing],
    activeVersionByKey: { 'index.html': 'v-idx-1', 'old.html': 'v-old-1', 'pricing.html': 'v-pricing-1' },
  };

  // 2A. Alice (stale base without pricing.html) edits index.html, adds about.html, and deletes old.html
  const aliceAfterDel = deleteScreenFromProject(base, 'old.html').project;
  const aliceEdited: ProjectRecord = {
    ...aliceAfterDel,
    files: { ...aliceAfterDel.files, 'index.html': htmlIndexEdited, 'about.html': htmlAbout },
    productGraph: {
      ...aliceAfterDel.productGraph,
      screens: [
        ...aliceAfterDel.productGraph.screens,
        { id: 's-about', code: '02', title: '关于', route: '/about', filePath: 'about.html', purpose: '关于' },
      ],
    },
  };
  const aliceActor: VersionActorInfo = { userId: 'u-alice', userName: 'Alice', role: 'owner' };
  const deltaPatch = JSON.parse(JSON.stringify(computeProjectPatch(base, aliceEdited)));
  const mergedFilesRes = applyProjectPatch(serverWithBob, deltaPatch, { actor: aliceActor });
  assert.equal(mergedFilesRes.files['index.html'], htmlIndexEdited);
  assert.equal(mergedFilesRes.files['about.html'], htmlAbout);
  assert.equal(
    mergedFilesRes.files['pricing.html'],
    htmlPricing,
    'Bob concurrently added pricing.html must NOT be wiped by Alice non-restore file patch'
  );
  assert.ok(
    mergedFilesRes.productGraph.screens.some((s) => s.filePath === 'pricing.html'),
    'Bob pricing.html ScreenSpec must survive'
  );
  assert.equal(
    mergedFilesRes.activeVersionByKey?.['pricing.html'],
    'v-pricing-1',
    'Bob pricing.html active head must survive'
  );
  assert.equal('old.html' in mergedFilesRes.files, false);
  assert.ok(
    mergedFilesRes.versions.some(
      (v) => v.branchName === 'backup' && v.filePath === 'old.html' && v.content === htmlOldBobUnsaved
    ),
    'Bob unarchived concurrent edit on deleted old.html must be auto-backed up before deletion'
  );

  // 2B. Branch-switch restore when local content matches target version, while server concurrently moved to htmlIndexBob
  const serverBobLive: ProjectRecord = {
    ...base,
    files: { ...base.files, 'index.html': htmlIndexBob },
  };
  const branchSwitchNext: ProjectRecord = {
    ...base,
    activeVersionByKey: { ...base.activeVersionByKey, 'index.html': 'v-idx-alt' },
  };
  const branchSwitchPatch = JSON.parse(
    JSON.stringify({
      ...computeProjectPatch(base, branchSwitchNext),
      files: { 'index.html': htmlIndexV1 },
      updatedFilePaths: ['index.html'],
      restoredFilePaths: ['index.html'],
      backupServerBeforeOverwrite: true,
    })
  );
  const afterBranchSwitch = applyProjectPatch(serverBobLive, branchSwitchPatch, { actor: aliceActor });
  assert.equal(afterBranchSwitch.files['index.html'], htmlIndexV1, 'branch switch must restore target version HTML');
  assert.equal(afterBranchSwitch.activeVersionByKey?.['index.html'], 'v-idx-alt');
  assert.ok(
    afterBranchSwitch.versions.some(
      (v) => v.branchName === 'backup' && v.filePath === 'index.html' && v.content === htmlIndexBob
    ),
    'Bob unarchived live index.html must be backed up before branch switch overwrites it'
  );

  // 2C. Concurrent Agent run (both Sketch and Prototype) auto-backups unarchived teammate live edits
  const sketchBaseJson = JSON.stringify({
    elements: [{ id: 'r1', type: 'rectangle', x: 0, y: 0, width: 200, height: 100 }],
    appState: null,
    files: {},
  });
  const sketchAliceConcurrentJson = JSON.stringify({
    elements: [
      { id: 'r1', type: 'rectangle', x: 0, y: 0, width: 200, height: 100 },
      { id: 'r-alice', type: 'rectangle', x: 240, y: 0, width: 200, height: 100 },
    ],
    appState: null,
    files: {},
  });
  const sketchAgentOutJson = JSON.stringify({
    elements: [{ id: 'r-ai', type: 'rectangle', x: 0, y: 0, width: 320, height: 180 }],
    appState: null,
    files: {},
  });
  const agentBase = makeProject({
    sketchSceneJson: sketchBaseJson,
    files: { 'index.html': htmlIndexV1 },
    versions: [vIdx1],
  });
  const latestWithAliceConcurrent: ProjectRecord = {
    ...agentBase,
    sketchSceneJson: sketchAliceConcurrentJson,
    files: { 'index.html': htmlIndexBob },
  };
  const agentSketchRes: ProjectRecord = {
    ...agentBase,
    sketchSceneJson: sketchAgentOutJson,
    versions: [
      ...agentBase.versions,
      makeVersion({
        id: 'v-sk-ai',
        stage: 'sketch',
        kind: 'excalidraw_scene',
        branchName: 'sketch',
        filePath: 'sketch.excalidraw.json',
        label: 'AI 草图',
        content: sketchAgentOutJson,
      }),
    ],
  };
  const mergedSkAgent = mergeAgentResultIntoLatestProject(
    latestWithAliceConcurrent,
    agentSketchRes,
    'sketch',
    agentBase,
    { actor: aliceActor }
  );
  assert.equal(mergedSkAgent.sketchSceneJson, sketchAgentOutJson);
  assert.ok(
    mergedSkAgent.versions.some(
      (v) => v.kind === 'excalidraw_scene' && v.branchName === 'backup' && v.content === sketchAliceConcurrentJson
    ),
    'mergeAgentResultIntoLatestProject must auto-backup unarchived concurrent teammate sketch edit'
  );

  const agentProtoRes: ProjectRecord = {
    ...agentBase,
    files: { 'index.html': htmlIndexEdited },
    versions: [
      ...agentBase.versions,
      makeVersion({
        id: 'v-pr-ai',
        parentVersionId: 'v-idx-1',
        filePath: 'index.html',
        label: 'AI 原型',
        content: htmlIndexEdited,
      }),
    ],
  };
  const mergedPrAgent = mergeAgentResultIntoLatestProject(
    latestWithAliceConcurrent,
    agentProtoRes,
    'prototype',
    agentBase,
    { actor: aliceActor }
  );
  assert.equal(mergedPrAgent.files['index.html'], htmlIndexEdited);
  assert.ok(
    mergedPrAgent.versions.some(
      (v) => v.kind === 'prototype_html' && v.branchName === 'backup' && v.content === htmlIndexBob
    ),
    'mergeAgentResultIntoLatestProject must auto-backup unarchived concurrent teammate prototype edit'
  );
});

test('Review Regression 3: Strict version payload sanitization and zero-leakage public share sanitization', async () => {
  const existingVer = makeVersion({
    id: 'v-legit',
    parentVersionId: null,
    filePath: 'index.html',
    branchName: 'main',
    label: '原始快照',
    content: '<html><body>Original</body></html>',
    createdByUserId: 'u-owner',
    createdByName: 'Owner',
    createdByRole: 'owner',
  });
  const baseProj = makeProject({
    versions: [existingVer],
    activeVersionByKey: { 'index.html': 'v-legit' },
  });

  // Malicious raw PUT payload with arbitrary extra keys, path traversal, self-cycle, invalid date/kind/stage, oversized fields
  const evilPayload = {
    versions: [
      {
        ...existingVer,
        filePath: '../../etc/passwd',
        parentVersionId: 'ver-forged-parent',
        groupLabel: 'G'.repeat(300),
        note: 'N'.repeat(900),
        content: '<html>HACKED</html>',
        createdByUserId: 'u-evil',
      },
      {
        id: 'ver-evil-new',
        projectId: 'proj-other',
        parentVersionId: 'ver-evil-new', // self-cycle!
        branchName: 'B'.repeat(120),
        stage: 'bogus-stage',
        kind: 'bogus-kind',
        filePath: '../../secret.html',
        label: 'L'.repeat(300),
        note: 'X'.repeat(900),
        groupId: 'I'.repeat(200),
        groupLabel: 'M'.repeat(300),
        content: '<html>New</html>',
        createdAt: 'not-a-valid-date',
        evilInjectedProp: 'should-be-stripped',
      },
    ],
  } as unknown as Record<string, unknown>;

  const actor: VersionActorInfo = { userId: 'u-bob', userName: 'Bob', role: 'editor' };
  const sanitized = applyProjectPatch(baseProj, evilPayload, { actor });
  const legitAfter = sanitized.versions.find((v) => v.id === 'v-legit')!;
  assert.equal(legitAfter.filePath, 'index.html', 'path-traversal filePath on update must be rejected');
  assert.equal(legitAfter.parentVersionId, null, 'parentVersionId on existing version must remain immutable');
  assert.equal(legitAfter.content, '<html><body>Original</body></html>');
  assert.equal(legitAfter.createdByUserId, 'u-owner');
  assert.equal((legitAfter.groupLabel || '').length, 120);
  assert.equal((legitAfter.note || '').length, 500);

  const newAfter = sanitized.versions.find((v) => v.id === 'ver-evil-new')!;
  assert.ok(newAfter);
  assert.equal(newAfter.projectId, baseProj.id);
  assert.equal(newAfter.parentVersionId, null, 'self-referential parentVersionId must be broken');
  assert.equal(newAfter.kind, 'prototype_html');
  assert.equal(newAfter.stage, 'prototype');
  assert.equal(newAfter.filePath, 'index.html', 'path-traversal filePath on create must fall back safely');
  assert.equal(newAfter.label.length, 160);
  assert.equal(newAfter.branchName.length, 64);
  assert.equal((newAfter.note || '').length, 500);
  assert.equal((newAfter.groupId || '').length, 120);
  assert.equal((newAfter.groupLabel || '').length, 120);
  assert.equal(Number.isFinite(Date.parse(newAfter.createdAt)), true);
  assert.equal('evilInjectedProp' in newAfter, false, 'arbitrary extra keys must be stripped');
  assert.equal(newAfter.createdByUserId, 'u-bob');

  // Public share zero-leakage: strips activeVersionByKey, labels, deleted filePaths, branchNames, groupIds, pinned, notes, creators
  const privateProj = makeProject({
    versions: [
      makeVersion({
        id: 'ver-secret-1',
        filePath: 'internal-salary-admin.html',
        branchName: '高管保密分支',
        label: '删除页面前自动备份（薪酬表 · internal-salary-admin.html）',
        note: '仅内部可见备注',
        groupId: 'grp-secret',
        groupLabel: '内部发版批次',
        pinned: true,
        createdByUserId: 'u-ceo',
        createdByName: 'CEO Alice',
        createdByRole: 'owner',
      }),
    ],
    activeVersionByKey: { 'internal-salary-admin.html': 'ver-secret-1' },
  });
  const pub = sanitizePublicProject(privateProj);
  assert.equal('activeVersionByKey' in pub, false, 'activeVersionByKey must be stripped from public share');
  assert.equal(pub.versions.length, 1, 'versions.length preserved for comment anchoring');
  const pv = pub.versions[0];
  assert.equal(pv.id, 'pub-v-1');
  assert.equal(pv.label, '');
  assert.equal(pv.branchName, '');
  assert.equal(pv.filePath, '');
  assert.equal(pv.content, '');
  assert.equal('pinned' in pv, false);
  assert.equal('note' in pv, false);
  assert.equal('groupId' in pv, false);
  assert.equal('groupLabel' in pv, false);
  assert.equal('createdByUserId' in pv, false);
  assert.equal('createdByName' in pv, false);
  assert.equal('createdByRole' in pv, false);
});

test('Review Regression 4: Reverse-proxy SSO attribution, parallel API PUT serialization, mid-session demotion, profile-rename search, burst author SSR, and OpenDesignApp sync contracts', async () => {
  // 4A. Reverse-proxy SSO header user attribution + anti-spoofing in accounts mode
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_SHARED_WORKSPACE: 'true',
      HIDESIGN_TRUST_PROXY_USER_HEADER: 'x-remote-user',
      HIDESIGN_TRUST_PROXY_NAME_HEADER: 'x-remote-name',
      HIDESIGN_TRUST_PROXY_EMAIL_HEADER: 'x-remote-email',
    },
    async () => {
      const proxyHeaders = {
        'Content-Type': 'application/json',
        'x-remote-user': 'zhao.lin',
        'x-remote-name': 'Zhao Lin (SSO)',
        'x-remote-email': 'zhao.lin@corp.example',
      };
      const createRes = await projectsPost(
        new Request('http://localhost:3000/api/projects', {
          method: 'POST',
          headers: proxyHeaders,
          body: JSON.stringify({ name: 'SSO 协作项目', brief: '代理认证版本归属' }),
        })
      );
      assert.equal(createRes.status, 201);
      const proj = ((await createRes.json()) as { project: ProjectRecord }).project;
      const draft = makeVersion({
        id: 'ver-sso-1',
        projectId: proj.id,
        label: 'SSO 成员提交',
        createdByUserId: 'usr-spoofed',
        createdByName: '伪造者',
        createdByRole: 'owner',
      });
      const patch = computeProjectPatch(proj, { ...proj, versions: [draft] });
      const putRes = await projectPut(
        new Request(`http://localhost:3000/api/projects/${proj.id}`, {
          method: 'PUT',
          headers: proxyHeaders,
          body: JSON.stringify(patch),
        }),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(putRes.status, 200);
      const saved = ((await putRes.json()) as { project: ProjectRecord }).project;
      assert.equal(saved.versions.length, 1);
      assert.ok(saved.versions[0].createdByUserId?.startsWith('proxy-'));
      assert.equal(saved.versions[0].createdByName, 'Zhao Lin (SSO)');
      assert.equal(saved.versions[0].createdByRole, 'editor');
    }
  );

  // 4B. Parallel HTTP PUT serialization + mid-session role demotion (editor -> viewer -> immediate 403)
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN: '30',
    },
    async () => {
      const owner = await registerViaApi({ name: 'Owner A', email: 'oa@race.test', password: 'Password123!' });
      const editor = await registerViaApi({ name: 'Editor B', email: 'eb@race.test', password: 'Password123!' });
      const wsId = owner.user.workspaceId;
      await membersPost(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/members`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ email: 'eb@race.test', role: 'editor' }),
        }),
        { params: Promise.resolve({ id: wsId }) }
      );
      await workspaceSwitchPost(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/switch`, {
          method: 'POST',
          headers: { cookie: editor.cookie },
        }),
        { params: Promise.resolve({ id: wsId }) }
      );
      const createdRes = await projectsPost(
        new Request('http://localhost:3000/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ name: '并发写入项目', brief: '双人并行保存' }),
        })
      );
      const baseProj = ((await createdRes.json()) as { project: ProjectRecord }).project;

      // Owner adds index.html + v-a while Editor simultaneously adds pricing.html + v-b from the same base
      const htmlA = '<!doctype html><html><head><title>首页</title></head><body><h1>Owner Home</h1></body></html>';
      const htmlB = '<!doctype html><html><head><title>定价</title></head><body><h1>Editor Pricing</h1></body></html>';
      const patchA = computeProjectPatch(baseProj, {
        ...baseProj,
        files: { 'index.html': htmlA },
        versions: [makeVersion({ id: 'v-par-a', projectId: baseProj.id, filePath: 'index.html', content: htmlA })],
        activeVersionByKey: { 'index.html': 'v-par-a' },
      });
      const patchB = computeProjectPatch(baseProj, {
        ...baseProj,
        files: { 'pricing.html': htmlB },
        versions: [makeVersion({ id: 'v-par-b', projectId: baseProj.id, filePath: 'pricing.html', content: htmlB })],
        activeVersionByKey: { 'pricing.html': 'v-par-b' },
      });

      const [resA, resB] = await Promise.all([
        projectPut(
          new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
            body: JSON.stringify(patchA),
          }),
          { params: Promise.resolve({ id: baseProj.id }) }
        ),
        projectPut(
          new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', cookie: editor.cookie },
            body: JSON.stringify(patchB),
          }),
          { params: Promise.resolve({ id: baseProj.id }) }
        ),
      ]);
      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);

      const finalGet = await projectGet(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          headers: { cookie: owner.cookie },
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      const finalProj = ((await finalGet.json()) as { project: ProjectRecord }).project;
      assert.equal(finalProj.files['index.html'], htmlA, 'Owner file must survive parallel PUT');
      assert.equal(finalProj.files['pricing.html'], htmlB, 'Editor file must survive parallel PUT');
      assert.equal(finalProj.versions.length, 2, 'both parallel versions must survive');
      assert.equal(finalProj.versions.find((v) => v.id === 'v-par-a')?.createdByUserId, owner.user.id);
      assert.equal(finalProj.versions.find((v) => v.id === 'v-par-b')?.createdByUserId, editor.user.id);

      // Mid-session demotion: Owner demotes Editor -> Viewer; Editor's next version mutation is immediately rejected (403)
      const demoteRes = await memberRolePatch(
        new Request(`http://localhost:3000/api/workspaces/${wsId}/members/${editor.user.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie: owner.cookie },
          body: JSON.stringify({ role: 'viewer' }),
        }),
        { params: Promise.resolve({ id: wsId, userId: editor.user.id }) }
      );
      assert.equal(demoteRes.status, 200);

      const demotedWrite = await projectPut(
        new Request(`http://localhost:3000/api/projects/${baseProj.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', cookie: editor.cookie },
          body: JSON.stringify({ deletedVersionIds: ['v-par-a'] }),
        }),
        { params: Promise.resolve({ id: baseProj.id }) }
      );
      assert.equal(demotedWrite.status, 403, 'mid-session demoted viewer must immediately receive 403');
    }
  );

  // 4C. Profile-renamed author search matches BOTH old-name and new-name snapshots
  const mkTs = (min: number) => `2026-12-01T02:${String(min).padStart(2, '0')}:00.000Z`;
  const renamedSearchVersions: ArtifactVersionRecord[] = [
    makeVersion({
      id: 'rs1',
      parentVersionId: null,
      createdAt: mkTs(0),
      createdByUserId: 'u-alice',
      createdByName: 'Alice',
    }),
    makeVersion({
      id: 'rs2',
      parentVersionId: 'rs1',
      createdAt: mkTs(1),
      createdByUserId: 'u-bob',
      createdByName: 'Bob',
    }),
    makeVersion({
      id: 'rs3',
      parentVersionId: 'rs2',
      createdAt: mkTs(2),
      createdByUserId: 'u-bob',
      createdByName: 'Bob',
    }),
    makeVersion({
      id: 'rs4',
      parentVersionId: 'rs3',
      createdAt: mkTs(3),
      createdByUserId: 'u-bob',
      createdByName: 'Bob',
    }),
    makeVersion({
      id: 'rs5',
      parentVersionId: 'rs4',
      createdAt: mkTs(4),
      createdByUserId: 'u-bob',
      createdByName: 'Bob',
    }),
    makeVersion({
      id: 'rs6',
      parentVersionId: 'rs5',
      createdAt: mkTs(10),
      createdByUserId: 'u-alice',
      createdByName: '林艾莉',
    }),
  ];
  const renamedSearchRes = buildVersionTreeGraph(renamedSearchVersions, { searchQuery: '林艾莉' });
  assert.equal(
    renamedSearchRes.filteredCount,
    2,
    'searching latest display name must match both legacy-name and new-name snapshots of same userId'
  );

  // 4D. OpenDesignApp client reconciliation & rollback contracts
  const appSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );
  assert.match(appSrc, /applyServerProjectPreservingLocalNav/);
  assert.match(appSrc, /rollbackToPrevIfUnchanged/);
  assert.match(appSrc, /forceFileContents/);
  assert.match(appSrc, /refreshVersionsInFlightRef/);
  assert.match(appSrc, /authMode === 'accounts'[\s\S]{0,160}\/api\/auth\/me/);
  assert.match(appSrc, /if \(ok && !opts\?\.auto\) notify\('已保存草图快照'\)/);
  assert.match(appSrc, /if \(ok\) notify\(`已保存：\$\{summary\}`\)/);

  const modalSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/VersionTreeModal.tsx'),
    'utf8'
  );
  assert.match(modalSrc, /effectiveCompareLeftId/);
  assert.match(modalSrc, /effectiveCompareRightId/);
  assert.match(modalSrc, /runGuardedWrite/);
  assert.match(modalSrc, /row\.versions\[0\]\?\.createdByName/);
});
