import { NextResponse } from 'next/server';
import {
  getAuthCapabilities,
  getPersistentWorkspaceUsage,
  getWorkspaceByokStatus,
  listUserWorkspaces,
  resolveRequestUser,
} from '@hidesign/db';
import { enrichVaultStatus } from '../../../../src/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const [user, authCapabilities] = await Promise.all([
    resolveRequestUser(request),
    getAuthCapabilities(),
  ]);
  if (!user) {
    return NextResponse.json(
      {
        user: null,
        workspaces: [],
        authMode: authCapabilities.mode,
        authRequired: authCapabilities.authRequired,
        authCapabilities,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const [rawVault, usage, workspaces] = await Promise.all([
    getWorkspaceByokStatus(user.workspaceId),
    getPersistentWorkspaceUsage(user.workspaceId),
    listUserWorkspaces(user),
  ]);
  const vault = enrichVaultStatus(rawVault);
  return NextResponse.json(
    {
      user,
      workspaces,
      authMode: authCapabilities.mode,
      authRequired: authCapabilities.authRequired,
      authCapabilities,
      vault,
      usage,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
