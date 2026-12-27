import { NextResponse } from 'next/server';
import { resolveRequestUser, revokePersonalAccessToken } from '@hidesign/db';
import { localizeRequestError } from '../../../../../src/lib/authz';

export const dynamic = 'force-dynamic';

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;
    const revoked = await revokePersonalAccessToken(id, user.id, user.workspaceId);
    if (!revoked) {
      return NextResponse.json(
        { error: localizeRequestError(request, '未找到该个人访问令牌或已撤销') },
        { status: 404 }
      );
    }
    return NextResponse.json({ ok: true, id });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}
