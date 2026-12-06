import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  createWorkspaceForUser,
  getPersistentWorkspaceUsage,
  getWorkspaceByokStatus,
  listUserWorkspaces,
  resolveRequestUser,
} from '@hidesign/db';
import { getRequestSessionToken, handleAuthRouteError } from '../../../src/lib/authz';
import { enrichVaultStatus } from '../../../src/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const workspaces = await listUserWorkspaces(user);
    return NextResponse.json({ workspaces }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '获取空间列表失败');
  }
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const rl = await checkRateLimit(`workspace:create:${user.id}`, 10, 60);
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: '创建空间过于频繁，请稍后再试' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    let body: { name?: string; switchToNew?: boolean };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
      body = parsed as { name?: string; switchToNew?: boolean };
    } catch {
      return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
    }

    const sessionToken = body.switchToNew === false ? undefined : getRequestSessionToken(request);
    const { workspace, user: nextUser } = await createWorkspaceForUser(user, {
      name: typeof body.name === 'string' ? body.name : '',
      switchSessionToken: sessionToken,
    });

    const [workspaces, rawVault, usage] = await Promise.all([
      listUserWorkspaces(nextUser),
      getWorkspaceByokStatus(nextUser.workspaceId),
      getPersistentWorkspaceUsage(nextUser.workspaceId),
    ]);

    return NextResponse.json(
      {
        workspace,
        user: nextUser,
        workspaces,
        vault: enrichVaultStatus(rawVault),
        usage,
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '创建空间失败');
  }
}
