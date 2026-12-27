import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq, isNull, lt, lte, or, sql } from 'drizzle-orm';
import {
  getAccessPasswordFromEnv,
  getInviteCodeFromEnv,
  getTrustProxyAdminUsersFromEnv,
  getTrustProxyEmailHeaderFromEnv,
  getTrustProxyNameHeaderFromEnv,
  getTrustProxyUserHeaderFromEnv,
  isSharedWorkspaceEnabledFromEnv,
  isSignupAllowedFromEnv,
  resolveAuthMode,
  type AuthCapabilities,
  type AuthMode,
  type AuthUser,
  type WorkspaceRole,
} from '@hidesign/shared';
import { resolveDataRoot } from './storage';
import {
  assertEncryptionKeySecurity,
  generateSessionToken,
  hashPasswordAsync,
  sha256Token,
  timingSafeEqualStrings,
  verifyPasswordAsync,
} from './crypto';
import {
  AuthActionError,
  buildAuthUser,
  DEFAULT_WORKSPACE_ID,
  EMAIL_RE,
  getSharedWorkspaceName,
  isInviteRecordActive,
  normalizeDisplayName,
  normalizeEmail,
  normalizeRole,
  PG_REGISTER_LOCK_KEY,
  PG_WORKSPACE_LOCK_NAMESPACE,
  pgAdvisoryKey,
  pruneLocalSessionsInPlace,
  readLocalAuthStore,
  readLocalAuthStoreReadOnly,
  sanitizeWorkspaceSlug,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  withAuthLock,
  writeLocalAuthStore,
} from './authStore';
import { getPgDb } from './pgClient';
import { getMailerCapabilities } from './mailer';
import * as schema from './schema';

export { AuthActionError, DEFAULT_WORKSPACE_ID, SESSION_COOKIE_NAME };

// Re-export vault helpers so imports from `@hidesign/db` or `packages/db/src/auth` stay 100% compatible
export {
  activateWorkspaceSavedModel,
  buildVaultStatusFromEntry,
  computeNextVaultEntryOnActivate,
  computeNextVaultEntryOnDeleteModel,
  computeNextVaultEntryOnSave,
  deleteWorkspaceByokSecret,
  deleteWorkspaceSavedModel,
  getNormalizedStoredProfiles,
  getWorkspaceByokConfig,
  getWorkspaceByokStatus,
  pgRowToStoredVaultEntry,
  resolveByokConfigFromEntry,
  saveWorkspaceByokSecret,
  type PgVaultRowShape,
  type StoredModelProfile,
  type StoredVaultEntry,
} from './vault';

const MAX_REVOKED_TOKENS = 10_000;
const DEFAULT_GATE_SALT = 'hidesign-self-hosted-access-gate-v1';
// Valid scrypt hash shape used on unknown-email logins so scrypt always runs (prevents timing enumeration)
const DUMMY_PASSWORD_HASH = `scrypt:00112233445566778899aabbccddeeff:${'00'.repeat(64)}`;

async function pgLockWorkspace(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  workspaceId: string
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(${PG_WORKSPACE_LOCK_NAMESPACE}, ${pgAdvisoryKey(`ws:${workspaceId}`)})`
  );
}

const revokedTokenHashes = new Map<string, number>();
let hydratedRevokedRoot: string | null = null;
let revokedPersistChain: Promise<unknown> = Promise.resolve();

function revokedTokensFilePath(): string {
  return path.join(resolveDataRoot(), 'revoked-password-tokens.json');
}

function ensureRevokedTokensHydrated(now = Date.now()): void {
  const root = resolveDataRoot();
  if (hydratedRevokedRoot === root) return;
  hydratedRevokedRoot = root;
  revokedTokenHashes.clear();
  try {
    const raw = fsSync.readFileSync(revokedTokensFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as { tokens?: Record<string, number> };
    if (parsed && parsed.tokens && typeof parsed.tokens === 'object') {
      for (const [hash, exp] of Object.entries(parsed.tokens)) {
        if (typeof exp === 'number' && Number.isFinite(exp) && exp > now) {
          revokedTokenHashes.set(hash, exp);
        }
      }
    }
  } catch {
    // Missing or unreadable file on fresh install is expected
  }
}

async function persistRevokedTokensSnapshot(now = Date.now()): Promise<void> {
  const filePath = revokedTokensFilePath();
  const snapshot: Record<string, number> = {};
  for (const [hash, exp] of revokedTokenHashes.entries()) {
    if (exp > now) snapshot[hash] = exp;
  }
  const task = revokedPersistChain.then(async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify({ tokens: snapshot }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tmpPath, filePath);
  });
  revokedPersistChain = task.then(
    () => undefined,
    () => undefined
  );
  await task.catch(() => undefined);
}

function pruneRevokedTokens(now: number): void {
  if (revokedTokenHashes.size <= 100) return;
  for (const [hash, exp] of revokedTokenHashes.entries()) {
    if (exp <= now) {
      revokedTokenHashes.delete(hash);
    }
  }
}

export function getAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return resolveAuthMode(env);
}

export function getAccessPassword(env: NodeJS.ProcessEnv = process.env): string {
  return getAccessPasswordFromEnv(env);
}

export function isAccessPasswordEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveAuthMode(env) === 'password';
}

export function isAuthRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveAuthMode(env) !== 'none';
}

export function getLocalWorkspaceUser(opts?: { authenticated?: boolean }): AuthUser {
  const authed = Boolean(opts?.authenticated);
  const id = authed ? 'self-hosted-owner' : 'guest-local';
  return buildAuthUser({
    id,
    email: 'studio@hidesign.local',
    name: authed ? '已解锁工作区' : '本地工作室',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceName: 'HiDesign 本地空间',
    role: 'owner',
    workspaceOwnerUserId: id,
    isGuest: !authed,
    authSource: authed ? 'password' : 'local',
  });
}

export function getGuestWorkspaceUser(): AuthUser {
  return getLocalWorkspaceUser({ authenticated: false });
}

export async function hasAnyRegisteredUser(): Promise<boolean> {
  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb.select({ id: schema.users.id }).from(schema.users).limit(1);
    return rows.length > 0;
  }
  const { store } = await readLocalAuthStoreReadOnly();
  return store.users.length > 0;
}

export async function hasActiveWorkspaceInvites(): Promise<boolean> {
  const nowMs = Date.now();
  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select({
        maxUses: schema.workspaceInvites.maxUses,
        usesCount: schema.workspaceInvites.usesCount,
        expiresAt: schema.workspaceInvites.expiresAt,
      })
      .from(schema.workspaceInvites);
    return rows.some((row) => isInviteRecordActive(row, nowMs));
  }
  const { store } = await readLocalAuthStoreReadOnly();
  return store.invites.some((inv) => isInviteRecordActive(inv, nowMs));
}

export async function getAuthCapabilities(
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthCapabilities> {
  const mode = resolveAuthMode(env);
  const passwordConfigured = getAccessPasswordFromEnv(env).length > 0;
  const allowSignup = isSignupAllowedFromEnv(env);
  const inviteRequired = getInviteCodeFromEnv(env).length > 0;
  const sharedWorkspace = isSharedWorkspaceEnabledFromEnv(env);
  const proxyHeaderEnabled = mode === 'accounts' && getTrustProxyUserHeaderFromEnv(env).length > 0;

  let isFirstUserBootstrap: boolean | undefined;
  let workspaceInviteAvailable: boolean | undefined;
  if (mode === 'accounts') {
    const [anyUsers, hasInvites] = await Promise.all([
      hasAnyRegisteredUser(),
      hasActiveWorkspaceInvites(),
    ]);
    isFirstUserBootstrap = !anyUsers;
    if (hasInvites) {
      workspaceInviteAvailable = true;
    }
  }

  const mailCaps = getMailerCapabilities(env);

  return {
    mode,
    authRequired: mode !== 'none',
    passwordConfigured,
    allowSignup,
    inviteRequired,
    sharedWorkspace,
    proxyHeaderEnabled,
    ...(isFirstUserBootstrap !== undefined ? { isFirstUserBootstrap } : {}),
    ...(workspaceInviteAvailable ? { workspaceInviteAvailable: true } : {}),
    emailConfigured: mailCaps.configured,
    emailDeliveryMode: mailCaps.mode,
  };
}

// ============================================================================
// Password Mode (Single-Password Self-Hosted Gate via HIDESIGN_ACCESS_PASSWORD)
// ============================================================================

function deriveSessionSigningKey(
  accessPassword: string,
  env: NodeJS.ProcessEnv = process.env
): Buffer {
  assertEncryptionKeySecurity(env);
  const masterSalt =
    (env.HIDESIGN_ENCRYPTION_KEY || '').trim() ||
    (env.HIDESIGN_AUTH_SECRET || '').trim() ||
    DEFAULT_GATE_SALT;
  return crypto
    .createHash('sha256')
    .update('hidesign-access-gate-v1')
    .update('\0')
    .update(masterSalt)
    .update('\0')
    .update(accessPassword)
    .digest();
}

export function verifyAccessPassword(
  candidate: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const expected = getAccessPassword(env);
  if (!expected) {
    return resolveAuthMode(env) === 'none';
  }
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  return timingSafeEqualStrings(candidate, expected);
}

/**
 * Unlocks a self-hosted HiDesign instance in `password` mode and mints a stateless
 * HMAC-SHA256 signed token (`pw1.<expiresAtMs>.<nonce>.<sigHex>`).
 * Rotating `HIDESIGN_ACCESS_PASSWORD` automatically invalidates all previously issued tokens.
 */
export function unlockWithAccessPassword(
  password: string,
  env: NodeJS.ProcessEnv = process.env
): { user: AuthUser; token: string } {
  const mode = resolveAuthMode(env);
  if (mode === 'none') {
    return {
      user: getLocalWorkspaceUser({ authenticated: false }),
      token: '',
    };
  }
  const expected = getAccessPassword(env);
  if (!expected) {
    throw new AuthActionError(
      '服务端已开启访问密码保护，但尚未配置 HIDESIGN_ACCESS_PASSWORD',
      503,
      'PASSWORD_NOT_CONFIGURED'
    );
  }
  assertEncryptionKeySecurity(env);
  if (!verifyAccessPassword(password, env)) {
    throw new AuthActionError('访问密码不正确', 401, 'INVALID_PASSWORD');
  }
  const expiresAtMs = Date.now() + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(16).toString('base64url');
  const payload = `pw1.${expiresAtMs}.${nonce}`;
  const sigHex = crypto
    .createHmac('sha256', deriveSessionSigningKey(expected, env))
    .update(payload)
    .digest('hex');

  return {
    user: getLocalWorkspaceUser({ authenticated: true }),
    token: `${payload}.${sigHex}`,
  };
}

function verifyPasswordSessionToken(
  token: string,
  env: NodeJS.ProcessEnv = process.env
): AuthUser | null {
  const expected = getAccessPassword(env);
  if (!expected || !token) return null;

  const now = Date.now();
  ensureRevokedTokensHydrated(now);
  const hash = sha256Token(token);
  const revokedExp = revokedTokenHashes.get(hash);
  if (revokedExp !== undefined) {
    if (revokedExp > now) return null;
    revokedTokenHashes.delete(hash);
  }

  const parts = token.split('.');
  if (parts.length !== 4 || (parts[0] !== 'pw1' && parts[0] !== 'v1')) return null;
  const [prefix, expStr, nonce, sigHex] = parts;
  if (!nonce || !/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/i.test(sigHex)) {
    return null;
  }

  const expMs = Number(expStr);
  if (!Number.isSafeInteger(expMs) || expMs <= now) {
    return null;
  }

  let signingKey: Buffer;
  try {
    signingKey = deriveSessionSigningKey(expected, env);
  } catch {
    return null;
  }

  const payload = `${prefix}.${expStr}.${nonce}`;
  const expectedSigHex = crypto.createHmac('sha256', signingKey).update(payload).digest('hex');

  const actualBuf = Buffer.from(sigHex, 'hex');
  const expectedBuf = Buffer.from(expectedSigHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) return null;

  return getLocalWorkspaceUser({ authenticated: true });
}

// ============================================================================
// Accounts Mode (Multi-Account Team + Per-Workspace Invites + Shared Workspace)
// ============================================================================

function normalizeInvitedRole(raw: string | undefined): WorkspaceRole {
  const role = normalizeRole(raw);
  // Invite codes can never grant `owner` directly
  return role === 'owner' ? 'editor' : role;
}

function normalizeWorkspaceInviteCodeLookup(raw: string): string {
  const trimmed = (raw || '').trim();
  return /^ws-/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

export async function registerUser(
  input: {
    email: string;
    password: string;
    name?: string;
    inviteCode?: string;
    preferredLocale?: 'zh' | 'en';
  },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ user: AuthUser; token: string }> {
  assertEncryptionKeySecurity(env);
  const email = normalizeEmail(input.email);
  if (!email || email.length > 200 || !EMAIL_RE.test(email)) {
    throw new AuthActionError('请填写有效的邮箱地址', 400, 'INVALID_EMAIL');
  }
  const password = typeof input.password === 'string' ? input.password : '';
  if (password.length < 6 || password.length > 256) {
    throw new AuthActionError('密码长度须在 6 至 256 个字符之间', 400, 'INVALID_PASSWORD');
  }

  const displayName = normalizeDisplayName(input.name, email);
  const providedInvite = (input.inviteCode || '').trim();
  const expectedGlobalInvite = getInviteCodeFromEnv(env);
  const allowSignup = isSignupAllowedFromEnv(env);
  const sharedWorkspace = isSharedWorkspaceEnabledFromEnv(env);
  const sharedWorkspaceName = getSharedWorkspaceName(env);
  const matchesGlobalInvite = Boolean(
    expectedGlobalInvite &&
      providedInvite &&
      timingSafeEqualStrings(providedInvite, expectedGlobalInvite)
  );

  // Run non-blocking async scrypt BEFORE taking DB lock/transaction
  const passwordHash = await hashPasswordAsync(password);
  const userId = `usr-${crypto.randomBytes(8).toString('hex')}`;
  const token = generateSessionToken();
  const tokenHash = sha256Token(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

  const pgDb = getPgDb();
  if (pgDb) {
    const authUser = await pgDb.transaction(async (tx) => {
      // Serialize concurrent first-user bootstrap / signup-gate / invite-use checks cleanly in PostgreSQL
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${PG_REGISTER_LOCK_KEY})`);

      const [existingEmail] = await tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.email, email))
        .limit(1);
      if (existingEmail) {
        throw new AuthActionError('该邮箱已被注册，请直接登录', 409, 'EMAIL_EXISTS');
      }

      const [countRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.users);
      const isFirstUser = Number(countRow?.count || 0) === 0;

      // Check per-workspace invite code first (if caller supplied an invite code)
      let matchedWsInvite:
        | {
            id: string;
            workspaceId: string;
            role: WorkspaceRole;
            workspaceName: string;
            workspaceOwnerUserId: string | null;
          }
        | null = null;

      if (providedInvite) {
        const wsInviteCodeLookup = normalizeWorkspaceInviteCodeLookup(providedInvite);
        const [invRow] = await tx
          .select()
          .from(schema.workspaceInvites)
          .where(eq(schema.workspaceInvites.code, wsInviteCodeLookup))
          .for('update')
          .limit(1);
        if (invRow) {
          if (!isInviteRecordActive(invRow, now.getTime())) {
            throw new AuthActionError('该空间邀请码已过期或已达使用次数上限', 403, 'INVALID_INVITE_CODE');
          }
          const [targetWs] = await tx
            .select()
            .from(schema.workspaces)
            .where(eq(schema.workspaces.id, invRow.workspaceId))
            .limit(1);
          if (!targetWs) {
            throw new AuthActionError('邀请码对应的工作空间已不存在', 404, 'WORKSPACE_NOT_FOUND');
          }
          matchedWsInvite = {
            id: invRow.id,
            workspaceId: targetWs.id,
            role: normalizeInvitedRole(invRow.role),
            workspaceName: targetWs.name,
            workspaceOwnerUserId: targetWs.ownerUserId,
          };
        } else if (!matchesGlobalInvite) {
          throw new AuthActionError('邀请码无效或已过期', 403, 'INVALID_INVITE_CODE');
        }
      } else if (expectedGlobalInvite) {
        throw new AuthActionError('邀请码无效或未填写', 403, 'INVALID_INVITE_CODE');
      }

      if (!matchedWsInvite && !matchesGlobalInvite && !allowSignup && !isFirstUser) {
        throw new AuthActionError('当前实例已关闭公开注册，请联系管理员', 403, 'SIGNUP_DISABLED');
      }

      const preferredLocale: 'zh' | 'en' = input.preferredLocale === 'en' ? 'en' : 'zh';
      await tx.insert(schema.users).values({
        id: userId,
        email,
        name: displayName,
        passwordHash,
        preferredLocale,
        createdAt: now,
        updatedAt: now,
      });

      let workspaceId: string;
      let workspaceName: string;
      let workspaceOwnerUserId: string | null = null;
      let role: WorkspaceRole;

      if (matchedWsInvite) {
        workspaceId = matchedWsInvite.workspaceId;
        workspaceName = matchedWsInvite.workspaceName;
        workspaceOwnerUserId = matchedWsInvite.workspaceOwnerUserId;
        role = matchedWsInvite.role;
        const consumed = await tx
          .update(schema.workspaceInvites)
          .set({ usesCount: sql`${schema.workspaceInvites.usesCount} + 1` })
          .where(
            and(
              eq(schema.workspaceInvites.id, matchedWsInvite.id),
              or(
                isNull(schema.workspaceInvites.maxUses),
                lt(schema.workspaceInvites.usesCount, schema.workspaceInvites.maxUses)
              )
            )
          )
          .returning({ id: schema.workspaceInvites.id });
        if (consumed.length === 0) {
          throw new AuthActionError('该空间邀请码已过期或已达使用次数上限', 403, 'INVALID_INVITE_CODE');
        }
      } else {
        workspaceId = sharedWorkspace
          ? DEFAULT_WORKSPACE_ID
          : `ws-${crypto.randomBytes(6).toString('hex')}`;
        workspaceName = sharedWorkspace
          ? sharedWorkspaceName
          : input.preferredLocale === 'en'
            ? `${displayName}'s Workspace`
            : `${displayName} 的空间`;

        if (sharedWorkspace) {
          // Serialize ws-demo ownership creation/reclaim with deleteUserAccount & member mutations
          await pgLockWorkspace(tx, DEFAULT_WORKSPACE_ID);

          const insertedWs = await tx
            .insert(schema.workspaces)
            .values({
              id: DEFAULT_WORKSPACE_ID,
              name: sharedWorkspaceName,
              slug: 'team-workspace',
              ownerUserId: userId,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing()
            .returning();

          if (insertedWs.length > 0) {
            const createdWs = insertedWs[0];
            workspaceName = createdWs.name || sharedWorkspaceName;
            workspaceOwnerUserId = createdWs.ownerUserId || userId;
            role = isFirstUser ? 'admin' : 'owner';
          } else {
            const [wsRow] = await tx
              .select()
              .from(schema.workspaces)
              .where(eq(schema.workspaces.id, DEFAULT_WORKSPACE_ID))
              .limit(1);
            let claimedOwnership = false;
            if (wsRow && (!wsRow.ownerUserId || isFirstUser)) {
              const claimed = await tx
                .update(schema.workspaces)
                .set({ ownerUserId: userId, updatedAt: now })
                .where(
                  and(
                    eq(schema.workspaces.id, DEFAULT_WORKSPACE_ID),
                    isFirstUser ? sql`TRUE` : isNull(schema.workspaces.ownerUserId),
                    sql`NOT EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ${DEFAULT_WORKSPACE_ID})`
                  )
                )
                .returning({ ownerUserId: schema.workspaces.ownerUserId });
              claimedOwnership = claimed.length > 0;
            }
            workspaceName = wsRow?.name || sharedWorkspaceName;
            workspaceOwnerUserId = claimedOwnership ? userId : wsRow?.ownerUserId || null;
            role = isFirstUser ? 'admin' : claimedOwnership ? 'owner' : 'editor';
          }
        } else {
          role = isFirstUser ? 'admin' : 'owner';
          workspaceOwnerUserId = userId;
          await tx.insert(schema.workspaces).values({
            id: workspaceId,
            name: workspaceName,
            slug: sanitizeWorkspaceSlug(displayName, workspaceId),
            ownerUserId: userId,
            createdAt: now,
            updatedAt: now,
          });
        }
      }

      await tx.insert(schema.workspaceMembers).values({
        id: `${workspaceId}:${userId}`,
        workspaceId,
        userId,
        role,
        createdAt: now,
      });

      await tx.insert(schema.sessions).values({
        tokenHash,
        userId,
        workspaceId,
        expiresAt,
        createdAt: now,
      });

      // Opportunistic expired session cleanup inside registration flow
      await tx.delete(schema.sessions).where(lte(schema.sessions.expiresAt, now));

      return buildAuthUser({
        id: userId,
        email,
        name: displayName,
        preferredLocale,
        workspaceId,
        workspaceName,
        role,
        workspaceOwnerUserId,
        isGuest: false,
        authSource: 'session',
      });
    });

    return { user: authUser, token };
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    pruneLocalSessionsInPlace(store, now.getTime());

    if (store.users.some((u) => u.email.toLowerCase() === email)) {
      throw new AuthActionError('该邮箱已被注册，请直接登录', 409, 'EMAIL_EXISTS');
    }

    const isFirstUser = store.users.length === 0;
    const wsInviteCodeLookup = normalizeWorkspaceInviteCodeLookup(providedInvite);
    let matchedInvite = providedInvite
      ? store.invites.find((inv) => timingSafeEqualStrings(inv.code, wsInviteCodeLookup))
      : undefined;

    if (providedInvite) {
      if (matchedInvite) {
        if (!isInviteRecordActive(matchedInvite, now.getTime())) {
          throw new AuthActionError('该空间邀请码已过期或已达使用次数上限', 403, 'INVALID_INVITE_CODE');
        }
        const targetWs = store.workspaces.find((w) => w.id === matchedInvite!.workspaceId);
        if (!targetWs) {
          throw new AuthActionError('邀请码对应的工作空间已不存在', 404, 'WORKSPACE_NOT_FOUND');
        }
      } else if (!matchesGlobalInvite) {
        throw new AuthActionError('邀请码无效或已过期', 403, 'INVALID_INVITE_CODE');
      }
    } else if (expectedGlobalInvite) {
      throw new AuthActionError('邀请码无效或未填写', 403, 'INVALID_INVITE_CODE');
    }

    if (!matchedInvite && !matchesGlobalInvite && !allowSignup && !isFirstUser) {
      throw new AuthActionError('当前实例已关闭公开注册，请联系管理员', 403, 'SIGNUP_DISABLED');
    }

    let workspaceId: string;
    let workspaceName: string;
    let workspaceOwnerUserId: string | undefined;
    let role: WorkspaceRole;

    if (matchedInvite) {
      const targetWs = store.workspaces.find((w) => w.id === matchedInvite!.workspaceId)!;
      workspaceId = targetWs.id;
      workspaceName = targetWs.name;
      workspaceOwnerUserId = targetWs.ownerUserId;
      role = normalizeInvitedRole(matchedInvite.role);
      matchedInvite.usesCount += 1;
    } else {
      workspaceId = sharedWorkspace
        ? DEFAULT_WORKSPACE_ID
        : `ws-${crypto.randomBytes(6).toString('hex')}`;
      workspaceName = sharedWorkspace
        ? sharedWorkspaceName
        : input.preferredLocale === 'en'
          ? `${displayName}'s Workspace`
          : `${displayName} 的空间`;

      if (sharedWorkspace) {
        let existingShared = store.workspaces.find((w) => w.id === DEFAULT_WORKSPACE_ID);
        let createdOrClaimedOwner = false;
        if (!existingShared) {
          existingShared = {
            id: DEFAULT_WORKSPACE_ID,
            name: sharedWorkspaceName,
            slug: 'team-workspace',
            ownerUserId: userId,
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
          };
          store.workspaces.push(existingShared);
          createdOrClaimedOwner = true;
        } else if (
          (!existingShared.ownerUserId || isFirstUser) &&
          !store.memberships.some((m) => m.workspaceId === DEFAULT_WORKSPACE_ID)
        ) {
          existingShared.ownerUserId = userId;
          existingShared.updatedAt = now.toISOString();
          createdOrClaimedOwner = true;
        }
        workspaceName = existingShared.name;
        workspaceOwnerUserId = existingShared.ownerUserId;
        role = isFirstUser ? 'admin' : createdOrClaimedOwner ? 'owner' : 'editor';
      } else {
        role = isFirstUser ? 'admin' : 'owner';
        workspaceOwnerUserId = userId;
        store.workspaces.push({
          id: workspaceId,
          name: workspaceName,
          slug: sanitizeWorkspaceSlug(displayName, workspaceId),
          ownerUserId: userId,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        });
      }
    }

    const preferredLocale: 'zh' | 'en' = input.preferredLocale === 'en' ? 'en' : 'zh';
    store.users.push({
      id: userId,
      email,
      name: displayName,
      preferredLocale,
      passwordHash,
      workspaceId,
      role,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });

    store.memberships.push({
      id: `${workspaceId}:${userId}`,
      workspaceId,
      userId,
      role,
      createdAt: now.toISOString(),
    });

    store.sessions.push({
      tokenHash,
      userId,
      workspaceId,
      expiresAt: expiresAt.toISOString(),
      createdAt: now.toISOString(),
    });

    await writeLocalAuthStore(store);

    return {
      user: buildAuthUser({
        id: userId,
        email,
        name: displayName,
        preferredLocale,
        workspaceId,
        workspaceName,
        role,
        workspaceOwnerUserId,
        isGuest: false,
        authSource: 'session',
      }),
      token,
    };
  });
}

export async function loginUser(
  input: { email: string; password: string },
  env: NodeJS.ProcessEnv = process.env
): Promise<{ user: AuthUser; token: string }> {
  assertEncryptionKeySecurity(env);
  const email = normalizeEmail(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  if (!email || !password) {
    throw new AuthActionError('请填写邮箱和密码', 400, 'MISSING_CREDENTIALS');
  }

  const sharedWorkspace = isSharedWorkspaceEnabledFromEnv(env);
  const sharedWorkspaceName = getSharedWorkspaceName(env);
  const token = generateSessionToken();
  const tokenHash = sha256Token(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);

  const pgDb = getPgDb();
  if (pgDb) {
    const [foundUser] = await pgDb
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, email))
      .limit(1);
    if (!foundUser) {
      await verifyPasswordAsync(password, DUMMY_PASSWORD_HASH).catch(() => false);
      throw new AuthActionError('邮箱或密码不正确', 401, 'INVALID_CREDENTIALS');
    }
    const ok = await verifyPasswordAsync(password, foundUser.passwordHash);
    if (!ok) {
      throw new AuthActionError('邮箱或密码不正确', 401, 'INVALID_CREDENTIALS');
    }

    const memberships = await pgDb
      .select()
      .from(schema.workspaceMembers)
      .where(eq(schema.workspaceMembers.userId, foundUser.id))
      .orderBy(asc(schema.workspaceMembers.createdAt));

    const preferredMembership =
      (sharedWorkspace
        ? memberships.find((m) => m.workspaceId === DEFAULT_WORKSPACE_ID)
        : undefined) || memberships[0];

    let workspaceId = preferredMembership?.workspaceId || '';
    let workspaceName = sharedWorkspace ? sharedWorkspaceName : `${foundUser.name} 的空间`;
    let workspaceOwnerUserId: string | null = null;
    let role: WorkspaceRole = normalizeRole(preferredMembership?.role);

    if (preferredMembership) {
      const [ws] = await pgDb
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, preferredMembership.workspaceId))
        .limit(1);
      if (ws) {
        workspaceId = ws.id;
        workspaceName = ws.name;
        workspaceOwnerUserId = ws.ownerUserId;
      }
    } else {
      // Defensive recovery: if a user somehow has zero workspace memberships, provision a valid workspace
      // atomically inside a transaction serialized with registerUser & deleteUserAccount.
      const recovered = await pgDb.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${PG_REGISTER_LOCK_KEY})`);
        if (sharedWorkspace) {
          await pgLockWorkspace(tx, DEFAULT_WORKSPACE_ID);
        }

        // Re-check inside lock in case a concurrent login already recovered memberships
        const lockedMemberships = await tx
          .select()
          .from(schema.workspaceMembers)
          .where(eq(schema.workspaceMembers.userId, foundUser.id))
          .orderBy(asc(schema.workspaceMembers.createdAt));
        const existingMem =
          (sharedWorkspace
            ? lockedMemberships.find((m) => m.workspaceId === DEFAULT_WORKSPACE_ID)
            : undefined) || lockedMemberships[0];

        if (existingMem) {
          const [ws] = await tx
            .select()
            .from(schema.workspaces)
            .where(eq(schema.workspaces.id, existingMem.workspaceId))
            .limit(1);
          return {
            workspaceId: ws?.id || existingMem.workspaceId,
            workspaceName:
              ws?.name ||
              (existingMem.workspaceId === DEFAULT_WORKSPACE_ID && sharedWorkspace
                ? sharedWorkspaceName
                : `${foundUser.name} 的空间`),
            workspaceOwnerUserId: ws?.ownerUserId || null,
            role: normalizeRole(existingMem.role),
          };
        }

        const recWorkspaceId = sharedWorkspace
          ? DEFAULT_WORKSPACE_ID
          : `ws-${crypto.randomBytes(6).toString('hex')}`;
        let recWorkspaceName = sharedWorkspace ? sharedWorkspaceName : `${foundUser.name} 的空间`;
        let recOwnerUserId: string | null = null;
        let recRole: WorkspaceRole = 'editor';

        if (sharedWorkspace) {
          const insertedWs = await tx
            .insert(schema.workspaces)
            .values({
              id: DEFAULT_WORKSPACE_ID,
              name: sharedWorkspaceName,
              slug: 'team-workspace',
              ownerUserId: foundUser.id,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing()
            .returning();

          if (insertedWs.length > 0) {
            const createdWs = insertedWs[0];
            recWorkspaceName = createdWs.name || sharedWorkspaceName;
            recOwnerUserId = createdWs.ownerUserId || foundUser.id;
            recRole = 'owner';
          } else {
            const [wsRow] = await tx
              .select()
              .from(schema.workspaces)
              .where(eq(schema.workspaces.id, DEFAULT_WORKSPACE_ID))
              .limit(1);
            let claimedOwnership = false;
            if (wsRow && !wsRow.ownerUserId) {
              const claimed = await tx
                .update(schema.workspaces)
                .set({ ownerUserId: foundUser.id, updatedAt: now })
                .where(
                  and(
                    eq(schema.workspaces.id, DEFAULT_WORKSPACE_ID),
                    isNull(schema.workspaces.ownerUserId),
                    sql`NOT EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ${DEFAULT_WORKSPACE_ID})`
                  )
                )
                .returning({ ownerUserId: schema.workspaces.ownerUserId });
              claimedOwnership = claimed.length > 0;
            }
            if (claimedOwnership) {
              recWorkspaceName = wsRow?.name || sharedWorkspaceName;
              recOwnerUserId = foundUser.id;
              recRole = 'owner';
            } else {
              const [latestWs] = await tx
                .select()
                .from(schema.workspaces)
                .where(eq(schema.workspaces.id, DEFAULT_WORKSPACE_ID))
                .limit(1);
              recWorkspaceName = latestWs?.name || wsRow?.name || sharedWorkspaceName;
              recOwnerUserId = latestWs?.ownerUserId || wsRow?.ownerUserId || null;
              recRole = recOwnerUserId === foundUser.id ? 'owner' : 'editor';
            }
          }
        } else {
          recRole = 'owner';
          recOwnerUserId = foundUser.id;
          await tx.insert(schema.workspaces).values({
            id: recWorkspaceId,
            name: recWorkspaceName,
            slug: sanitizeWorkspaceSlug(foundUser.name, recWorkspaceId),
            ownerUserId: foundUser.id,
            createdAt: now,
            updatedAt: now,
          });
        }

        await tx
          .insert(schema.workspaceMembers)
          .values({
            id: `${recWorkspaceId}:${foundUser.id}`,
            workspaceId: recWorkspaceId,
            userId: foundUser.id,
            role: recRole,
            createdAt: now,
          })
          .onConflictDoNothing();

        return {
          workspaceId: recWorkspaceId,
          workspaceName: recWorkspaceName,
          workspaceOwnerUserId: recOwnerUserId,
          role: recRole,
        };
      });

      workspaceId = recovered.workspaceId;
      workspaceName = recovered.workspaceName;
      workspaceOwnerUserId = recovered.workspaceOwnerUserId;
      role = recovered.role;
    }

    await pgDb.insert(schema.sessions).values({
      tokenHash,
      userId: foundUser.id,
      workspaceId,
      expiresAt,
      createdAt: now,
    });
    await pgDb.delete(schema.sessions).where(lte(schema.sessions.expiresAt, now));

    return {
      user: buildAuthUser({
        id: foundUser.id,
        email: foundUser.email,
        name: foundUser.name,
        avatarUrl: foundUser.avatarUrl,
        preferredLocale: foundUser.preferredLocale,
        workspaceId,
        workspaceName,
        role,
        workspaceOwnerUserId,
        isGuest: false,
        authSource: 'session',
      }),
      token,
    };
  }

  const snapshot = await readLocalAuthStore();
  const foundUser = snapshot.users.find((u) => u.email.toLowerCase() === email);
  if (!foundUser) {
    await verifyPasswordAsync(password, DUMMY_PASSWORD_HASH).catch(() => false);
    throw new AuthActionError('邮箱或密码不正确', 401, 'INVALID_CREDENTIALS');
  }
  const ok = await verifyPasswordAsync(password, foundUser.passwordHash);
  if (!ok) {
    throw new AuthActionError('邮箱或密码不正确', 401, 'INVALID_CREDENTIALS');
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    pruneLocalSessionsInPlace(store, now.getTime());

    const latestUser = store.users.find((u) => u.id === foundUser.id);
    if (!latestUser) {
      throw new AuthActionError('邮箱或密码不正确', 401, 'INVALID_CREDENTIALS');
    }

    const userMemberships = store.memberships.filter((m) => m.userId === latestUser.id);
    let chosenMembership =
      (sharedWorkspace
        ? userMemberships.find((m) => m.workspaceId === DEFAULT_WORKSPACE_ID)
        : undefined) ||
      userMemberships.find((m) => m.workspaceId === latestUser.workspaceId) ||
      userMemberships[0];

    if (!chosenMembership) {
      const recoveryWsId = sharedWorkspace
        ? DEFAULT_WORKSPACE_ID
        : `ws-${crypto.randomBytes(6).toString('hex')}`;
      let recoveryRole: WorkspaceRole = sharedWorkspace ? 'editor' : 'owner';
      if (sharedWorkspace) {
        let sharedWs = store.workspaces.find((w) => w.id === DEFAULT_WORKSPACE_ID);
        if (!sharedWs) {
          sharedWs = {
            id: DEFAULT_WORKSPACE_ID,
            name: sharedWorkspaceName,
            slug: 'team-workspace',
            ownerUserId: latestUser.id,
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
          };
          store.workspaces.push(sharedWs);
          recoveryRole = 'owner';
        } else if (
          !sharedWs.ownerUserId &&
          !store.memberships.some((m) => m.workspaceId === DEFAULT_WORKSPACE_ID)
        ) {
          sharedWs.ownerUserId = latestUser.id;
          sharedWs.updatedAt = now.toISOString();
          recoveryRole = 'owner';
        } else if (sharedWs.ownerUserId === latestUser.id) {
          recoveryRole = 'owner';
        }
      } else {
        store.workspaces.push({
          id: recoveryWsId,
          name: `${latestUser.name} 的空间`,
          slug: sanitizeWorkspaceSlug(latestUser.name, recoveryWsId),
          ownerUserId: latestUser.id,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        });
      }
      chosenMembership = {
        id: `${recoveryWsId}:${latestUser.id}`,
        workspaceId: recoveryWsId,
        userId: latestUser.id,
        role: recoveryRole,
        createdAt: now.toISOString(),
      };
      store.memberships.push(chosenMembership);
      latestUser.workspaceId = recoveryWsId;
      latestUser.role = recoveryRole;
    }

    const workspaceId = chosenMembership.workspaceId;
    const wsRecord = store.workspaces.find((w) => w.id === workspaceId);
    const workspaceName =
      wsRecord?.name ||
      (workspaceId === DEFAULT_WORKSPACE_ID && sharedWorkspace
        ? sharedWorkspaceName
        : `${latestUser.name} 的空间`);
    const role = normalizeRole(chosenMembership.role);

    store.sessions.push({
      tokenHash,
      userId: latestUser.id,
      workspaceId,
      expiresAt: expiresAt.toISOString(),
      createdAt: now.toISOString(),
    });
    await writeLocalAuthStore(store);

    return {
      user: buildAuthUser({
        id: latestUser.id,
        email: latestUser.email,
        name: latestUser.name,
        avatarUrl: latestUser.avatarUrl,
        preferredLocale: latestUser.preferredLocale,
        workspaceId,
        workspaceName,
        role,
        workspaceOwnerUserId: wsRecord?.ownerUserId,
        isGuest: false,
        authSource: 'session',
      }),
      token,
    };
  });
}

async function getAccountSessionUserByToken(
  token: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthUser | null> {
  if (!token) return null;
  const tokenHash = sha256Token(token);
  const now = new Date();
  const sharedWorkspace = isSharedWorkspaceEnabledFromEnv(env);
  const sharedWorkspaceName = getSharedWorkspaceName(env);

  const pgDb = getPgDb();
  if (pgDb) {
    // Steady-state single-JOIN lookup (1 DB round-trip instead of 4 sequential queries)
    const [row] = await pgDb
      .select({
        tokenHash: schema.sessions.tokenHash,
        sessionWorkspaceId: schema.sessions.workspaceId,
        expiresAt: schema.sessions.expiresAt,
        userId: schema.users.id,
        email: schema.users.email,
        name: schema.users.name,
        avatarUrl: schema.users.avatarUrl,
        preferredLocale: schema.users.preferredLocale,
        memberRole: schema.workspaceMembers.role,
        memberWorkspaceId: schema.workspaceMembers.workspaceId,
        wsId: schema.workspaces.id,
        wsName: schema.workspaces.name,
        wsOwnerUserId: schema.workspaces.ownerUserId,
      })
      .from(schema.sessions)
      .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
      .leftJoin(
        schema.workspaceMembers,
        and(
          eq(schema.workspaceMembers.userId, schema.users.id),
          eq(schema.workspaceMembers.workspaceId, schema.sessions.workspaceId)
        )
      )
      .leftJoin(schema.workspaces, eq(schema.workspaces.id, schema.workspaceMembers.workspaceId))
      .where(eq(schema.sessions.tokenHash, tokenHash))
      .limit(1);
    if (!row) return null;

    if (row.expiresAt.getTime() <= now.getTime()) {
      await pgDb.delete(schema.sessions).where(eq(schema.sessions.tokenHash, tokenHash));
      return null;
    }

    let workspaceId = row.wsId || row.memberWorkspaceId || '';
    let workspaceName = row.wsName || '';
    let workspaceOwnerUserId = row.wsOwnerUserId;
    let roleStr = row.memberRole;

    if (!row.memberWorkspaceId || !roleStr) {
      // User was removed from the session's active workspace — fall back to earliest remaining membership
      const [fallbackMembership] = await pgDb
        .select()
        .from(schema.workspaceMembers)
        .where(eq(schema.workspaceMembers.userId, row.userId))
        .orderBy(asc(schema.workspaceMembers.createdAt))
        .limit(1);
      if (!fallbackMembership) {
        await pgDb.delete(schema.sessions).where(eq(schema.sessions.tokenHash, tokenHash));
        return null;
      }
      await pgDb
        .update(schema.sessions)
        .set({ workspaceId: fallbackMembership.workspaceId })
        .where(eq(schema.sessions.tokenHash, tokenHash));

      const [ws] = await pgDb
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, fallbackMembership.workspaceId))
        .limit(1);

      workspaceId = ws?.id || fallbackMembership.workspaceId;
      workspaceName = ws?.name || '';
      workspaceOwnerUserId = ws?.ownerUserId ?? null;
      roleStr = fallbackMembership.role;
    }

    const resolvedWsName =
      workspaceName ||
      (workspaceId === DEFAULT_WORKSPACE_ID && sharedWorkspace
        ? sharedWorkspaceName
        : `${row.name} 的空间`);

    return buildAuthUser({
      id: row.userId,
      email: row.email,
      name: row.name,
      avatarUrl: row.avatarUrl,
      preferredLocale: row.preferredLocale,
      workspaceId,
      workspaceName: resolvedWsName,
      role: normalizeRole(roleStr),
      workspaceOwnerUserId,
      isGuest: false,
      authSource: 'session',
    });
  }

  // Zero-clone O(1) indexed read-only lookup for every authenticated request
  const { indexes } = await readLocalAuthStoreReadOnly();
  const sess = indexes.sessionsByTokenHash.get(tokenHash);
  if (!sess) return null;

  const expMs = Date.parse(sess.expiresAt);
  if (!Number.isFinite(expMs) || expMs <= now.getTime()) {
    await withAuthLock(async () => {
      const latest = await readLocalAuthStore();
      if (pruneLocalSessionsInPlace(latest, Date.now()) > 0) {
        await writeLocalAuthStore(latest);
      }
    });
    return null;
  }

  const foundUser = indexes.usersById.get(sess.userId);
  if (!foundUser) return null;

  let activeMembership = indexes.membershipByKey.get(`${sess.workspaceId}::${foundUser.id}`);

  if (!activeMembership) {
    const userMemberships = indexes.membershipsByUserId.get(foundUser.id);
    activeMembership = userMemberships?.[0];
    if (!activeMembership) {
      await withAuthLock(async () => {
        const latest = await readLocalAuthStore();
        latest.sessions = latest.sessions.filter((s) => s.tokenHash !== tokenHash);
        await writeLocalAuthStore(latest);
      });
      return null;
    }
    const nextWsId = activeMembership.workspaceId;
    await withAuthLock(async () => {
      const latest = await readLocalAuthStore();
      const targetSess = latest.sessions.find((s) => s.tokenHash === tokenHash);
      if (targetSess && targetSess.workspaceId !== nextWsId) {
        targetSess.workspaceId = nextWsId;
        await writeLocalAuthStore(latest);
      }
    });
  }

  const workspaceId = activeMembership.workspaceId;
  const wsRecord = indexes.workspacesById.get(workspaceId);
  const workspaceName =
    wsRecord?.name ||
    (workspaceId === DEFAULT_WORKSPACE_ID && sharedWorkspace
      ? sharedWorkspaceName
      : `${foundUser.name} 的空间`);

  return buildAuthUser({
    id: foundUser.id,
    email: foundUser.email,
    name: foundUser.name,
    avatarUrl: foundUser.avatarUrl,
    preferredLocale: foundUser.preferredLocale,
    workspaceId,
    workspaceName,
    role: normalizeRole(activeMembership.role),
    workspaceOwnerUserId: wsRecord?.ownerUserId,
    isGuest: false,
    authSource: 'session',
  });
}

export async function getSessionUserByToken(
  token: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthUser | null> {
  if (!token) return null;
  if (resolveAuthMode(env) === 'password') {
    return verifyPasswordSessionToken(token, env);
  }
  return getAccountSessionUserByToken(token, env);
}

export async function revokeSessionToken(
  token: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (!token) return;
  const now = Date.now();
  const hash = sha256Token(token);

  // 1. Revoke stateless password-gate HMAC token in memory ONLY after verifying its HMAC signature
  //    so unauthenticated callers cannot fill memory with forged `pw1.<farFuture>.*` cookies.
  const parts = token.split('.');
  if (parts.length === 4 && (parts[0] === 'pw1' || parts[0] === 'v1') && /^\d+$/.test(parts[1])) {
    if (!verifyPasswordSessionToken(token, env)) {
      return;
    }
    ensureRevokedTokensHydrated(now);
    pruneRevokedTokens(now);
    const parsed = Number(parts[1]);
    const expMs =
      Number.isSafeInteger(parsed) && parsed > now
        ? Math.min(parsed, now + SESSION_TTL_MS)
        : now + SESSION_TTL_MS;
    if (revokedTokenHashes.size >= MAX_REVOKED_TOKENS) {
      for (const [k, exp] of revokedTokenHashes.entries()) {
        if (exp <= now) revokedTokenHashes.delete(k);
      }
      while (revokedTokenHashes.size >= MAX_REVOKED_TOKENS) {
        const oldestKey = revokedTokenHashes.keys().next().value;
        if (oldestKey === undefined) break;
        revokedTokenHashes.delete(oldestKey);
      }
    }
    revokedTokenHashes.set(hash, expMs);
    await persistRevokedTokensSnapshot(now);
    return;
  }

  // 2. Revoke persisted account session in PostgreSQL or local auth.json + prune expired rows
  const pgDb = getPgDb();
  if (pgDb) {
    await pgDb.delete(schema.sessions).where(eq(schema.sessions.tokenHash, hash));
    await pgDb.delete(schema.sessions).where(lte(schema.sessions.expiresAt, new Date(now)));
    return;
  }

  await withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const before = store.sessions.length;
    store.sessions = store.sessions.filter((s) => s.tokenHash !== hash);
    pruneLocalSessionsInPlace(store, now);
    if (store.sessions.length !== before) {
      await writeLocalAuthStore(store);
    }
  });
}

export async function pruneExpiredSessions(nowMs = Date.now()): Promise<number> {
  ensureRevokedTokensHydrated(nowMs);
  let removed = 0;
  for (const [hash, exp] of revokedTokenHashes.entries()) {
    if (exp <= nowMs) {
      revokedTokenHashes.delete(hash);
      removed += 1;
    }
  }
  if (removed > 0) {
    await persistRevokedTokensSnapshot(nowMs);
  }

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.sessions)
      .where(lte(schema.sessions.expiresAt, new Date(nowMs)))
      .returning({ tokenHash: schema.sessions.tokenHash });
    return removed + deleted.length;
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    const pruned = pruneLocalSessionsInPlace(store, nowMs);
    if (pruned > 0) {
      await writeLocalAuthStore(store);
    }
    return removed + pruned;
  });
}

export function clearRevokedSessionsForTests(): void {
  revokedTokenHashes.clear();
  hydratedRevokedRoot = resolveDataRoot();
  if (process.env.HIDESIGN_DATA_DIR?.trim()) {
    try {
      fsSync.unlinkSync(revokedTokensFilePath());
    } catch {
      // ignore
    }
  }
}

export function getRevokedTokenCountForTests(): number {
  ensureRevokedTokensHydrated();
  return revokedTokenHashes.size;
}

// ============================================================================
// Reverse-Proxy Trusted User Header SSO (Authelia / Authentik / CF Access / OAuth2 Proxy)
// ============================================================================

type HeaderReader =
  | Headers
  | { get(name: string): string | null | undefined }
  | Record<string, string | null | undefined>;

const STRICT_UTF8_HEADER_DECODER = new TextDecoder('utf-8', { fatal: true });

function maybeDecodeLatin1Utf8Header(raw: string): string {
  // Node/undici decodes HTTP/1.1 header values as ISO-8859-1 (Latin-1).
  // When a reverse proxy (Authelia/Authentik/Nginx/Caddy) forwards raw UTF-8 non-ASCII bytes
  // (e.g. `Remote-Name: SSO 林工`), re-decode Latin-1 bytes strictly as UTF-8 BEFORE `.trim()`
  // (JS `.trim()` strips U+00A0, which is a valid UTF-8 trailing byte for CJK chars like '张' E5 BC A0).
  let hasHighLatin1 = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code > 0xff) {
      // Already a native JS Unicode string — leave untouched
      return raw;
    }
    if (code >= 0x80) {
      hasHighLatin1 = true;
    }
  }
  if (!hasHighLatin1) return raw;
  try {
    return STRICT_UTF8_HEADER_DECODER.decode(Buffer.from(raw, 'latin1'));
  } catch {
    return raw;
  }
}

function readHeaderCaseInsensitive(
  headers: HeaderReader | undefined,
  headerName: string
): string | undefined {
  if (!headers || !headerName) return undefined;
  let raw: string | null | undefined;
  if (typeof (headers as { get?: unknown }).get === 'function') {
    raw = (headers as { get(name: string): string | null | undefined }).get(headerName);
  } else {
    const lowerTarget = headerName.toLowerCase();
    for (const [k, v] of Object.entries(headers as Record<string, string | null | undefined>)) {
      if (k.toLowerCase() === lowerTarget) {
        raw = v;
        break;
      }
    }
  }
  if (typeof raw !== 'string') return undefined;
  const decoded = maybeDecodeLatin1Utf8Header(raw);
  // Strip control characters to prevent header injection / log forging
  // eslint-disable-next-line no-control-regex
  const cleaned = decoded.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 200);
}

const PROXY_SSO_PASSWORD_HASH = 'sso:proxy-managed';

function resolveProxyHeaderIdentity(
  headers: HeaderReader | undefined,
  env: NodeJS.ProcessEnv = process.env
): { user: AuthUser; rawIdentity: string; isConfiguredAdmin: boolean } | null {
  if (resolveAuthMode(env) !== 'accounts') return null;
  const userHeader = getTrustProxyUserHeaderFromEnv(env);
  if (!userHeader) return null;

  const rawIdentity = readHeaderCaseInsensitive(headers, userHeader);
  if (!rawIdentity) return null;

  const emailHeaderName = getTrustProxyEmailHeaderFromEnv(env);
  const nameHeaderName = getTrustProxyNameHeaderFromEnv(env);
  const headerEmail = emailHeaderName ? readHeaderCaseInsensitive(headers, emailHeaderName) : undefined;
  const headerName = nameHeaderName ? readHeaderCaseInsensitive(headers, nameHeaderName) : undefined;

  const normalizedIdentity = rawIdentity.toLowerCase();
  const identityHash = crypto.createHash('sha256').update(normalizedIdentity).digest('hex');

  const email =
    headerEmail && EMAIL_RE.test(headerEmail)
      ? headerEmail.toLowerCase()
      : EMAIL_RE.test(rawIdentity)
        ? rawIdentity.toLowerCase()
        : `${normalizedIdentity.replace(/[^a-z0-9._+-]/g, '_')}@proxy.local`;

  const displayName = (
    headerName ||
    (EMAIL_RE.test(rawIdentity) ? rawIdentity.split('@')[0] : rawIdentity)
  ).slice(0, 64);

  const sharedWorkspace = isSharedWorkspaceEnabledFromEnv(env);
  const workspaceId = sharedWorkspace
    ? DEFAULT_WORKSPACE_ID
    : `ws-proxy-${identityHash.slice(0, 12)}`;
  const workspaceName = sharedWorkspace ? getSharedWorkspaceName(env) : `${displayName} 的空间`;
  const id = `proxy-${identityHash.slice(0, 16)}`;

  const adminUsers = getTrustProxyAdminUsersFromEnv(env);
  const isConfiguredAdmin = adminUsers.has(normalizedIdentity) || adminUsers.has(email);

  const role: WorkspaceRole = sharedWorkspace
    ? isConfiguredAdmin
      ? 'admin'
      : 'editor'
    : 'owner';

  const user = buildAuthUser({
    id,
    email,
    name: displayName,
    workspaceId,
    workspaceName,
    role,
    workspaceOwnerUserId: sharedWorkspace ? null : id,
    isGuest: false,
    authSource: 'proxy',
  });
  return { user, rawIdentity, isConfiguredAdmin };
}

/**
 * Resolves an authenticated user from an explicitly trusted reverse-proxy SSO header
 * (configured via `HIDESIGN_TRUST_PROXY_USER_HEADER`) when `HIDESIGN_AUTH_MODE=accounts`.
 * NEVER activates unless the operator explicitly configures `HIDESIGN_TRUST_PROXY_USER_HEADER`.
 */
export function resolveProxyHeaderUser(
  headers: HeaderReader | undefined,
  env: NodeJS.ProcessEnv = process.env
): AuthUser | null {
  return resolveProxyHeaderIdentity(headers, env)?.user ?? null;
}

/**
 * Just-In-Time (JIT) provisions a reverse-proxy SSO user into `users`, `workspaces`, and
 * `workspace_members` (both PostgreSQL and local `auth.json`) so:
 * - PG foreign keys (`notifications`, `workspace_invites`) never fail for SSO accounts
 * - In `HIDESIGN_SHARED_WORKSPACE=true`, users listed in `HIDESIGN_TRUST_PROXY_ADMIN_USERS`
 *   bootstrap `ws-demo` ownership (`owner` if unowned, else `admin`) so BYOK Vault & team RBAC
 *   are manageable without auto-elevating arbitrary first-arrival SSO users
 * - In isolated-workspace SSO (`HIDESIGN_SHARED_WORKSPACE=false`), each SSO user owns their own workspace
 * - Persisted roles & `@mentions` member directory stay consistent across requests with zero writes on steady-state reads.
 */
async function ensureProxyUserProvisioned(
  resolved: { user: AuthUser; rawIdentity: string; isConfiguredAdmin: boolean },
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthUser> {
  const { user, isConfiguredAdmin } = resolved;
  const sharedWorkspace = isSharedWorkspaceEnabledFromEnv(env);
  const sharedWorkspaceName = getSharedWorkspaceName(env);
  const targetWsId = user.workspaceId;
  const now = new Date();
  const nowIso = now.toISOString();

  const pgDb = getPgDb();
  if (pgDb) {
    // Fast read path: zero writes when user, workspace, and membership are already provisioned & synced
    const [[existingUser], [existingWs], [existingMem]] = await Promise.all([
      pgDb.select().from(schema.users).where(eq(schema.users.id, user.id)).limit(1),
      pgDb.select().from(schema.workspaces).where(eq(schema.workspaces.id, targetWsId)).limit(1),
      pgDb
        .select()
        .from(schema.workspaceMembers)
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, targetWsId),
            eq(schema.workspaceMembers.userId, user.id)
          )
        )
        .limit(1),
    ]);

    if (existingUser && existingWs && existingMem) {
      const existingRole = normalizeRole(existingMem.role);
      const needsOwnerClaim =
        sharedWorkspace && isConfiguredAdmin && !existingWs.ownerUserId;
      const needsAdminUpgrade =
        isConfiguredAdmin && existingRole !== 'owner' && existingRole !== 'admin';
      const needsNameSync = existingUser.name !== user.name;
      if (!needsOwnerClaim && !needsAdminUpgrade && !needsNameSync) {
        return buildAuthUser({
          id: existingUser.id,
          email: existingUser.email,
          name: existingUser.name,
          avatarUrl: existingUser.avatarUrl,
          workspaceId: existingWs.id,
          workspaceName: existingWs.name,
          role: existingRole,
          workspaceOwnerUserId: existingWs.ownerUserId,
          isGuest: false,
          authSource: 'proxy',
        });
      }
    }

    return pgDb.transaction(async (tx) => {
      await pgLockWorkspace(tx, targetWsId);

      const [lockedUser] = await tx
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, user.id))
        .limit(1);

      let effectiveEmail = lockedUser?.email || user.email;
      if (!lockedUser) {
        const [emailOwner] = await tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(eq(schema.users.email, user.email))
          .limit(1);
        if (emailOwner && emailOwner.id !== user.id) {
          effectiveEmail = `${user.id}@proxy.local`;
        }
        const insertedUser = await tx
          .insert(schema.users)
          .values({
            id: user.id,
            email: effectiveEmail,
            name: user.name,
            passwordHash: PROXY_SSO_PASSWORD_HASH,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: schema.users.id, email: schema.users.email });
        if (insertedUser.length === 0) {
          // Concurrent insert either created this exact userId OR claimed `effectiveEmail` for another user.
          const [rechecked] = await tx
            .select({ id: schema.users.id, email: schema.users.email })
            .from(schema.users)
            .where(eq(schema.users.id, user.id))
            .limit(1);
          if (rechecked) {
            effectiveEmail = rechecked.email;
          } else {
            effectiveEmail = `${user.id}@proxy.local`;
            await tx
              .insert(schema.users)
              .values({
                id: user.id,
                email: effectiveEmail,
                name: user.name,
                passwordHash: PROXY_SSO_PASSWORD_HASH,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoNothing();
          }
        }
      } else if (lockedUser.name !== user.name) {
        await tx
          .update(schema.users)
          .set({ name: user.name, updatedAt: now })
          .where(eq(schema.users.id, user.id));
      }

      const [lockedWs] = await tx
        .select()
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, targetWsId))
        .limit(1);

      let wsName = lockedWs?.name || (sharedWorkspace ? sharedWorkspaceName : `${user.name} 的空间`);
      let wsOwnerUserId: string | null = lockedWs?.ownerUserId ?? null;
      let createdOrClaimedOwner = false;

      if (!lockedWs) {
        const initialWsOwnerUserId = !sharedWorkspace || isConfiguredAdmin ? user.id : null;
        const insertedWs = await tx
          .insert(schema.workspaces)
          .values({
            id: targetWsId,
            name: wsName,
            slug: sharedWorkspace ? 'team-workspace' : sanitizeWorkspaceSlug(user.name, targetWsId),
            ownerUserId: initialWsOwnerUserId,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .returning();
        if (insertedWs.length > 0) {
          wsName = insertedWs[0].name;
          wsOwnerUserId = insertedWs[0].ownerUserId;
          createdOrClaimedOwner = wsOwnerUserId === user.id;
        }
      } else if (sharedWorkspace && isConfiguredAdmin && !lockedWs.ownerUserId) {
        const claimed = await tx
          .update(schema.workspaces)
          .set({ ownerUserId: user.id, updatedAt: now })
          .where(
            and(
              eq(schema.workspaces.id, targetWsId),
              isNull(schema.workspaces.ownerUserId)
            )
          )
          .returning({ ownerUserId: schema.workspaces.ownerUserId });
        if (claimed.length > 0) {
          wsOwnerUserId = user.id;
          createdOrClaimedOwner = true;
        }
      }

      const [lockedMem] = await tx
        .select()
        .from(schema.workspaceMembers)
        .where(
          and(
            eq(schema.workspaceMembers.workspaceId, targetWsId),
            eq(schema.workspaceMembers.userId, user.id)
          )
        )
        .limit(1);

      let effectiveRole: WorkspaceRole;
      if (lockedMem) {
        effectiveRole = normalizeRole(lockedMem.role);
        if (createdOrClaimedOwner && effectiveRole !== 'owner') {
          effectiveRole = 'owner';
          await tx
            .update(schema.workspaceMembers)
            .set({ role: 'owner' })
            .where(eq(schema.workspaceMembers.id, lockedMem.id));
        } else if (isConfiguredAdmin && effectiveRole !== 'owner' && effectiveRole !== 'admin') {
          effectiveRole = 'admin';
          await tx
            .update(schema.workspaceMembers)
            .set({ role: 'admin' })
            .where(eq(schema.workspaceMembers.id, lockedMem.id));
        }
      } else {
        effectiveRole =
          !sharedWorkspace || createdOrClaimedOwner || wsOwnerUserId === user.id
            ? 'owner'
            : isConfiguredAdmin
              ? 'admin'
              : 'editor';
        await tx
          .insert(schema.workspaceMembers)
          .values({
            id: `${targetWsId}:${user.id}`,
            workspaceId: targetWsId,
            userId: user.id,
            role: effectiveRole,
            createdAt: now,
          })
          .onConflictDoNothing();
      }

      return buildAuthUser({
        id: user.id,
        email: effectiveEmail,
        name: user.name,
        avatarUrl: lockedUser?.avatarUrl,
        workspaceId: targetWsId,
        workspaceName: wsName,
        role: effectiveRole,
        workspaceOwnerUserId: wsOwnerUserId,
        isGuest: false,
        authSource: 'proxy',
      });
    });
  }

  // Local auth.json fast-read path (zero-clone O(1) indexed lookup)
  const { indexes: proxyIndexes } = await readLocalAuthStoreReadOnly();
  const snapUser = proxyIndexes.usersById.get(user.id);
  const snapWs = proxyIndexes.workspacesById.get(targetWsId);
  const snapMem = proxyIndexes.membershipByKey.get(`${targetWsId}::${user.id}`);
  if (snapUser && snapWs && snapMem) {
    const existingRole = normalizeRole(snapMem.role);
    const needsOwnerClaim =
      sharedWorkspace && isConfiguredAdmin && !snapWs.ownerUserId;
    const needsAdminUpgrade =
      isConfiguredAdmin && existingRole !== 'owner' && existingRole !== 'admin';
    const needsNameSync = snapUser.name !== user.name;
    if (!needsOwnerClaim && !needsAdminUpgrade && !needsNameSync) {
      return buildAuthUser({
        id: snapUser.id,
        email: snapUser.email,
        name: snapUser.name,
        avatarUrl: snapUser.avatarUrl,
        workspaceId: snapWs.id,
        workspaceName: snapWs.name,
        role: existingRole,
        workspaceOwnerUserId: snapWs.ownerUserId,
        isGuest: false,
        authSource: 'proxy',
      });
    }
  }

  return withAuthLock(async () => {
    const store = await readLocalAuthStore();
    let changed = false;

    let ws = store.workspaces.find((w) => w.id === targetWsId);
    let createdOrClaimedOwner = false;
    if (!ws) {
      const initialWsOwnerUserId = !sharedWorkspace || isConfiguredAdmin ? user.id : undefined;
      ws = {
        id: targetWsId,
        name: sharedWorkspace ? sharedWorkspaceName : `${user.name} 的空间`,
        slug: sharedWorkspace ? 'team-workspace' : sanitizeWorkspaceSlug(user.name, targetWsId),
        ownerUserId: initialWsOwnerUserId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      store.workspaces.push(ws);
      createdOrClaimedOwner = ws.ownerUserId === user.id;
      changed = true;
    } else if (sharedWorkspace && isConfiguredAdmin && !ws.ownerUserId) {
      ws.ownerUserId = user.id;
      ws.updatedAt = nowIso;
      createdOrClaimedOwner = true;
      changed = true;
    }

    let existingMem = store.memberships.find(
      (m) => m.workspaceId === targetWsId && m.userId === user.id
    );
    let effectiveRole: WorkspaceRole;
    if (existingMem) {
      effectiveRole = normalizeRole(existingMem.role);
      if (createdOrClaimedOwner && effectiveRole !== 'owner') {
        effectiveRole = 'owner';
        existingMem.role = 'owner';
        changed = true;
      } else if (isConfiguredAdmin && effectiveRole !== 'owner' && effectiveRole !== 'admin') {
        effectiveRole = 'admin';
        existingMem.role = 'admin';
        changed = true;
      }
    } else {
      effectiveRole =
        !sharedWorkspace || createdOrClaimedOwner || ws.ownerUserId === user.id
          ? 'owner'
          : isConfiguredAdmin
            ? 'admin'
            : 'editor';
      existingMem = {
        id: `${targetWsId}:${user.id}`,
        workspaceId: targetWsId,
        userId: user.id,
        role: effectiveRole,
        createdAt: nowIso,
      };
      store.memberships.push(existingMem);
      changed = true;
    }

    let userRec = store.users.find((u) => u.id === user.id);
    if (!userRec) {
      const emailTaken = store.users.some(
        (u) => u.id !== user.id && u.email.toLowerCase() === user.email.toLowerCase()
      );
      userRec = {
        id: user.id,
        email: emailTaken ? `${user.id}@proxy.local` : user.email,
        name: user.name,
        passwordHash: PROXY_SSO_PASSWORD_HASH,
        workspaceId: targetWsId,
        role: effectiveRole,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      store.users.push(userRec);
      changed = true;
    } else if (userRec.name !== user.name || userRec.workspaceId !== targetWsId || userRec.role !== effectiveRole) {
      userRec.name = user.name;
      userRec.workspaceId = targetWsId;
      userRec.role = effectiveRole;
      userRec.updatedAt = nowIso;
      changed = true;
    }

    if (changed) {
      await writeLocalAuthStore(store);
    }

    return buildAuthUser({
      id: userRec.id,
      email: userRec.email,
      name: userRec.name,
      avatarUrl: userRec.avatarUrl,
      workspaceId: ws.id,
      workspaceName: ws.name,
      role: effectiveRole,
      workspaceOwnerUserId: ws.ownerUserId,
      isGuest: false,
      authSource: 'proxy',
    });
  });
}

// ============================================================================
// Cookie Parsing & Unified Request User Resolution
// ============================================================================

export function parseCookieHeader(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return undefined;
}

export async function resolveUserFromHeadersAndToken(
  headers: HeaderReader | undefined,
  token: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthUser | null> {
  const mode = resolveAuthMode(env);
  if (mode === 'none') {
    return getLocalWorkspaceUser({ authenticated: false });
  }
  if (mode === 'password') {
    return verifyPasswordSessionToken(token || '', env);
  }
  // In `accounts` mode, honor configured trusted reverse-proxy SSO header first (with JIT provisioning), then session cookie
  const proxyIdentity = resolveProxyHeaderIdentity(headers, env);
  if (proxyIdentity) {
    return ensureProxyUserProvisioned(proxyIdentity, env);
  }
  if (!token) return null;
  return getAccountSessionUserByToken(token, env);
}

export async function resolveUserFromSessionToken(
  token: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthUser | null> {
  return resolveUserFromHeadersAndToken(undefined, token, env);
}

export async function resolveRequestUser(
  request: Request,
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthUser | null> {
  const mode = resolveAuthMode(env);
  if (mode === 'none') {
    return getLocalWorkspaceUser({ authenticated: false });
  }
  const token = parseCookieHeader(request.headers.get('cookie'), SESSION_COOKIE_NAME);
  return resolveUserFromHeadersAndToken(request.headers, token, env);
}
