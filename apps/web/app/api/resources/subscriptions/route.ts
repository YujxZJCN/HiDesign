import { NextResponse } from 'next/server';
import {
  checkRateLimit,
  loadAssetCatalog,
  subscribeAndSyncBrandKitFeed,
} from '@hidesign/agent-core';
import {
  deleteWorkspaceResourceSubscription,
  listWorkspaceBrandKits,
  listWorkspaceResourceSubscriptions,
  listWorkspaceResources,
  resolveRequestUser,
  ResourceActionError,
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
    const subscriptions = await listWorkspaceResourceSubscriptions(user.workspaceId);
    return NextResponse.json(
      { subscriptions },
      { headers: { 'Cache-Control': 'no-store' } }
    );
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

    const rl = await checkRateLimit(`resources:sub:${user.workspaceId}`, 20, 60_000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: localizeRequestError(request, '套装订阅同步过于频繁，请稍后再试') },
        { status: 429 }
      );
    }

    const parsed = await readJsonBodyWithLimit<{
      url?: string;
      name?: string;
      autoSync?: boolean;
    }>(request, {
      maxBytes: API_BODY_LIMIT_DEFAULT_BYTES,
      invalidBodyError: '无效的品牌套装订阅请求',
    });
    if (!parsed.ok) return parsed.response;

    const result = await subscribeAndSyncBrandKitFeed({
      workspaceId: user.workspaceId,
      url: parsed.data.url,
      name: parsed.data.name,
      autoSync: parsed.data.autoSync,
      actor: {
        userId: user.id,
        userName: user.name,
        role: user.role,
        isWorkspaceOwner: user.isWorkspaceOwner,
        isAuthenticated: !user.isGuest,
      },
    });

    publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: 'subscription_synced',
      brandKitId: result.brandKit.id,
      senderUserId: user.id,
    });

    const [resources, brandKits, subscriptions, catalog] = await Promise.all([
      listWorkspaceResources({ workspaceId: user.workspaceId, includeRefCounts: true }),
      listWorkspaceBrandKits(user.workspaceId),
      listWorkspaceResourceSubscriptions(user.workspaceId),
      loadAssetCatalog(user.workspaceId),
    ]);

    return NextResponse.json(
      {
        ...result,
        resources,
        brandKits,
        subscriptions,
        catalog,
      },
      { status: 201 }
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

export async function PUT(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const parsed = await readJsonBodyWithLimit<{ subscriptionId?: string }>(request, {
      maxBytes: API_BODY_LIMIT_DEFAULT_BYTES,
      invalidBodyError: '无效的订阅同步请求',
    });
    const subId = parsed.ok ? parsed.data.subscriptionId?.trim() : undefined;

    const allSubs = await listWorkspaceResourceSubscriptions(user.workspaceId);
    const targets = subId ? allSubs.filter((s) => s.id === subId) : allSubs;
    if (subId && targets.length === 0) {
      return NextResponse.json(
        { error: localizeRequestError(request, '目标品牌套装订阅记录不存在') },
        { status: 404 }
      );
    }

    const results = [];
    for (const sub of targets) {
      const r = await subscribeAndSyncBrandKitFeed({
        workspaceId: user.workspaceId,
        subscriptionId: sub.id,
        url: sub.url,
        actor: {
          userId: user.id,
          userName: user.name,
          role: user.role,
          isWorkspaceOwner: user.isWorkspaceOwner,
          isAuthenticated: !user.isGuest,
        },
      });
      results.push(r);
    }

    publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: 'subscription_resynced',
      senderUserId: user.id,
    });

    const [resources, brandKits, subscriptions, catalog] = await Promise.all([
      listWorkspaceResources({ workspaceId: user.workspaceId, includeRefCounts: true }),
      listWorkspaceBrandKits(user.workspaceId),
      listWorkspaceResourceSubscriptions(user.workspaceId),
      loadAssetCatalog(user.workspaceId),
    ]);

    return NextResponse.json({
      results,
      resources,
      brandKits,
      subscriptions,
      catalog,
    });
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
        invalidBodyError: '无效的取消订阅请求',
      });
      if (parsed.ok && typeof parsed.data.id === 'string') {
        targetId = parsed.data.id.trim();
      }
    }
    if (!targetId) {
      return NextResponse.json(
        { error: localizeRequestError(request, '缺少要取消的品牌套装订阅 ID') },
        { status: 400 }
      );
    }

    const ok = await deleteWorkspaceResourceSubscription(targetId, user.workspaceId);
    if (!ok) {
      return NextResponse.json(
        { error: localizeRequestError(request, '目标品牌套装订阅记录不存在') },
        { status: 404 }
      );
    }

    publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: 'subscription_deleted',
      senderUserId: user.id,
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 400 });
  }
}
