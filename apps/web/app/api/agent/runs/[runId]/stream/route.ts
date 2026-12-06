import { resolveRequestUser } from '@hidesign/db';
import { createAgentRunSseResponse } from '../../../../../../src/lib/agentSseResponse';

export const dynamic = 'force-dynamic';

export async function GET(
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

  const { runId } = await context.params;
  const sse = createAgentRunSseResponse({
    runId,
    workspaceId: user.workspaceId,
    requestSignal: request.signal,
    mode: 'attach',
  });

  if (!sse) {
    return new Response(JSON.stringify({ error: 'Run not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return sse;
}
