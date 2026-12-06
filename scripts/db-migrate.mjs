#!/usr/bin/env node
/**
 * Zero-dependency PostgreSQL SQL migration runner for HiDesign.
 * Applies sorted `.sql` migrations from `packages/db/drizzle/` idempotently using the
 * workspace's existing `postgres` driver and tracks applied files in `_hidesign_migrations`.
 *
 * Usage:
 *   DATABASE_URL=postgres://... npm run db:migrate
 *   DATABASE_URL=postgres://... node scripts/db-migrate.mjs --dry-run
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(ROOT, 'packages', 'db', 'drizzle');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const databaseUrl = (process.env.DATABASE_URL || '').trim();
  if (!databaseUrl) {
    console.error('[db:migrate] Missing DATABASE_URL environment variable.');
    console.error('Example: DATABASE_URL=postgres://postgres:postgres@localhost:5432/hidesign npm run db:migrate');
    process.exit(1);
  }

  const entries = await fs.readdir(MIGRATIONS_DIR);
  const sqlFiles = entries.filter((name) => name.endsWith('.sql')).sort();
  if (sqlFiles.length === 0) {
    console.log('[db:migrate] No SQL migration files found.');
    return;
  }

  const MIGRATION_LOCK_KEY = 728391042;
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  let lockAcquired = false;
  try {
    let applied = new Set();

    if (dryRun) {
      // Strictly read-only dry-run: NEVER create `_hidesign_migrations` or mutate schema
      const [reg] = await sql`SELECT to_regclass('public._hidesign_migrations') AS tbl`;
      if (reg?.tbl) {
        const existingRows = await sql`SELECT name FROM _hidesign_migrations`;
        applied = new Set(existingRows.map((row) => String(row.name)));
      }
    } else {
      await sql`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
      lockAcquired = true;
      await sql`
        CREATE TABLE IF NOT EXISTS _hidesign_migrations (
          name TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      const existingRows = await sql`SELECT name FROM _hidesign_migrations`;
      applied = new Set(existingRows.map((row) => String(row.name)));
    }

    let appliedCount = 0;
    for (const fileName of sqlFiles) {
      if (applied.has(fileName)) {
        console.log(`[db:migrate] skip (already applied): ${fileName}`);
        continue;
      }
      const fullPath = path.join(MIGRATIONS_DIR, fileName);
      const body = await fs.readFile(fullPath, 'utf8');
      if (dryRun) {
        console.log(`[db:migrate] dry-run would apply: ${fileName}`);
        appliedCount += 1;
        continue;
      }
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx`INSERT INTO _hidesign_migrations (name) VALUES (${fileName}) ON CONFLICT (name) DO NOTHING`;
      });
      console.log(`[db:migrate] applied: ${fileName}`);
      appliedCount += 1;
    }

    console.log(
      dryRun
        ? `[db:migrate] dry-run complete (${appliedCount} pending).`
        : `[db:migrate] complete (${appliedCount} applied, ${sqlFiles.length} total).`
    );
  } finally {
    if (lockAcquired) {
      await sql`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`.catch(() => undefined);
    }
    await sql.end({ timeout: 5 });
  }
}

main().catch((err) => {
  console.error('[db:migrate] Migration failed:', err);
  process.exit(1);
});
