import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { NextResponse } from 'next/server';
import { createBlobStorage, getAuthMode, pingPgDb, resolveDataRoot } from '@hidesign/db';

export const dynamic = 'force-dynamic';

async function checkLocalDataDirectoryReadiness(): Promise<{
  ok: boolean;
  path?: string;
  error?: string;
}> {
  const dataRoot = resolveDataRoot();
  try {
    await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
    await fs.access(dataRoot, fsSync.constants.R_OK | fsSync.constants.W_OK);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function GET() {
  const pgStatus = await pingPgDb(3_000);
  const localStatus = pgStatus.configured
    ? { ok: true }
    : await checkLocalDataDirectoryReadiness();
  const blobAdapter = createBlobStorage();

  const primaryHealthy = pgStatus.configured ? pgStatus.ok : localStatus.ok;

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
              ...(pgStatus.error ? { error: pgStatus.error } : {}),
            }
          : {
              driver: 'local-fs' as const,
              ok: localStatus.ok,
              ...(localStatus.error ? { error: localStatus.error } : {}),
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
