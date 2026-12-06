import { NextResponse } from 'next/server';
import {
  createWorkspaceInvite,
  listWorkspaceInvites,
  resolveRequestUser,
  revokeWorkspaceInvite,
} from '@hidesign/db';
import type { WorkspaceRole } from '@hidesign/shared';
import { handleAuthRouteError } from '../../../../../src/lib/authz';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;
    const invites = await listWorkspaceInvites(user, id);
    return NextResponse.json({ invites }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '获取空间邀请码失败');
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

    let body: {
      role?: WorkspaceRole;
      maxUses?: number | null;
      expiresInHours?: number | null;
    };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
      body = parsed as {
        role?: WorkspaceRole;
        maxUses?: number | null;
        expiresInHours?: number | null;
      };
    } catch {
      return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
    }

    const invite = await createWorkspaceInvite(user, id, body);
    const invites = await listWorkspaceInvites(user, id);
    return NextResponse.json(
      { invite, invites },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '生成邀请码失败');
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
    const url = new URL(request.url);
    const inviteId = url.searchParams.get('inviteId')?.trim() || '';
    if (!inviteId) {
      return NextResponse.json({ error: '缺少 inviteId 参数' }, { status: 400 });
    }
    const ok = await revokeWorkspaceInvite(user, id, inviteId);
    if (!ok) {
      return NextResponse.json({ error: '未找到对应邀请码' }, { status: 404 });
    }
    const invites = await listWorkspaceInvites(user, id);
    return NextResponse.json(
      { ok: true, inviteId, invites },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '撤销邀请码失败');
  }
}
