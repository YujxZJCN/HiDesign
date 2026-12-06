import { NextResponse } from 'next/server';
import {
  cancelWorkspaceAgentRuns,
  cancelWorkspaceTensionShuffleJobs,
} from '@hidesign/agent-core';
import {
  deleteWorkspaceForUser,
  getPersistentWorkspaceUsage,
  getWorkspaceByokStatus,
  getUserUnreadNotificationCount,
  listUserWorkspaces,
  listWorkspaceMembersInternal,
  resolveRequestUser,
  updateWorkspaceName,
} from '@hidesign/db';
import { handleAuthRouteError } from '../../../../src/lib/authz';
import {
  publishRealtimeUserNotificationsSync,
  revokeCollabWorkspace,
} from '../../../../src/lib/collabHub';
import { enrichVaultStatus } from '../../../../src/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;

    let body: { name?: string };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
      body = parsed as { name?: string };
    } catch {
      return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
    }

    const workspace = await updateWorkspaceName(
      user,
      id,
      typeof body.name === 'string' ? body.name : ''
    );
    const updatedUser =
      user.workspaceId === workspace.id
        ? { ...user, workspaceName: workspace.name }
        : user;
    const [workspaces, wsDir] = await Promise.all([
      listUserWorkspaces(updatedUser),
      listWorkspaceMembersInternal(workspace.id).catch(() => ({ workspaceName: workspace.name, members: [] })),
    ]);

    for (const member of wsDir.members) {
      publishRealtimeUserNotificationsSync(member.userId, {
        renamedWorkspaceId: workspace.id,
        workspaceName: workspace.name,
      });
    }

    return NextResponse.json(
      { workspace, user: updatedUser, workspaces },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '更新空间失败');
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;

    let confirmName: string | undefined;
    const rawText = await request.text().catch(() => '');
    if (rawText.trim()) {
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
        }
        const body = parsed as { confirmName?: unknown };
        if (typeof body.confirmName === 'string') {
          confirmName = body.confirmName;
        }
      } catch {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
    }

    // Perform DB/auth authorization & deletion FIRST; abort in-flight runs before cascading data cleanup!
    const { deletedWorkspaceId, nextUser, affectedUserIds } = await deleteWorkspaceForUser(user, id, {
      confirmName,
      onBeforeCleanup: async (wsId) => {
        revokeCollabWorkspace(wsId);
        await cancelWorkspaceAgentRuns(wsId).catch(() => 0);
        cancelWorkspaceTensionShuffleJobs(wsId);
      },
    });

    // Notify every member (including those idling on Home or another workspace) so their NotificationBell
    // immediately prunes deleted-workspace alerts and re-homes their active workspace UI if needed.
    if (affectedUserIds.length > 0) {
      await Promise.all(
        affectedUserIds.map(async (uid) => {
          const unreadCount = await getUserUnreadNotificationCount(uid).catch(() => undefined);
          publishRealtimeUserNotificationsSync(uid, {
            unreadCount,
            deletedWorkspaceId,
          });
        })
      );
    }

    const [workspaces, rawVault, usage] = await Promise.all([
      listUserWorkspaces(nextUser),
      getWorkspaceByokStatus(nextUser.workspaceId),
      getPersistentWorkspaceUsage(nextUser.workspaceId),
    ]);

    return NextResponse.json(
      {
        ok: true,
        deletedWorkspaceId,
        user: nextUser,
        workspaces,
        vault: enrichVaultStatus(rawVault),
        usage,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '删除空间失败');
  }
}
