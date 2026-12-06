import { NextResponse } from 'next/server';
import {
  getAuthMode,
  isAuthRequired,
  parseCookieHeader,
  resolveRequestUser,
  revokeSessionToken,
  SESSION_COOKIE_NAME,
} from '@hidesign/db';

import { isHttpsRequest } from '../../../../src/lib/authz';
import { revokeCollabUser } from '../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const user = await resolveRequestUser(request).catch(() => null);
  const token = parseCookieHeader(request.headers.get('cookie'), SESSION_COOKIE_NAME);
  await revokeSessionToken(token);
  if (user && !user.isGuest) {
    // Invalidate prior WS tickets & prompt any active socket to re-verify session (4002 lets other devices re-mint cleanly)
    revokeCollabUser(user.id, {
      disconnectRooms: true,
      closeNotifications: true,
      closeCode: 4002,
    });
  }
  const isHttps = isHttpsRequest(request);
  const res = NextResponse.json({
    ok: true,
    authMode: getAuthMode(),
    authRequired: isAuthRequired(),
  });
  res.cookies.set(SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttps,
    path: '/',
    maxAge: 0,
  });
  return res;
}
