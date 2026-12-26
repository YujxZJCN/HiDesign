import { NextResponse } from 'next/server';
import { projectExistsInWorkspace, resolveRequestUser } from '@hidesign/db';
import { issueCollabTicket } from '../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsedBody = await readJsonBodyWithLimit<{ projectId?: string }>(request, {
    maxBytes: API_BODY_LIMIT_AUTH_BYTES,
    invalidBodyError: 'Invalid JSON body',
  });
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.data;

  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  if (!projectId) {
    return NextResponse.json({ error: 'Missing projectId' }, { status: 400 });
  }

  const exists = await projectExistsInWorkspace(projectId, user.workspaceId);
  if (!exists) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }

  const issued = issueCollabTicket(user, projectId);
  return NextResponse.json(
    {
      ticket: issued.ticket,
      wsPath: '/api/collab/ws',
      wsAvailable: issued.wsAvailable,
      canWrite: issued.canWrite,
      color: issued.color,
      workspaceId: user.workspaceId,
      projectId,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
