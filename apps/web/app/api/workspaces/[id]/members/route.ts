import { NextResponse } from 'next/server';
import {
  addWorkspaceMemberByEmail,
  createNotifications,
  getUserUnreadNotificationCount,
  listWorkspaceMembers,
  listWorkspaceMembersInternal,
  resolveRequestUser,
} from '@hidesign/db';
import { getWorkspaceRoleLabel, type WorkspaceRole } from '@hidesign/shared';
import { handleAuthRouteError } from '../../../../../src/lib/authz';
import { publishRealtimeUserNotification } from '../../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;
    const members = await listWorkspaceMembers(user, id);
    return NextResponse.json({ members }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '获取空间成员失败', request);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;

    const parsedBody = await readJsonBodyWithLimit<{ email?: string; role?: WorkspaceRole }>(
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

    const member = await addWorkspaceMemberByEmail(user, id, {
      email: typeof body.email === 'string' ? body.email : '',
      role: body.role,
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
          type: 'member_added',
          title: `${user.name} 将你加入了空间「${wsName}」`,
          body: `你的空间角色为「${roleLabel}」，可在右上角账户与空间管理中随时切换进入。`,
          actorUserId: user.id,
          actorName: user.name,
          meta: { roleLabel },
        },
      ]).catch(() => []);
      if (created[0]) {
        const unreadCount = await getUserUnreadNotificationCount(member.userId).catch(() => undefined);
        publishRealtimeUserNotification(member.userId, created[0], unreadCount);
      }
    }
    return NextResponse.json(
      { member, members },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '添加成员失败', request);
  }
}
