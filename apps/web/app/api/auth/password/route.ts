import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import { changeUserPassword, resolveRequestUser } from '@hidesign/db';
import { getRequestSessionToken, handleAuthRouteError } from '../../../../src/lib/authz';
import { revokeCollabUser } from '../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const rl = await checkRateLimit(`auth:password:${user.id}`, 5, 60);
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: '修改密码过于频繁，请稍后再试' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    let body: { currentPassword?: string; newPassword?: string };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
      body = parsed as { currentPassword?: string; newPassword?: string };
    } catch {
      return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
    }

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
    return handleAuthRouteError(err, '修改密码失败');
  }
}
