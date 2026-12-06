import { NextResponse } from 'next/server';
import { projectExistsInWorkspace, resolveRequestUser } from '@hidesign/db';
import type { CollabClientMessage } from '@hidesign/shared';
import { checkWorkspacePermission } from '../../../../../../src/lib/authz';
import { handleCollabClientMessage, isCollabPeerJoined } from '../../../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await context.params;

  let body: { clientId?: string; message?: CollabClientMessage };
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    body = parsed as { clientId?: string; message?: CollabClientMessage };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const clientId = typeof body.clientId === 'string' ? body.clientId.trim().slice(0, 80) : '';
  if (!clientId || !body.message || typeof body.message !== 'object') {
    return NextResponse.json({ error: 'Missing clientId or message' }, { status: 400 });
  }

  // Fast path: if this authenticated user's clientId is already actively joined in the live
  // room for `(workspaceId, id)`, skip redundant project store/DB lookups on every cursor/op POST.
  if (!isCollabPeerJoined(user.workspaceId, id, clientId, user.id)) {
    const exists = await projectExistsInWorkspace(id, user.workspaceId);
    if (!exists) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }
  }

  // Enforce RBAC explicitly on HTTP fallback publish too
  if (body.message.type === 'sketch_ops') {
    const denied = checkWorkspacePermission(user, 'project:write');
    if (denied) return denied;
  }

  const result = handleCollabClientMessage(
    user.workspaceId,
    id,
    clientId,
    body.message,
    user.id
  );
  if (!result.ok) {
    const status = result.reason === 'FORBIDDEN' ? 403 : result.reason === 'NOT_JOINED' ? 409 : 400;
    return NextResponse.json({ ok: false, code: result.reason }, { status });
  }
  return NextResponse.json({ ok: true });
}
