import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  createWorkspaceForUser,
  getPersistentWorkspaceUsage,
  getWorkspaceByokStatus,
  listUserWorkspaces,
  resolveRequestUser,
} from '@hidesign/db';
import {
  getRequestSessionToken,
  handleAuthRouteError,
  localizeRequestError,
} from '../../../src/lib/authz';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../src/lib/requestBodyLimit';
import { enrichVaultStatus } from '../../../src/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const workspaces = await listUserWorkspaces(user);
    return NextResponse.json({ workspaces }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '获取空间列表失败', request);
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
        { error: localizeRequestError(request, '创建空间过于频繁，请稍后再试') },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<{
      name?: string;
      switchToNew?: boolean;
    }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '请求格式不正确',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;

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
    return handleAuthRouteError(err, '创建空间失败', request);
  }
}
