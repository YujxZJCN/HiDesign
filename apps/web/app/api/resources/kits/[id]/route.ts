import { NextResponse } from 'next/server';
import {
  deleteWorkspaceBrandKit,
  getWorkspaceBrandKit,
  resolveRequestUser,
  ResourceActionError,
  upsertWorkspaceBrandKit,
} from '@hidesign/db';
import { checkWorkspacePermission, localizeRequestError } from '../../../../../src/lib/authz';
import { publishWorkspaceResourcesUpdated } from '../../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_DEFAULT_BYTES,
  readJsonBodyWithLimit,
} from '../../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const { id } = await context.params;
    const existing = await getWorkspaceBrandKit(id, user.workspaceId);
    if (!existing) {
      return NextResponse.json(
        { error: localizeRequestError(request, '关联的品牌套装不存在') },
        { status: 404 }
      );
    }

    const parsed = await readJsonBodyWithLimit<{
      name?: string;
      description?: string;
      designSystemSlug?: string | null;
      resourceUris?: string[];
      tags?: string[];
      isDefault?: boolean;
      officialLocked?: boolean;
      deprecated?: boolean;
    }>(request, {
      maxBytes: API_BODY_LIMIT_DEFAULT_BYTES,
      invalidBodyError: '无效的品牌套装请求数据',
    });
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const saved = await upsertWorkspaceBrandKit({
      id: existing.id,
      workspaceId: user.workspaceId,
      name: typeof body.name === 'string' && body.name.trim() ? body.name : existing.name,
      description: body.description !== undefined ? body.description : existing.description,
      designSystemSlug:
        body.designSystemSlug !== undefined ? body.designSystemSlug : existing.designSystemSlug,
      resourceUris: Array.isArray(body.resourceUris) ? body.resourceUris : existing.resourceUris,
      tags: Array.isArray(body.tags) ? body.tags : existing.tags,
      isDefault: body.isDefault,
      officialLocked: body.officialLocked,
      deprecated: body.deprecated,
      actor: {
        userId: user.id,
        userName: user.name,
        role: user.role,
        isWorkspaceOwner: user.isWorkspaceOwner,
      },
    });

    publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: 'brand_kit_updated',
      brandKitId: saved.id,
      senderUserId: user.id,
    });

    return NextResponse.json({ brandKit: saved });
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

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const { id } = await context.params;
    const ok = await deleteWorkspaceBrandKit(id, user.workspaceId, {
      userId: user.id,
      userName: user.name,
      role: user.role,
      isWorkspaceOwner: user.isWorkspaceOwner,
    });
    if (!ok) {
      return NextResponse.json(
        { error: localizeRequestError(request, '关联的品牌套装不存在') },
        { status: 404 }
      );
    }
    publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: 'brand_kit_deleted',
      brandKitId: id,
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
