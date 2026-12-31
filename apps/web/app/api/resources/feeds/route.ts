import { NextResponse } from 'next/server';
import {
  deleteWorkspaceResourceFeed,
  listWorkspaceResourceFeeds,
  resolveRequestUser,
  ResourceActionError,
  upsertWorkspaceResourceFeed,
} from '@hidesign/db';
import { checkWorkspacePermission, localizeRequestError } from '../../../../src/lib/authz';
import { publishWorkspaceResourcesUpdated } from '../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_DEFAULT_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const feeds = await listWorkspaceResourceFeeds(user.workspaceId);
    return NextResponse.json({ feeds }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const parsed = await readJsonBodyWithLimit<{
      id?: string;
      slug?: string;
      name?: string;
      description?: string;
      brandKitId?: string;
      visibility?: 'authenticated' | 'public';
      enabled?: boolean;
    }>(request, {
      maxBytes: API_BODY_LIMIT_DEFAULT_BYTES,
      invalidBodyError: '无效的品牌套装发布源数据',
    });
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const saved = await upsertWorkspaceResourceFeed({
      id: body.id,
      workspaceId: user.workspaceId,
      slug: typeof body.slug === 'string' ? body.slug : '',
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : undefined,
      brandKitId: typeof body.brandKitId === 'string' ? body.brandKitId : '',
      visibility: body.visibility === 'public' ? 'public' : 'authenticated',
      enabled: body.enabled ?? true,
      actor: {
        userId: user.id,
        userName: user.name,
        role: user.role,
        isWorkspaceOwner: user.isWorkspaceOwner,
      },
    });

    publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: 'feed_upserted',
      brandKitId: saved.brandKitId,
      senderUserId: user.id,
    });

    return NextResponse.json(
      {
        feed: saved,
        internalUri: `hidesign://feed/${saved.slug}`,
      },
      { status: body.id ? 200 : 201 }
    );
  } catch (err) {
    if (err instanceof ResourceActionError) {
      return NextResponse.json(
        { error: localizeRequestError(request, err.message), code: err.code },
        { status: err.status }
      );
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 400 });
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const url = new URL(request.url);
    let targetId = url.searchParams.get('id')?.trim() || '';
    if (!targetId) {
      const parsed = await readJsonBodyWithLimit<{ id?: string }>(request, {
        maxBytes: API_BODY_LIMIT_DEFAULT_BYTES,
        invalidBodyError: '无效的删除请求',
      });
      if (parsed.ok && typeof parsed.data.id === 'string') {
        targetId = parsed.data.id.trim();
      }
    }
    if (!targetId) {
      return NextResponse.json(
        { error: localizeRequestError(request, '缺少要移除的订阅源 ID') },
        { status: 400 }
      );
    }

    const ok = await deleteWorkspaceResourceFeed(targetId, user.workspaceId, {
      userId: user.id,
      userName: user.name,
      role: user.role,
      isWorkspaceOwner: user.isWorkspaceOwner,
    });
    if (!ok) {
      return NextResponse.json(
        { error: localizeRequestError(request, '目标品牌套装订阅源不存在') },
        { status: 404 }
      );
    }

    publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: 'feed_deleted',
      senderUserId: user.id,
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof ResourceActionError) {
      return NextResponse.json(
        { error: localizeRequestError(request, err.message), code: err.code },
        { status: err.status }
      );
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 400 });
  }
}
