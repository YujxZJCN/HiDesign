import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { CoreMessage } from 'ai';
import {
  LOCAL_CLI_DEFAULT_MODEL,
  type LocalCliProviderId,
} from '@hidesign/shared';
import {
  buildLiveSanitizedCliEnv,
  formatCodexMcpDisableOverride,
  getLocalCliAccessPolicy,
  readCodexConfiguredMcpServerNames,
  resolveLocalCliBinary,
} from './localCliRuntime';
import type { RunningLocalMcpServer } from './localMcpServer';

const MAX_CLI_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_CLI_IMAGES = 6;
const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_CLI_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/;

/**
 * Disables host shell execution, user plugins, hooks, computer-use, browser-use, apps,
 * and sub-agent spawning in Codex CLI sessions while keeping `code_mode_host` intact
 * (required by codex 0.172+ for deferred MCP tool invocation).
 */
const CODEX_ISOLATION_FEATURE_OVERRIDES = [
  'features.apps=false',
  'features.plugins=false',
  'features.hooks=false',
  'features.computer_use=false',
  'features.browser_use=false',
  'features.multi_agent=false',
  'features.shell_tool=false',
  'features.unified_exec=false',
] as const;

export interface LocalCliImageInput {
  /** Data URL (`data:image/png;base64,...`) or raw Buffer + mimeType */
  dataUrl?: string;
  bytes?: Buffer;
  mimeType?: string;
}

interface MaterializedImage {
  filePath: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  base64: string;
}

export interface LocalCliToolInputStartInfo {
  toolCallId: string;
  toolName: string;
}

export interface LocalCliToolInputJsonDeltaInfo {
  toolCallId: string;
  toolName: string;
  partialJson: string;
}

export interface LocalCliAgentStreamOptions {
  provider: LocalCliProviderId;
  model?: string;
  systemPrompt: string;
  historyMessages: CoreMessage[];
  userText: string;
  images?: LocalCliImageInput[];
  mcpServer: RunningLocalMcpServer;
  allowedToolNames: string[];
  signal?: AbortSignal;
  onTextDelta: (delta: string) => void;
  onThinkingDelta: (delta: string) => void;
  onToolBoundary?: () => void;
  onToolInputStart?: (info: LocalCliToolInputStartInfo) => void;
  onToolInputJsonDelta?: (info: LocalCliToolInputJsonDeltaInfo) => void;
  onActivity?: () => void;
}

export interface LocalCliTextOptions {
  provider: LocalCliProviderId;
  model?: string;
  systemPrompt?: string;
  prompt: string;
  images?: LocalCliImageInput[];
  signal?: AbortSignal;
  timeoutMs?: number;
  onActivity?: () => void;
}

export interface CliTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LocalCliRunResult {
  text: string;
  modelUsed?: string;
  tokenUsage?: CliTokenUsage;
}

function toNonNegInt(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * Normalizes real token usage payloads emitted by Claude Code (`stream-json` `usage` / `modelUsage`)
 * and Codex CLI (`app-server` `thread/tokenUsage/updated` / `turn/completed` and `exec --json` `turn.completed`).
 */
export function extractCliTokenUsage(raw: unknown): CliTokenUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;

  if (obj.total && typeof obj.total === 'object' && !Array.isArray(obj.total)) {
    const inner = extractCliTokenUsage(obj.total);
    if (inner) return inner;
  }
  if (obj.last && typeof obj.last === 'object' && !Array.isArray(obj.last)) {
    const inner = extractCliTokenUsage(obj.last);
    if (inner) return inner;
  }

  const baseInput = toNonNegInt(
    obj.input_tokens ?? obj.inputTokens ?? obj.prompt_tokens ?? obj.promptTokens
  );
  const cacheCreate = toNonNegInt(
    obj.cache_creation_input_tokens ?? obj.cacheCreationInputTokens
  );
  const cacheRead = toNonNegInt(obj.cache_read_input_tokens ?? obj.cacheReadInputTokens);
  const hasAnthropicCacheFields =
    'cache_creation_input_tokens' in obj ||
    'cacheCreationInputTokens' in obj ||
    'cache_read_input_tokens' in obj ||
    'cacheReadInputTokens' in obj;
  const promptTokens = hasAnthropicCacheFields
    ? baseInput + cacheCreate + cacheRead
    : baseInput;

  const baseOutput = toNonNegInt(
    obj.output_tokens ?? obj.outputTokens ?? obj.completion_tokens ?? obj.completionTokens
  );
  const explicitTotal = toNonNegInt(obj.total_tokens ?? obj.totalTokens);
  const summed = promptTokens + baseOutput;
  const totalTokens = explicitTotal > 0 ? Math.max(explicitTotal, summed) : summed;

  if (totalTokens <= 0) return undefined;
  return {
    promptTokens,
    completionTokens: baseOutput,
    totalTokens,
  };
}

function extractClaudeModelUsageMap(rawModelUsage: unknown): CliTokenUsage | undefined {
  if (!rawModelUsage || typeof rawModelUsage !== 'object' || Array.isArray(rawModelUsage)) {
    return undefined;
  }
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  for (const entry of Object.values(rawModelUsage as Record<string, unknown>)) {
    const parsed = extractCliTokenUsage(entry);
    if (parsed) {
      promptTokens += parsed.promptTokens;
      completionTokens += parsed.completionTokens;
      totalTokens += parsed.totalTokens;
    }
  }
  return totalTokens > 0 ? { promptTokens, completionTokens, totalTokens } : undefined;
}

function createAbortError(message = 'Aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function normalizeExplicitCliModel(model?: string | null): string | undefined {
  const trimmed = (model || '').trim();
  if (!trimmed || trimmed.toLowerCase() === LOCAL_CLI_DEFAULT_MODEL) {
    return undefined;
  }
  if (!SAFE_CLI_MODEL_RE.test(trimmed)) {
    throw new Error(`无效的本地 CLI 模型名称：「${trimmed.slice(0, 64)}」`);
  }
  return trimmed;
}

function normalizeImageMime(
  raw: string | undefined
): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null {
  const cleaned = (raw || '').trim().toLowerCase();
  if (cleaned === 'image/png') return 'image/png';
  if (cleaned === 'image/jpeg' || cleaned === 'image/jpg') return 'image/jpeg';
  if (cleaned === 'image/webp') return 'image/webp';
  if (cleaned === 'image/gif') return 'image/gif';
  return null;
}

function extForMime(mime: MaterializedImage['mimeType']): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
  }
}

async function materializeImagesForCli(
  tempDir: string,
  images: LocalCliImageInput[] | undefined
): Promise<MaterializedImage[]> {
  if (!images || images.length === 0) return [];
  const out: MaterializedImage[] = [];

  for (const item of images.slice(0, MAX_CLI_IMAGES)) {
    let mime: MaterializedImage['mimeType'] | null = null;
    let buf: Buffer | null = null;

    if (item.bytes && Buffer.isBuffer(item.bytes)) {
      mime = normalizeImageMime(item.mimeType || 'image/png');
      buf = item.bytes;
    } else if (typeof item.dataUrl === 'string' && item.dataUrl.trim()) {
      const m = item.dataUrl
        .trim()
        .match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
      if (m) {
        mime = normalizeImageMime(m[1]);
        const b64Clean = m[2].replace(/\s+/g, '');
        buf = Buffer.from(b64Clean, 'base64');
      }
    }

    if (!mime || !buf || buf.length === 0 || buf.length > MAX_CLI_IMAGE_BYTES) {
      continue;
    }

    const filePath = path.join(tempDir, `input-img-${out.length}.${extForMime(mime)}`);
    await fs.writeFile(filePath, buf, { mode: 0o600 });
    out.push({
      filePath,
      mimeType: mime,
      base64: buf.toString('base64'),
    });
  }

  return out;
}

export function formatHistoryAndUserPrompt(
  historyMessages: CoreMessage[],
  currentUserText: string
): string {
  const historyLines: string[] = [];
  for (const msg of historyMessages) {
    const roleLabel = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : '';
    if (!roleLabel) continue;
    const text =
      typeof msg.content === 'string'
        ? msg.content.trim()
        : Array.isArray(msg.content)
          ? msg.content
              .map((p) => (typeof p === 'object' && p && 'text' in p ? String(p.text || '') : ''))
              .filter(Boolean)
              .join('\n')
              .trim()
          : '';
    if (!text) continue;
    historyLines.push(`[${roleLabel}]\n${text}`);
  }

  if (historyLines.length === 0) {
    return currentUserText;
  }

  return [
    '<conversation_history>',
    historyLines.join('\n\n'),
    '</conversation_history>',
    '',
    '<current_user_request>',
    currentUserText,
    '</current_user_request>',
  ].join('\n');
}

function appendLocalCliToolContract(systemPrompt: string, allowedToolNames: string[]): string {
  const toolList = allowedToolNames.join(', ');
  const contract = [
    'LOCAL CLI EXECUTION ENVIRONMENT CONTRACT (STRICT):',
    `- You are running inside an isolated empty working directory connected exclusively to the HiDesign MCP server ("hidesign").`,
    `- NEVER run shell commands, inspect local filesystem directories, or write local files. ALL project reads and mutations MUST be performed ONLY via the HiDesign MCP tools (${toolList}).`,
    '- Do NOT narrate internal MCP server names, JSON-RPC details, or sandbox internals to the user.',
  ].join('\n');
  return systemPrompt ? `${systemPrompt}\n\n${contract}` : contract;
}

async function killChildGracefully(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
      resolve();
    };
    child.once('exit', finish);
    child.once('close', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
    }, 1500);
    killTimer.unref();

    const hardTimer = setTimeout(finish, 2500);
    hardTimer.unref();
  });
}

function assertLocalCliEnabledOrThrow(): void {
  const policy = getLocalCliAccessPolicy();
  if (!policy.allowed) {
    throw new Error(policy.reason || '当前环境已禁用本地 CLI 接入');
  }
}

async function requireLocalCliBinary(provider: LocalCliProviderId): Promise<string> {
  assertLocalCliEnabledOrThrow();
  const bin = await resolveLocalCliBinary(provider);
  if (!bin) {
    throw new Error(
      provider === 'local-codex'
        ? 'ENOENT: 未找到本地 codex CLI，请先安装并运行 `codex login`'
        : 'ENOENT: 未找到本地 claude CLI，请先安装 Claude Code 并运行 `claude auth login`'
    );
  }
  return bin;
}

function stripMcpHidesignToolPrefix(rawName: string): string {
  return (rawName || '').trim().replace(/^mcp__hidesign__/, '');
}

export interface LocalCliWarmPoolConfig {
  enabled?: boolean;
  idleTtlMs?: number;
  maxWarmProcesses?: number;
}

export interface LocalCliWarmPoolStats {
  enabled: boolean;
  idleTtlMs: number;
  maxWarmProcesses: number;
  idleCount: number;
  busyCount: number;
  totalSpawned: number;
  warmHits: number;
  idleReclaimed: number;
  evictedCount: number;
}

interface ActiveTurnCodexHandlers {
  onLine: (line: string) => void;
  onStderrActivity: (text: string) => void;
  onUnexpectedClose: (err: Error) => void;
  targetMcp?: RunningLocalMcpServer;
}

interface WarmCodexSession {
  id: string;
  poolKey: string;
  binary: string;
  workDir: string;
  child: ChildProcess;
  proxyServer: http.Server;
  proxyUrl: string;
  proxyToken: string;
  stderrChunks: string[];
  nextRpcId: number;
  activeTurn: ActiveTurnCodexHandlers | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  reusedCount: number;
  lastUsedAt: number;
}

const warmPoolState = {
  enabled: process.env.HIDESIGN_DISABLE_CLI_WARM_POOL !== 'true',
  idleTtlMs: 90_000,
  maxWarmProcesses: 2,
  idleByKey: new Map<string, WarmCodexSession>(),
  busySessions: new Set<WarmCodexSession>(),
  totalSpawned: 0,
  warmHits: 0,
  idleReclaimed: 0,
  evictedCount: 0,
  exitHookRegistered: false,
};

export function configureLocalCliWarmPool(cfg: LocalCliWarmPoolConfig): LocalCliWarmPoolStats {
  if (typeof cfg.enabled === 'boolean') {
    warmPoolState.enabled = cfg.enabled;
  }
  if (typeof cfg.idleTtlMs === 'number' && Number.isFinite(cfg.idleTtlMs) && cfg.idleTtlMs >= 20) {
    warmPoolState.idleTtlMs = Math.trunc(cfg.idleTtlMs);
  }
  if (
    typeof cfg.maxWarmProcesses === 'number' &&
    Number.isFinite(cfg.maxWarmProcesses) &&
    cfg.maxWarmProcesses >= 0
  ) {
    warmPoolState.maxWarmProcesses = Math.trunc(cfg.maxWarmProcesses);
  }
  return getLocalCliWarmPoolStats();
}

export function getLocalCliWarmPoolStats(): LocalCliWarmPoolStats {
  return {
    enabled: warmPoolState.enabled,
    idleTtlMs: warmPoolState.idleTtlMs,
    maxWarmProcesses: warmPoolState.maxWarmProcesses,
    idleCount: warmPoolState.idleByKey.size,
    busyCount: warmPoolState.busySessions.size,
    totalSpawned: warmPoolState.totalSpawned,
    warmHits: warmPoolState.warmHits,
    idleReclaimed: warmPoolState.idleReclaimed,
    evictedCount: warmPoolState.evictedCount,
  };
}

function setSessionHandlesReferenced(session: WarmCodexSession, referenced: boolean): void {
  const method = referenced ? 'ref' : 'unref';
  try {
    session.proxyServer[method]();
  } catch {
    // ignore
  }
  try {
    (session.child as unknown as { ref?: () => void; unref?: () => void })[method]?.();
    (session.child.stdin as unknown as { ref?: () => void; unref?: () => void } | null)?.[method]?.();
    (session.child.stdout as unknown as { ref?: () => void; unref?: () => void } | null)?.[method]?.();
    (session.child.stderr as unknown as { ref?: () => void; unref?: () => void } | null)?.[method]?.();
  } catch {
    // ignore
  }
}

async function destroyWarmCodexSession(
  session: WarmCodexSession,
  reason: 'idle' | 'evict' | 'dispose'
): Promise<void> {
  if (session.closed) return;
  session.closed = true;
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  if (warmPoolState.idleByKey.get(session.poolKey) === session) {
    warmPoolState.idleByKey.delete(session.poolKey);
  }
  warmPoolState.busySessions.delete(session);
  if (reason === 'idle') {
    warmPoolState.idleReclaimed += 1;
  } else if (reason === 'evict') {
    warmPoolState.evictedCount += 1;
  }
  session.activeTurn = null;
  // When an explicit caller awaits session teardown ('dispose' / 'evict'), hold an active
  // event-loop ref until proxyServer.close() + child exit settle so Linux epoll never drains
  // mid-await on previously unref'd idle handles.
  const keepAlive = reason !== 'idle' ? setInterval(() => {}, 30_000) : null;
  if (reason !== 'idle') {
    setSessionHandlesReferenced(session, true);
  }
  try {
    try {
      session.child.stdin?.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      try {
        session.proxyServer.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await killChildGracefully(session.child);
    await fs.rm(session.workDir, { recursive: true, force: true }).catch(() => {});
  } finally {
    if (keepAlive) clearInterval(keepAlive);
  }
}

export async function disposeLocalCliWarmPool(): Promise<void> {
  const all = [
    ...Array.from(warmPoolState.idleByKey.values()),
    ...Array.from(warmPoolState.busySessions.values()),
  ];
  warmPoolState.idleByKey.clear();
  warmPoolState.busySessions.clear();
  await Promise.all(all.map((s) => destroyWarmCodexSession(s, 'dispose')));
}

function ensureWarmPoolExitHook(): void {
  if (warmPoolState.exitHookRegistered) return;
  warmPoolState.exitHookRegistered = true;
  process.once('exit', () => {
    for (const s of [
      ...Array.from(warmPoolState.idleByKey.values()),
      ...Array.from(warmPoolState.busySessions.values()),
    ]) {
      try {
        if (s.child.exitCode === null && s.child.signalCode === null) {
          s.child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
      try {
        fsSync.rmSync(s.workDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });
}

function isWarmSessionHealthy(session: WarmCodexSession): boolean {
  return (
    !session.closed &&
    session.child.exitCode === null &&
    session.child.signalCode === null &&
    Boolean(session.child.stdin && !session.child.stdin.destroyed && session.child.stdin.writable)
  );
}

async function createWarmCodexSession(params: {
  poolKey: string;
  binary: string;
  baseEnv: NodeJS.ProcessEnv;
  userMcpServers: string[];
  allowedToolNames: string[];
  onActivity?: () => void;
}): Promise<WarmCodexSession> {
  ensureWarmPoolExitHook();
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-codex-warm-'));
  const proxyToken = crypto.randomBytes(32).toString('hex');

  let sessionRef: WarmCodexSession | null = null;
  const proxyServer = http.createServer(async (req, res) => {
    const authHeader = String(req.headers.authorization || '');
    const expected = `Bearer ${proxyToken}`;
    const authBuf = Buffer.from(authHeader);
    const expBuf = Buffer.from(expected);
    if (authBuf.length !== expBuf.length || !crypto.timingSafeEqual(authBuf, expBuf)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const targetMcp = sessionRef?.activeTurn?.targetMcp;
    if (!targetMcp) {
      if (req.method === 'DELETE') {
        res.writeHead(200, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No active MCP turn attached' }));
      return;
    }
    const bodyChunks: Buffer[] = [];
    for await (const chunk of req) {
      bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(bodyChunks);
    try {
      const upstreamHeaders: Record<string, string> = {
        'Content-Type': String(req.headers['content-type'] || 'application/json'),
        Accept: String(req.headers.accept || 'application/json'),
        Authorization: `Bearer ${targetMcp.token}`,
      };
      const reqMcpSessionId = req.headers['mcp-session-id'];
      if (typeof reqMcpSessionId === 'string' && reqMcpSessionId.trim()) {
        upstreamHeaders['Mcp-Session-Id'] = reqMcpSessionId.trim();
      }
      const upstreamRes = await fetch(targetMcp.url, {
        method: req.method || 'POST',
        headers: upstreamHeaders,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody,
      });
      const respBytes = Buffer.from(await upstreamRes.arrayBuffer());
      const outHeaders: Record<string, string> = {};
      const ct = upstreamRes.headers.get('content-type');
      if (ct) outHeaders['Content-Type'] = ct;
      const respSessionId = upstreamRes.headers.get('mcp-session-id');
      if (respSessionId) outHeaders['Mcp-Session-Id'] = respSessionId;
      const allowHdr = upstreamRes.headers.get('allow');
      if (allowHdr) outHeaders.Allow = allowHdr;
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(respBytes);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : 'Upstream local MCP forward error',
        })
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    proxyServer.once('error', reject);
    proxyServer.listen(0, '127.0.0.1', () => {
      proxyServer.removeListener('error', reject);
      resolve();
    });
  });

  const addr = proxyServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const proxyUrl = `http://127.0.0.1:${port}/mcp`;

  try {
    const args: string[] = [
      'app-server',
      '--stdio',
      '-c',
      `mcp_servers.hidesign.url=${JSON.stringify(proxyUrl)}`,
      '-c',
      'mcp_servers.hidesign.bearer_token_env_var="HIDESIGN_LOCAL_MCP_TOKEN"',
      '-c',
      'mcp_servers.hidesign.enabled=true',
      '-c',
      'mcp_servers.hidesign.required=true',
    ];
    for (const override of CODEX_ISOLATION_FEATURE_OVERRIDES) {
      args.push('-c', override);
    }
    for (const serverName of params.userMcpServers) {
      args.push('-c', formatCodexMcpDisableOverride(serverName));
    }
    for (const toolName of params.allowedToolNames) {
      if (SAFE_TOOL_NAME_RE.test(toolName)) {
        args.push('-c', `mcp_servers.hidesign.tools.${toolName}.approval_mode="approve"`);
      }
    }

    const env: NodeJS.ProcessEnv = {
      ...params.baseEnv,
      HIDESIGN_LOCAL_MCP_TOKEN: proxyToken,
    };
    params.onActivity?.();

    const child = spawn(params.binary, args, {
      cwd: workDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    warmPoolState.totalSpawned += 1;

    child.once('spawn', () => {
      params.onActivity?.();
    });
    child.stdin?.on('error', () => {
      // Ignore EPIPE when child exits before stdin drains
    });

    const session: WarmCodexSession = {
      id: `warm-codex-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      poolKey: params.poolKey,
      binary: params.binary,
      workDir,
      child,
      proxyServer,
      proxyUrl,
      proxyToken,
      stderrChunks: [],
      nextRpcId: 1,
      activeTurn: null,
      idleTimer: null,
      closed: false,
      reusedCount: 0,
      lastUsedAt: Date.now(),
    };
    sessionRef = session;

    child.stderr?.on('data', (chunk: Buffer) => {
      if (chunk.length === 0) return;
      const text = chunk.toString('utf8');
      if (session.stderrChunks.length < 40) {
        session.stderrChunks.push(text);
      }
      session.activeTurn?.onStderrActivity(text);
    });

    let stdoutBuf = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.length === 0) return;
      stdoutBuf += chunk.toString('utf8');
      let nlIdx: number;
      while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        if (line) session.activeTurn?.onLine(line);
      }
    });
    child.stdout?.on('end', () => {
      const rem = stdoutBuf.trim();
      stdoutBuf = '';
      if (rem) session.activeTurn?.onLine(rem);
    });

    const handleChildGone = (err: Error) => {
      const active = session.activeTurn;
      session.activeTurn = null;
      if (active) {
        active.onUnexpectedClose(err);
      }
      void destroyWarmCodexSession(session, 'evict');
    };

    child.once('error', (err) => handleChildGone(err));
    child.once('close', (code, sig) => {
      const stderrTail = session.stderrChunks.join('').trim().slice(-600);
      handleChildGone(
        new Error(
          stderrTail || `Codex app-server exited unexpectedly (code=${code}, signal=${sig})`
        )
      );
    });

    // Complete JSON-RPC initialize + initialized handshake once at warm session boot
    await new Promise<void>((resolve, reject) => {
      const initId = session.nextRpcId++;
      const timer = setTimeout(() => {
        session.activeTurn = null;
        reject(new Error('Codex app-server RPC "initialize" timed out after 30000ms'));
      }, 30_000);
      timer.unref();
      session.activeTurn = {
        onStderrActivity: () => params.onActivity?.(),
        onUnexpectedClose: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        onLine: (line) => {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.id === initId) {
              clearTimeout(timer);
              session.activeTurn = null;
              if (msg.error && typeof msg.error === 'object') {
                const errObj = msg.error as { message?: string };
                reject(new Error(errObj.message || JSON.stringify(msg.error)));
              } else {
                child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n`);
                resolve();
              }
            }
          } catch {
            // ignore non-json noise
          }
        },
      };
      child.stdin?.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: initId,
          method: 'initialize',
          params: { clientInfo: { name: 'hidesign', title: 'HiDesign', version: '0.3.0' } },
        })}\n`
      );
    });

    return session;
  } catch (err) {
    try {
      proxyServer.close();
    } catch {
      // ignore
    }
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function acquireCodexSession(params: {
  binary: string;
  userMcpServers: string[];
  allowedToolNames: string[];
  onActivity?: () => void;
}): Promise<{ session: WarmCodexSession; isWarmHit: boolean }> {
  let binSig = params.binary;
  try {
    const st = await fs.stat(params.binary);
    binSig = `${params.binary}:${st.ino}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    // fallback to path string
  }
  const baseEnv = await buildLiveSanitizedCliEnv();
  const envEntries = Object.entries(baseEnv)
    .filter(([k, v]) => k !== 'HIDESIGN_LOCAL_MCP_TOKEN' && typeof v === 'string')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\0');
  const envSig = crypto.createHash('sha256').update(envEntries).digest('hex').slice(0, 16);
  const sortedAllowed = [...params.allowedToolNames].sort().join(',');
  const sortedDisabled = [...params.userMcpServers].sort().join(',');
  const poolKey = `${binSig}::${envSig}::${sortedDisabled}::${sortedAllowed}`;

  if (warmPoolState.enabled && warmPoolState.maxWarmProcesses > 0) {
    const existing = warmPoolState.idleByKey.get(poolKey);
    if (existing) {
      warmPoolState.idleByKey.delete(poolKey);
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
      }
      if (isWarmSessionHealthy(existing)) {
        setSessionHandlesReferenced(existing, true);
        existing.reusedCount += 1;
        existing.lastUsedAt = Date.now();
        warmPoolState.warmHits += 1;
        warmPoolState.busySessions.add(existing);
        return { session: existing, isWarmHit: true };
      }
      await destroyWarmCodexSession(existing, 'evict');
    }
  }

  const fresh = await createWarmCodexSession({
    poolKey,
    binary: params.binary,
    baseEnv,
    userMcpServers: params.userMcpServers,
    allowedToolNames: params.allowedToolNames,
    onActivity: params.onActivity,
  });
  setSessionHandlesReferenced(fresh, true);
  warmPoolState.busySessions.add(fresh);
  return { session: fresh, isWarmHit: false };
}

async function releaseCodexSessionToPool(
  session: WarmCodexSession,
  healthyAfterTurn: boolean
): Promise<void> {
  warmPoolState.busySessions.delete(session);
  session.activeTurn = null;
  session.stderrChunks.length = 0;

  if (
    !healthyAfterTurn ||
    !warmPoolState.enabled ||
    warmPoolState.maxWarmProcesses <= 0 ||
    !isWarmSessionHealthy(session) ||
    warmPoolState.idleByKey.has(session.poolKey)
  ) {
    await destroyWarmCodexSession(session, 'evict');
    return;
  }

  while (warmPoolState.idleByKey.size >= warmPoolState.maxWarmProcesses) {
    let oldestKey: string | undefined;
    let oldestTime = Infinity;
    for (const [k, s] of warmPoolState.idleByKey.entries()) {
      if (s.lastUsedAt < oldestTime) {
        oldestTime = s.lastUsedAt;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    const victim = warmPoolState.idleByKey.get(oldestKey);
    warmPoolState.idleByKey.delete(oldestKey);
    if (victim) {
      await destroyWarmCodexSession(victim, 'evict');
    }
  }

  // Remove spawn scratch workDir before parking idle so zero temporary directories linger on disk
  // (each subsequent turn passes its own isolated `cwd: tempDir` in `thread/start`).
  await fs.rm(session.workDir, { recursive: true, force: true }).catch(() => {});

  session.lastUsedAt = Date.now();
  setSessionHandlesReferenced(session, false);
  const timer = setTimeout(() => {
    void destroyWarmCodexSession(session, 'idle');
  }, warmPoolState.idleTtlMs);
  timer.unref();
  session.idleTimer = timer;
  warmPoolState.idleByKey.set(session.poolKey, session);
}

/**
 * Runs a streaming Codex session via `codex app-server --stdio` backed by an idle-reclaimed
 * warm process pool (`initialize` pre-warmed + loopback HTTP MCP multiplexer) with per-turn
 * isolated temp image directory and transparent crash retry.
 */
async function runCodexAppServerStream(
  opts: LocalCliAgentStreamOptions
): Promise<LocalCliRunResult> {
  const binary = await requireLocalCliBinary('local-codex');
  if (opts.signal?.aborted) {
    throw createAbortError();
  }
  opts.onActivity?.();

  const userMcpServers = await readCodexConfiguredMcpServerNames();
  const explicitModel = normalizeExplicitCliModel(opts.model);
  const fullSystemPrompt = appendLocalCliToolContract(opts.systemPrompt, opts.allowedToolNames);
  const combinedUserPrompt = formatHistoryAndUserPrompt(opts.historyMessages, opts.userText);

  const runAttempt = async (allowWarmRetry: boolean): Promise<LocalCliRunResult> => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-codex-turn-'));
    let acquired: { session: WarmCodexSession; isWarmHit: boolean } | null = null;
    let healthyAfterTurn = false;

    try {
      const materializedImages = await materializeImagesForCli(tempDir, opts.images);
      acquired = await acquireCodexSession({
        binary,
        userMcpServers,
        allowedToolNames: opts.allowedToolNames,
        onActivity: opts.onActivity,
      });
      const { session, isWarmHit } = acquired;

      const pendingRpc = new Map<
        number,
        { resolve: (val: unknown) => void; reject: (err: Error) => void; method: string }
      >();

      const writeJsonLine = (payload: unknown) => {
        if (!session.child.stdin || session.child.stdin.destroyed || !session.child.stdin.writable) {
          return;
        }
        session.child.stdin.write(`${JSON.stringify(payload)}\n`);
      };

      const sendRpcRequest = <T = Record<string, unknown>>(
        method: string,
        params: Record<string, unknown>,
        timeoutMs = 30_000
      ): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          const id = session.nextRpcId++;
          const timer = setTimeout(() => {
            pendingRpc.delete(id);
            reject(new Error(`Codex app-server RPC "${method}" timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref();
          pendingRpc.set(id, {
            method,
            resolve: (val) => {
              clearTimeout(timer);
              resolve(val as T);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
          writeJsonLine({ jsonrpc: '2.0', id, method, params });
        });

      const sendRpcNotification = (method: string, params?: Record<string, unknown>) => {
        writeJsonLine({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
      };

      const sendRpcResponse = (id: string | number, result: Record<string, unknown>) => {
        writeJsonLine({ jsonrpc: '2.0', id, result });
      };

      let activeThreadId: string | null = null;
      let activeTurnId: string | null = null;
      let turnStarting = false;
      let resolvedModelName: string | undefined = explicitModel;
      let accumulatedText = '';
      const streamedItemIds = new Set<string>();
      const codexToolNameById = new Map<string, string>();
      let lastProtocolError = '';
      let latestCodexUsage: CliTokenUsage | undefined;

      let settleTurn!: (outcome: { ok: true } | { ok: false; error: Error }) => void;
      let turnSettled = false;
      const finishTurn = (outcome: { ok: true } | { ok: false; error: Error }) => {
        if (turnSettled) return;
        turnSettled = true;
        settleTurn(outcome);
      };
      const turnPromise = new Promise<{ ok: true } | { ok: false; error: Error }>((resolve) => {
        settleTurn = resolve;
      });

      const emitText = (delta: string) => {
        if (!delta) return;
        accumulatedText += delta;
        opts.onTextDelta(delta);
      };

      session.activeTurn = {
        targetMcp: opts.mcpServer,
        onStderrActivity: () => opts.onActivity?.(),
        onUnexpectedClose: (closeErr) => {
          const exitErr = opts.signal?.aborted
            ? createAbortError()
            : lastProtocolError
              ? new Error(lastProtocolError)
              : closeErr;
          for (const w of pendingRpc.values()) w.reject(exitErr);
          pendingRpc.clear();
          finishTurn({ ok: false, error: exitErr });
        },
        onLine: (line) => {
          opts.onActivity?.();
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }

          const msgId = msg.id;
          const method = typeof msg.method === 'string' ? msg.method : undefined;
          const params =
            msg.params && typeof msg.params === 'object'
              ? (msg.params as Record<string, unknown>)
              : {};

          if (msgId !== undefined && method) {
            if (
              method === 'mcpServer/elicitation/request' &&
              params.serverName === 'hidesign'
            ) {
              sendRpcResponse(msgId as string | number, { action: 'accept', content: {} });
            } else if (method === 'mcpServer/elicitation/request') {
              sendRpcResponse(msgId as string | number, { action: 'decline' });
            } else if (method === 'item/tool/requestUserInput') {
              sendRpcResponse(msgId as string | number, { answers: {} });
            } else if (method === 'item/permissions/requestApproval') {
              sendRpcResponse(msgId as string | number, { permissions: {} });
            } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
              sendRpcResponse(msgId as string | number, {
                decision: {
                  denied: {
                    rejection:
                      'Local shell and file operations are disabled in HiDesign; use HiDesign MCP tools only.',
                  },
                },
              });
            } else {
              sendRpcResponse(msgId as string | number, {
                decision: 'decline',
              });
            }
            return;
          }

          if (msgId !== undefined && typeof msgId === 'number' && pendingRpc.has(msgId)) {
            const waiter = pendingRpc.get(msgId)!;
            pendingRpc.delete(msgId);
            if (msg.error && typeof msg.error === 'object') {
              const errObj = msg.error as { message?: string };
              waiter.reject(new Error(errObj.message || JSON.stringify(msg.error)));
            } else {
              waiter.resolve(msg.result);
            }
            return;
          }

          if (!method) return;

          if (method === 'item/agentMessage/delta') {
            const delta = typeof params.delta === 'string' ? params.delta : '';
            const itemId = typeof params.itemId === 'string' ? params.itemId : '';
            if (itemId) streamedItemIds.add(itemId);
            if (delta) emitText(delta);
          } else if (
            method === 'item/reasoning/summaryTextDelta' ||
            method === 'item/reasoning/textDelta'
          ) {
            const delta = typeof params.delta === 'string' ? params.delta : '';
            if (delta) opts.onThinkingDelta(delta);
          } else if (method === 'item/started') {
            const item = params.item as Record<string, unknown> | undefined;
            if (item?.type === 'mcpToolCall') {
              opts.onToolBoundary?.();
              const itemId = typeof item.id === 'string' && item.id ? item.id : `codex-tc-${Date.now()}`;
              const rawTool =
                typeof item.tool === 'string'
                  ? item.tool
                  : typeof item.name === 'string'
                    ? item.name
                    : '';
              const toolName = stripMcpHidesignToolPrefix(rawTool);
              if (toolName) {
                codexToolNameById.set(itemId, toolName);
                opts.onToolInputStart?.({ toolCallId: itemId, toolName });
              }
            } else if (item?.type === 'agentMessage' && accumulatedText.trim().length > 0) {
              opts.onToolBoundary?.();
            }
          } else if (
            method === 'item/mcpToolCall/argumentsDelta' ||
            method === 'item/mcpToolCall/delta' ||
            method === 'item/toolCall/delta'
          ) {
            const itemId = typeof params.itemId === 'string' ? params.itemId : '';
            const delta =
              typeof params.delta === 'string'
                ? params.delta
                : typeof params.argumentsDelta === 'string'
                  ? params.argumentsDelta
                  : '';
            const toolName =
              (itemId ? codexToolNameById.get(itemId) : undefined) ||
              stripMcpHidesignToolPrefix(typeof params.tool === 'string' ? params.tool : '');
            if (delta && toolName) {
              opts.onToolInputJsonDelta?.({
                toolCallId: itemId || 'codex-tc',
                toolName,
                partialJson: delta,
              });
            }
          } else if (method === 'item/completed') {
            const item = params.item as Record<string, unknown> | undefined;
            if (item?.type === 'agentMessage') {
              const itemId = typeof item.id === 'string' ? item.id : '';
              const itemText = typeof item.text === 'string' ? item.text : '';
              if (itemText && (!itemId || !streamedItemIds.has(itemId))) {
                emitText(itemText);
              }
            }
          } else if (method === 'thread/tokenUsage/updated' || method === 'turn/tokenUsage/updated') {
            const parsed =
              extractCliTokenUsage(params.tokenUsage) ||
              extractCliTokenUsage(params.usage) ||
              extractCliTokenUsage(params);
            if (parsed) {
              latestCodexUsage = parsed;
            }
          } else if (method === 'error') {
            const errObj = params.error as { message?: string } | undefined;
            const willRetry = Boolean(params.willRetry);
            const errMsg = errObj?.message || JSON.stringify(params);
            if (errMsg) lastProtocolError = errMsg;
            if (!willRetry && (turnStarting || activeTurnId)) {
              finishTurn({ ok: false, error: new Error(errMsg) });
            }
          } else if (method === 'turn/completed') {
            const turn = params.turn as
              | {
                  status?: string;
                  error?: { message?: string } | null;
                  usage?: unknown;
                  tokenUsage?: unknown;
                }
              | undefined;
            const turnUsage =
              extractCliTokenUsage(turn?.usage) ||
              extractCliTokenUsage(turn?.tokenUsage) ||
              extractCliTokenUsage(params.usage) ||
              extractCliTokenUsage(params.tokenUsage);
            if (turnUsage) {
              latestCodexUsage = turnUsage;
            }
            const status = turn?.status || 'completed';
            if (status === 'failed') {
              const errMsg = turn?.error?.message || lastProtocolError || 'Codex turn failed';
              finishTurn({ ok: false, error: new Error(errMsg) });
            } else if (status === 'interrupted') {
              if (opts.signal?.aborted) {
                finishTurn({ ok: false, error: createAbortError() });
              } else {
                finishTurn({
                  ok: false,
                  error: new Error(turn?.error?.message || 'Codex 执行被中断'),
                });
              }
            } else {
              finishTurn({ ok: true });
            }
          }
        },
      };

      const onAbort = () => {
        if (activeThreadId && activeTurnId) {
          sendRpcNotification('turn/interrupt', {
            threadId: activeThreadId,
            turnId: activeTurnId,
          });
        }
        finishTurn({ ok: false, error: createAbortError() });
        void destroyWarmCodexSession(session, 'evict');
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        const threadStartParams: Record<string, unknown> = {
          cwd: tempDir,
          ephemeral: true,
          approvalPolicy: 'untrusted',
          sandbox: 'read-only',
          developerInstructions: fullSystemPrompt,
        };
        if (explicitModel) {
          threadStartParams.model = explicitModel;
        }

        let threadRes: { thread?: { id?: string }; model?: string };
        try {
          threadRes = await sendRpcRequest<{
            thread?: { id?: string };
            model?: string;
          }>('thread/start', threadStartParams, 30_000);
        } catch (threadErr) {
          // If a warm process died between checkout and thread/start, transparently retry once fresh
          if (isWarmHit && allowWarmRetry && !opts.signal?.aborted) {
            await destroyWarmCodexSession(session, 'evict');
            acquired = null;
            return await runAttempt(false);
          }
          throw threadErr;
        }

        activeThreadId = threadRes.thread?.id || null;
        if (!activeThreadId) {
          throw new Error('Codex app-server did not return a thread ID');
        }
        if (!resolvedModelName && typeof threadRes.model === 'string' && threadRes.model.trim()) {
          resolvedModelName = threadRes.model.trim();
        }

        const turnInputs: Array<Record<string, unknown>> = [
          { type: 'text', text: combinedUserPrompt },
          ...materializedImages.map((img) => ({ type: 'localImage', path: img.filePath })),
        ];

        turnStarting = true;
        const turnRes = await sendRpcRequest<{ turn?: { id?: string } }>(
          'turn/start',
          {
            threadId: activeThreadId,
            input: turnInputs,
          },
          30_000
        );
        activeTurnId = turnRes.turn?.id || null;

        const outcome = await turnPromise;
        if (!outcome.ok) {
          throw outcome.error;
        }

        healthyAfterTurn = !opts.signal?.aborted && isWarmSessionHealthy(session);
        return {
          text: accumulatedText,
          modelUsed: resolvedModelName,
          ...(latestCodexUsage ? { tokenUsage: latestCodexUsage } : {}),
        };
      } finally {
        opts.signal?.removeEventListener('abort', onAbort);
        for (const w of pendingRpc.values()) {
          w.reject(new Error('Turn finalized'));
        }
        pendingRpc.clear();
      }
    } finally {
      if (acquired) {
        await releaseCodexSessionToPool(acquired.session, healthyAfterTurn);
      }
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  return runAttempt(true);
}

/**
 * Runs an ephemeral per-turn Claude Code session via `claude -p --input-format stream-json
 * --output-format stream-json --verbose` with optional local HTTP MCP server injection
 * and native base64 multimodal image blocks.
 */
async function runClaudeStreamJson(opts: {
  model?: string;
  systemPrompt?: string;
  userText: string;
  images?: LocalCliImageInput[];
  mcpServer?: RunningLocalMcpServer;
  streaming: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  onTextDelta?: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
  onToolBoundary?: () => void;
  onToolInputStart?: (info: LocalCliToolInputStartInfo) => void;
  onToolInputJsonDelta?: (info: LocalCliToolInputJsonDeltaInfo) => void;
  onActivity?: () => void;
}): Promise<LocalCliRunResult> {
  const binary = await requireLocalCliBinary('local-claude');
  if (opts.signal?.aborted) {
    throw createAbortError();
  }
  opts.onActivity?.();

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-claude-run-'));
  let child: ChildProcess | null = null;

  try {
    const materializedImages = await materializeImagesForCli(tempDir, opts.images);
    const explicitModel = normalizeExplicitCliModel(opts.model);

    const args: string[] = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--no-chrome',
      '--tools',
      '',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--permission-mode',
      'dontAsk',
    ];

    if (opts.streaming) {
      args.push('--include-partial-messages');
    }

    if (opts.mcpServer) {
      const mcpConfigPath = path.join(tempDir, 'mcp-config.json');
      await fs.writeFile(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            hidesign: {
              type: 'http',
              url: opts.mcpServer.url,
              headers: {
                Authorization: `Bearer ${opts.mcpServer.token}`,
              },
            },
          },
        }),
        { mode: 0o600 }
      );
      args.push('--mcp-config', mcpConfigPath, '--allowed-tools', 'mcp__hidesign__*');
    }

    if (opts.systemPrompt && opts.systemPrompt.trim()) {
      const systemPromptPath = path.join(tempDir, 'system-prompt.txt');
      await fs.writeFile(systemPromptPath, opts.systemPrompt, { mode: 0o600 });
      args.push('--system-prompt-file', systemPromptPath);
    }

    if (explicitModel) {
      args.push('--model', explicitModel);
    }

    const env = await buildLiveSanitizedCliEnv();
    opts.onActivity?.();
    child = spawn(binary, args, {
      cwd: tempDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.once('spawn', () => {
      opts.onActivity?.();
    });
    child.stdin?.on('error', () => {
      // Ignore EPIPE if child exits before stdin finishes draining
    });

    const contentBlocks: Array<Record<string, unknown>> = [
      { type: 'text', text: opts.userText },
      ...materializedImages.map((img) => ({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mimeType,
          data: img.base64,
        },
      })),
    ];

    const inputLine = `${JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: contentBlocks,
      },
    })}\n`;

    child.stdin?.end(inputLine, () => {
      opts.onActivity?.();
    });

    let stdoutBuf = '';
    const stderrChunks: string[] = [];
    let resolvedModelName: string | undefined = explicitModel;
    let accumulatedText = '';
    let sawPartialTextThisTurn = false;
    let sawCompletedResult = false;
    let assistantErrorMsg = '';
    let resultErrorMsg = '';
    let resultFallbackText = '';
    let mcpFailedNote = '';
    let assistantTurnsPromptTokens = 0;
    let assistantTurnsCompletionTokens = 0;
    let assistantTurnsTotalTokens = 0;
    let finalResultUsage: CliTokenUsage | undefined;
    const activeToolBlockByIndex = new Map<number, { id: string; name: string }>();

    const emitText = (delta: string) => {
      if (!delta) return;
      accumulatedText += delta;
      opts.onTextDelta?.(delta);
    };

    child.stderr?.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) {
        opts.onActivity?.();
      }
      if (stderrChunks.length < 40) {
        stderrChunks.push(chunk.toString('utf8'));
      }
    });

    const processClaudeLine = (line: string) => {
      if (!line) return;

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      const msgType = typeof msg.type === 'string' ? msg.type : '';

      if (msgType === 'system' && msg.subtype === 'init') {
        if (!resolvedModelName && typeof msg.model === 'string' && msg.model.trim()) {
          resolvedModelName = msg.model.trim();
        }
        if (opts.mcpServer && Array.isArray(msg.mcp_servers)) {
          const hidesignServer = msg.mcp_servers.find(
            (s) => s && typeof s === 'object' && (s as { name?: string }).name === 'hidesign'
          ) as { status?: string } | undefined;
          if (hidesignServer && hidesignServer.status === 'failed') {
            mcpFailedNote = 'Claude Code 未能连接本地 HiDesign MCP 工具服务';
          }
        }
      } else if (msgType === 'stream_event') {
        const ev = msg.event as Record<string, unknown> | undefined;
        if (!ev) return;
        const blockIndex = typeof ev.index === 'number' && Number.isFinite(ev.index) ? ev.index : 0;
        if (ev.type === 'content_block_start') {
          const block = ev.content_block as Record<string, unknown> | undefined;
          if (block?.type === 'tool_use') {
            opts.onToolBoundary?.();
            const rawToolName = typeof block.name === 'string' ? block.name : '';
            const toolName = stripMcpHidesignToolPrefix(rawToolName);
            const toolCallId =
              typeof block.id === 'string' && block.id.trim()
                ? block.id.trim()
                : `claude-tc-${Date.now()}-${blockIndex}`;
            if (toolName) {
              activeToolBlockByIndex.set(blockIndex, { id: toolCallId, name: toolName });
              opts.onToolInputStart?.({ toolCallId, toolName });
            }
          }
        } else if (ev.type === 'content_block_delta') {
          const delta = ev.delta as Record<string, unknown> | undefined;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            sawPartialTextThisTurn = true;
            emitText(delta.text);
          } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            opts.onThinkingDelta?.(delta.thinking);
          } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const activeTool = activeToolBlockByIndex.get(blockIndex);
            if (activeTool && delta.partial_json) {
              opts.onToolInputJsonDelta?.({
                toolCallId: activeTool.id,
                toolName: activeTool.name,
                partialJson: delta.partial_json,
              });
            }
          }
        } else if (ev.type === 'content_block_stop') {
          activeToolBlockByIndex.delete(blockIndex);
        }
      } else if (msgType === 'assistant') {
        const inner = msg.message as
          | { model?: string; content?: Array<Record<string, unknown>>; usage?: unknown }
          | undefined;
        const isApiErr =
          Boolean(msg.is_api_error_message) ||
          Boolean(msg.error) ||
          inner?.model === '<synthetic>';

        if (!isApiErr) {
          const turnUsage = extractCliTokenUsage(inner?.usage ?? msg.usage);
          if (turnUsage) {
            assistantTurnsPromptTokens += turnUsage.promptTokens;
            assistantTurnsCompletionTokens += turnUsage.completionTokens;
            assistantTurnsTotalTokens += turnUsage.totalTokens;
          }
        }

        const textFromBlocks = Array.isArray(inner?.content)
          ? inner!.content
              .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
              .map((b) => String(b.text))
              .join('')
          : '';

        if (isApiErr) {
          assistantErrorMsg =
            textFromBlocks.trim() ||
            (typeof msg.error === 'string' ? msg.error : 'Claude Code authentication or API error');
        } else if (!sawPartialTextThisTurn && textFromBlocks) {
          emitText(textFromBlocks);
        }

        if (
          !isApiErr &&
          Array.isArray(inner?.content) &&
          inner.content.some((b) => b && b.type === 'tool_use')
        ) {
          opts.onToolBoundary?.();
        }

        // Reset per-assistant-turn partial flag so multi-step tool turns work cleanly
        sawPartialTextThisTurn = false;
        activeToolBlockByIndex.clear();
      } else if (msgType === 'result') {
        const parsedResultUsage =
          extractClaudeModelUsageMap(msg.modelUsage) || extractCliTokenUsage(msg.usage);
        if (parsedResultUsage) {
          finalResultUsage = parsedResultUsage;
        }
        const resStr = typeof msg.result === 'string' ? msg.result.trim() : '';
        if (msg.is_error) {
          resultErrorMsg = resStr || assistantErrorMsg || 'Claude Code 执行失败';
        } else {
          sawCompletedResult = true;
          if (resStr) {
            resultFallbackText = resStr;
          }
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) {
        opts.onActivity?.();
      }
      stdoutBuf += chunk.toString('utf8');
      let nlIdx: number;
      while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        processClaudeLine(line);
      }
    });
    child.stdout?.on('end', () => {
      const rem = stdoutBuf.trim();
      stdoutBuf = '';
      if (rem) processClaudeLine(rem);
    });

    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        void killChildGracefully(child);
      }, opts.timeoutMs);
      timeoutHandle.unref();
    }

    const onAbort = () => {
      void killChildGracefully(child);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child!.once('error', reject);
        child!.once('close', (code) => resolve(code));
      });

      if (opts.signal?.aborted) {
        throw createAbortError();
      }
      if (timedOut) {
        throw new Error(`Claude Code 执行超时（${Math.round((opts.timeoutMs || 0) / 1000)}s）`);
      }

      const stderrTail = stderrChunks.join('').trim().slice(-600);
      if (resultErrorMsg || assistantErrorMsg) {
        throw new Error(resultErrorMsg || assistantErrorMsg);
      }
      if (mcpFailedNote) {
        throw new Error(mcpFailedNote);
      }
      if (exitCode !== 0 && !sawCompletedResult) {
        throw new Error(
          stderrTail || `Claude Code exited unexpectedly with code ${exitCode}`
        );
      }

      if (!accumulatedText && resultFallbackText) {
        emitText(resultFallbackText);
      }

      const resolvedClaudeUsage =
        finalResultUsage ||
        (assistantTurnsTotalTokens > 0
          ? {
              promptTokens: assistantTurnsPromptTokens,
              completionTokens: assistantTurnsCompletionTokens,
              totalTokens: assistantTurnsTotalTokens,
            }
          : undefined);

      return {
        text: accumulatedText,
        modelUsed: resolvedModelName,
        ...(resolvedClaudeUsage ? { tokenUsage: resolvedClaudeUsage } : {}),
      };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    await killChildGracefully(child);
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Runs a fast single-turn headless `codex exec --ephemeral --json --ignore-user-config` call
 * for non-tool helpers (connectivity test, vision probe, tension shuffle, custom DS enrichment).
 */
async function runCodexExecSingleTurn(opts: LocalCliTextOptions): Promise<LocalCliRunResult> {
  const binary = await requireLocalCliBinary('local-codex');
  if (opts.signal?.aborted) {
    throw createAbortError();
  }
  opts.onActivity?.();

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-codex-exec-'));
  let child: ChildProcess | null = null;

  try {
    const materializedImages = await materializeImagesForCli(tempDir, opts.images);
    const explicitModel = normalizeExplicitCliModel(opts.model);

    const args: string[] = [
      'exec',
      '--ephemeral',
      '--json',
      '--skip-git-repo-check',
      '--ignore-user-config',
      '-s',
      'read-only',
      '-C',
      tempDir,
    ];
    for (const override of CODEX_ISOLATION_FEATURE_OVERRIDES) {
      args.push('-c', override);
    }
    if (explicitModel) {
      args.push('-m', explicitModel);
    }
    for (const img of materializedImages) {
      args.push('-i', img.filePath);
    }
    // Always terminate options with `-- -` so prompt is read safely from stdin (no ARG_MAX or `-i` variadic ambiguity)
    args.push('--', '-');

    const env = await buildLiveSanitizedCliEnv();
    opts.onActivity?.();
    child = spawn(binary, args, {
      cwd: tempDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.once('spawn', () => {
      opts.onActivity?.();
    });
    child.stdin?.on('error', () => {
      // Ignore EPIPE if child exits before stdin drains
    });

    const fullPrompt = opts.systemPrompt?.trim()
      ? `${opts.systemPrompt.trim()}\n\n${opts.prompt}`
      : opts.prompt;
    child.stdin?.end(fullPrompt, () => {
      opts.onActivity?.();
    });

    let stdoutBuf = '';
    const stderrChunks: string[] = [];
    const agentMessages: string[] = [];
    let protocolError = '';
    let sawTurnCompleted = false;
    let execUsage: CliTokenUsage | undefined;

    child.stderr?.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) {
        opts.onActivity?.();
      }
      if (stderrChunks.length < 40) {
        stderrChunks.push(chunk.toString('utf8'));
      }
    });

    const processExecLine = (line: string) => {
      if (!line) return;

      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      if (ev.type === 'item.completed') {
        const item = ev.item as Record<string, unknown> | undefined;
        if (item?.type === 'agent_message' && typeof item.text === 'string') {
          agentMessages.push(item.text);
        }
      } else if (ev.type === 'turn.completed') {
        sawTurnCompleted = true;
        const parsed = extractCliTokenUsage(ev.usage ?? ev.token_usage ?? ev.tokenUsage);
        if (parsed) {
          execUsage = parsed;
        }
      } else if (ev.type === 'error' || ev.type === 'turn.failed') {
        const errObj = ev.error as { message?: string } | string | undefined;
        const msg =
          typeof errObj === 'string'
            ? errObj
            : errObj?.message || (typeof ev.message === 'string' ? ev.message : '');
        if (msg) protocolError = msg;
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) {
        opts.onActivity?.();
      }
      stdoutBuf += chunk.toString('utf8');
      let nlIdx: number;
      while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        processExecLine(line);
      }
    });
    child.stdout?.on('end', () => {
      const rem = stdoutBuf.trim();
      stdoutBuf = '';
      if (rem) processExecLine(rem);
    });

    let timedOut = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        void killChildGracefully(child);
      }, opts.timeoutMs);
      timeoutHandle.unref();
    }

    const onAbort = () => {
      void killChildGracefully(child);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child!.once('error', reject);
        child!.once('close', (code) => resolve(code));
      });

      if (opts.signal?.aborted) {
        throw createAbortError();
      }
      if (timedOut) {
        throw new Error(`Codex CLI 执行超时（${Math.round((opts.timeoutMs || 0) / 1000)}s）`);
      }

      const finalText = agentMessages.join('\n').trim();
      const stderrTail = stderrChunks.join('').trim().slice(-600);
      if (protocolError) {
        throw new Error(protocolError);
      }
      if (exitCode !== 0 && !sawTurnCompleted) {
        throw new Error(stderrTail || `Codex exec exited with code ${exitCode}`);
      }

      return {
        text: finalText,
        modelUsed: explicitModel,
        ...(execUsage ? { tokenUsage: execUsage } : {}),
      };
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    await killChildGracefully(child);
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Primary Entrypoint 1: Full streaming tool-calling Agent run over local Codex or Claude CLI.
 */
export async function runLocalCliAgentStream(
  opts: LocalCliAgentStreamOptions
): Promise<LocalCliRunResult> {
  if (opts.provider === 'local-codex') {
    return runCodexAppServerStream(opts);
  }
  const fullSystemPrompt = appendLocalCliToolContract(opts.systemPrompt, opts.allowedToolNames);
  const combinedUserPrompt = formatHistoryAndUserPrompt(opts.historyMessages, opts.userText);
  return runClaudeStreamJson({
    model: opts.model,
    systemPrompt: fullSystemPrompt,
    userText: combinedUserPrompt,
    images: opts.images,
    mcpServer: opts.mcpServer,
    streaming: true,
    signal: opts.signal,
    onTextDelta: opts.onTextDelta,
    onThinkingDelta: opts.onThinkingDelta,
    onToolBoundary: opts.onToolBoundary,
    onToolInputStart: opts.onToolInputStart,
    onToolInputJsonDelta: opts.onToolInputJsonDelta,
    onActivity: opts.onActivity,
  });
}

/**
 * Shared Single-Turn Entrypoint (Entrypoints 2, 3, 4):
 * Connectivity/vision probe, tension card shuffle, and custom design system enrichment.
 */
export async function generateLocalCliText(
  opts: LocalCliTextOptions
): Promise<LocalCliRunResult> {
  if (opts.provider === 'local-codex') {
    return runCodexExecSingleTurn(opts);
  }
  return runClaudeStreamJson({
    model: opts.model,
    systemPrompt: opts.systemPrompt,
    userText: opts.prompt,
    images: opts.images,
    streaming: false,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    onActivity: opts.onActivity,
  });
}
