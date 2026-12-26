import { parseDailyRunLimit, type UsageSummaryRecord } from '@hidesign/shared';
import { defaultResilientOutboundFetch } from './networkTransport';

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtEpochSec: number;
}

interface MemoryBucket {
  count: number;
  resetAt: number;
}

const memoryBuckets = new Map<string, MemoryBucket>();
const memoryUsage = new Map<string, { runs: number; tokens: number }>();

export function resetMemoryRateLimitsForTests(): void {
  memoryBuckets.clear();
}

function getUpstashConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

async function upstashIncrWithExpire(key: string, windowSec: number): Promise<number | null> {
  const cfg = getUpstashConfig();
  if (!cfg) return null;
  try {
    const res = await defaultResilientOutboundFetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['INCR', key],
        ['EXPIRE', key, String(windowSec), 'NX'],
      ]),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as Array<{ result?: number }>;
    return typeof json?.[0]?.result === 'number' ? json[0].result : null;
  } catch {
    return null;
  }
}

async function upstashGetCount(key: string): Promise<number | null> {
  const cfg = getUpstashConfig();
  if (!cfg) return null;
  try {
    const res = await defaultResilientOutboundFetch(`${cfg.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([['GET', key]]),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as Array<{ result?: string | number | null }>;
    const raw = json?.[0]?.result;
    if (raw === null || raw === undefined) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return null;
  }
}

/**
 * Non-mutating rate-limit probe: checks whether `identifier` still has remaining quota in the
 * current window WITHOUT incrementing the counter (used to gate auth endpoints on prior failed
 * attempts before invoking password verification so failed-attempt limits never leak an oracle).
 */
export async function peekRateLimit(
  identifier: string,
  limit = Number(process.env.HIDESIGN_RATE_LIMIT_PER_MIN || 30),
  windowSec = 60
): Promise<RateLimitDecision> {
  const now = Date.now();
  const windowIndex = Math.floor(now / (windowSec * 1000));
  const resetAtEpochSec = (windowIndex + 1) * windowSec;
  const key = `hidesign:rl:${identifier}:${windowIndex}`;

  const redisCount = await upstashGetCount(key);
  if (redisCount !== null) {
    return {
      allowed: redisCount < limit,
      limit,
      remaining: Math.max(0, limit - redisCount),
      resetAtEpochSec,
    };
  }

  const existing = memoryBuckets.get(key);
  const count = !existing || existing.resetAt <= now ? 0 : existing.count;
  return {
    allowed: count < limit,
    limit,
    remaining: Math.max(0, limit - count),
    resetAtEpochSec,
  };
}

/**
 * Dual-backend fixed/sliding-window rate limiter.
 * Uses Upstash Redis REST when configured in production, otherwise an isolated in-memory store.
 */
export async function checkRateLimit(
  identifier: string,
  limit = Number(process.env.HIDESIGN_RATE_LIMIT_PER_MIN || 30),
  windowSec = 60
): Promise<RateLimitDecision> {
  const now = Date.now();
  const windowIndex = Math.floor(now / (windowSec * 1000));
  const resetAtEpochSec = (windowIndex + 1) * windowSec;
  const key = `hidesign:rl:${identifier}:${windowIndex}`;

  const redisCount = await upstashIncrWithExpire(key, windowSec);
  if (redisCount !== null) {
    return {
      allowed: redisCount <= limit,
      limit,
      remaining: Math.max(0, limit - redisCount),
      resetAtEpochSec,
    };
  }

  // Opportunistic cleanup for memory store
  if (memoryBuckets.size > 2000) {
    for (const [k, b] of memoryBuckets.entries()) {
      if (b.resetAt <= now) memoryBuckets.delete(k);
    }
  }

  const existing = memoryBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    memoryBuckets.set(key, { count: 1, resetAt: resetAtEpochSec * 1000 });
    return {
      allowed: 1 <= limit,
      limit,
      remaining: Math.max(0, limit - 1),
      resetAtEpochSec,
    };
  }

  existing.count += 1;
  return {
    allowed: existing.count <= limit,
    limit,
    remaining: Math.max(0, limit - existing.count),
    resetAtEpochSec,
  };
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function getDailyRunLimit(): number | null {
  return parseDailyRunLimit(process.env.HIDESIGN_DAILY_RUN_LIMIT);
}

/**
 * @deprecated In-memory usage tracker retained for unit-test compatibility only.
 * Runtime code must use `recordPersistentWorkspaceUsage` from `@hidesign/db`.
 */
export function recordWorkspaceUsage(workspaceId: string, estimatedTokens = 0): UsageSummaryRecord {
  const date = todayKey();
  const key = `${workspaceId}:${date}`;
  const current = memoryUsage.get(key) || { runs: 0, tokens: 0 };
  const incTokens =
    Number.isFinite(estimatedTokens) && estimatedTokens > 0 ? Math.round(estimatedTokens) : 0;
  current.runs += 1;
  current.tokens += incTokens;
  memoryUsage.set(key, current);
  const limit = getDailyRunLimit();
  return {
    workspaceId,
    windowDate: date,
    agentRuns: current.runs,
    estimatedTokens: current.tokens,
    dailyRunLimit: limit,
    remainingRuns: limit === null ? null : Math.max(0, limit - current.runs),
  };
}

/**
 * @deprecated In-memory usage getter retained for unit-test compatibility only.
 * Runtime code must use `getPersistentWorkspaceUsage` from `@hidesign/db`.
 */
export function getWorkspaceUsage(workspaceId: string): UsageSummaryRecord {
  const date = todayKey();
  const key = `${workspaceId}:${date}`;
  const current = memoryUsage.get(key) || { runs: 0, tokens: 0 };
  const limit = getDailyRunLimit();
  return {
    workspaceId,
    windowDate: date,
    agentRuns: current.runs,
    estimatedTokens: current.tokens,
    dailyRunLimit: limit,
    remainingRuns: limit === null ? null : Math.max(0, limit - current.runs),
  };
}

export function resetRateLimitStoreForTests(): void {
  memoryBuckets.clear();
  memoryUsage.clear();
}
