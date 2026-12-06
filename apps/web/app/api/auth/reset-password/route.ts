import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  getAuthMode,
  resetPasswordWithToken,
  SESSION_COOKIE_NAME,
  verifyPasswordResetToken,
} from '@hidesign/db';
import { handleAuthRouteError, isHttpsRequest } from '../../../../src/lib/authz';
import { revokeCollabUser } from '../../../../src/lib/collabHub';
import { extractClientIp } from '../../../../src/lib/requestClientIp';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (getAuthMode() !== 'accounts') {
    return NextResponse.json(
      { valid: false, error: '当前鉴权模式未开启多账号体系', code: 'ACCOUNTS_MODE_DISABLED' },
      { status: 403 }
    );
  }
  const url = new URL(request.url);
  const token = url.searchParams.get('token') || '';
  const result = await verifyPasswordResetToken(token);
  return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  try {
    if (getAuthMode() !== 'accounts') {
      return NextResponse.json(
        { error: '当前鉴权模式未开启多账号体系', code: 'ACCOUNTS_MODE_DISABLED' },
        { status: 403 }
      );
    }

    const clientIp = extractClientIp(request);
    const rl = await checkRateLimit(`auth:reset:${clientIp}`, 10, 60);
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: '尝试过于频繁，请稍后再试' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    let body: { token?: string; newPassword?: string };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
      body = parsed as { token?: string; newPassword?: string };
    } catch {
      return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
    }

    const result = await resetPasswordWithToken({
      token: body.token || '',
      newPassword: body.newPassword || '',
    });

    // Immediately terminate all active WS/SSE collab rooms, notification streams, and prior WS tickets
    revokeCollabUser(result.userId);

    const res = NextResponse.json({
      ok: true,
      revokedSessions: result.revokedSessions,
      message: '密码已成功重置，请使用新密码登录。',
    });
    res.cookies.set(SESSION_COOKIE_NAME, '', {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttpsRequest(request),
      path: '/',
      maxAge: 0,
    });
    return res;
  } catch (err) {
    return handleAuthRouteError(err, '重置密码失败');
  }
}
