import { NextResponse } from 'next/server';
import {
  createWorkspaceInvite,
  listWorkspaceInvites,
  resolveRequestUser,
  revokeWorkspaceInvite,
} from '@hidesign/db';
import type { WorkspaceRole } from '@hidesign/shared';
import { handleAuthRouteError, localizeRequestError } from '../../../../../src/lib/authz';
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
    const invites = await listWorkspaceInvites(user, id);
    return NextResponse.json({ invites }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '获取空间邀请码失败', request);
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

    const parsedBody = await readJsonBodyWithLimit<{
      role?: WorkspaceRole;
      maxUses?: number | null;
      expiresInHours?: number | null;
    }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '请求格式不正确',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;

    const invite = await createWorkspaceInvite(user, id, body);
    const invites = await listWorkspaceInvites(user, id);
    return NextResponse.json(
      { invite, invites },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '生成邀请码失败', request);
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
      return NextResponse.json(
        { error: localizeRequestError(request, '缺少 inviteId 参数') },
        { status: 400 }
      );
    }
    const ok = await revokeWorkspaceInvite(user, id, inviteId);
    if (!ok) {
      return NextResponse.json(
        { error: localizeRequestError(request, '未找到对应邀请码') },
        { status: 404 }
      );
    }
    const invites = await listWorkspaceInvites(user, id);
    return NextResponse.json(
      { ok: true, inviteId, invites },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '撤销邀请码失败', request);
  }
}
