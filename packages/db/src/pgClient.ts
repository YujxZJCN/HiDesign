import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export type HiDesignPgDb = ReturnType<typeof drizzle<typeof schema>>;

let cachedDb: HiDesignPgDb | null | undefined;
let cachedClient: ReturnType<typeof postgres> | null = null;
let cachedUrl: string | undefined;

declare global {
  // eslint-disable-next-line no-var
  var __hidesignClosePgDb: (() => Promise<void>) | undefined;
}

/**
 * Shared singleton Drizzle PostgreSQL client across repository, auth, vault, usage, and custom DS.
 * Automatically activates when `DATABASE_URL` is configured; returns `null` for zero-Docker local mode.
 */
export function getPgDb(): HiDesignPgDb | null {
  const url = process.env.DATABASE_URL?.trim() || '';
  if (cachedDb !== undefined && cachedUrl === url) {
    return cachedDb;
  }
  if (cachedClient) {
    void cachedClient.end({ timeout: 2 }).catch(() => undefined);
    cachedClient = null;
  }
  cachedUrl = url;
  if (!url) {
    cachedDb = null;
    globalThis.__hidesignClosePgDb = undefined;
    return null;
  }
  const client = postgres(url, { max: 10, prepare: false });
  cachedClient = client;
  cachedDb = drizzle(client, { schema });
  // Expose graceful closer on globalThis so plain ESM `apps/web/server.mjs` can drain PG on SIGTERM/SIGINT
  globalThis.__hidesignClosePgDb = closePgDb;
  return cachedDb;
}

/**
 * Cleanly closes the cached PostgreSQL pool (used by shutdown hooks & integration tests).
 */
export async function closePgDb(): Promise<void> {
  const client = cachedClient;
  cachedClient = null;
  cachedDb = undefined;
  cachedUrl = undefined;
  globalThis.__hidesignClosePgDb = undefined;
  if (client) {
    await client.end({ timeout: 5 }).catch(() => undefined);
  }
}
