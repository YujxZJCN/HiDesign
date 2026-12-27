import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  AuthActionError,
  getAuthMode,
  registerUser,
  SESSION_COOKIE_NAME,
} from '@hidesign/db';
import { resolveRequestUiLocale } from '@hidesign/shared';
import { isHttpsRequest, localizeRequestError } from '../../../../src/lib/authz';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';
import { extractClientIp } from '../../../../src/lib/requestClientIp';

export const dynamic = 'force-dynamic';

function getRegisterRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_AUTH_REGISTER_RATE_LIMIT_PER_MIN || 5);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 5;
}

export async function POST(request: Request) {
  try {
    const mode = getAuthMode();
    if (mode !== 'accounts') {
      return NextResponse.json(
        { error: localizeRequestError(request, '当前鉴权模式未开启多账号注册'), code: 'ACCOUNTS_MODE_DISABLED' },
        { status: 403 }
      );
    }

    const clientIp = extractClientIp(request);
    const rl = await checkRateLimit(`auth:register:${clientIp}`, getRegisterRateLimitPerMin(), 60);
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '注册请求过于频繁，请稍后再试') },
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

    const parsedBody = await readJsonBodyWithLimit<{
      name?: string;
      email?: string;
      password?: string;
      inviteCode?: string;
      preferredLocale?: string;
    }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '请求格式不正确',
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;

    const { user, token } = await registerUser({
      name: body.name,
      email: body.email || '',
      password: body.password || '',
      inviteCode: body.inviteCode,
      preferredLocale: resolveRequestUiLocale(request.headers, body.preferredLocale),
    });

    const isHttps = isHttpsRequest(request);

    const res = NextResponse.json(
      { user, authMode: 'accounts', authRequired: true },
      { status: 201 }
    );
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
    const msg = err instanceof Error ? err.message : '注册失败';
    const status = msg.includes('HIDESIGN_ENCRYPTION_KEY') ? 500 : 400;
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status });
  }
}
