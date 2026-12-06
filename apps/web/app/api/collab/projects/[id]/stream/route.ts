import { getProjectById, projectExistsInWorkspace, resolveRequestUser } from '@hidesign/db';
import {
  computeCollaboratorColor,
  hasWorkspacePermission,
  type StageMode,
} from '@hidesign/shared';
import { joinCollabRoom, touchCollabPeer } from '../../../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { id } = await context.params;
  const url = new URL(request.url);
  const rawStage = url.searchParams.get('stage');
  const explicitStage: StageMode | null =
    rawStage === 'idea' || rawStage === 'sketch' || rawStage === 'prototype' ? rawStage : null;
  const explicitScreen = url.searchParams.get('screen') || undefined;

  let stage: StageMode;
  let screenFilePath: string | undefined;
  let projectId: string;
  if (explicitStage && (explicitStage !== 'prototype' || explicitScreen)) {
    const exists = await projectExistsInWorkspace(id, user.workspaceId);
    if (!exists) {
      return new Response(JSON.stringify({ error: 'Project not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    projectId = id;
    stage = explicitStage;
    screenFilePath = explicitScreen;
  } else {
    const project = await getProjectById(id, user.workspaceId);
    if (!project) {
      return new Response(JSON.stringify({ error: 'Project not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    projectId = project.id;
    stage = explicitStage ?? project.activeStage;
    screenFilePath = explicitScreen || project.activeScreenFilePath;
  }

  const clientId =
    (url.searchParams.get('clientId') || '').trim().slice(0, 80) ||
    `sse-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const canWrite = hasWorkspacePermission(user.role, 'project:write', {
    isWorkspaceOwner: user.isWorkspaceOwner,
  });
  const color = computeCollaboratorColor(user.id || user.email || user.name);
  const encoder = new TextEncoder();

  let leaveRoom: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        leaveRoom?.();
        leaveRoom = null;
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      const sendSseChunk = (chunk: Uint8Array, opts?: { droppable?: boolean }): boolean => {
        if (closed) return false;
        // Drop ephemeral cursor frames if ReadableStream controller backpressure is saturated
        if (
          opts?.droppable &&
          typeof controller.desiredSize === 'number' &&
          controller.desiredSize <= 0
        ) {
          return true;
        }
        try {
          controller.enqueue(chunk);
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      const send = (msg: unknown, opts?: { droppable?: boolean }): boolean => {
        if (closed) return false;
        return sendSseChunk(encoder.encode(`data: ${JSON.stringify(msg)}\n\n`), opts);
      };

      leaveRoom = joinCollabRoom({
        clientId,
        workspaceId: user.workspaceId,
        projectId,
        userId: user.id,
        userName: user.name || user.email || '成员',
        ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
        role: user.role,
        isWorkspaceOwner: user.isWorkspaceOwner,
        canWrite,
        color,
        stage,
        screenFilePath,
        transport: 'sse',
        send,
        sendSseChunk,
        close: cleanup,
      });

      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          // Skip enqueueing heartbeat comment if stream backpressure is already saturated
          if (typeof controller.desiredSize !== 'number' || controller.desiredSize > 0) {
            controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
          }
          touchCollabPeer(user.workspaceId, projectId, clientId);
        } catch {
          cleanup();
        }
      }, 20_000);
      if (typeof heartbeat.unref === 'function') {
        heartbeat.unref();
      }

      request.signal.addEventListener('abort', cleanup, { once: true });
    },
    cancel() {
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      leaveRoom?.();
      leaveRoom = null;
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
