import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  getPersistentWorkspaceUsage,
  getWorkspaceByokStatus,
  joinWorkspaceByInviteCode,
  listUserWorkspaces,
  resolveRequestUser,
} from '@hidesign/db';
import {
  getRequestSessionToken,
  handleAuthRouteError,
  localizeRequestError,
} from '../../../../src/lib/authz';
import { extractClientIp } from '../../../../src/lib/requestClientIp';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';
import { enrichVaultStatus } from '../../../../src/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const clientIp = extractClientIp(request);
    const [userRl, ipRl] = await Promise.all([
      checkRateLimit(`workspace:join:${user.id}`, 10, 60),
      checkRateLimit(`workspace:join-ip:${clientIp}`, 20, 60),
    ]);
    if (!userRl.allowed || !ipRl.allowed) {
      const blocked = !userRl.allowed ? userRl : ipRl;
      const retryAfter = Math.max(1, blocked.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '尝试加入空间过于频繁，请稍后再试') },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<{
      inviteCode?: string;
      switchToJoined?: boolean;
    }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '请求格式不正确',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;

    const sessionToken =
      body.switchToJoined === false ? undefined : getRequestSessionToken(request);
    const { workspace, user: nextUser } = await joinWorkspaceByInviteCode(
      user,
      typeof body.inviteCode === 'string' ? body.inviteCode : '',
      sessionToken
    );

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
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '加入空间失败', request);
  }
}
