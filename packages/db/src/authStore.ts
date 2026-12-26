import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getWorkspacePermissions,
  isEffectiveWorkspaceOwner,
  normalizeUiLocale,
  type AuthSource,
  type AuthUser,
  type UiLocale,
  type WorkspaceRole,
} from '@hidesign/shared';
import { resolveDataRoot } from './storage';

export const SESSION_COOKIE_NAME = 'hidesign_session';
export const DEFAULT_WORKSPACE_ID = 'ws-demo';
export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 days
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Shared PostgreSQL transaction advisory lock hierarchy (strictly acyclic to prevent deadlocks):
 *   1. PG_REGISTER_LOCK_KEY
 *   2. PG_USER_LOCK_NAMESPACE (per userId)
 *   3. PG_WORKSPACE_LOCK_NAMESPACE (per workspaceId, sorted when acquiring multiple)
 */
export const PG_REGISTER_LOCK_KEY = 742910421;
export const PG_USER_LOCK_NAMESPACE = 742910601;
export const PG_WORKSPACE_LOCK_NAMESPACE = 742910602;

export function pgAdvisoryKey(tag: string): number {
  return crypto.createHash('sha256').update(tag).digest().readInt32BE(0);
}

export class AuthActionError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 400, code = 'AUTH_ERROR') {
    super(message);
    this.name = 'AuthActionError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface LocalUserRecord {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  preferredLocale?: UiLocale;
  passwordHash: string;
  /** Legacy primary workspace fallback preserved for backward compatibility */
  workspaceId: string;
  /** Legacy primary role fallback preserved for backward compatibility */
  role: WorkspaceRole;
  createdAt: string;
  updatedAt?: string;
}

export interface LocalWorkspaceRecord {
  id: string;
  name: string;
  slug: string;
  ownerUserId?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface LocalWorkspaceMemberRecord {
  id: string; // `${workspaceId}:${userId}`
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  createdAt: string;
}

export interface LocalWorkspaceInviteRecord {
  id: string;
  workspaceId: string;
  code: string;
  role: WorkspaceRole;
  createdByUserId: string;
  maxUses: number | null;
  usesCount: number;
  expiresAt: string | null;
  createdAt: string;
}

export interface LocalSessionRecord {
  tokenHash: string;
  userId: string;
  workspaceId: string;
  expiresAt: string;
  createdAt: string;
}

export interface LocalPasswordResetTokenRecord {
  tokenHash: string;
  userId: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface LocalAuthStore {
  users: LocalUserRecord[];
  workspaces: LocalWorkspaceRecord[];
  memberships: LocalWorkspaceMemberRecord[];
  invites: LocalWorkspaceInviteRecord[];
  sessions: LocalSessionRecord[];
  passwordResetTokens?: LocalPasswordResetTokenRecord[];
  /** Preserved verbatim when present so legacy `.hidesign-data/auth.json` BYOK vaults are never lost */
  vaults?: Record<string, unknown>;
}

const AUTH_FILE = () => path.join(resolveDataRoot(), 'auth.json');

let authWriteChain: Promise<unknown> = Promise.resolve();
export function withAuthLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = authWriteChain.then(fn, fn);
  authWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export function getSharedWorkspaceName(env: NodeJS.ProcessEnv = process.env): string {
  return (env.HIDESIGN_SHARED_WORKSPACE_NAME || '').trim() || 'HiDesign 团队空间';
}

export function normalizeEmail(raw: string): string {
  return (raw || '').trim().toLowerCase();
}

export function normalizeDisplayName(raw: string | undefined, email: string): string {
  const trimmed = (raw || '').trim().slice(0, 64);
  if (trimmed) return trimmed;
  return email.split('@')[0]?.slice(0, 48) || '成员';
}

export function normalizeWorkspaceName(raw: string): string {
  return (raw || '').trim().slice(0, 64);
}

export function sanitizeWorkspaceSlug(name: string, id: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 24);
  return base ? `${base}-${id.slice(-4)}` : id;
}

export function normalizeRole(raw: string | undefined): WorkspaceRole {
  if (raw === 'owner' || raw === 'admin' || raw === 'editor' || raw === 'viewer') {
    return raw;
  }
  return 'editor';
}

export function buildAuthUser(input: {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string | null;
  preferredLocale?: string | null;
  workspaceId: string;
  workspaceName: string;
  role: WorkspaceRole;
  workspaceOwnerUserId?: string | null;
  isGuest?: boolean;
  authSource?: AuthSource;
}): AuthUser {
  const isWorkspaceOwner = isEffectiveWorkspaceOwner(input.role, {
    isWorkspaceOwner: Boolean(input.workspaceOwnerUserId && input.workspaceOwnerUserId === input.id),
  });
  return {
    id: input.id,
    email: input.email,
    name: input.name,
    ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
    ...(input.preferredLocale
      ? { preferredLocale: normalizeUiLocale(input.preferredLocale) }
      : {}),
    workspaceId: input.workspaceId,
    workspaceName: input.workspaceName,
    role: input.role,
    isWorkspaceOwner,
    permissions: getWorkspacePermissions(input.role, { isWorkspaceOwner }),
    isGuest: Boolean(input.isGuest),
    ...(input.authSource ? { authSource: input.authSource } : {}),
  };
}

export function deriveOpaqueSessionId(tokenHash: string): string {
  const digest = crypto
    .createHash('sha256')
    .update('hidesign-session-id-v1:')
    .update(tokenHash)
    .digest('hex');
  return `sess_${digest.slice(0, 16)}`;
}

export function isInviteRecordActive(
  invite: { maxUses: number | null; usesCount: number; expiresAt: string | Date | null },
  nowMs = Date.now()
): boolean {
  if (invite.maxUses !== null && invite.maxUses !== undefined && invite.usesCount >= invite.maxUses) {
    return false;
  }
  if (invite.expiresAt) {
    const expMs =
      invite.expiresAt instanceof Date ? invite.expiresAt.getTime() : Date.parse(invite.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      return false;
    }
  }
  return true;
}

export function validateAvatarUrl(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 500) {
    throw new AuthActionError('头像链接长度不能超过 500 个字符', 400, 'INVALID_AVATAR_URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AuthActionError('头像链接格式不正确，仅支持 http:// 或 https:// 地址', 400, 'INVALID_AVATAR_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AuthActionError('头像链接仅支持 http:// 或 https:// 协议', 400, 'INVALID_AVATAR_URL');
  }
  return parsed.toString();
}

export interface LocalAuthStoreIndexes {
  sessionsByTokenHash: Map<string, LocalSessionRecord>;
  usersById: Map<string, LocalUserRecord>;
  usersByEmail: Map<string, LocalUserRecord>;
  workspacesById: Map<string, LocalWorkspaceRecord>;
  membershipsByUserId: Map<string, LocalWorkspaceMemberRecord[]>;
  membershipsByWorkspaceId: Map<string, LocalWorkspaceMemberRecord[]>;
  membershipByKey: Map<string, LocalWorkspaceMemberRecord>;
}

export interface ReadOnlyLocalAuthSnapshot {
  store: Readonly<LocalAuthStore>;
  indexes: LocalAuthStoreIndexes;
}

interface CachedLocalAuthStore {
  filePath: string;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  sharedWsName: string;
  store: LocalAuthStore;
  indexes: LocalAuthStoreIndexes;
}

let cachedAuthStore: CachedLocalAuthStore | null = null;

function buildLocalAuthStoreIndexes(store: LocalAuthStore): LocalAuthStoreIndexes {
  const sessionsByTokenHash = new Map<string, LocalSessionRecord>();
  for (let i = 0; i < store.sessions.length; i += 1) {
    const s = store.sessions[i];
    sessionsByTokenHash.set(s.tokenHash, s);
  }
  const usersById = new Map<string, LocalUserRecord>();
  const usersByEmail = new Map<string, LocalUserRecord>();
  for (let i = 0; i < store.users.length; i += 1) {
    const u = store.users[i];
    usersById.set(u.id, u);
    usersByEmail.set(normalizeEmail(u.email), u);
  }
  const workspacesById = new Map<string, LocalWorkspaceRecord>();
  for (let i = 0; i < store.workspaces.length; i += 1) {
    const w = store.workspaces[i];
    workspacesById.set(w.id, w);
  }
  const membershipsByUserId = new Map<string, LocalWorkspaceMemberRecord[]>();
  const membershipsByWorkspaceId = new Map<string, LocalWorkspaceMemberRecord[]>();
  const membershipByKey = new Map<string, LocalWorkspaceMemberRecord>();
  for (let i = 0; i < store.memberships.length; i += 1) {
    const m = store.memberships[i];
    let byUser = membershipsByUserId.get(m.userId);
    if (!byUser) {
      byUser = [];
      membershipsByUserId.set(m.userId, byUser);
    }
    byUser.push(m);
    let byWs = membershipsByWorkspaceId.get(m.workspaceId);
    if (!byWs) {
      byWs = [];
      membershipsByWorkspaceId.set(m.workspaceId, byWs);
    }
    byWs.push(m);
    membershipByKey.set(`${m.workspaceId}::${m.userId}`, m);
  }
  return {
    sessionsByTokenHash,
    usersById,
    usersByEmail,
    workspacesById,
    membershipsByUserId,
    membershipsByWorkspaceId,
    membershipByKey,
  };
}

const EMPTY_LOCAL_AUTH_STORE: LocalAuthStore = {
  users: [],
  workspaces: [],
  memberships: [],
  invites: [],
  sessions: [],
};
const EMPTY_LOCAL_AUTH_INDEXES = buildLocalAuthStoreIndexes(EMPTY_LOCAL_AUTH_STORE);

async function readLocalAuthStoreCachedInternal(): Promise<ReadOnlyLocalAuthSnapshot> {
  const filePath = AUTH_FILE();
  const sharedWsName = getSharedWorkspaceName();
  try {
    const st = await fs.stat(filePath);
    if (
      cachedAuthStore &&
      cachedAuthStore.filePath === filePath &&
      cachedAuthStore.ino === st.ino &&
      cachedAuthStore.size === st.size &&
      cachedAuthStore.mtimeMs === st.mtimeMs &&
      cachedAuthStore.ctimeMs === st.ctimeMs &&
      cachedAuthStore.sharedWsName === sharedWsName
    ) {
      return { store: cachedAuthStore.store, indexes: cachedAuthStore.indexes };
    }
    const fh = await fs.open(filePath, 'r');
    let raw: string;
    let fhStat: Awaited<ReturnType<typeof fh.stat>>;
    try {
      fhStat = await fh.stat();
      raw = await fh.readFile('utf8');
    } finally {
      await fh.close();
    }
    const parsed = JSON.parse(raw) as Partial<LocalAuthStore>;
    const users = Array.isArray(parsed.users) ? parsed.users : [];
    const workspaces = Array.isArray(parsed.workspaces) ? parsed.workspaces : [];
    const hasExplicitMemberships = Array.isArray(parsed.memberships);
    const memberships: LocalWorkspaceMemberRecord[] = hasExplicitMemberships
      ? parsed.memberships!.filter(
          (m) => m && typeof m.workspaceId === 'string' && typeof m.userId === 'string'
        )
      : [];
    const invites = Array.isArray(parsed.invites) ? parsed.invites : [];
    const sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
    const passwordResetTokens = Array.isArray(parsed.passwordResetTokens)
      ? parsed.passwordResetTokens
      : [];

    // Losslessly synthesize memberships & workspace entries for legacy auth.json files
    // where `memberships` didn't exist yet (so existing accounts work identically with zero migration).
    if (!hasExplicitMemberships && users.length > 0) {
      const wsById = new Map<string, LocalWorkspaceRecord>(workspaces.map((w) => [w.id, w]));
      const synthesizedWsIds = new Set<string>();
      for (const u of users) {
        const wsId = u.workspaceId || DEFAULT_WORKSPACE_ID;
        const role = normalizeRole(u.role);
        if (!wsById.has(wsId)) {
          const legacyWsName =
            typeof (u as { workspaceName?: unknown }).workspaceName === 'string'
              ? ((u as { workspaceName?: string }).workspaceName || '').trim()
              : '';
          const createdWs: LocalWorkspaceRecord = {
            id: wsId,
            name:
              legacyWsName ||
              (wsId === DEFAULT_WORKSPACE_ID ? getSharedWorkspaceName() : `${u.name} 的空间`),
            slug: wsId === DEFAULT_WORKSPACE_ID ? 'team-workspace' : sanitizeWorkspaceSlug(u.name, wsId),
            createdAt: u.createdAt || new Date().toISOString(),
          };
          workspaces.push(createdWs);
          wsById.set(wsId, createdWs);
          synthesizedWsIds.add(wsId);
        }
        memberships.push({
          id: `${wsId}:${u.id}`,
          workspaceId: wsId,
          userId: u.id,
          role,
          createdAt: u.createdAt || new Date().toISOString(),
        });
      }

      // Reconcile workspace ownership & synthesized roles so legacy workspaces are never left ownerless:
      // (a) If an existing workspace already has ownerUserId === u.id and no owner/admin exists in that
      //     workspace, hydrate that owner's synthesized membership role as 'owner'.
      // (b) If an existing workspace has no ownerUserId (or a dangling ownerUserId not in its members),
      //     backfill ownerUserId from its earliest owner/admin member.
      for (const ws of workspaces) {
        const wsMembers = memberships.filter((m) => m.workspaceId === ws.id);
        if (wsMembers.length === 0) continue;

        const ownerMember = ws.ownerUserId
          ? wsMembers.find((m) => m.userId === ws.ownerUserId)
          : undefined;

        if (ownerMember) {
          const hasPrivileged = wsMembers.some((m) => m.role === 'owner' || m.role === 'admin');
          if (!hasPrivileged) {
            ownerMember.role = 'owner';
          }
        } else {
          const earliestPrivileged = [...wsMembers]
            .filter((m) => m.role === 'owner' || m.role === 'admin')
            .sort((a, b) => {
              if (a.role !== b.role) return a.role === 'owner' ? -1 : 1;
              return (a.createdAt || '').localeCompare(b.createdAt || '');
            })[0];
          if (earliestPrivileged) {
            ws.ownerUserId = earliestPrivileged.userId;
          } else if (synthesizedWsIds.has(ws.id)) {
            const earliestMember = [...wsMembers].sort((a, b) =>
              (a.createdAt || '').localeCompare(b.createdAt || '')
            )[0];
            if (earliestMember) {
              ws.ownerUserId = earliestMember.userId;
              earliestMember.role = 'owner';
            }
          }
        }
      }
    }

    const hydrated: LocalAuthStore = {
      users,
      workspaces,
      memberships,
      invites,
      sessions,
      ...(passwordResetTokens.length > 0 ? { passwordResetTokens } : {}),
      ...(parsed.vaults && typeof parsed.vaults === 'object' && !Array.isArray(parsed.vaults)
        ? { vaults: parsed.vaults }
        : {}),
    };
    const indexes = buildLocalAuthStoreIndexes(hydrated);
    cachedAuthStore = {
      filePath,
      ino: fhStat.ino,
      size: fhStat.size,
      mtimeMs: fhStat.mtimeMs,
      ctimeMs: fhStat.ctimeMs,
      sharedWsName,
      store: hydrated,
      indexes,
    };
    return { store: hydrated, indexes };
  } catch {
    if (cachedAuthStore?.filePath === filePath) {
      cachedAuthStore = null;
    }
    return { store: EMPTY_LOCAL_AUTH_STORE, indexes: EMPTY_LOCAL_AUTH_INDEXES };
  }
}

/**
 * Returns the inode-validated cached auth store + O(1) lookup indexes WITHOUT cloning.
 * Callers MUST treat the returned store and records as strictly read-only.
 */
export async function readLocalAuthStoreReadOnly(): Promise<ReadOnlyLocalAuthSnapshot> {
  return readLocalAuthStoreCachedInternal();
}

/**
 * Reads `.hidesign-data/auth.json` and losslessly hydrates legacy pre-multi-workspace records
 * (users without explicit `memberships` rows) while preserving any legacy `vaults` field verbatim.
 * Uses an inode/size/mtime/ctime validated in-memory cache and returns an isolated clone so
 * callers may safely mutate records inside `withAuthLock`.
 */
export async function readLocalAuthStore(): Promise<LocalAuthStore> {
  const { store } = await readLocalAuthStoreCachedInternal();
  if (store === EMPTY_LOCAL_AUTH_STORE) {
    return { users: [], workspaces: [], memberships: [], invites: [], sessions: [] };
  }
  return structuredClone(store);
}

export async function writeLocalAuthStore(store: LocalAuthStore): Promise<void> {
  const filePath = AUTH_FILE();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  const tmpStat = await fs.stat(tmpPath).catch(() => null);
  await fs.rename(tmpPath, filePath);
  try {
    const st = await fs.stat(filePath);
    if (tmpStat && st.ino === tmpStat.ino && st.size === tmpStat.size) {
      const cloned = structuredClone(store);
      cachedAuthStore = {
        filePath,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        sharedWsName: getSharedWorkspaceName(),
        store: cloned,
        indexes: buildLocalAuthStoreIndexes(cloned),
      };
    } else if (cachedAuthStore?.filePath === filePath) {
      cachedAuthStore = null;
    }
  } catch {
    if (cachedAuthStore?.filePath === filePath) {
      cachedAuthStore = null;
    }
  }
}

export function pruneLocalSessionsInPlace(store: LocalAuthStore, nowMs = Date.now()): number {
  const before = store.sessions.length;
  store.sessions = store.sessions.filter((s) => {
    const exp = Date.parse(s.expiresAt);
    return Number.isFinite(exp) && exp > nowMs;
  });
  return before - store.sessions.length;
}
