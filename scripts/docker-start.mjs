#!/usr/bin/env node
/**
 * Production Docker entrypoint for HiDesign.
 * 1. Automatically executes idempotent PostgreSQL migrations (`scripts/db-migrate.mjs`)
 *    when `DATABASE_URL` is configured; skips cleanly in zero-DB local volume mode.
 * 2. Launches `apps/web/server.mjs --prod` with direct SIGTERM/SIGINT signal forwarding.
 */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'apps', 'web');

export function shouldRunAutoDbMigrate(env = process.env) {
  const dbUrl = (env.DATABASE_URL || '').trim();
  if (!dbUrl) return false;
  const skipFlag = (env.HIDESIGN_SKIP_AUTO_MIGRATE || '').trim().toLowerCase();
  if (skipFlag === '1' || skipFlag === 'true' || skipFlag === 'yes' || skipFlag === 'on') {
    return false;
  }
  return true;
}

function main() {
  if (shouldRunAutoDbMigrate(process.env)) {
    console.log('[docker-start] DATABASE_URL detected — running idempotent db:migrate...');
    const migrateRes = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'db-migrate.mjs')], {
      cwd: ROOT,
      env: process.env,
      stdio: 'inherit',
    });
    if (migrateRes.status !== 0) {
      console.error(`[docker-start] db:migrate failed with exit code ${migrateRes.status ?? 1}.`);
      process.exit(migrateRes.status ?? 1);
    }
  }

  const port = String(process.env.PORT || '3000').trim() || '3000';
  const child = spawn(
    process.execPath,
    ['--no-experimental-webstorage', path.join(WEB_DIR, 'server.mjs'), '--prod', '--port', port],
    {
      cwd: WEB_DIR,
      env: {
        ...process.env,
        NODE_ENV: process.env.NODE_ENV || 'production',
      },
      stdio: 'inherit',
    }
  );

  const forwardSignal = (sig) => {
    if (!child.killed) {
      try {
        child.kill(sig);
      } catch {
        // ignore if already exited
      }
    }
  };

  process.on('SIGTERM', () => forwardSignal('SIGTERM'));
  process.on('SIGINT', () => forwardSignal('SIGINT'));

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  main();
}
