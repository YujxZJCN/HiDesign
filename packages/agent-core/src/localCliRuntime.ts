import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  getAiProviderLabel,
  parseEnvBooleanFlag,
  resolveAuthMode,
  type LocalCliProviderId,
  type LocalCliRuntimeStatus,
  type LocalRuntimesResponse,
} from '@hidesign/shared';
import { ensureHealthyNodeTlsStore, sanitizeDeadProxyAndCaEnv } from './networkTransport';

export interface LocalCliAccessPolicy {
  allowed: boolean;
  reason?: string;
}

/**
 * Controls host Codex / Claude CLI execution cleanly decoupled via `HIDESIGN_ENABLE_LOCAL_CLI`:
 * - `HIDESIGN_ENABLE_LOCAL_CLI=true|1|on|yes` explicitly enables local CLI in any auth mode.
 * - `HIDESIGN_ENABLE_LOCAL_CLI=false|0|off|no` explicitly disables local CLI in any auth mode.
 * - When unset/empty: enabled by default in single-owner modes (`none` / `password`),
 *   and disabled by default in multi-account mode (`accounts` / legacy `HIDESIGN_REQUIRE_AUTH=true`).
 */
export function getLocalCliAccessPolicy(
  env: NodeJS.ProcessEnv = process.env
): LocalCliAccessPolicy {
  const parsed = parseEnvBooleanFlag(env.HIDESIGN_ENABLE_LOCAL_CLI);
  if (parsed === true) {
    return { allowed: true };
  }
  if (parsed === false) {
    return {
      allowed: false,
      reason: '服务端已禁用本地 CLI 接入（HIDESIGN_ENABLE_LOCAL_CLI=false）',
    };
  }
  if (resolveAuthMode(env) === 'accounts') {
    return {
      allowed: false,
      reason:
        '多租户 / 团队账号模式下默认禁用宿主机本地 CLI（如需启用请显式设置 HIDESIGN_ENABLE_LOCAL_CLI=true）',
    };
  }
  return { allowed: true };
}

const STRIPPED_EXACT_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
  'DATABASE_URL',
  'DIRECT_URL',
  'POSTGRES_URL',
  'MONGODB_URI',
  'PGPASSWORD',
  'PGUSER',
  'POSTGRES_PASSWORD',
  'POSTGRES_USER',
  'POSTGRES_DB',
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_REGION',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'REDIS_URL',
  'KV_URL',
  'RESEND_API_KEY',
  'RESEND_API_BASE_URL',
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
  'STRIPE_SECRET_KEY',
  'AUTH_SECRET',
  'NEXTAUTH_SECRET',
  'JWT_SECRET',
  'SESSION_SECRET',
  'COOKIE_SECRET',
  'WEBHOOK_SECRET',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
]);

const BROWSER_ALLOWED_EXACT_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'TZ',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'FONTCONFIG_FILE',
  'FONTCONFIG_PATH',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'PROGRAMFILES',
  'ProgramFiles',
  'PROGRAMFILES(X86)',
  'ProgramFiles(x86)',
  'PROGRAMW6432',
  'ProgramW6432',
  'COMMONPROGRAMFILES',
  'CommonProgramFiles',
  'HOMEDRIVE',
  'HOMEPATH',
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'CURL_CA_BUNDLE',
]);

function mergeNoProxyLoopback(existing: string | undefined): string {
  const items = (existing || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const lower = new Set(items.map((s) => s.toLowerCase()));
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    if (!lower.has(host)) {
      items.push(host);
      lower.add(host);
    }
  }
  return items.join(',');
}

/**
 * Constructs a strictly sanitized environment for spawning local Codex / Claude CLI subprocesses:
 * - Strips all `HIDESIGN_*` secrets & config vars, cloud `*_API_KEY`/`*_SECRET_KEY` secrets, DB/S3/MinIO/Redis/Git tokens, and `NODE_OPTIONS`.
 * - Preserves user's `HOME`, `PATH`, `LANG`, proxy settings, and `CODEX_HOME` / `CLAUDE_CONFIG_DIR` for local auth.
 * - Ensures `NO_PROXY` / `no_proxy` always bypasses loopback (`127.0.0.1`, `localhost`, `::1`) so local MCP works behind proxies.
 * - Injects `extraEnv` (e.g. per-run ephemeral MCP bearer token) only AFTER stripping host env vars.
 */
export function buildSanitizedCliEnv(
  extraEnv?: Record<string, string>,
  baseEnv: Record<string, string | undefined> = process.env
): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (k.startsWith('HIDESIGN_')) continue;
    if (k.startsWith('SMTP_')) continue;
    if (k.startsWith('POSTGRES_')) continue;
    if (k.startsWith('MINIO_')) continue;
    if (k.startsWith('S3_')) continue;
    if (k.startsWith('UPSTASH_')) continue;
    if (k.startsWith('REDIS_')) continue;
    if (k.startsWith('KV_REST_API_')) continue;
    if (k.startsWith('RESEND_')) continue;
    if (STRIPPED_EXACT_ENV_KEYS.has(k)) continue;
    if (/_(?:API_KEY|SECRET_KEY|PRIVATE_KEY|SERVICE_ROLE_KEY)$/i.test(k)) continue;
    out[k] = v;
  }

  // Ensure common local user bin paths exist even when Next.js runs from a minimal GUI PATH
  const extraPaths = [
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const currentParts = (out.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of extraPaths) {
    if (!currentParts.includes(dir)) {
      currentParts.push(dir);
    }
  }
  out.PATH = currentParts.join(path.delimiter);

  const mergedNoProxy = mergeNoProxyLoopback(out.NO_PROXY || out.no_proxy);
  out.NO_PROXY = mergedNoProxy;
  out.no_proxy = mergedNoProxy;

  // Strip non-existent CA bundle paths and partial SSL_CERT_FILE overrides from CLI env
  ensureHealthyNodeTlsStore(out as NodeJS.ProcessEnv);

  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      out[k] = v;
    }
  }
  return out as NodeJS.ProcessEnv;
}

/**
 * Strict allowlist-based environment builder for headless Chrome/Chromium child processes
 * rendering untrusted external URLs (`websiteBrowserCapture.ts`):
 * - Passes ONLY OS runtime, display/font/locale (`LC_*`, `XDG_*`), proxy, and TLS CA variables.
 * - Blocks 100% of server credentials, tokens, secrets, database/cache URIs, and local CLI homes
 *   regardless of variable naming convention.
 */
export function buildSanitizedBrowserEnv(
  baseEnv: Record<string, string | undefined> = process.env
): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (
      BROWSER_ALLOWED_EXACT_ENV_KEYS.has(k) ||
      k.startsWith('LC_') ||
      k.startsWith('XDG_')
    ) {
      out[k] = v;
    }
  }

  const extraPaths = [
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const currentParts = (out.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of extraPaths) {
    if (!currentParts.includes(dir)) {
      currentParts.push(dir);
    }
  }
  out.PATH = currentParts.join(path.delimiter);

  const mergedNoProxy = mergeNoProxyLoopback(out.NO_PROXY || out.no_proxy);
  out.NO_PROXY = mergedNoProxy;
  out.no_proxy = mergedNoProxy;

  ensureHealthyNodeTlsStore(out as NodeJS.ProcessEnv);
  return out as NodeJS.ProcessEnv;
}

/**
 * Async variant of `buildSanitizedCliEnv` used right before spawning `codex` / `claude` processes:
 * also drops dead loopback `HTTP(S)_PROXY` / `ALL_PROXY` ports (e.g. stale IDE wrapper ports) so
 * local CLIs do not fail with `ECONNREFUSED`.
 */
export async function buildLiveSanitizedCliEnv(
  extraEnv?: Record<string, string>,
  baseEnv: Record<string, string | undefined> = process.env
): Promise<NodeJS.ProcessEnv> {
  const env = buildSanitizedCliEnv(undefined, baseEnv);
  await sanitizeDeadProxyAndCaEnv(env);
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      env[k] = v;
    }
  }
  return env;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    if (!stat.isFile()) return false;
    await fs.access(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveLocalCliBinary(
  provider: LocalCliProviderId,
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  const override =
    provider === 'local-codex'
      ? env.HIDESIGN_CODEX_BIN?.trim()
      : env.HIDESIGN_CLAUDE_BIN?.trim();
  const binName = provider === 'local-codex' ? 'codex' : 'claude';

  const targetBinName = override || binName;

  if (override && (path.isAbsolute(override) || override.includes(path.sep))) {
    return (await isExecutableFile(override)) ? override : null;
  }

  const searchDirs = Array.from(
    new Set(
      [
        ...(env.PATH || '').split(path.delimiter),
        path.join(os.homedir(), '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ].filter(Boolean)
    )
  );

  for (const dir of searchDirs) {
    const full = path.join(dir, targetBinName);
    if (await isExecutableFile(full)) {
      return full;
    }
  }
  return null;
}

async function runQuickCommand(
  binary: string,
  args: string[],
  timeoutMs = 5000
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  const cliEnv = await buildLiveSanitizedCliEnv();
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      {
        cwd: os.tmpdir(),
        env: cliEnv,
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const exitCode =
            typeof (err as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
              ? ((err as unknown as { code: number }).code ?? 1)
              : null;
          resolve({
            ok: false,
            code: exitCode,
            stdout: String(stdout || ''),
            stderr: String(stderr || err.message || ''),
          });
          return;
        }
        resolve({
          ok: true,
          code: 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      }
    );
  });
}

function stripAnsiControl(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
}

export function parseCodexLoginStatusOutput(
  stdout: string,
  stderr: string,
  exitOk: boolean
): { authenticated: boolean; authDetail?: string } {
  const combined = stripAnsiControl(`${stdout}\n${stderr}`).trim();
  const loggedInLine = combined
    .split('\n')
    .map((l) => l.trim())
    .find((l) => /logged in/i.test(l) && !/not logged in/i.test(l));
  if (exitOk && loggedInLine) {
    return { authenticated: true, authDetail: loggedInLine };
  }
  if (loggedInLine) {
    return { authenticated: true, authDetail: loggedInLine };
  }
  const reasonLine = combined
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  return { authenticated: false, authDetail: reasonLine || undefined };
}

export function parseClaudeAuthStatusOutput(raw: string): {
  authenticated: boolean;
  authDetail?: string;
} {
  const cleaned = stripAnsiControl(raw).trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as {
        loggedIn?: boolean;
        authMethod?: string;
        apiProvider?: string;
        email?: string;
        subscriptionType?: string;
      };
      const authenticated = Boolean(parsed.loggedIn);
      const detailParts = [
        parsed.authMethod && parsed.authMethod !== 'none' ? parsed.authMethod : '',
        parsed.subscriptionType || '',
        parsed.email || '',
      ].filter(Boolean);
      return {
        authenticated,
        authDetail:
          detailParts.join(' · ') || (authenticated ? '已登录 Claude 账户' : '未登录'),
      };
    } catch {
      // fall through to text heuristic
    }
  }
  if (/logged\s*in/i.test(cleaned) && !/not\s*logged\s*in|"loggedIn"\s*:\s*false/i.test(cleaned)) {
    return { authenticated: true, authDetail: '已登录 Claude 账户' };
  }
  return { authenticated: false, authDetail: '未登录' };
}

async function readCodexLocalModelHints(): Promise<{
  defaultModel?: string;
  suggestedModels?: string[];
}> {
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  let defaultModel: string | undefined;
  try {
    const toml = await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8');
    // Match top-level `model = "..."` before any `[section]`
    const topSection = toml.split(/^\s*\[/m)[0] || '';
    const match = topSection.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    if (match?.[1]?.trim()) {
      defaultModel = match[1].trim();
    }
  } catch {
    // optional
  }

  let suggestedModels: string[] | undefined;
  try {
    const cacheRaw = await fs.readFile(path.join(codexHome, 'models_cache.json'), 'utf8');
    const parsed = JSON.parse(cacheRaw) as {
      models?: Array<{ slug?: string; id?: string; visibility?: string }>;
    };
    const slugs = (parsed.models || [])
      .filter((m) => !m.visibility || m.visibility === 'list')
      .map((m) => (m.slug || m.id || '').trim())
      .filter(Boolean);
    const dedup = Array.from(new Set([defaultModel, ...slugs].filter((s): s is string => Boolean(s)))).slice(
      0,
      6
    );
    if (dedup.length > 0) {
      suggestedModels = dedup;
    }
  } catch {
    if (defaultModel) {
      suggestedModels = [defaultModel];
    }
  }

  return { defaultModel, suggestedModels };
}

const TOML_BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Extracts configured third-party `[mcp_servers.<name>]` identifiers from Codex's `config.toml`
 * (excluding `hidesign`) so per-run `codex app-server` sessions can disable unrelated user MCP
 * servers via `-c mcp_servers.<name>.enabled=false` without modifying user config files.
 */
export function parseCodexMcpServerNamesFromToml(toml: string): string[] {
  const names = new Set<string>();
  const lines = toml.split(/\r?\n/);
  let inBareMcpServersSection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.startsWith('[')) {
      // Table header: [mcp_servers], [mcp_servers.foo], [mcp_servers."foo.bar".env], etc.
      const headerMatch = line.match(/^\[\s*([^\]]+?)\s*\]/);
      if (!headerMatch) {
        inBareMcpServersSection = false;
        continue;
      }
      const header = headerMatch[1].trim();
      if (header === 'mcp_servers') {
        inBareMcpServersSection = true;
        continue;
      }
      inBareMcpServersSection = false;
      const subMatch = header.match(
        /^mcp_servers\s*\.\s*(?:"([^"\\\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))/
      );
      const serverName = (subMatch?.[1] || subMatch?.[2] || subMatch?.[3] || '').trim();
      if (serverName && serverName !== 'hidesign') {
        names.add(serverName);
      }
      continue;
    }

    if (inBareMcpServersSection) {
      // Inline table under `[mcp_servers]`: e.g. `foo = { command = "..." }` or `"foo.bar" = { ... }`
      const inlineMatch = line.match(
        /^(?:"([^"\\\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))\s*=\s*\{/
      );
      const serverName = (inlineMatch?.[1] || inlineMatch?.[2] || inlineMatch?.[3] || '').trim();
      if (serverName && serverName !== 'hidesign') {
        names.add(serverName);
      }
    }
  }

  return Array.from(names);
}

export function formatCodexMcpDisableOverride(serverName: string): string {
  const key = TOML_BARE_KEY_RE.test(serverName) ? serverName : JSON.stringify(serverName);
  return `mcp_servers.${key}.enabled=false`;
}

export async function readCodexConfiguredMcpServerNames(
  codexHomeOverride?: string
): Promise<string[]> {
  const codexHome =
    codexHomeOverride?.trim() ||
    process.env.CODEX_HOME?.trim() ||
    path.join(os.homedir(), '.codex');
  try {
    const toml = await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8');
    return parseCodexMcpServerNamesFromToml(toml);
  } catch {
    return [];
  }
}

function extractVersionString(raw: string): string | undefined {
  const cleaned = stripAnsiControl(raw).trim();
  const match = cleaned.match(/\b(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)\b/);
  return match?.[1] || cleaned.split('\n')[0]?.trim().slice(0, 40) || undefined;
}

export async function detectSingleLocalCliRuntime(
  provider: LocalCliProviderId
): Promise<LocalCliRuntimeStatus> {
  const policy = getLocalCliAccessPolicy();
  const binary = provider === 'local-codex' ? 'codex' : 'claude';
  const label = getAiProviderLabel(provider);
  const loginHint =
    provider === 'local-codex'
      ? '请在终端运行 `codex login` 完成授权登录'
      : '请在终端运行 `claude auth login` 完成授权登录';

  if (!policy.allowed) {
    return {
      provider,
      label,
      binary,
      enabled: false,
      installed: false,
      authenticated: false,
      loginHint,
      reason: policy.reason,
    };
  }

  const binaryPath = await resolveLocalCliBinary(provider);
  if (!binaryPath) {
    return {
      provider,
      label,
      binary,
      enabled: true,
      installed: false,
      authenticated: false,
      loginHint:
        provider === 'local-codex'
          ? '未检测到 `codex` 命令，请先安装 Codex CLI 后运行 `codex login`'
          : '未检测到 `claude` 命令，请先安装 Claude Code CLI 后运行 `claude auth login`',
      reason: `未在系统 PATH 中找到 ${binary} 可执行文件`,
    };
  }

  if (provider === 'local-codex') {
    const [verRes, loginRes, modelHints] = await Promise.all([
      runQuickCommand(binaryPath, ['--version'], 4000),
      runQuickCommand(binaryPath, ['login', 'status'], 5000),
      readCodexLocalModelHints(),
    ]);
    const version = extractVersionString(verRes.stdout || verRes.stderr);
    const login = parseCodexLoginStatusOutput(loginRes.stdout, loginRes.stderr, loginRes.ok);
    return {
      provider,
      label,
      binary,
      enabled: true,
      installed: true,
      authenticated: login.authenticated,
      binaryPath,
      version,
      authDetail: login.authDetail,
      defaultModel: modelHints.defaultModel,
      suggestedModels: modelHints.suggestedModels,
      loginHint,
      ...(login.authenticated ? {} : { reason: '尚未登录 Codex CLI' }),
    };
  }

  const [verRes, authRes] = await Promise.all([
    runQuickCommand(binaryPath, ['--version'], 4000),
    runQuickCommand(binaryPath, ['auth', 'status'], 5000),
  ]);
  const version = extractVersionString(verRes.stdout || verRes.stderr);
  const auth = parseClaudeAuthStatusOutput(`${authRes.stdout}\n${authRes.stderr}`);
  return {
    provider,
    label,
    binary,
    enabled: true,
    installed: true,
    authenticated: auth.authenticated,
    binaryPath,
    version,
    authDetail: auth.authDetail,
    suggestedModels: ['sonnet', 'opus'],
    loginHint,
    ...(auth.authenticated ? {} : { reason: '尚未登录 Claude Code' }),
  };
}

let cachedRuntimes: { expiresAt: number; data: LocalRuntimesResponse } | null = null;
const RUNTIME_CACHE_TTL_MS = 15_000;

export async function detectLocalCliRuntimes(opts?: {
  forceRefresh?: boolean;
}): Promise<LocalRuntimesResponse> {
  const policy = getLocalCliAccessPolicy();
  if (!policy.allowed) {
    return {
      enabled: false,
      disabledReason: policy.reason,
      runtimes: [
        {
          provider: 'local-codex',
          label: getAiProviderLabel('local-codex'),
          binary: 'codex',
          enabled: false,
          installed: false,
          authenticated: false,
          loginHint: '请在终端运行 `codex login` 完成授权登录',
          reason: policy.reason,
        },
        {
          provider: 'local-claude',
          label: getAiProviderLabel('local-claude'),
          binary: 'claude',
          enabled: false,
          installed: false,
          authenticated: false,
          loginHint: '请在终端运行 `claude auth login` 完成授权登录',
          reason: policy.reason,
        },
      ],
      checkedAt: new Date().toISOString(),
    };
  }

  const now = Date.now();
  if (!opts?.forceRefresh && cachedRuntimes && cachedRuntimes.expiresAt > now) {
    return cachedRuntimes.data;
  }

  const [codex, claude] = await Promise.all([
    detectSingleLocalCliRuntime('local-codex'),
    detectSingleLocalCliRuntime('local-claude'),
  ]);
  const data: LocalRuntimesResponse = {
    enabled: true,
    runtimes: [codex, claude],
    checkedAt: new Date().toISOString(),
  };
  cachedRuntimes = { expiresAt: now + RUNTIME_CACHE_TTL_MS, data };
  return data;
}

export function clearLocalCliRuntimeCacheForTests(): void {
  cachedRuntimes = null;
}
