import { NextResponse } from 'next/server';
import { resolveRequestUser, updateUserProfile } from '@hidesign/db';
import { handleAuthRouteError } from '../../../../src/lib/authz';
import { updateCollabUserPresenceProfile } from '../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

export async function PATCH(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    let body: { name?: string; avatarUrl?: string | null };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
      }
      body = parsed as { name?: string; avatarUrl?: string | null };
    } catch {
      return NextResponse.json({ error: '请求格式不正确' }, { status: 400 });
    }

    const updated = await updateUserProfile(user, {
      name: body.name,
      avatarUrl: body.avatarUrl,
    });
    updateCollabUserPresenceProfile(updated.id, {
      userName: updated.name,
      avatarUrl: updated.avatarUrl ?? null,
    });
    return NextResponse.json({ user: updated }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '更新个人资料失败');
  }
}
