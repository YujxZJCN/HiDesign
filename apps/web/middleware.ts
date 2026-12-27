import { NextResponse, type NextRequest } from 'next/server';
import { resolveApiErrorLocale } from './src/lib/requestBodyLimit';
import { verifySameOriginWriteRequest } from './src/lib/requestOrigin';

export function middleware(request: NextRequest) {
  const check = verifySameOriginWriteRequest(request);
  if (!check.allowed) {
    const locale = resolveApiErrorLocale(request.headers);
    return NextResponse.json(
      {
        error:
          locale === 'en'
            ? 'Cross-origin request blocked by security policy (Origin/Host mismatch)'
            : '跨站请求已被安全策略拦截（Origin/Host 不同源）',
        code: 'CSRF_ORIGIN_MISMATCH',
      },
      {
        status: 403,
        headers: { 'Cache-Control': 'no-store' },
      }
    );
  }
  return NextResponse.next();
}

export const config = {
  matcher: ['/api/:path*'],
};
