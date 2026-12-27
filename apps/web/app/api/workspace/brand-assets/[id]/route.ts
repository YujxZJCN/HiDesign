import { NextResponse } from 'next/server';
import { deleteWorkspaceBrandAsset, resolveRequestUser } from '@hidesign/db';
import { checkWorkspacePermission, localizeRequestError } from '../../../../../src/lib/authz';

export const dynamic = 'force-dynamic';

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
    const ok = await deleteWorkspaceBrandAsset(id, user.workspaceId);
    if (!ok) {
      return NextResponse.json({ error: 'Brand asset not found' }, { status: 404 });
    }
    return NextResponse.json({ ok: true, id });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}
