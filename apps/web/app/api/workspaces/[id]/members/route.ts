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
    return handleAuthRouteError(err, '获取空间成员失败');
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

    let body: { email?: string; role?: WorkspaceRole };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
      body = parsed as { email?: string; role?: WorkspaceRole };
    } catch {
      return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
    }

    const member = await addWorkspaceMemberByEmail(user, id, {
      email: typeof body.email === 'string' ? body.email : '',
      role: body.role,
    });
    const [members, wsDir] = await Promise.all([
      listWorkspaceMembers(user, id),
      listWorkspaceMembersInternal(id).catch(() => ({ workspaceName: user.workspaceName, members: [] })),
    ]);
    const wsName = wsDir.workspaceName || user.workspaceName;
    if (member.userId !== user.id) {
      const created = await createNotifications([
        {
          userId: member.userId,
          workspaceId: id,
          workspaceName: wsName,
          type: 'member_added',
          title: `${user.name} 将你加入了空间「${wsName}」`,
          body: `你的空间角色为「${getWorkspaceRoleLabel(member.role)}」，可在右上角账户与空间管理中随时切换进入。`,
          actorUserId: user.id,
          actorName: user.name,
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
    return handleAuthRouteError(err, '添加成员失败');
  }
}
