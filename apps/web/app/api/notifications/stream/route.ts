import { getAuthMode, listUserWorkspaces, resolveRequestUser } from '@hidesign/db';
import { subscribeUserNotificationStream } from '../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const mode = getAuthMode();
  if (mode === 'accounts' && user.isGuest) {
    return new Response(JSON.stringify({ error: 'Notifications require sign-in' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const reqUrl = new URL(request.url);
  const requestedWs = (reqUrl.searchParams.get('ws') || '').trim();
  let streamWorkspaceId = user.workspaceId;
  if (mode === 'accounts' && requestedWs && requestedWs !== user.workspaceId) {
    const memberWorkspaces = await listUserWorkspaces(user).catch(() => []);
    if (memberWorkspaces.some((ws) => ws.id === requestedWs)) {
      streamWorkspaceId = requestedWs;
    }
  }

  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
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
        unsubscribe?.();
        unsubscribe = null;
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      const send = (msg: unknown): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(msg)}\n\n`));
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      send({ type: 'ready', userId: user.id, workspaceId: streamWorkspaceId, ts: Date.now() });
      unsubscribe = subscribeUserNotificationStream(user.id, send, cleanup, streamWorkspaceId);

      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          if (typeof controller.desiredSize !== 'number' || controller.desiredSize > 0) {
            controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
          }
        } catch {
          cleanup();
        }
      }, 25_000);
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
      unsubscribe?.();
      unsubscribe = null;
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
