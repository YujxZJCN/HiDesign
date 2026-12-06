import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  AuthActionError,
  getAuthMode,
  getLocalWorkspaceUser,
  loginUser,
  SESSION_COOKIE_NAME,
  unlockWithAccessPassword,
} from '@hidesign/db';
import { isHttpsRequest } from '../../../../src/lib/authz';
import { extractClientIp } from '../../../../src/lib/requestClientIp';

export const dynamic = 'force-dynamic';

function getAuthRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_AUTH_RATE_LIMIT_PER_MIN || 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 10;
}

export async function POST(request: Request) {
  try {
    const mode = getAuthMode();
    if (mode === 'none') {
      return NextResponse.json({
        user: getLocalWorkspaceUser({ authenticated: false }),
        authMode: 'none',
        authRequired: false,
      });
    }

    const clientIp = extractClientIp(request);
    const limitPerMin = getAuthRateLimitPerMin();
    const rl = await checkRateLimit(`auth:login:${clientIp}`, limitPerMin, 60);
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: '尝试过于频繁，请稍后再试' },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': String(rl.limit),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    let body: { email?: string; password?: string };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
      body = parsed as { email?: string; password?: string };
    } catch {
      return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
    }

    const isHttps = isHttpsRequest(request);

    if (mode === 'password') {
      const { user, token } = unlockWithAccessPassword(body.password || '');
      const res = NextResponse.json({ user, authMode: 'password', authRequired: true });
      res.cookies.set(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: isHttps,
        path: '/',
        maxAge: 60 * 60 * 24 * 14,
      });
      return res;
    }

    // Multi-account login (`accounts` mode) with secondary per-email throttling
    const normalizedEmail = (body.email || '').trim().toLowerCase();
    if (normalizedEmail) {
      const emailRl = await checkRateLimit(
        `auth:login:email:${normalizedEmail}`,
        Math.max(limitPerMin * 2, 15),
        60
      );
      if (!emailRl.allowed) {
        const retryAfter = Math.max(1, emailRl.resetAtEpochSec - Math.floor(Date.now() / 1000));
        return NextResponse.json(
          { error: '该账号登录尝试过于频繁，请稍后再试' },
          {
            status: 429,
            headers: {
              'Retry-After': String(retryAfter),
              'X-RateLimit-Limit': String(emailRl.limit),
              'X-RateLimit-Remaining': '0',
            },
          }
        );
      }
    }

    const { user, token } = await loginUser({
      email: body.email || '',
      password: body.password || '',
    });

    const res = NextResponse.json({ user, authMode: 'accounts', authRequired: true });
    res.cookies.set(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttps,
      path: '/',
      maxAge: 60 * 60 * 24 * 14,
    });
    return res;
  } catch (err) {
    if (err instanceof AuthActionError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.statusCode });
    }
    const msg = err instanceof Error ? err.message : '认证失败';
    const status = msg.includes('HIDESIGN_ENCRYPTION_KEY') ? 500 : 401;
    return NextResponse.json({ error: msg }, { status });
  }
}
