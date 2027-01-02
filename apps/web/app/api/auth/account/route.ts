import { NextResponse } from 'next/server';
import {
  cancelWorkspaceAgentRuns,
  cancelWorkspaceTensionShuffleJobs,
  checkRateLimit,
} from '@hidesign/agent-core';
import {
  deleteUserAccount,
  resolveRequestUser,
  SESSION_COOKIE_NAME,
} from '@hidesign/db';
import { handleAuthRouteError, isHttpsRequest, localizeRequestError } from '../../../../src/lib/authz';
import { revokeCollabUser, revokeCollabWorkspace } from '../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function DELETE(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const rl = await checkRateLimit(`auth:delete-account:${user.id}`, 5, 60);
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '请求过于频繁，请稍后再试') },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<{ password?: string }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '请求格式不正确',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;

    const { deletedWorkspaceIds } = await deleteUserAccount(user, {
      password: typeof body.password === 'string' ? body.password : '',
      onBeforeCleanup: async (wsIds) => {
        await Promise.all(
          wsIds.map(async (wsId) => {
            revokeCollabWorkspace(wsId);
            await cancelWorkspaceAgentRuns(wsId).catch(() => 0);
            cancelWorkspaceTensionShuffleJobs(wsId);
          })
        );
      },
    });
    revokeCollabUser(user.id);

    const res = NextResponse.json(
      { ok: true, deletedWorkspaceIds },
      { headers: { 'Cache-Control': 'no-store' } }
    );
    res.cookies.set(SESSION_COOKIE_NAME, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttpsRequest(request),
      path: '/',
      maxAge: 0,
    });
    return res;
  } catch (err) {
    return handleAuthRouteError(err, '注销账号失败', request);
  }
}
