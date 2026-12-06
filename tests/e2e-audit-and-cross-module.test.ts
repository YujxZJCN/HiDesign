import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyProjectPatch,
  type CollabServerMessage,
  type ProjectRecord,
} from '@hidesign/shared';
import {
  addWorkspaceMemberByEmail,
  createNewProject,
  createNotifications,
  deleteCommentNotifications,
  deleteProjectNotifications,
  getPersistentWorkspaceUsage,
  getProjectById,
  listUserNotifications,
  registerUser,
  saveProject,
  SESSION_COOKIE_NAME,
  updateWorkspaceName,
} from '@hidesign/db';
import {
  readLocalAuthStore,
  writeLocalAuthStore,
} from '../packages/db/src/authStore';
import {
  cancelProjectTensionShuffleJobs,
  clearTensionShuffleJobsForTests,
  startTensionShuffleJob,
} from '@hidesign/agent-core';
import { getCollabRuntime } from '../apps/web/src/lib/collabRuntime.mjs';
import { PATCH as profilePatch } from '../apps/web/app/api/auth/profile/route';
import { GET as assetsGet } from '../apps/web/app/api/assets/route';
import {
  DELETE as projectDelete,
  GET as projectGet,
  POST as projectPost,
  PUT as projectPut,
} from '../apps/web/app/api/projects/[id]/route';
import {
  PATCH as commentsPatch,
  POST as commentsPost,
} from '../apps/web/app/api/projects/[id]/comments/route';
import {
  DELETE as workspaceDelete,
  PATCH as workspacePatch,
} from '../apps/web/app/api/workspaces/[id]/route';
import { POST as workspacesPost } from '../apps/web/app/api/workspaces/route';
import { DELETE as memberDelete } from '../apps/web/app/api/workspaces/[id]/members/[userId]/route';
import {
  DELETE as shuffleDelete,
  GET as shuffleGet,
} from '../apps/web/app/api/projects/[id]/shuffle-tension/route';

const REPO_ROOT = path.resolve(process.cwd());

async function withIsolatedEnv<T>(
  envOverrides: Record<string, string | undefined>,
  fn: (dataDir: string) => Promise<T>
): Promise<T> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-e2e-audit-'));
  const prev = new Map<string, string | undefined>();
  const keys = [
    'HIDESIGN_DATA_DIR',
    'HIDESIGN_AUTH_MODE',
    'HIDESIGN_ALLOW_SIGNUP',
    'HIDESIGN_SHARED_WORKSPACE',
    'HIDESIGN_ENCRYPTION_KEY',
    'DATABASE_URL',
    ...Object.keys(envOverrides),
  ];
  for (const k of keys) {
    prev.set(k, process.env[k]);
  }
  process.env.HIDESIGN_DATA_DIR = dataDir;
  process.env.DATABASE_URL = '';
  process.env.HIDESIGN_ENCRYPTION_KEY = 'audit-regression-test-key-32bytes-minimum';
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn(dataDir);
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function cookieHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    ...(extra || {}),
  };
}

test('applyProjectPatch defensively merges partial productGraph and rejects non-object productGraph without bricking required arrays', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const project = await createNewProject('部分补丁韧性测试', '原始简报', {
      workspaceId: 'ws-demo',
    });

    // Partial productGraph missing genuiSurfaces, tweaks, tensionCards, screens (reproduces live 500 SSR crash)
    const patched = applyProjectPatch(project, {
      productGraph: {
        brief: '更新后的简报',
        designSystemSlug: 'vercel',
      } as unknown as ProjectRecord['productGraph'],
    });

    assert.equal(patched.productGraph.brief, '更新后的简报');
    assert.equal(patched.productGraph.designSystemSlug, 'vercel');
    assert.ok(Array.isArray(patched.productGraph.genuiSurfaces));
    assert.ok(Array.isArray(patched.productGraph.tensionCards));
    assert.ok(Array.isArray(patched.productGraph.screens));
    assert.ok(patched.productGraph.tweaks && typeof patched.productGraph.tweaks === 'object');
    assert.equal(patched.productGraph.wireframeTemplateSlug, project.productGraph.wireframeTemplateSlug);

    // Non-object productGraph should be ignored cleanly instead of wiping productGraph
    const afterBad = applyProjectPatch(patched, {
      productGraph: null as unknown as ProjectRecord['productGraph'],
    });
    assert.equal(afterBad.productGraph.brief, '更新后的简报');
    assert.ok(Array.isArray(afterBad.productGraph.genuiSurfaces));

    // Also verify end-to-end PUT /api/projects/[id] with partial productGraph stays intact
    const putReq = new Request(`http://localhost/api/projects/${project.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productGraph: { brief: '通过API部分更新', tweaks: { density: 'compact' } },
      }),
    });
    const putRes = await projectPut(putReq, { params: Promise.resolve({ id: project.id }) });
    assert.equal(putRes.status, 200);
    const saved = await getProjectById(project.id, 'ws-demo');
    assert.ok(saved);
    assert.equal(saved.productGraph.brief, '通过API部分更新');
    assert.equal(saved.productGraph.tweaks.density, 'compact');
    assert.equal(saved.productGraph.tweaks.radius, project.productGraph.tweaks.radius);
    assert.ok(Array.isArray(saved.productGraph.genuiSurfaces));
  });
});

test('Cross-module live sync: profile rename updates live collab presence, workspace rename updates local notifications, and project/comment/member deletions clean up notifications & push notifications_sync', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_SHARED_WORKSPACE: 'false',
    },
    async () => {
      const runtime = getCollabRuntime();
      const alice = await registerUser({
        name: 'Alice原名',
        email: 'alice-audit@example.com',
        password: 'Password123!',
      });
      const bob = await registerUser({
        name: 'Bob协作',
        email: 'bob-audit@example.com',
        password: 'Password123!',
      });
      await addWorkspaceMemberByEmail(alice.user, alice.user.workspaceId, {
        email: 'bob-audit@example.com',
        role: 'editor',
      });

      const proj = await createNewProject('跨模块同步项目', '测试通知与实时协作联动', {
        workspaceId: alice.user.workspaceId,
      });

      // Join Alice and Bob to live collab room + subscribe Bob to user notification stream
      const bobRoomMsgs: CollabServerMessage[] = [];
      const bobNotifMsgs: CollabServerMessage[] = [];
      const leaveAlice = runtime.joinRoom({
        clientId: 'cli-alice-1',
        workspaceId: alice.user.workspaceId,
        projectId: proj.id,
        userId: alice.user.id,
        userName: alice.user.name,
        role: alice.user.role,
        isWorkspaceOwner: alice.user.isWorkspaceOwner,
        canWrite: true,
        color: { background: '#fee2e2', stroke: '#b91c1c' },
        stage: 'prototype',
        send: () => true,
      });
      const leaveBob = runtime.joinRoom({
        clientId: 'cli-bob-1',
        workspaceId: alice.user.workspaceId,
        projectId: proj.id,
        userId: bob.user.id,
        userName: bob.user.name,
        role: 'editor',
        canWrite: true,
        color: { background: '#dbeafe', stroke: '#1d4ed8' },
        stage: 'prototype',
        send: (msg: unknown) => {
          bobRoomMsgs.push(msg as CollabServerMessage);
          return true;
        },
      });
      const unsubBobNotif = runtime.subscribeUserStream(bob.user.id, (msg: unknown) => {
        bobNotifMsgs.push(msg as CollabServerMessage);
        return true;
      });

      try {
        // 1. Profile rename -> live collab presence immediately reflects new name & avatarUrl!
        const profRes = await profilePatch(
          new Request('http://localhost/api/auth/profile', {
            method: 'PATCH',
            headers: cookieHeaders(alice.token, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              name: 'Alice实时新昵称',
              avatarUrl: 'https://example.com/alice.png',
            }),
          })
        );
        assert.equal(profRes.status, 200);
        const latestPresence = [...bobRoomMsgs]
          .reverse()
          .find((m) => m.type === 'presence_state');
        assert.ok(latestPresence && latestPresence.type === 'presence_state');
        const alicePeer = latestPresence.peers.find((p) => p.userId === alice.user.id);
        assert.equal(alicePeer?.userName, 'Alice实时新昵称');
        assert.equal(alicePeer?.avatarUrl, 'https://example.com/alice.png');

        // 2. Alice posts @Bob comment -> Bob receives notification
        const postCommentRes = await commentsPost(
          new Request(`http://localhost/api/projects/${proj.id}/comments?compact=1`, {
            method: 'POST',
            headers: cookieHeaders(alice.token, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              filePath: 'index.html',
              body: '请 @Bob协作 确认这里配色',
              collabClientId: 'cli-alice-1',
            }),
          }),
          { params: Promise.resolve({ id: proj.id }) }
        );
        assert.equal(postCommentRes.status, 201);
        const compactCommentJson = (await postCommentRes.json()) as {
          comments?: Array<{ id: string }>;
          project?: unknown;
        };
        assert.equal(compactCommentJson.project, undefined, '?compact=1 should omit full project');
        assert.equal(compactCommentJson.comments?.length, 1);
        const commentId = compactCommentJson.comments![0].id;

        // 3. Rename workspace -> local JSON listUserNotifications returns updated workspaceName!
        const renameWsRes = await workspacePatch(
          new Request(`http://localhost/api/workspaces/${alice.user.workspaceId}`, {
            method: 'PATCH',
            headers: cookieHeaders(alice.token, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ name: '重命名后的核心工作室' }),
          }),
          { params: Promise.resolve({ id: alice.user.workspaceId }) }
        );
        assert.equal(renameWsRes.status, 200);
        const bobNotifsAfterRename = await listUserNotifications(bob.user.id);
        assert.ok(bobNotifsAfterRename.notifications.length >= 1);
        assert.ok(
          bobNotifsAfterRename.notifications.every(
            (n) => n.workspaceId !== alice.user.workspaceId || n.workspaceName === '重命名后的核心工作室'
          )
        );

        // 4. Delete comment -> deletes comment notifications, pushes notifications_sync, and honors collabClientId!
        const aliceRoomBeforePatch: CollabServerMessage[] = [];
        const leaveAliceSpy = runtime.joinRoom({
          clientId: 'cli-alice-1',
          workspaceId: alice.user.workspaceId,
          projectId: proj.id,
          userId: alice.user.id,
          userName: 'Alice实时新昵称',
          role: alice.user.role,
          isWorkspaceOwner: alice.user.isWorkspaceOwner,
          canWrite: true,
          color: { background: '#fee2e2', stroke: '#b91c1c' },
          stage: 'prototype',
          send: (m: unknown) => {
            aliceRoomBeforePatch.push(m as CollabServerMessage);
            return true;
          },
        });
        const delCommentRes = await commentsPatch(
          new Request(`http://localhost/api/projects/${proj.id}/comments?compact=1`, {
            method: 'PATCH',
            headers: cookieHeaders(alice.token, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              commentId,
              delete: true,
              collabClientId: 'cli-alice-1',
            }),
          }),
          { params: Promise.resolve({ id: proj.id }) }
        );
        assert.equal(delCommentRes.status, 200);
        assert.equal(
          aliceRoomBeforePatch.some((m) => m.type === 'comment_sync'),
          false,
          'Sender clientId must not receive own comment_sync echo'
        );
        const commentSyncEvt = bobNotifMsgs.find(
          (m) => m.type === 'notifications_sync' && m.deletedCommentId === commentId
        );
        assert.ok(commentSyncEvt, 'Deleting comment should push notifications_sync with deletedCommentId');
        const bobNotifsAfterCommentDel = await listUserNotifications(bob.user.id);
        assert.equal(
          bobNotifsAfterCommentDel.notifications.some((n) => n.commentId === commentId),
          false
        );
        leaveAliceSpy();

        // 5. Create another notification on proj, then DELETE project -> cascades notification cleanup & pushes notifications_sync!
        await createNotifications([
          {
            userId: bob.user.id,
            workspaceId: alice.user.workspaceId,
            workspaceName: '重命名后的核心工作室',
            type: 'comment_mention',
            title: '即将删除项目的通知',
            body: '测试项目删除级联清理',
            actorName: 'Alice实时新昵称',
            projectId: proj.id,
            projectName: proj.name,
          },
        ]);
        const delProjRes = await projectDelete(
          new Request(`http://localhost/api/projects/${proj.id}`, {
            method: 'DELETE',
            headers: cookieHeaders(alice.token),
          }),
          { params: Promise.resolve({ id: proj.id }) }
        );
        assert.equal(delProjRes.status, 200);
        const bobNotifsAfterProjDel = await listUserNotifications(bob.user.id);
        assert.equal(
          bobNotifsAfterProjDel.notifications.some((n) => n.projectId === proj.id),
          false,
          'Deleting project must purge orphaned project notifications'
        );
        assert.ok(
          bobNotifMsgs.some(
            (m) => m.type === 'notifications_sync' && m.deletedProjectId === proj.id
          ),
          'Deleting project must push notifications_sync to affected users'
        );

        // 6. Remove member from workspace -> pushes notifications_sync to removed member!
        const beforeRemoveSyncCount = bobNotifMsgs.filter(
          (m) => m.type === 'notifications_sync'
        ).length;
        const removeRes = await memberDelete(
          new Request(
            `http://localhost/api/workspaces/${alice.user.workspaceId}/members/${bob.user.id}`,
            { method: 'DELETE', headers: cookieHeaders(alice.token) }
          ),
          {
            params: Promise.resolve({
              id: alice.user.workspaceId,
              userId: bob.user.id,
            }),
          }
        );
        assert.equal(removeRes.status, 200);
        assert.ok(
          bobNotifMsgs.filter((m) => m.type === 'notifications_sync').length >
            beforeRemoveSyncCount,
          'Removing workspace member should push notifications_sync'
        );
      } finally {
        leaveAlice();
        leaveBob();
        unsubBobNotif();
      }
    }
  );
});

test('readLocalAuthStore inode cache returns isolated clones and invalidates cleanly on write and external update', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'accounts' }, async (dataDir) => {
    await registerUser({
      name: '缓存验证用户',
      email: 'cache-auth@example.com',
      password: 'Password123!',
    });

    const first = await readLocalAuthStore();
    assert.equal(first.users.length, 1);
    // Mutating returned object MUST NOT poison cache
    first.users[0].name = 'MUTATED_IN_MEMORY';

    const second = await readLocalAuthStore();
    assert.equal(second.users[0].name, '缓存验证用户');

    // writeLocalAuthStore updates cache immediately
    second.users[0].name = '已写入磁盘的新名';
    await writeLocalAuthStore(second);
    const third = await readLocalAuthStore();
    assert.equal(third.users[0].name, '已写入磁盘的新名');

    // External atomic rename invalidates inode cache cleanly
    const authFile = path.join(dataDir, 'auth.json');
    const external = JSON.parse(await fs.readFile(authFile, 'utf8'));
    external.users[0].name = '外部进程更新名';
    const tmp = `${authFile}.ext.tmp`;
    await fs.writeFile(tmp, JSON.stringify(external, null, 2), 'utf8');
    await fs.rename(tmp, authFile);

    const fourth = await readLocalAuthStore();
    assert.equal(fourth.users[0].name, '外部进程更新名');
  });
});

test('Lite/Compact payload APIs (?lite=1 on assets, GET/POST project, ?compact=1 on comments) and tension shuffle abort', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    // 1. /api/assets?designSystem=claude&lite=1 strips componentsHtml & manifestJson
    const [fullDsRes, liteDsRes] = await Promise.all([
      assetsGet(new Request('http://localhost/api/assets?designSystem=claude')),
      assetsGet(new Request('http://localhost/api/assets?designSystem=claude&lite=1')),
    ]);
    assert.equal(fullDsRes.status, 200);
    assert.equal(liteDsRes.status, 200);
    const fullDs = (await fullDsRes.json()) as {
      designSystem: { designMd: string; tokensCss: string; componentsHtml?: string };
    };
    const liteDs = (await liteDsRes.json()) as {
      designSystem: { designMd: string; tokensCss: string; componentsHtml?: string };
    };
    assert.ok((fullDs.designSystem.componentsHtml || '').length > 5000);
    assert.equal(liteDs.designSystem.componentsHtml, undefined);
    assert.equal(liteDs.designSystem.tokensCss, fullDs.designSystem.tokensCss);
    assert.equal(liteDs.designSystem.designMd, fullDs.designSystem.designMd);

    // 2. GET/POST /api/projects/[id]?lite=1 strips bulky historical version content
    const proj = await createNewProject('Lite接口测试', '测试剥离历史版本内容', {
      workspaceId: 'ws-demo',
    });
    const bigHtml = '<!doctype html><html><body>' + 'A'.repeat(20_000) + '</body></html>';
    await saveProject({
      ...proj,
      versions: [
        {
          id: 'v-1',
          projectId: proj.id,
          parentVersionId: null,
          branchName: 'main',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: '旧快照',
          content: bigHtml,
          createdAt: new Date(Date.now() - 10_000).toISOString(),
        },
        {
          id: 'v-2',
          projectId: proj.id,
          parentVersionId: 'v-1',
          branchName: 'main',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: '最新快照',
          content: bigHtml,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    const getLiteRes = await projectGet(
      new Request(`http://localhost/api/projects/${proj.id}?lite=1`),
      { params: Promise.resolve({ id: proj.id }) }
    );
    const getLiteJson = (await getLiteRes.json()) as { project: ProjectRecord };
    assert.equal(getLiteJson.project.versions[0].content, '');
    assert.equal(getLiteJson.project.versions[0].contentOmitted, true);

    const shareLiteRes = await projectPost(
      new Request(`http://localhost/api/projects/${proj.id}?lite=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update-share',
          shareEnabled: true,
          collabClientId: 'cli-sender-share',
        }),
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    assert.equal(shareLiteRes.status, 200);
    const shareLiteJson = (await shareLiteRes.json()) as { project: ProjectRecord };
    assert.equal(shareLiteJson.project.shareEnabled, true);
    assert.equal(shareLiteJson.project.versions[0].contentOmitted, true);

    // 3. Direct DB deleteProjectNotifications / deleteCommentNotifications safety on empty inputs
    assert.deepEqual(await deleteProjectNotifications(''), { removedCount: 0, affectedUserIds: [] });
    assert.deepEqual(await deleteCommentNotifications(''), { removedCount: 0, affectedUserIds: [] });

    // 4. Tension shuffle cancellation aborts cleanly and never writes zombie usage
    clearTensionShuffleJobsForTests();
    let resolveRunner: ((card: ProjectRecord['productGraph']['tensionCards'][0]) => void) | null =
      null;
    const { job } = startTensionShuffleJob({
      project: proj,
      tensionId: 't-1',
      runner: () =>
        new Promise((res) => {
          resolveRunner = res;
        }),
      persistResult: async () => null,
    });
    assert.equal(job.status, 'running');
    const cancelled = cancelProjectTensionShuffleJobs(proj.id, 'ws-demo');
    assert.equal(cancelled, 1);
    resolveRunner?.({
      id: 't-1',
      title: '被取消的方向',
      tagline: '不应落盘',
      persona: '测试',
      differentiator: '测试',
      accentHint: '#111111',
      recommendedDesignSystem: 'claude',
    });
    await new Promise((r) => setTimeout(r, 20));
    const usage = await getPersistentWorkspaceUsage('ws-demo');
    assert.equal(usage.agentRuns, 0);
  });
});

test('Frontend cross-module and SSR bootstrap contracts stay intact', async () => {
  const [bootstrapSrc, bellSrc, workspaceSrc, appSrc] = await Promise.all([
    fs.readFile(path.join(REPO_ROOT, 'apps/web/src/lib/workspaceBootstrap.ts'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'apps/web/src/components/od/NotificationBell.tsx'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
  ]);

  assert.match(
    bootstrapSrc,
    /designBundle\s*=\s*rawDesignBundle\s*\?\s*\{\s*designMd:\s*rawDesignBundle\.designMd,\s*tokensCss:\s*rawDesignBundle\.tokensCss\s*\}/,
    'SSR bootstrap must strip unused componentsHtml/manifestJson from designBundle'
  );
  assert.match(
    bellSrc,
    /msg\.type === 'notifications_sync'/,
    'NotificationBell must handle live notifications_sync events'
  );
  assert.match(
    workspaceSrc,
    /if \(!matched\) \{\s*\/\/[^\n]*\n\s*onFocusCommentConsumed\?\.\(\);[\s\S]*setShowCode\(false\);/,
    'ProjectRightWorkspace must clear dangling focusCommentId and exit code view when focusing a pin'
  );
  assert.match(
    appSrc,
    /\/api\/assets\?designSystem=\$\{encodeURIComponent\(slug\)\}&lite=1/,
    'OpenDesignApp must request lite design system bundles'
  );
  assert.match(
    appSrc,
    /\/comments\?compact=1/,
    'OpenDesignApp must use ?compact=1 on comment mutations'
  );
  assert.match(
    appSrc,
    /pendingNtf\.type === 'member_added' \|\|\s*pendingNtf\.type === 'role_changed'/,
    'OpenDesignApp must complete cross-workspace member_added/role_changed notification navigation'
  );
});

test('Review Round 2: workspace rename/delete/kick notifications_sync, shuffle-tension ?lite=1 & projectId guard, and VersionTree/Notification/RBAC contracts', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_SHARED_WORKSPACE: 'false',
    },
    async () => {
      const runtime = getCollabRuntime();
      const alice = await registerUser({
        name: 'Alice空间主',
        email: 'alice-r2@example.com',
        password: 'Password123!',
      });
      const bob = await registerUser({
        name: 'Bob成员',
        email: 'bob-r2@example.com',
        password: 'Password123!',
      });

      // Create a 2nd workspace owned by Alice and add Bob
      const createWsRes = await workspacesPost(
        new Request('http://localhost/api/workspaces', {
          method: 'POST',
          headers: cookieHeaders(alice.token, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name: '临时项目组', switchToNew: false }),
        })
      );
      assert.equal(createWsRes.status, 201);
      const { workspace: ws2 } = (await createWsRes.json()) as { workspace: { id: string; name: string } };
      await addWorkspaceMemberByEmail(alice.user, ws2.id, {
        email: 'bob-r2@example.com',
        role: 'editor',
      });
      await createNotifications([
        {
          userId: bob.user.id,
          workspaceId: ws2.id,
          workspaceName: '临时项目组',
          type: 'comment_mention',
          title: '临时项目组评论提醒',
          body: '测试空间重命名与删除同步',
          actorName: alice.user.name,
        },
      ]);

      const bobMsgs: CollabServerMessage[] = [];
      const unsubBob = runtime.subscribeUserStream(bob.user.id, (msg: unknown) => {
        bobMsgs.push(msg as CollabServerMessage);
        return true;
      });
      try {
        // 1. Rename workspace -> pushes live notifications_sync with renamedWorkspaceId + workspaceName
        const renameRes = await workspacePatch(
          new Request(`http://localhost/api/workspaces/${ws2.id}`, {
            method: 'PATCH',
            headers: cookieHeaders(alice.token, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ name: '更名后的项目组' }),
          }),
          { params: Promise.resolve({ id: ws2.id }) }
        );
        assert.equal(renameRes.status, 200);
        assert.ok(
          bobMsgs.some(
            (m) =>
              m.type === 'notifications_sync' &&
              m.renamedWorkspaceId === ws2.id &&
              m.workspaceName === '更名后的项目组'
          ),
          'PATCH /api/workspaces/[id] must push renamedWorkspaceId & workspaceName via notifications_sync'
        );

        // 2. Delete workspace -> cascades notifications & pushes deletedWorkspaceId + unreadCount to all members!
        const delWsRes = await workspaceDelete(
          new Request(`http://localhost/api/workspaces/${ws2.id}`, {
            method: 'DELETE',
            headers: cookieHeaders(alice.token, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ confirmName: '更名后的项目组' }),
          }),
          { params: Promise.resolve({ id: ws2.id }) }
        );
        assert.equal(delWsRes.status, 200);
        const delSyncEvt = bobMsgs.find(
          (m) => m.type === 'notifications_sync' && m.deletedWorkspaceId === ws2.id
        );
        assert.ok(
          delSyncEvt && delSyncEvt.type === 'notifications_sync',
          'DELETE /api/workspaces/[id] must push notifications_sync with deletedWorkspaceId'
        );
        assert.equal(delSyncEvt.unreadCount, 0);
        const bobNotifsAfterWsDel = await listUserNotifications(bob.user.id);
        assert.equal(
          bobNotifsAfterWsDel.notifications.some((n) => n.workspaceId === ws2.id),
          false
        );

        // 3. Member removal pushes deletedWorkspaceId so idling Home clients switch out immediately
        await addWorkspaceMemberByEmail(alice.user, alice.user.workspaceId, {
          email: 'bob-r2@example.com',
          role: 'editor',
        });
        const kickRes = await memberDelete(
          new Request(
            `http://localhost/api/workspaces/${alice.user.workspaceId}/members/${bob.user.id}`,
            { method: 'DELETE', headers: cookieHeaders(alice.token) }
          ),
          { params: Promise.resolve({ id: alice.user.workspaceId, userId: bob.user.id }) }
        );
        assert.equal(kickRes.status, 200);
        assert.ok(
          bobMsgs.some(
            (m) =>
              m.type === 'notifications_sync' && m.deletedWorkspaceId === alice.user.workspaceId
          ),
          'DELETE member must include deletedWorkspaceId in notifications_sync'
        );
      } finally {
        unsubBob();
      }

      // 4. shuffle-tension GET !wait ?lite=1 strips historical versions & DELETE verifies projectId
      clearTensionShuffleJobsForTests();
      const proj = await createNewProject('ShuffleLite测试', '测试lite与删除隔离', {
        workspaceId: alice.user.workspaceId,
      });
      const bigHtml = '<!doctype html><html><body>' + 'B'.repeat(16_000) + '</body></html>';
      const seedCard = {
        id: 't-shuffle-lite',
        title: '初始方向',
        tagline: '测试方向',
        persona: '产品设计师',
        differentiator: '极简',
        accentHint: '#181715',
        recommendedDesignSystem: 'claude',
      };
      const savedProj = await saveProject({
        ...proj,
        productGraph: {
          ...proj.productGraph,
          tensionCards: [seedCard],
          activeTensionId: seedCard.id,
        },
        versions: [
          {
            id: 'sh-v1',
            projectId: proj.id,
            parentVersionId: null,
            branchName: 'main',
            stage: 'prototype',
            kind: 'prototype_html',
            filePath: 'index.html',
            label: '旧快照',
            content: bigHtml,
            createdAt: new Date(Date.now() - 5000).toISOString(),
          },
          {
            id: 'sh-v2',
            projectId: proj.id,
            parentVersionId: 'sh-v1',
            branchName: 'main',
            stage: 'prototype',
            kind: 'prototype_html',
            filePath: 'index.html',
            label: '最新快照',
            content: bigHtml,
            createdAt: new Date().toISOString(),
          },
        ],
      });
      const { job } = startTensionShuffleJob({
        project: savedProj,
        tensionId: seedCard.id,
        runner: async () => seedCard,
        persistResult: async () => savedProj,
      });
      await new Promise((r) => setTimeout(r, 30));

      const pollLiteRes = await shuffleGet(
        new Request(
          `http://localhost/api/projects/${proj.id}/shuffle-tension?jobId=${encodeURIComponent(job.jobId)}&lite=1`,
          { headers: cookieHeaders(alice.token) }
        ),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(pollLiteRes.status, 200);
      const pollLiteJson = (await pollLiteRes.json()) as { project?: ProjectRecord };
      assert.equal(pollLiteJson.project?.versions[0]?.contentOmitted, true);
      assert.equal(pollLiteJson.project?.versions[0]?.content, '');

      // DELETE on a different projectId must NOT acknowledge/clear another project's job
      const wrongProjDel = await shuffleDelete(
        new Request(
          `http://localhost/api/projects/other-proj-id/shuffle-tension?jobId=${encodeURIComponent(job.jobId)}`,
          { method: 'DELETE', headers: cookieHeaders(alice.token) }
        ),
        { params: Promise.resolve({ id: 'other-proj-id' }) }
      );
      assert.equal(wrongProjDel.status, 200);
      const stillPresent = await shuffleGet(
        new Request(
          `http://localhost/api/projects/${proj.id}/shuffle-tension?jobId=${encodeURIComponent(job.jobId)}`,
          { headers: cookieHeaders(alice.token) }
        ),
        { params: Promise.resolve({ id: proj.id }) }
      );
      assert.equal(stillPresent.status, 200);
    }
  );

  // 5. Verify Round 2 frontend contracts
  const [appSrc, vtSrc, bellSrc] = await Promise.all([
    fs.readFile(path.join(REPO_ROOT, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'apps/web/src/components/od/VersionTreeModal.tsx'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'apps/web/src/components/od/NotificationBell.tsx'), 'utf8'),
  ]);
  assert.doesNotMatch(
    appSrc,
    /请先配置模型 API Key/,
    'OpenDesignApp must not retain outdated API-Key-only error copy'
  );
  assert.match(
    appSrc,
    /user\?\.authSource === 'proxy'\s*\?\s*undefined/,
    'CommandPaletteModal onSwitchWorkspace must be disabled for Reverse-Proxy SSO'
  );
  assert.match(
    appSrc,
    /hydratedVersionProjectIdsRef\.current\.delete\(projectId\)/,
    'OpenDesignApp must invalidate hydratedVersionProjectIdsRef when omitted versions arrive'
  );
  assert.match(
    vtSrc,
    /leftSide\.contentOmitted\s*\|\|\s*rightSide\.contentOmitted/,
    'VersionTreeModal must guard contentOmitted across all comparison view modes'
  );
  assert.match(
    bellSrc,
    /msg\.deletedWorkspaceId[\s\S]*msg\.renamedWorkspaceId/,
    'NotificationBell must handle live deletedWorkspaceId and renamedWorkspaceId sync events'
  );
});
