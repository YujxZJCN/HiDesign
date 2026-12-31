'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CollabClientMessage,
  CollabCursorState,
  CollabPresencePeer,
  CollabServerMessage,
  NotificationRecord,
  ProjectCommentRecord,
  ProjectRecord,
  SketchCrdtDeltaPayload,
  StageMode,
  WorkspaceRole,
} from '@hidesign/shared';
import {
  arePresencePeerListsStructurallyEqual,
  createCollabCursorStore,
  type CollabCursorStore,
} from './collabCursorStore';

export type { CollabCursorStore, RemotePeerCursorEntry } from './collabCursorStore';

export interface UseProjectCollaborationOptions {
  enabled: boolean;
  workspaceId?: string | null;
  projectId: string | null;
  stage: StageMode;
  screenFilePath?: string;
  onRemoteSketchOps?: (
    delta: SketchCrdtDeltaPayload,
    sender: { clientId: string; userId: string; userName: string }
  ) => void;
  onRemoteProjectSync?: (payload: {
    projectId: string;
    project?: ProjectRecord;
    projectPatch?: Partial<ProjectRecord>;
    updatedAt: string;
    changedKeys?: string[];
    senderUserName?: string;
  }) => void;
  onRemoteCommentSync?: (payload: {
    projectId: string;
    comments: ProjectCommentRecord[];
    updatedAt: string;
    senderUserName?: string;
  }) => void;
  onRemoteProjectDeleted?: (projectId: string) => void;
  onRealtimeNotification?: (notification: NotificationRecord, unreadCount?: number) => void;
  onRoleUpdated?: (payload: {
    workspaceId: string;
    role: WorkspaceRole;
    canWrite: boolean;
    isWorkspaceOwner?: boolean;
  }) => void;
  onAccessRevoked?: (message: string) => void;
  onWorkspaceResourcesUpdated?: (payload: {
    workspaceId: string;
    action?: string;
    resourceId?: string;
    brandKitId?: string;
    senderUserId?: string;
  }) => void;
  onReconnected?: (projectId: string) => void;
  onHello?: (payload: { projectId: string; latestProjectUpdatedAt?: string }) => void;
}

export interface ProjectCollaborationController {
  clientId: string;
  transport: 'ws' | 'sse' | 'connecting' | 'offline';
  peers: CollabPresencePeer[];
  cursorStore: CollabCursorStore;
  sendCursor: (
    cursor: CollabCursorState | null,
    selectedElementIds?: Record<string, true>
  ) => void;
  sendSketchOps: (delta: SketchCrdtDeltaPayload) => boolean;
}

const EMPTY_PEERS: CollabPresencePeer[] = [];
const WS_CURSOR_THROTTLE_MS = 65;
const SSE_CURSOR_THROTTLE_MS = 150;
const WS_CURSOR_BACKPRESSURE_BYTES = 128 * 1024;
const WS_SKETCH_OPS_BACKPRESSURE_BYTES = 512 * 1024;
const SSE_REUPGRADE_WS_DELAY_MS = 45_000;

export function computeReconnectDelayWithJitter(
  attempt: number,
  randomFn: () => number = Math.random
): number {
  const clampedAttempt = Math.max(0, Math.min(6, attempt));
  const base = Math.min(12_000, 700 * Math.pow(1.7, clampedAttempt));
  const factor = 0.75 + Math.max(0, Math.min(1, randomFn())) * 0.5;
  return Math.max(250, Math.round(base * factor));
}

function generateClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cli-${crypto.randomUUID().slice(0, 12)}`;
  }
  return `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useProjectCollaboration(
  opts: UseProjectCollaborationOptions
): ProjectCollaborationController {
  const clientIdRef = useRef<string>('');
  if (!clientIdRef.current) {
    clientIdRef.current = generateClientId();
  }
  const clientId = clientIdRef.current;

  const [transport, setTransport] = useState<'ws' | 'sse' | 'connecting' | 'offline'>('offline');
  const [peers, setPeers] = useState<CollabPresencePeer[]>(EMPTY_PEERS);
  const peersCountRef = useRef(0);
  const cursorStoreRef = useRef<CollabCursorStore | null>(null);
  if (!cursorStoreRef.current) {
    cursorStoreRef.current = createCollabCursorStore();
  }
  const cursorStore = cursorStoreRef.current;

  const applyPeersList = useCallback(
    (next: CollabPresencePeer[]) => {
      const normalized = next.length === 0 ? EMPTY_PEERS : next;
      peersCountRef.current = normalized.length;
      if (normalized.length === 0) {
        cursorStore.clear();
      } else {
        cursorStore.syncPresencePeers(normalized);
      }
      setPeers((prev) =>
        arePresencePeerListsStructurallyEqual(prev, normalized) ? prev : normalized
      );
    },
    [cursorStore]
  );

  const wsRef = useRef<WebSocket | null>(null);
  const sseRef = useRef<EventSource | null>(null);
  const transportRef = useRef<'ws' | 'sse' | 'connecting' | 'offline'>('offline');
  const projectIdRef = useRef<string | null>(opts.projectId);
  const stageRef = useRef<StageMode>(opts.stage);
  const screenRef = useRef<string | undefined>(opts.screenFilePath);
  projectIdRef.current = opts.projectId;
  stageRef.current = opts.stage;
  screenRef.current = opts.screenFilePath;

  const callbacksRef = useRef(opts);
  callbacksRef.current = opts;

  const lastCursorSentAtRef = useRef(0);
  const lastCursorButtonRef = useRef<'up' | 'down' | null>(null);
  const pendingCursorRef = useRef<{
    cursor: CollabCursorState | null;
    selectedElementIds?: Record<string, true>;
  } | null>(null);
  const cursorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sseInFlightPostsRef = useRef(0);

  const sendRawMessage = useCallback(
    (msg: CollabClientMessage): boolean => {
      const pid = projectIdRef.current;
      if (!pid) return false;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        const buffered = typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0;
        if (
          msg.type === 'cursor' &&
          msg.cursor !== null &&
          !msg.selectedElementIds &&
          buffered > WS_CURSOR_BACKPRESSURE_BYTES
        ) {
          return false;
        }
        if (
          msg.type === 'sketch_ops' &&
          !msg.delta.replaceAll &&
          buffered > WS_SKETCH_OPS_BACKPRESSURE_BYTES
        ) {
          return false;
        }
        try {
          ws.send(JSON.stringify(msg));
          return true;
        } catch {
          // fall through to HTTP publish if WS socket just dropped
        }
      }
      if (transportRef.current === 'sse') {
        // Bound concurrent HTTP fallback POSTs so slow networks never saturate Chrome's
        // 6-connection HTTP/1.1 pool with queued ephemeral cursor / sketch_ops requests.
        if (
          msg.type === 'cursor' &&
          msg.cursor !== null &&
          !msg.selectedElementIds &&
          sseInFlightPostsRef.current >= 1
        ) {
          return false;
        }
        if (
          msg.type === 'sketch_ops' &&
          !msg.delta.replaceAll &&
          sseInFlightPostsRef.current >= 2
        ) {
          return false;
        }
        sseInFlightPostsRef.current += 1;
        void fetch(`/api/collab/projects/${encodeURIComponent(pid)}/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId, message: msg }),
          keepalive: msg.type === 'cursor' && msg.cursor === null,
        })
          .catch(() => undefined)
          .finally(() => {
            sseInFlightPostsRef.current = Math.max(0, sseInFlightPostsRef.current - 1);
          });
        return true;
      }
      return false;
    },
    [clientId]
  );

  const handleIncomingServerMessage = useCallback(
    (msg: CollabServerMessage) => {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'hello': {
          applyPeersList(Array.isArray(msg.peers) ? msg.peers : EMPTY_PEERS);
          if (projectIdRef.current) {
            callbacksRef.current.onHello?.({
              projectId: projectIdRef.current,
              latestProjectUpdatedAt: msg.latestProjectUpdatedAt,
            });
          }
          break;
        }
        case 'presence_state': {
          applyPeersList(Array.isArray(msg.peers) ? msg.peers : EMPTY_PEERS);
          break;
        }
        case 'cursor': {
          // Route high-frequency ephemeral cursors directly to the external store so
          // OpenDesignApp / ProjectRightWorkspace / HiDesignSketchCanvas NEVER re-render at 20Hz.
          cursorStore.applyCursorMessage(msg);
          break;
        }
        case 'sketch_ops': {
          if (msg.senderClientId === clientId) return;
          callbacksRef.current.onRemoteSketchOps?.(msg.delta, {
            clientId: msg.senderClientId,
            userId: msg.senderUserId,
            userName: msg.senderUserName,
          });
          break;
        }
        case 'project_sync': {
          if (msg.senderClientId && msg.senderClientId === clientId) return;
          callbacksRef.current.onRemoteProjectSync?.({
            projectId: msg.projectId,
            project: msg.project,
            projectPatch: msg.projectPatch,
            updatedAt: msg.updatedAt,
            changedKeys: msg.changedKeys,
            senderUserName: msg.senderUserName,
          });
          break;
        }
        case 'comment_sync': {
          if (msg.senderClientId && msg.senderClientId === clientId) return;
          callbacksRef.current.onRemoteCommentSync?.({
            projectId: msg.projectId,
            comments: msg.comments,
            updatedAt: msg.updatedAt,
            senderUserName: msg.senderUserName,
          });
          break;
        }
        case 'project_deleted': {
          callbacksRef.current.onRemoteProjectDeleted?.(msg.projectId);
          break;
        }
        case 'notification': {
          callbacksRef.current.onRealtimeNotification?.(msg.notification, msg.unreadCount);
          break;
        }
        case 'role_updated': {
          callbacksRef.current.onRoleUpdated?.({
            workspaceId: msg.workspaceId,
            role: msg.role,
            canWrite: msg.canWrite,
            isWorkspaceOwner: msg.isWorkspaceOwner,
          });
          break;
        }
        case 'workspace_resources_updated': {
          callbacksRef.current.onWorkspaceResourcesUpdated?.({
            workspaceId: msg.workspaceId,
            action: msg.action,
            resourceId: msg.resourceId,
            brandKitId: msg.brandKitId,
            senderUserId: msg.senderUserId,
          });
          break;
        }
        case 'error': {
          if (msg.code === 'WORKSPACE_ACCESS_REVOKED') {
            callbacksRef.current.onAccessRevoked?.(msg.message);
          }
          break;
        }
        default:
          break;
      }
    },
    [applyPeersList, clientId, cursorStore]
  );

  // Connect & maintain live room transport (WebSocket primary -> SSE automatic fallback)
  useEffect(() => {
    if (!opts.enabled || !opts.projectId) {
      transportRef.current = 'offline';
      setTransport('offline');
      applyPeersList(EMPTY_PEERS);
      return;
    }

    const activeProjectId = opts.projectId;
    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let wsUpgradeTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let pendingUpgradeWs: WebSocket | null = null;
    let reconnectAttempt = 0;
    let wsReupgradeAttempts = 0;
    let hasConnectedOnce = false;
    let disconnectedAfterConnect = false;

    const closeEventSourceQuietly = (es: EventSource | null) => {
      if (!es) return;
      try {
        es.onopen = null;
        es.onmessage = null;
        es.onerror = null;
        es.close();
      } catch {
        // ignore
      }
    };

    const cleanupSockets = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (wsUpgradeTimer) {
        clearTimeout(wsUpgradeTimer);
        wsUpgradeTimer = null;
      }
      if (pendingUpgradeWs) {
        try {
          pendingUpgradeWs.onopen = null;
          pendingUpgradeWs.onmessage = null;
          pendingUpgradeWs.onerror = null;
          pendingUpgradeWs.onclose = null;
          pendingUpgradeWs.close();
        } catch {
          // ignore
        }
        pendingUpgradeWs = null;
      }
      if (wsRef.current) {
        try {
          wsRef.current.onopen = null;
          wsRef.current.onmessage = null;
          wsRef.current.onerror = null;
          wsRef.current.onclose = null;
          wsRef.current.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
      if (sseRef.current) {
        closeEventSourceQuietly(sseRef.current);
        sseRef.current = null;
      }
    };

    const scheduleWsUpgradeFromSse = () => {
      if (disposed || wsReupgradeAttempts >= 3 || wsUpgradeTimer || transportRef.current !== 'sse') {
        return;
      }
      const upgradeDelay = SSE_REUPGRADE_WS_DELAY_MS * Math.pow(2, wsReupgradeAttempts);
      wsReupgradeAttempts += 1;
      wsUpgradeTimer = setTimeout(() => {
        wsUpgradeTimer = null;
        if (!disposed && transportRef.current === 'sse') {
          void connect({ upgradeFromSse: true });
        }
      }, upgradeDelay);
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer) return;
      const delayMs = computeReconnectDelayWithJitter(reconnectAttempt);
      reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!disposed) void connect();
      }, delayMs);
    };

    const connectSseFallback = (canAttemptWsUpgrade = false) => {
      if (disposed || typeof EventSource === 'undefined') return;
      cleanupSockets();
      const params = new URLSearchParams({
        clientId,
        stage: stageRef.current,
        ...(screenRef.current ? { screen: screenRef.current } : {}),
      });
      const es = new EventSource(
        `/api/collab/projects/${encodeURIComponent(activeProjectId)}/stream?${params.toString()}`
      );
      sseRef.current = es;
      es.onopen = () => {
        if (disposed || sseRef.current !== es) return;
        const wasDrop = hasConnectedOnce && disconnectedAfterConnect;
        hasConnectedOnce = true;
        disconnectedAfterConnect = false;
        reconnectAttempt = 0;
        transportRef.current = 'sse';
        setTransport('sse');
        if (wasDrop) {
          callbacksRef.current.onReconnected?.(activeProjectId);
        }
        // If WS was advertised by the server but failed during a transient blip, probe a
        // make-before-break WS upgrade in the background (without dropping SSE unless WS opens).
        if (canAttemptWsUpgrade) {
          scheduleWsUpgradeFromSse();
        }
      };
      es.onmessage = (ev) => {
        if (disposed || sseRef.current !== es) return;
        try {
          const parsed = JSON.parse(ev.data) as CollabServerMessage;
          handleIncomingServerMessage(parsed);
        } catch {
          // ignore malformed SSE frame
        }
      };
      es.onerror = () => {
        if (disposed || sseRef.current !== es) return;
        if (hasConnectedOnce) disconnectedAfterConnect = true;
        if (es.readyState === EventSource.CLOSED) {
          transportRef.current = 'offline';
          setTransport('offline');
          scheduleReconnect();
        }
      };
    };

    const connect = async (connectOpts?: { upgradeFromSse?: boolean }) => {
      if (disposed) return;
      const upgradeFromSse = Boolean(connectOpts?.upgradeFromSse);
      if (!upgradeFromSse) {
        cleanupSockets();
        transportRef.current = 'connecting';
        setTransport('connecting');
      } else if (transportRef.current !== 'sse') {
        return;
      }

      try {
        const res = await fetch('/api/collab/ticket', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId: activeProjectId }),
        });
        if (disposed) return;
        if (upgradeFromSse && transportRef.current !== 'sse') return;
        if (!res.ok) {
          if (upgradeFromSse) {
            scheduleWsUpgradeFromSse();
            return;
          }
          transportRef.current = 'offline';
          setTransport('offline');
          if (res.status >= 500) scheduleReconnect();
          return;
        }
        const json = (await res.json()) as {
          ticket?: string;
          wsPath?: string;
          wsAvailable?: boolean;
        };
        if (disposed) return;
        if (upgradeFromSse && transportRef.current !== 'sse') return;

        if (json.wsAvailable && json.ticket && typeof WebSocket !== 'undefined') {
          const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          const params = new URLSearchParams({
            ticket: json.ticket,
            clientId,
            stage: stageRef.current,
            ...(screenRef.current ? { screen: screenRef.current } : {}),
          });
          const wsUrl = `${proto}//${window.location.host}${json.wsPath || '/api/collab/ws'}?${params.toString()}`;
          const ws = new WebSocket(wsUrl);
          if (upgradeFromSse) {
            pendingUpgradeWs = ws;
          } else {
            wsRef.current = ws;
          }
          let opened = false;

          ws.onopen = () => {
            if (disposed) {
              ws.close();
              return;
            }
            opened = true;
            if (upgradeFromSse) {
              if (pendingUpgradeWs === ws) pendingUpgradeWs = null;
              // Make-before-break swap: close the live SSE stream ONLY after WS is open
              const oldEs = sseRef.current;
              sseRef.current = null;
              closeEventSourceQuietly(oldEs);
              wsRef.current = ws;
            }
            const wasDrop = hasConnectedOnce && disconnectedAfterConnect;
            hasConnectedOnce = true;
            disconnectedAfterConnect = false;
            reconnectAttempt = 0;
            wsReupgradeAttempts = 0;
            transportRef.current = 'ws';
            setTransport('ws');
            if (wasDrop) {
              callbacksRef.current.onReconnected?.(activeProjectId);
            }
            if (pingTimer) clearInterval(pingTimer);
            pingTimer = setInterval(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
              }
            }, 22_000);
          };

          ws.onmessage = (ev) => {
            if (disposed || wsRef.current !== ws) return;
            try {
              const parsed = JSON.parse(String(ev.data)) as CollabServerMessage;
              handleIncomingServerMessage(parsed);
            } catch {
              // ignore invalid message
            }
          };

          ws.onerror = () => {
            // Handled cleanly in onclose
          };

          ws.onclose = (ev) => {
            if (pendingUpgradeWs === ws) {
              pendingUpgradeWs = null;
            }
            if (wsRef.current === ws) {
              if (pingTimer) {
                clearInterval(pingTimer);
                pingTimer = null;
              }
              wsRef.current = null;
            }
            if (disposed) return;
            if (ev.code === 4003 || ev.code === 4000 || ev.code === 4004 || ev.code === 4008) {
              if (upgradeFromSse && !opened) {
                closeEventSourceQuietly(sseRef.current);
                sseRef.current = null;
              }
              transportRef.current = 'offline';
              setTransport('offline');
              applyPeersList(EMPTY_PEERS);
              return;
            }
            if (!opened) {
              if (upgradeFromSse) {
                // Probe failed (e.g. non-WS proxy) — keep live SSE uninterrupted and back off!
                scheduleWsUpgradeFromSse();
                return;
              }
              // WebSocket upgrade blocked or unavailable (e.g. non-WS proxy or transient blip) — fall back to SSE+POST automatically!
              connectSseFallback(true);
              return;
            }
            disconnectedAfterConnect = true;
            transportRef.current = 'offline';
            setTransport('offline');
            scheduleReconnect();
          };
        } else if (!upgradeFromSse) {
          connectSseFallback();
        }
      } catch {
        if (!disposed) {
          if (upgradeFromSse) {
            scheduleWsUpgradeFromSse();
            return;
          }
          if (hasConnectedOnce) disconnectedAfterConnect = true;
          connectSseFallback();
        }
      }
    };

    const handleOnline = () => {
      if (disposed) return;
      if (transportRef.current === 'offline') {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        reconnectAttempt = 0;
        disconnectedAfterConnect = hasConnectedOnce;
        void connect();
      }
    };
    window.addEventListener('online', handleOnline);

    void connect();

    return () => {
      disposed = true;
      window.removeEventListener('online', handleOnline);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (cursorTimerRef.current) {
        clearTimeout(cursorTimerRef.current);
        cursorTimerRef.current = null;
      }
      pendingCursorRef.current = null;
      lastCursorButtonRef.current = null;
      cleanupSockets();
      transportRef.current = 'offline';
      setTransport('offline');
      applyPeersList(EMPTY_PEERS);
    };
  }, [opts.enabled, opts.workspaceId, opts.projectId, clientId, handleIncomingServerMessage, applyPeersList]);

  // Broadcast stage / screen navigation changes to peers immediately
  useEffect(() => {
    if (!opts.enabled || !opts.projectId) return;
    if (transport !== 'ws' && transport !== 'sse') return;
    sendRawMessage({
      type: 'presence',
      stage: opts.stage,
      screenFilePath: opts.screenFilePath,
    });
  }, [opts.enabled, opts.projectId, opts.stage, opts.screenFilePath, transport, sendRawMessage]);

  const sendCursor = useCallback(
    (cursor: CollabCursorState | null, selectedElementIds?: Record<string, true>) => {
      if (peersCountRef.current === 0) {
        pendingCursorRef.current = null;
        if (cursorTimerRef.current) {
          clearTimeout(cursorTimerRef.current);
          cursorTimerRef.current = null;
        }
        return;
      }
      if (transportRef.current !== 'ws' && transportRef.current !== 'sse') return;
      if (cursor === null) {
        lastCursorSentAtRef.current = Date.now();
        lastCursorButtonRef.current = null;
        pendingCursorRef.current = null;
        if (cursorTimerRef.current) {
          clearTimeout(cursorTimerRef.current);
          cursorTimerRef.current = null;
        }
        sendRawMessage({
          type: 'cursor',
          cursor: null,
          ...(selectedElementIds ? { selectedElementIds } : {}),
        });
        return;
      }

      const nextButton = cursor.kind === 'sketch' ? cursor.button : null;
      const buttonChanged = nextButton !== null && nextButton !== lastCursorButtonRef.current;
      const prevPendingSelected = pendingCursorRef.current?.selectedElementIds;
      const mergedSelected = selectedElementIds ?? prevPendingSelected;
      pendingCursorRef.current = {
        cursor,
        ...(mergedSelected ? { selectedElementIds: mergedSelected } : {}),
      };

      const minIntervalMs =
        transportRef.current === 'sse'
          ? SSE_CURSOR_THROTTLE_MS
          : cursor.kind === 'sketch' && cursor.tool === 'laser'
            ? 35
            : WS_CURSOR_THROTTLE_MS;
      const now = Date.now();
      const elapsed = now - lastCursorSentAtRef.current;
      const delayMs =
        buttonChanged || selectedElementIds !== undefined
          ? 0
          : elapsed >= minIntervalMs
            ? 0
            : minIntervalMs - elapsed;

      if (cursorTimerRef.current) {
        if (delayMs === 0) {
          clearTimeout(cursorTimerRef.current);
          cursorTimerRef.current = null;
        } else {
          return;
        }
      }
      cursorTimerRef.current = setTimeout(() => {
        cursorTimerRef.current = null;
        const pending = pendingCursorRef.current;
        pendingCursorRef.current = null;
        if (pending && peersCountRef.current > 0) {
          lastCursorSentAtRef.current = Date.now();
          lastCursorButtonRef.current =
            pending.cursor && pending.cursor.kind === 'sketch' ? pending.cursor.button : null;
          sendRawMessage({
            type: 'cursor',
            cursor: pending.cursor,
            ...(pending.selectedElementIds
              ? { selectedElementIds: pending.selectedElementIds }
              : {}),
          });
        }
      }, delayMs);
    },
    [sendRawMessage]
  );

  const sendSketchOps = useCallback(
    (delta: SketchCrdtDeltaPayload): boolean => {
      if (peersCountRef.current === 0) return false;
      if (transportRef.current !== 'ws' && transportRef.current !== 'sse') return false;
      return sendRawMessage({ type: 'sketch_ops', delta });
    },
    [sendRawMessage]
  );

  return {
    clientId,
    transport,
    peers,
    cursorStore,
    sendCursor,
    sendSketchOps,
  };
}
