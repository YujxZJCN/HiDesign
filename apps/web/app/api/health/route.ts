import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { NextResponse } from 'next/server';
import { createBlobStorage, getAuthMode, pingPgDb, resolveDataRoot } from '@hidesign/db';

export const dynamic = 'force-dynamic';

function sanitizeHealthStorageError(
  driver: 'postgres' | 'local-fs',
  rawError?: string
): string | undefined {
  if (!rawError) return undefined;
  if (/timed?\s*out/i.test(rawError)) {
    return driver === 'postgres' ? 'database_timeout' : 'storage_timeout';
  }
  return driver === 'postgres' ? 'database_unreachable' : 'storage_unavailable';
}

async function checkLocalDataDirectoryReadiness(): Promise<{
  ok: boolean;
  error?: string;
}> {
  const dataRoot = resolveDataRoot();
  try {
    await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
    await fs.access(dataRoot, fsSync.constants.R_OK | fsSync.constants.W_OK);
    return { ok: true };
  } catch (err) {
    console.warn(
      '[health] Local data directory readiness check failed:',
      err instanceof Error ? err.message : err
    );
    return {
      ok: false,
      error: 'storage_unavailable',
    };
  }
}

export async function GET() {
  const pgStatus = await pingPgDb(3_000);
  if (pgStatus.configured && !pgStatus.ok && pgStatus.error) {
    console.warn('[health] PostgreSQL readiness check failed:', pgStatus.error);
  }
  const localStatus = pgStatus.configured
    ? { ok: true }
    : await checkLocalDataDirectoryReadiness();
  const blobAdapter = createBlobStorage();

  const primaryHealthy = pgStatus.configured ? pgStatus.ok : localStatus.ok;
  const safePgError = sanitizeHealthStorageError('postgres', pgStatus.error);
  const safeLocalError = sanitizeHealthStorageError('local-fs', localStatus.error);

  return NextResponse.json(
    {
      ok: primaryHealthy,
      status: primaryHealthy ? 'healthy' : 'unhealthy',
      service: 'hidesign-web',
      authMode: getAuthMode(),
      checks: {
        storage: pgStatus.configured
          ? {
              driver: 'postgres' as const,
              ok: pgStatus.ok,
              ...(typeof pgStatus.latencyMs === 'number' ? { latencyMs: pgStatus.latencyMs } : {}),
              ...(safePgError ? { error: safePgError } : {}),
            }
          : {
              driver: 'local-fs' as const,
              ok: localStatus.ok,
              ...(safeLocalError ? { error: safeLocalError } : {}),
            },
        blobMirror: {
          driver: blobAdapter.kind,
          configured: blobAdapter.kind === 's3',
        },
      },
    },
    {
      status: primaryHealthy ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    }
  );
}
