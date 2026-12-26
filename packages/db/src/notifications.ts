import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type {
  NotificationRecord,
  NotificationStructuredMeta,
  NotificationType,
} from '@hidesign/shared';
import { readLocalAuthStoreReadOnly } from './authStore';
import { getPgDb } from './pgClient';
import * as schema from './schema';
import { resolveDataRoot } from './storage';

const NOTIFICATIONS_FILE = () => path.join(resolveDataRoot(), 'notifications.json');
const MAX_NOTIFICATIONS_PER_USER = 100;

interface LocalNotificationsStore {
  notifications: NotificationRecord[];
}

interface CachedLocalNotificationsStore {
  filePath: string;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  notifications: NotificationRecord[];
  byUserId: Map<string, NotificationRecord[]>;
  unreadCountByUser: Map<string, number>;
}

let cachedNotifStore: CachedLocalNotificationsStore | null = null;

function buildNotificationIndexes(notifications: NotificationRecord[]): {
  byUserId: Map<string, NotificationRecord[]>;
  unreadCountByUser: Map<string, number>;
} {
  const byUserId = new Map<string, NotificationRecord[]>();
  const unreadCountByUser = new Map<string, number>();
  for (let i = 0; i < notifications.length; i += 1) {
    const n = notifications[i];
    let list = byUserId.get(n.userId);
    if (!list) {
      list = [];
      byUserId.set(n.userId, list);
    }
    list.push(n);
    if (!n.readAt) {
      unreadCountByUser.set(n.userId, (unreadCountByUser.get(n.userId) || 0) + 1);
    }
  }
  return { byUserId, unreadCountByUser };
}

let notifWriteChain: Promise<unknown> = Promise.resolve();
function withNotifLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = notifWriteChain.then(fn, fn);
  notifWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function readLocalNotificationsCached(): Promise<CachedLocalNotificationsStore | null> {
  const filePath = NOTIFICATIONS_FILE();
  try {
    const st = await fs.stat(filePath);
    if (
      cachedNotifStore &&
      cachedNotifStore.filePath === filePath &&
      cachedNotifStore.ino === st.ino &&
      cachedNotifStore.size === st.size &&
      cachedNotifStore.mtimeMs === st.mtimeMs &&
      cachedNotifStore.ctimeMs === st.ctimeMs
    ) {
      return cachedNotifStore;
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
    const parsed = JSON.parse(raw) as Partial<LocalNotificationsStore>;
    const notifications = Array.isArray(parsed.notifications) ? parsed.notifications : [];
    const { byUserId, unreadCountByUser } = buildNotificationIndexes(notifications);
    cachedNotifStore = {
      filePath,
      ino: fhStat.ino,
      size: fhStat.size,
      mtimeMs: fhStat.mtimeMs,
      ctimeMs: fhStat.ctimeMs,
      notifications,
      byUserId,
      unreadCountByUser,
    };
    return cachedNotifStore;
  } catch {
    if (cachedNotifStore?.filePath === filePath) {
      cachedNotifStore = null;
    }
    return null;
  }
}

async function readLocalNotificationsRaw(): Promise<LocalNotificationsStore> {
  const cached = await readLocalNotificationsCached();
  return {
    notifications: cached ? cached.notifications.map((n) => ({ ...n })) : [],
  };
}

async function writeLocalNotificationsAtomic(store: LocalNotificationsStore): Promise<void> {
  const filePath = NOTIFICATIONS_FILE();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  let tmpStat: Awaited<ReturnType<typeof fs.stat>> | null = null;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(store), { encoding: 'utf8', mode: 0o600 });
    tmpStat = await fs.stat(tmpPath).catch(() => null);
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  try {
    const st = await fs.stat(filePath);
    if (tmpStat && st.ino === tmpStat.ino && st.size === tmpStat.size) {
      const snapshot = store.notifications.map((n) => ({ ...n }));
      const { byUserId, unreadCountByUser } = buildNotificationIndexes(snapshot);
      cachedNotifStore = {
        filePath,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        notifications: snapshot,
        byUserId,
        unreadCountByUser,
      };
    } else if (cachedNotifStore?.filePath === filePath) {
      cachedNotifStore = null;
    }
  } catch {
    if (cachedNotifStore?.filePath === filePath) {
      cachedNotifStore = null;
    }
  }
}

export interface CreateNotificationInput {
  userId: string;
  workspaceId: string;
  workspaceName?: string;
  type: NotificationType;
  title: string;
  body: string;
  actorUserId?: string;
  actorName: string;
  projectId?: string;
  projectName?: string;
  screenFilePath?: string;
  commentId?: string;
  meta?: NotificationStructuredMeta;
}

export async function createNotifications(
  items: CreateNotificationInput[]
): Promise<NotificationRecord[]> {
  if (!Array.isArray(items) || items.length === 0) return [];
  const now = new Date();
  const nowIso = now.toISOString();

  const records: NotificationRecord[] = items.map((item) => ({
    id: `ntf-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    userId: item.userId,
    workspaceId: item.workspaceId,
    ...(item.workspaceName ? { workspaceName: item.workspaceName } : {}),
    type: item.type,
    title: item.title.slice(0, 160),
    body: item.body.slice(0, 600),
    ...(item.actorUserId ? { actorUserId: item.actorUserId } : {}),
    actorName: (item.actorName || '成员').slice(0, 80),
    ...(item.projectId ? { projectId: item.projectId } : {}),
    ...(item.projectName ? { projectName: item.projectName.slice(0, 120) } : {}),
    ...(item.screenFilePath ? { screenFilePath: item.screenFilePath.slice(0, 120) } : {}),
    ...(item.commentId ? { commentId: item.commentId.slice(0, 120) } : {}),
    ...(item.meta ? { meta: item.meta } : {}),
    readAt: null,
    createdAt: nowIso,
  }));

  const pgDb = getPgDb();
  if (pgDb) {
    await pgDb.insert(schema.notifications).values(
      records.map((r) => ({
        id: r.id,
        userId: r.userId,
        workspaceId: r.workspaceId,
        type: r.type,
        title: r.title,
        body: r.body,
        actorUserId: r.actorUserId ?? null,
        actorName: r.actorName,
        projectId: r.projectId ?? null,
        projectName: r.projectName ?? null,
        screenFilePath: r.screenFilePath ?? null,
        commentId: r.commentId ?? null,
        metaJson: r.meta ?? null,
        readAt: null,
        createdAt: now,
      }))
    );
    // Keep at most MAX_NOTIFICATIONS_PER_USER per user in PostgreSQL (parity with local JSON store)
    const affectedUserIds = Array.from(new Set(records.map((r) => r.userId)));
    await Promise.all(
      affectedUserIds.map((uid) =>
        pgDb.execute(sql`
          DELETE FROM notifications
          WHERE user_id = ${uid}
            AND id NOT IN (
              SELECT id FROM notifications
              WHERE user_id = ${uid}
              ORDER BY created_at DESC, id DESC
              LIMIT ${MAX_NOTIFICATIONS_PER_USER}
            )
        `)
      )
    );
    return records;
  }

  await withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    const combined = [...records, ...store.notifications];
    // Keep at most MAX_NOTIFICATIONS_PER_USER per user to bound file growth
    const countsByUser = new Map<string, number>();
    const pruned: NotificationRecord[] = [];
    for (const n of combined) {
      const curr = countsByUser.get(n.userId) || 0;
      if (curr >= MAX_NOTIFICATIONS_PER_USER) continue;
      countsByUser.set(n.userId, curr + 1);
      pruned.push(n);
    }
    store.notifications = pruned;
    await writeLocalNotificationsAtomic(store);
  });

  return records;
}

export async function listUserNotifications(
  userId: string,
  opts?: { workspaceId?: string; limit?: number }
): Promise<{ notifications: NotificationRecord[]; unreadCount: number }> {
  const uid = (userId || '').trim();
  if (!uid) return { notifications: [], unreadCount: 0 };
  const limit = Math.max(1, Math.min(100, opts?.limit ?? 50));

  const pgDb = getPgDb();
  if (pgDb) {
    const whereClause = opts?.workspaceId
      ? and(
          eq(schema.notifications.userId, uid),
          eq(schema.notifications.workspaceId, opts.workspaceId)
        )
      : eq(schema.notifications.userId, uid);

    const unreadWhere = opts?.workspaceId
      ? and(
          eq(schema.notifications.userId, uid),
          eq(schema.notifications.workspaceId, opts.workspaceId),
          isNull(schema.notifications.readAt)
        )
      : and(eq(schema.notifications.userId, uid), isNull(schema.notifications.readAt));

    const [rows, unreadCountRows] = await Promise.all([
      pgDb
        .select()
        .from(schema.notifications)
        .where(whereClause)
        .orderBy(desc(schema.notifications.createdAt))
        .limit(limit),
      pgDb
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.notifications)
        .where(unreadWhere),
    ]);

    const wsIds = Array.from(new Set(rows.map((r) => r.workspaceId)));
    const wsRows =
      wsIds.length > 0
        ? await pgDb.select().from(schema.workspaces).where(inArray(schema.workspaces.id, wsIds))
        : [];
    const wsNameMap = new Map(wsRows.map((w) => [w.id, w.name]));

    const list: NotificationRecord[] = rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      workspaceId: r.workspaceId,
      workspaceName: wsNameMap.get(r.workspaceId),
      type: r.type as NotificationType,
      title: r.title,
      body: r.body,
      ...(r.actorUserId ? { actorUserId: r.actorUserId } : {}),
      actorName: r.actorName,
      ...(r.projectId ? { projectId: r.projectId } : {}),
      ...(r.projectName ? { projectName: r.projectName } : {}),
      ...(r.screenFilePath ? { screenFilePath: r.screenFilePath } : {}),
      ...(r.commentId ? { commentId: r.commentId } : {}),
      ...(r.metaJson && typeof r.metaJson === 'object'
        ? { meta: r.metaJson as NotificationStructuredMeta }
        : {}),
      readAt: r.readAt ? r.readAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    }));
    const unreadCount = Number(unreadCountRows[0]?.count ?? 0);
    return { notifications: list, unreadCount };
  }

  const [cached, authSnap] = await Promise.all([
    readLocalNotificationsCached(),
    readLocalAuthStoreReadOnly().catch(() => null),
  ]);
  const userNotifs = cached?.byUserId.get(uid) || [];
  const filtered = (
    opts?.workspaceId
      ? userNotifs.filter((n) => n.workspaceId === opts.workspaceId)
      : [...userNotifs]
  ).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const unreadCount = opts?.workspaceId
    ? filtered.filter((n) => !n.readAt).length
    : (cached?.unreadCountByUser.get(uid) ?? 0);
  const wsById = authSnap?.indexes.workspacesById;
  return {
    notifications: filtered.slice(0, limit).map((n) => {
      const latestWsName = wsById?.get(n.workspaceId)?.name;
      return latestWsName && latestWsName !== n.workspaceName
        ? { ...n, workspaceName: latestWsName }
        : n;
    }),
    unreadCount,
  };
}

/**
 * Fast unread badge count lookup without fetching/sorting full notification rows
 * or reading workspace metadata.
 */
export async function getUserUnreadNotificationCount(
  userId: string,
  workspaceId?: string
): Promise<number> {
  const uid = (userId || '').trim();
  if (!uid) return 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const whereClause = workspaceId
      ? and(
          eq(schema.notifications.userId, uid),
          eq(schema.notifications.workspaceId, workspaceId),
          isNull(schema.notifications.readAt)
        )
      : and(eq(schema.notifications.userId, uid), isNull(schema.notifications.readAt));
    const rows = await pgDb
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.notifications)
      .where(whereClause);
    return Number(rows[0]?.count ?? 0);
  }

  const cached = await readLocalNotificationsCached();
  if (!cached) return 0;
  if (!workspaceId) {
    return cached.unreadCountByUser.get(uid) ?? 0;
  }
  const userNotifs = cached.byUserId.get(uid);
  if (!userNotifs) return 0;
  let count = 0;
  for (let i = 0; i < userNotifs.length; i += 1) {
    const n = userNotifs[i];
    if (n.workspaceId === workspaceId && !n.readAt) count += 1;
  }
  return count;
}

export async function markNotificationRead(
  userId: string,
  notificationId: string,
  read = true
): Promise<boolean> {
  const uid = (userId || '').trim();
  const nid = (notificationId || '').trim();
  if (!uid || !nid) return false;
  const now = new Date();
  const nowIso = now.toISOString();

  const pgDb = getPgDb();
  if (pgDb) {
    const updated = await pgDb
      .update(schema.notifications)
      .set({ readAt: read ? now : null })
      .where(and(eq(schema.notifications.id, nid), eq(schema.notifications.userId, uid)))
      .returning({ id: schema.notifications.id });
    return updated.length > 0;
  }

  return withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    const target = store.notifications.find((n) => n.id === nid && n.userId === uid);
    if (!target) return false;
    target.readAt = read ? nowIso : null;
    await writeLocalNotificationsAtomic(store);
    return true;
  });
}

export async function markAllNotificationsRead(
  userId: string,
  workspaceId?: string
): Promise<number> {
  const uid = (userId || '').trim();
  if (!uid) return 0;
  const now = new Date();
  const nowIso = now.toISOString();

  const pgDb = getPgDb();
  if (pgDb) {
    const whereClause = workspaceId
      ? and(
          eq(schema.notifications.userId, uid),
          eq(schema.notifications.workspaceId, workspaceId),
          isNull(schema.notifications.readAt)
        )
      : and(eq(schema.notifications.userId, uid), isNull(schema.notifications.readAt));
    const updated = await pgDb
      .update(schema.notifications)
      .set({ readAt: now })
      .where(whereClause)
      .returning({ id: schema.notifications.id });
    return updated.length;
  }

  return withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    let count = 0;
    for (const n of store.notifications) {
      if (n.userId !== uid) continue;
      if (workspaceId && n.workspaceId !== workspaceId) continue;
      if (!n.readAt) {
        n.readAt = nowIso;
        count += 1;
      }
    }
    if (count > 0) {
      await writeLocalNotificationsAtomic(store);
    }
    return count;
  });
}

export async function deleteUserNotification(
  userId: string,
  notificationId: string
): Promise<boolean> {
  const uid = (userId || '').trim();
  const nid = (notificationId || '').trim();
  if (!uid || !nid) return false;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.notifications)
      .where(and(eq(schema.notifications.id, nid), eq(schema.notifications.userId, uid)))
      .returning({ id: schema.notifications.id });
    return deleted.length > 0;
  }

  return withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    const before = store.notifications.length;
    store.notifications = store.notifications.filter((n) => !(n.id === nid && n.userId === uid));
    if (store.notifications.length === before) return false;
    await writeLocalNotificationsAtomic(store);
    return true;
  });
}

export async function clearReadUserNotifications(userId: string): Promise<number> {
  const uid = (userId || '').trim();
  if (!uid) return 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.notifications)
      .where(and(eq(schema.notifications.userId, uid), isNotNull(schema.notifications.readAt)))
      .returning({ id: schema.notifications.id });
    return deleted.length;
  }

  return withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    const before = store.notifications.length;
    store.notifications = store.notifications.filter((n) => !(n.userId === uid && Boolean(n.readAt)));
    const removed = before - store.notifications.length;
    if (removed > 0) {
      await writeLocalNotificationsAtomic(store);
    }
    return removed;
  });
}

export async function deleteWorkspaceNotifications(workspaceId: string): Promise<number> {
  const ws = (workspaceId || '').trim();
  if (!ws) return 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.notifications)
      .where(eq(schema.notifications.workspaceId, ws))
      .returning({ id: schema.notifications.id });
    return deleted.length;
  }

  return withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    const before = store.notifications.length;
    store.notifications = store.notifications.filter((n) => n.workspaceId !== ws);
    const removed = before - store.notifications.length;
    if (removed > 0) {
      await writeLocalNotificationsAtomic(store);
    }
    return removed;
  });
}

export async function deleteUserNotifications(userId: string): Promise<number> {
  const uid = (userId || '').trim();
  if (!uid) return 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.notifications)
      .where(eq(schema.notifications.userId, uid))
      .returning({ id: schema.notifications.id });
    return deleted.length;
  }

  return withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    const before = store.notifications.length;
    store.notifications = store.notifications.filter((n) => n.userId !== uid);
    const removed = before - store.notifications.length;
    if (removed > 0) {
      await writeLocalNotificationsAtomic(store);
    }
    return removed;
  });
}

export async function deleteUserWorkspaceNotifications(
  userId: string,
  workspaceId: string
): Promise<number> {
  const uid = (userId || '').trim();
  const ws = (workspaceId || '').trim();
  if (!uid || !ws) return 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.notifications)
      .where(
        and(eq(schema.notifications.userId, uid), eq(schema.notifications.workspaceId, ws))
      )
      .returning({ id: schema.notifications.id });
    return deleted.length;
  }

  return withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    const before = store.notifications.length;
    store.notifications = store.notifications.filter(
      (n) => !(n.userId === uid && n.workspaceId === ws)
    );
    const removed = before - store.notifications.length;
    if (removed > 0) {
      await writeLocalNotificationsAtomic(store);
    }
    return removed;
  });
}

export async function deleteProjectNotifications(
  projectId: string,
  workspaceId?: string
): Promise<{ removedCount: number; affectedUserIds: string[] }> {
  const pid = (projectId || '').trim();
  const ws = (workspaceId || '').trim();
  if (!pid) return { removedCount: 0, affectedUserIds: [] };

  const pgDb = getPgDb();
  if (pgDb) {
    const whereClause = ws
      ? and(eq(schema.notifications.projectId, pid), eq(schema.notifications.workspaceId, ws))
      : eq(schema.notifications.projectId, pid);
    const deleted = await pgDb
      .delete(schema.notifications)
      .where(whereClause)
      .returning({ userId: schema.notifications.userId });
    return {
      removedCount: deleted.length,
      affectedUserIds: Array.from(new Set(deleted.map((r) => r.userId))),
    };
  }

  return withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    const affected = new Set<string>();
    const kept: NotificationRecord[] = [];
    for (const n of store.notifications) {
      const matches = n.projectId === pid && (!ws || n.workspaceId === ws);
      if (matches) {
        affected.add(n.userId);
      } else {
        kept.push(n);
      }
    }
    const removedCount = store.notifications.length - kept.length;
    if (removedCount > 0) {
      store.notifications = kept;
      await writeLocalNotificationsAtomic(store);
    }
    return { removedCount, affectedUserIds: Array.from(affected) };
  });
}

export async function deleteCommentNotifications(
  commentId: string,
  projectId?: string
): Promise<{ removedCount: number; affectedUserIds: string[] }> {
  const cid = (commentId || '').trim();
  const pid = (projectId || '').trim();
  if (!cid) return { removedCount: 0, affectedUserIds: [] };

  const pgDb = getPgDb();
  if (pgDb) {
    const whereClause = pid
      ? and(eq(schema.notifications.commentId, cid), eq(schema.notifications.projectId, pid))
      : eq(schema.notifications.commentId, cid);
    const deleted = await pgDb
      .delete(schema.notifications)
      .where(whereClause)
      .returning({ userId: schema.notifications.userId });
    return {
      removedCount: deleted.length,
      affectedUserIds: Array.from(new Set(deleted.map((r) => r.userId))),
    };
  }

  return withNotifLock(async () => {
    const store = await readLocalNotificationsRaw();
    const affected = new Set<string>();
    const kept: NotificationRecord[] = [];
    for (const n of store.notifications) {
      const matches = n.commentId === cid && (!pid || n.projectId === pid);
      if (matches) {
        affected.add(n.userId);
      } else {
        kept.push(n);
      }
    }
    const removedCount = store.notifications.length - kept.length;
    if (removedCount > 0) {
      store.notifications = kept;
      await writeLocalNotificationsAtomic(store);
    }
    return { removedCount, affectedUserIds: Array.from(affected) };
  });
}
