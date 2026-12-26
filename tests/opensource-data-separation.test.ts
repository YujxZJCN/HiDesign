import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildSanitizedBrowserEnv,
  buildSanitizedCliEnv,
  cancelAgentRun,
  resetAgentRunManagerForTests,
  startAgentRun,
} from '@hidesign/agent-core';
import {
  createNewProject,
  createNotifications,
  deleteCustomDsRecord,
  flushPendingProjectStoreWrites,
  getCustomDsRecord,
  getDsSubscription,
  LocalBlobStorage,
  recordPersistentWorkspaceUsage,
  registerUser,
  revokeSessionToken,
  saveWorkspaceByokSecret,
  sendMail,
  unlockWithAccessPassword,
  upsertCustomDsRecord,
  upsertDsSubscription,
} from '@hidesign/db';

const REPO_ROOT = path.resolve(process.cwd());

const APPROVED_EXACT_PUBLIC_HOSTS = new Set([
  // Official AI model providers & transactional mail APIs
  'api.openai.com',
  'api.anthropic.com',
  'api.deepseek.com',
  'openrouter.ai',
  'generativelanguage.googleapis.com',
  'api.resend.com',
  // Official source-control & package/CDN hosts
  'github.com',
  'www.github.com',
  'api.github.com',
  'gist.github.com',
  'raw.githubusercontent.com',
  'gist.githubusercontent.com',
  'gitlab.com',
  'bitbucket.org',
  'codeberg.org',
  'gitee.com',
  'registry.npmjs.org',
  'esm.sh',
  // Standards bodies, public fonts/media, and documented config placeholders
  'www.w3.org',
  'www.apache.org',
  'www.designtokens.org',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'fonts.bunny.net',
  'use.typekit.net',
  'p.typekit.net',
  'fonts.font.im',
  'fonts.gstatic.font.im',
  'images.unsplash.com',
  'design.yourcompany.com',
  // Public design-system reference sites used in URL-import / catalog fixtures
  'stripe.com',
  'linear.app',
  'linearity.dev',
  'open-design.ai',
  'atelier-journal.design',
  'www.larksuite.com',
  'www.okx.com',
  'vercel.com',
  'nextjs.org',
  'tailwindcss.com',
  'notion.so',
  'www.notion.so',
  'www.notion.com',
  'www.apple.com',
  'kumo-ui.com',
  // Documented Cloudflare R2 placeholder endpoint (`https://<account-id>.r2.cloudflarestorage.com` -> `tplvar.r2.cloudflarestorage.com`)
  'tplvar.r2.cloudflarestorage.com',
]);

const APPROVED_SYNTHETIC_OR_TEST_SUFFIXES = [
  // RFC 2606 / RFC 6761 / RFC 6762 reserved synthetic & local suffixes
  '.example',
  '.example.com',
  '.example.org',
  '.example.net',
  '.test',
  '.invalid',
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  // SSRF / DNS-reflection / cloud-metadata security regression target suffixes
  '.attacker.com',
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.xip.name',
  '.traefik.me',
  '.nip.sh',
  '.localtest.me',
  '.lvh.me',
  '.vcap.me',
  '.localho.st',
  '.metadata.goog',
  '.metadata.google.internal',
  '.metadata.tencentyun.com',
  '.metadata.azure.internal',
];

function isApprovedPublicOrSyntheticHost(rawHost: string): boolean {
  const cleaned = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/^\*\./, 'sub.')
    .replace(/\.+$/, '');
  if (!cleaned || /^[.]+$/.test(cleaned)) return true;
  if (net.isIP(cleaned) !== 0) return true;
  if (!cleaned.includes('.')) return true;
  if (APPROVED_EXACT_PUBLIC_HOSTS.has(cleaned)) return true;
  for (const suffix of APPROVED_SYNTHETIC_OR_TEST_SUFFIXES) {
    const bare = suffix.slice(1);
    if (cleaned === bare || cleaned.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function extractUrlHostsFromText(content: string): string[] {
  const normalized = content
    .replace(/\$\{[^}`\r\n]*\}/g, 'tplvar')
    .replace(/<[a-zA-Z0-9._-]+>/g, 'tplvar');
  const hosts: string[] = [];
  const re =
    /https?:\/\/(?:[^@/\s"'`<>()]+@)?(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.*-]+)(?::(?:tplvar|\d+))?/g;
  for (const match of normalized.matchAll(re)) {
    hosts.push(match[1]);
  }
  return hosts;
}

test('Git and Docker ignore rules block runtime user data, accounts, API keys, .env variants, keys, and DB dumps', async () => {
  const mustBeGitIgnored = [
    '.hidesign-data/projects.json',
    '.hidesign-data/vault.json',
    '.hidesign-data/auth.json',
    '.hidesign-data-backup/vault.json',
    '.hidesign-data.bak/projects.json',
    'apps/web/.hidesign-data/vault.json',
    'apps/web/.hidesign-data.bak/projects.json',
    'vault.json',
    'auth.json',
    'mail-outbox.json',
    'projects.json',
    'apps/web/vault.json',
    'apps/web/auth.json',
    '.env',
    '.env.local',
    '.env.production',
    '.env.development',
    'production.env',
    'docker.env',
    'apps/web/.env.production',
    'apps/web/secrets.env',
    'pg_data/PG_VERSION',
    'minio_data/bucket',
    '.npmrc',
    '.mcp.json',
    'tls-private.key',
    'tls-cert.pem',
    'backup.dump',
    'backup.sql',
    'backup.sql.gz',
    'local.sqlite',
    'local.db',
    'nohup.out',
    'server.pid',
  ];

  for (const relPath of mustBeGitIgnored) {
    const res = spawnSync('git', ['check-ignore', '-q', '--no-index', relPath], {
      cwd: REPO_ROOT,
    });
    assert.equal(
      res.status,
      0,
      `Expected "${relPath}" to be ignored by .gitignore (exit status=${res.status})`
    );
  }

  const mustStayGitTracked = [
    '.env.example',
    'README.md',
    'LICENSE',
    'Dockerfile',
    'docker-compose.yml',
    'packages/db/drizzle/0000_initial.sql',
    'packages/db/drizzle/0001_design_system_subscriptions.sql',
    'packages/db/drizzle/0002_p0_locale_and_notifications_meta.sql',
    'packages/db/drizzle/0003_projects_summary_json.sql',
  ];

  for (const relPath of mustStayGitTracked) {
    const res = spawnSync('git', ['check-ignore', '-q', '--no-index', relPath], {
      cwd: REPO_ROOT,
    });
    assert.equal(
      res.status,
      1,
      `Expected "${relPath}" NOT to be ignored by .gitignore (exit status=${res.status})`
    );
  }

  const dockerignore = await fs.readFile(path.join(REPO_ROOT, '.dockerignore'), 'utf8');
  for (const requiredPattern of [
    '.hidesign-data',
    '.hidesign-data*',
    '**/.hidesign-data',
    '**/.hidesign-data*',
    'vault.json',
    '**/vault.json',
    'auth.json',
    '**/auth.json',
    'mail-outbox.json',
    '**/mail-outbox.json',
    '.env',
    '.env.*',
    '*.env',
    '!.env.example',
    'pg_data',
    'minio_data',
    '.npmrc',
    '*.pem',
    '*.key',
    '*.dump',
    '*.sql',
    '!packages/db/drizzle/*.sql',
    '*.sqlite',
    '*.db',
  ]) {
    assert.ok(
      dockerignore.split(/\r?\n/).some((line) => line.trim() === requiredPattern),
      `.dockerignore must contain exact rule "${requiredPattern}"`
    );
  }

  const dockerfileSrc = await fs.readFile(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  assert.ok(
    dockerfileSrc.includes('COPY --from=builder /app/scripts ./scripts'),
    'Dockerfile runner stage must include /app/scripts so npm run db:migrate works inside the container'
  );

  const composeSrc = await fs.readFile(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  assert.ok(
    composeSrc.includes('./packages/db/drizzle:/docker-entrypoint-initdb.d:ro'),
    'docker-compose.yml should mount the full packages/db/drizzle directory for fresh SQL initialization'
  );
  assert.ok(
    composeSrc.includes('hidesign_data:/app/.hidesign-data'),
    'docker-compose.yml should mount an isolated named hidesign_data volume (never host ./.hidesign-data)'
  );
  assert.equal(
    composeSrc.includes('./.hidesign-data'),
    false,
    'docker-compose.yml must never bind-mount host ./.hidesign-data directly'
  );
  assert.ok(
    composeSrc.includes('"127.0.0.1:5432:5432"'),
    'docker-compose.yml must bind PostgreSQL 5432 to loopback 127.0.0.1 by default'
  );
  assert.ok(
    composeSrc.includes('"127.0.0.1:9000:9000"') && composeSrc.includes('"127.0.0.1:9001:9001"'),
    'docker-compose.yml must bind MinIO 9000/9001 to loopback 127.0.0.1 by default'
  );
  assert.equal(
    /["'](?:5432:5432|9000:9000|9001:9001)["']/.test(composeSrc),
    false,
    'docker-compose.yml must never expose PostgreSQL or MinIO on 0.0.0.0 with default fallback credentials'
  );
});

test('All git-trackable files contain zero user data, zero real API keys, and zero personal home paths', async () => {
  const stdout = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard'],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
  );
  const trackableFiles = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  assert.ok(trackableFiles.length > 100, 'Expected git ls-files to enumerate monorepo files');

  for (const rel of trackableFiles) {
    assert.equal(rel.startsWith('.hidesign-data/'), false, `Leaked .hidesign-data file: ${rel}`);
    assert.equal(rel.includes('/.hidesign-data/'), false, `Leaked nested .hidesign-data file: ${rel}`);
    assert.equal(/(?:^|\/)(?:vault|auth|mail-outbox)\.json$/.test(rel), false, `Leaked runtime secret/account file: ${rel}`);
    assert.equal(rel.startsWith('node_modules/'), false, `Leaked node_modules file: ${rel}`);
    assert.equal(rel.includes('/.next/'), false, `Leaked .next build artifact: ${rel}`);
    assert.equal(
      /(?:^|\/)\.env(?:\.(?!example$).+)?$/.test(rel),
      false,
      `Leaked .env file: ${rel}`
    );
  }

  const binaryExts = new Set(['.woff2', '.ico', '.png', '.jpg', '.jpeg', '.webp', '.gif']);
  const secretKeyRe =
    /\b(?:sk-[a-zA-Z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}|re_[A-Za-z0-9_]{20,})\b/;
  const pemPrivateKeyRe = new RegExp('-----BEGIN ' + '(?:RSA |EC |OPENSSH )?PRIVATE KEY-----');
  const testRealSecretRe =
    /\b(?:sk-proj-[a-zA-Z0-9_-]{20,}|sk-ant-api03-[a-zA-Z0-9_-]{20,}|sk-or-v1-[0-9a-f]{48,}|AIza[0-9A-Za-z_-]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{24,}|AKIA[0-9A-Z]{16}|re_[A-Za-z0-9_]{24,})\b/;
  const testPersonalPathRe =
    /(?:(?<![A-Za-z0-9_./\\-])\/(?:Users|home)\/(?!tester\b)[A-Za-z0-9][A-Za-z0-9._-]*|[A-Z]:\\\\Users\\\\(?!tester\b)[A-Za-z0-9][A-Za-z0-9._-]*)/;
  const sourcePersonalPathRe =
    /(?:(?<![A-Za-z0-9_./\\-])\/(?:Users|home)\/[A-Za-z0-9][A-Za-z0-9._-]*|[A-Z]:\\\\Users\\\\[A-Za-z0-9][A-Za-z0-9._-]*)/;
  const quotedOrHeaderBareDomainRe =
    /(?:["'`]|\bHost:\s*)((?:\*\.)?(?:[a-zA-Z0-9-]+\.)+(?:cloud|cn|com|org|net|io|ai|dev|app|co|top|vip|xyz|cc|club|me|site|online|tech|gg|sh|uk|de|jp|hk|sg|tw|kr|fr|au|ca|so|tv|us|info|biz|pro|design|company|travel))(?=[:/\s"'`])/gi;
  const networkErrorHostRe =
    /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|CERT_ALTNAME_INVALID)\s+([a-zA-Z0-9.*-]+\.[a-zA-Z]{2,})(?::\d+)?\b/g;
  const scutilExceptionsBlockRe = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/g;
  const approvedTestModelRe =
    /^(?:gpt-(?:3\.5(?:-turbo)?|4(?:\.\d+|o(?:-mini)?)?|5(?:\.\d+)?(?:-(?:mini|nano|pro|codex))?)|claude-(?:(?:opus|sonnet|haiku)-4(?:-\d+)?|3(?:-[57])?-(?:opus|sonnet|haiku)(?:-\d{8})?)|gemini-\d+(?:\.\d+)?-(?:flash|pro)(?:-(?:lite|preview))?|deepseek-(?:chat|reasoner|flash|v3|r1)|qwen-(?:2(?:\.5)?|3|max|plus|turbo|vl(?:-(?:max|plus))?)|glm-4(?:v|-(?:plus|air|flash))?|o[134](?:-(?:mini|preview|pro))?)$/i;
  const testModelTokenRe =
    /(?<![a-zA-Z0-9_-])(?:gpt-\d|claude-(?:opus|sonnet|haiku|3)|gemini-\d|deepseek-[a-zA-Z0-9]|qwen-\d|glm-\d|o[134]-[a-zA-Z0-9])(?:\\\.|[a-zA-Z0-9._-])*/gi;

  // Guard self-check: ensure unapproved private relay gateways, template-interpolated URLs, uncommon TLDs, real R2 IDs, and multi-vendor custom model aliases are rejected
  assert.equal(isApprovedPublicOrSyntheticHost('llm-gateway.example.com'), true);
  assert.equal(isApprovedPublicOrSyntheticHost('*.corp.example.com'), true);
  assert.equal(isApprovedPublicOrSyntheticHost('docs.example.org'), true);
  assert.equal(isApprovedPublicOrSyntheticHost('api.openai.com'), true);
  assert.equal(isApprovedPublicOrSyntheticHost(['custom-relay', 'vendor-proxy', 'cloud'].join('.')), false);
  assert.equal(isApprovedPublicOrSyntheticHost(['*.internal-bank', 'com', 'cn'].join('.')), false);
  assert.deepEqual(
    extractUrlHostsFromText(['`https://', '${sub}', '.unapproved-gateway', '.gg/v1`'].join('')),
    [['tplvar', 'unapproved-gateway', 'gg'].join('.')]
  );
  assert.equal(isApprovedPublicOrSyntheticHost(['tplvar', 'unapproved-gateway', 'gg'].join('.')), false);
  assert.equal(isApprovedPublicOrSyntheticHost('tplvar.r2.cloudflarestorage.com'), true);
  assert.equal(
    isApprovedPublicOrSyntheticHost(['0123456789abcdef', 'r2', 'cloudflarestorage', 'com'].join('.')),
    false
  );
  assert.equal(approvedTestModelRe.test('gpt-5.2-pro'), true);
  assert.equal(approvedTestModelRe.test('gpt-5.4'), true);
  assert.equal(approvedTestModelRe.test('claude-sonnet-4-20250514'), true);
  assert.equal(approvedTestModelRe.test(['gpt', '6.2', 'custom'].join('-')), false);
  assert.equal(approvedTestModelRe.test(['claude', 'sonnet', '4', 'custom'].join('-')), false);
  assert.equal(approvedTestModelRe.test(['deepseek', 'r1', 'private'].join('-')), false);

  for (const rel of trackableFiles) {
    if (binaryExts.has(path.extname(rel).toLowerCase())) continue;

    const content = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(
      pemPrivateKeyRe.test(content),
      false,
      `PEM private key block detected in trackable file: ${rel}`
    );

    if (rel === 'package-lock.json') {
      assert.equal(
        secretKeyRe.test(content),
        false,
        'Potential secret token detected in package-lock.json'
      );
      assert.equal(
        sourcePersonalPathRe.test(content),
        false,
        'Personal local filesystem path detected in package-lock.json'
      );
      const resolvedUrlRe = /"resolved"\s*:\s*"([^"]+)"/g;
      let resolvedCount = 0;
      for (const m of content.matchAll(resolvedUrlRe)) {
        const rawResolved = m[1];
        if (!/^https?:\/\//i.test(rawResolved)) continue;
        resolvedCount += 1;
        const parsedResolved = new URL(rawResolved);
        assert.equal(
          parsedResolved.username === '' && parsedResolved.password === '',
          true,
          `Embedded credentials leaked in package-lock.json resolved URL: ${parsedResolved.origin}`
        );
        assert.equal(
          parsedResolved.hostname,
          'registry.npmjs.org',
          `Private or non-official npm registry "${parsedResolved.hostname}" leaked in package-lock.json`
        );
      }
      assert.ok(resolvedCount > 50, 'Expected package-lock.json to contain public npm resolved URLs');
      continue;
    }

    for (const host of extractUrlHostsFromText(content)) {
      assert.equal(
        isApprovedPublicOrSyntheticHost(host),
        true,
        `Unapproved or private relay domain "${host}" hardcoded in trackable file: ${rel}`
      );
    }

    if (!rel.startsWith('assets/') && !rel.endsWith('.svg')) {
      for (const match of content.matchAll(quotedOrHeaderBareDomainRe)) {
        const bareHost = match[1];
        assert.equal(
          isApprovedPublicOrSyntheticHost(bareHost),
          true,
          `Unapproved bare domain literal "${bareHost}" hardcoded in trackable file: ${rel}`
        );
      }
    }

    if (rel.startsWith('tests/')) {
      assert.equal(
        testRealSecretRe.test(content),
        false,
        `Potential real secret token detected in test file: ${rel}`
      );
      assert.equal(
        testPersonalPathRe.test(content),
        false,
        `Personal local filesystem path detected in test file: ${rel}`
      );
      for (const match of content.matchAll(networkErrorHostRe)) {
        assert.equal(
          isApprovedPublicOrSyntheticHost(match[1]),
          true,
          `Unapproved DNS/socket fixture hostname "${match[1]}" in test file: ${rel}`
        );
      }
      for (const blockMatch of content.matchAll(scutilExceptionsBlockRe)) {
        for (const line of blockMatch[1].split(/\r?\n/)) {
          const entryMatch = line.match(/^\s*\d+\s*:\s*(\S+)\s*$/);
          if (!entryMatch) continue;
          const entry = entryMatch[1];
          if (entry.includes('/')) {
            assert.notEqual(
              net.isIP(entry.split('/')[0]),
              0,
              `Invalid CIDR proxy exception fixture "${entry}" in test file: ${rel}`
            );
          } else {
            assert.equal(
              isApprovedPublicOrSyntheticHost(entry),
              true,
              `Unapproved host proxy fingerprint "${entry}" in test file: ${rel}`
            );
          }
        }
      }
      for (const modelMatch of content.matchAll(testModelTokenRe)) {
        const modelToken = modelMatch[0].replace(/\\\./g, '.').replace(/\.+$/, '');
        if (/\.(?:json|ts|tsx|js|mjs|css|html|md)$/i.test(modelToken)) continue;
        assert.equal(
          approvedTestModelRe.test(modelToken),
          true,
          `Non-standard/private relay model alias "${modelToken}" in test file: ${rel}`
        );
      }
      continue;
    }
    assert.equal(
      secretKeyRe.test(content),
      false,
      `Potential hardcoded secret token detected in trackable source file: ${rel}`
    );
    assert.equal(
      sourcePersonalPathRe.test(content),
      false,
      `Personal local filesystem path detected in trackable source file: ${rel}`
    );
  }
});

test('Subprocess environment sanitizers strip expanded server secrets and enforce allowlist-only env for headless Chromium', async () => {
  const sanitized = buildSanitizedCliEnv(undefined, {
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/home',
    CODEX_HOME: '/tmp/home/.codex',
    GITHUB_TOKEN: 'ghp_test_fixture_token',
    GH_TOKEN: 'gho_test_fixture_token',
    GITLAB_TOKEN: 'gitlab_test_fixture',
    NPM_TOKEN: 'npm_test_fixture',
    CLOUDFLARE_API_TOKEN: 'cf_test_fixture',
    HIDESIGN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
    HIDESIGN_ACCESS_PASSWORD: 'admin-password',
    OPENROUTER_API_KEY: 'sk-or-test-fixture',
    STRIPE_SECRET_KEY: 'sk_test_stripe_fixture',
    JWT_SECRET: 'jwt-secret-fixture',
    DATABASE_URL: 'postgres://user:pass@db.internal:5432/prod',
    MINIO_ROOT_PASSWORD: 'minio-secret-password',
    S3_SECRET_ACCESS_KEY: 's3-live-secret',
    S3_SESSION_TOKEN: 's3-session-secret',
    REDIS_URL: 'redis://:secret@cache.internal:6379',
    SMTP_PASS: 'smtp-live-secret',
    RESEND_API_KEY: 're_test_fixture',
    UPSTASH_REDIS_REST_TOKEN: 'upstash-live-secret',
    AUTH_SECRET: 'auth-secret-fixture',
    SUPABASE_SERVICE_ROLE_KEY: 'supabase-service-role-fixture',
    FIREBASE_PRIVATE_KEY: 'firebase-private-key-fixture',
  });

  for (const stripped of [
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'GITLAB_TOKEN',
    'NPM_TOKEN',
    'CLOUDFLARE_API_TOKEN',
    'HIDESIGN_ENCRYPTION_KEY',
    'HIDESIGN_ACCESS_PASSWORD',
    'OPENROUTER_API_KEY',
    'STRIPE_SECRET_KEY',
    'JWT_SECRET',
    'DATABASE_URL',
    'MINIO_ROOT_PASSWORD',
    'S3_SECRET_ACCESS_KEY',
    'S3_SESSION_TOKEN',
    'REDIS_URL',
    'SMTP_PASS',
    'RESEND_API_KEY',
    'UPSTASH_REDIS_REST_TOKEN',
    'AUTH_SECRET',
    'SUPABASE_SERVICE_ROLE_KEY',
    'FIREBASE_PRIVATE_KEY',
  ]) {
    assert.equal(sanitized[stripped], undefined, `Expected ${stripped} to be stripped from CLI env`);
  }
  assert.equal(sanitized.CODEX_HOME, '/tmp/home/.codex');

  const browserSanitized = buildSanitizedBrowserEnv({
    PATH: '/usr/bin:/bin',
    HOME: '/tmp/home',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DISPLAY: ':0',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    CODEX_HOME: '/tmp/home/.codex',
    CLAUDE_CONFIG_DIR: '/tmp/home/.claude',
    ANTHROPIC_AUTH_TOKEN: 'ant-oauth-secret',
    ARBITRARY_CUSTOM_SECRET: 'must-never-enter-chromium',
    MINIO_ROOT_PASSWORD: 'minio-secret-password',
    DATABASE_URL: 'postgres://user:pass@db.internal:5432/prod',
    GITHUB_TOKEN: 'ghp_test_fixture_token',
  });
  assert.equal(browserSanitized.LANG, 'en_US.UTF-8');
  assert.equal(browserSanitized.LC_ALL, 'en_US.UTF-8');
  assert.equal(browserSanitized.XDG_RUNTIME_DIR, '/run/user/1000');
  assert.equal(browserSanitized.DISPLAY, ':0');
  assert.equal(browserSanitized.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(browserSanitized.CODEX_HOME, undefined);
  assert.equal(browserSanitized.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(browserSanitized.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(browserSanitized.ARBITRARY_CUSTOM_SECRET, undefined);
  assert.equal(browserSanitized.MINIO_ROOT_PASSWORD, undefined);
  assert.equal(browserSanitized.DATABASE_URL, undefined);
  assert.equal(browserSanitized.GITHUB_TOKEN, undefined);

  const browserCaptureSrc = await fs.readFile(
    path.join(REPO_ROOT, 'packages/agent-core/src/websiteBrowserCapture.ts'),
    'utf8'
  );
  assert.equal(
    browserCaptureSrc.includes('{ ...process.env }'),
    false,
    'websiteBrowserCapture.ts must never pass unfiltered { ...process.env } to Chromium'
  );
  assert.ok(
    browserCaptureSrc.includes('buildSanitizedBrowserEnv(process.env)'),
    'websiteBrowserCapture.ts must sanitize Chromium subprocess env via allowlist-only buildSanitizedBrowserEnv'
  );

  const remoteSourceSrc = await fs.readFile(
    path.join(REPO_ROOT, 'packages/agent-core/src/designSystemRemoteSource.ts'),
    'utf8'
  );
  assert.equal(
    remoteSourceSrc.includes('process.env.GH_TOKEN'),
    false,
    'designSystemRemoteSource.ts must not silently capture undocumented ambient GH_TOKEN from user shell'
  );
  assert.equal(
    remoteSourceSrc.includes('fetchExternalTextSafe(parsed.download_url'),
    false,
    'designSystemRemoteSource.ts must fetch public buildGithubRawUrl instead of tokenized parsed.download_url'
  );
});

test('Custom design systems and subscriptions enforce strict workspace isolation at the @hidesign/db layer', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-tenant-db-isolation-'));
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevDbUrl = process.env.DATABASE_URL;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;

  try {
    await upsertCustomDsRecord({
      slug: 'custom-alpha-spec',
      workspaceId: 'ws-alpha',
      manifest: {
        id: 'custom-alpha-spec',
        slug: 'custom-alpha-spec',
        name: 'Alpha Secret Brand',
        category: '自定义品牌',
        description: 'Owned by ws-alpha',
        swatch: { bg: '#ffffff', ink: '#111111', accent: '#0055ff' },
        files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
        hasComponentsHtml: true,
        isCustom: true,
      },
      designMd: '# Alpha Secret Brand',
      tokensCss: ':root { --accent: #0055ff; }',
      componentsHtml: '<div>Alpha</div>',
    });

    await assert.rejects(
      () =>
        upsertCustomDsRecord({
          slug: 'custom-alpha-spec',
          workspaceId: 'ws-beta',
          manifest: {
            id: 'custom-alpha-spec',
            slug: 'custom-alpha-spec',
            name: 'Hijacked By Beta',
            category: '自定义品牌',
            description: 'Attempted cross-tenant overwrite',
            swatch: { bg: '#000000', ink: '#ffffff', accent: '#ff0000' },
            files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
            hasComponentsHtml: true,
            isCustom: true,
          },
          designMd: '# Hijacked',
          tokensCss: ':root { --accent: #ff0000; }',
          componentsHtml: '<div>Hijacked</div>',
        }),
      /Forbidden/
    );

    await assert.rejects(
      () => deleteCustomDsRecord('custom-alpha-spec', 'ws-beta'),
      /Forbidden/
    );

    assert.equal(
      await getCustomDsRecord('custom-alpha-spec', 'ws-beta'),
      null,
      'getCustomDsRecord must enforce read isolation against cross-workspace access'
    );
    assert.equal(
      await getCustomDsRecord('custom-alpha-spec', '__public__'),
      null,
      'getCustomDsRecord must reject unauthenticated __public__ reads'
    );
    const alphaScoped = await getCustomDsRecord('custom-alpha-spec', 'ws-alpha');
    assert.ok(alphaScoped);
    assert.equal(alphaScoped.workspaceId, 'ws-alpha');

    const alphaRecord = await getCustomDsRecord('custom-alpha-spec');
    assert.ok(alphaRecord);
    assert.equal(alphaRecord.workspaceId, 'ws-alpha');
    assert.equal(alphaRecord.manifest.name, 'Alpha Secret Brand');

    await upsertDsSubscription({
      id: 'sub-alpha-1',
      workspaceId: 'ws-alpha',
      name: 'Alpha Tokens Feed',
      url: 'https://tokens.alpha.example/catalog.json',
      autoSync: false,
      status: 'synced',
      itemCount: 1,
      syncedSlugs: ['custom-alpha-spec'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    await assert.rejects(
      () =>
        upsertDsSubscription({
          id: 'sub-alpha-1',
          workspaceId: 'ws-beta',
          name: 'Beta Hijacked Feed',
          url: 'https://evil.beta.example/catalog.json',
          autoSync: true,
          status: 'synced',
          itemCount: 0,
          syncedSlugs: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      /Forbidden/
    );

    const alphaSub = await getDsSubscription('sub-alpha-1', 'ws-alpha');
    assert.ok(alphaSub);
    assert.equal(alphaSub.workspaceId, 'ws-alpha');
    assert.equal(alphaSub.url, 'https://tokens.alpha.example/catalog.json');
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('All local .hidesign-data runtime persistence stores enforce 0600 owner-only file permissions', async () => {
  if (process.platform === 'win32') return;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-perms-audit-'));
  const prevEnv: Record<string, string | undefined> = {
    HIDESIGN_DATA_DIR: process.env.HIDESIGN_DATA_DIR,
    DATABASE_URL: process.env.DATABASE_URL,
    HIDESIGN_AUTH_MODE: process.env.HIDESIGN_AUTH_MODE,
    HIDESIGN_ALLOW_SIGNUP: process.env.HIDESIGN_ALLOW_SIGNUP,
    HIDESIGN_ACCESS_PASSWORD: process.env.HIDESIGN_ACCESS_PASSWORD,
    HIDESIGN_ENCRYPTION_KEY: process.env.HIDESIGN_ENCRYPTION_KEY,
    SMTP_HOST: process.env.SMTP_HOST,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
  };

  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;
  delete process.env.SMTP_HOST;
  delete process.env.RESEND_API_KEY;
  process.env.HIDESIGN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef';

  try {
    // 1. Auth store + Vault + Projects + Blobs + Notifications + Outbox + Subscriptions + Usage + Custom DS
    process.env.HIDESIGN_AUTH_MODE = 'accounts';
    process.env.HIDESIGN_ALLOW_SIGNUP = 'true';
    const reg = await registerUser({
      email: 'owner@perms.test',
      password: 'StrongPassword123!',
      name: 'Owner',
    });
    const ws = reg.user.workspaceId;

    await saveWorkspaceByokSecret(ws, {
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'sk-test-perm-check-123456',
    });

    const proj = await createNewProject('Perms Project', 'Brief', { workspaceId: ws });
    await flushPendingProjectStoreWrites(tmpDir);

    const blobStore = new LocalBlobStorage(path.join(tmpDir, 'blobs'));
    await blobStore.putObject(`${ws}/${proj.id}/index.html`, '<!doctype html><html></html>');
    // Verify overwriting a pre-existing 0644 blob still enforces 0600 via atomic temp+rename
    const blobAbsPath = path.join(tmpDir, `blobs/${ws}/${proj.id}/index.html`);
    await fs.chmod(blobAbsPath, 0o644);
    await blobStore.putObject(`${ws}/${proj.id}/index.html`, '<!doctype html><html>updated</html>');

    await createNotifications([
      {
        userId: reg.user.id,
        workspaceId: ws,
        type: 'comment_mention',
        title: 'Test',
        body: 'Hello',
        actorName: 'Peer',
      },
    ]);

    await sendMail({
      to: 'owner@perms.test',
      subject: 'Local outbox test',
      text: 'Body',
    });

    await upsertDsSubscription({
      id: 'sub-perm-1',
      workspaceId: ws,
      name: 'Internal Tokens',
      url: 'https://tokens.example.com/catalog.json',
      autoSync: false,
      status: 'synced',
      itemCount: 1,
      syncedSlugs: ['custom-perm-ds'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    await recordPersistentWorkspaceUsage(ws, 100);

    await upsertCustomDsRecord({
      slug: 'custom-perm-ds',
      workspaceId: ws,
      manifest: {
        id: 'custom-perm-ds',
        slug: 'custom-perm-ds',
        name: 'Perm DS',
        category: '自定义品牌',
        description: 'Perm check',
        swatch: { bg: '#ffffff', ink: '#111111', accent: '#111111' },
        files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
        hasComponentsHtml: true,
        isCustom: true,
      },
      designMd: '# Perm DS',
      tokensCss: ':root { --bg: #fff; }',
      componentsHtml: '<div>Perm</div>',
    });

    // 2. Password-mode revocation store
    process.env.HIDESIGN_AUTH_MODE = 'password';
    process.env.HIDESIGN_ACCESS_PASSWORD = 'GatePassword123!';
    const unlocked = unlockWithAccessPassword('GatePassword123!');
    await revokeSessionToken(unlocked.token);

    // 3. Active agent runs journal
    resetAgentRunManagerForTests('boot-perms');
    let releaseRun!: () => void;
    const gate = new Promise<void>((r) => {
      releaseRun = r;
    });
    const started = startAgentRun({
      project: proj,
      request: { projectId: proj.id, stage: 'idea', prompt: 'Private prompt' },
      workspaceId: ws,
      journalDataRoot: tmpDir,
      executeRun: async () => {
        await gate;
        throw new Error('done');
      },
      persistProject: async (_b, res) => res.project,
    });
    await globalThis.__hidesignAgentRunManager?.journalWriteChain;

    const expectedFiles = [
      'auth.json',
      'vault.json',
      'projects.json',
      `blobs/${ws}/${proj.id}/index.html`,
      'notifications.json',
      'mail-outbox.json',
      'design-system-subscriptions.json',
      'usage.json',
      'custom-design-systems/custom-perm-ds/manifest.json',
      'custom-design-systems/custom-perm-ds/meta.json',
      'custom-design-systems/custom-perm-ds/DESIGN.md',
      'custom-design-systems/custom-perm-ds/tokens.css',
      'custom-design-systems/custom-perm-ds/components.html',
      'revoked-password-tokens.json',
      'active-agent-runs.json',
    ];

    for (const rel of expectedFiles) {
      const st = await fs.stat(path.join(tmpDir, rel));
      assert.equal(
        st.mode & 0o077,
        0,
        `Expected 0600 owner-only permissions on "${rel}", got mode 0${(st.mode & 0o777).toString(8)}`
      );
    }

    const expectedDirs = [
      'blobs',
      `blobs/${ws}`,
      `blobs/${ws}/${proj.id}`,
      'custom-design-systems',
      'custom-design-systems/custom-perm-ds',
    ];
    for (const relDir of expectedDirs) {
      const dirStat = await fs.stat(path.join(tmpDir, relDir));
      assert.equal(
        dirStat.mode & 0o077,
        0,
        `Expected 0700 owner-only directory permissions on "${relDir}", got mode 0${(dirStat.mode & 0o777).toString(8)}`
      );
    }

    await cancelAgentRun(started.run.runId, ws, { journalDataRoot: tmpDir });
    releaseRun();
    await new Promise((r) => setImmediate(r));
    await globalThis.__hidesignAgentRunManager?.journalWriteChain;
  } finally {
    await globalThis.__hidesignAgentRunManager?.journalWriteChain?.catch(() => undefined);
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('register-ts-loader automatically isolates bare node --test runs from live .hidesign-data and live service env vars', async () => {
  const tmpScriptDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-loader-probe-'));
  const probeTestPath = path.join(tmpScriptDir, 'probe.test.ts');
  const reportFilePath = path.join(tmpScriptDir, 'report.json');

  await fs.writeFile(
    probeTestPath,
    `
import test from 'node:test';
import fs from 'node:fs';
import { resolveDataRoot, createNewProject } from ${JSON.stringify(path.join(REPO_ROOT, 'packages/db/src/index.ts'))};

test('probe worker isolation', async () => {
  const dataRoot = resolveDataRoot();
  await createNewProject('Isolated Probe', 'Brief');
  fs.writeFileSync(
    ${JSON.stringify(reportFilePath)},
    JSON.stringify({
      dataRoot,
      hasDbUrl: Boolean(process.env.DATABASE_URL),
      hasPgPass: Boolean(process.env.POSTGRES_PASSWORD),
      hasMinioPass: Boolean(process.env.MINIO_ROOT_PASSWORD),
      hasRedisUrl: Boolean(process.env.REDIS_URL),
      hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
      hasGithubToken: Boolean(process.env.GITHUB_TOKEN),
      hasNpmToken: Boolean(process.env.NPM_TOKEN),
      hasS3Endpoint: Boolean(process.env.S3_ENDPOINT),
      hasSmtpPass: Boolean(process.env.SMTP_PASS),
      hasHidesignEncKey: Boolean(process.env.HIDESIGN_ENCRYPTION_KEY),
      hasHidesignAccessPass: Boolean(process.env.HIDESIGN_ACCESS_PASSWORD),
      hasHidesignAuthMode: Boolean(process.env.HIDESIGN_AUTH_MODE),
      hasAnthropicAuthToken: Boolean(process.env.ANTHROPIC_AUTH_TOKEN),
      hasOpenAiBaseUrl: Boolean(process.env.OPENAI_BASE_URL),
      codexHome: process.env.CODEX_HOME || '',
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || '',
    }),
    'utf8'
  );
});
`,
    'utf8'
  );

  try {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: 'postgres://live:secret@127.0.0.1:1/do_not_connect',
      POSTGRES_PASSWORD: 'live-pg-password',
      MINIO_ROOT_PASSWORD: 'live-minio-password',
      REDIS_URL: 'redis://:secret@127.0.0.1:1',
      OPENAI_API_KEY: 'sk-test-fixture-openai',
      OPENAI_BASE_URL: 'https://llm-gateway.example.com/v1',
      ANTHROPIC_AUTH_TOKEN: 'ant-live-token-fixture',
      GITHUB_TOKEN: 'ghp_test_fixture_github',
      NPM_TOKEN: 'npm_test_fixture',
      S3_ENDPOINT: 'https://live-s3.example.com',
      SMTP_PASS: 'live-smtp-password',
      HIDESIGN_ENCRYPTION_KEY: 'live-hidesign-encryption-key-fixture-32b',
      HIDESIGN_ACCESS_PASSWORD: 'live-hidesign-access-password',
      HIDESIGN_AUTH_MODE: 'accounts',
      CODEX_HOME: path.join(os.homedir(), '.codex'),
      CLAUDE_CONFIG_DIR: path.join(os.homedir(), '.claude'),
    };
    delete childEnv.HIDESIGN_DATA_DIR;
    delete childEnv.HIDESIGN_ALLOW_TEST_LIVE_SERVICES;
    delete childEnv.NODE_TEST_CONTEXT;

    execFileSync(
      process.execPath,
      ['--import', path.join(REPO_ROOT, 'scripts/register-ts-loader.mjs'), '--test', probeTestPath],
      {
        cwd: REPO_ROOT,
        env: childEnv,
        stdio: 'pipe',
      }
    );

    const report = JSON.parse(await fs.readFile(reportFilePath, 'utf8')) as {
      dataRoot: string;
      hasDbUrl: boolean;
      hasPgPass: boolean;
      hasMinioPass: boolean;
      hasRedisUrl: boolean;
      hasOpenAiKey: boolean;
      hasGithubToken: boolean;
      hasNpmToken: boolean;
      hasS3Endpoint: boolean;
      hasSmtpPass: boolean;
      hasHidesignEncKey: boolean;
      hasHidesignAccessPass: boolean;
      hasHidesignAuthMode: boolean;
      hasAnthropicAuthToken: boolean;
      hasOpenAiBaseUrl: boolean;
      codexHome: string;
      claudeConfigDir: string;
    };

    const liveRepoDataRoot = path.join(REPO_ROOT, '.hidesign-data');
    assert.notEqual(
      path.resolve(report.dataRoot),
      path.resolve(liveRepoDataRoot),
      'Bare --test run must never resolve to <repo>/.hidesign-data'
    );
    assert.ok(
      path.basename(report.dataRoot).startsWith('hidesign-test-worker-'),
      `Expected ephemeral hidesign-test-worker-* dir, got: ${report.dataRoot}`
    );
    assert.equal(report.hasDbUrl, false, 'Live DATABASE_URL must be scrubbed in test worker');
    assert.equal(report.hasPgPass, false, 'Live POSTGRES_PASSWORD must be scrubbed in test worker');
    assert.equal(report.hasMinioPass, false, 'Live MINIO_ROOT_PASSWORD must be scrubbed in test worker');
    assert.equal(report.hasRedisUrl, false, 'Live REDIS_URL must be scrubbed in test worker');
    assert.equal(report.hasOpenAiKey, false, 'Live OPENAI_API_KEY must be scrubbed in test worker');
    assert.equal(report.hasGithubToken, false, 'Live GITHUB_TOKEN must be scrubbed in test worker');
    assert.equal(report.hasNpmToken, false, 'Live NPM_TOKEN must be scrubbed in test worker');
    assert.equal(report.hasS3Endpoint, false, 'Live S3_ENDPOINT must be scrubbed in test worker');
    assert.equal(report.hasSmtpPass, false, 'Live SMTP_PASS must be scrubbed in test worker');
    assert.equal(report.hasHidesignEncKey, false, 'Live HIDESIGN_ENCRYPTION_KEY must be scrubbed in test worker');
    assert.equal(report.hasHidesignAccessPass, false, 'Live HIDESIGN_ACCESS_PASSWORD must be scrubbed in test worker');
    assert.equal(report.hasHidesignAuthMode, false, 'Ambient HIDESIGN_AUTH_MODE must be scrubbed in test worker');
    assert.equal(report.hasAnthropicAuthToken, false, 'Live ANTHROPIC_AUTH_TOKEN must be scrubbed in test worker');
    assert.equal(report.hasOpenAiBaseUrl, false, 'Live OPENAI_BASE_URL must be scrubbed in test worker');
    assert.notEqual(
      path.resolve(report.codexHome),
      path.resolve(path.join(os.homedir(), '.codex')),
      'Test worker CODEX_HOME must be isolated from host ~/.codex'
    );
    assert.notEqual(
      path.resolve(report.claudeConfigDir),
      path.resolve(path.join(os.homedir(), '.claude')),
      'Test worker CLAUDE_CONFIG_DIR must be isolated from host ~/.claude'
    );
    assert.equal(
      fsSync.existsSync(report.dataRoot),
      false,
      'Ephemeral test-worker data directory must be cleaned up on process exit'
    );
  } finally {
    await fs.rm(tmpScriptDir, { recursive: true, force: true });
  }
});
