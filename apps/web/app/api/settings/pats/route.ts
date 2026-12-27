import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  createPersonalAccessToken,
  listPersonalAccessTokens,
  resolveRequestUser,
} from '@hidesign/db';
import {
  hasWorkspacePermission,
  type PersonalAccessTokenScope,
} from '@hidesign/shared';
import { localizeRequestError } from '../../../../src/lib/authz';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const tokens = await listPersonalAccessTokens(user.id, user.workspaceId);
    return NextResponse.json({ tokens });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const rl = await checkRateLimit(`pat-create:${user.id}`, 15, 60_000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: localizeRequestError(request, '创建令牌过于频繁，请稍后再试') },
        { status: 429 }
      );
    }

    const parsed = await readJsonBodyWithLimit<{
      name?: string;
      scopes?: unknown;
      expiresInDays?: number | null;
    }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '无效的个人访问令牌请求数据',
    });
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const requestedWrite =
      Array.isArray(body.scopes) && body.scopes.some((s) => s === 'write');
    if (
      requestedWrite &&
      !hasWorkspacePermission(user.role, 'project:write', {
        isWorkspaceOwner: user.isWorkspaceOwner,
      })
    ) {
      return NextResponse.json(
        {
          error: localizeRequestError(
            request,
            '当前只读角色仅可创建只读（read）权限的个人访问令牌'
          ),
        },
        { status: 403 }
      );
    }

    const scopes: PersonalAccessTokenScope[] = requestedWrite
      ? ['read', 'write']
      : ['read'];

    let created;
    try {
      created = await createPersonalAccessToken({
        userId: user.id,
        workspaceId: user.workspaceId,
        name: typeof body.name === 'string' ? body.name : '',
        scopes,
        expiresInDays:
          typeof body.expiresInDays === 'number' && Number.isFinite(body.expiresInDays)
            ? body.expiresInDays
            : null,
      });
    } catch (validationErr) {
      const msg =
        validationErr instanceof Error ? validationErr.message : String(validationErr);
      return NextResponse.json(
        { error: localizeRequestError(request, msg) },
        { status: 400 }
      );
    }

    return NextResponse.json(created, {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}
