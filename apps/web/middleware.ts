import { NextResponse, type NextRequest } from 'next/server';
import { verifySameOriginWriteRequest } from './src/lib/requestOrigin';

export function middleware(request: NextRequest) {
  const check = verifySameOriginWriteRequest(request);
  if (!check.allowed) {
    return NextResponse.json(
      {
        error: '跨站请求已被安全策略拦截（Origin/Host 不同源）',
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
