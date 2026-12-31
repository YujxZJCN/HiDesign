import {
  computeCollaboratorColor,
  hasWorkspacePermission,
  stripHistoricalVersionContent,
  type AuthUser,
  type CollabClientMessage,
  type CollabServerMessage,
  type CollaboratorColor,
  type NotificationRecord,
  type ProjectCommentRecord,
  type ProjectRecord,
  type StageMode,
  type WorkspaceRole,
} from '@hidesign/shared';
import { getCollabRuntime } from './collabRuntime.mjs';

export interface CollabRoomPeerEntry {
  clientId: string;
  workspaceId: string;
  projectId: string;
  userId: string;
  userName: string;
  avatarUrl?: string;
  role: WorkspaceRole;
  isWorkspaceOwner?: boolean;
  canWrite: boolean;
  color: CollaboratorColor;
  stage?: StageMode;
  screenFilePath?: string;
  transport?: 'ws' | 'sse';
  send: (msg: CollabServerMessage, opts?: { droppable?: boolean }) => boolean | void;
  sendWsFrame?: (frameBuf: Uint8Array, opts?: { droppable?: boolean }) => boolean | void;
  sendSseChunk?: (chunk: Uint8Array, opts?: { droppable?: boolean }) => boolean | void;
  close?: (code?: number, reason?: string) => void;
}

export function issueCollabTicket(
  user: AuthUser,
  projectId: string
): {
  ticket: string;
  wsAvailable: boolean;
  color: CollaboratorColor;
  canWrite: boolean;
} {
  const runtime = getCollabRuntime();
  const canWrite = hasWorkspacePermission(user.role, 'project:write', {
    isWorkspaceOwner: user.isWorkspaceOwner,
  });
  const color = computeCollaboratorColor(user.id || user.email || user.name);
  const ticket = runtime.signTicket({
    userId: user.id,
    userName: user.name || user.email || '成员',
    ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
    role: user.role,
    ...(user.isWorkspaceOwner ? { isWorkspaceOwner: true } : {}),
    canWrite,
    workspaceId: user.workspaceId,
    projectId,
    color,
  });
  return {
    ticket,
    wsAvailable: Boolean(runtime.wsServerEnabled),
    color,
    canWrite,
  };
}

export function joinCollabRoom(entry: CollabRoomPeerEntry): () => void {
  return getCollabRuntime().joinRoom(entry);
}

export function touchCollabPeer(
  workspaceId: string,
  projectId: string,
  clientId: string
): void {
  getCollabRuntime().touchPeer(workspaceId, projectId, clientId);
}

export function isCollabPeerJoined(
  workspaceId: string,
  projectId: string,
  clientId: string,
  expectedUserId?: string
): boolean {
  return getCollabRuntime().isPeerJoined(workspaceId, projectId, clientId, expectedUserId);
}

export function handleCollabClientMessage(
  workspaceId: string,
  projectId: string,
  clientId: string,
  message: CollabClientMessage,
  expectedUserId?: string
): { ok: boolean; reason?: string } {
  return getCollabRuntime().handleClientMessage(
    workspaceId,
    projectId,
    clientId,
    message,
    expectedUserId
  );
}

const PERSONAL_NAV_ONLY_KEYS = new Set(['activeStage', 'activeScreenFilePath']);

const COMPACT_SYNC_ALLOWED_KEYS = new Set([
  'name',
  'shareEnabled',
  'shareSlug',
  'shareConfig',
  'activeStage',
  'activeScreenFilePath',
  'sketchSceneJson',
  'sketchElementPatches',
  'sketchAppStateVisual',
  'productGraph',
  'resourceLock',
  'stageSync',
  'messages',
]);

/**
 * Builds a minimal `Partial<ProjectRecord>` when `changedKeys` is a narrow self-contained
 * mutation (e.g. sketch auto-save, brief/productGraph update, rename, share toggle), avoiding
 * broadcasting hundreds of KB of unchanged prototype HTML `files`, `versions`, and `messages`.
 * Returns `null` for multi-field or version/file mutations so callers send the full lite snapshot.
 */
export function buildCompactProjectSyncPatch(
  project: ProjectRecord,
  changedKeys?: string[]
): Partial<ProjectRecord> | null {
  if (!Array.isArray(changedKeys) || changedKeys.length === 0) return null;
  for (let i = 0; i < changedKeys.length; i += 1) {
    if (!COMPACT_SYNC_ALLOWED_KEYS.has(changedKeys[i])) return null;
  }

  const patch: Partial<ProjectRecord> = {
    id: project.id,
    updatedAt: project.updatedAt,
  };
  let touchesSyncMeta = false;
  for (let i = 0; i < changedKeys.length; i += 1) {
    const key = changedKeys[i];
    if (key === 'name') {
      patch.name = project.name;
    } else if (key === 'shareEnabled' || key === 'shareSlug' || key === 'shareConfig') {
      patch.shareEnabled = Boolean(project.shareEnabled);
      if (project.shareSlug !== undefined) {
        patch.shareSlug = project.shareSlug;
      }
      if (project.shareConfig !== undefined) {
        patch.shareConfig = project.shareConfig;
      }
    } else if (
      key === 'sketchSceneJson' ||
      key === 'sketchElementPatches' ||
      key === 'sketchAppStateVisual'
    ) {
      patch.sketchSceneJson = project.sketchSceneJson;
      touchesSyncMeta = true;
    } else if (key === 'productGraph') {
      patch.productGraph = project.productGraph;
      touchesSyncMeta = true;
    } else if (key === 'resourceLock') {
      if (project.resourceLock !== undefined) {
        patch.resourceLock = project.resourceLock;
      }
    } else if (key === 'stageSync') {
      touchesSyncMeta = true;
    } else if (key === 'messages') {
      patch.messages = project.messages;
    }
  }
  if (touchesSyncMeta && project.stageSync !== undefined) {
    patch.stageSync = project.stageSync;
  }
  return patch;
}

export function publishCollabProjectUpdate(opts: {
  workspaceId: string;
  projectId: string;
  senderClientId?: string;
  senderUserId?: string;
  senderUserName?: string;
  updatedAt?: string;
  changedKeys?: string[];
  project?: ProjectRecord;
}): number {
  // Personal navigation keys (switching one's own stage/screen tab) are already synced via
  // lightweight presence frames and explicitly ignored in remote project_sync handlers.
  if (
    Array.isArray(opts.changedKeys) &&
    opts.changedKeys.length > 0 &&
    opts.changedKeys.every((k) => PERSONAL_NAV_ONLY_KEYS.has(k))
  ) {
    return 0;
  }
  const runtime = getCollabRuntime();
  const committedUpdatedAt = opts.updatedAt || opts.project?.updatedAt;
  if (committedUpdatedAt) {
    runtime.recordProjectUpdatedAt(opts.workspaceId, opts.projectId, committedUpdatedAt);
  }
  if (!runtime.hasOtherPeers(opts.workspaceId, opts.projectId, opts.senderClientId)) {
    return 0;
  }
  const compactPatch = opts.project
    ? buildCompactProjectSyncPatch(opts.project, opts.changedKeys)
    : null;
  if (compactPatch) {
    const { project: _omitFull, ...rest } = opts;
    return runtime.publishProjectUpdate({
      ...rest,
      projectPatch: compactPatch,
    });
  }
  return runtime.publishProjectUpdate({
    ...opts,
    ...(opts.project ? { project: stripHistoricalVersionContent(opts.project) } : {}),
  });
}

export function publishCollabCommentUpdate(opts: {
  workspaceId: string;
  projectId: string;
  senderClientId?: string;
  senderUserId?: string;
  senderUserName?: string;
  comments: ProjectCommentRecord[];
  updatedAt?: string;
}): number {
  return getCollabRuntime().publishCommentUpdate(opts);
}

export function publishCollabProjectDeleted(opts: {
  workspaceId: string;
  projectId: string;
  senderUserId?: string;
}): number {
  return getCollabRuntime().publishProjectDeleted(opts);
}

export function subscribeUserNotificationStream(
  userId: string,
  send: (msg: CollabServerMessage) => boolean | void,
  close?: () => void,
  workspaceId?: string
): () => void {
  return getCollabRuntime().subscribeUserStream(userId, send, close, workspaceId);
}

export function publishWorkspaceResourcesUpdated(
  workspaceId: string,
  opts?: {
    action?: string;
    resourceId?: string;
    brandKitId?: string;
    senderUserId?: string;
  }
): number {
  return getCollabRuntime().publishWorkspaceResourcesUpdated(workspaceId, opts);
}

export function publishRealtimeUserNotification(
  userId: string,
  notification: NotificationRecord,
  unreadCount?: number
): number {
  return getCollabRuntime().publishUserNotification(userId, notification, unreadCount);
}

export function publishRealtimeUserNotificationsSync(
  userId: string,
  opts?: {
    unreadCount?: number;
    deletedProjectId?: string;
    deletedCommentId?: string;
    deletedWorkspaceId?: string;
    renamedWorkspaceId?: string;
    workspaceName?: string;
  }
): number {
  return getCollabRuntime().publishUserNotificationsSync(userId, opts);
}

export function updateCollabUserPresenceProfile(
  userId: string,
  profile: { userName?: string; avatarUrl?: string | null }
): number {
  return getCollabRuntime().updateUserPresenceProfile(userId, profile);
}

export function revokeCollabWorkspaceUser(
  workspaceId: string,
  userId: string,
  opts?: {
    disconnect?: boolean;
    newRole?: WorkspaceRole;
    canWrite?: boolean;
    isWorkspaceOwner?: boolean;
  }
): void {
  getCollabRuntime().revokeWorkspaceUser(workspaceId, userId, opts);
}

export function revokeCollabUser(
  userId: string,
  opts?: { disconnectRooms?: boolean; closeNotifications?: boolean; closeCode?: number }
): void {
  getCollabRuntime().revokeUser(userId, opts);
}

export function revokeCollabWorkspace(workspaceId: string): void {
  getCollabRuntime().revokeWorkspace(workspaceId);
}
