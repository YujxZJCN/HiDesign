import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import { getAuthMode, requestPasswordReset } from '@hidesign/db';
import { resolveRequestUiLocale } from '@hidesign/shared';
import { handleAuthRouteError, localizeRequestError } from '../../../../src/lib/authz';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';
import { extractClientIp } from '../../../../src/lib/requestClientIp';
import { resolveSafeAppOrigin } from '../../../../src/lib/requestOrigin';

export const dynamic = 'force-dynamic';

function getForgotPasswordRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_AUTH_RATE_LIMIT_PER_MIN || 5);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), 10) : 5;
}

export async function POST(request: Request) {
  try {
    if (getAuthMode() !== 'accounts') {
      return NextResponse.json(
        {
          error: localizeRequestError(request, '当前鉴权模式未开启多账号找回密码功能'),
          code: 'ACCOUNTS_MODE_DISABLED',
        },
        { status: 403 }
      );
    }

    const clientIp = extractClientIp(request);
    const limit = getForgotPasswordRateLimitPerMin();
    const ipRl = await checkRateLimit(`auth:forgot:ip:${clientIp}`, limit, 60);
    if (!ipRl.allowed) {
      const retryAfter = Math.max(1, ipRl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '请求过于频繁，请稍后再试') },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<{ email?: string }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '请求格式不正确',
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;

    const normalizedEmail = (body.email || '').trim().toLowerCase();
    if (normalizedEmail) {
      const emailRl = await checkRateLimit(`auth:forgot:email:${normalizedEmail}`, 3, 60);
      if (!emailRl.allowed) {
        const retryAfter = Math.max(1, emailRl.resetAtEpochSec - Math.floor(Date.now() / 1000));
        return NextResponse.json(
          { error: localizeRequestError(request, '该邮箱请求重置过于频繁，请稍后再试') },
          { status: 429, headers: { 'Retry-After': String(retryAfter) } }
        );
      }
    }

    const result = await requestPasswordReset({
      email: body.email || '',
      appOrigin: resolveSafeAppOrigin(request),
      locale: resolveRequestUiLocale(request.headers),
    });

    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '发送密码重置邮件失败', request);
  }
}
