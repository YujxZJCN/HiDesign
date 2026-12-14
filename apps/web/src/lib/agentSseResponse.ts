import { subscribeToAgentRun } from '@hidesign/agent-core';
import type { AgentStreamEvent } from '@hidesign/shared';

const SSE_HEARTBEAT_MS = 15_000;

export function createAgentRunSseResponse(opts: {
  runId: string;
  workspaceId: string;
  requestSignal: AbortSignal;
  mode: 'start' | 'attach';
  extraHeaders?: Record<string, string>;
}): Response | null {
  const encoder = new TextEncoder();
  let cleanup: (() => void) | null = null;

  // Peek/verify run exists synchronously before constructing Response so 404 returns cleanly
  const initialProbe = subscribeToAgentRun(opts.runId, opts.workspaceId, () => {});
  if (!initialProbe) {
    return null;
  }
  initialProbe.unsubscribe();

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      let pingTimer: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;

      const closeStream = () => {
        if (closed) return;
        closed = true;
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      cleanup = closeStream;

      const sendRaw = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closeStream();
        }
      };

      const sendEvent = (ev: AgentStreamEvent) => {
        sendRaw(`data: ${JSON.stringify(ev)}\n\n`);
        if (ev.type === 'done' || ev.type === 'error' || ev.type === 'aborted') {
          closeStream();
        }
      };

      const sub = subscribeToAgentRun(opts.runId, opts.workspaceId, sendEvent);
      if (!sub) {
        closeStream();
        return;
      }
      unsubscribe = sub.unsubscribe;

      const { snapshot } = sub;

      if (opts.mode === 'start') {
        sendRaw(
          `data: ${JSON.stringify({
            type: 'run_started',
            runId: snapshot.runId,
            projectId: snapshot.projectId,
            stage: snapshot.stage,
            startedAt: snapshot.startedAt,
            ...(snapshot.agentBadge ? { agentBadge: snapshot.agentBadge } : {}),
            ...(snapshot.modelUsed ? { modelUsed: snapshot.modelUsed } : {}),
          } satisfies AgentStreamEvent)}\n\n`
        );
        // If anything already accumulated between startAgentRun and stream start, sync snapshot immediately
        if (
          snapshot.thinking ||
          snapshot.text ||
          snapshot.toolSteps.length > 0 ||
          snapshot.latestProject ||
          snapshot.latestCatalog
        ) {
          sendRaw(
            `data: ${JSON.stringify({
              type: 'run_snapshot',
              snapshot,
            } satisfies AgentStreamEvent)}\n\n`
          );
        }
      } else {
        sendRaw(
          `data: ${JSON.stringify({
            type: 'run_snapshot',
            snapshot,
          } satisfies AgentStreamEvent)}\n\n`
        );
      }

      if (snapshot.status === 'completed' && snapshot.finalResponse) {
        sendEvent({ type: 'done', response: snapshot.finalResponse });
        return;
      }
      if (snapshot.status === 'error' || snapshot.status === 'interrupted') {
        sendEvent({
          type: 'error',
          code: snapshot.errorCode || 'MODEL_ERROR',
          message: snapshot.error || '生成意外中断',
          ...(snapshot.agentBadge ? { agentBadge: snapshot.agentBadge } : {}),
          ...(snapshot.modelUsed ? { modelUsed: snapshot.modelUsed } : {}),
        });
        return;
      }
      if (snapshot.status === 'aborted') {
        sendEvent({ type: 'aborted', runId: snapshot.runId });
        return;
      }

      // Detach ONLY this HTTP subscriber on disconnect (browser refresh / tab close);
      // NEVER abort the underlying server-side Agent run!
      const onDisconnect = () => closeStream();
      if (opts.requestSignal.aborted) {
        closeStream();
        return;
      }
      opts.requestSignal.addEventListener('abort', onDisconnect, { once: true });

      pingTimer = setInterval(() => {
        sendRaw(': ping\n\n');
      }, SSE_HEARTBEAT_MS);
    },
    cancel() {
      cleanup?.();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-HiDesign-Run-Id': opts.runId,
      ...(opts.extraHeaders || {}),
    },
  });
}
