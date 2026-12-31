import { NextResponse } from 'next/server';
import {
  listWorkspaceBrandKits,
  resolveRequestUser,
  ResourceActionError,
  upsertWorkspaceBrandKit,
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
    const brandKits = await listWorkspaceBrandKits(user.workspaceId);
    return NextResponse.json({ brandKits }, { headers: { 'Cache-Control': 'no-store' } });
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
      name?: string;
      slugHint?: string;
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
      id: body.id,
      workspaceId: user.workspaceId,
      name: typeof body.name === 'string' ? body.name : '',
      slugHint: typeof body.slugHint === 'string' ? body.slugHint : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      designSystemSlug: body.designSystemSlug,
      resourceUris: Array.isArray(body.resourceUris) ? body.resourceUris : [],
      tags: Array.isArray(body.tags) ? body.tags : undefined,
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
      action: 'brand_kit_upserted',
      brandKitId: saved.id,
      senderUserId: user.id,
    });

    return NextResponse.json({ brandKit: saved }, { status: body.id ? 200 : 201 });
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
