import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, isNull } from 'drizzle-orm';
import {
  resolveAuthMode,
  type AuthUser,
  type PersonalAccessTokenScope,
  type PersonalAccessTokenSummary,
} from '@hidesign/shared';
import {
  buildAuthUser,
  DEFAULT_WORKSPACE_ID,
  normalizeRole,
  readLocalAuthStoreReadOnly,
} from './authStore';
import { sha256Token } from './crypto';
import { getPgDb } from './pgClient';
import * as schema from './schema';
import { resolveDataRoot } from './storage';

export const PAT_TOKEN_PREFIX = 'hd_pat_';
export const DEFAULT_MAX_PATS_PER_USER = 25;

function getMaxPatsPerUser(): number {
  const raw = Number(process.env.HIDESIGN_MAX_PATS_PER_USER);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_PATS_PER_USER;
}

interface StoredPersonalAccessTokenRecord extends PersonalAccessTokenSummary {
  tokenHash: string;
}

interface LocalPatStore {
  tokens: StoredPersonalAccessTokenRecord[];
}

const PATS_FILE = () => path.join(resolveDataRoot(), 'pats.json');

let patsLockChain: Promise<unknown> = Promise.resolve();
function withPatsLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = patsLockChain.then(fn, fn);
  patsLockChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function readLocalPatsStore(): Promise<LocalPatStore> {
  try {
    const raw = await fs.readFile(PATS_FILE(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalPatStore>;
    return {
      tokens: Array.isArray(parsed.tokens) ? parsed.tokens : [],
    };
  } catch {
    return { tokens: [] };
  }
}

async function writeLocalPatsStore(store: LocalPatStore): Promise<void> {
  const filePath = PATS_FILE();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.rename(tmpPath, filePath);
  await fs.chmod(filePath, 0o600).catch(() => {});
}

function normalizePatScopes(rawScopes?: unknown): PersonalAccessTokenScope[] {
  if (!Array.isArray(rawScopes)) return ['read'];
  const set = new Set<PersonalAccessTokenScope>();
  set.add('read');
  for (const s of rawScopes) {
    if (s === 'write') set.add('write');
  }
  return Array.from(set);
}

function toPatSummary(rec: {
  id: string;
  name: string;
  tokenPrefix: string;
  userId: string;
  workspaceId: string;
  scopes: PersonalAccessTokenScope[];
  lastUsedAt: string | Date | null | undefined;
  expiresAt: string | Date | null | undefined;
  revokedAt: string | Date | null | undefined;
  createdAt: string | Date;
}): PersonalAccessTokenSummary {
  const toIso = (val: string | Date | null | undefined): string | null => {
    if (!val) return null;
    return val instanceof Date ? val.toISOString() : String(val);
  };
  return {
    id: rec.id,
    name: rec.name,
    tokenPrefix: rec.tokenPrefix,
    userId: rec.userId,
    workspaceId: rec.workspaceId,
    scopes: normalizePatScopes(rec.scopes),
    lastUsedAt: toIso(rec.lastUsedAt),
    expiresAt: toIso(rec.expiresAt),
    revokedAt: toIso(rec.revokedAt),
    createdAt: toIso(rec.createdAt) || new Date().toISOString(),
  };
}

export interface CreatePersonalAccessTokenInput {
  userId: string;
  workspaceId?: string;
  name: string;
  scopes?: PersonalAccessTokenScope[];
  /** Optional validity window in days (null / <=0 means never expires). */
  expiresInDays?: number | null;
}

export async function createPersonalAccessToken(
  input: CreatePersonalAccessTokenInput
): Promise<{ token: string; summary: PersonalAccessTokenSummary }> {
  const userId = (input.userId || '').trim();
  if (!userId) {
    throw new Error('缺少创建个人访问令牌的用户身份');
  }
  const workspaceId = (input.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const cleanName = (input.name || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 64);
  if (!cleanName) {
    throw new Error('请填写个人访问令牌名称');
  }

  const scopes = normalizePatScopes(input.scopes);
  const now = new Date();
  const nowIso = now.toISOString();
  let expiresAt: Date | null = null;
  if (
    typeof input.expiresInDays === 'number' &&
    Number.isFinite(input.expiresInDays) &&
    input.expiresInDays > 0
  ) {
    const clampedDays = Math.min(3650, Math.max(1, Math.round(input.expiresInDays)));
    expiresAt = new Date(now.getTime() + clampedDays * 24 * 60 * 60 * 1000);
  }

  const rawToken = `${PAT_TOKEN_PREFIX}${crypto.randomBytes(28).toString('base64url')}`;
  const tokenHash = sha256Token(rawToken);
  const tokenPrefix = `${rawToken.slice(0, 14)}...`;
  const id = `pat-${crypto.randomBytes(6).toString('hex')}`;
  const maxPats = getMaxPatsPerUser();

  const pgDb = getPgDb();
  if (pgDb) {
    const activeRows = await pgDb
      .select({ id: schema.personalAccessTokens.id })
      .from(schema.personalAccessTokens)
      .where(
        and(
          eq(schema.personalAccessTokens.userId, userId),
          eq(schema.personalAccessTokens.workspaceId, workspaceId),
          isNull(schema.personalAccessTokens.revokedAt)
        )
      );
    if (activeRows.length >= maxPats) {
      throw new Error(`当前空间最多保留 ${maxPats} 个有效个人访问令牌`);
    }

    await pgDb.insert(schema.personalAccessTokens).values({
      id,
      tokenHash,
      tokenPrefix,
      name: cleanName,
      userId,
      workspaceId,
      scopesJson: scopes,
      lastUsedAt: null,
      expiresAt,
      revokedAt: null,
      createdAt: now,
    });

    return {
      token: rawToken,
      summary: toPatSummary({
        id,
        name: cleanName,
        tokenPrefix,
        userId,
        workspaceId,
        scopes,
        lastUsedAt: null,
        expiresAt,
        revokedAt: null,
        createdAt: now,
      }),
    };
  }

  const summary = await withPatsLock(async () => {
    const store = await readLocalPatsStore();
    const activeCount = store.tokens.filter(
      (t) => t.userId === userId && t.workspaceId === workspaceId && !t.revokedAt
    ).length;
    if (activeCount >= maxPats) {
      throw new Error(`当前空间最多保留 ${maxPats} 个有效个人访问令牌`);
    }
    const stored: StoredPersonalAccessTokenRecord = {
      id,
      tokenHash,
      tokenPrefix,
      name: cleanName,
      userId,
      workspaceId,
      scopes,
      lastUsedAt: null,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      revokedAt: null,
      createdAt: nowIso,
    };
    store.tokens.unshift(stored);
    await writeLocalPatsStore(store);
    return toPatSummary(stored);
  });

  return { token: rawToken, summary };
}

export async function listPersonalAccessTokens(
  userId: string,
  workspaceId?: string
): Promise<PersonalAccessTokenSummary[]> {
  const uid = (userId || '').trim();
  if (!uid) return [];
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;

  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select()
      .from(schema.personalAccessTokens)
      .where(
        and(
          eq(schema.personalAccessTokens.userId, uid),
          eq(schema.personalAccessTokens.workspaceId, ws)
        )
      )
      .orderBy(desc(schema.personalAccessTokens.createdAt));
    return rows.map((r) =>
      toPatSummary({
        id: r.id,
        name: r.name,
        tokenPrefix: r.tokenPrefix,
        userId: r.userId,
        workspaceId: r.workspaceId,
        scopes: normalizePatScopes(r.scopesJson),
        lastUsedAt: r.lastUsedAt,
        expiresAt: r.expiresAt,
        revokedAt: r.revokedAt,
        createdAt: r.createdAt,
      })
    );
  }

  const store = await readLocalPatsStore();
  return store.tokens
    .filter((t) => t.userId === uid && (t.workspaceId || DEFAULT_WORKSPACE_ID) === ws)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((t) => toPatSummary(t));
}

export async function revokePersonalAccessToken(
  patId: string,
  userId: string,
  workspaceId?: string
): Promise<boolean> {
  const id = (patId || '').trim();
  const uid = (userId || '').trim();
  if (!id || !uid) return false;
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const now = new Date();
  const nowIso = now.toISOString();

  const pgDb = getPgDb();
  if (pgDb) {
    const updated = await pgDb
      .update(schema.personalAccessTokens)
      .set({ revokedAt: now })
      .where(
        and(
          eq(schema.personalAccessTokens.id, id),
          eq(schema.personalAccessTokens.userId, uid),
          eq(schema.personalAccessTokens.workspaceId, ws),
          isNull(schema.personalAccessTokens.revokedAt)
        )
      )
      .returning({ id: schema.personalAccessTokens.id });
    return updated.length > 0;
  }

  let changed = false;
  await withPatsLock(async () => {
    const store = await readLocalPatsStore();
    for (const item of store.tokens) {
      if (
        item.id === id &&
        item.userId === uid &&
        (item.workspaceId || DEFAULT_WORKSPACE_ID) === ws &&
        !item.revokedAt
      ) {
        item.revokedAt = nowIso;
        changed = true;
      }
    }
    if (changed) {
      await writeLocalPatsStore(store);
    }
  });
  return changed;
}

export async function deletePersonalAccessTokensByWorkspace(workspaceId: string): Promise<number> {
  const ws = (workspaceId || '').trim();
  if (!ws) return 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.personalAccessTokens)
      .where(eq(schema.personalAccessTokens.workspaceId, ws))
      .returning({ id: schema.personalAccessTokens.id });
    return deleted.length;
  }

  let count = 0;
  await withPatsLock(async () => {
    const store = await readLocalPatsStore();
    const before = store.tokens.length;
    store.tokens = store.tokens.filter((t) => (t.workspaceId || DEFAULT_WORKSPACE_ID) !== ws);
    count = before - store.tokens.length;
    if (count > 0) {
      await writeLocalPatsStore(store);
    }
  });
  return count;
}

export async function deletePersonalAccessTokensByUser(userId: string): Promise<number> {
  const uid = (userId || '').trim();
  if (!uid) return 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.personalAccessTokens)
      .where(eq(schema.personalAccessTokens.userId, uid))
      .returning({ id: schema.personalAccessTokens.id });
    return deleted.length;
  }

  let count = 0;
  await withPatsLock(async () => {
    const store = await readLocalPatsStore();
    const before = store.tokens.length;
    store.tokens = store.tokens.filter((t) => t.userId !== uid);
    count = before - store.tokens.length;
    if (count > 0) {
      await writeLocalPatsStore(store);
    }
  });
  return count;
}

export interface AuthenticatedPatResult {
  user: AuthUser;
  pat: PersonalAccessTokenSummary;
  scopes: PersonalAccessTokenScope[];
}

export function extractPatFromRequestHeaders(
  headers: Pick<Headers, 'get'>
): string | null {
  const directHeader = headers.get('x-hidesign-pat')?.trim();
  if (directHeader && directHeader.startsWith(PAT_TOKEN_PREFIX)) {
    return directHeader;
  }
  const authHeader = headers.get('authorization')?.trim();
  if (authHeader) {
    const m = /^Bearer\s+(\S+)$/i.exec(authHeader);
    if (m?.[1] && m[1].startsWith(PAT_TOKEN_PREFIX)) {
      return m[1];
    }
  }
  return null;
}

export async function authenticatePersonalAccessToken(
  rawToken: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): Promise<AuthenticatedPatResult | null> {
  const token = (rawToken || '').trim();
  if (!token.startsWith(PAT_TOKEN_PREFIX) || token.length < PAT_TOKEN_PREFIX.length + 16) {
    return null;
  }
  const tokenHash = sha256Token(token);
  const now = new Date();
  const nowMs = now.getTime();

  let patSummary: PersonalAccessTokenSummary | null = null;
  const pgDb = getPgDb();

  if (pgDb) {
    const [row] = await pgDb
      .select()
      .from(schema.personalAccessTokens)
      .where(eq(schema.personalAccessTokens.tokenHash, tokenHash))
      .limit(1);
    if (!row || row.revokedAt) return null;
    if (row.expiresAt && row.expiresAt.getTime() <= nowMs) return null;
    patSummary = toPatSummary({
      id: row.id,
      name: row.name,
      tokenPrefix: row.tokenPrefix,
      userId: row.userId,
      workspaceId: row.workspaceId,
      scopes: normalizePatScopes(row.scopesJson),
      lastUsedAt: now,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      createdAt: row.createdAt,
    });
    void pgDb
      .update(schema.personalAccessTokens)
      .set({ lastUsedAt: now })
      .where(eq(schema.personalAccessTokens.id, row.id))
      .catch(() => {});
  } else {
    const store = await readLocalPatsStore();
    const matched = store.tokens.find((t) => t.tokenHash === tokenHash);
    if (!matched || matched.revokedAt) return null;
    if (matched.expiresAt && Date.parse(matched.expiresAt) <= nowMs) return null;
    patSummary = toPatSummary({
      ...matched,
      lastUsedAt: now.toISOString(),
    });
    void withPatsLock(async () => {
      const latest = await readLocalPatsStore();
      const rec = latest.tokens.find((t) => t.id === matched.id);
      if (rec) {
        rec.lastUsedAt = now.toISOString();
        await writeLocalPatsStore(latest);
      }
    }).catch(() => {});
  }

  const mode = resolveAuthMode(env);
  if (mode === 'none' || mode === 'password') {
    const localUser = buildAuthUser({
      id: patSummary.userId || 'self-hosted-owner',
      email: 'studio@hidesign.local',
      name: mode === 'password' ? '已解锁工作区' : '本地工作室',
      workspaceId: patSummary.workspaceId || DEFAULT_WORKSPACE_ID,
      workspaceName: 'HiDesign 本地空间',
      role: 'owner',
      workspaceOwnerUserId: patSummary.userId || 'self-hosted-owner',
      isGuest: false,
      authSource: mode === 'password' ? 'password' : 'local',
    });
    return {
      user: localUser,
      pat: patSummary,
      scopes: patSummary.scopes,
    };
  }

  // In `accounts` mode, verify the token's user and workspace membership are still active
  if (pgDb) {
    const [userRow] = await pgDb
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, patSummary.userId))
      .limit(1);
    if (!userRow) return null;
    const [wsRow] = await pgDb
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, patSummary.workspaceId))
      .limit(1);
    if (!wsRow) return null;
    const [memRow] = await pgDb
      .select()
      .from(schema.workspaceMembers)
      .where(
        and(
          eq(schema.workspaceMembers.workspaceId, patSummary.workspaceId),
          eq(schema.workspaceMembers.userId, patSummary.userId)
        )
      )
      .limit(1);
    if (!memRow) return null;

    const user = buildAuthUser({
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      avatarUrl: userRow.avatarUrl ?? undefined,
      workspaceId: wsRow.id,
      workspaceName: wsRow.name,
      role: normalizeRole(memRow.role),
      workspaceOwnerUserId: wsRow.ownerUserId ?? undefined,
      isGuest: false,
      authSource: 'session',
    });
    return { user, pat: patSummary, scopes: patSummary.scopes };
  }

  const { store: authStore } = await readLocalAuthStoreReadOnly();
  const userRec = authStore.users.find((u) => u.id === patSummary!.userId);
  const wsRec = authStore.workspaces.find((w) => w.id === patSummary!.workspaceId);
  const memRec = authStore.memberships.find(
    (m) => m.workspaceId === patSummary!.workspaceId && m.userId === patSummary!.userId
  );
  if (!userRec || !wsRec || !memRec) return null;

  const user = buildAuthUser({
    id: userRec.id,
    email: userRec.email,
    name: userRec.name,
    avatarUrl: userRec.avatarUrl,
    workspaceId: wsRec.id,
    workspaceName: wsRec.name,
    role: normalizeRole(memRec.role),
    workspaceOwnerUserId: wsRec.ownerUserId,
    isGuest: false,
    authSource: 'session',
  });
  return { user, pat: patSummary, scopes: patSummary.scopes };
}
