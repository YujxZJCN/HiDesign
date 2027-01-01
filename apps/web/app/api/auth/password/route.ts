import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import { changeUserPassword, resolveRequestUser } from '@hidesign/db';
import {
  getRequestSessionToken,
  handleAuthRouteError,
  localizeRequestError,
} from '../../../../src/lib/authz';
import { revokeCollabUser } from '../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const rl = await checkRateLimit(`auth:password:${user.id}`, 5, 60);
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '修改密码过于频繁，请稍后再试') },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<{
      currentPassword?: string;
      newPassword?: string;
    }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '请求格式不正确',
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;

    const result = await changeUserPassword(user, {
      currentPassword: typeof body.currentPassword === 'string' ? body.currentPassword : '',
      newPassword: typeof body.newPassword === 'string' ? body.newPassword : '',
      currentSessionToken: getRequestSessionToken(request),
    });

    if (result.revokedOtherSessions > 0) {
      // Invalidate pre-existing WS tickets & force other sessions' realtime connections to re-authenticate
      // (code 4002 lets the still-valid current device seamlessly re-mint a fresh ticket while revoked devices hit 401)
      revokeCollabUser(user.id, {
        disconnectRooms: true,
        closeNotifications: true,
        closeCode: 4002,
      });
    }

    return NextResponse.json(
      { ok: true, revokedOtherSessions: result.revokedOtherSessions },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '修改密码失败', request);
  }
}
