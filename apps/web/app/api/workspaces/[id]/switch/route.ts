import { NextResponse } from 'next/server';
import {
  getPersistentWorkspaceUsage,
  getWorkspaceByokStatus,
  listUserWorkspaces,
  resolveRequestUser,
  switchUserWorkspace,
} from '@hidesign/db';
import { getRequestSessionToken, handleAuthRouteError } from '../../../../../src/lib/authz';
import { enrichVaultStatus } from '../../../../../src/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;
    const sessionToken = getRequestSessionToken(request) || '';

    const nextUser = await switchUserWorkspace(user, id, sessionToken);
    const [workspaces, rawVault, usage] = await Promise.all([
      listUserWorkspaces(nextUser),
      getWorkspaceByokStatus(nextUser.workspaceId),
      getPersistentWorkspaceUsage(nextUser.workspaceId),
    ]);

    return NextResponse.json(
      {
        user: nextUser,
        workspaces,
        vault: enrichVaultStatus(rawVault),
        usage,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return handleAuthRouteError(err, '切换空间失败', request);
  }
}
