import type {
  CollabCursorState,
  CollabPresencePeer,
  CollaboratorColor,
  StageMode,
} from '@hidesign/shared';

export interface RemotePeerCursorEntry {
  clientId: string;
  userId: string;
  userName: string;
  color: CollaboratorColor;
  stage: StageMode;
  screenFilePath?: string;
  cursor: CollabCursorState | null;
  selectedElementIds?: Record<string, true>;
  updatedAt: number;
}

export interface IncomingCursorPayload {
  clientId: string;
  userId: string;
  userName: string;
  color: CollaboratorColor;
  cursor: CollabCursorState | null;
  selectedElementIds?: Record<string, true>;
  ts: number;
}

export interface CollabCursorStore {
  getSnapshot: () => ReadonlyMap<string, RemotePeerCursorEntry>;
  getVersion: () => number;
  subscribe: (listener: (changedClientId?: string) => void) => () => void;
  syncPresencePeers: (peers: readonly CollabPresencePeer[]) => void;
  applyCursorMessage: (msg: IncomingCursorPayload) => void;
  clear: () => void;
}

function areSelectedIdsShallowEqual(
  a?: Record<string, true>,
  b?: Record<string, true>
): boolean {
  if (a === b) return true;
  const aKeys = a ? Object.keys(a) : [];
  const bKeys = b ? Object.keys(b) : [];
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i];
    if (!b || b[k] !== a?.[k]) return false;
  }
  return true;
}

function areCursorsEqual(
  a: CollabCursorState | null | undefined,
  b: CollabCursorState | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'sketch' && b.kind === 'sketch') {
    return a.x === b.x && a.y === b.y && a.tool === b.tool && a.button === b.button;
  }
  if (a.kind === 'prototype' && b.kind === 'prototype') {
    return (
      a.screenFilePath === b.screenFilePath &&
      a.xPct === b.xPct &&
      a.yPct === b.yPct
    );
  }
  return false;
}

/**
 * Compares only stable presence metadata (membership, profile, role, color, stage, screen).
 * Ephemeral high-frequency `cursor`, `selectedElementIds`, and `updatedAt` are intentionally
 * ignored so top-level React components (`OpenDesignApp`, `ProjectRightWorkspace`,
 * `HiDesignSketchCanvas`) NEVER re-render on 20Hz remote cursor traffic.
 */
export function arePresencePeerListsStructurallyEqual(
  prev: readonly CollabPresencePeer[],
  next: readonly CollabPresencePeer[]
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (
      a.clientId !== b.clientId ||
      a.userId !== b.userId ||
      a.userName !== b.userName ||
      a.avatarUrl !== b.avatarUrl ||
      a.role !== b.role ||
      Boolean(a.isWorkspaceOwner) !== Boolean(b.isWorkspaceOwner) ||
      a.color.background !== b.color.background ||
      a.color.stroke !== b.color.stroke ||
      a.stage !== b.stage ||
      a.screenFilePath !== b.screenFilePath
    ) {
      return false;
    }
  }
  return true;
}

/**
 * External store isolating high-frequency ephemeral collaborator cursor & selection updates
 * from React's root component tree. Subscribers (Sketch GPU cursor overlay + Prototype cursor
 * overlay) receive direct notifications without triggering re-renders of `OpenDesignApp` or
 * `ProjectRightWorkspace`.
 */
export function createCollabCursorStore(): CollabCursorStore {
  const entries = new Map<string, RemotePeerCursorEntry>();
  const listeners = new Set<(changedClientId?: string) => void>();
  let version = 0;

  const notify = (changedClientId?: string) => {
    version += 1;
    for (const listener of listeners) {
      listener(changedClientId);
    }
  };

  return {
    getSnapshot() {
      return entries;
    },

    getVersion() {
      return version;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    syncPresencePeers(peers) {
      const incomingIds = new Set<string>();
      let changed = false;

      for (let i = 0; i < peers.length; i += 1) {
        const peer = peers[i];
        if (!peer || !peer.clientId) continue;
        incomingIds.add(peer.clientId);
        const prev = entries.get(peer.clientId);
        const stageChanged = Boolean(
          prev && (prev.stage !== peer.stage || prev.screenFilePath !== peer.screenFilePath)
        );
        const nextCursor =
          peer.cursor !== undefined
            ? peer.cursor
            : stageChanged
              ? null
              : (prev?.cursor ?? null);
        // `hello` / `presence_state` snapshots from the server are authoritative for each peer's
        // live selection map (`toPublicPeer` omits `selectedElementIds` when empty). Never fall back
        // to `prev?.selectedElementIds`, otherwise a peer deselecting while we were off Stage 2
        // (filtered out by stage-aware cursor routing) would leave a permanent ghost selection!
        const nextSelected =
          peer.selectedElementIds !== undefined &&
          Object.keys(peer.selectedElementIds).length > 0
            ? peer.selectedElementIds
            : undefined;

        if (
          !prev ||
          prev.userId !== peer.userId ||
          prev.userName !== peer.userName ||
          prev.color.stroke !== peer.color.stroke ||
          prev.color.background !== peer.color.background ||
          prev.stage !== peer.stage ||
          prev.screenFilePath !== peer.screenFilePath ||
          !areCursorsEqual(prev.cursor, nextCursor) ||
          !areSelectedIdsShallowEqual(prev.selectedElementIds, nextSelected)
        ) {
          entries.set(peer.clientId, {
            clientId: peer.clientId,
            userId: peer.userId,
            userName: peer.userName,
            color: peer.color,
            stage: peer.stage,
            ...(peer.screenFilePath ? { screenFilePath: peer.screenFilePath } : {}),
            cursor: nextCursor,
            ...(nextSelected ? { selectedElementIds: nextSelected } : {}),
            updatedAt: peer.updatedAt,
          });
          changed = true;
        }
      }

      for (const existingId of Array.from(entries.keys())) {
        if (!incomingIds.has(existingId)) {
          entries.delete(existingId);
          changed = true;
        }
      }

      if (changed) {
        notify();
      }
    },

    applyCursorMessage(msg) {
      if (!msg || !msg.clientId) return;
      const prev = entries.get(msg.clientId);
      const inferredStage: StageMode =
        msg.cursor?.kind === 'prototype'
          ? 'prototype'
          : msg.cursor?.kind === 'sketch'
            ? 'sketch'
            : (prev?.stage ?? 'sketch');
      const stageSwitched = Boolean(prev && prev.stage !== inferredStage);
      const nextSelected =
        msg.selectedElementIds !== undefined
          ? msg.selectedElementIds
          : stageSwitched
            ? undefined
            : prev?.selectedElementIds;
      const nextScreen =
        msg.cursor?.kind === 'prototype'
          ? msg.cursor.screenFilePath
          : stageSwitched
            ? undefined
            : prev?.screenFilePath;

      if (
        prev &&
        prev.userName === msg.userName &&
        prev.color.stroke === msg.color.stroke &&
        prev.color.background === msg.color.background &&
        prev.stage === inferredStage &&
        prev.screenFilePath === nextScreen &&
        areCursorsEqual(prev.cursor, msg.cursor) &&
        areSelectedIdsShallowEqual(prev.selectedElementIds, nextSelected)
      ) {
        prev.updatedAt = msg.ts;
        return;
      }

      entries.set(msg.clientId, {
        clientId: msg.clientId,
        userId: msg.userId,
        userName: msg.userName,
        color: msg.color,
        stage: inferredStage,
        ...(nextScreen ? { screenFilePath: nextScreen } : {}),
        cursor: msg.cursor,
        ...(nextSelected ? { selectedElementIds: nextSelected } : {}),
        updatedAt: msg.ts,
      });
      notify(msg.clientId);
    },

    clear() {
      if (entries.size === 0) return;
      entries.clear();
      notify();
    },
  };
}
