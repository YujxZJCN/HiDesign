import { NextResponse } from 'next/server';
import { resolveRequestUser, updateUserProfile } from '@hidesign/db';
import { normalizeUiLocale } from '@hidesign/shared';
import { handleAuthRouteError } from '../../../../src/lib/authz';
import { updateCollabUserPresenceProfile } from '../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_PROFILE_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function PATCH(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const parsedBody = await readJsonBodyWithLimit<{
      name?: string;
      avatarUrl?: string | null;
      preferredLocale?: string | null;
    }>(request, {
      maxBytes: API_BODY_LIMIT_PROFILE_BYTES,
      invalidBodyError: '请求格式不正确',
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;

    const updated = await updateUserProfile(user, {
      name: body.name,
      avatarUrl: body.avatarUrl,
      ...(body.preferredLocale !== undefined
        ? {
            preferredLocale:
              body.preferredLocale === null ? null : normalizeUiLocale(body.preferredLocale),
          }
        : {}),
    });
    updateCollabUserPresenceProfile(updated.id, {
      userName: updated.name,
      avatarUrl: updated.avatarUrl ?? null,
    });
    return NextResponse.json({ user: updated }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return handleAuthRouteError(err, '更新个人资料失败', request);
  }
}
