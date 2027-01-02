import { NextResponse } from 'next/server';
import {
  checkRateLimit,
  createAndSyncSubscription,
  deleteWorkspaceSubscription,
  listWorkspaceSubscriptions,
  loadAssetCatalog,
  syncAllWorkspaceSubscriptions,
  syncDueWorkspaceSubscriptions,
  syncWorkspaceSubscription,
  updateWorkspaceSubscription,
} from '@hidesign/agent-core';
import { resolveRequestUser } from '@hidesign/db';
import type {
  CreateDesignSystemSubscriptionRequest,
  UpdateDesignSystemSubscriptionRequest,
} from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../../src/lib/authz';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

function getSubscriptionsRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_ASSETS_SUB_RATE_LIMIT_PER_MIN || 20);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 20;
}

function mapSubscriptionErrorStatus(msg: string): number {
  if (msg.startsWith('Forbidden')) return 403;
  if (msg.includes('未找到') && !msg.includes('未找到可识别')) return 404;
  if (
    msg.includes('SSRF') ||
    msg.includes('格式不正确') ||
    msg.includes('仅支持') ||
    msg.includes('请输入') ||
    msg.includes('已订阅') ||
    msg.includes('最多添加') ||
    msg.includes('解析失败') ||
    msg.includes('未能识别') ||
    msg.includes('无法识别') ||
    msg.includes('HTML 网页') ||
    msg.includes('未在 GitHub 仓库') ||
    msg.includes('未发现可识别') ||
    msg.includes('未找到可识别') ||
    msg.startsWith('Invalid')
  ) {
    return 400;
  }
  if (
    msg.includes('超时') ||
    msg.includes('HTTP ') ||
    msg.includes('无法拉取') ||
    msg.includes('无法连接') ||
    msg.includes('网络请求失败') ||
    msg.includes('频率受限') ||
    msg.includes('fetch failed')
  ) {
    return 502;
  }
  return 500;
}

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const subscriptions = await listWorkspaceSubscriptions(user.workspaceId);
    return NextResponse.json({ subscriptions });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const rl = await checkRateLimit(
      `assets:subscriptions:${user.workspaceId}`,
      getSubscriptionsRateLimitPerMin(),
      60
    );
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '订阅操作过于频繁，请稍后再试') },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': String(rl.limit),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<Record<string, unknown>>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: 'Invalid JSON request body',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;

    if (body.action === 'sync') {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) {
        return NextResponse.json({ error: localizeRequestError(request, '缺少订阅 ID') }, { status: 400 });
      }
      try {
        const result = await syncWorkspaceSubscription(id, user.workspaceId);
        const [subscriptions, catalog] = await Promise.all([
          listWorkspaceSubscriptions(user.workspaceId),
          loadAssetCatalog(user.workspaceId),
        ]);
        return NextResponse.json({ result, subscriptions, catalog });
      } catch (syncErr) {
        const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
        const subscriptions = await listWorkspaceSubscriptions(user.workspaceId).catch(() => undefined);
        return NextResponse.json(
          {
            error: localizeRequestError(request, msg),
            ...(subscriptions ? { subscriptions } : {}),
          },
          { status: mapSubscriptionErrorStatus(msg) }
        );
      }
    }

    if (body.action === 'sync-all') {
      const out = await syncAllWorkspaceSubscriptions(user.workspaceId);
      return NextResponse.json(out);
    }

    if (body.action === 'sync-due') {
      const staleAfterMs =
        typeof body.staleAfterMs === 'number' && Number.isFinite(body.staleAfterMs) && body.staleAfterMs >= 0
          ? body.staleAfterMs
          : undefined;
      const out = await syncDueWorkspaceSubscriptions(user.workspaceId, { staleAfterMs });
      return NextResponse.json(out);
    }

    const createReq = body as unknown as CreateDesignSystemSubscriptionRequest;
    if (!createReq.url?.trim()) {
      return NextResponse.json({ error: localizeRequestError(request, '请输入设计规范订阅地址') }, { status: 400 });
    }

    const out = await createAndSyncSubscription(createReq, user.workspaceId);
    return NextResponse.json(out, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: mapSubscriptionErrorStatus(msg) });
  }
}

export async function PUT(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const parsedBody = await readJsonBodyWithLimit<UpdateDesignSystemSubscriptionRequest>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: 'Invalid JSON request body',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;

    if (!body.id?.trim()) {
      return NextResponse.json({ error: localizeRequestError(request, '缺少订阅 ID') }, { status: 400 });
    }

    try {
      const out = await updateWorkspaceSubscription(body, user.workspaceId);
      return NextResponse.json(out);
    } catch (updateErr) {
      const msg = updateErr instanceof Error ? updateErr.message : String(updateErr);
      const subscriptions = await listWorkspaceSubscriptions(user.workspaceId).catch(() => undefined);
      return NextResponse.json(
        {
          error: localizeRequestError(request, msg),
          ...(subscriptions ? { subscriptions } : {}),
        },
        { status: mapSubscriptionErrorStatus(msg) }
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: mapSubscriptionErrorStatus(msg) });
  }
}

export async function PATCH(request: Request) {
  return PUT(request);
}

export async function DELETE(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const url = new URL(request.url);
    const id = (url.searchParams.get('id') || '').trim();
    if (!id) {
      return NextResponse.json({ error: localizeRequestError(request, '缺少订阅 ID') }, { status: 400 });
    }
    const removeItems = url.searchParams.get('removeItems') !== 'false';
    const out = await deleteWorkspaceSubscription(id, user.workspaceId, { removeItems });
    if (!out.removed) {
      return NextResponse.json({ error: localizeRequestError(request, '未找到对应的设计规范订阅') }, { status: 404 });
    }
    return NextResponse.json({ ok: true, ...out });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: mapSubscriptionErrorStatus(msg) });
  }
}
