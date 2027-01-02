import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  getAuthMode,
  resetPasswordWithToken,
  SESSION_COOKIE_NAME,
  verifyPasswordResetToken,
} from '@hidesign/db';
import { resolveRequestUiLocale } from '@hidesign/shared';
import { handleAuthRouteError, isHttpsRequest, localizeRequestError } from '../../../../src/lib/authz';
import { revokeCollabUser } from '../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';
import { extractClientIp } from '../../../../src/lib/requestClientIp';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  if (getAuthMode() !== 'accounts') {
    return NextResponse.json(
      {
        valid: false,
        error: localizeRequestError(request, '当前鉴权模式未开启多账号体系'),
        code: 'ACCOUNTS_MODE_DISABLED',
      },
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
        {
          error: localizeRequestError(request, '当前鉴权模式未开启多账号体系'),
          code: 'ACCOUNTS_MODE_DISABLED',
        },
        { status: 403 }
      );
    }

    const clientIp = extractClientIp(request);
    const rl = await checkRateLimit(`auth:reset:${clientIp}`, 10, 60);
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '尝试过于频繁，请稍后再试') },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<{ token?: string; newPassword?: string }>(
      request,
      {
        maxBytes: API_BODY_LIMIT_AUTH_BYTES,
        invalidBodyError: '请求格式不正确',
      }
    );
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;

    const result = await resetPasswordWithToken({
      token: body.token || '',
      newPassword: body.newPassword || '',
      locale: resolveRequestUiLocale(request.headers),
    });

    // Immediately terminate all active WS/SSE collab rooms, notification streams, and prior WS tickets
    revokeCollabUser(result.userId);

    const res = NextResponse.json({
      ok: true,
      revokedSessions: result.revokedSessions,
      message: localizeRequestError(request, '密码已成功重置，请使用新密码登录。'),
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
    return handleAuthRouteError(err, '重置密码失败', request);
  }
}
