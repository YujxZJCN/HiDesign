import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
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

/**
 * Runs an ephemeral per-turn streaming Codex session via `codex app-server --stdio`
 * with per-run loopback HTTP MCP server injection and optional `localImage` inputs.
 */
async function runCodexAppServerStream(
  opts: LocalCliAgentStreamOptions
): Promise<LocalCliRunResult> {
  const binary = await requireLocalCliBinary('local-codex');
  if (opts.signal?.aborted) {
    throw createAbortError();
  }
  opts.onActivity?.();

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-codex-run-'));
  let child: ChildProcess | null = null;

  try {
    const materializedImages = await materializeImagesForCli(tempDir, opts.images);
    const explicitModel = normalizeExplicitCliModel(opts.model);
    const fullSystemPrompt = appendLocalCliToolContract(opts.systemPrompt, opts.allowedToolNames);
    const combinedUserPrompt = formatHistoryAndUserPrompt(opts.historyMessages, opts.userText);

    const userMcpServers = await readCodexConfiguredMcpServerNames();

    const args: string[] = [
      'app-server',
      '--stdio',
      '-c',
      `mcp_servers.hidesign.url=${JSON.stringify(opts.mcpServer.url)}`,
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

    for (const serverName of userMcpServers) {
      args.push('-c', formatCodexMcpDisableOverride(serverName));
    }

    for (const toolName of opts.allowedToolNames) {
      if (SAFE_TOOL_NAME_RE.test(toolName)) {
        args.push('-c', `mcp_servers.hidesign.tools.${toolName}.approval_mode="approve"`);
      }
    }

    const env = await buildLiveSanitizedCliEnv({
      HIDESIGN_LOCAL_MCP_TOKEN: opts.mcpServer.token,
    });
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
      // Ignore EPIPE when child exits before stdin write drains
    });

    const stderrChunks: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) {
        opts.onActivity?.();
      }
      if (stderrChunks.length < 40) {
        stderrChunks.push(chunk.toString('utf8'));
      }
    });

    let nextRpcId = 1;
    const pendingRpc = new Map<
      number,
      { resolve: (val: unknown) => void; reject: (err: Error) => void; method: string }
    >();

    const writeJsonLine = (payload: unknown) => {
      if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const sendRpcRequest = <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown>,
      timeoutMs = 30_000
    ): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const id = nextRpcId++;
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

    const processStdoutLine = (line: string) => {
      if (!line) return;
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

      // 1. Server -> Client Request (must reply with schema-exact payloads!)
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
          // Strictly deny item/commandExecution/requestApproval, item/fileChange/requestApproval, etc.
          sendRpcResponse(msgId as string | number, {
            decision: 'decline',
          });
        }
        return;
      }

      // 2. Response to our Client -> Server Request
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

      // 3. Server -> Client Notifications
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
        } else if (item?.type === 'agentMessage' && accumulatedText.trim().length > 0) {
          opts.onToolBoundary?.();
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
          | { status?: string; error?: { message?: string } | null; usage?: unknown; tokenUsage?: unknown }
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
    };

    let stdoutBuf = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.length > 0) {
        opts.onActivity?.();
      }
      stdoutBuf += chunk.toString('utf8');
      let nlIdx: number;
      while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        processStdoutLine(line);
      }
    });
    child.stdout?.on('end', () => {
      const rem = stdoutBuf.trim();
      stdoutBuf = '';
      if (rem) processStdoutLine(rem);
    });

    child.once('error', (err) => {
      for (const w of pendingRpc.values()) w.reject(err);
      pendingRpc.clear();
      finishTurn({ ok: false, error: err });
    });

    child.once('close', (code, sig) => {
      const stderrTail = stderrChunks.join('').trim().slice(-600);
      const exitErr = opts.signal?.aborted
        ? createAbortError()
        : new Error(
            lastProtocolError ||
              stderrTail ||
              `Codex app-server exited unexpectedly (code=${code}, signal=${sig})`
          );
      for (const w of pendingRpc.values()) w.reject(exitErr);
      pendingRpc.clear();
      finishTurn({ ok: false, error: exitErr });
    });

    const onAbort = () => {
      if (activeThreadId && activeTurnId) {
        sendRpcNotification('turn/interrupt', {
          threadId: activeThreadId,
          turnId: activeTurnId,
        });
      }
      finishTurn({ ok: false, error: createAbortError() });
      void killChildGracefully(child);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      await sendRpcRequest('initialize', {
        clientInfo: { name: 'hidesign', title: 'HiDesign', version: '0.2.0' },
      });
      sendRpcNotification('initialized');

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

      const threadRes = await sendRpcRequest<{
        thread?: { id?: string };
        model?: string;
      }>('thread/start', threadStartParams, 30_000);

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

      return {
        text: accumulatedText,
        modelUsed: resolvedModelName,
        ...(latestCodexUsage ? { tokenUsage: latestCodexUsage } : {}),
      };
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    await killChildGracefully(child);
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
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
        if (ev.type === 'content_block_start') {
          const block = ev.content_block as Record<string, unknown> | undefined;
          if (block?.type === 'tool_use') {
            opts.onToolBoundary?.();
          }
        } else if (ev.type === 'content_block_delta') {
          const delta = ev.delta as Record<string, unknown> | undefined;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            sawPartialTextThisTurn = true;
            emitText(delta.text);
          } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            opts.onThinkingDelta?.(delta.thinking);
          }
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
