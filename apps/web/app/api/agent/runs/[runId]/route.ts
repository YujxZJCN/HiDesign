import { cancelAgentRun } from '@hidesign/agent-core';
import { resolveRequestUser } from '@hidesign/db';
import { checkWorkspacePermission } from '../../../../../src/lib/authz';

export const dynamic = 'force-dynamic';

export async function DELETE(
  request: Request,
  context: { params: Promise<{ runId: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const denied = checkWorkspacePermission(user, 'project:write', request);
  if (denied) return denied;

  const { runId } = await context.params;
  const result = await cancelAgentRun(runId, user.workspaceId);
  return new Response(JSON.stringify(result), {
    status: result.ok ? 200 : 404,
    headers: { 'Content-Type': 'application/json' },
  });
}
