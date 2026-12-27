import { NextResponse } from 'next/server';
import {
  createWorkspaceBrandAsset,
  listWorkspaceBrandAssets,
  resolveRequestUser,
} from '@hidesign/db';
import type { WorkspaceBrandAssetKind } from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../../src/lib/authz';
import {
  API_BODY_LIMIT_ASSETS_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const assets = await listWorkspaceBrandAssets(user.workspaceId);
    return NextResponse.json({ assets });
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
      kind?: string;
      name?: string;
      dataUrl?: string;
      fontFamily?: string;
      fontWeight?: string;
      fontStyle?: string;
    }>(request, {
      maxBytes: API_BODY_LIMIT_ASSETS_BYTES,
      invalidBodyError: '无效的品牌资产上传数据',
    });
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const kind: WorkspaceBrandAssetKind =
      body.kind === 'logo' || body.kind === 'font' ? body.kind : 'image';

    if (typeof body.dataUrl !== 'string' || !body.dataUrl.trim()) {
      return NextResponse.json(
        { error: localizeRequestError(request, '品牌资产必须为有效的 Base64 Data URL 格式') },
        { status: 400 }
      );
    }

    let created;
    try {
      created = await createWorkspaceBrandAsset({
        workspaceId: user.workspaceId,
        kind,
        name: typeof body.name === 'string' ? body.name : '',
        dataUrl: body.dataUrl,
        fontFamily: typeof body.fontFamily === 'string' ? body.fontFamily : undefined,
        fontWeight: typeof body.fontWeight === 'string' ? body.fontWeight : undefined,
        fontStyle: typeof body.fontStyle === 'string' ? body.fontStyle : undefined,
        createdByUserId: user.id,
        createdByName: user.name,
      });
    } catch (valErr) {
      const msg = valErr instanceof Error ? valErr.message : String(valErr);
      return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: 400 });
    }

    return NextResponse.json({ asset: created }, { status: 201 });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}
