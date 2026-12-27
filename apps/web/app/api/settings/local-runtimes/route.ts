import { NextResponse } from 'next/server';
import { detectLocalCliRuntimes } from '@hidesign/agent-core';
import { resolveRequestUser } from '@hidesign/db';
import { checkWorkspacePermission } from '../../../../src/lib/authz';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const denied = checkWorkspacePermission(user, 'vault:manage', request);
  if (denied) return denied;

  const url = new URL(request.url);
  const forceRefresh = url.searchParams.get('refresh') === '1';
  const result = await detectLocalCliRuntimes({ forceRefresh });

  return NextResponse.json(result, {
    headers: {
      'Cache-Control': 'no-store',
    },
  });
}
