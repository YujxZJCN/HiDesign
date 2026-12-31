import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import {
  canAssignWorkspaceRole,
  canModifyWorkspaceMember,
  hasWorkspacePermission,
  isEffectiveWorkspaceOwner,
  isSharedWorkspaceEnabledFromEnv,
  resolveAuthMode,
  WORKSPACE_ROLE_RANK,
  type AuthUser,
  type UserSessionInfo,
  type WorkspaceInviteInfo,
  type WorkspaceMemberInfo,
  type WorkspaceRole,
  type WorkspaceSummary,
} from '@hidesign/shared';
import {
  AuthActionError,
  buildAuthUser,
  DEFAULT_WORKSPACE_ID,
  deriveOpaqueSessionId,
  EMAIL_RE,
  isInviteRecordActive,
  normalizeEmail,
  normalizeRole,
  normalizeWorkspaceName,
  PG_USER_LOCK_NAMESPACE,
  PG_WORKSPACE_LOCK_NAMESPACE,
  pgAdvisoryKey,
  pruneLocalSessionsInPlace,
  readLocalAuthStore,
  readLocalAuthStoreReadOnly,
  sanitizeWorkspaceSlug,
  validateAvatarUrl,
  withAuthLock,
  writeLocalAuthStore,
  type LocalAuthStore,
  type LocalWorkspaceInviteRecord,
  type LocalWorkspaceRecord,
} from './authStore';
import { hashPasswordAsync, sha256Token, timingSafeEqualStrings, verifyPasswordAsync } from './crypto';
import { deleteBrandAssetsByWorkspace } from './brandAssets';
import { deleteCustomDsByWorkspace } from './customDesignSystems';
import { deleteDsSubscriptionsByWorkspace } from './designSystemSubscriptions';
import { deleteResourcesByWorkspace } from './resources';
import {
  deletePersonalAccessTokensByUser,
  deletePersonalAccessTokensByWorkspace,
} from './personalAccessTokens';
import { getPgDb } from './pgClient';
import { deleteProjectsByWorkspace, getProjectCountsByWorkspace } from './repository';
import * as schema from './schema';
import { deleteWorkspaceUsage } from './usage';
import { deleteWorkspaceByokSecret } from './vault';
import {
  deleteUserNotifications,
  deleteUserWorkspaceNotifications,
  deleteWorkspaceNotifications,
} from './notifications';

const MAX_OWNED_WORKSPACES_PER_USER = 20;
const MAX_ACTIVE_INVITES_PER_WORKSPACE = 20;

async function pgLockUser(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  userId: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${PG_USER_LOCK_NAMESPACE}, ${pgAdvisoryKey(`user:${userId}`)})`
  );
}

async function pgLockWorkspace(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  workspaceId: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${PG_WORKSPACE_LOCK_NAMESPACE}, ${pgAdvisoryKey(`ws:${workspaceId}`)})`
  );
}

function normalizeWorkspaceInviteCodeLookup(raw: string): string {
  const trimmed = (raw || '').trim();
  return /^ws-/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

export function isCurrentOpaqueSessionId(
  sessionId: string,
  currentSessionToken: string | undefined
): boolean {
  const targetId = (sessionId || '').trim();
  if (!targetId || !currentSessionToken) return false;
  return deriveOpaqueSessionId(sha256Token(currentSessionToken)) === targetId;
}

function assertAccountsUserActor(
  user: AuthUser,
  env: NodeJS.ProcessEnv = process.env,
  actionLabel = '此操作'
): void {
  if (resolveAuthMode(env) !== 'accounts') {
    throw new AuthActionError(
      `当前鉴权模式未开启多账号管理，无法执行${actionLabel}`,
      403,
      'ACCOUNTS_MODE_DISABLED'
    );
  }
  if (user.isGuest || (user.authSource !== 'session' && user.authSource !== 'proxy')) {
    throw new AuthActionError(
      `仅已登录的团队账号可执行${actionLabel}`,
      403,
      'SESSION_ACCOUNT_REQUIRED'
    );
  }
}

function assertAccountSessionActor(
  user: AuthUser,
  env: NodeJS.ProcessEnv = process.env,
  actionLabel = '此操作'
): void {
  if (resolveAuthMode(env) !== 'accounts') {
    throw new AuthActionError(
      `当前鉴权模式未开启多账号管理，无法执行${actionLabel}`,
      403,
      'ACCOUNTS_MODE_DISABLED'
    );
  }
  if (user.isGuest || user.authSource !== 'session') {
    throw new AuthActionError(
      `仅已登录的本地账号会话可执行${actionLabel}（反向代理 SSO 账号请通过上游身份网关管理）`,
      403,
      'SESSION_ACCOUNT_REQUIRED'
    );
  }
}

function generateWorkspaceInviteCode(): string {
  return `WS-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

function toWorkspaceInviteInfo(
  inv: {
    id: string;
    workspaceId: string;
    code: string;
    role: string;
    createdByUserId: string;
    maxUses: number | null;
    usesCount: number;
    expiresAt: string | Date | null;
    createdAt: string | Date;
  },
  creatorNameMap: Map<string, string>,
  nowMs = Date.now()
): WorkspaceInviteInfo {
  const expiresAtIso =
    inv.expiresAt instanceof Date
      ? inv.expiresAt.toISOString()
      : typeof inv.expiresAt === 'string' && inv.expiresAt
        ? inv.expiresAt
        : null;
  const createdAtIso =
    inv.createdAt instanceof Date ? inv.createdAt.toISOString() : String(inv.createdAt);
  const expMs = expiresAtIso ? Date.parse(expiresAtIso) : Number.NaN;
  const isExpired = Boolean(expiresAtIso && (!Number.isFinite(expMs) || expMs <= nowMs));
  const isExhausted = Boolean(
    inv.maxUses !== null && inv.maxUses !== undefined && inv.usesCount >= inv.maxUses
  );
  return {
    id: inv.id,
    workspaceId: inv.workspaceId,
    code: inv.code,
    role: normalizeRole(inv.role),
    createdByUserId: inv.createdByUserId,
    createdByName: creatorNameMap.get(inv.createdByUserId),
    maxUses: inv.maxUses ?? null,
    usesCount: inv.usesCount,
    expiresAt: expiresAtIso,
    createdAt: createdAtIso,
    isExpired,
    isExhausted,
  };
}

function sortWorkspaceMembers(members: WorkspaceMemberInfo[]): WorkspaceMemberInfo[] {
  return [...members].sort((a, b) => {
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    const rankDiff = (WORKSPACE_ROLE_RANK[b.role] || 0) - (WORKSPACE_ROLE_RANK[a.role] || 0);
    if (rankDiff !== 0) return rankDiff;
    return a.joinedAt.localeCompare(b.joinedAt);
  });
}

function sortWorkspaceSummaries(items: WorkspaceSummary[]): WorkspaceSummary[] {
  return [...items].sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

/**
 * Deletes all workspace-scoped business artifacts across repositories (projects + blobs,
 * custom design systems, encrypted BYOK vault, and daily usage counters).
 */
export async function cascadeCleanupWorkspaceData(workspaceId: string): Promise<void> {
  await Promise.all([
    deleteProjectsByWorkspace(workspaceId).catch(() => 0),
    deleteCustomDsByWorkspace(workspaceId).catch(() => 0),
    deleteDsSubscriptionsByWorkspace(workspaceId).catch(() => 0),
    deleteBrandAssetsByWorkspace(workspaceId).catch(() => 0),
    deleteResourcesByWorkspace(workspaceId).catch(() => 0),
    deletePersonalAccessTokensByWorkspace(workspaceId).catch(() => 0),
    deleteWorkspaceByokSecret(workspaceId).catch(() => undefined),
    deleteWorkspaceUsage(workspaceId).catch(() => 0),
    deleteWorkspaceNotifications(workspaceId).catch(() => 0),
  ]);
}

/**
 * Internal server helper returning a workspace's name and member directory
 * (used for server-side `@member` mention resolution in both authenticated & public-share comments).
 */
export async function listWorkspaceMembersInternal(workspaceId: string): Promise<{
  workspaceName: string;
  members: Array<{
    userId: string;
    email: string;
    name: string;
    role: WorkspaceRole;
    preferredLocale?: 'zh' | 'en';
  }>;
}> {
  const wsId = (workspaceId || '').trim();
  if (!wsId) return { workspaceName: '', members: [] };

  const pgDb = getPgDb();
  if (pgDb) {
    const [wsRow] = await pgDb
      .select({ id: schema.workspaces.id, name: schema.workspaces.name })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, wsId))
      .limit(1);
    const rows = await pgDb
      .select({
        userId: schema.users.id,
        email: schema.users.email,
        name: schema.users.name,
        preferredLocale: schema.users.preferredLocale,
        role: schema.workspaceMembers.role,
      })
      .from(schema.workspaceMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
      .where(eq(schema.workspaceMembers.workspaceId, wsId));
    return {
      workspaceName: wsRow?.name || '',
      members: rows.map((r) => ({
        userId: r.userId,
        email: r.email,
        name: r.name,
        role: normalizeRole(r.role),
        preferredLocale: r.preferredLocale === 'en' ? 'en' : 'zh',
      })),
    };
  }

  const { indexes } = await readLocalAuthStoreReadOnly();
  const ws = indexes.workspacesById.get(wsId);
  const wsMembers = indexes.membershipsByWorkspaceId.get(wsId) || [];
  const members: Array<{
    userId: string;
    email: string;
    name: string;
    role: WorkspaceRole;
    preferredLocale?: 'zh' | 'en';
  }> = [];
  for (let i = 0; i < wsMembers.length; i += 1) {
    const m = wsMembers[i];
    const u = indexes.usersById.get(m.userId);
    if (!u) continue;
    members.push({
      userId: u.id,
      email: u.email,
      name: u.name,
      role: normalizeRole(m.role),
      preferredLocale: u.preferredLocale === 'en' ? 'en' : 'zh',
    });
  }
  return {
    workspaceName: ws?.name || '',
    members,
  };
}

function ensureLocalFallbackWorkspaceForUser(
  store: LocalAuthStore,
  userId: string,
  excludingWorkspaceId: string,
  nowIso: string
): { workspaceId: string; role: WorkspaceRole } {
  const remaining = store.memberships.filter(
    (m) => m.userId === userId && m.workspaceId !== excludingWorkspaceId
  );
  if (remaining.length > 0) {
    return {
      workspaceId: remaining[0].workspaceId,
      role: normalizeRole(remaining[0].role),
    };
  }
  const userRec = store.users.find((u) => u.id === userId);
  const newWsId = `ws-${crypto.randomBytes(6).toString('hex')}`;
  const displayName = userRec?.name || '成员';
  store.workspaces.push({
    id: newWsId,
    name: `${displayName} 的空间`,
    slug: sanitizeWorkspaceSlug(displayName, newWsId),
    ownerUserId: userId,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  store.memberships.push({
    id: `${newWsId}:${userId}`,
    workspaceId: newWsId,
    userId,
    role: 'owner',
    createdAt: nowIso,
  });
  return { workspaceId: newWsId, role: 'owner' };
}

function syncLocalUserPrimaryWorkspace(
  store: LocalAuthStore,
  userId: string,
  fallbackWorkspaceId: string,
  fallbackRole: WorkspaceRole
): void {
  const userRec = store.users.find((u) => u.id === userId);
  if (!userRec) return;
  const stillHasPrimary = store.memberships.some(
    (m) => m.userId === userId && m.workspaceId === userRec.workspaceId
  );
  if (!stillHasPrimary) {
    userRec.workspaceId = fallbackWorkspaceId;
    userRec.role = fallbackRole;
  }
}

// ============================================================================
// Workspace Listing, Creation, Switching, Renaming, and Cascade Deletion
// ============================================================================

export async function listUserWorkspaces(
  user: AuthUser,
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceSummary[]> {
  const sharedDefault = isSharedWorkspaceEnabledFromEnv(env);

  // In `none` or `password` modes, return the user's single active workspace
  if (
    resolveAuthMode(env) !== 'accounts' ||
    user.isGuest ||
    (user.authSource !== 'session' && user.authSource !== 'proxy')
  ) {
    const counts = await getProjectCountsByWorkspace([user.workspaceId]);
    return [
      {
        id: user.workspaceId,
        name: user.workspaceName,
        slug: user.workspaceId,
        ownerUserId: user.isWorkspaceOwner ? user.id : undefined,
        role: user.role,
        isOwner: Boolean(user.isWorkspaceOwner),
        isCurrent: true,
        isDefaultShared: sharedDefault && user.workspaceId === DEFAULT_WORKSPACE_ID,
        memberCount: 1,
        projectCount: counts[user.workspaceId] || 0,
        createdAt: new Date(0).toISOString(),
      },
    ];
  }

  const pgDb = getPgDb();
  if (pgDb) {
    const memberships = await pgDb
      .select()
      .from(schema.workspaceMembers)
      .where(eq(schema.workspaceMembers.userId, user.id))
      .orderBy(asc(schema.workspaceMembers.createdAt));

    if (memberships.length === 0) return [];
    const wsIds = memberships.map((m) => m.workspaceId);

    const [wsRows, memberCountRows, projectCounts] = await Promise.all([
      pgDb.select().from(schema.workspaces).where(inArray(schema.workspaces.id, wsIds)),
      pgDb
        .select({
          workspaceId: schema.workspaceMembers.workspaceId,
          count: sql<number>`count(*)::int`,
        })
        .from(schema.workspaceMembers)
        .where(inArray(schema.workspaceMembers.workspaceId, wsIds))
        .groupBy(schema.workspaceMembers.workspaceId),
      getProjectCountsByWorkspace(wsIds),
    ]);

    const wsMap = new Map(wsRows.map((w) => [w.id, w]));
    const memberCountMap = new Map(memberCountRows.map((r) => [r.workspaceId, Number(r.count || 0)]));

    const summaries: WorkspaceSummary[] = [];
    for (const m of memberships) {
      const ws = wsMap.get(m.workspaceId);
      if (!ws) continue;
      const role = normalizeRole(m.role);
      const isOwner = isEffectiveWorkspaceOwner(role, {
        isWorkspaceOwner: ws.ownerUserId === user.id,
      });
      summaries.push({
        id: ws.id,
        name: ws.name,
        slug: ws.slug,
        ownerUserId: ws.ownerUserId || undefined,
        role,
        isOwner,
        isCurrent: ws.id === user.workspaceId,
        isDefaultShared: sharedDefault && ws.id === DEFAULT_WORKSPACE_ID,
        memberCount: memberCountMap.get(ws.id) || 1,
        projectCount: projectCounts[ws.id] || 0,
        createdAt: ws.createdAt.toISOString(),
        updatedAt: ws.updatedAt.toISOString(),
      });
    }
    return sortWorkspaceSummaries(summaries);
  }

  const { indexes } = await readLocalAuthStoreReadOnly();
  const memberships = indexes.membershipsByUserId.get(user.id) || [];
  if (memberships.length === 0) return [];
  const wsIds = memberships.map((m) => m.workspaceId);
  const projectCounts = await getProjectCountsByWorkspace(wsIds);

  const summaries: WorkspaceSummary[] = [];
  for (const m of memberships) {
    const ws = indexes.workspacesById.get(m.workspaceId);
    if (!ws) continue;
    const role = normalizeRole(m.role);
    const isOwner = isEffectiveWorkspaceOwner(role, {
      isWorkspaceOwner: ws.ownerUserId === user.id,
    });
    summaries.push({
      id: ws.id,
      name: ws.name,
      slug: ws.slug,
      ownerUserId: ws.ownerUserId,
      role,
      isOwner,
      isCurrent: ws.id === user.workspaceId,
      isDefaultShared: sharedDefault && ws.id === DEFAULT_WORKSPACE_ID,
      memberCount: indexes.membershipsByWorkspaceId.get(ws.id)?.length || 1,
      projectCount: projectCounts[ws.id] || 0,
      createdAt: ws.createdAt,
      updatedAt: ws.updatedAt,
    });
  }
  return sortWorkspaceSummaries(summaries);
}

export async function createWorkspaceForUser(
  user: AuthUser,
  input: { name: string; switchSessionToken?: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ workspace: WorkspaceSummary; user: AuthUser }> {
  assertAccountSessionActor(user, env, '创建空间');
  const name = normalizeWorkspaceName(input.name);
  if (!name) {
    throw new AuthActionError('请填写工作空间名称', 400, 'INVALID_WORKSPACE_NAME');
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const workspaceId = `ws-${crypto.randomBytes(6).toString('hex')}`;
  const slug = sanitizeWorkspaceSlug(name, workspaceId);
  const switchHash = input.switchSessionToken ? sha256Token(input.switchSessionToken) : undefined;

  const pgDb = getPgDb();
  if (pgDb) {
    const result = await pgDb.transaction(async (tx) => {
      await pgLockUser(tx, user.id);
      const ownedRows = await tx
        .select({ id: schema.workspaces.id })
        .from(schema.workspaces)
        .where(eq(schema.workspaces.ownerUserId, user.id));
      if (ownedRows.length >= MAX_OWNED_WORKSPACES_PER_USER) {
        throw new AuthActionError(
          `每个账号最多可创建 ${MAX_OWNED_WORKSPACES_PER_USER} 个工作空间`,
          400,
          'WORKSPACE_LIMIT_REACHED'
        );
      }

      await tx.insert(schema.workspaces).values({
        id: workspaceId,
        name,
        slug,
        ownerUserId: user.id,
        createdAt: now,
        updatedAt: now,
      });

      await tx.insert(schema.workspaceMembers).values({
        id: `${workspaceId}:${user.id}`,
        workspaceId,
        userId: user.id,
        role: 'owner',
        createdAt: now,
      });

      let switched = false;
      if (switchHash) {
        const updatedSess = await tx
          .update(schema.sessions)
          .set({ workspaceId })
          .where(and(eq(schema.sessions.tokenHash, switchHash), eq(schema.sessions.userId, user.id)))
          .returning({ tokenHash: schema.sessions.tokenHash });
        if (updatedSess.length === 0) {
          throw new AuthActionError('当前会话无效，请重新登录', 401, 'SESSION_NOT_FOUND');
        }
        switched = true;
      }

      const nextUser = switched
        ? buildAuthUser({
            id: user.id,
            email: user.email,
            name: user.name,
            avatarUrl: user.avatarUrl,
            workspaceId,
            workspaceName: name,
            role: 'owner',
            workspaceOwnerUserId: user.id,
            isGuest: false,
            authSource: 'session',
          })
        : user;

      const summary: WorkspaceSummary = {
        id: workspaceId,
        name,
        slug,
        ownerUserId: user.id,
        role: 'owner',
        isOwner: true,
        isCurrent: switched,
        isDefaultShared: false,
        memberCount: 1,
        projectCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      return { workspace: summary, user: nextUser };
    });
    return result;
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const ownedCount = store.workspaces.filter((w) => w.ownerUserId === user.id).length;
    if (ownedCount >= MAX_OWNED_WORKSPACES_PER_USER) {
      throw new AuthActionError(
        `每个账号最多可创建 ${MAX_OWNED_WORKSPACES_PER_USER} 个工作空间`,
        400,
        'WORKSPACE_LIMIT_REACHED'
      );
    }

    let switched = false;
    let targetSess: (typeof store.sessions)[number] | undefined;
    if (switchHash) {
      targetSess = store.sessions.find((s) => s.tokenHash === switchHash && s.userId === user.id);
      if (!targetSess) {
        throw new AuthActionError('当前会话无效，请重新登录', 401, 'SESSION_NOT_FOUND');
      }
      switched = true;
    }

    const wsRecord: LocalWorkspaceRecord = {
      id: workspaceId,
      name,
      slug,
      ownerUserId: user.id,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    store.workspaces.push(wsRecord);
    store.memberships.push({
      id: `${workspaceId}:${user.id}`,
      workspaceId,
      userId: user.id,
      role: 'owner',
      createdAt: nowIso,
    });

    if (targetSess) {
      targetSess.workspaceId = workspaceId;
    }

    await writeLocalAuthStore(store);

    const nextUser = switched
      ? buildAuthUser({
          id: user.id,
          email: user.email,
          name: user.name,
          avatarUrl: user.avatarUrl,
          workspaceId,
          workspaceName: name,
          role: 'owner',
          workspaceOwnerUserId: user.id,
          isGuest: false,
          authSource: 'session',
        })
      : user;

    const summary: WorkspaceSummary = {
      id: workspaceId,
      name,
      slug,
      ownerUserId: user.id,
      role: 'owner',
      isOwner: true,
      isCurrent: switched,
      isDefaultShared: false,
      memberCount: 1,
      projectCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    return { workspace: summary, user: nextUser };
  });
}

export async function switchUserWorkspace(
  user: AuthUser,
  targetWorkspaceId: string,
  sessionToken: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthUser> {
  assertAccountSessionActor(user, env, '切换空间');
  const wsId = (targetWorkspaceId || '').trim();
  if (!wsId || !sessionToken) {
    throw new AuthActionError('缺少目标空间 ID 或会话凭证', 400, 'INVALID_WORKSPACE_SWITCH');
  }
  const tokenHash = sha256Token(sessionToken);

  const pgDb = getPgDb();
  if (pgDb) {
    const [membership] = await pgDb
      .select()
      .from(schema.workspaceMembers)
      .where(
        and(
          eq(schema.workspaceMembers.userId, user.id),
          eq(schema.workspaceMembers.workspaceId, wsId)
        )
      )
      .limit(1);
    if (!membership) {
      throw new AuthActionError('您不是该工作空间的成员，无法切换', 403, 'NOT_A_MEMBER');
    }

    const [ws] = await pgDb
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, wsId))
      .limit(1);
    if (!ws) {
      throw new AuthActionError('目标工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
    }

    const updatedSess = await pgDb
      .update(schema.sessions)
      .set({ workspaceId: ws.id })
      .where(and(eq(schema.sessions.tokenHash, tokenHash), eq(schema.sessions.userId, user.id)))
      .returning({ tokenHash: schema.sessions.tokenHash });
    if (updatedSess.length === 0) {
      throw new AuthActionError('当前会话无效，请重新登录', 401, 'SESSION_NOT_FOUND');
    }

    return buildAuthUser({
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      workspaceId: ws.id,
      workspaceName: ws.name,
      role: normalizeRole(membership.role),
      workspaceOwnerUserId: ws.ownerUserId,
      isGuest: false,
      authSource: 'session',
    });
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const membership = store.memberships.find(
      (m) => m.userId === user.id && m.workspaceId === wsId
    );
    if (!membership) {
      throw new AuthActionError('您不是该工作空间的成员，无法切换', 403, 'NOT_A_MEMBER');
    }
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) {
      throw new AuthActionError('目标工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
    }
    const sess = store.sessions.find((s) => s.tokenHash === tokenHash && s.userId === user.id);
    if (!sess) {
      throw new AuthActionError('当前会话无效，请重新登录', 401, 'SESSION_NOT_FOUND');
    }
    sess.workspaceId = ws.id;
    await writeLocalAuthStore(store);

    return buildAuthUser({
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      workspaceId: ws.id,
      workspaceName: ws.name,
      role: normalizeRole(membership.role),
      workspaceOwnerUserId: ws.ownerUserId,
      isGuest: false,
      authSource: 'session',
    });
  });
}

export async function updateWorkspaceName(
  user: AuthUser,
  workspaceId: string,
  rawName: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceSummary> {
  assertAccountsUserActor(user, env, '修改空间名称');
  const wsId = (workspaceId || '').trim();
  const nextName = normalizeWorkspaceName(rawName);
  if (!wsId) {
    throw new AuthActionError('缺少空间 ID', 400, 'INVALID_WORKSPACE_ID');
  }
  if (!nextName) {
    throw new AuthActionError('工作空间名称不能为空', 400, 'INVALID_WORKSPACE_NAME');
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const sharedDefault = isSharedWorkspaceEnabledFromEnv(env);
  const projectCounts = await getProjectCountsByWorkspace([wsId]);

  const pgDb = getPgDb();
  if (pgDb) {
    const [ws] = await pgDb
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, wsId))
      .limit(1);
    if (!ws) {
      throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
    }
    const [membership] = await pgDb
      .select()
      .from(schema.workspaceMembers)
      .where(
        and(
          eq(schema.workspaceMembers.workspaceId, wsId),
          eq(schema.workspaceMembers.userId, user.id)
        )
      )
      .limit(1);
    if (!membership) {
      throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
    }
    const role = normalizeRole(membership.role);
    const isOwner = isEffectiveWorkspaceOwner(role, {
      isWorkspaceOwner: ws.ownerUserId === user.id,
    });
    if (!hasWorkspacePermission(role, 'workspace:update', { isWorkspaceOwner: isOwner })) {
      throw new AuthActionError('仅空间所有者或管理员可重命名空间', 403, 'FORBIDDEN');
    }

    await pgDb
      .update(schema.workspaces)
      .set({ name: nextName, updatedAt: now })
      .where(eq(schema.workspaces.id, wsId));

    const [countRow] = await pgDb
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.workspaceMembers)
      .where(eq(schema.workspaceMembers.workspaceId, wsId));

    return {
      id: ws.id,
      name: nextName,
      slug: ws.slug,
      ownerUserId: ws.ownerUserId || undefined,
      role,
      isOwner,
      isCurrent: ws.id === user.workspaceId,
      isDefaultShared: sharedDefault && ws.id === DEFAULT_WORKSPACE_ID,
      memberCount: Number(countRow?.count || 1),
      projectCount: projectCounts[ws.id] || 0,
      createdAt: ws.createdAt.toISOString(),
      updatedAt: nowIso,
    };
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) {
      throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
    }
    const membership = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === user.id
    );
    if (!membership) {
      throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
    }
    const role = normalizeRole(membership.role);
    const isOwner = isEffectiveWorkspaceOwner(role, {
      isWorkspaceOwner: ws.ownerUserId === user.id,
    });
    if (!hasWorkspacePermission(role, 'workspace:update', { isWorkspaceOwner: isOwner })) {
      throw new AuthActionError('仅空间所有者或管理员可重命名空间', 403, 'FORBIDDEN');
    }

    ws.name = nextName;
    ws.updatedAt = nowIso;
    await writeLocalAuthStore(store);

    const memberCount = store.memberships.filter((m) => m.workspaceId === wsId).length;
    return {
      id: ws.id,
      name: nextName,
      slug: ws.slug,
      ownerUserId: ws.ownerUserId,
      role,
      isOwner,
      isCurrent: ws.id === user.workspaceId,
      isDefaultShared: sharedDefault && ws.id === DEFAULT_WORKSPACE_ID,
      memberCount,
      projectCount: projectCounts[ws.id] || 0,
      createdAt: ws.createdAt,
      updatedAt: nowIso,
    };
  });
}

export async function deleteWorkspaceForUser(
  user: AuthUser,
  workspaceId: string,
  opts?: {
    confirmName?: string;
    onBeforeCleanup?: (deletedWorkspaceId: string) => Promise<void> | void;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ deletedWorkspaceId: string; nextUser: AuthUser; affectedUserIds: string[] }> {
  assertAccountSessionActor(user, env, '删除空间');
  const wsId = (workspaceId || '').trim();
  if (!wsId) {
    throw new AuthActionError('缺少空间 ID', 400, 'INVALID_WORKSPACE_ID');
  }
  if (wsId === DEFAULT_WORKSPACE_ID && isSharedWorkspaceEnabledFromEnv(env)) {
    throw new AuthActionError(
      '当前实例已启用默认共享团队空间，无法删除该默认空间',
      409,
      'CANNOT_DELETE_SHARED_DEFAULT_WORKSPACE'
    );
  }

  const now = new Date();
  const nowIso = now.toISOString();

  const pgDb = getPgDb();
  if (pgDb) {
    const { nextUser, affectedUserIds } = await pgDb.transaction(async (tx) => {
      // Lock actor first then workspace to prevent concurrent deletion of last remaining workspace
      await pgLockUser(tx, user.id);
      await pgLockWorkspace(tx, wsId);

      const [ws] = await tx
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, wsId))
        .limit(1);
      if (!ws) {
        throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
      }

      const actorMemberships = await tx
        .select()
        .from(schema.workspaceMembers)
        .where(eq(schema.workspaceMembers.userId, user.id))
        .orderBy(asc(schema.workspaceMembers.createdAt));

      const actorMembership = actorMemberships.find((m) => m.workspaceId === wsId);
      if (!actorMembership) {
        throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
      }

      const actorRole = normalizeRole(actorMembership.role);
      const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
        isWorkspaceOwner: ws.ownerUserId === user.id,
      });
      if (!hasWorkspacePermission(actorRole, 'workspace:delete', { isWorkspaceOwner: actorIsOwner })) {
        throw new AuthActionError('仅空间所有者可删除工作空间', 403, 'FORBIDDEN');
      }

      if (typeof opts?.confirmName === 'string' && opts.confirmName.trim() !== ws.name.trim()) {
        throw new AuthActionError('输入的确认空间名称不匹配', 400, 'CONFIRM_NAME_MISMATCH');
      }

      const actorFallback = actorMemberships.find((m) => m.workspaceId !== wsId);
      if (!actorFallback) {
        throw new AuthActionError(
          '无法删除最后一个工作空间，每个账号至少需保留一个空间',
          409,
          'CANNOT_DELETE_LAST_WORKSPACE'
        );
      }

      // Ensure every member of the deleted workspace has a valid fallback workspace & re-home their sessions
      const wsMembers = await tx
        .select()
        .from(schema.workspaceMembers)
        .where(eq(schema.workspaceMembers.workspaceId, wsId));
      const txAffectedUserIds = Array.from(new Set(wsMembers.map((m) => m.userId)));

      for (const member of wsMembers) {
        const otherMemberships = await tx
          .select()
          .from(schema.workspaceMembers)
          .where(
            and(
              eq(schema.workspaceMembers.userId, member.userId),
              ne(schema.workspaceMembers.workspaceId, wsId)
            )
          )
          .orderBy(asc(schema.workspaceMembers.createdAt))
          .limit(1);

        let fallbackWsId = otherMemberships[0]?.workspaceId;
        if (!fallbackWsId) {
          const [memberUser] = await tx
            .select()
            .from(schema.users)
            .where(eq(schema.users.id, member.userId))
            .limit(1);
          fallbackWsId = `ws-${crypto.randomBytes(6).toString('hex')}`;
          const displayName = memberUser?.name || '成员';
          await tx.insert(schema.workspaces).values({
            id: fallbackWsId,
            name: `${displayName} 的空间`,
            slug: sanitizeWorkspaceSlug(displayName, fallbackWsId),
            ownerUserId: member.userId,
            createdAt: now,
            updatedAt: now,
          });
          await tx.insert(schema.workspaceMembers).values({
            id: `${fallbackWsId}:${member.userId}`,
            workspaceId: fallbackWsId,
            userId: member.userId,
            role: 'owner',
            createdAt: now,
          });
        }

        await tx
          .update(schema.sessions)
          .set({ workspaceId: fallbackWsId })
          .where(
            and(eq(schema.sessions.userId, member.userId), eq(schema.sessions.workspaceId, wsId))
          );
      }

      // Delete workspace (cascades workspace_members, workspace_invites & notifications via FK)
      await tx.delete(schema.workspaces).where(eq(schema.workspaces.id, wsId));

      // Compute actor's post-delete active AuthUser
      const resolvedWsId = user.workspaceId === wsId ? actorFallback.workspaceId : user.workspaceId;
      const resolvedMembership =
        actorMemberships.find((m) => m.workspaceId === resolvedWsId) || actorFallback;
      const [resolvedWs] = await tx
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, resolvedMembership.workspaceId))
        .limit(1);

      return {
        affectedUserIds: txAffectedUserIds,
        nextUser: buildAuthUser({
          id: user.id,
          email: user.email,
          name: user.name,
          avatarUrl: user.avatarUrl,
          workspaceId: resolvedMembership.workspaceId,
          workspaceName: resolvedWs?.name || `${user.name} 的空间`,
          role: normalizeRole(resolvedMembership.role),
          workspaceOwnerUserId: resolvedWs?.ownerUserId,
          isGuest: false,
          authSource: 'session',
        }),
      };
    });

    if (opts?.onBeforeCleanup) {
      await opts.onBeforeCleanup(wsId);
    }
    await cascadeCleanupWorkspaceData(wsId);
    return { deletedWorkspaceId: wsId, nextUser, affectedUserIds };
  }

  const { nextUser, affectedUserIds } = await withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) {
      throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
    }
    const actorMemberships = store.memberships.filter((m) => m.userId === user.id);
    const actorMembership = actorMemberships.find((m) => m.workspaceId === wsId);
    if (!actorMembership) {
      throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
    }
    const actorRole = normalizeRole(actorMembership.role);
    const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
      isWorkspaceOwner: ws.ownerUserId === user.id,
    });
    if (!hasWorkspacePermission(actorRole, 'workspace:delete', { isWorkspaceOwner: actorIsOwner })) {
      throw new AuthActionError('仅空间所有者可删除工作空间', 403, 'FORBIDDEN');
    }
    if (typeof opts?.confirmName === 'string' && opts.confirmName.trim() !== ws.name.trim()) {
      throw new AuthActionError('输入的确认空间名称不匹配', 400, 'CONFIRM_NAME_MISMATCH');
    }
    const actorFallback = actorMemberships.find((m) => m.workspaceId !== wsId);
    if (!actorFallback) {
      throw new AuthActionError(
        '无法删除最后一个工作空间，每个账号至少需保留一个空间',
        409,
        'CANNOT_DELETE_LAST_WORKSPACE'
      );
    }

    const localAffectedUserIds = Array.from(
      new Set(store.memberships.filter((m) => m.workspaceId === wsId).map((m) => m.userId))
    );

    const fallbackByUser = new Map<string, { workspaceId: string; role: WorkspaceRole }>();
    for (const uid of localAffectedUserIds) {
      const fb = ensureLocalFallbackWorkspaceForUser(store, uid, wsId, nowIso);
      fallbackByUser.set(uid, fb);
    }

    // Remove memberships, invites, and workspace record
    store.memberships = store.memberships.filter((m) => m.workspaceId !== wsId);
    store.invites = store.invites.filter((inv) => inv.workspaceId !== wsId);
    store.workspaces = store.workspaces.filter((w) => w.id !== wsId);

    // Re-home all sessions & legacy primary workspace fields pointing to deleted workspace
    for (const sess of store.sessions) {
      if (sess.workspaceId === wsId) {
        const fb = fallbackByUser.get(sess.userId);
        if (fb) {
          sess.workspaceId = fb.workspaceId;
        }
      }
    }
    for (const [uid, fb] of fallbackByUser.entries()) {
      syncLocalUserPrimaryWorkspace(store, uid, fb.workspaceId, fb.role);
    }

    await writeLocalAuthStore(store);

    const resolvedWsId = user.workspaceId === wsId ? actorFallback.workspaceId : user.workspaceId;
    const resolvedMembership =
      store.memberships.find((m) => m.userId === user.id && m.workspaceId === resolvedWsId) ||
      store.memberships.find((m) => m.userId === user.id)!;
    const resolvedWs = store.workspaces.find((w) => w.id === resolvedMembership.workspaceId);

    return {
      affectedUserIds: localAffectedUserIds,
      nextUser: buildAuthUser({
        id: user.id,
        email: user.email,
        name: user.name,
        avatarUrl: user.avatarUrl,
        workspaceId: resolvedMembership.workspaceId,
        workspaceName: resolvedWs?.name || `${user.name} 的空间`,
        role: normalizeRole(resolvedMembership.role),
        workspaceOwnerUserId: resolvedWs?.ownerUserId,
        isGuest: false,
        authSource: 'session',
      }),
    };
  });

  if (opts?.onBeforeCleanup) {
    await opts.onBeforeCleanup(wsId);
  }
  await cascadeCleanupWorkspaceData(wsId);
  return { deletedWorkspaceId: wsId, nextUser, affectedUserIds };
}

// ============================================================================
// Workspace Members, Roles, Ownership Transfer, and Leaving
// ============================================================================

export async function listWorkspaceMembers(
  actor: AuthUser,
  workspaceId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceMemberInfo[]> {
  assertAccountsUserActor(actor, env, '查看空间成员');
  const wsId = (workspaceId || '').trim();
  if (!wsId) {
    throw new AuthActionError('缺少空间 ID', 400, 'INVALID_WORKSPACE_ID');
  }

  const pgDb = getPgDb();
  if (pgDb) {
    const [ws] = await pgDb
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, wsId))
      .limit(1);
    if (!ws) {
      throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
    }

    const rows = await pgDb
      .select({
        userId: schema.workspaceMembers.userId,
        role: schema.workspaceMembers.role,
        joinedAt: schema.workspaceMembers.createdAt,
        email: schema.users.email,
        name: schema.users.name,
        avatarUrl: schema.users.avatarUrl,
      })
      .from(schema.workspaceMembers)
      .innerJoin(schema.users, eq(schema.workspaceMembers.userId, schema.users.id))
      .where(eq(schema.workspaceMembers.workspaceId, wsId));

    if (!rows.some((r) => r.userId === actor.id)) {
      throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
    }

    return sortWorkspaceMembers(
      rows.map((r) => {
        const role = normalizeRole(r.role);
        return {
          userId: r.userId,
          email: r.email,
          name: r.name,
          avatarUrl: r.avatarUrl || undefined,
          role,
          isOwner: isEffectiveWorkspaceOwner(role, {
            isWorkspaceOwner: ws.ownerUserId === r.userId,
          }),
          isSelf: r.userId === actor.id,
          joinedAt: r.joinedAt.toISOString(),
        };
      })
    );
  }

  const { indexes } = await readLocalAuthStoreReadOnly();
  const ws = indexes.workspacesById.get(wsId);
  if (!ws) {
    throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
  }
  if (!indexes.membershipByKey.has(`${wsId}::${actor.id}`)) {
    throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
  }
  const wsMembers = indexes.membershipsByWorkspaceId.get(wsId) || [];

  const members: WorkspaceMemberInfo[] = [];
  for (let i = 0; i < wsMembers.length; i += 1) {
    const m = wsMembers[i];
    const u = indexes.usersById.get(m.userId);
    if (!u) continue;
    const role = normalizeRole(m.role);
    members.push({
      userId: u.id,
      email: u.email,
      name: u.name,
      avatarUrl: u.avatarUrl,
      role,
      isOwner: isEffectiveWorkspaceOwner(role, {
        isWorkspaceOwner: ws.ownerUserId === u.id,
      }),
      isSelf: u.id === actor.id,
      joinedAt: m.createdAt,
    });
  }
  return sortWorkspaceMembers(members);
}

export async function addWorkspaceMemberByEmail(
  actor: AuthUser,
  workspaceId: string,
  input: { email: string; role?: WorkspaceRole },
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceMemberInfo> {
  assertAccountsUserActor(actor, env, '添加空间成员');
  const wsId = (workspaceId || '').trim();
  const email = normalizeEmail(input.email);
  if (!wsId) throw new AuthActionError('缺少空间 ID', 400, 'INVALID_WORKSPACE_ID');
  if (!email || !EMAIL_RE.test(email)) {
    throw new AuthActionError('请填写有效的成员邮箱地址', 400, 'INVALID_EMAIL');
  }
  const targetRole: WorkspaceRole = input.role ? normalizeRole(input.role) : 'editor';
  if (input.role && input.role !== 'admin' && input.role !== 'editor' && input.role !== 'viewer') {
    throw new AuthActionError('仅可分配管理员、编辑者或查看者角色', 400, 'INVALID_ROLE');
  }

  const now = new Date();
  const nowIso = now.toISOString();

  const pgDb = getPgDb();
  if (pgDb) {
    return pgDb.transaction(async (tx) => {
      await pgLockWorkspace(tx, wsId);

      const [ws] = await tx
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, wsId))
        .limit(1);
      if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

      const [actorMem] = await tx
        .select()
        .from(schema.workspaceMembers)
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, wsId),
            eq(schema.workspaceMembers.userId, actor.id)
          )
        )
        .limit(1);
      if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');

      const actorRole = normalizeRole(actorMem.role);
      const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
        isWorkspaceOwner: ws.ownerUserId === actor.id,
      });
      if (!hasWorkspacePermission(actorRole, 'workspace:manage_members', { isWorkspaceOwner: actorIsOwner })) {
        throw new AuthActionError('仅空间所有者或管理员可添加成员', 403, 'FORBIDDEN');
      }
      if (!canAssignWorkspaceRole(actorRole, targetRole, { actorIsWorkspaceOwner: actorIsOwner })) {
        throw new AuthActionError('当前权限不足以分配该角色', 403, 'FORBIDDEN_ROLE_ASSIGNMENT');
      }

      const [targetUser] = await tx
        .select()
        .from(schema.users)
        .where(eq(schema.users.email, email))
        .limit(1);
      if (!targetUser) {
        throw new AuthActionError(
          '该邮箱尚未注册账号，可生成空间邀请码发给对方注册并直接加入',
          404,
          'USER_NOT_FOUND'
        );
      }

      const [existingMem] = await tx
        .select()
        .from(schema.workspaceMembers)
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, wsId),
            eq(schema.workspaceMembers.userId, targetUser.id)
          )
        )
        .limit(1);
      if (existingMem) {
        throw new AuthActionError('该用户已经是此工作空间的成员', 409, 'ALREADY_MEMBER');
      }

      await tx.insert(schema.workspaceMembers).values({
        id: `${wsId}:${targetUser.id}`,
        workspaceId: wsId,
        userId: targetUser.id,
        role: targetRole,
        createdAt: now,
      });

      return {
        userId: targetUser.id,
        email: targetUser.email,
        name: targetUser.name,
        avatarUrl: targetUser.avatarUrl || undefined,
        role: targetRole,
        isOwner: false,
        isSelf: targetUser.id === actor.id,
        joinedAt: nowIso,
      };
    });
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

    const actorMem = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === actor.id
    );
    if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');

    const actorRole = normalizeRole(actorMem.role);
    const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
      isWorkspaceOwner: ws.ownerUserId === actor.id,
    });
    if (!hasWorkspacePermission(actorRole, 'workspace:manage_members', { isWorkspaceOwner: actorIsOwner })) {
      throw new AuthActionError('仅空间所有者或管理员可添加成员', 403, 'FORBIDDEN');
    }
    if (!canAssignWorkspaceRole(actorRole, targetRole, { actorIsWorkspaceOwner: actorIsOwner })) {
      throw new AuthActionError('当前权限不足以分配该角色', 403, 'FORBIDDEN_ROLE_ASSIGNMENT');
    }

    const targetUser = store.users.find((u) => u.email.toLowerCase() === email);
    if (!targetUser) {
      throw new AuthActionError(
        '该邮箱尚未注册账号，可生成空间邀请码发给对方注册并直接加入',
        404,
        'USER_NOT_FOUND'
      );
    }

    const already = store.memberships.some(
      (m) => m.workspaceId === wsId && m.userId === targetUser.id
    );
    if (already) {
      throw new AuthActionError('该用户已经是此工作空间的成员', 409, 'ALREADY_MEMBER');
    }

    store.memberships.push({
      id: `${wsId}:${targetUser.id}`,
      workspaceId: wsId,
      userId: targetUser.id,
      role: targetRole,
      createdAt: nowIso,
    });
    await writeLocalAuthStore(store);

    return {
      userId: targetUser.id,
      email: targetUser.email,
      name: targetUser.name,
      avatarUrl: targetUser.avatarUrl,
      role: targetRole,
      isOwner: false,
      isSelf: targetUser.id === actor.id,
      joinedAt: nowIso,
    };
  });
}

export async function updateWorkspaceMemberRole(
  actor: AuthUser,
  workspaceId: string,
  targetUserId: string,
  nextRoleRaw: WorkspaceRole,
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceMemberInfo> {
  assertAccountsUserActor(actor, env, '修改成员角色');
  const wsId = (workspaceId || '').trim();
  const targetId = (targetUserId || '').trim();
  if (!wsId || !targetId) {
    throw new AuthActionError('缺少空间 ID 或成员 ID', 400, 'INVALID_PARAMS');
  }
  if (targetId === actor.id) {
    throw new AuthActionError('不能直接修改自己的空间角色', 400, 'CANNOT_CHANGE_OWN_ROLE');
  }
  if (nextRoleRaw !== 'admin' && nextRoleRaw !== 'editor' && nextRoleRaw !== 'viewer') {
    throw new AuthActionError(
      '角色仅可设为管理员、编辑者或查看者（如需转让所有者请使用所有权转让功能）',
      400,
      'INVALID_ROLE'
    );
  }

  const pgDb = getPgDb();
  if (pgDb) {
    return pgDb.transaction(async (tx) => {
      await pgLockWorkspace(tx, wsId);

      const [ws] = await tx
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, wsId))
        .limit(1);
      if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

      const [actorMem, targetMem] = await Promise.all([
        tx
          .select()
          .from(schema.workspaceMembers)
          .where(
            and(
              eq(schema.workspaceMembers.workspaceId, wsId),
              eq(schema.workspaceMembers.userId, actor.id)
            )
          )
          .limit(1)
          .then((r) => r[0]),
        tx
          .select()
          .from(schema.workspaceMembers)
          .where(
            and(
              eq(schema.workspaceMembers.workspaceId, wsId),
              eq(schema.workspaceMembers.userId, targetId)
            )
          )
          .limit(1)
          .then((r) => r[0]),
      ]);

      if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
      if (!targetMem) throw new AuthActionError('目标成员不在该工作空间中', 404, 'MEMBER_NOT_FOUND');

      const actorRole = normalizeRole(actorMem.role);
      const targetRole = normalizeRole(targetMem.role);
      const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
        isWorkspaceOwner: ws.ownerUserId === actor.id,
      });
      const targetIsOwner = isEffectiveWorkspaceOwner(targetRole, {
        isWorkspaceOwner: ws.ownerUserId === targetId,
      });

      if (
        !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
          isWorkspaceOwner: actorIsOwner,
        }) ||
        !canModifyWorkspaceMember(actorRole, targetRole, {
          actorIsWorkspaceOwner: actorIsOwner,
          targetIsWorkspaceOwner: targetIsOwner,
        }) ||
        !canAssignWorkspaceRole(actorRole, nextRoleRaw, {
          actorIsWorkspaceOwner: actorIsOwner,
        })
      ) {
        throw new AuthActionError('当前权限不足以变更该成员的角色', 403, 'FORBIDDEN_ROLE_CHANGE');
      }

      await tx
        .update(schema.workspaceMembers)
        .set({ role: nextRoleRaw })
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, wsId),
            eq(schema.workspaceMembers.userId, targetId)
          )
        );

      const [targetUser] = await tx
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, targetId))
        .limit(1);

      return {
        userId: targetId,
        email: targetUser?.email || '',
        name: targetUser?.name || '成员',
        avatarUrl: targetUser?.avatarUrl || undefined,
        role: nextRoleRaw,
        isOwner: false,
        isSelf: false,
        joinedAt: targetMem.createdAt.toISOString(),
      };
    });
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

    const actorMem = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === actor.id
    );
    if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
    const targetMem = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === targetId
    );
    if (!targetMem) throw new AuthActionError('目标成员不在该工作空间中', 404, 'MEMBER_NOT_FOUND');

    const actorRole = normalizeRole(actorMem.role);
    const targetRole = normalizeRole(targetMem.role);
    const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
      isWorkspaceOwner: ws.ownerUserId === actor.id,
    });
    const targetIsOwner = isEffectiveWorkspaceOwner(targetRole, {
      isWorkspaceOwner: ws.ownerUserId === targetId,
    });

    if (
      !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
        isWorkspaceOwner: actorIsOwner,
      }) ||
      !canModifyWorkspaceMember(actorRole, targetRole, {
        actorIsWorkspaceOwner: actorIsOwner,
        targetIsWorkspaceOwner: targetIsOwner,
      }) ||
      !canAssignWorkspaceRole(actorRole, nextRoleRaw, {
        actorIsWorkspaceOwner: actorIsOwner,
      })
    ) {
      throw new AuthActionError('当前权限不足以变更该成员的角色', 403, 'FORBIDDEN_ROLE_CHANGE');
    }

    targetMem.role = nextRoleRaw;
    const targetUser = store.users.find((u) => u.id === targetId);
    if (targetUser && targetUser.workspaceId === wsId) {
      targetUser.role = nextRoleRaw;
    }
    await writeLocalAuthStore(store);

    return {
      userId: targetId,
      email: targetUser?.email || '',
      name: targetUser?.name || '成员',
      avatarUrl: targetUser?.avatarUrl,
      role: nextRoleRaw,
      isOwner: false,
      isSelf: false,
      joinedAt: targetMem.createdAt,
    };
  });
}

export async function transferWorkspaceOwnership(
  actor: AuthUser,
  workspaceId: string,
  targetUserId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ nextUser: AuthUser }> {
  assertAccountsUserActor(actor, env, '转让空间所有权');
  const wsId = (workspaceId || '').trim();
  const targetId = (targetUserId || '').trim();
  if (!wsId || !targetId) {
    throw new AuthActionError('缺少空间 ID 或目标成员 ID', 400, 'INVALID_PARAMS');
  }
  if (targetId === actor.id) {
    throw new AuthActionError('您已经是该空间的所有者', 400, 'ALREADY_OWNER');
  }

  const now = new Date();
  const nowIso = now.toISOString();

  const pgDb = getPgDb();
  if (pgDb) {
    const nextUser = await pgDb.transaction(async (tx) => {
      await pgLockWorkspace(tx, wsId);

      const [ws] = await tx
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, wsId))
        .limit(1);
      if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

      const [actorMem, targetMem] = await Promise.all([
        tx
          .select()
          .from(schema.workspaceMembers)
          .where(
            and(
              eq(schema.workspaceMembers.workspaceId, wsId),
              eq(schema.workspaceMembers.userId, actor.id)
            )
          )
          .limit(1)
          .then((r) => r[0]),
        tx
          .select()
          .from(schema.workspaceMembers)
          .where(
            and(
              eq(schema.workspaceMembers.workspaceId, wsId),
              eq(schema.workspaceMembers.userId, targetId)
            )
          )
          .limit(1)
          .then((r) => r[0]),
      ]);

      if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
      if (!targetMem) throw new AuthActionError('目标成员不在该工作空间中', 404, 'MEMBER_NOT_FOUND');

      const actorRole = normalizeRole(actorMem.role);
      const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
        isWorkspaceOwner: ws.ownerUserId === actor.id,
      });
      if (
        !hasWorkspacePermission(actorRole, 'workspace:transfer_ownership', {
          isWorkspaceOwner: actorIsOwner,
        })
      ) {
        throw new AuthActionError('仅空间所有者可转让所有权', 403, 'FORBIDDEN');
      }

      await tx
        .update(schema.workspaces)
        .set({ ownerUserId: targetId, updatedAt: now })
        .where(eq(schema.workspaces.id, wsId));
      await tx
        .update(schema.workspaceMembers)
        .set({ role: 'owner' })
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, wsId),
            eq(schema.workspaceMembers.userId, targetId)
          )
        );
      await tx
        .update(schema.workspaceMembers)
        .set({ role: 'admin' })
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, wsId),
            eq(schema.workspaceMembers.userId, actor.id)
          )
        );

      if (actor.workspaceId === wsId) {
        return buildAuthUser({
          id: actor.id,
          email: actor.email,
          name: actor.name,
          avatarUrl: actor.avatarUrl,
          workspaceId: ws.id,
          workspaceName: ws.name,
          role: 'admin',
          workspaceOwnerUserId: targetId,
          isGuest: false,
          authSource: actor.authSource || 'session',
        });
      }
      return actor;
    });
    return { nextUser };
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

    const actorMem = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === actor.id
    );
    const targetMem = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === targetId
    );
    if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
    if (!targetMem) throw new AuthActionError('目标成员不在该工作空间中', 404, 'MEMBER_NOT_FOUND');

    const actorRole = normalizeRole(actorMem.role);
    const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
      isWorkspaceOwner: ws.ownerUserId === actor.id,
    });
    if (
      !hasWorkspacePermission(actorRole, 'workspace:transfer_ownership', {
        isWorkspaceOwner: actorIsOwner,
      })
    ) {
      throw new AuthActionError('仅空间所有者可转让所有权', 403, 'FORBIDDEN');
    }

    ws.ownerUserId = targetId;
    ws.updatedAt = nowIso;
    targetMem.role = 'owner';
    actorMem.role = 'admin';

    const actorRec = store.users.find((u) => u.id === actor.id);
    if (actorRec && actorRec.workspaceId === wsId) actorRec.role = 'admin';
    const targetRec = store.users.find((u) => u.id === targetId);
    if (targetRec && targetRec.workspaceId === wsId) targetRec.role = 'owner';

    await writeLocalAuthStore(store);

    const nextUser =
      actor.workspaceId === wsId
        ? buildAuthUser({
            id: actor.id,
            email: actor.email,
            name: actor.name,
            avatarUrl: actor.avatarUrl,
            workspaceId: ws.id,
            workspaceName: ws.name,
            role: 'admin',
            workspaceOwnerUserId: targetId,
            isGuest: false,
            authSource: actor.authSource || 'session',
          })
        : actor;

    return { nextUser };
  });
}

export async function removeWorkspaceMember(
  actor: AuthUser,
  workspaceId: string,
  targetUserId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ removedUserId: string; nextUser: AuthUser }> {
  assertAccountsUserActor(actor, env, '移除成员或退出空间');
  const wsId = (workspaceId || '').trim();
  const targetId = (targetUserId || '').trim();
  if (!wsId || !targetId) {
    throw new AuthActionError('缺少空间 ID 或成员 ID', 400, 'INVALID_PARAMS');
  }
  const isSelfLeave = targetId === actor.id;
  const now = new Date();
  const nowIso = now.toISOString();

  const pgDb = getPgDb();
  if (pgDb) {
    const nextUser = await pgDb.transaction(async (tx) => {
      // Lock target user first then workspace to prevent concurrent self-leave leaving 0 workspaces
      await pgLockUser(tx, targetId);
      await pgLockWorkspace(tx, wsId);

      const [ws] = await tx
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, wsId))
        .limit(1);
      if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

      const [actorMem, targetMem] = await Promise.all([
        tx
          .select()
          .from(schema.workspaceMembers)
          .where(
            and(
              eq(schema.workspaceMembers.workspaceId, wsId),
              eq(schema.workspaceMembers.userId, actor.id)
            )
          )
          .limit(1)
          .then((r) => r[0]),
        tx
          .select()
          .from(schema.workspaceMembers)
          .where(
            and(
              eq(schema.workspaceMembers.workspaceId, wsId),
              eq(schema.workspaceMembers.userId, targetId)
            )
          )
          .limit(1)
          .then((r) => r[0]),
      ]);

      if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
      if (!targetMem) throw new AuthActionError('目标成员不在该工作空间中', 404, 'MEMBER_NOT_FOUND');

      const actorRole = normalizeRole(actorMem.role);
      const targetRole = normalizeRole(targetMem.role);
      const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
        isWorkspaceOwner: ws.ownerUserId === actor.id,
      });
      const targetIsOwner = isEffectiveWorkspaceOwner(targetRole, {
        isWorkspaceOwner: ws.ownerUserId === targetId,
      });

      const targetOtherMemberships = await tx
        .select()
        .from(schema.workspaceMembers)
        .where(
          and(
            eq(schema.workspaceMembers.userId, targetId),
            ne(schema.workspaceMembers.workspaceId, wsId)
          )
        )
        .orderBy(asc(schema.workspaceMembers.createdAt));

      if (isSelfLeave) {
        if (actorIsOwner) {
          throw new AuthActionError(
            '空间所有者无法直接退出，请先转让所有权或删除该空间',
            409,
            'OWNER_CANNOT_LEAVE'
          );
        }
        if (targetOtherMemberships.length === 0) {
          throw new AuthActionError(
            '无法退出最后一个工作空间，请先创建或加入其他空间',
            409,
            'CANNOT_LEAVE_LAST_WORKSPACE'
          );
        }
      } else {
        if (
          !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
            isWorkspaceOwner: actorIsOwner,
          }) ||
          !canModifyWorkspaceMember(actorRole, targetRole, {
            actorIsWorkspaceOwner: actorIsOwner,
            targetIsWorkspaceOwner: targetIsOwner,
          })
        ) {
          throw new AuthActionError('当前权限不足以移除该成员', 403, 'FORBIDDEN_MEMBER_REMOVE');
        }
      }

      let fallbackWsId = targetOtherMemberships[0]?.workspaceId;
      let fallbackRole: WorkspaceRole = normalizeRole(targetOtherMemberships[0]?.role);

      if (!fallbackWsId) {
        // Removed member had no other workspace -> provision a clean personal fallback workspace
        const [targetUser] = await tx
          .select()
          .from(schema.users)
          .where(eq(schema.users.id, targetId))
          .limit(1);
        fallbackWsId = `ws-${crypto.randomBytes(6).toString('hex')}`;
        fallbackRole = 'owner';
        const displayName = targetUser?.name || '成员';
        await tx.insert(schema.workspaces).values({
          id: fallbackWsId,
          name: `${displayName} 的空间`,
          slug: sanitizeWorkspaceSlug(displayName, fallbackWsId),
          ownerUserId: targetId,
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(schema.workspaceMembers).values({
          id: `${fallbackWsId}:${targetId}`,
          workspaceId: fallbackWsId,
          userId: targetId,
          role: 'owner',
          createdAt: now,
        });
      }

      await tx
        .delete(schema.workspaceMembers)
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, wsId),
            eq(schema.workspaceMembers.userId, targetId)
          )
        );

      // Prune workspace-scoped notifications so removed members never see stale private workspace alerts
      await tx
        .delete(schema.notifications)
        .where(
          and(
            eq(schema.notifications.workspaceId, wsId),
            eq(schema.notifications.userId, targetId)
          )
        );

      // Immediately re-home ALL active sessions of target pointing to removed workspace!
      await tx
        .update(schema.sessions)
        .set({ workspaceId: fallbackWsId })
        .where(and(eq(schema.sessions.userId, targetId), eq(schema.sessions.workspaceId, wsId)));

      if (isSelfLeave && actor.workspaceId === wsId) {
        const [fbWs] = await tx
          .select()
          .from(schema.workspaces)
          .where(eq(schema.workspaces.id, fallbackWsId))
          .limit(1);
        return buildAuthUser({
          id: actor.id,
          email: actor.email,
          name: actor.name,
          avatarUrl: actor.avatarUrl,
          workspaceId: fallbackWsId,
          workspaceName: fbWs?.name || `${actor.name} 的空间`,
          role: fallbackRole,
          workspaceOwnerUserId: fbWs?.ownerUserId,
          isGuest: false,
          authSource: actor.authSource || 'session',
        });
      }
      return actor;
    });

    return { removedUserId: targetId, nextUser };
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

    const actorMem = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === actor.id
    );
    const targetMem = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === targetId
    );
    if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');
    if (!targetMem) throw new AuthActionError('目标成员不在该工作空间中', 404, 'MEMBER_NOT_FOUND');

    const actorRole = normalizeRole(actorMem.role);
    const targetRole = normalizeRole(targetMem.role);
    const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
      isWorkspaceOwner: ws.ownerUserId === actor.id,
    });
    const targetIsOwner = isEffectiveWorkspaceOwner(targetRole, {
      isWorkspaceOwner: ws.ownerUserId === targetId,
    });

    const targetOtherMemberships = store.memberships.filter(
      (m) => m.userId === targetId && m.workspaceId !== wsId
    );

    if (isSelfLeave) {
      if (actorIsOwner) {
        throw new AuthActionError(
          '空间所有者无法直接退出，请先转让所有权或删除该空间',
          409,
          'OWNER_CANNOT_LEAVE'
        );
      }
      if (targetOtherMemberships.length === 0) {
        throw new AuthActionError(
          '无法退出最后一个工作空间，请先创建或加入其他空间',
          409,
          'CANNOT_LEAVE_LAST_WORKSPACE'
        );
      }
    } else {
      if (
        !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
          isWorkspaceOwner: actorIsOwner,
        }) ||
        !canModifyWorkspaceMember(actorRole, targetRole, {
          actorIsWorkspaceOwner: actorIsOwner,
          targetIsWorkspaceOwner: targetIsOwner,
        })
      ) {
        throw new AuthActionError('当前权限不足以移除该成员', 403, 'FORBIDDEN_MEMBER_REMOVE');
      }
    }

    const fb = ensureLocalFallbackWorkspaceForUser(store, targetId, wsId, nowIso);
    store.memberships = store.memberships.filter(
      (m) => !(m.workspaceId === wsId && m.userId === targetId)
    );

    // Immediately re-home ALL active sessions of target pointing to removed workspace
    for (const sess of store.sessions) {
      if (sess.userId === targetId && sess.workspaceId === wsId) {
        sess.workspaceId = fb.workspaceId;
      }
    }
    syncLocalUserPrimaryWorkspace(store, targetId, fb.workspaceId, fb.role);
    await writeLocalAuthStore(store);
    await deleteUserWorkspaceNotifications(targetId, wsId).catch(() => 0);

    if (isSelfLeave && actor.workspaceId === wsId) {
      const fbWs = store.workspaces.find((w) => w.id === fb.workspaceId);
      return {
        removedUserId: targetId,
        nextUser: buildAuthUser({
          id: actor.id,
          email: actor.email,
          name: actor.name,
          avatarUrl: actor.avatarUrl,
          workspaceId: fb.workspaceId,
          workspaceName: fbWs?.name || `${actor.name} 的空间`,
          role: fb.role,
          workspaceOwnerUserId: fbWs?.ownerUserId,
          isGuest: false,
          authSource: actor.authSource || 'session',
        }),
      };
    }

    return { removedUserId: targetId, nextUser: actor };
  });
}

// ============================================================================
// Per-Workspace Invite Codes & Join by Invite Code
// ============================================================================

export async function listWorkspaceInvites(
  actor: AuthUser,
  workspaceId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceInviteInfo[]> {
  assertAccountsUserActor(actor, env, '查看空间邀请码');
  const wsId = (workspaceId || '').trim();
  if (!wsId) throw new AuthActionError('缺少空间 ID', 400, 'INVALID_WORKSPACE_ID');

  const pgDb = getPgDb();
  if (pgDb) {
    const [ws] = await pgDb
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, wsId))
      .limit(1);
    if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

    const [actorMem] = await pgDb
      .select()
      .from(schema.workspaceMembers)
      .where(
        and(
          eq(schema.workspaceMembers.workspaceId, wsId),
          eq(schema.workspaceMembers.userId, actor.id)
        )
      )
      .limit(1);
    if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');

    const actorRole = normalizeRole(actorMem.role);
    const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
      isWorkspaceOwner: ws.ownerUserId === actor.id,
    });
    if (
      !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
        isWorkspaceOwner: actorIsOwner,
      })
    ) {
      throw new AuthActionError('仅空间所有者或管理员可查看邀请码', 403, 'FORBIDDEN');
    }

    const invites = await pgDb
      .select()
      .from(schema.workspaceInvites)
      .where(eq(schema.workspaceInvites.workspaceId, wsId))
      .orderBy(desc(schema.workspaceInvites.createdAt));

    const creatorIds = Array.from(new Set(invites.map((i) => i.createdByUserId)));
    const creators =
      creatorIds.length > 0
        ? await pgDb
            .select({ id: schema.users.id, name: schema.users.name })
            .from(schema.users)
            .where(inArray(schema.users.id, creatorIds))
        : [];
    const creatorNameMap = new Map(creators.map((c) => [c.id, c.name]));

    return invites.map((inv) => toWorkspaceInviteInfo(inv, creatorNameMap));
  }

  const { store, indexes } = await readLocalAuthStoreReadOnly();
  const ws = indexes.workspacesById.get(wsId);
  if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
  const actorMem = indexes.membershipByKey.get(`${wsId}::${actor.id}`);
  if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');

  const actorRole = normalizeRole(actorMem.role);
  const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
    isWorkspaceOwner: ws.ownerUserId === actor.id,
  });
  if (
    !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
      isWorkspaceOwner: actorIsOwner,
    })
  ) {
    throw new AuthActionError('仅空间所有者或管理员可查看邀请码', 403, 'FORBIDDEN');
  }

  const creatorNameMap = new Map<string, string>();
  for (const [uid, u] of indexes.usersById.entries()) {
    creatorNameMap.set(uid, u.name);
  }
  return store.invites
    .filter((inv) => inv.workspaceId === wsId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((inv) => toWorkspaceInviteInfo(inv, creatorNameMap));
}

export async function createWorkspaceInvite(
  actor: AuthUser,
  workspaceId: string,
  input: {
    role?: WorkspaceRole;
    maxUses?: number | null;
    expiresInHours?: number | null;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<WorkspaceInviteInfo> {
  assertAccountsUserActor(actor, env, '创建空间邀请码');
  const wsId = (workspaceId || '').trim();
  if (!wsId) throw new AuthActionError('缺少空间 ID', 400, 'INVALID_WORKSPACE_ID');

  const role: WorkspaceRole = input.role ? normalizeRole(input.role) : 'editor';
  if (role === 'owner') {
    throw new AuthActionError('邀请码不可直接授予所有者角色', 400, 'INVALID_ROLE');
  }

  let maxUses: number | null = null;
  if (input.maxUses !== undefined && input.maxUses !== null) {
    const parsed = Math.floor(Number(input.maxUses));
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1000) {
      throw new AuthActionError('最大使用次数须在 1 至 1000 之间', 400, 'INVALID_MAX_USES');
    }
    maxUses = parsed;
  }

  const now = new Date();
  let expiresAt: Date | null = null;
  if (input.expiresInHours !== undefined && input.expiresInHours !== null) {
    const hours = Number(input.expiresInHours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
      throw new AuthActionError('有效时长须在 1 小时至 365 天之间', 400, 'INVALID_EXPIRY');
    }
    expiresAt = new Date(now.getTime() + Math.round(hours * 60 * 60 * 1000));
  }

  const inviteId = `inv-${crypto.randomBytes(6).toString('hex')}`;
  const code = generateWorkspaceInviteCode();
  const creatorNameMap = new Map([[actor.id, actor.name]]);

  const pgDb = getPgDb();
  if (pgDb) {
    return pgDb.transaction(async (tx) => {
      await pgLockWorkspace(tx, wsId);

      const [ws] = await tx
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, wsId))
        .limit(1);
      if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

      const [actorMem] = await tx
        .select()
        .from(schema.workspaceMembers)
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, wsId),
            eq(schema.workspaceMembers.userId, actor.id)
          )
        )
        .limit(1);
      if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');

      const actorRole = normalizeRole(actorMem.role);
      const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
        isWorkspaceOwner: ws.ownerUserId === actor.id,
      });
      if (
        !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
          isWorkspaceOwner: actorIsOwner,
        }) ||
        !canAssignWorkspaceRole(actorRole, role, { actorIsWorkspaceOwner: actorIsOwner })
      ) {
        throw new AuthActionError('当前权限不足以创建该角色的邀请码', 403, 'FORBIDDEN');
      }

      const existingInvites = await tx
        .select()
        .from(schema.workspaceInvites)
        .where(eq(schema.workspaceInvites.workspaceId, wsId));
      const activeCount = existingInvites.filter((i) => isInviteRecordActive(i, now.getTime())).length;
      if (activeCount >= MAX_ACTIVE_INVITES_PER_WORKSPACE) {
        throw new AuthActionError(
          `单个空间最多保留 ${MAX_ACTIVE_INVITES_PER_WORKSPACE} 个有效邀请码，请先撤销旧邀请码`,
          400,
          'INVITE_LIMIT_REACHED'
        );
      }

      await tx.insert(schema.workspaceInvites).values({
        id: inviteId,
        workspaceId: wsId,
        code,
        role,
        createdByUserId: actor.id,
        maxUses,
        usesCount: 0,
        expiresAt,
        createdAt: now,
      });

      return toWorkspaceInviteInfo(
        {
          id: inviteId,
          workspaceId: wsId,
          code,
          role,
          createdByUserId: actor.id,
          maxUses,
          usesCount: 0,
          expiresAt,
          createdAt: now,
        },
        creatorNameMap,
        now.getTime()
      );
    });
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

    const actorMem = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === actor.id
    );
    if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');

    const actorRole = normalizeRole(actorMem.role);
    const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
      isWorkspaceOwner: ws.ownerUserId === actor.id,
    });
    if (
      !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
        isWorkspaceOwner: actorIsOwner,
      }) ||
      !canAssignWorkspaceRole(actorRole, role, { actorIsWorkspaceOwner: actorIsOwner })
    ) {
      throw new AuthActionError('当前权限不足以创建该角色的邀请码', 403, 'FORBIDDEN');
    }

    const activeCount = store.invites.filter(
      (i) => i.workspaceId === wsId && isInviteRecordActive(i, now.getTime())
    ).length;
    if (activeCount >= MAX_ACTIVE_INVITES_PER_WORKSPACE) {
      throw new AuthActionError(
        `单个空间最多保留 ${MAX_ACTIVE_INVITES_PER_WORKSPACE} 个有效邀请码，请先撤销旧邀请码`,
        400,
        'INVITE_LIMIT_REACHED'
      );
    }

    const rec: LocalWorkspaceInviteRecord = {
      id: inviteId,
      workspaceId: wsId,
      code,
      role,
      createdByUserId: actor.id,
      maxUses,
      usesCount: 0,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      createdAt: now.toISOString(),
    };
    store.invites.push(rec);
    await writeLocalAuthStore(store);

    return toWorkspaceInviteInfo(rec, creatorNameMap, now.getTime());
  });
}

export async function revokeWorkspaceInvite(
  actor: AuthUser,
  workspaceId: string,
  inviteId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  assertAccountsUserActor(actor, env, '撤销空间邀请码');
  const wsId = (workspaceId || '').trim();
  const invId = (inviteId || '').trim();
  if (!wsId || !invId) {
    throw new AuthActionError('缺少空间 ID 或邀请码 ID', 400, 'INVALID_PARAMS');
  }

  const pgDb = getPgDb();
  if (pgDb) {
    const [ws] = await pgDb
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, wsId))
      .limit(1);
    if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

    const [actorMem] = await pgDb
      .select()
      .from(schema.workspaceMembers)
      .where(
        and(
          eq(schema.workspaceMembers.workspaceId, wsId),
          eq(schema.workspaceMembers.userId, actor.id)
        )
      )
      .limit(1);
    if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');

    const actorRole = normalizeRole(actorMem.role);
    const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
      isWorkspaceOwner: ws.ownerUserId === actor.id,
    });
    if (
      !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
        isWorkspaceOwner: actorIsOwner,
      })
    ) {
      throw new AuthActionError('仅空间所有者或管理员可撤销邀请码', 403, 'FORBIDDEN');
    }

    const deleted = await pgDb
      .delete(schema.workspaceInvites)
      .where(
        and(
          eq(schema.workspaceInvites.id, invId),
          eq(schema.workspaceInvites.workspaceId, wsId)
        )
      )
      .returning({ id: schema.workspaceInvites.id });
    return deleted.length > 0;
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const ws = store.workspaces.find((w) => w.id === wsId);
    if (!ws) throw new AuthActionError('工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');

    const actorMem = store.memberships.find(
      (m) => m.workspaceId === wsId && m.userId === actor.id
    );
    if (!actorMem) throw new AuthActionError('您不是该工作空间的成员', 403, 'NOT_A_MEMBER');

    const actorRole = normalizeRole(actorMem.role);
    const actorIsOwner = isEffectiveWorkspaceOwner(actorRole, {
      isWorkspaceOwner: ws.ownerUserId === actor.id,
    });
    if (
      !hasWorkspacePermission(actorRole, 'workspace:manage_members', {
        isWorkspaceOwner: actorIsOwner,
      })
    ) {
      throw new AuthActionError('仅空间所有者或管理员可撤销邀请码', 403, 'FORBIDDEN');
    }

    const before = store.invites.length;
    store.invites = store.invites.filter((i) => !(i.id === invId && i.workspaceId === wsId));
    if (store.invites.length === before) return false;
    await writeLocalAuthStore(store);
    return true;
  });
}

export async function joinWorkspaceByInviteCode(
  actor: AuthUser,
  rawCode: string,
  sessionToken?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ workspace: WorkspaceSummary; user: AuthUser }> {
  assertAccountSessionActor(actor, env, '通过邀请码加入空间');
  const code = normalizeWorkspaceInviteCodeLookup(rawCode || '');
  if (!code) {
    throw new AuthActionError('请输入空间邀请码', 400, 'MISSING_INVITE_CODE');
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const switchHash = sessionToken ? sha256Token(sessionToken) : undefined;
  const sharedDefault = isSharedWorkspaceEnabledFromEnv(env);

  const pgDb = getPgDb();
  if (pgDb) {
    const joined = await pgDb.transaction(async (tx) => {
      const [inv] = await tx
        .select()
        .from(schema.workspaceInvites)
        .where(eq(schema.workspaceInvites.code, code))
        .for('update')
        .limit(1);
      if (!inv || !isInviteRecordActive(inv, now.getTime())) {
        throw new AuthActionError('邀请码无效、已过期或已达使用次数上限', 403, 'INVALID_INVITE_CODE');
      }

      const [ws] = await tx
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, inv.workspaceId))
        .limit(1);
      if (!ws) {
        throw new AuthActionError('邀请码对应的工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
      }

      const [existing] = await tx
        .select()
        .from(schema.workspaceMembers)
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, ws.id),
            eq(schema.workspaceMembers.userId, actor.id)
          )
        )
        .limit(1);
      if (existing) {
        throw new AuthActionError('您已经是该工作空间的成员', 409, 'ALREADY_MEMBER');
      }

      const role = normalizeRole(inv.role) === 'owner' ? 'editor' : normalizeRole(inv.role);
      const consumed = await tx
        .update(schema.workspaceInvites)
        .set({ usesCount: sql`${schema.workspaceInvites.usesCount} + 1` })
        .where(
          and(
            eq(schema.workspaceInvites.id, inv.id),
            or(
              isNull(schema.workspaceInvites.maxUses),
              lt(schema.workspaceInvites.usesCount, schema.workspaceInvites.maxUses)
            )
          )
        )
        .returning({ id: schema.workspaceInvites.id });
      if (consumed.length === 0) {
        throw new AuthActionError('邀请码无效、已过期或已达使用次数上限', 403, 'INVALID_INVITE_CODE');
      }

      await tx.insert(schema.workspaceMembers).values({
        id: `${ws.id}:${actor.id}`,
        workspaceId: ws.id,
        userId: actor.id,
        role,
        createdAt: now,
      });

      if (switchHash) {
        const updatedSess = await tx
          .update(schema.sessions)
          .set({ workspaceId: ws.id })
          .where(
            and(eq(schema.sessions.tokenHash, switchHash), eq(schema.sessions.userId, actor.id))
          )
          .returning({ tokenHash: schema.sessions.tokenHash });
        if (updatedSess.length === 0) {
          throw new AuthActionError('当前会话无效，请重新登录', 401, 'SESSION_NOT_FOUND');
        }
      }

      const [countRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.workspaceMembers)
        .where(eq(schema.workspaceMembers.workspaceId, ws.id));

      const nextUser = switchHash
        ? buildAuthUser({
            id: actor.id,
            email: actor.email,
            name: actor.name,
            avatarUrl: actor.avatarUrl,
            workspaceId: ws.id,
            workspaceName: ws.name,
            role,
            workspaceOwnerUserId: ws.ownerUserId,
            isGuest: false,
            authSource: 'session',
          })
        : actor;

      return {
        ws,
        role,
        memberCount: Number(countRow?.count || 1),
        nextUser,
      };
    });

    const projectCounts = await getProjectCountsByWorkspace([joined.ws.id]);
    return {
      workspace: {
        id: joined.ws.id,
        name: joined.ws.name,
        slug: joined.ws.slug,
        ownerUserId: joined.ws.ownerUserId || undefined,
        role: joined.role,
        isOwner: false,
        isCurrent: Boolean(switchHash),
        isDefaultShared: sharedDefault && joined.ws.id === DEFAULT_WORKSPACE_ID,
        memberCount: joined.memberCount,
        projectCount: projectCounts[joined.ws.id] || 0,
        createdAt: joined.ws.createdAt.toISOString(),
        updatedAt: joined.ws.updatedAt.toISOString(),
      },
      user: joined.nextUser,
    };
  }

  const localRes = await withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const inv = store.invites.find((i) => timingSafeEqualStrings(i.code, code));
    if (!inv || !isInviteRecordActive(inv, now.getTime())) {
      throw new AuthActionError('邀请码无效、已过期或已达使用次数上限', 403, 'INVALID_INVITE_CODE');
    }

    const ws = store.workspaces.find((w) => w.id === inv.workspaceId);
    if (!ws) {
      throw new AuthActionError('邀请码对应的工作空间不存在', 404, 'WORKSPACE_NOT_FOUND');
    }

    if (store.memberships.some((m) => m.workspaceId === ws.id && m.userId === actor.id)) {
      throw new AuthActionError('您已经是该工作空间的成员', 409, 'ALREADY_MEMBER');
    }

    let targetSess: (typeof store.sessions)[number] | undefined;
    if (switchHash) {
      targetSess = store.sessions.find((s) => s.tokenHash === switchHash && s.userId === actor.id);
      if (!targetSess) {
        throw new AuthActionError('当前会话无效，请重新登录', 401, 'SESSION_NOT_FOUND');
      }
    }

    const role = normalizeRole(inv.role) === 'owner' ? 'editor' : normalizeRole(inv.role);
    store.memberships.push({
      id: `${ws.id}:${actor.id}`,
      workspaceId: ws.id,
      userId: actor.id,
      role,
      createdAt: nowIso,
    });
    inv.usesCount += 1;

    if (targetSess) {
      targetSess.workspaceId = ws.id;
    }

    await writeLocalAuthStore(store);

    const memberCount = store.memberships.filter((m) => m.workspaceId === ws.id).length;
    const nextUser = switchHash
      ? buildAuthUser({
          id: actor.id,
          email: actor.email,
          name: actor.name,
          avatarUrl: actor.avatarUrl,
          workspaceId: ws.id,
          workspaceName: ws.name,
          role,
          workspaceOwnerUserId: ws.ownerUserId,
          isGuest: false,
          authSource: 'session',
        })
      : actor;

    return { ws, role, memberCount, nextUser };
  });

  const projectCounts = await getProjectCountsByWorkspace([localRes.ws.id]);
  return {
    workspace: {
      id: localRes.ws.id,
      name: localRes.ws.name,
      slug: localRes.ws.slug,
      ownerUserId: localRes.ws.ownerUserId,
      role: localRes.role,
      isOwner: false,
      isCurrent: Boolean(switchHash),
      isDefaultShared: sharedDefault && localRes.ws.id === DEFAULT_WORKSPACE_ID,
      memberCount: localRes.memberCount,
      projectCount: projectCounts[localRes.ws.id] || 0,
      createdAt: localRes.ws.createdAt,
      updatedAt: localRes.ws.updatedAt,
    },
    user: localRes.nextUser,
  };
}

// ============================================================================
// Account Self-Management: Profile, Password, Sessions, Account Deletion
// ============================================================================

export async function updateUserProfile(
  user: AuthUser,
  input: { name?: string; avatarUrl?: string | null; preferredLocale?: 'zh' | 'en' | null },
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthUser> {
  assertAccountSessionActor(user, env, '修改个人资料');

  let nextName = user.name;
  if (input.name !== undefined) {
    const trimmed = String(input.name || '').trim().slice(0, 64);
    if (!trimmed) {
      throw new AuthActionError('姓名 / 昵称不能为空', 400, 'INVALID_NAME');
    }
    nextName = trimmed;
  }

  let nextAvatarUrl = user.avatarUrl;
  if (input.avatarUrl !== undefined) {
    nextAvatarUrl = validateAvatarUrl(input.avatarUrl);
  }

  let nextPreferredLocale: 'zh' | 'en' | undefined = user.preferredLocale;
  if (input.preferredLocale !== undefined && input.preferredLocale !== null) {
    nextPreferredLocale = input.preferredLocale === 'en' ? 'en' : 'zh';
  }

  const now = new Date();
  const pgDb = getPgDb();
  if (pgDb) {
    await pgDb
      .update(schema.users)
      .set({
        name: nextName,
        avatarUrl: nextAvatarUrl ?? null,
        ...(nextPreferredLocale ? { preferredLocale: nextPreferredLocale } : {}),
        updatedAt: now,
      })
      .where(eq(schema.users.id, user.id));

    return buildAuthUser({
      id: user.id,
      email: user.email,
      name: nextName,
      avatarUrl: nextAvatarUrl,
      preferredLocale: nextPreferredLocale,
      workspaceId: user.workspaceId,
      workspaceName: user.workspaceName,
      role: user.role,
      workspaceOwnerUserId: user.isWorkspaceOwner ? user.id : undefined,
      isGuest: false,
      authSource: 'session',
    });
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const rec = store.users.find((u) => u.id === user.id);
    if (!rec) {
      throw new AuthActionError('账号不存在', 404, 'USER_NOT_FOUND');
    }
    rec.name = nextName;
    if (nextAvatarUrl) {
      rec.avatarUrl = nextAvatarUrl;
    } else {
      delete rec.avatarUrl;
    }
    if (nextPreferredLocale) {
      rec.preferredLocale = nextPreferredLocale;
    }
    rec.updatedAt = now.toISOString();
    await writeLocalAuthStore(store);

    return buildAuthUser({
      id: user.id,
      email: user.email,
      name: nextName,
      avatarUrl: nextAvatarUrl,
      preferredLocale: rec.preferredLocale,
      workspaceId: user.workspaceId,
      workspaceName: user.workspaceName,
      role: user.role,
      workspaceOwnerUserId: user.isWorkspaceOwner ? user.id : undefined,
      isGuest: false,
      authSource: 'session',
    });
  });
}

export async function changeUserPassword(
  user: AuthUser,
  input: { currentPassword: string; newPassword: string; currentSessionToken?: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ revokedOtherSessions: number }> {
  assertAccountSessionActor(user, env, '修改密码');
  const currentPassword = typeof input.currentPassword === 'string' ? input.currentPassword : '';
  const newPassword = typeof input.newPassword === 'string' ? input.newPassword : '';
  if (!currentPassword) {
    throw new AuthActionError('请输入当前密码', 400, 'MISSING_CURRENT_PASSWORD');
  }
  if (newPassword.length < 6 || newPassword.length > 256) {
    throw new AuthActionError('新密码长度须在 6 至 256 个字符之间', 400, 'INVALID_PASSWORD');
  }
  if (currentPassword === newPassword) {
    throw new AuthActionError('新密码不能与当前密码相同', 400, 'PASSWORD_UNCHANGED');
  }

  const currentTokenHash = input.currentSessionToken
    ? sha256Token(input.currentSessionToken)
    : undefined;
  const now = new Date();

  const pgDb = getPgDb();
  if (pgDb) {
    const [rec] = await pgDb
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, user.id))
      .limit(1);
    if (!rec) throw new AuthActionError('账号不存在', 404, 'USER_NOT_FOUND');

    const ok = await verifyPasswordAsync(currentPassword, rec.passwordHash);
    if (!ok) {
      throw new AuthActionError('当前密码不正确', 401, 'INVALID_PASSWORD');
    }

    const nextHash = await hashPasswordAsync(newPassword);
    await pgDb
      .update(schema.users)
      .set({ passwordHash: nextHash, updatedAt: now })
      .where(eq(schema.users.id, user.id));

    const revokedRows = currentTokenHash
      ? await pgDb
          .delete(schema.sessions)
          .where(
            and(
              eq(schema.sessions.userId, user.id),
              ne(schema.sessions.tokenHash, currentTokenHash)
            )
          )
          .returning({ tokenHash: schema.sessions.tokenHash })
      : await pgDb
          .delete(schema.sessions)
          .where(eq(schema.sessions.userId, user.id))
          .returning({ tokenHash: schema.sessions.tokenHash });

    return { revokedOtherSessions: revokedRows.length };
  }

  const snapshot = await readLocalAuthStore();
  const snapUser = snapshot.users.find((u) => u.id === user.id);
  if (!snapUser) throw new AuthActionError('账号不存在', 404, 'USER_NOT_FOUND');

  const ok = await verifyPasswordAsync(currentPassword, snapUser.passwordHash);
  if (!ok) {
    throw new AuthActionError('当前密码不正确', 401, 'INVALID_PASSWORD');
  }

  const nextHash = await hashPasswordAsync(newPassword);
  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    pruneLocalSessionsInPlace(store, now.getTime());
    const rec = store.users.find((u) => u.id === user.id);
    if (!rec) throw new AuthActionError('账号不存在', 404, 'USER_NOT_FOUND');

    rec.passwordHash = nextHash;
    rec.updatedAt = now.toISOString();

    let revokedOtherSessions = 0;
    store.sessions = store.sessions.filter((s) => {
      if (s.userId !== user.id) return true;
      if (currentTokenHash && s.tokenHash === currentTokenHash) return true;
      revokedOtherSessions += 1;
      return false;
    });

    await writeLocalAuthStore(store);
    return { revokedOtherSessions };
  });
}

export async function listUserSessions(
  user: AuthUser,
  currentSessionToken?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<UserSessionInfo[]> {
  assertAccountSessionActor(user, env, '查看活跃会话');
  const currentHash = currentSessionToken ? sha256Token(currentSessionToken) : undefined;
  const nowMs = Date.now();

  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, user.id))
      .orderBy(desc(schema.sessions.createdAt));

    const activeRows = rows.filter((r) => r.expiresAt.getTime() > nowMs);
    const wsIds = Array.from(new Set(activeRows.map((r) => r.workspaceId)));
    const wsRows =
      wsIds.length > 0
        ? await pgDb.select().from(schema.workspaces).where(inArray(schema.workspaces.id, wsIds))
        : [];
    const wsMap = new Map(wsRows.map((w) => [w.id, w.name]));

    return activeRows
      .map((r) => ({
        id: deriveOpaqueSessionId(r.tokenHash),
        workspaceId: r.workspaceId,
        workspaceName: wsMap.get(r.workspaceId) || r.workspaceId,
        isCurrent: Boolean(currentHash && r.tokenHash === currentHash),
        createdAt: r.createdAt.toISOString(),
        expiresAt: r.expiresAt.toISOString(),
      }))
      .sort((a, b) => (a.isCurrent === b.isCurrent ? b.createdAt.localeCompare(a.createdAt) : a.isCurrent ? -1 : 1));
  }

  const { store, indexes } = await readLocalAuthStoreReadOnly();
  return store.sessions
    .filter((s) => {
      if (s.userId !== user.id) return false;
      const exp = Date.parse(s.expiresAt);
      return Number.isFinite(exp) && exp > nowMs;
    })
    .map((s) => ({
      id: deriveOpaqueSessionId(s.tokenHash),
      workspaceId: s.workspaceId,
      workspaceName: indexes.workspacesById.get(s.workspaceId)?.name || s.workspaceId,
      isCurrent: Boolean(currentHash && s.tokenHash === currentHash),
      createdAt: s.createdAt,
      expiresAt: s.expiresAt,
    }))
    .sort((a, b) => (a.isCurrent === b.isCurrent ? b.createdAt.localeCompare(a.createdAt) : a.isCurrent ? -1 : 1));
}

export async function revokeUserSessionById(
  user: AuthUser,
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  assertAccountSessionActor(user, env, '注销会话');
  const targetId = (sessionId || '').trim();
  if (!targetId) return false;

  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select({ tokenHash: schema.sessions.tokenHash })
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, user.id));
    const matched = rows.find((r) => deriveOpaqueSessionId(r.tokenHash) === targetId);
    if (!matched) return false;
    await pgDb
      .delete(schema.sessions)
      .where(
        and(
          eq(schema.sessions.tokenHash, matched.tokenHash),
          eq(schema.sessions.userId, user.id)
        )
      );
    return true;
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const before = store.sessions.length;
    store.sessions = store.sessions.filter(
      (s) => !(s.userId === user.id && deriveOpaqueSessionId(s.tokenHash) === targetId)
    );
    if (store.sessions.length === before) return false;
    await writeLocalAuthStore(store);
    return true;
  });
}

export async function revokeOtherUserSessions(
  user: AuthUser,
  currentSessionToken?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  assertAccountSessionActor(user, env, '注销其他设备会话');
  const currentHash = currentSessionToken ? sha256Token(currentSessionToken) : undefined;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = currentHash
      ? await pgDb
          .delete(schema.sessions)
          .where(
            and(eq(schema.sessions.userId, user.id), ne(schema.sessions.tokenHash, currentHash))
          )
          .returning({ tokenHash: schema.sessions.tokenHash })
      : await pgDb
          .delete(schema.sessions)
          .where(eq(schema.sessions.userId, user.id))
          .returning({ tokenHash: schema.sessions.tokenHash });
    return deleted.length;
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    let removed = 0;
    store.sessions = store.sessions.filter((s) => {
      if (s.userId !== user.id) return true;
      if (currentHash && s.tokenHash === currentHash) return true;
      removed += 1;
      return false;
    });
    if (removed > 0) {
      await writeLocalAuthStore(store);
    }
    return removed;
  });
}

export async function deleteUserAccount(
  user: AuthUser,
  input: {
    password: string;
    onBeforeCleanup?: (deletedWorkspaceIds: string[]) => Promise<void> | void;
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ deletedWorkspaceIds: string[] }> {
  assertAccountSessionActor(user, env, '注销账号');
  const password = typeof input.password === 'string' ? input.password : '';
  if (!password) {
    throw new AuthActionError('请输入登录密码以确认注销账号', 400, 'MISSING_PASSWORD');
  }
  const sharedDefaultEnabled = isSharedWorkspaceEnabledFromEnv(env);

  const pgDb = getPgDb();
  if (pgDb) {
    const [rec] = await pgDb
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, user.id))
      .limit(1);
    if (!rec) throw new AuthActionError('账号不存在', 404, 'USER_NOT_FOUND');

    const ok = await verifyPasswordAsync(password, rec.passwordHash);
    if (!ok) {
      throw new AuthActionError('密码不正确，无法注销账号', 401, 'INVALID_PASSWORD');
    }

    const deletedWorkspaceIds = await pgDb.transaction(async (tx) => {
      await pgLockUser(tx, user.id);

      const memberships = await tx
        .select()
        .from(schema.workspaceMembers)
        .where(eq(schema.workspaceMembers.userId, user.id));
      const wsIds = Array.from(new Set(memberships.map((m) => m.workspaceId))).sort();
      for (const lockWsId of wsIds) {
        await pgLockWorkspace(tx, lockWsId);
      }
      const wsRows =
        wsIds.length > 0
          ? await tx.select().from(schema.workspaces).where(inArray(schema.workspaces.id, wsIds))
          : [];
      const wsMap = new Map(wsRows.map((w) => [w.id, w]));

      const soloOwnedWorkspaceIds: string[] = [];
      const blockingWorkspaceNames: string[] = [];

      for (const m of memberships) {
        const ws = wsMap.get(m.workspaceId);
        if (!ws) continue;
        const role = normalizeRole(m.role);
        const isOwner = isEffectiveWorkspaceOwner(role, {
          isWorkspaceOwner: ws.ownerUserId === user.id,
        });
        if (!isOwner) continue;

        const [countRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(schema.workspaceMembers)
          .where(eq(schema.workspaceMembers.workspaceId, ws.id));
        if (Number(countRow?.count || 0) > 1) {
          blockingWorkspaceNames.push(ws.name);
        } else if (sharedDefaultEnabled && ws.id === DEFAULT_WORKSPACE_ID) {
          // Never cascade-delete the default shared workspace when HIDESIGN_SHARED_WORKSPACE=true
          continue;
        } else {
          soloOwnedWorkspaceIds.push(ws.id);
        }
      }

      if (blockingWorkspaceNames.length > 0) {
        throw new AuthActionError(
          `请先转让以下共享空间的所有权或移除其他成员后再注销账号：${blockingWorkspaceNames.join('、')}`,
          409,
          'MUST_TRANSFER_OWNED_WORKSPACE'
        );
      }

      // Delete solo owned workspaces first (cascades memberships & invites)
      if (soloOwnedWorkspaceIds.length > 0) {
        await tx
          .delete(schema.workspaces)
          .where(inArray(schema.workspaces.id, soloOwnedWorkspaceIds));
      }

      // Clear ownerUserId on any preserved workspace previously owned by this user (e.g. default shared ws-demo)
      await tx
        .update(schema.workspaces)
        .set({ ownerUserId: null, updatedAt: new Date() })
        .where(eq(schema.workspaces.ownerUserId, user.id));

      // Delete user (cascades remaining sessions, memberships, and invites created by user)
      await tx.delete(schema.users).where(eq(schema.users.id, user.id));
      return soloOwnedWorkspaceIds;
    });

    if (input.onBeforeCleanup && deletedWorkspaceIds.length > 0) {
      await input.onBeforeCleanup(deletedWorkspaceIds);
    }
    await Promise.all([
      deletePersonalAccessTokensByUser(user.id).catch(() => 0),
      ...deletedWorkspaceIds.map((wsId) => cascadeCleanupWorkspaceData(wsId)),
    ]);
    return { deletedWorkspaceIds };
  }

  const snapshot = await readLocalAuthStore();
  const snapUser = snapshot.users.find((u) => u.id === user.id);
  if (!snapUser) throw new AuthActionError('账号不存在', 404, 'USER_NOT_FOUND');

  const ok = await verifyPasswordAsync(password, snapUser.passwordHash);
  if (!ok) {
    throw new AuthActionError('密码不正确，无法注销账号', 401, 'INVALID_PASSWORD');
  }

  const deletedWorkspaceIds = await withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const userMemberships = store.memberships.filter((m) => m.userId === user.id);
    const soloOwnedIds: string[] = [];
    const blockingNames: string[] = [];

    for (const m of userMemberships) {
      const ws = store.workspaces.find((w) => w.id === m.workspaceId);
      if (!ws) continue;
      const role = normalizeRole(m.role);
      const isOwner = isEffectiveWorkspaceOwner(role, {
        isWorkspaceOwner: ws.ownerUserId === user.id,
      });
      if (!isOwner) continue;

      const memberCount = store.memberships.filter((mem) => mem.workspaceId === ws.id).length;
      if (memberCount > 1) {
        blockingNames.push(ws.name);
      } else if (sharedDefaultEnabled && ws.id === DEFAULT_WORKSPACE_ID) {
        // Never cascade-delete the default shared workspace when HIDESIGN_SHARED_WORKSPACE=true
        continue;
      } else {
        soloOwnedIds.push(ws.id);
      }
    }

    if (blockingNames.length > 0) {
      throw new AuthActionError(
        `请先转让以下共享空间的所有权或移除其他成员后再注销账号：${blockingNames.join('、')}`,
        409,
        'MUST_TRANSFER_OWNED_WORKSPACE'
      );
    }

    const nowIso = new Date().toISOString();
    const soloSet = new Set(soloOwnedIds);
    store.workspaces = store.workspaces
      .filter((w) => !soloSet.has(w.id))
      .map((w) =>
        w.ownerUserId === user.id ? { ...w, ownerUserId: undefined, updatedAt: nowIso } : w
      );
    store.memberships = store.memberships.filter(
      (m) => m.userId !== user.id && !soloSet.has(m.workspaceId)
    );
    store.invites = store.invites.filter(
      (inv) => inv.createdByUserId !== user.id && !soloSet.has(inv.workspaceId)
    );
    store.sessions = store.sessions.filter((s) => s.userId !== user.id);
    if (Array.isArray(store.passwordResetTokens)) {
      store.passwordResetTokens = store.passwordResetTokens.filter((t) => t.userId !== user.id);
    }
    store.users = store.users.filter((u) => u.id !== user.id);

    await writeLocalAuthStore(store);
    return soloOwnedIds;
  });

  if (input.onBeforeCleanup && deletedWorkspaceIds.length > 0) {
    await input.onBeforeCleanup(deletedWorkspaceIds);
  }
  await Promise.all([
    deleteUserNotifications(user.id).catch(() => 0),
    deletePersonalAccessTokensByUser(user.id).catch(() => 0),
    ...deletedWorkspaceIds.map((wsId) => cascadeCleanupWorkspaceData(wsId)),
  ]);
  return { deletedWorkspaceIds };
}
