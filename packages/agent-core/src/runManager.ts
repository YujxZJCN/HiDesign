import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveDataRoot } from '@hidesign/db';
import {
  formatModelDisplayLabel,
  getAiProviderShortTag,
  LOCAL_CLI_DEFAULT_MODEL,
  normalizeUiLocale,
  type ActiveAgentPendingUser,
  type ActiveAgentRunSnapshot,
  type AgentRunLifecycleStatus,
  type AgentRunRequest,
  type AgentRunResponse,
  type AgentStreamEvent,
  type AgentToolStepRecord,
  type AssetCatalog,
  type ByokProviderConfig,
  type ProjectRecord,
  type StageMode,
  type StreamingHtmlPreviewFrame,
  type VersionActorInfo,
} from '@hidesign/shared';
import { resolveModelRuntime } from './modelRouter';
import { ModelNotConfiguredError, streamCloudDesignAgent } from './orchestrator';

const RUN_RETENTION_MS = 5 * 60 * 1000; // Keep terminal snapshots for 5m to bridge reload/reconnect gaps

interface JournalEntry {
  runId: string;
  projectId: string;
  workspaceId: string;
  stage: StageMode;
  startedAt: number;
  bootId: string;
  agentBadge?: string;
  modelUsed?: string;
  pendingUser: Omit<ActiveAgentPendingUser, 'attachments'> & {
    attachments?: Array<{ id: string; name: string; size?: number }>;
  };
}

interface InternalAgentRun {
  runId: string;
  projectId: string;
  workspaceId: string;
  stage: StageMode;
  status: AgentRunLifecycleStatus;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  pendingUser: ActiveAgentPendingUser;
  thinking: string;
  toolSteps: AgentToolStepRecord[];
  text: string;
  agentBadge?: string;
  modelUsed?: string;
  baseProject?: ProjectRecord;
  latestProject?: ProjectRecord;
  latestCatalog?: AssetCatalog;
  streamingHtmlPreview?: StreamingHtmlPreviewFrame;
  finalResponse?: AgentRunResponse;
  error?: string;
  errorCode?: 'MODEL_NOT_CONFIGURED' | 'MODEL_ERROR';
  /** True when a terminal error/interruption happened with no connected subscriber yet */
  unacknowledged: boolean;
  abortController: AbortController;
  subscribers: Set<(ev: AgentStreamEvent) => void>;
}

interface GlobalRunManagerStore {
  bootId: string;
  runs: Map<string, InternalAgentRun>;
  journalHydrated: boolean;
  journalWriteChain: Promise<unknown>;
}

declare global {
  // eslint-disable-next-line no-var
  var __hidesignAgentRunManager: GlobalRunManagerStore | undefined;
}

function getStore(): GlobalRunManagerStore {
  if (!globalThis.__hidesignAgentRunManager) {
    globalThis.__hidesignAgentRunManager = {
      bootId: `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      runs: new Map(),
      journalHydrated: false,
      journalWriteChain: Promise.resolve(),
    };
  }
  return globalThis.__hidesignAgentRunManager;
}

function getJournalFilePath(customDataRoot?: string): string {
  const root = customDataRoot || resolveDataRoot();
  return path.join(root, 'active-agent-runs.json');
}

function enqueueJournalWrite(fn: () => Promise<void>): Promise<void> {
  const store = getStore();
  const next = store.journalWriteChain.then(fn, fn);
  store.journalWriteChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function readJournalEntries(customDataRoot?: string): Promise<JournalEntry[]> {
  try {
    const raw = await fs.readFile(getJournalFilePath(customDataRoot), 'utf8');
    const parsed = JSON.parse(raw) as { runs?: JournalEntry[] };
    return Array.isArray(parsed.runs) ? parsed.runs : [];
  } catch {
    return [];
  }
}

async function writeJournalEntries(entries: JournalEntry[], customDataRoot?: string): Promise<void> {
  const filePath = getJournalFilePath(customDataRoot);
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify({ runs: entries }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

function persistJournalFromMemory(customDataRoot?: string): Promise<void> {
  return enqueueJournalWrite(async () => {
    const store = getStore();
    const activeEntries: JournalEntry[] = [];
    for (const run of store.runs.values()) {
      if (run.status !== 'running') continue;
      activeEntries.push({
        runId: run.runId,
        projectId: run.projectId,
        workspaceId: run.workspaceId,
        stage: run.stage,
        startedAt: run.startedAt,
        bootId: store.bootId,
        ...(run.agentBadge ? { agentBadge: run.agentBadge } : {}),
        ...(run.modelUsed ? { modelUsed: run.modelUsed } : {}),
        pendingUser: {
          prompt: run.pendingUser.prompt,
          ...(run.pendingUser.displayPrompt ? { displayPrompt: run.pendingUser.displayPrompt } : {}),
          ...(run.pendingUser.syncSource ? { syncSource: run.pendingUser.syncSource } : {}),
          ...(run.pendingUser.contextRefs ? { contextRefs: run.pendingUser.contextRefs } : {}),
          ...(run.pendingUser.quotedContext ? { quotedContext: run.pendingUser.quotedContext } : {}),
          ...(run.pendingUser.attachments
            ? {
                attachments: run.pendingUser.attachments.map((a) => ({
                  id: a.id,
                  name: a.name,
                  size: a.size,
                })),
              }
            : {}),
        },
      });
    }
    try {
      await writeJournalEntries(activeEntries, customDataRoot);
    } catch {
      // non-fatal: in-memory recovery still works seamlessly
    }
  });
}

async function hydrateOrphanedJournalRunsIfNeeded(customDataRoot?: string): Promise<void> {
  const store = getStore();
  if (store.journalHydrated) return;
  store.journalHydrated = true;

  const entries = await readJournalEntries(customDataRoot);
  if (entries.length === 0) return;

  const remaining: JournalEntry[] = [];
  const now = Date.now();
  let hadOrphans = false;

  for (const entry of entries) {
    if (entry.bootId === store.bootId) {
      remaining.push(entry);
      continue;
    }
    hadOrphans = true;
    // Ignore very stale orphaned entries (> 30 minutes old)
    if (now - entry.startedAt > 30 * 60 * 1000) continue;
    if (!store.runs.has(entry.runId)) {
      store.runs.set(entry.runId, {
        runId: entry.runId,
        projectId: entry.projectId,
        workspaceId: entry.workspaceId,
        stage: entry.stage,
        status: 'interrupted',
        startedAt: entry.startedAt,
        updatedAt: now,
        completedAt: now,
        pendingUser: {
          prompt: entry.pendingUser.prompt,
          displayPrompt: entry.pendingUser.displayPrompt,
          syncSource: entry.pendingUser.syncSource,
          contextRefs: entry.pendingUser.contextRefs,
          quotedContext: entry.pendingUser.quotedContext,
        },
        thinking: '',
        toolSteps: [],
        text: '',
        ...(entry.agentBadge ? { agentBadge: entry.agentBadge } : {}),
        ...(entry.modelUsed ? { modelUsed: entry.modelUsed } : {}),
        error: '服务重启导致本次生成中断｜你的原始提问已保留，点击「重试上一条」即可继续。',
        errorCode: 'MODEL_ERROR',
        unacknowledged: true,
        abortController: new AbortController(),
        subscribers: new Set(),
      });
    }
  }

  if (hadOrphans) {
    await enqueueJournalWrite(async () => {
      try {
        await writeJournalEntries(remaining, customDataRoot);
      } catch {
        // ignore cleanup write failure
      }
    });
  }
}

function pruneExpiredRuns(): void {
  const store = getStore();
  const now = Date.now();
  for (const [id, run] of store.runs.entries()) {
    if (run.status !== 'running' && run.completedAt && now - run.completedAt > RUN_RETENTION_MS) {
      store.runs.delete(id);
    }
  }
}

function toSnapshot(
  run: InternalAgentRun,
  opts?: { includeProjects?: boolean }
): ActiveAgentRunSnapshot {
  const includeProjects = opts?.includeProjects ?? true;
  return {
    runId: run.runId,
    projectId: run.projectId,
    workspaceId: run.workspaceId,
    stage: run.stage,
    status: run.status,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    pendingUser: { ...run.pendingUser },
    thinking: run.thinking,
    toolSteps: run.toolSteps.map((s) => ({ ...s })),
    text: run.text,
    ...(run.agentBadge ? { agentBadge: run.agentBadge } : {}),
    ...(run.modelUsed ? { modelUsed: run.modelUsed } : {}),
    ...(includeProjects && run.baseProject ? { baseProject: run.baseProject } : {}),
    ...(includeProjects && run.latestProject ? { latestProject: run.latestProject } : {}),
    ...(includeProjects && run.latestCatalog ? { latestCatalog: run.latestCatalog } : {}),
    ...(run.status === 'running' && run.streamingHtmlPreview
      ? { streamingHtmlPreview: { ...run.streamingHtmlPreview } }
      : {}),
    ...(includeProjects && run.finalResponse ? { finalResponse: run.finalResponse } : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(run.errorCode ? { errorCode: run.errorCode } : {}),
  };
}

function broadcast(run: InternalAgentRun, ev: AgentStreamEvent): void {
  for (const listener of Array.from(run.subscribers)) {
    try {
      listener(ev);
    } catch {
      run.subscribers.delete(listener);
    }
  }
}

export interface StartAgentRunOptions {
  project: ProjectRecord;
  request: AgentRunRequest;
  workspaceId: string;
  /** Optional ordered failover BYOK profiles for automatic 429/5xx recovery */
  fallbackByokConfigs?: ByokProviderConfig[];
  /** Optional server-verified triggering member stamped onto Agent-authored version snapshots (accounts mode) */
  actor?: VersionActorInfo;
  persistProject: (
    projectBeforeRun: ProjectRecord,
    result: AgentRunResponse
  ) => Promise<ProjectRecord>;
  onCompleted?: (result: AgentRunResponse, saved: ProjectRecord) => Promise<void> | void;
  /** Invoked immediately as each streaming step finishes so consumed tokens persist even if the run is later stopped */
  onStepTokenUsage?: (stepTokens: number) => Promise<void> | void;
  /** Invoked immediately when an Agent tool creates or updates a workspace resource or Brand Kit mid-run */
  onResourcesMutated?: (
    event: Extract<AgentStreamEvent, { type: 'resources_update' }>
  ) => Promise<void> | void;
  /** Invoked on every terminal outcome (completed, aborted, error, or watchdog timeout) for final token settlement */
  onSettled?: (outcome: {
    status: 'completed' | 'aborted' | 'error';
    stepTokensReported: number;
    thinkingChars: number;
    textChars: number;
    result?: AgentRunResponse;
  }) => Promise<void> | void;
  /** Optional override for deterministic testing */
  executeRun?: typeof streamCloudDesignAgent;
  /** Optional override for isolated test journal directory */
  journalDataRoot?: string;
  /** Optional stream idle watchdog timeout in milliseconds (defaults to HIDESIGN_AGENT_STREAM_IDLE_TIMEOUT_MS or 300_000ms) */
  idleTimeoutMs?: number;
}

export const DEFAULT_AGENT_STREAM_IDLE_TIMEOUT_MS = 300_000;

export function resolveAgentStreamIdleTimeoutMs(
  overrideMs?: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs)) {
    return overrideMs <= 0 ? 0 : Math.max(50, Math.floor(overrideMs));
  }
  const raw = (env.HIDESIGN_AGENT_STREAM_IDLE_TIMEOUT_MS || '').trim();
  if (raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed <= 0 ? 0 : Math.max(50, Math.floor(parsed));
    }
  }
  return DEFAULT_AGENT_STREAM_IDLE_TIMEOUT_MS;
}

function resolveRunModelIdentitySnapshot(request: AgentRunRequest): {
  agentBadge?: string;
  modelUsed?: string;
} {
  const locale = normalizeUiLocale(request.locale);
  try {
    const resolved = resolveModelRuntime(request.byok);
    if (resolved) {
      const agentBadge =
        resolved.kind === 'local-cli'
          ? `HiDesign (${getAiProviderShortTag(resolved.provider, locale)})`
          : `HiDesign (${resolved.provider})`;
      const modelUsed =
        resolved.kind === 'local-cli' && resolved.modelId.toLowerCase() === LOCAL_CLI_DEFAULT_MODEL
          ? formatModelDisplayLabel(resolved.provider, resolved.modelId, locale)
          : resolved.modelId;
      return { agentBadge, modelUsed };
    }
  } catch {
    // Fall back when custom executeRun tests omit or supply invalid BYOK
  }
  return {};
}

/**
 * Starts a cloud Agent run detached from any single HTTP request socket so browser reloads,
 * tab switches, or transient disconnects NEVER abort in-flight LLM generation.
 */
export function startAgentRun(options: StartAgentRunOptions): {
  run: ActiveAgentRunSnapshot;
  alreadyRunning: boolean;
} {
  pruneExpiredRuns();
  const store = getStore();

  for (const existing of store.runs.values()) {
    if (
      existing.workspaceId === options.workspaceId &&
      existing.projectId === options.project.id &&
      existing.status === 'running'
    ) {
      return { run: toSnapshot(existing, { includeProjects: false }), alreadyRunning: true };
    }
  }

  const now = Date.now();
  const runId = `run-${now}-${Math.random().toString(36).slice(2, 6)}`;
  const projectBeforeRun: ProjectRecord = JSON.parse(JSON.stringify(options.project));
  const pendingUser: ActiveAgentPendingUser = {
    prompt: options.request.prompt,
    ...(options.request.displayContent ? { displayPrompt: options.request.displayContent } : {}),
    ...(options.request.syncSource ? { syncSource: options.request.syncSource } : {}),
    ...(options.request.referenceImages ? { attachments: options.request.referenceImages } : {}),
    ...(options.request.contextRefs ? { contextRefs: options.request.contextRefs } : {}),
    ...(options.request.quotedContext ? { quotedContext: options.request.quotedContext } : {}),
  };

  const initialModelIdentity = resolveRunModelIdentitySnapshot(options.request);
  const entry: InternalAgentRun = {
    runId,
    projectId: options.project.id,
    workspaceId: options.workspaceId,
    stage: options.request.stage,
    status: 'running',
    startedAt: now,
    updatedAt: now,
    pendingUser,
    thinking: '',
    toolSteps: [],
    text: '',
    ...initialModelIdentity,
    baseProject: projectBeforeRun,
    unacknowledged: false,
    abortController: new AbortController(),
    subscribers: new Set(),
  };

  store.runs.set(runId, entry);
  void persistJournalFromMemory(options.journalDataRoot);

  const runner = options.executeRun || streamCloudDesignAgent;
  const idleTimeoutMs = resolveAgentStreamIdleTimeoutMs(options.idleTimeoutMs);
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOutByWatchdog = false;
  let stepTokensReported = 0;
  let settledCalled = false;

  const notifySettledOnce = async (
    status: 'completed' | 'aborted' | 'error',
    result?: AgentRunResponse
  ) => {
    if (settledCalled) return;
    settledCalled = true;
    try {
      await options.onSettled?.({
        status,
        stepTokensReported,
        thinkingChars: entry.thinking.length,
        textChars: entry.text.length,
        ...(result ? { result } : {}),
      });
    } catch {
      // Never block run cleanup on metering callback errors
    }
  };

  const handleStepTokenUsage = (delta: number) => {
    if (!Number.isFinite(delta) || delta <= 0) return;
    const rounded = Math.round(delta);
    stepTokensReported += rounded;
    void Promise.resolve(options.onStepTokenUsage?.(rounded)).catch(() => undefined);
  };

  const clearWatchdog = () => {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = undefined;
    }
  };
  entry.abortController.signal.addEventListener('abort', clearWatchdog, { once: true });

  const finalizeInFlightToolSteps = () => {
    entry.toolSteps = entry.toolSteps.map((s) =>
      s.status === 'running' ? { ...s, status: 'error' } : s
    );
  };

  const armWatchdog = () => {
    clearWatchdog();
    if (idleTimeoutMs <= 0 || entry.status !== 'running') return;
    watchdogTimer = setTimeout(() => {
      if (entry.status !== 'running') return;
      timedOutByWatchdog = true;
      const secs = Math.max(1, Math.round(idleTimeoutMs / 1000));
      const timeoutMsg =
        options.request.locale === 'en'
          ? `Model stream stayed idle for ${secs}s and was automatically terminated to release the project lock｜Click Retry to run again.`
          : `模型响应流超过 ${secs} 秒无新事件，已自动熔断并释放项目运行锁｜请点击重试再次生成。`;
      entry.completedAt = Date.now();
      entry.updatedAt = entry.completedAt;
      finalizeInFlightToolSteps();
      entry.status = 'error';
      entry.streamingHtmlPreview = undefined;
      entry.error = timeoutMsg;
      entry.errorCode = 'MODEL_ERROR';
      entry.unacknowledged = entry.subscribers.size === 0;
      try {
        entry.abortController.abort(new Error(timeoutMsg));
      } catch {
        // ignore abort error
      }
      void persistJournalFromMemory(options.journalDataRoot);
      void notifySettledOnce('error');
      broadcast(entry, {
        type: 'error',
        code: 'MODEL_ERROR',
        message: timeoutMsg,
        ...(entry.agentBadge ? { agentBadge: entry.agentBadge } : {}),
        ...(entry.modelUsed ? { modelUsed: entry.modelUsed } : {}),
      });
      entry.subscribers.clear();
    }, idleTimeoutMs);
    if (typeof watchdogTimer.unref === 'function') {
      watchdogTimer.unref();
    }
  };

  /**
   * Lightweight liveness heartbeat decoupled from UI SSE broadcasts:
   * resets the idle watchdog on raw HTTP stream bytes, tool-call argument deltas,
   * reasoning deltas, and local CLI / MCP stream activity without spamming UI frames.
   */
  const onActivity = () => {
    if (timedOutByWatchdog || entry.status !== 'running') return;
    armWatchdog();
    entry.updatedAt = Date.now();
  };

  const onEvent = (ev: AgentStreamEvent) => {
    if (timedOutByWatchdog || ev.type === 'done') return;
    onActivity();
    if (ev.type === 'thinking_delta') {
      entry.thinking += ev.delta;
    } else if (ev.type === 'tool_start') {
      if (entry.toolSteps.some((s) => s.id === ev.step.id)) {
        entry.toolSteps = entry.toolSteps.map((s) =>
          s.id === ev.step.id ? { ...ev.step } : s
        );
      } else {
        entry.toolSteps.push({ ...ev.step });
      }
    } else if (ev.type === 'tool_done') {
      if (entry.toolSteps.some((s) => s.id === ev.step.id)) {
        entry.toolSteps = entry.toolSteps.map((s) =>
          s.id === ev.step.id ? { ...ev.step } : s
        );
      } else {
        entry.toolSteps.push({ ...ev.step });
      }
      if (ev.step.name === 'write_html') {
        entry.streamingHtmlPreview = undefined;
      }
    } else if (ev.type === 'text_delta') {
      entry.text += ev.delta;
    } else if (ev.type === 'html_preview_delta') {
      entry.streamingHtmlPreview = {
        toolCallId: ev.toolCallId,
        filePath: ev.filePath,
        html: ev.html,
        ...(ev.done ? { done: true } : {}),
      };
    } else if (ev.type === 'project_update') {
      entry.latestProject = ev.project;
      entry.streamingHtmlPreview = undefined;
    } else if (ev.type === 'catalog_update') {
      entry.latestCatalog = ev.catalog;
    } else if (ev.type === 'resources_update') {
      void Promise.resolve(options.onResourcesMutated?.(ev)).catch(() => undefined);
    }
    broadcast(entry, ev);
  };

  void (async () => {
    armWatchdog();
    try {
      const result = await runner(
        options.project,
        options.request,
        onEvent,
        entry.abortController.signal,
        undefined,
        options.actor,
        onActivity,
        handleStepTokenUsage,
        options.fallbackByokConfigs
      );

      clearWatchdog();
      entry.streamingHtmlPreview = undefined;
      if (timedOutByWatchdog) {
        return;
      }

      if (entry.abortController.signal.aborted) {
        entry.status = 'aborted';
        entry.completedAt = Date.now();
        entry.updatedAt = entry.completedAt;
        await persistJournalFromMemory(options.journalDataRoot);
        await notifySettledOnce('aborted', result);
        broadcast(entry, { type: 'aborted', runId });
        entry.subscribers.clear();
        return;
      }

      const saved = await options.persistProject(projectBeforeRun, result);
      await options.onCompleted?.(result, saved);
      await notifySettledOnce('completed', result);

      const finalResponse: AgentRunResponse = {
        ...result,
        project: saved,
      };
      entry.finalResponse = finalResponse;
      entry.latestProject = saved;
      if (result.agentBadge) entry.agentBadge = result.agentBadge;
      if (result.modelUsed) entry.modelUsed = result.modelUsed;
      if (result.catalog) {
        entry.latestCatalog = result.catalog;
      }
      entry.status = 'completed';
      entry.completedAt = Date.now();
      entry.updatedAt = entry.completedAt;
      await persistJournalFromMemory(options.journalDataRoot);

      broadcast(entry, { type: 'done', response: finalResponse });
      entry.subscribers.clear();
    } catch (err) {
      clearWatchdog();
      entry.streamingHtmlPreview = undefined;
      if (timedOutByWatchdog) {
        return;
      }
      entry.completedAt = Date.now();
      entry.updatedAt = entry.completedAt;
      if (entry.abortController.signal.aborted) {
        entry.status = 'aborted';
        await persistJournalFromMemory(options.journalDataRoot);
        await notifySettledOnce('aborted');
        broadcast(entry, { type: 'aborted', runId });
        entry.subscribers.clear();
        return;
      }

      const errorCode: 'MODEL_NOT_CONFIGURED' | 'MODEL_ERROR' =
        err instanceof ModelNotConfiguredError ? 'MODEL_NOT_CONFIGURED' : 'MODEL_ERROR';
      if (errorCode === 'MODEL_NOT_CONFIGURED') {
        entry.agentBadge = undefined;
        entry.modelUsed = undefined;
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      finalizeInFlightToolSteps();
      entry.status = 'error';
      entry.error = errorMessage;
      entry.errorCode = errorCode;
      entry.unacknowledged = entry.subscribers.size === 0;
      await persistJournalFromMemory(options.journalDataRoot);
      await notifySettledOnce('error');

      broadcast(entry, {
        type: 'error',
        code: errorCode,
        message: errorMessage,
        ...(entry.agentBadge ? { agentBadge: entry.agentBadge } : {}),
        ...(entry.modelUsed ? { modelUsed: entry.modelUsed } : {}),
      });
      entry.subscribers.clear();
    } finally {
      clearWatchdog();
    }
  })();

  return { run: toSnapshot(entry, { includeProjects: false }), alreadyRunning: false };
}

/**
 * Lists currently active runs (plus any unacknowledged background errors or server-restart
 * interruptions) scoped strictly to `workspaceId`.
 */
export async function listWorkspaceAgentRuns(
  workspaceId: string,
  opts?: { projectId?: string; journalDataRoot?: string }
): Promise<ActiveAgentRunSnapshot[]> {
  await hydrateOrphanedJournalRunsIfNeeded(opts?.journalDataRoot);
  pruneExpiredRuns();

  const store = getStore();
  const list: ActiveAgentRunSnapshot[] = [];
  for (const run of store.runs.values()) {
    if (run.workspaceId !== workspaceId) continue;
    if (opts?.projectId && run.projectId !== opts.projectId) continue;
    if (
      run.status === 'running' ||
      ((run.status === 'error' || run.status === 'interrupted') && run.unacknowledged)
    ) {
      list.push(toSnapshot(run, { includeProjects: false }));
    }
  }
  return list.sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * Subscribes a live SSE client to a running (or recently finished) agent run.
 * Unsubscribing ONLY detaches this listener — it NEVER cancels the underlying LLM run.
 */
export function subscribeToAgentRun(
  runId: string,
  workspaceId: string,
  listener: (ev: AgentStreamEvent) => void
): { snapshot: ActiveAgentRunSnapshot; unsubscribe: () => void } | null {
  pruneExpiredRuns();
  const store = getStore();
  const entry = store.runs.get(runId);
  if (!entry || entry.workspaceId !== workspaceId) {
    return null;
  }

  const snapshot = toSnapshot(entry, { includeProjects: true });
  if (entry.status !== 'running') {
    entry.unacknowledged = false;
    return { snapshot, unsubscribe: () => {} };
  }

  entry.subscribers.add(listener);
  return {
    snapshot,
    unsubscribe: () => {
      entry.subscribers.delete(listener);
    },
  };
}

/**
 * Explicitly cancels a running agent job (triggered only when the user clicks "停止"),
 * or acknowledges/dismisses a terminal error/interrupted run snapshot.
 */
export async function cancelAgentRun(
  runId: string,
  workspaceId: string,
  opts?: { journalDataRoot?: string }
): Promise<{ ok: boolean; status?: AgentRunLifecycleStatus }> {
  pruneExpiredRuns();
  const store = getStore();
  const entry = store.runs.get(runId);
  if (!entry || entry.workspaceId !== workspaceId) {
    return { ok: false };
  }

  if (entry.status === 'running') {
    entry.abortController.abort();
    entry.status = 'aborted';
    entry.completedAt = Date.now();
    entry.updatedAt = entry.completedAt;
    entry.unacknowledged = false;
    await persistJournalFromMemory(opts?.journalDataRoot);
    broadcast(entry, { type: 'aborted', runId });
    entry.subscribers.clear();
    return { ok: true, status: 'aborted' };
  }

  entry.unacknowledged = false;
  if (entry.status === 'interrupted' || entry.status === 'error') {
    store.runs.delete(runId);
  }
  return { ok: true, status: entry.status };
}

/**
 * Cancels and removes all runs scoped to a specific project (called when deleting a project).
 */
export async function cancelProjectAgentRuns(
  projectId: string,
  workspaceId: string,
  opts?: { journalDataRoot?: string }
): Promise<number> {
  const store = getStore();
  let cancelled = 0;
  for (const [runId, entry] of Array.from(store.runs.entries())) {
    if (entry.workspaceId !== workspaceId || entry.projectId !== projectId) continue;
    if (entry.status === 'running') {
      entry.abortController.abort();
      entry.status = 'aborted';
      entry.completedAt = Date.now();
      entry.updatedAt = entry.completedAt;
      broadcast(entry, { type: 'aborted', runId });
      entry.subscribers.clear();
    }
    store.runs.delete(runId);
    cancelled += 1;
  }
  if (cancelled > 0) {
    await persistJournalFromMemory(opts?.journalDataRoot);
  }
  return cancelled;
}

/**
 * Cancels and removes all runs scoped to a deleted workspace so background agents never outlive it.
 */
export async function cancelWorkspaceAgentRuns(
  workspaceId: string,
  opts?: { journalDataRoot?: string }
): Promise<number> {
  const store = getStore();
  let cancelled = 0;
  for (const [runId, entry] of Array.from(store.runs.entries())) {
    if (entry.workspaceId !== workspaceId) continue;
    if (entry.status === 'running') {
      entry.abortController.abort();
      entry.status = 'aborted';
      entry.completedAt = Date.now();
      entry.updatedAt = entry.completedAt;
      broadcast(entry, { type: 'aborted', runId });
      entry.subscribers.clear();
    }
    store.runs.delete(runId);
    cancelled += 1;
  }
  if (cancelled > 0) {
    await persistJournalFromMemory(opts?.journalDataRoot);
  }
  return cancelled;
}

/** Waits for any queued async journal writes to finish (for graceful shutdown & deterministic tests) */
export function flushAgentRunJournalWrites(): Promise<void> {
  return getStore().journalWriteChain.then(() => undefined);
}

/** Test-only helper to reset in-memory run state cleanly between isolated unit tests */
export function resetAgentRunManagerForTests(customBootId?: string): void {
  globalThis.__hidesignAgentRunManager = {
    bootId: customBootId || `test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    runs: new Map(),
    journalHydrated: false,
    journalWriteChain: Promise.resolve(),
  };
}
