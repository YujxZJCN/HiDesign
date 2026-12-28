import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import type { DesignSystemSubscriptionRecord } from '@hidesign/shared';
import { getPgDb } from './pgClient';
import * as schema from './schema';
import { resolveDataRoot } from './storage';

const DEFAULT_WORKSPACE_ID = 'ws-demo';

const SUBSCRIPTIONS_FILE = () =>
  path.join(resolveDataRoot(), 'design-system-subscriptions.json');

interface LocalSubscriptionsStore {
  subscriptions: DesignSystemSubscriptionRecord[];
}

function resolveRecordWorkspaceId(raw: string | undefined): string {
  return (raw || DEFAULT_WORKSPACE_ID).trim() || DEFAULT_WORKSPACE_ID;
}

let writeQueue: Promise<unknown> = Promise.resolve();
function withSubscriptionsLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => undefined);
  return next;
}

async function readLocalStore(): Promise<LocalSubscriptionsStore> {
  const filePath = SUBSCRIPTIONS_FILE();
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalSubscriptionsStore>;
    if (Array.isArray(parsed.subscriptions)) {
      return {
        subscriptions: parsed.subscriptions
          .filter((s): s is DesignSystemSubscriptionRecord => Boolean(s && typeof s === 'object'))
          .map((s) => ({
            ...s,
            workspaceId: resolveRecordWorkspaceId(s.workspaceId),
          })),
      };
    }
  } catch {
    // file missing or corrupt -> empty store
  }
  return { subscriptions: [] };
}

async function writeLocalStore(store: LocalSubscriptionsStore): Promise<void> {
  const filePath = SUBSCRIPTIONS_FILE();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmpPath, filePath);
}

function normalizeStatus(raw: string | undefined): DesignSystemSubscriptionRecord['status'] {
  if (raw === 'synced' || raw === 'error') return raw;
  return 'idle';
}

function normalizeSyncedSlugs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(raw.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))
  );
}

function rowToRecord(
  row: typeof schema.designSystemSubscriptions.$inferSelect
): DesignSystemSubscriptionRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    url: row.url,
    ...(row.description ? { description: row.description } : {}),
    ...(row.categoryOverride ? { categoryOverride: row.categoryOverride } : {}),
    autoSync: Boolean(row.autoSync),
    status: normalizeStatus(row.status),
    ...(row.lastSyncedAt ? { lastSyncedAt: row.lastSyncedAt.toISOString() } : {}),
    ...(row.lastError ? { lastError: row.lastError } : {}),
    itemCount: Number.isFinite(row.itemCount) ? row.itemCount : 0,
    syncedSlugs: normalizeSyncedSlugs(row.syncedSlugsJson),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Dual-backend persistence for Workspace Design System Subscriptions:
 * PostgreSQL `design_system_subscriptions` when `DATABASE_URL` is configured,
 * atomic local JSON store `.hidesign-data/design-system-subscriptions.json` otherwise.
 */
export async function listDsSubscriptions(
  workspaceId: string
): Promise<DesignSystemSubscriptionRecord[]> {
  const ws = (workspaceId || '').trim();
  if (!ws || ws === '__public__') return [];

  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select()
      .from(schema.designSystemSubscriptions)
      .where(eq(schema.designSystemSubscriptions.workspaceId, ws))
      .orderBy(desc(schema.designSystemSubscriptions.updatedAt));
    return rows.map(rowToRecord);
  }

  const store = await readLocalStore();
  return store.subscriptions
    .filter((s) => s.workspaceId === ws)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getDsSubscription(
  id: string,
  workspaceId?: string
): Promise<DesignSystemSubscriptionRecord | null> {
  const cleanId = (id || '').trim();
  if (!cleanId) return null;

  const pgDb = getPgDb();
  if (pgDb) {
    const [row] = workspaceId
      ? await pgDb
          .select()
          .from(schema.designSystemSubscriptions)
          .where(
            and(
              eq(schema.designSystemSubscriptions.id, cleanId),
              eq(schema.designSystemSubscriptions.workspaceId, workspaceId)
            )
          )
          .limit(1)
      : await pgDb
          .select()
          .from(schema.designSystemSubscriptions)
          .where(eq(schema.designSystemSubscriptions.id, cleanId))
          .limit(1);
    return row ? rowToRecord(row) : null;
  }

  const store = await readLocalStore();
  const found = store.subscriptions.find(
    (s) => s.id === cleanId && (!workspaceId || s.workspaceId === workspaceId)
  );
  return found || null;
}

export async function upsertDsSubscription(
  record: DesignSystemSubscriptionRecord
): Promise<DesignSystemSubscriptionRecord> {
  const ws = (record.workspaceId || 'ws-demo').trim() || 'ws-demo';
  const normalized: DesignSystemSubscriptionRecord = {
    ...record,
    workspaceId: ws,
    syncedSlugs: normalizeSyncedSlugs(record.syncedSlugs),
    itemCount: Number.isFinite(record.itemCount) ? Math.max(0, Math.round(record.itemCount)) : 0,
    updatedAt: record.updatedAt || new Date().toISOString(),
    createdAt: record.createdAt || new Date().toISOString(),
  };
  if (typeof normalized.description === 'string' && normalized.description.trim()) {
    normalized.description = normalized.description.trim();
  } else {
    delete normalized.description;
  }
  if (typeof normalized.categoryOverride === 'string' && normalized.categoryOverride.trim()) {
    normalized.categoryOverride = normalized.categoryOverride.trim();
  } else {
    delete normalized.categoryOverride;
  }
  if (!normalized.lastSyncedAt) {
    delete normalized.lastSyncedAt;
  }
  if (!normalized.lastError) {
    delete normalized.lastError;
  }

  const pgDb = getPgDb();
  if (pgDb) {
    const saved = await pgDb
      .insert(schema.designSystemSubscriptions)
      .values({
        id: normalized.id,
        workspaceId: normalized.workspaceId,
        name: normalized.name,
        url: normalized.url,
        description: normalized.description ?? null,
        categoryOverride: normalized.categoryOverride ?? null,
        autoSync: Boolean(normalized.autoSync),
        status: normalized.status,
        lastSyncedAt: normalized.lastSyncedAt ? new Date(normalized.lastSyncedAt) : null,
        lastError: normalized.lastError ?? null,
        itemCount: normalized.itemCount,
        syncedSlugsJson: normalized.syncedSlugs,
        createdAt: new Date(normalized.createdAt),
        updatedAt: new Date(normalized.updatedAt),
      })
      .onConflictDoUpdate({
        target: schema.designSystemSubscriptions.id,
        set: {
          name: normalized.name,
          url: normalized.url,
          description: normalized.description ?? null,
          categoryOverride: normalized.categoryOverride ?? null,
          autoSync: Boolean(normalized.autoSync),
          status: normalized.status,
          lastSyncedAt: normalized.lastSyncedAt ? new Date(normalized.lastSyncedAt) : null,
          lastError: normalized.lastError ?? null,
          itemCount: normalized.itemCount,
          syncedSlugsJson: normalized.syncedSlugs,
          updatedAt: new Date(normalized.updatedAt),
        },
        where: eq(schema.designSystemSubscriptions.workspaceId, normalized.workspaceId),
      })
      .returning({ id: schema.designSystemSubscriptions.id });
    if (saved.length === 0) {
      throw new Error('Forbidden: design system subscription belongs to another workspace');
    }
    return normalized;
  }

  return withSubscriptionsLock(async () => {
    const store = await readLocalStore();
    const idx = store.subscriptions.findIndex((s) => s.id === normalized.id);
    if (idx >= 0) {
      if (store.subscriptions[idx].workspaceId !== normalized.workspaceId) {
        throw new Error('Forbidden: design system subscription belongs to another workspace');
      }
      store.subscriptions[idx] = normalized;
    } else {
      store.subscriptions.unshift(normalized);
    }
    await writeLocalStore(store);
    return normalized;
  });
}

export async function deleteDsSubscription(
  id: string,
  workspaceId: string
): Promise<DesignSystemSubscriptionRecord | null> {
  const cleanId = (id || '').trim();
  const ws = (workspaceId || '').trim();
  if (!cleanId || !ws) return null;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.designSystemSubscriptions)
      .where(
        and(
          eq(schema.designSystemSubscriptions.id, cleanId),
          eq(schema.designSystemSubscriptions.workspaceId, ws)
        )
      )
      .returning();
    return deleted[0] ? rowToRecord(deleted[0]) : null;
  }

  return withSubscriptionsLock(async () => {
    const store = await readLocalStore();
    const idx = store.subscriptions.findIndex((s) => s.id === cleanId && s.workspaceId === ws);
    if (idx < 0) return null;
    const [removed] = store.subscriptions.splice(idx, 1);
    await writeLocalStore(store);
    return removed;
  });
}

export async function deleteDsSubscriptionsByWorkspace(workspaceId: string): Promise<number> {
  const ws = (workspaceId || '').trim();
  if (!ws) return 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.designSystemSubscriptions)
      .where(eq(schema.designSystemSubscriptions.workspaceId, ws))
      .returning({ id: schema.designSystemSubscriptions.id });
    return deleted.length;
  }

  return withSubscriptionsLock(async () => {
    const store = await readLocalStore();
    const before = store.subscriptions.length;
    store.subscriptions = store.subscriptions.filter((s) => s.workspaceId !== ws);
    const removed = before - store.subscriptions.length;
    if (removed > 0) {
      await writeLocalStore(store);
    }
    return removed;
  });
}
