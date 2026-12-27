import { NextResponse } from 'next/server';
import {
  createNotifications,
  getPersistentWorkspaceUsage,
  getWorkspaceByokStatus,
  getUserUnreadNotificationCount,
  listUserWorkspaces,
  listWorkspaceMembers,
  listWorkspaceMembersInternal,
  removeWorkspaceMember,
  resolveRequestUser,
  transferWorkspaceOwnership,
  updateWorkspaceMemberRole,
} from '@hidesign/db';
import {
  getWorkspaceRoleLabel,
  hasWorkspacePermission,
  type WorkspaceRole,
} from '@hidesign/shared';
import { handleAuthRouteError } from '../../../../../../src/lib/authz';
import {
  publishRealtimeUserNotification,
  publishRealtimeUserNotificationsSync,
  revokeCollabWorkspaceUser,
} from '../../../../../../src/lib/collabHub';
import { enrichVaultStatus } from '../../../../../../src/lib/workspaceBootstrap';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; userId: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id, userId } = await context.params;

    const parsedBody = await readJsonBodyWithLimit<{ role?: WorkspaceRole; action?: string }>(
      request,
      {
        maxBytes: API_BODY_LIMIT_AUTH_BYTES,
        invalidBodyError: '请求格式不正确',
      }
    );
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;

    if (body.action === 'transfer-ownership') {
      const { nextUser } = await transferWorkspaceOwnership(user, id, userId);
      // Sync live collab room roles for both previous owner (now admin) and new owner
      revokeCollabWorkspaceUser(id, user.id, {
        disconnect: false,
        newRole: 'admin',
        canWrite: true,
        isWorkspaceOwner: false,
      });
      revokeCollabWorkspaceUser(id, userId, {
        disconnect: false,
        newRole: 'owner',
        canWrite: true,
        isWorkspaceOwner: true,
      });
      const [members, workspaces, wsDir] = await Promise.all([
        listWorkspaceMembers(nextUser, id),
        listUserWorkspaces(nextUser),
        listWorkspaceMembersInternal(id).catch(() => ({ workspaceName: user.workspaceName, members: [] })),
      ]);
      const wsName = wsDir.workspaceName || user.workspaceName;
      if (userId !== user.id) {
        const created = await createNotifications([
          {
            userId,
            workspaceId: id,
            workspaceName: wsName,
            type: 'role_changed',
            title: `${user.name} 已将空间「${wsName}」的所有权转让给你`,
            body: '你现在是该工作空间的所有者，拥有完整的成员、密钥与空间管理权限。',
            actorUserId: user.id,
            actorName: user.name,
            meta: { subtype: 'ownership_transferred' },
          },
        ]).catch(() => []);
        if (created[0]) {
          const unreadCount = await getUserUnreadNotificationCount(userId).catch(() => undefined);
          publishRealtimeUserNotification(userId, created[0], unreadCount);
        }
      }
      return NextResponse.json(
        { ok: true, user: nextUser, members, workspaces },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const member = await updateWorkspaceMemberRole(
      user,
      id,
      userId,
      body.role as WorkspaceRole
    );
    // Live-sync RBAC permission update onto any active WebSocket/SSE room connections
    revokeCollabWorkspaceUser(id, member.userId, {
      disconnect: false,
      newRole: member.role,
      canWrite: hasWorkspacePermission(member.role, 'project:write', {
        isWorkspaceOwner: member.isOwner,
      }),
      isWorkspaceOwner: Boolean(member.isOwner),
    });
    const [members, wsDir] = await Promise.all([
      listWorkspaceMembers(user, id),
      listWorkspaceMembersInternal(id).catch(() => ({ workspaceName: user.workspaceName, members: [] })),
    ]);
    const wsName = wsDir.workspaceName || user.workspaceName;
    const roleLabel = getWorkspaceRoleLabel(member.role);
    if (member.userId !== user.id) {
      const created = await createNotifications([
        {
          userId: member.userId,
          workspaceId: id,
          workspaceName: wsName,
          type: 'role_changed',
          title: `你在「${wsName}」的角色已调整为「${roleLabel}」`,
          body: `${user.name} 更新了你的空间权限角色。`,
          actorUserId: user.id,
          actorName: user.name,
          meta: { subtype: 'role_changed', roleLabel },
        },
      ]).catch(() => []);
      if (created[0]) {
        const unreadCount = await getUserUnreadNotificationCount(member.userId).catch(() => undefined);
        publishRealtimeUserNotification(member.userId, created[0], unreadCount);
      }
    }
    return NextResponse.json(
      { member, members },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '更新成员角色失败', request);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; userId: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id, userId } = await context.params;

    const { removedUserId, nextUser } = await removeWorkspaceMember(user, id, userId);
    // Immediately revoke any active real-time WebSocket/SSE connection for the removed member in this workspace
    revokeCollabWorkspaceUser(id, removedUserId, { disconnect: true });
    // Sync removed user's NotificationBell unread badge & active workspace state after cascade cleanup
    const removedUnreadCount = await getUserUnreadNotificationCount(removedUserId).catch(
      () => undefined
    );
    publishRealtimeUserNotificationsSync(removedUserId, {
      unreadCount: removedUnreadCount,
      deletedWorkspaceId: id,
    });
    const isSelfLeave = removedUserId === user.id;

    if (isSelfLeave) {
      const [workspaces, rawVault, usage] = await Promise.all([
        listUserWorkspaces(nextUser),
        getWorkspaceByokStatus(nextUser.workspaceId),
        getPersistentWorkspaceUsage(nextUser.workspaceId),
      ]);
      return NextResponse.json(
        {
          ok: true,
          leftWorkspaceId: id,
          user: nextUser,
          workspaces,
          vault: enrichVaultStatus(rawVault),
          usage,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const [members, workspaces] = await Promise.all([
      listWorkspaceMembers(nextUser, id),
      listUserWorkspaces(nextUser),
    ]);
    return NextResponse.json(
      { ok: true, removedUserId, members, workspaces },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '移除成员失败', request);
  }
}
