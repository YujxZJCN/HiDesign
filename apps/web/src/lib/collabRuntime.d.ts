export interface CollabRuntimeSingleton {
  wsServerEnabled: boolean;
  rooms: Map<string, Map<string, Record<string, unknown>>>;
  userStreams: Map<string, Set<{ send: (msg: unknown) => boolean | void; close?: () => void }>>;
  makeRoomKey(workspaceId: string, projectId: string): string;
  signTicket(payload: Record<string, unknown>): string;
  verifyTicket(token: string): Record<string, unknown> | null;
  getPublicPeers(roomKey: string, excludeClientId?: string): unknown[];
  broadcastToRoom(
    roomKey: string,
    message: unknown,
    excludeClientId?: string,
    opts?: { droppable?: boolean; filter?: (peer: Record<string, unknown>) => boolean }
  ): number;
  broadcastPresence(roomKey: string, excludeClientId?: string): void;
  isPeerJoined(
    workspaceId: string,
    projectId: string,
    clientId: string,
    expectedUserId?: string
  ): boolean;
  joinRoom(entry: Record<string, unknown>): () => void;
  touchPeer(workspaceId: string, projectId: string, clientId: string): void;
  handleClientMessage(
    workspaceId: string,
    projectId: string,
    clientId: string,
    rawMsg: unknown,
    expectedUserId?: string
  ): { ok: boolean; reason?: string };
  hasOtherPeers(workspaceId: string, projectId: string, excludeClientId?: string): boolean;
  recordProjectUpdatedAt(workspaceId: string, projectId: string, updatedAt?: string): void;
  publishProjectUpdate(opts: Record<string, unknown>): number;
  publishCommentUpdate(opts: Record<string, unknown>): number;
  publishProjectDeleted(opts: Record<string, unknown>): number;
  subscribeUserStream(
    userId: string,
    sendFn: (msg: unknown) => boolean | void,
    closeFn?: () => void
  ): () => void;
  publishUserNotification(userId: string, notification: unknown, unreadCount?: number): number;
  publishUserNotificationsSync(
    userId: string,
    opts?: {
      unreadCount?: number;
      deletedProjectId?: string;
      deletedCommentId?: string;
      deletedWorkspaceId?: string;
      renamedWorkspaceId?: string;
      workspaceName?: string;
    }
  ): number;
  updateUserPresenceProfile(
    userId: string,
    profile: { userName?: string; avatarUrl?: string | null }
  ): number;
  revokeWorkspaceUser(
    workspaceId: string,
    userId: string,
    opts?: { disconnect?: boolean; newRole?: string; canWrite?: boolean; isWorkspaceOwner?: boolean }
  ): void;
  revokeUser(
    userId: string,
    opts?: { disconnectRooms?: boolean; closeNotifications?: boolean; closeCode?: number }
  ): void;
  revokeWorkspace(workspaceId: string): void;
  reapStalePeers(nowMs?: number): void;
  shutdown(): void;
}

export function getCollabRuntime(): CollabRuntimeSingleton;
