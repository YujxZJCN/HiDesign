import fs from 'node:fs/promises';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { parseDailyRunLimit, type UsageSummaryRecord } from '@hidesign/shared';
import { getPgDb } from './pgClient';
import * as schema from './schema';
import { resolveDataRoot } from './storage';

const USAGE_FILE = () => path.join(resolveDataRoot(), 'usage.json');

let usageLock: Promise<unknown> = Promise.resolve();
function withUsageLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = usageLock.then(fn, fn);
  usageLock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function todayDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function sanitizeNonNegativeInt(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

export function getDailyRunQuotaLimit(): number | null {
  return parseDailyRunLimit(process.env.HIDESIGN_DAILY_RUN_LIMIT);
}

function buildUsageSummary(
  workspaceId: string,
  windowDate: string,
  agentRuns: number,
  estimatedTokens: number,
  dailyRunLimit: number | null
): UsageSummaryRecord {
  const safeRuns = sanitizeNonNegativeInt(agentRuns);
  const safeTokens = sanitizeNonNegativeInt(estimatedTokens);
  return {
    workspaceId,
    windowDate,
    agentRuns: safeRuns,
    estimatedTokens: safeTokens,
    dailyRunLimit,
    remainingRuns: dailyRunLimit === null ? null : Math.max(0, dailyRunLimit - safeRuns),
  };
}

type LocalUsageMap = Record<string, { runs: number; tokens: number }>;

async function readLocalUsage(): Promise<LocalUsageMap> {
  try {
    const raw = await fs.readFile(USAGE_FILE(), 'utf8');
    const parsed = JSON.parse(raw) as LocalUsageMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writeLocalUsage(data: LocalUsageMap): Promise<void> {
  const filePath = USAGE_FILE();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const nonce = Math.random().toString(36).slice(2, 8);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${nonce}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, filePath);
}

/**
 * Persistent daily workspace quota & token metering.
 * Uses PostgreSQL `workspace_usage` table when `DATABASE_URL` is configured,
 * and atomic `.hidesign-data/usage.json` locally so counts survive server restarts.
 */
export async function getPersistentWorkspaceUsage(workspaceId: string): Promise<UsageSummaryRecord> {
  const date = todayDate();
  const id = `${workspaceId}:${date}`;
  const limit = getDailyRunQuotaLimit();
  const pgDb = getPgDb();

  if (pgDb) {
    const [row] = await pgDb
      .select()
      .from(schema.workspaceUsage)
      .where(eq(schema.workspaceUsage.id, id))
      .limit(1);
    const runs = sanitizeNonNegativeInt(row?.agentRuns);
    const tokens = sanitizeNonNegativeInt(row?.estimatedTokens);
    return buildUsageSummary(workspaceId, date, runs, tokens, limit);
  }

  const map = await readLocalUsage();
  const entry = map[id];
  return buildUsageSummary(
    workspaceId,
    date,
    sanitizeNonNegativeInt(entry?.runs),
    sanitizeNonNegativeInt(entry?.tokens),
    limit
  );
}

export async function recordPersistentWorkspaceUsage(
  workspaceId: string,
  estimatedTokens = 0
): Promise<UsageSummaryRecord> {
  const date = todayDate();
  const id = `${workspaceId}:${date}`;
  const incTokens = sanitizeNonNegativeInt(estimatedTokens);
  const limit = getDailyRunQuotaLimit();
  const pgDb = getPgDb();

  if (pgDb) {
    const [row] = await pgDb
      .insert(schema.workspaceUsage)
      .values({
        id,
        workspaceId,
        windowDate: date,
        agentRuns: 1,
        estimatedTokens: incTokens,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: schema.workspaceUsage.id,
        set: {
          agentRuns: sql`${schema.workspaceUsage.agentRuns} + 1`,
          estimatedTokens: sql`${schema.workspaceUsage.estimatedTokens} + ${incTokens}`,
          updatedAt: new Date(),
        },
      })
      .returning();

    return buildUsageSummary(workspaceId, date, row.agentRuns, row.estimatedTokens, limit);
  }

  return withUsageLock(async () => {
    const map = await readLocalUsage();
    const prev = map[id];
    const cur = {
      runs: sanitizeNonNegativeInt(prev?.runs) + 1,
      tokens: sanitizeNonNegativeInt(prev?.tokens) + incTokens,
    };
    map[id] = cur;
    await writeLocalUsage(map);
    return buildUsageSummary(workspaceId, date, cur.runs, cur.tokens, limit);
  });
}

/**
 * Atomically checks and reserves 1 daily run credit at run start so concurrent stream requests
 * cannot bypass `HIDESIGN_DAILY_RUN_LIMIT` and aborted/stopped mid-stream runs cannot evade billing.
 */
export async function reservePersistentWorkspaceRunQuota(
  workspaceId: string,
  initialTokens = 0
): Promise<{ allowed: boolean; usage: UsageSummaryRecord }> {
  const date = todayDate();
  const id = `${workspaceId}:${date}`;
  const incTokens = sanitizeNonNegativeInt(initialTokens);
  const limit = getDailyRunQuotaLimit();
  const pgDb = getPgDb();

  if (pgDb) {
    if (limit === null) {
      const [row] = await pgDb
        .insert(schema.workspaceUsage)
        .values({
          id,
          workspaceId,
          windowDate: date,
          agentRuns: 1,
          estimatedTokens: incTokens,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.workspaceUsage.id,
          set: {
            agentRuns: sql`${schema.workspaceUsage.agentRuns} + 1`,
            estimatedTokens: sql`${schema.workspaceUsage.estimatedTokens} + ${incTokens}`,
            updatedAt: new Date(),
          },
        })
        .returning();
      return {
        allowed: true,
        usage: buildUsageSummary(workspaceId, date, row.agentRuns, row.estimatedTokens, null),
      };
    }

    const updatedRows = await pgDb
      .insert(schema.workspaceUsage)
      .values({
        id,
        workspaceId,
        windowDate: date,
        agentRuns: 1,
        estimatedTokens: incTokens,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: schema.workspaceUsage.id,
        set: {
          agentRuns: sql`${schema.workspaceUsage.agentRuns} + 1`,
          estimatedTokens: sql`${schema.workspaceUsage.estimatedTokens} + ${incTokens}`,
          updatedAt: new Date(),
        },
        setWhere: sql`${schema.workspaceUsage.agentRuns} < ${limit}`,
      })
      .returning();

    if (updatedRows.length > 0) {
      const row = updatedRows[0];
      return {
        allowed: true,
        usage: buildUsageSummary(workspaceId, date, row.agentRuns, row.estimatedTokens, limit),
      };
    }

    const [currentRow] = await pgDb
      .select()
      .from(schema.workspaceUsage)
      .where(eq(schema.workspaceUsage.id, id))
      .limit(1);
    return {
      allowed: false,
      usage: buildUsageSummary(
        workspaceId,
        date,
        sanitizeNonNegativeInt(currentRow?.agentRuns ?? limit),
        sanitizeNonNegativeInt(currentRow?.estimatedTokens),
        limit
      ),
    };
  }

  return withUsageLock(async () => {
    const map = await readLocalUsage();
    const prev = map[id];
    const prevRuns = sanitizeNonNegativeInt(prev?.runs);
    const prevTokens = sanitizeNonNegativeInt(prev?.tokens);
    if (limit !== null && prevRuns >= limit) {
      return {
        allowed: false,
        usage: buildUsageSummary(workspaceId, date, prevRuns, prevTokens, limit),
      };
    }
    const cur = {
      runs: prevRuns + 1,
      tokens: prevTokens + incTokens,
    };
    map[id] = cur;
    await writeLocalUsage(map);
    return {
      allowed: true,
      usage: buildUsageSummary(workspaceId, date, cur.runs, cur.tokens, limit),
    };
  });
}

/**
 * Increments persisted workspace token consumption (step-by-step during streaming and at final
 * settlement/abort) without incrementing `agentRuns` a second time.
 */
export async function recordIncrementalWorkspaceTokens(
  workspaceId: string,
  deltaTokens: number
): Promise<UsageSummaryRecord> {
  const incTokens = sanitizeNonNegativeInt(deltaTokens);
  if (incTokens <= 0) {
    return getPersistentWorkspaceUsage(workspaceId);
  }
  const date = todayDate();
  const id = `${workspaceId}:${date}`;
  const limit = getDailyRunQuotaLimit();
  const pgDb = getPgDb();

  if (pgDb) {
    const [row] = await pgDb
      .insert(schema.workspaceUsage)
      .values({
        id,
        workspaceId,
        windowDate: date,
        agentRuns: 0,
        estimatedTokens: incTokens,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: schema.workspaceUsage.id,
        set: {
          estimatedTokens: sql`${schema.workspaceUsage.estimatedTokens} + ${incTokens}`,
          updatedAt: new Date(),
        },
      })
      .returning();
    return buildUsageSummary(workspaceId, date, row.agentRuns, row.estimatedTokens, limit);
  }

  return withUsageLock(async () => {
    const map = await readLocalUsage();
    const prev = map[id];
    const cur = {
      runs: sanitizeNonNegativeInt(prev?.runs),
      tokens: sanitizeNonNegativeInt(prev?.tokens) + incTokens,
    };
    map[id] = cur;
    await writeLocalUsage(map);
    return buildUsageSummary(workspaceId, date, cur.runs, cur.tokens, limit);
  });
}

/**
 * Refunds 1 pre-reserved run slot ONLY when run launch immediately rejects before starting
 * (e.g. HTTP 409 `alreadyRunning` race on the same project).
 */
export async function releaseReservedWorkspaceRunQuota(
  workspaceId: string
): Promise<UsageSummaryRecord> {
  const date = todayDate();
  const id = `${workspaceId}:${date}`;
  const limit = getDailyRunQuotaLimit();
  const pgDb = getPgDb();

  if (pgDb) {
    const [row] = await pgDb
      .update(schema.workspaceUsage)
      .set({
        agentRuns: sql`GREATEST(0, ${schema.workspaceUsage.agentRuns} - 1)`,
        updatedAt: new Date(),
      })
      .where(eq(schema.workspaceUsage.id, id))
      .returning();
    return buildUsageSummary(
      workspaceId,
      date,
      sanitizeNonNegativeInt(row?.agentRuns),
      sanitizeNonNegativeInt(row?.estimatedTokens),
      limit
    );
  }

  return withUsageLock(async () => {
    const map = await readLocalUsage();
    const prev = map[id];
    const cur = {
      runs: Math.max(0, sanitizeNonNegativeInt(prev?.runs) - 1),
      tokens: sanitizeNonNegativeInt(prev?.tokens),
    };
    map[id] = cur;
    await writeLocalUsage(map);
    return buildUsageSummary(workspaceId, date, cur.runs, cur.tokens, limit);
  });
}

export async function deleteWorkspaceUsage(workspaceId: string): Promise<number> {
  const ws = (workspaceId || '').trim();
  if (!ws) return 0;
  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.workspaceUsage)
      .where(eq(schema.workspaceUsage.workspaceId, ws))
      .returning({ id: schema.workspaceUsage.id });
    return deleted.length;
  }

  return withUsageLock(async () => {
    const map = await readLocalUsage();
    const prefix = `${ws}:`;
    let removed = 0;
    for (const key of Object.keys(map)) {
      if (key.startsWith(prefix)) {
        delete map[key];
        removed += 1;
      }
    }
    if (removed > 0) {
      await writeLocalUsage(map);
    }
    return removed;
  });
}
