import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import { getAuthMode, requestPasswordReset } from '@hidesign/db';
import { handleAuthRouteError } from '../../../../src/lib/authz';
import { extractClientIp } from '../../../../src/lib/requestClientIp';

export const dynamic = 'force-dynamic';

function getForgotPasswordRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_AUTH_RATE_LIMIT_PER_MIN || 5);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), 10) : 5;
}

function resolveRequestOrigin(request: Request): string | undefined {
  const trustProxy = Boolean(
    (process.env.HIDESIGN_TRUST_PROXY_USER_HEADER || '').trim() ||
      /^(1|true|yes|on)$/i.test((process.env.HIDESIGN_TRUST_PROXY || '').trim())
  );
  const host =
    (trustProxy ? request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() : undefined) ||
    request.headers.get('host')?.trim();
  const proto =
    (trustProxy ? request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() : undefined) ||
    (request.url.startsWith('https://') ? 'https' : 'http');

  // Guard against Origin header poisoning: only accept Origin if its host matches the request's actual Host
  const origin = request.headers.get('origin')?.trim();
  if (origin && /^https?:\/\//i.test(origin)) {
    try {
      const parsed = new URL(origin);
      if (!host || parsed.host.toLowerCase() === host.toLowerCase()) {
        return parsed.origin;
      }
    } catch {
      // ignore malformed Origin header
    }
  }
  if (host) return `${proto}://${host}`;
  try {
    return new URL(request.url).origin;
  } catch {
    return undefined;
  }
}

export async function POST(request: Request) {
  try {
    if (getAuthMode() !== 'accounts') {
      return NextResponse.json(
        { error: '当前鉴权模式未开启多账号找回密码功能', code: 'ACCOUNTS_MODE_DISABLED' },
        { status: 403 }
      );
    }

    const clientIp = extractClientIp(request);
    const limit = getForgotPasswordRateLimitPerMin();
    const ipRl = await checkRateLimit(`auth:forgot:ip:${clientIp}`, limit, 60);
    if (!ipRl.allowed) {
      const retryAfter = Math.max(1, ipRl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: '请求过于频繁，请稍后再试' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    let body: { email?: string };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
      body = parsed as { email?: string };
    } catch {
      return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
    }

    const normalizedEmail = (body.email || '').trim().toLowerCase();
    if (normalizedEmail) {
      const emailRl = await checkRateLimit(`auth:forgot:email:${normalizedEmail}`, 3, 60);
      if (!emailRl.allowed) {
        const retryAfter = Math.max(1, emailRl.resetAtEpochSec - Math.floor(Date.now() / 1000));
        return NextResponse.json(
          { error: '该邮箱请求重置过于频繁，请稍后再试' },
          { status: 429, headers: { 'Retry-After': String(retryAfter) } }
        );
      }
    }

    const result = await requestPasswordReset({
      email: body.email || '',
      appOrigin: resolveRequestOrigin(request),
    });

    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '发送密码重置邮件失败');
  }
}
