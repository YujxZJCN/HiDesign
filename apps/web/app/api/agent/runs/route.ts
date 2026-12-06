import {
  listActiveTensionShuffleJobs,
  listWorkspaceAgentRuns,
} from '@hidesign/agent-core';
import { resolveRequestUser } from '@hidesign/db';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const url = new URL(request.url);
  const projectId = url.searchParams.get('projectId') || undefined;
  const runs = await listWorkspaceAgentRuns(user.workspaceId, { projectId });
  const shuffleJobs = listActiveTensionShuffleJobs(user.workspaceId, { projectId });

  return new Response(JSON.stringify({ runs, shuffleJobs }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}
