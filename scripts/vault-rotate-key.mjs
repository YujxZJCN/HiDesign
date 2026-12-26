#!/usr/bin/env node
/**
 * Smooth BYOK Vault Encryption Key Rotation CLI (`npm run vault:rotate-key`).
 *
 * Safely re-encrypts all stored workspace BYOK API keys & saved multi-model profiles when:
 * 1. Upgrading an instance from `HIDESIGN_AUTH_MODE=none` (default dev fallback key) to
 *    `HIDESIGN_AUTH_MODE=accounts` / `password` with a strong production `HIDESIGN_ENCRYPTION_KEY`.
 * 2. Rotating an existing production `HIDESIGN_OLD_ENCRYPTION_KEY` -> `HIDESIGN_NEW_ENCRYPTION_KEY`.
 *
 * Usage:
 *   HIDESIGN_NEW_ENCRYPTION_KEY="<strong-32+-char-random-key>" npm run vault:rotate-key -- --dry-run
 *   HIDESIGN_NEW_ENCRYPTION_KEY="<strong-32+-char-random-key>" npm run vault:rotate-key
 *   HIDESIGN_OLD_ENCRYPTION_KEY="<old-key>" HIDESIGN_NEW_ENCRYPTION_KEY="<new-key>" npm run vault:rotate-key
 */
import { closePgConnections, rotateAllWorkspaceVaultKeys } from '../packages/db/src/index.ts';

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(
      [
        'Usage: npm run vault:rotate-key [-- --dry-run]',
        '',
        'Environment variables:',
        '  HIDESIGN_NEW_ENCRYPTION_KEY  Target strong (>= 32 chars) encryption key (falls back to HIDESIGN_ENCRYPTION_KEY)',
        '  HIDESIGN_OLD_ENCRYPTION_KEY  Optional previous custom key (omit when upgrading from auth-mode=none default key)',
        '  DATABASE_URL                 Optional PostgreSQL connection URL (rotates local vault.json when unset)',
        '  HIDESIGN_DATA_DIR            Optional custom local data directory (defaults to .hidesign-data)',
      ].join('\n')
    );
    return;
  }

  const dryRun = argv.includes('--dry-run');
  const newKey = (
    process.env.HIDESIGN_NEW_ENCRYPTION_KEY ||
    process.env.HIDESIGN_ENCRYPTION_KEY ||
    ''
  ).trim();
  const oldKey = (process.env.HIDESIGN_OLD_ENCRYPTION_KEY || '').trim() || undefined;

  if (!newKey) {
    console.error(
      '[vault:rotate-key] Missing target key. Set HIDESIGN_NEW_ENCRYPTION_KEY (or HIDESIGN_ENCRYPTION_KEY) to a >= 32-character random secret.'
    );
    process.exitCode = 1;
    return;
  }

  try {
    const report = await rotateAllWorkspaceVaultKeys({
      oldKey,
      newKey,
      dryRun,
    });
    console.log(
      `[vault:rotate-key] ${dryRun ? 'dry-run verified' : 'rotation complete'} ` +
        `(backend=${report.backend}, workspaces=${report.workspacesRotated}/${report.workspacesScanned}, ` +
        `secrets=${report.secretsRotated}, fromDevFallback=${report.usedLegacyFallbackCount}, alreadyCurrent=${report.alreadyCurrentCount})`
    );
  } finally {
    await closePgConnections().catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('[vault:rotate-key] Rotation failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
