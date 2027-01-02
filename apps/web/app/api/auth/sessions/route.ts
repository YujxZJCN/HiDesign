import { NextResponse } from 'next/server';
import {
  isCurrentOpaqueSessionId,
  listUserSessions,
  resolveRequestUser,
  revokeOtherUserSessions,
  revokeUserSessionById,
  SESSION_COOKIE_NAME,
} from '@hidesign/db';
import {
  getRequestSessionToken,
  handleAuthRouteError,
  isHttpsRequest,
  localizeRequestError,
} from '../../../../src/lib/authz';
import { revokeCollabUser } from '../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const token = getRequestSessionToken(request);
    const sessions = await listUserSessions(user, token);
    return NextResponse.json({ sessions }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '获取活跃会话失败', request);
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const token = getRequestSessionToken(request);
    const url = new URL(request.url);
    const scope = url.searchParams.get('scope')?.trim();
    const sessionId = url.searchParams.get('sessionId')?.trim();

    if (scope === 'others') {
      const revokedCount = await revokeOtherUserSessions(user, token);
      if (revokedCount > 0) {
        revokeCollabUser(user.id, {
          disconnectRooms: true,
          closeNotifications: true,
          closeCode: 4002,
        });
      }
      const sessions = await listUserSessions(user, token);
      return NextResponse.json(
        { ok: true, revokedCount, sessions },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (!sessionId) {
      return NextResponse.json(
        { error: localizeRequestError(request, '缺少 sessionId 或 scope=others 参数') },
        { status: 400 }
      );
    }

    const revokingCurrent = isCurrentOpaqueSessionId(sessionId, token);
    const removed = await revokeUserSessionById(user, sessionId);
    if (!removed) {
      return NextResponse.json(
        { error: localizeRequestError(request, '未找到对应的登录会话') },
        { status: 404 }
      );
    }
    revokeCollabUser(user.id, {
      disconnectRooms: true,
      closeNotifications: true,
      closeCode: revokingCurrent ? 4003 : 4002,
    });
    if (revokingCurrent) {
      const res = NextResponse.json(
        { ok: true, revokedCount: 1, revokedCurrent: true, sessions: [] },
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
    }
    const sessions = await listUserSessions(user, token);
    return NextResponse.json(
      { ok: true, revokedCount: 1, revokedCurrent: false, sessions },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '注销会话失败', request);
  }
}
