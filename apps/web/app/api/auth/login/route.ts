import { NextResponse } from 'next/server';
import { checkRateLimit, peekRateLimit } from '@hidesign/agent-core';
import {
  AuthActionError,
  getAuthMode,
  getLocalWorkspaceUser,
  loginUser,
  SESSION_COOKIE_NAME,
  unlockWithAccessPassword,
} from '@hidesign/db';
import { isHttpsRequest, localizeRequestError } from '../../../../src/lib/authz';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';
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
        { error: localizeRequestError(request, '尝试过于频繁，请稍后再试') },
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

    const parsedBody = await readJsonBodyWithLimit<{ email?: string; password?: string }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '请求格式不正确',
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;

    const isHttps = isHttpsRequest(request);

    if (mode === 'password') {
      // Secondary global failed-password backoff protects single-password deployments against distributed multi-IP brute force.
      // Check active failure lockout BEFORE evaluating unlockWithAccessPassword so locked windows never expose a 200-vs-429 oracle.
      const globalFailLimit = Math.max(limitPerMin * 4, 20);
      const [globalFailPeek, globalCheck] = await Promise.all([
        peekRateLimit('auth:login:pw-global-fail', globalFailLimit, 60),
        checkRateLimit('auth:login:pw-global-check', globalFailLimit * 4, 60),
      ]);
      if (!globalFailPeek.allowed || !globalCheck.allowed) {
        const blocked = !globalFailPeek.allowed ? globalFailPeek : globalCheck;
        const retryAfter = Math.max(1, blocked.resetAtEpochSec - Math.floor(Date.now() / 1000));
        return NextResponse.json(
          { error: localizeRequestError(request, '尝试过于频繁，请稍后再试') },
          {
            status: 429,
            headers: {
              'Retry-After': String(retryAfter),
              'X-RateLimit-Limit': String(blocked.limit),
              'X-RateLimit-Remaining': '0',
            },
          }
        );
      }

      try {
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
      } catch (pwErr) {
        const globalFailRl = await checkRateLimit(
          'auth:login:pw-global-fail',
          globalFailLimit,
          60
        );
        if (!globalFailRl.allowed) {
          const retryAfter = Math.max(
            1,
            globalFailRl.resetAtEpochSec - Math.floor(Date.now() / 1000)
          );
          return NextResponse.json(
            { error: localizeRequestError(request, '尝试过于频繁，请稍后再试') },
            {
              status: 429,
              headers: {
                'Retry-After': String(retryAfter),
                'X-RateLimit-Limit': String(globalFailRl.limit),
                'X-RateLimit-Remaining': '0',
              },
            }
          );
        }
        throw pwErr;
      }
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
          { error: localizeRequestError(request, '该账号登录尝试过于频繁，请稍后再试') },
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
      return NextResponse.json(
        { error: localizeRequestError(request, err.message), code: err.code },
        { status: err.statusCode }
      );
    }
    const msg = err instanceof Error ? err.message : '认证失败';
    const status = msg.includes('HIDESIGN_ENCRYPTION_KEY') ? 500 : 401;
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status });
  }
}
