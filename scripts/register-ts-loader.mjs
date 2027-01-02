import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const isNodeTestRunner =
  Boolean(process.env.NODE_TEST_CONTEXT) ||
  process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test=')) ||
  process.argv.includes('--test');

if (isNodeTestRunner) {
  let workerTempRoot = '';
  const ensureWorkerTempRoot = () => {
    if (!workerTempRoot) {
      workerTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hidesign-test-worker-'));
      process.on('exit', () => {
        try {
          globalThis.__hidesignFlushPendingProjectStoreWritesSync?.();
        } catch {
          // ignore flush errors during exit cleanup
        }
        try {
          fs.rmSync(workerTempRoot, { recursive: true, force: true });
        } catch {
          // ignore temp cleanup errors
        }
      });
    }
    return workerTempRoot;
  };

  // Automatically isolate `npm test` from `<repo>/.hidesign-data/` when HIDESIGN_DATA_DIR is unset
  if (!process.env.HIDESIGN_DATA_DIR?.trim()) {
    process.env.HIDESIGN_DATA_DIR = ensureWorkerTempRoot();
  }

  // Prevent unit/integration tests from touching live shell HIDESIGN_*, DB/S3/SMTP/LLM credentials, or ~/.codex / ~/.claude
  if (!/^(1|true|yes|on)$/i.test((process.env.HIDESIGN_ALLOW_TEST_LIVE_SERVICES || '').trim())) {
    const preservedHidesignKeys = new Set([
      'HIDESIGN_DATA_DIR',
      'HIDESIGN_ALLOW_TEST_LIVE_SERVICES',
      'HIDESIGN_STORE_FLUSH_DEBOUNCE_MS',
      'HIDESIGN_CI_POSTGRES_URL',
      'HIDESIGN_NEXT_DIST_DIR',
    ]);
    const exactScrubKeys = new Set([
      'DATABASE_URL',
      'DIRECT_URL',
      'POSTGRES_URL',
      'MONGODB_URI',
      'PGPASSWORD',
      'PGUSER',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'KV_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'OPENAI_BASE_URL',
      'ANTHROPIC_BASE_URL',
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'GITLAB_TOKEN',
      'GL_TOKEN',
      'GITEE_TOKEN',
      'NPM_TOKEN',
      'CLOUDFLARE_API_TOKEN',
      'VERCEL_TOKEN',
      'HF_TOKEN',
      'SENTRY_AUTH_TOKEN',
      'AUTH_SECRET',
      'NEXTAUTH_SECRET',
      'JWT_SECRET',
      'SESSION_SECRET',
      'COOKIE_SECRET',
      'WEBHOOK_SECRET',
    ]);

    for (const key of Object.keys(process.env)) {
      if (key.startsWith('HIDESIGN_')) {
        if (!preservedHidesignKeys.has(key)) {
          delete process.env[key];
        }
        continue;
      }
      if (
        exactScrubKeys.has(key) ||
        key.startsWith('SMTP_') ||
        key.startsWith('POSTGRES_') ||
        key.startsWith('MINIO_') ||
        key.startsWith('S3_') ||
        key.startsWith('UPSTASH_') ||
        key.startsWith('REDIS_') ||
        key.startsWith('KV_REST_API_') ||
        key.startsWith('RESEND_') ||
        /_(?:API_KEY|SECRET_KEY|PRIVATE_KEY|SERVICE_ROLE_KEY)$/i.test(key)
      ) {
        delete process.env[key];
      }
    }

    const cliHomeBase = ensureWorkerTempRoot();
    process.env.CODEX_HOME = path.join(cliHomeBase, '.codex');
    process.env.CLAUDE_CONFIG_DIR = path.join(cliHomeBase, '.claude');
  }
}

register('./ts-loader.mjs', import.meta.url);
