import { NextResponse } from 'next/server';
import {
  clearReadUserNotifications,
  deleteUserNotification,
  getAuthMode,
  listUserNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  resolveRequestUser,
} from '@hidesign/db';
import { localizeRequestError } from '../../../src/lib/authz';
import { publishRealtimeUserNotificationsSync } from '../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (getAuthMode() !== 'accounts' || user.isGuest) {
    return NextResponse.json(
      { notifications: [], unreadCount: 0 },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const url = new URL(request.url);
  const workspaceId = url.searchParams.get('workspaceId')?.trim() || undefined;
  const limitRaw = Number(url.searchParams.get('limit') || 50);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 50;

  const data = await listUserNotifications(user.id, { workspaceId, limit });
  return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
}

export async function PATCH(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (getAuthMode() !== 'accounts' || user.isGuest) {
    return NextResponse.json({ ok: true, notifications: [], unreadCount: 0 });
  }

  const parsedBody = await readJsonBodyWithLimit<{
    notificationId?: string;
    read?: boolean;
    markAllRead?: boolean;
    workspaceId?: string;
  }>(request, {
    maxBytes: API_BODY_LIMIT_AUTH_BYTES,
    invalidBodyError: 'Invalid JSON body',
  });
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.data;

  if (body.markAllRead) {
    await markAllNotificationsRead(user.id, body.workspaceId?.trim() || undefined);
  } else if (typeof body.notificationId === 'string' && body.notificationId.trim()) {
    const ok = await markNotificationRead(
      user.id,
      body.notificationId.trim(),
      body.read !== false
    );
    if (!ok) {
      return NextResponse.json(
        { error: localizeRequestError(request, '通知不存在') },
        { status: 404 }
      );
    }
  } else {
    return NextResponse.json(
      { error: localizeRequestError(request, '缺少通知操作参数') },
      { status: 400 }
    );
  }

  const data = await listUserNotifications(user.id);
  publishRealtimeUserNotificationsSync(user.id, { unreadCount: data.unreadCount });
  return NextResponse.json({ ok: true, ...data });
}

export async function DELETE(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (getAuthMode() !== 'accounts' || user.isGuest) {
    return NextResponse.json({ ok: true, notifications: [], unreadCount: 0 });
  }

  const url = new URL(request.url);
  const scope = url.searchParams.get('scope')?.trim();
  const notificationId = url.searchParams.get('notificationId')?.trim();

  if (scope === 'read') {
    await clearReadUserNotifications(user.id);
  } else if (notificationId) {
    const ok = await deleteUserNotification(user.id, notificationId);
    if (!ok) {
      return NextResponse.json(
        { error: localizeRequestError(request, '通知不存在') },
        { status: 404 }
      );
    }
  } else {
    return NextResponse.json(
      { error: localizeRequestError(request, '缺少 notificationId 或 scope=read 参数') },
      { status: 400 }
    );
  }

  const data = await listUserNotifications(user.id);
  publishRealtimeUserNotificationsSync(user.id, { unreadCount: data.unreadCount });
  return NextResponse.json({ ok: true, ...data });
}
