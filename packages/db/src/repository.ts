import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import {
  isProjectTrashExpired,
  normalizeProjectFolder,
  normalizeProjectLifecycleStatus,
  normalizeProjectScreens,
  normalizeProjectTags,
  normalizeProjectWireframeCompat,
  parseProjectUpdatedAtMs,
  prepareStageSyncBeforeDesignSystemMutation,
  sanitizeProjectSketchMetadata,
  sortProjects,
  stripProjectForListSummary,
  toProjectListSummary,
  TRASH_RETENTION_DAYS,
  type ProjectCommentRecord,
  type ProjectLifecycleStatus,
  type ProjectListSummary,
  type ProjectRecord,
  type PublicShareConfig,
  type UiLocale,
} from '@hidesign/shared';
import { hashPasswordAsync } from './crypto';
import { getPgDb } from './pgClient';
import * as schema from './schema';
import { createBlobStorage, inferBlobContentType, resolveDataRoot } from './storage';

const DEFAULT_WORKSPACE_ID = 'ws-demo';
const DEFAULT_STORE_FLUSH_DEBOUNCE_MS = 100;
const DEFAULT_STORE_FLUSH_MAX_WAIT_MS = 600;
const MAX_IDLE_STORE_STATES = 16;

interface StoreEnvelope {
  projects: ProjectRecord[];
}

interface CachedProjectsData {
  projects: ProjectRecord[];
  projectsById: Map<string, ProjectRecord>;
  projectsByShareSlug: Map<string, ProjectRecord>;
}

type DiskBaseline =
  | { exists: false }
  | {
      exists: true;
      ino: number;
      size: number;
      mtimeMs: number;
      ctimeMs: number;
    };

interface PerFileProjectStoreState {
  filePath: string;
  dataRoot: string;
  lockChain: Promise<unknown>;
  inflightRead: Promise<CachedProjectsData | null> | null;
  inFlightWriteIno: number | null;
  cached: CachedProjectsData | null;
  diskBaseline: DiskBaseline | null;
  dirty: boolean;
  revision: number;
  flushedRevision: number;
  firstDirtyAt: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  diskFlushCount: number;
}

interface GlobalProjectStoreSingleton {
  storeStatesByPath: Map<string, PerFileProjectStoreState>;
  normalizedProjectCache: WeakMap<ProjectRecord, ProjectRecord>;
  serializedProjectBufCache: WeakMap<ProjectRecord, Buffer>;
}

const GLOBAL_PROJECT_STORE_SINGLETON_KEY = '__hidesignProjectStoreSingleton_v1';

declare global {
  // eslint-disable-next-line no-var
  var __hidesignFlushPendingProjectStoreWrites:
    | ((targetDataDir?: string) => Promise<void>)
    | undefined;
  // eslint-disable-next-line no-var
  var __hidesignFlushPendingProjectStoreWritesSync:
    | ((targetDataDir?: string) => void)
    | undefined;
}

function getGlobalProjectStoreSingleton(): GlobalProjectStoreSingleton {
  const g = globalThis as Record<string, unknown>;
  let existing = g[GLOBAL_PROJECT_STORE_SINGLETON_KEY] as GlobalProjectStoreSingleton | undefined;
  if (!existing) {
    existing = {
      storeStatesByPath: new Map<string, PerFileProjectStoreState>(),
      normalizedProjectCache: new WeakMap<ProjectRecord, ProjectRecord>(),
      serializedProjectBufCache: new WeakMap<ProjectRecord, Buffer>(),
    };
    g[GLOBAL_PROJECT_STORE_SINGLETON_KEY] = existing;
  }
  return existing;
}

const {
  storeStatesByPath,
  normalizedProjectCache,
  serializedProjectBufCache,
} = getGlobalProjectStoreSingleton();

const STORE_EMPTY_BUF = Buffer.from('{"projects":[]}', 'utf8');
const STORE_PREFIX_BUF = Buffer.from('{"projects":[', 'utf8');
const STORE_COMMA_BUF = Buffer.from(',', 'utf8');
const STORE_SUFFIX_BUF = Buffer.from(']}', 'utf8');
const WRITEV_BATCH_LIMIT = 256; // Safely below POSIX/macOS IOV_MAX (1024)

function resolveStoreDebounceMs(): number {
  const raw = process.env.HIDESIGN_STORE_FLUSH_DEBOUNCE_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.min(5000, Math.trunc(n));
  }
  return DEFAULT_STORE_FLUSH_DEBOUNCE_MS;
}

function getProjectStoreStateForDataRoot(rawDataRoot?: string): PerFileProjectStoreState {
  const dataRoot = path.resolve(rawDataRoot ?? resolveDataRoot());
  const filePath = path.join(dataRoot, 'projects.json');
  let state = storeStatesByPath.get(filePath);
  if (!state) {
    if (storeStatesByPath.size >= MAX_IDLE_STORE_STATES) {
      for (const [key, candidate] of storeStatesByPath.entries()) {
        if (
          key !== filePath &&
          !candidate.dirty &&
          !candidate.flushTimer &&
          !candidate.inflightRead &&
          candidate.inFlightWriteIno === null
        ) {
          storeStatesByPath.delete(key);
          if (storeStatesByPath.size < MAX_IDLE_STORE_STATES) break;
        }
      }
    }
    state = {
      filePath,
      dataRoot,
      lockChain: Promise.resolve(),
      inflightRead: null,
      inFlightWriteIno: null,
      cached: null,
      diskBaseline: null,
      dirty: false,
      revision: 0,
      flushedRevision: 0,
      firstDirtyAt: 0,
      flushTimer: null,
      diskFlushCount: 0,
    };
    storeStatesByPath.set(filePath, state);
  }
  return state;
}

function getProjectStoreState(): PerFileProjectStoreState {
  return getProjectStoreStateForDataRoot();
}

function withStoreLock<T>(state: PerFileProjectStoreState, fn: () => Promise<T>): Promise<T> {
  const run = state.lockChain.then(fn, fn);
  state.lockChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function cancelFlushTimer(state: PerFileProjectStoreState): void {
  if (state.flushTimer !== null) {
    clearTimeout(state.flushTimer);
    state.flushTimer = null;
  }
}

function doesStatMatchBaseline(
  st: { ino: number; size: number; mtimeMs: number; ctimeMs: number } | null,
  baseline: DiskBaseline
): boolean {
  if (!baseline.exists) {
    return st === null;
  }
  if (!st) return false;
  return (
    st.ino === baseline.ino &&
    st.size === baseline.size &&
    st.mtimeMs === baseline.mtimeMs &&
    st.ctimeMs === baseline.ctimeMs
  );
}

function buildProjectStoreIndexes(projects: ProjectRecord[]): {
  projectsById: Map<string, ProjectRecord>;
  projectsByShareSlug: Map<string, ProjectRecord>;
} {
  const projectsById = new Map<string, ProjectRecord>();
  const projectsByShareSlug = new Map<string, ProjectRecord>();
  for (let i = 0; i < projects.length; i += 1) {
    const p = projects[i];
    if (p.id) projectsById.set(p.id, p);
    if (p.shareSlug) projectsByShareSlug.set(p.shareSlug, p);
  }
  return { projectsById, projectsByShareSlug };
}

async function readStoreCachedInternal(
  explicitState?: PerFileProjectStoreState
): Promise<CachedProjectsData | null> {
  const state = explicitState ?? getProjectStoreState();
  const { filePath } = state;

  let st: Awaited<ReturnType<typeof fs.stat>> | null = null;
  try {
    st = await fs.stat(filePath);
  } catch {
    st = null;
  }

  if (state.cached) {
    if (st && state.inFlightWriteIno !== null && st.ino === state.inFlightWriteIno) {
      return state.cached;
    }
    if (state.diskBaseline && doesStatMatchBaseline(st, state.diskBaseline)) {
      return state.cached;
    }
  } else if (st === null && state.diskBaseline && !state.diskBaseline.exists) {
    return null;
  }

  // Disk either has not been read yet or was modified externally by another process / test setup.
  if (st === null) {
    cancelFlushTimer(state);
    state.dirty = false;
    state.firstDirtyAt = 0;
    state.cached = null;
    state.diskBaseline = { exists: false };
    return null;
  }

  if (state.inflightRead) {
    return state.inflightRead;
  }

  const loadPromise = (async (): Promise<CachedProjectsData | null> => {
    try {
      // Pin the exact inode via FileHandle so `stat()` and `readFile()` are guaranteed atomic
      // against concurrent cross-process atomic renames (no stat/readFile TOCTOU).
      const fh = await fs.open(filePath, 'r');
      let raw: string;
      let fhStat: Awaited<ReturnType<typeof fh.stat>>;
      try {
        fhStat = await fh.stat();
        raw = await fh.readFile('utf8');
      } finally {
        await fh.close();
      }
      const parsed = JSON.parse(raw) as StoreEnvelope;
      if (Array.isArray(parsed.projects)) {
        cancelFlushTimer(state);
        state.dirty = false;
        state.firstDirtyAt = 0;
        const { projectsById, projectsByShareSlug } = buildProjectStoreIndexes(parsed.projects);
        state.cached = {
          projects: parsed.projects,
          projectsById,
          projectsByShareSlug,
        };
        state.diskBaseline = {
          exists: true,
          ino: fhStat.ino,
          size: fhStat.size,
          mtimeMs: fhStat.mtimeMs,
          ctimeMs: fhStat.ctimeMs,
        };
        return state.cached;
      }
    } catch {
      cancelFlushTimer(state);
      state.dirty = false;
      state.firstDirtyAt = 0;
      state.cached = null;
      state.diskBaseline = { exists: false };
      // New or missing store starts as a clean blank workspace (never auto-seeds demo projects)
    }
    return null;
  })();

  state.inflightRead = loadPromise;
  try {
    return await loadPromise;
  } finally {
    if (state.inflightRead === loadPromise) {
      state.inflightRead = null;
    }
  }
}

async function readStoreRaw(state?: PerFileProjectStoreState): Promise<StoreEnvelope> {
  const cached = await readStoreCachedInternal(state);
  return { projects: cached ? [...cached.projects] : [] };
}

function buildStoreWritevBuffers(projects: ProjectRecord[]): Buffer[] {
  if (projects.length === 0) return [STORE_EMPTY_BUF];
  const buffers: Buffer[] = [STORE_PREFIX_BUF];
  for (let i = 0; i < projects.length; i += 1) {
    if (i > 0) buffers.push(STORE_COMMA_BUF);
    const project = projects[i];
    const cached = serializedProjectBufCache.get(project);
    if (cached !== undefined) {
      buffers.push(cached);
      continue;
    }
    const encoded = Buffer.from(JSON.stringify(project), 'utf8');
    serializedProjectBufCache.set(project, encoded);
    buffers.push(encoded);
  }
  buffers.push(STORE_SUFFIX_BUF);
  return buffers;
}

async function writeAllBuffers(
  fh: Awaited<ReturnType<typeof fs.open>>,
  buffers: Buffer[]
): Promise<void> {
  for (let start = 0; start < buffers.length; start += WRITEV_BATCH_LIMIT) {
    let slice: Buffer[] = buffers.slice(start, start + WRITEV_BATCH_LIMIT);
    while (slice.length > 0) {
      const { bytesWritten } = await fh.writev(slice);
      if (bytesWritten <= 0) {
        throw new Error('Short writev to projects store');
      }
      let remaining = bytesWritten;
      let idx = 0;
      while (idx < slice.length && remaining >= slice[idx].length) {
        remaining -= slice[idx].length;
        idx += 1;
      }
      if (idx >= slice.length) {
        break;
      }
      if (remaining > 0) {
        slice = [slice[idx].subarray(remaining), ...slice.slice(idx + 1)];
      } else {
        slice = slice.slice(idx);
      }
    }
  }
}

function writeAllBuffersSync(fd: number, buffers: Buffer[]): void {
  for (let start = 0; start < buffers.length; start += WRITEV_BATCH_LIMIT) {
    let slice: Buffer[] = buffers.slice(start, start + WRITEV_BATCH_LIMIT);
    while (slice.length > 0) {
      const bytesWritten = fsSync.writevSync(fd, slice);
      if (bytesWritten <= 0) {
        throw new Error('Short writevSync to projects store');
      }
      let remaining = bytesWritten;
      let idx = 0;
      while (idx < slice.length && remaining >= slice[idx].length) {
        remaining -= slice[idx].length;
        idx += 1;
      }
      if (idx >= slice.length) {
        break;
      }
      if (remaining > 0) {
        slice = [slice[idx].subarray(remaining), ...slice.slice(idx + 1)];
      } else {
        slice = slice.slice(idx);
      }
    }
  }
}

async function shouldSkipBackgroundTimerForInactiveRoot(
  state: PerFileProjectStoreState,
  explicitlyRequested: boolean
): Promise<boolean> {
  if (explicitlyRequested) return false;
  const activeRoot = path.resolve(resolveDataRoot());
  if (activeRoot === state.dataRoot) return false;
  // `HIDESIGN_DATA_DIR` switched away from `state.dataRoot` (e.g. inside a unit test's `finally`
  // block right before `fs.rm(tmpDir)`). Keep `state.cached` + `state.dirty` intact in memory so
  // switching back or calling `flushPendingProjectStoreWrites(dir)` / `exit` flushes if `dataRoot`
  // still exists, while never opening `.tmp` files concurrently with `fs.rm(tmpDir)`!
  try {
    await fs.stat(state.dataRoot);
  } catch {
    state.dirty = false;
    state.firstDirtyAt = 0;
    storeStatesByPath.delete(state.filePath);
  }
  return true;
}

async function flushStoreStateUnlocked(
  state: PerFileProjectStoreState,
  explicitlyRequested = false
): Promise<void> {
  cancelFlushTimer(state);
  if (!state.dirty || !state.cached) return;
  if (await shouldSkipBackgroundTimerForInactiveRoot(state, explicitlyRequested)) {
    return;
  }

  const { filePath, dataRoot } = state;
  const snapshotProjects = state.cached.projects;
  const targetRevision = state.revision;
  await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
  if (await shouldSkipBackgroundTimerForInactiveRoot(state, explicitlyRequested)) {
    return;
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  const buffers = buildStoreWritevBuffers(snapshotProjects);
  let tmpStat: Awaited<ReturnType<typeof fs.stat>> | null = null;
  try {
    const fh = await fs.open(tmpPath, 'w', 0o600);
    try {
      await writeAllBuffers(fh, buffers);
      tmpStat = await fh.stat();
    } finally {
      await fh.close();
    }
    state.inFlightWriteIno = tmpStat.ino;
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    state.inFlightWriteIno = null;
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }

  try {
    const st = await fs.stat(filePath);
    state.inFlightWriteIno = null;
    state.diskFlushCount += 1;
    if (tmpStat && st.ino === tmpStat.ino && st.size === tmpStat.size) {
      state.diskBaseline = {
        exists: true,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      };
      state.flushedRevision = targetRevision;
      if (state.revision === targetRevision) {
        state.dirty = false;
        state.firstDirtyAt = 0;
      }
    } else {
      state.cached = null;
      state.diskBaseline = null;
      state.dirty = false;
      state.firstDirtyAt = 0;
    }
  } catch {
    state.inFlightWriteIno = null;
    state.cached = null;
    state.diskBaseline = null;
    state.dirty = false;
    state.firstDirtyAt = 0;
  }
}

function flushStoreStateAsync(
  state: PerFileProjectStoreState,
  explicitlyRequested = false
): Promise<void> {
  return withStoreLock(state, () => flushStoreStateUnlocked(state, explicitlyRequested));
}

function scheduleCoalescedFlush(state: PerFileProjectStoreState): void {
  const debounceMs = resolveStoreDebounceMs();
  const now = Date.now();
  if (!state.firstDirtyAt) {
    state.firstDirtyAt = now;
  }
  const elapsed = Math.max(0, now - state.firstDirtyAt);
  const remainingMax = Math.max(0, DEFAULT_STORE_FLUSH_MAX_WAIT_MS - elapsed);
  const delayMs = Math.min(debounceMs, remainingMax);
  cancelFlushTimer(state);
  const timer = setTimeout(() => {
    state.flushTimer = null;
    void flushStoreStateAsync(state, false).catch((err) => {
      console.error(`[db] Coalesced projects.json flush failed for "${state.filePath}":`, err);
    });
  }, delayMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  state.flushTimer = timer;
}

async function commitStoreMutation(
  state: PerFileProjectStoreState,
  store: StoreEnvelope
): Promise<void> {
  const snapshot = [...store.projects];
  const { projectsById, projectsByShareSlug } = buildProjectStoreIndexes(snapshot);
  state.cached = {
    projects: snapshot,
    projectsById,
    projectsByShareSlug,
  };
  if (!state.diskBaseline) {
    state.diskBaseline = { exists: false };
  }
  state.revision += 1;
  state.dirty = true;
  if (!state.firstDirtyAt) {
    state.firstDirtyAt = Date.now();
  }
  if (resolveStoreDebounceMs() <= 0) {
    await flushStoreStateUnlocked(state, true);
    return;
  }
  scheduleCoalescedFlush(state);
}

/**
 * Synchronously flushes any dirty in-memory project stores on process exit / termination signals
 * so coalesced writes NEVER lose committed mutations on shutdown or `process.exit()`.
 */
export function flushPendingProjectStoreWritesSync(targetDataDir?: string): void {
  const targets = targetDataDir
    ? [storeStatesByPath.get(path.join(path.resolve(targetDataDir), 'projects.json'))].filter(
        (s): s is PerFileProjectStoreState => Boolean(s)
      )
    : Array.from(storeStatesByPath.values());

  const activeRoot = path.resolve(resolveDataRoot());
  for (const state of targets) {
    cancelFlushTimer(state);
    if (!state.dirty || !state.cached) continue;
    if (!targetDataDir && activeRoot !== state.dataRoot && !fsSync.existsSync(state.dataRoot)) {
      state.dirty = false;
      state.firstDirtyAt = 0;
      storeStatesByPath.delete(state.filePath);
      continue;
    }
    const { filePath, dataRoot } = state;
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.sync.tmp`;
    try {
      fsSync.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
      const buffers = buildStoreWritevBuffers(state.cached.projects);
      const fd = fsSync.openSync(tmpPath, 'w', 0o600);
      try {
        writeAllBuffersSync(fd, buffers);
      } finally {
        fsSync.closeSync(fd);
      }
      fsSync.renameSync(tmpPath, filePath);
      const st = fsSync.statSync(filePath);
      state.diskFlushCount += 1;
      state.diskBaseline = {
        exists: true,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      };
      state.flushedRevision = state.revision;
      state.dirty = false;
      state.firstDirtyAt = 0;
    } catch {
      try {
        fsSync.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

/**
 * Awaits all pending coalesced `projects.json` disk flushes (either for a specific `targetDataDir`
 * or across all active `HIDESIGN_DATA_DIR` stores).
 */
export async function flushPendingProjectStoreWrites(targetDataDir?: string): Promise<void> {
  if (targetDataDir) {
    const state = storeStatesByPath.get(path.join(path.resolve(targetDataDir), 'projects.json'));
    if (!state) return;
    cancelFlushTimer(state);
    await flushStoreStateAsync(state, true);
    return;
  }
  const activeRoot = path.resolve(resolveDataRoot());
  const states = Array.from(storeStatesByPath.values());
  await Promise.all(
    states.map((state) => {
      cancelFlushTimer(state);
      const shouldForce = state.dataRoot === activeRoot || fsSync.existsSync(state.dataRoot);
      return flushStoreStateAsync(state, shouldForce);
    })
  );
}

export function getProjectStoreWriteStats(targetDataDir?: string): {
  diskFlushCount: number;
  dirty: boolean;
  revision: number;
  flushedRevision: number;
} {
  const state = getProjectStoreStateForDataRoot(targetDataDir);
  return {
    diskFlushCount: state.diskFlushCount,
    dirty: state.dirty,
    revision: state.revision,
    flushedRevision: state.flushedRevision,
  };
}

globalThis.__hidesignFlushPendingProjectStoreWrites = flushPendingProjectStoreWrites;
globalThis.__hidesignFlushPendingProjectStoreWritesSync = flushPendingProjectStoreWritesSync;

const PROCESS_FLUSH_HOOKS_KEY = '__hidesignProjectStoreFlushHooksRegistered_v1';
if (
  typeof process !== 'undefined' &&
  typeof process.on === 'function' &&
  !(globalThis as Record<string, unknown>)[PROCESS_FLUSH_HOOKS_KEY]
) {
  (globalThis as Record<string, unknown>)[PROCESS_FLUSH_HOOKS_KEY] = true;
  process.on('beforeExit', () => {
    const hasDirty = Array.from(storeStatesByPath.values()).some((s) => s.dirty);
    if (hasDirty) {
      void (
        globalThis.__hidesignFlushPendingProjectStoreWrites ?? flushPendingProjectStoreWrites
      )().catch(() => undefined);
    }
  });
  process.on('exit', () => {
    (globalThis.__hidesignFlushPendingProjectStoreWritesSync ?? flushPendingProjectStoreWritesSync)();
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const onSignal = () => {
      (
        globalThis.__hidesignFlushPendingProjectStoreWritesSync ?? flushPendingProjectStoreWritesSync
      )();
      // If no application server (e.g. server.mjs) owns graceful drain for this signal,
      // restore default OS signal disposition so standalone CLI/test runs exit normally.
      if (process.listenerCount(sig) <= 1) {
        process.off(sig, onSignal);
        try {
          process.kill(process.pid, sig);
        } catch {
          process.exit(1);
        }
      }
    };
    process.on(sig, onSignal);
  }
}

function sha256ContentHex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

const s3ConfirmedObjectSha256 = new Map<string, string>();
const s3ConfirmedRelPathsByProject = new Map<string, Set<string>>();

export function resetS3SyncHashCacheForTests(): void {
  s3ConfirmedObjectSha256.clear();
  s3ConfirmedRelPathsByProject.clear();
}

export interface IncrementalS3SyncPlan {
  uploads: Array<{ relPath: string; objectKey: string; content: string; sha256: string }>;
  skippedPaths: string[];
  orphanKeys: string[];
}

/**
 * Computes an incremental SHA-256 diff plan for S3/R2/MinIO artifact mirroring so unchanged
 * HTML/asset files are never redundantly re-uploaded on metadata edits, chat turns, or single-page saves.
 * Relies strictly on confirmed S3 object SHA-256 hashes so in-place mutations of `project.files`
 * before `saveProject(project)` can never falsely skip an unmirrored upload.
 */
export function computeIncrementalS3SyncPlan(params: {
  workspaceId: string;
  projectId: string;
  currentFiles: Record<string, string>;
  previousFilePaths?: Iterable<string>;
  confirmedRelPaths?: Iterable<string>;
  confirmedObjectHashes?: ReadonlyMap<string, string>;
  hashNamespace?: string;
}): IncrementalS3SyncPlan {
  const ns = params.hashNamespace ? `${params.hashNamespace}|` : '';
  const currentEntries = Object.entries(params.currentFiles || {});
  const currentKeys = new Set(currentEntries.map(([k]) => k));
  const uploads: IncrementalS3SyncPlan['uploads'] = [];
  const skippedPaths: string[] = [];

  for (const [relPath, content] of currentEntries) {
    const objectKey = `${params.workspaceId}/${params.projectId}/${relPath}`;
    const cacheKey = `${ns}${objectKey}`;
    const nextSha = sha256ContentHex(content || '');
    const confirmedSha = params.confirmedObjectHashes?.get(cacheKey);
    if (confirmedSha !== undefined && confirmedSha === nextSha) {
      skippedPaths.push(relPath);
    } else {
      uploads.push({ relPath, objectKey, content, sha256: nextSha });
    }
  }

  const candidateOldPaths = new Set<string>();
  if (params.previousFilePaths) {
    for (const p of params.previousFilePaths) candidateOldPaths.add(p);
  }
  if (params.confirmedRelPaths) {
    for (const p of params.confirmedRelPaths) candidateOldPaths.add(p);
  }

  const orphanKeys: string[] = [];
  for (const oldPath of candidateOldPaths) {
    if (!currentKeys.has(oldPath)) {
      orphanKeys.push(`${params.workspaceId}/${params.projectId}/${oldPath}`);
    }
  }

  return { uploads, skippedPaths, orphanKeys };
}

/**
 * Write-through S3/R2/MinIO mirror for project artifacts when S3 env vars are configured.
 * Uploads ONLY changed/new files via SHA-256 comparison and deletes removed/renamed orphan keys.
 */
async function syncRemoteBlobsIfConfigured(
  project: ProjectRecord,
  previousFilePaths?: Iterable<string>,
  _previousFiles?: Record<string, string>
): Promise<void> {
  const endpoint = (process.env.S3_ENDPOINT || '').trim();
  if (!endpoint) return;
  const blob = createBlobStorage();
  if (blob.kind !== 's3') return;
  const bucket = (process.env.S3_BUCKET || '').trim();
  const hashNamespace = `${endpoint}|${bucket}`;
  const projKey = `${hashNamespace}|${project.workspaceId}/${project.id}`;
  let confirmedSet = s3ConfirmedRelPathsByProject.get(projKey);
  if (!confirmedSet) {
    confirmedSet = new Set<string>();
    s3ConfirmedRelPathsByProject.set(projKey, confirmedSet);
  }

  const plan = computeIncrementalS3SyncPlan({
    workspaceId: project.workspaceId,
    projectId: project.id,
    currentFiles: project.files || {},
    previousFilePaths,
    confirmedRelPaths: confirmedSet,
    confirmedObjectHashes: s3ConfirmedObjectSha256,
    hashNamespace,
  });

  const uploadPromises = plan.uploads.map(async (item) => {
    const cacheKey = `${hashNamespace}|${item.objectKey}`;
    try {
      await blob.putObject(item.objectKey, item.content, inferBlobContentType(item.relPath));
      s3ConfirmedObjectSha256.set(cacheKey, item.sha256);
      confirmedSet!.add(item.relPath);
    } catch (err) {
      s3ConfirmedObjectSha256.delete(cacheKey);
      throw err;
    }
  });

  const orphanDeletePromises = plan.orphanKeys.map(async (orphanKey) => {
    s3ConfirmedObjectSha256.delete(`${hashNamespace}|${orphanKey}`);
    const prefix = `${project.workspaceId}/${project.id}/`;
    if (orphanKey.startsWith(prefix)) {
      confirmedSet!.delete(orphanKey.slice(prefix.length));
    }
    await blob.deleteObject(orphanKey).catch((err) => {
      console.warn(`[storage] Failed to delete orphan S3 object "${orphanKey}":`, err);
    });
  });

  await Promise.all([...uploadPromises, ...orphanDeletePromises]);
}

async function deleteProjectBlobsBestEffort(project: Pick<ProjectRecord, 'id' | 'workspaceId' | 'files'>): Promise<void> {
  const blob = createBlobStorage();
  if (blob.kind === 's3') {
    const endpoint = (process.env.S3_ENDPOINT || '').trim();
    const bucket = (process.env.S3_BUCKET || '').trim();
    const hashNamespace = `${endpoint}|${bucket}`;
    const fileKeys = Object.keys(project.files || {});
    await Promise.all(
      fileKeys.map((relPath) => {
        const objectKey = `${project.workspaceId}/${project.id}/${relPath}`;
        s3ConfirmedObjectSha256.delete(`${hashNamespace}|${objectKey}`);
        return blob.deleteObject(objectKey).catch(() => undefined);
      })
    );
    return;
  }
  const localProjectDir = path.resolve(resolveDataRoot(), 'blobs', project.workspaceId, project.id);
  const blobsRoot = path.resolve(resolveDataRoot(), 'blobs');
  if (localProjectDir.startsWith(`${blobsRoot}${path.sep}`)) {
    await fs.rm(localProjectDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function normalizeGovernanceMetadata(project: ProjectRecord): ProjectRecord {
  const nextStatus =
    project.lifecycleStatus !== undefined
      ? normalizeProjectLifecycleStatus(project.lifecycleStatus)
      : undefined;
  const nextFolder =
    project.folder !== undefined ? normalizeProjectFolder(project.folder) : undefined;
  const nextTags =
    project.tags !== undefined ? normalizeProjectTags(project.tags) : undefined;
  let nextDeletedAt: string | undefined = undefined;
  if (typeof project.deletedAt === 'string' && project.deletedAt.trim()) {
    const parsedMs = Date.parse(project.deletedAt.trim());
    if (Number.isFinite(parsedMs)) {
      nextDeletedAt = new Date(parsedMs).toISOString();
    }
  }
  const sameTags =
    (project.tags === undefined && nextTags === undefined) ||
    (Array.isArray(project.tags) &&
      Array.isArray(nextTags) &&
      project.tags.length === nextTags.length &&
      project.tags.every((t, i) => t === nextTags[i]));
  if (
    project.lifecycleStatus === nextStatus &&
    project.folder === nextFolder &&
    sameTags &&
    (project.deletedAt ?? undefined) === nextDeletedAt
  ) {
    return project;
  }
  const copy: ProjectRecord = { ...project };
  if (nextStatus) copy.lifecycleStatus = nextStatus;
  else delete copy.lifecycleStatus;
  if (nextFolder) copy.folder = nextFolder;
  else delete copy.folder;
  if (nextTags && nextTags.length > 0) copy.tags = nextTags;
  else delete copy.tags;
  if (nextDeletedAt) copy.deletedAt = nextDeletedAt;
  else delete copy.deletedAt;
  return copy;
}

export function isProjectTrashed(
  project: Pick<ProjectRecord, 'deletedAt'> | Pick<ProjectListSummary, 'deletedAt'> | null | undefined
): boolean {
  return Boolean(project && typeof project.deletedAt === 'string' && project.deletedAt.trim().length > 0);
}

function normalizeLoadedProject(project: ProjectRecord): ProjectRecord {
  const cached = normalizedProjectCache.get(project);
  if (cached) return cached;
  const normalized = normalizeGovernanceMetadata(
    stripTransientListSummaryFields(
      normalizeProjectScreens(
        normalizeProjectWireframeCompat(sanitizeProjectSketchMetadata(project))
      )
    )
  );
  normalizedProjectCache.set(project, normalized);
  normalizedProjectCache.set(normalized, normalized);
  return normalized;
}

export interface ProjectListPaginationOptions {
  limit?: number;
  cursor?: string | null;
  /** Include soft-deleted Trash Bin projects alongside active projects */
  includeTrashed?: boolean;
  /** Return ONLY soft-deleted Trash Bin projects */
  trashedOnly?: boolean;
  /** Optional clock override for deterministic 30-day auto-purge testing */
  nowMs?: number;
}

export interface PaginatedProjectListResult<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

interface DecodedProjectCursor {
  updatedAtMs?: number;
  id: string;
}

export function encodeProjectListCursor(item: { id: string; updatedAt?: string }): string {
  const updatedAtMs = parseProjectUpdatedAtMs(item.updatedAt);
  return Buffer.from(
    JSON.stringify({
      id: item.id,
      ...(Number.isFinite(updatedAtMs) ? { u: Math.floor(updatedAtMs) } : {}),
    }),
    'utf8'
  ).toString('base64url');
}

export function decodeProjectListCursor(raw?: string | null): DecodedProjectCursor | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  try {
    const decoded = JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8')) as {
      id?: unknown;
      u?: unknown;
    };
    if (decoded && typeof decoded.id === 'string' && decoded.id.trim()) {
      return {
        id: decoded.id.trim(),
        ...(typeof decoded.u === 'number' && Number.isFinite(decoded.u)
          ? { updatedAtMs: decoded.u }
          : {}),
      };
    }
  } catch {
    // Allow plain project ID cursor fallback
  }
  return { id: trimmed };
}

function normalizePaginationLimit(rawLimit?: number): number | undefined {
  if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || rawLimit <= 0) {
    return undefined;
  }
  return Math.min(200, Math.max(1, Math.floor(rawLimit)));
}

function sliceItemsWithCursor<T extends { id: string; updatedAt?: string }>(
  ordered: T[],
  options?: ProjectListPaginationOptions
): PaginatedProjectListResult<T> {
  const limit = normalizePaginationLimit(options?.limit);
  const cursor = decodeProjectListCursor(options?.cursor);
  let startIdx = 0;
  if (cursor) {
    const exactIdx = ordered.findIndex((item) => item.id === cursor.id);
    if (exactIdx >= 0) {
      startIdx = exactIdx + 1;
    } else if (cursor.updatedAtMs !== undefined) {
      const fallbackIdx = ordered.findIndex((item) => {
        const ts = parseProjectUpdatedAtMs(item.updatedAt);
        if (!Number.isFinite(ts)) return true;
        if (ts < cursor.updatedAtMs!) return true;
        if (ts === cursor.updatedAtMs! && item.id < cursor.id) return true;
        return false;
      });
      startIdx = fallbackIdx >= 0 ? fallbackIdx : ordered.length;
    } else {
      startIdx = ordered.length;
    }
  }
  if (!limit) {
    return {
      items: ordered.slice(startIdx),
      nextCursor: null,
      hasMore: false,
    };
  }
  const window = ordered.slice(startIdx, startIdx + limit + 1);
  const hasMore = window.length > limit;
  const items = hasMore ? window.slice(0, limit) : window;
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: hasMore && last ? encodeProjectListCursor(last) : null,
    hasMore,
  };
}

function isUndefinedSummaryColumnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: string } | null)?.code;
  return code === '42703' || /summary_json/i.test(msg);
}

async function syncRemoteBlobsIsolated(
  project: ProjectRecord,
  previousFilePaths?: Iterable<string>,
  previousFiles?: Record<string, string>
): Promise<void> {
  try {
    await syncRemoteBlobsIfConfigured(project, previousFilePaths, previousFiles);
  } catch (err) {
    console.warn(
      `[storage] S3 write-through mirror failed after primary save for project "${project.id}":`,
      err instanceof Error ? err.message : err
    );
  }
}

export async function purgeExpiredTrashedProjects(
  workspaceId?: string,
  nowMs = Date.now(),
  retentionDays = TRASH_RETENTION_DAYS
): Promise<number> {
  const cutoffIso = new Date(nowMs - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const pgDb = getPgDb();
  if (pgDb) {
    const wsClause = workspaceId ? eq(schema.projects.workspaceId, workspaceId) : undefined;
    const trashedClause = sql`(${schema.projects.stateJson}->>'deletedAt') IS NOT NULL AND (${schema.projects.stateJson}->>'deletedAt') <= ${cutoffIso}`;
    const candidateRows = await pgDb
      .select({ id: schema.projects.id, stateJson: schema.projects.stateJson })
      .from(schema.projects)
      .where(wsClause ? and(wsClause, trashedClause) : trashedClause);
    const expiredRows = candidateRows.filter((r) => {
      const state = r.stateJson as ProjectRecord | undefined;
      return isProjectTrashExpired(state?.deletedAt, nowMs, retentionDays);
    });
    if (expiredRows.length === 0) return 0;
    const expiredIds = expiredRows.map((r) => r.id);
    await pgDb.delete(schema.projects).where(inArray(schema.projects.id, expiredIds));
    await Promise.all(
      expiredRows.map((r) =>
        r.stateJson
          ? deleteProjectBlobsBestEffort(r.stateJson as ProjectRecord).catch(() => undefined)
          : Promise.resolve()
      )
    );
    return expiredRows.length;
  }

  const cached = await readStoreCachedInternal();
  if (!cached) return 0;
  const hasAnyExpired = cached.projects.some((p) => {
    if (
      workspaceId &&
      (p.workspaceId || DEFAULT_WORKSPACE_ID) !== workspaceId &&
      !(workspaceId === DEFAULT_WORKSPACE_ID && p.workspaceId === 'ws-default')
    ) {
      return false;
    }
    return isProjectTrashExpired(p.deletedAt, nowMs, retentionDays);
  });
  if (!hasAnyExpired) return 0;

  const targetState = getProjectStoreState();
  const purgedRecords: ProjectRecord[] = [];
  await withStoreLock(targetState, async () => {
    const store = await readStoreRaw(targetState);
    const kept: ProjectRecord[] = [];
    for (const p of store.projects) {
      const inWs =
        !workspaceId ||
        (p.workspaceId || DEFAULT_WORKSPACE_ID) === workspaceId ||
        (workspaceId === DEFAULT_WORKSPACE_ID && p.workspaceId === 'ws-default');
      if (inWs && isProjectTrashExpired(p.deletedAt, nowMs, retentionDays)) {
        purgedRecords.push(p);
      } else {
        kept.push(p);
      }
    }
    if (purgedRecords.length > 0) {
      store.projects = kept;
      await commitStoreMutation(targetState, store);
    }
  });
  if (purgedRecords.length > 0) {
    await Promise.all(
      purgedRecords.map((p) => deleteProjectBlobsBestEffort(p).catch(() => undefined))
    );
  }
  return purgedRecords.length;
}

export async function listProjectsPage(
  workspaceId?: string,
  options?: ProjectListPaginationOptions
): Promise<PaginatedProjectListResult<ProjectRecord>> {
  const ws = workspaceId || DEFAULT_WORKSPACE_ID;
  await purgeExpiredTrashedProjects(ws, options?.nowMs).catch(() => 0);
  const limit = normalizePaginationLimit(options?.limit);
  const decodedCursor = decodeProjectListCursor(options?.cursor);
  const trashedOnly = options?.trashedOnly === true;
  const includeTrashed = options?.includeTrashed === true;
  const pgDb = getPgDb();
  if (pgDb) {
    const trashSqlClause = trashedOnly
      ? sql`(${schema.projects.stateJson}->>'deletedAt') IS NOT NULL`
      : includeTrashed
        ? undefined
        : sql`(${schema.projects.stateJson}->>'deletedAt') IS NULL`;
    let cursorClause = trashSqlClause
      ? and(eq(schema.projects.workspaceId, ws), trashSqlClause)!
      : eq(schema.projects.workspaceId, ws);
    if (decodedCursor) {
      let cursorDate: Date | null =
        decodedCursor.updatedAtMs !== undefined ? new Date(decodedCursor.updatedAtMs) : null;
      if (!cursorDate) {
        const anchorRows = await pgDb
          .select({ updatedAt: schema.projects.updatedAt })
          .from(schema.projects)
          .where(and(eq(schema.projects.workspaceId, ws), eq(schema.projects.id, decodedCursor.id)))
          .limit(1);
        cursorDate = anchorRows[0]?.updatedAt ?? null;
      }
      if (!cursorDate) {
        return { items: [], nextCursor: null, hasMore: false };
      }
      cursorClause = and(
        cursorClause,
        or(
          lt(schema.projects.updatedAt, cursorDate),
          and(eq(schema.projects.updatedAt, cursorDate), lt(schema.projects.id, decodedCursor.id))
        )!
      )!;
    }

    const baseQuery = pgDb
      .select({ stateJson: schema.projects.stateJson })
      .from(schema.projects)
      .where(cursorClause)
      .orderBy(desc(schema.projects.updatedAt), desc(schema.projects.id));
    const rows = limit ? await baseQuery.limit(limit + 1) : await baseQuery;
    const hasMore = Boolean(limit && rows.length > limit);
    const pageRows = hasMore && limit ? rows.slice(0, limit) : rows;
    const items = pageRows.map((r) => normalizeLoadedProject(r.stateJson as ProjectRecord));
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? encodeProjectListCursor(last) : null,
      hasMore,
    };
  }

  const cached = await readStoreCachedInternal();
  if (!cached) return { items: [], nextCursor: null, hasMore: false };
  const scoped = cached.projects.filter((p) => {
    const inWs =
      (p.workspaceId || DEFAULT_WORKSPACE_ID) === ws ||
      (ws === DEFAULT_WORKSPACE_ID && p.workspaceId === 'ws-default');
    if (!inWs) return false;
    const trashed = isProjectTrashed(p);
    if (trashedOnly) return trashed;
    if (!includeTrashed && trashed) return false;
    return true;
  });
  const sorted = sortProjects(
    scoped.map((p) => normalizeLoadedProject(p)),
    'updated-desc'
  ).sort((a, b) => {
    const tsA = parseProjectUpdatedAtMs(a.updatedAt);
    const tsB = parseProjectUpdatedAtMs(b.updatedAt);
    if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA === tsB) {
      return b.id > a.id ? 1 : b.id < a.id ? -1 : 0;
    }
    return 0;
  });
  return sliceItemsWithCursor(sorted, options);
}

export async function listProjects(
  workspaceId?: string,
  options?: ProjectListPaginationOptions
): Promise<ProjectRecord[]> {
  const page = await listProjectsPage(workspaceId, options);
  return page.items;
}

export async function listProjectSummariesPage(
  workspaceId?: string,
  options?: ProjectListPaginationOptions
): Promise<PaginatedProjectListResult<ProjectListSummary>> {
  const ws = workspaceId || DEFAULT_WORKSPACE_ID;
  await purgeExpiredTrashedProjects(ws, options?.nowMs).catch(() => 0);
  const limit = normalizePaginationLimit(options?.limit);
  const decodedCursor = decodeProjectListCursor(options?.cursor);
  const trashedOnly = options?.trashedOnly === true;
  const includeTrashed = options?.includeTrashed === true;
  const pgDb = getPgDb();
  if (pgDb) {
    try {
      const trashSqlClause = trashedOnly
        ? sql`(${schema.projects.stateJson}->>'deletedAt') IS NOT NULL`
        : includeTrashed
          ? undefined
          : sql`(${schema.projects.stateJson}->>'deletedAt') IS NULL`;
      let cursorClause = trashSqlClause
        ? and(eq(schema.projects.workspaceId, ws), trashSqlClause)!
        : eq(schema.projects.workspaceId, ws);
      if (decodedCursor) {
        let cursorDate: Date | null =
          decodedCursor.updatedAtMs !== undefined ? new Date(decodedCursor.updatedAtMs) : null;
        if (!cursorDate) {
          const anchorRows = await pgDb
            .select({ updatedAt: schema.projects.updatedAt })
            .from(schema.projects)
            .where(
              and(eq(schema.projects.workspaceId, ws), eq(schema.projects.id, decodedCursor.id))
            )
            .limit(1);
          cursorDate = anchorRows[0]?.updatedAt ?? null;
        }
        if (!cursorDate) {
          return { items: [], nextCursor: null, hasMore: false };
        }
        cursorClause = and(
          cursorClause,
          or(
            lt(schema.projects.updatedAt, cursorDate),
            and(
              eq(schema.projects.updatedAt, cursorDate),
              lt(schema.projects.id, decodedCursor.id)
            )
          )!
        )!;
      }

      const baseQuery = pgDb
        .select({
          id: schema.projects.id,
          summaryJson: schema.projects.summaryJson,
          updatedAt: schema.projects.updatedAt,
        })
        .from(schema.projects)
        .where(cursorClause)
        .orderBy(desc(schema.projects.updatedAt), desc(schema.projects.id));
      const rows = limit ? await baseQuery.limit(limit + 1) : await baseQuery;
      const hasMore = Boolean(limit && rows.length > limit);
      const pageRows = hasMore && limit ? rows.slice(0, limit) : rows;

      const missingIds = pageRows
        .filter((r) => !r.summaryJson || typeof r.summaryJson !== 'object')
        .map((r) => r.id);
      const backfilledById = new Map<string, ProjectListSummary>();
      if (missingIds.length > 0) {
        const rawLegacyRows = await pgDb
          .select({ id: schema.projects.id, stateJson: schema.projects.stateJson })
          .from(schema.projects)
          .where(inArray(schema.projects.id, missingIds));
        await Promise.all(
          rawLegacyRows.map(async (legacyRow) => {
            const hydrated = normalizeLoadedProject(legacyRow.stateJson as ProjectRecord);
            const computed = toProjectListSummary(hydrated);
            backfilledById.set(legacyRow.id, computed);
            await pgDb
              .update(schema.projects)
              .set({ summaryJson: computed })
              .where(eq(schema.projects.id, legacyRow.id))
              .catch(() => undefined);
          })
        );
      }

      const items: ProjectListSummary[] = [];
      for (const row of pageRows) {
        if (row.summaryJson && typeof row.summaryJson === 'object') {
          items.push(row.summaryJson as ProjectListSummary);
        } else {
          const filled = backfilledById.get(row.id);
          if (filled) items.push(filled);
        }
      }
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: hasMore && last ? encodeProjectListCursor(last) : null,
        hasMore,
      };
    } catch (err) {
      if (!isUndefinedSummaryColumnError(err)) {
        throw err;
      }
      // Graceful fallback when running against an unmigrated database prior to 0003_projects_summary_json.sql
      const fallbackPage = await listProjectsPage(workspaceId, options);
      return {
        items: fallbackPage.items.map((p) => toProjectListSummary(p)),
        nextCursor: fallbackPage.nextCursor,
        hasMore: fallbackPage.hasMore,
      };
    }
  }

  const fullPage = await listProjectsPage(workspaceId, options);
  return {
    items: fullPage.items.map((p) => toProjectListSummary(p)),
    nextCursor: fullPage.nextCursor,
    hasMore: fullPage.hasMore,
  };
}

export async function listProjectSummaries(
  workspaceId?: string,
  options?: ProjectListPaginationOptions
): Promise<ProjectListSummary[]> {
  const page = await listProjectSummariesPage(workspaceId, options);
  return page.items;
}

export async function listProjectsForCards(
  workspaceId?: string,
  options?: ProjectListPaginationOptions
): Promise<ProjectRecord[]> {
  const summaries = await listProjectSummaries(workspaceId, options);
  return summaries.map((s) => stripProjectForListSummary(s));
}

export async function getProjectById(
  projectId: string,
  workspaceId?: string,
  options?: { includeTrashed?: boolean }
): Promise<ProjectRecord | null> {
  const pgDb = getPgDb();
  if (pgDb) {
    const whereClause = workspaceId
      ? and(eq(schema.projects.id, projectId), eq(schema.projects.workspaceId, workspaceId))
      : eq(schema.projects.id, projectId);
    const rows = await pgDb
      .select({ stateJson: schema.projects.stateJson })
      .from(schema.projects)
      .where(whereClause)
      .limit(1);
    const foundPg = (rows[0]?.stateJson as ProjectRecord | undefined) || null;
    if (!foundPg) return null;
    if (!options?.includeTrashed && isProjectTrashed(foundPg)) return null;
    return normalizeLoadedProject(foundPg);
  }

  const cached = await readStoreCachedInternal();
  const found = cached?.projectsById.get(projectId) || null;
  if (!found) return null;
  if (
    workspaceId &&
    found.workspaceId !== workspaceId &&
    !(workspaceId === DEFAULT_WORKSPACE_ID && (!found.workspaceId || found.workspaceId === 'ws-default'))
  ) {
    return null;
  }
  if (!options?.includeTrashed && isProjectTrashed(found)) return null;
  return normalizeLoadedProject(found);
}

/**
 * Lightweight membership check verifying a project exists inside `workspaceId` without
 * transferring PostgreSQL `state_json` blobs or running full client normalization.
 */
export async function projectExistsInWorkspace(
  projectId: string,
  workspaceId: string,
  options?: { includeTrashed?: boolean }
): Promise<boolean> {
  if (!projectId) return false;
  const pgDb = getPgDb();
  if (pgDb) {
    const notTrashedClause = options?.includeTrashed
      ? undefined
      : sql`(${schema.projects.stateJson}->>'deletedAt') IS NULL`;
    const baseClause = and(
      eq(schema.projects.id, projectId),
      eq(schema.projects.workspaceId, workspaceId)
    )!;
    const rows = await pgDb
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(notTrashedClause ? and(baseClause, notTrashedClause) : baseClause)
      .limit(1);
    return rows.length > 0;
  }

  const cached = await readStoreCachedInternal();
  const found = cached?.projectsById.get(projectId);
  if (!found) return false;
  if (
    workspaceId &&
    found.workspaceId !== workspaceId &&
    !(workspaceId === DEFAULT_WORKSPACE_ID && (!found.workspaceId || found.workspaceId === 'ws-default'))
  ) {
    return false;
  }
  if (!options?.includeTrashed && isProjectTrashed(found)) return false;
  return true;
}

export function generateHighEntropyShareSlug(): string {
  return crypto.randomBytes(16).toString('base64url');
}

export async function getProjectByShareSlug(
  slug: string,
  options?: { includeDisabled?: boolean; requireExplicitOptIn?: boolean }
): Promise<ProjectRecord | null> {
  const trimmed = (slug || '').trim();
  if (!trimmed) return null;
  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select({ stateJson: schema.projects.stateJson })
      .from(schema.projects)
      .where(eq(schema.projects.shareSlug, trimmed))
      .limit(1);
    const foundPg = (rows[0]?.stateJson as ProjectRecord | undefined) || null;
    if (!foundPg || isProjectTrashed(foundPg)) return null;
    if (!options?.includeDisabled) {
      if (foundPg.shareEnabled === false) return null;
      if (options?.requireExplicitOptIn && foundPg.shareEnabled !== true) return null;
    }
    return normalizeLoadedProject(foundPg);
  }

  const cached = await readStoreCachedInternal();
  const found = cached?.projectsByShareSlug.get(trimmed) || null;
  if (!found || isProjectTrashed(found)) return null;
  if (!options?.includeDisabled) {
    if (found.shareEnabled === false) return null;
    if (options?.requireExplicitOptIn && found.shareEnabled !== true) return null;
  }
  return normalizeLoadedProject(found);
}

function stripTransientListSummaryFields(record: ProjectRecord): ProjectRecord {
  if (
    record.listSummaryOnly === undefined &&
    record.screenCount === undefined &&
    record.messageCount === undefined &&
    record.hasSketchSummary === undefined &&
    record.sketchElementCountSummary === undefined &&
    record.versionCountSummary === undefined &&
    record.openCritiqueCountSummary === undefined
  ) {
    return record;
  }
  const {
    listSummaryOnly: _summaryOnly,
    screenCount: _screenCount,
    messageCount: _messageCount,
    hasSketchSummary: _hasSketchSummary,
    sketchElementCountSummary: _sketchElementCountSummary,
    versionCountSummary: _versionCountSummary,
    openCritiqueCountSummary: _openCritiqueCountSummary,
    ...clean
  } = record;
  return clean;
}

function resolveNextProjectUpdatedAt(
  existingUpdatedAt: string | undefined,
  preserveUpdatedAt?: boolean
): string {
  if (preserveUpdatedAt && Number.isFinite(parseProjectUpdatedAtMs(existingUpdatedAt))) {
    return existingUpdatedAt!.trim();
  }
  return new Date().toISOString();
}

export async function saveProject(
  project: ProjectRecord,
  options?: { preserveUpdatedAt?: boolean }
): Promise<ProjectRecord> {
  if (project.listSummaryOnly) {
    throw new Error('Refusing to persist unhydrated listSummaryOnly ProjectRecord shell');
  }
  const normalized = normalizeGovernanceMetadata(
    stripTransientListSummaryFields(
      normalizeProjectScreens(
        normalizeProjectWireframeCompat(sanitizeProjectSketchMetadata(project))
      )
    )
  );
  const next: ProjectRecord = {
    ...normalized,
    workspaceId: normalized.workspaceId || DEFAULT_WORKSPACE_ID,
    updatedAt: resolveNextProjectUpdatedAt(normalized.updatedAt, options?.preserveUpdatedAt),
  };

  const pgDb = getPgDb();
  if (pgDb) {
    let previousFilePaths: string[] | undefined;
    let previousPgFiles: Record<string, string> | undefined;
    if (createBlobStorage().kind === 's3') {
      const prevRows = await pgDb
        .select({ stateJson: schema.projects.stateJson })
        .from(schema.projects)
        .where(eq(schema.projects.id, next.id))
        .limit(1);
      const prevState = prevRows[0]?.stateJson as ProjectRecord | undefined;
      if (prevState?.files) {
        previousFilePaths = Object.keys(prevState.files);
        previousPgFiles = { ...prevState.files };
      }
    }
    const nextSummary = toProjectListSummary(next);
    const baseRowValues = {
      id: next.id,
      workspaceId: next.workspaceId,
      name: next.name,
      slug: next.slug,
      shareSlug: next.shareSlug,
      activeStage: next.activeStage,
      designSystemSlug: next.productGraph.designSystemSlug,
      productGraph: next.productGraph,
      stateJson: next,
      currentHeadVersionId: next.versions[next.versions.length - 1]?.id ?? null,
      updatedAt: new Date(next.updatedAt),
    };
    const baseUpdateSet = {
      name: next.name,
      slug: next.slug,
      shareSlug: next.shareSlug,
      activeStage: next.activeStage,
      designSystemSlug: next.productGraph.designSystemSlug,
      productGraph: next.productGraph,
      stateJson: next,
      currentHeadVersionId: next.versions[next.versions.length - 1]?.id ?? null,
      updatedAt: new Date(next.updatedAt),
    };
    try {
      await pgDb
        .insert(schema.projects)
        .values({ ...baseRowValues, summaryJson: nextSummary })
        .onConflictDoUpdate({
          target: schema.projects.id,
          set: { ...baseUpdateSet, summaryJson: nextSummary },
        });
    } catch (pgErr) {
      if (!isUndefinedSummaryColumnError(pgErr)) throw pgErr;
      await pgDb
        .insert(schema.projects)
        .values(baseRowValues)
        .onConflictDoUpdate({
          target: schema.projects.id,
          set: baseUpdateSet,
        });
    }
    await syncRemoteBlobsIsolated(next, previousFilePaths, previousPgFiles);
    return next;
  }

  const targetState = getProjectStoreState();
  let previousFilePaths: string[] | undefined;
  let previousLocalFiles: Record<string, string> | undefined;
  await withStoreLock(targetState, async () => {
    const store = await readStoreRaw(targetState);
    const idx = store.projects.findIndex((p) => p.id === next.id);
    if (idx >= 0) {
      const prevFiles = store.projects[idx]?.files;
      previousFilePaths = Object.keys(prevFiles || {});
      previousLocalFiles = prevFiles ? { ...prevFiles } : undefined;
      store.projects[idx] = next;
    } else {
      store.projects.unshift(next);
    }
    await commitStoreMutation(targetState, store);
  });

  await syncRemoteBlobsIsolated(next, previousFilePaths, previousLocalFiles);
  return next;
}

/**
 * Atomically reads the latest persisted ProjectRecord, runs `updater`, and writes back under
 * `withStoreLock` so concurrent client PUT patches and background Agent SSE completions NEVER
 * overwrite each other via read-modify-write races.
 */
export async function updateProjectAtomic(
  projectId: string,
  workspaceId: string | undefined,
  updater: (existing: ProjectRecord) => ProjectRecord,
  options?: { preserveUpdatedAt?: boolean }
): Promise<ProjectRecord | null> {
  const pgDb = getPgDb();
  if (pgDb) {
    let previousFilePaths: string[] | undefined;
    let previousPgFiles: Record<string, string> | undefined;
    let wrotePgUpdate = false;
    const runPgAtomicTx = async (includeSummaryColumn: boolean) =>
      pgDb.transaction(async (tx) => {
        const whereClause = workspaceId
          ? and(eq(schema.projects.id, projectId), eq(schema.projects.workspaceId, workspaceId))
          : eq(schema.projects.id, projectId);
        const rows = await tx
          .select({ stateJson: schema.projects.stateJson })
          .from(schema.projects)
          .where(whereClause)
          .for('update')
          .limit(1);
        const foundPg = (rows[0]?.stateJson as ProjectRecord | undefined) || null;
        if (!foundPg) return null;
        const existing = normalizeLoadedProject(foundPg);
        previousFilePaths = Object.keys(existing.files || {});
        previousPgFiles = existing.files ? { ...existing.files } : undefined;
        const rawMutated = updater(existing);
        if (rawMutated === existing) {
          return existing;
        }
        const mutated = normalizeGovernanceMetadata(
          stripTransientListSummaryFields(
            normalizeProjectScreens(
              normalizeProjectWireframeCompat(sanitizeProjectSketchMetadata(rawMutated))
            )
          )
        );
        const next: ProjectRecord = {
          ...mutated,
          id: existing.id,
          workspaceId: existing.workspaceId || DEFAULT_WORKSPACE_ID,
          updatedAt: resolveNextProjectUpdatedAt(existing.updatedAt, options?.preserveUpdatedAt),
        };
        normalizedProjectCache.set(next, next);
        const nextSummary = includeSummaryColumn ? toProjectListSummary(next) : undefined;
        await tx
          .update(schema.projects)
          .set({
            name: next.name,
            slug: next.slug,
            shareSlug: next.shareSlug,
            activeStage: next.activeStage,
            designSystemSlug: next.productGraph.designSystemSlug,
            productGraph: next.productGraph,
            stateJson: next,
            ...(includeSummaryColumn ? { summaryJson: nextSummary } : {}),
            currentHeadVersionId: next.versions[next.versions.length - 1]?.id ?? null,
            updatedAt: new Date(next.updatedAt),
          })
          .where(eq(schema.projects.id, next.id));
        wrotePgUpdate = true;
        return next;
      });
    let savedPg: ProjectRecord | null;
    try {
      savedPg = await runPgAtomicTx(true);
    } catch (pgErr) {
      if (!isUndefinedSummaryColumnError(pgErr)) throw pgErr;
      wrotePgUpdate = false;
      savedPg = await runPgAtomicTx(false);
    }
    if (savedPg && wrotePgUpdate) {
      await syncRemoteBlobsIsolated(savedPg, previousFilePaths, previousPgFiles);
    }
    return savedPg;
  }

  const targetState = getProjectStoreState();
  let saved: ProjectRecord | null = null;
  let wroteUpdate = false;
  let previousFilePaths: string[] | undefined;
  let previousLocalFiles: Record<string, string> | undefined;
  await withStoreLock(targetState, async () => {
    const store = await readStoreRaw(targetState);
    const idx = store.projects.findIndex((p) => p.id === projectId);
    if (idx < 0) return;
    const existing = normalizeLoadedProject(store.projects[idx]);
    if (
      workspaceId &&
      existing.workspaceId !== workspaceId &&
      !(workspaceId === DEFAULT_WORKSPACE_ID && (!existing.workspaceId || existing.workspaceId === 'ws-default'))
    ) {
      return;
    }
    previousFilePaths = Object.keys(existing.files || {});
    previousLocalFiles = existing.files ? { ...existing.files } : undefined;
    const rawMutated = updater(existing);
    if (rawMutated === existing) {
      saved = existing;
      return;
    }
    const mutated = normalizeGovernanceMetadata(
      stripTransientListSummaryFields(
        normalizeProjectScreens(
          normalizeProjectWireframeCompat(sanitizeProjectSketchMetadata(rawMutated))
        )
      )
    );
    const next: ProjectRecord = {
      ...mutated,
      id: existing.id,
      workspaceId: existing.workspaceId || DEFAULT_WORKSPACE_ID,
      updatedAt: resolveNextProjectUpdatedAt(existing.updatedAt, options?.preserveUpdatedAt),
    };
    normalizedProjectCache.set(next, next);
    store.projects[idx] = next;
    await commitStoreMutation(targetState, store);
    wroteUpdate = true;
    saved = next;
  });

  if (saved && wroteUpdate) {
    await syncRemoteBlobsIsolated(saved, previousFilePaths, previousLocalFiles);
  }
  return saved;
}

/**
 * Creates a clean, ZERO-TEMPLATE project for real user work.
 * No pre-stuffed task tracker pages, no fake tension cards, and no fake critiques —
 * the Agent populates the Living Product Graph, Sketch canvas, and Prototype screens
 * directly from the user's real brief and chosen Design System.
 */
export async function createNewProject(
  name: string,
  brief: string,
  options?: {
    workspaceId?: string;
    designSystemSlug?: string;
    designSystemLocked?: boolean;
    brandKitId?: string;
    boundResourceUris?: string[];
    resourceLock?: Record<string, string>;
    stage?: 'idea' | 'sketch' | 'prototype';
  }
): Promise<ProjectRecord> {
  const now = new Date().toISOString();
  const nowSuffix = Date.now().toString(36);
  const id = `proj-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
  const slugBase =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 28) || `design-${nowSuffix}`;
  const slug = `${slugBase}-${nowSuffix.slice(-4)}`;

  const stage =
    options?.stage === 'idea' || options?.stage === 'sketch' || options?.stage === 'prototype'
      ? options.stage
      : 'idea';
  const designSystemSlug =
    typeof options?.designSystemSlug === 'string' && options.designSystemSlug.trim()
      ? options.designSystemSlug.trim()
      : 'claude';
  const designSystemLocked =
    options?.designSystemLocked === true || designSystemSlug.toLowerCase() !== 'claude';

  const created: ProjectRecord = {
    id,
    workspaceId: options?.workspaceId || DEFAULT_WORKSPACE_ID,
    name,
    slug,
    activeStage: stage,
    activeScreenFilePath: 'index.html',
    shareSlug: generateHighEntropyShareSlug(),
    shareEnabled: false,
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief,
      activeTensionId: '',
      designSystemSlug,
      ...(designSystemLocked ? { designSystemLocked: true } : {}),
      ...(typeof options?.brandKitId === 'string' && options.brandKitId.trim()
        ? { brandKitId: options.brandKitId.trim() }
        : {}),
      ...(Array.isArray(options?.boundResourceUris) && options.boundResourceUris.length > 0
        ? { boundResourceUris: Array.from(new Set(options.boundResourceUris)) }
        : {}),
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
      },
      tensionCards: [],
      genuiSurfaces: [],
      screens: [],
    },
    files: {},
    ...(options?.resourceLock && Object.keys(options.resourceLock).length > 0
      ? { resourceLock: { ...options.resourceLock } }
      : {}),
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: now,
  };

  return saveProject(created);
}

export async function deleteProject(projectId: string, workspaceId?: string): Promise<boolean> {
  const pgDb = getPgDb();
  if (pgDb) {
    const whereClause = workspaceId
      ? and(eq(schema.projects.id, projectId), eq(schema.projects.workspaceId, workspaceId))
      : eq(schema.projects.id, projectId);
    const deleted = await pgDb
      .delete(schema.projects)
      .where(whereClause)
      .returning({ stateJson: schema.projects.stateJson });
    if (deleted.length > 0) {
      const record = deleted[0]?.stateJson as ProjectRecord | undefined;
      if (record) {
        await deleteProjectBlobsBestEffort(record).catch(() => undefined);
      }
      return true;
    }
    return false;
  }

  const targetState = getProjectStoreState();
  let removedProject: ProjectRecord | null = null;
  const ok = await withStoreLock(targetState, async () => {
    const store = await readStoreRaw(targetState);
    const target = store.projects.find((p) => p.id === projectId);
    if (!target) return false;
    if (
      workspaceId &&
      target.workspaceId !== workspaceId &&
      !(workspaceId === DEFAULT_WORKSPACE_ID && (!target.workspaceId || target.workspaceId === 'ws-default'))
    ) {
      return false;
    }
    removedProject = target;
    store.projects = store.projects.filter((p) => p.id !== projectId);
    await commitStoreMutation(targetState, store);
    return true;
  });
  if (ok && removedProject) {
    await deleteProjectBlobsBestEffort(removedProject).catch(() => undefined);
  }
  return ok;
}

export async function getProjectCountsByWorkspace(
  workspaceIds?: string[]
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  if (workspaceIds && workspaceIds.length === 0) return counts;

  const pgDb = getPgDb();
  if (pgDb) {
    const activeClause = sql`(${schema.projects.stateJson}->>'deletedAt') IS NULL`;
    const baseQuery = pgDb
      .select({
        workspaceId: schema.projects.workspaceId,
        count: sql<number>`count(*)::int`,
      })
      .from(schema.projects);
    const rows = workspaceIds
      ? await baseQuery
          .where(and(inArray(schema.projects.workspaceId, workspaceIds), activeClause))
          .groupBy(schema.projects.workspaceId)
      : await baseQuery.where(activeClause).groupBy(schema.projects.workspaceId);
    for (const row of rows) {
      counts[row.workspaceId] = Number(row.count || 0);
    }
    return counts;
  }

  const filterSet = workspaceIds ? new Set(workspaceIds) : null;
  const store = await readStoreRaw();
  for (const p of store.projects) {
    if (isProjectTrashed(p)) continue;
    const normalizedWs =
      !p.workspaceId || p.workspaceId === 'ws-default' ? DEFAULT_WORKSPACE_ID : p.workspaceId;
    if (filterSet && !filterSet.has(normalizedWs)) continue;
    counts[normalizedWs] = (counts[normalizedWs] || 0) + 1;
  }
  return counts;
}

export async function softDeleteProject(
  projectId: string,
  workspaceId?: string,
  deletedAtInput?: string | number
): Promise<ProjectRecord | null> {
  const effectiveDeletedAt = (() => {
    if (typeof deletedAtInput === 'number' && Number.isFinite(deletedAtInput)) {
      return new Date(deletedAtInput).toISOString();
    }
    if (typeof deletedAtInput === 'string' && deletedAtInput.trim()) {
      const ms = Date.parse(deletedAtInput);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
    return new Date().toISOString();
  })();
  return updateProjectAtomic(projectId, workspaceId, (existing) => {
    if (existing.deletedAt === effectiveDeletedAt) return existing;
    return {
      ...existing,
      deletedAt: effectiveDeletedAt,
    };
  });
}

export async function restoreTrashedProject(
  projectId: string,
  workspaceId?: string
): Promise<ProjectRecord | null> {
  const existing = await getProjectById(projectId, workspaceId, { includeTrashed: true });
  if (!existing) return null;
  if (!isProjectTrashed(existing)) return existing;
  return updateProjectAtomic(projectId, workspaceId, (curr) => {
    if (!isProjectTrashed(curr)) return curr;
    const restored: ProjectRecord = { ...curr };
    delete restored.deletedAt;
    return restored;
  });
}

export async function countTrashedProjects(
  workspaceId?: string,
  nowMs = Date.now()
): Promise<number> {
  const ws = workspaceId || DEFAULT_WORKSPACE_ID;
  await purgeExpiredTrashedProjects(ws, nowMs).catch(() => 0);
  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.projects)
      .where(
        and(
          eq(schema.projects.workspaceId, ws),
          sql`(${schema.projects.stateJson}->>'deletedAt') IS NOT NULL`
        )
      );
    return Number(rows[0]?.count || 0);
  }
  const cached = await readStoreCachedInternal();
  if (!cached) return 0;
  let count = 0;
  for (const p of cached.projects) {
    const inWs =
      (p.workspaceId || DEFAULT_WORKSPACE_ID) === ws ||
      (ws === DEFAULT_WORKSPACE_ID && p.workspaceId === 'ws-default');
    if (inWs && isProjectTrashed(p)) count += 1;
  }
  return count;
}

export async function emptyWorkspaceTrash(workspaceId?: string): Promise<number> {
  const ws = workspaceId || DEFAULT_WORKSPACE_ID;
  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.projects)
      .where(
        and(
          eq(schema.projects.workspaceId, ws),
          sql`(${schema.projects.stateJson}->>'deletedAt') IS NOT NULL`
        )
      )
      .returning({ stateJson: schema.projects.stateJson });
    await Promise.all(
      deleted.map((row) =>
        row.stateJson
          ? deleteProjectBlobsBestEffort(row.stateJson as ProjectRecord).catch(() => undefined)
          : Promise.resolve()
      )
    );
    return deleted.length;
  }

  const targetState = getProjectStoreState();
  const removedRecords: ProjectRecord[] = [];
  await withStoreLock(targetState, async () => {
    const store = await readStoreRaw(targetState);
    const kept: ProjectRecord[] = [];
    for (const p of store.projects) {
      const inWs =
        (p.workspaceId || DEFAULT_WORKSPACE_ID) === ws ||
        (ws === DEFAULT_WORKSPACE_ID && p.workspaceId === 'ws-default');
      if (inWs && isProjectTrashed(p)) {
        removedRecords.push(p);
      } else {
        kept.push(p);
      }
    }
    if (removedRecords.length > 0) {
      store.projects = kept;
      await commitStoreMutation(targetState, store);
    }
  });
  if (removedRecords.length > 0) {
    await Promise.all(
      removedRecords.map((p) => deleteProjectBlobsBestEffort(p).catch(() => undefined))
    );
  }
  return removedRecords.length;
}

export async function updateProjectLifecycleMetadata(
  projectId: string,
  workspaceId: string | undefined,
  input: {
    lifecycleStatus?: ProjectLifecycleStatus;
    folder?: string | null;
    tags?: string[] | string | null;
  }
): Promise<ProjectRecord | null> {
  return updateProjectAtomic(projectId, workspaceId, (existing) => {
    if (isProjectTrashed(existing)) return existing;
    const next: ProjectRecord = { ...existing };
    if (input.lifecycleStatus !== undefined) {
      next.lifecycleStatus = normalizeProjectLifecycleStatus(input.lifecycleStatus);
    }
    if (input.folder !== undefined) {
      const normFolder = input.folder === null ? undefined : normalizeProjectFolder(input.folder);
      if (normFolder) next.folder = normFolder;
      else delete next.folder;
    }
    if (input.tags !== undefined) {
      const normTags = input.tags === null ? undefined : normalizeProjectTags(input.tags);
      if (normTags && normTags.length > 0) next.tags = normTags;
      else delete next.tags;
    }
    return next;
  });
}

export async function importProjectFromArchive(
  archiveProject: Omit<ProjectRecord, 'workspaceId' | 'deletedAt' | 'listSummaryOnly'>,
  options?: {
    workspaceId?: string;
    projectIdOverride?: string;
    nameOverride?: string;
    designSystemSlugOverride?: string;
    /** True when `designSystemSlugOverride` fell back to a different Design System (e.g. `'claude'`) rather than disambiguating an embedded custom DS slug */
    designSystemOverrideIsFallback?: boolean;
  }
): Promise<ProjectRecord> {
  const ws = options?.workspaceId || DEFAULT_WORKSPACE_ID;
  const now = new Date().toISOString();
  const nowSuffix = Date.now().toString(36);
  const freshId =
    (options?.projectIdOverride && options.projectIdOverride.trim()) ||
    `proj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const cleanName =
    (options?.nameOverride || archiveProject.name || 'Imported Project')
      .replace(/[\0-\x1f\x7f]+/g, ' ')
      .trim()
      .slice(0, 80) || 'Imported Project';
  const slugBase =
    cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 28) || `imported-${nowSuffix}`;
  const freshSlug = `${slugBase}-${nowSuffix.slice(-4)}`;

  const cloned: ProjectRecord = JSON.parse(JSON.stringify(archiveProject)) as ProjectRecord;
  cloned.id = freshId;
  cloned.workspaceId = ws;
  cloned.name = cleanName;
  cloned.slug = freshSlug;
  cloned.shareSlug = generateHighEntropyShareSlug();
  cloned.shareEnabled = false;
  delete cloned.shareConfig;
  delete cloned.deletedAt;
  delete cloned.listSummaryOnly;
  cloned.updatedAt = now;
  cloned.files = cloned.files && typeof cloned.files === 'object' ? cloned.files : {};
  if (options?.designSystemSlugOverride && cloned.productGraph) {
    const prevDsSlug = (cloned.productGraph.designSystemSlug || '').trim();
    if (options.designSystemOverrideIsFallback) {
      cloned.stageSync = prepareStageSyncBeforeDesignSystemMutation(
        cloned,
        options.designSystemSlugOverride
      );
    } else if (prevDsSlug && cloned.stageSync) {
      const prevLower = prevDsSlug.toLowerCase();
      if (
        cloned.stageSync.prototypeBaseline &&
        (cloned.stageSync.prototypeBaseline.designSystemSlug || '').trim().toLowerCase() ===
          prevLower
      ) {
        cloned.stageSync = {
          ...cloned.stageSync,
          prototypeBaseline: {
            ...cloned.stageSync.prototypeBaseline,
            designSystemSlug: options.designSystemSlugOverride,
          },
        };
      }
      if (
        cloned.stageSync.sketchBaseline &&
        (cloned.stageSync.sketchBaseline.designSystemSlug || '').trim().toLowerCase() ===
          prevLower
      ) {
        cloned.stageSync = {
          ...cloned.stageSync,
          sketchBaseline: {
            ...cloned.stageSync.sketchBaseline,
            designSystemSlug: options.designSystemSlugOverride,
          },
        };
      }
    }
    cloned.productGraph = {
      ...cloned.productGraph,
      designSystemSlug: options.designSystemSlugOverride,
    };
  }
  cloned.versions = Array.isArray(cloned.versions)
    ? cloned.versions.map((v) => ({ ...v, projectId: freshId }))
    : [];
  cloned.comments = Array.isArray(cloned.comments)
    ? cloned.comments.map((c) => ({ ...c, projectId: freshId }))
    : [];
  cloned.critiques = Array.isArray(cloned.critiques) ? cloned.critiques : [];
  cloned.messages = Array.isArray(cloned.messages) ? cloned.messages : [];

  return saveProject(cloned);
}

export async function deleteProjectsByWorkspace(workspaceId: string): Promise<number> {
  const ws = (workspaceId || '').trim();
  if (!ws) return 0;

  const cleanupLocalWsBlobDir = async () => {
    const localWsBlobDir = path.resolve(resolveDataRoot(), 'blobs', ws);
    const blobsRoot = path.resolve(resolveDataRoot(), 'blobs');
    if (localWsBlobDir.startsWith(`${blobsRoot}${path.sep}`)) {
      await fs.rm(localWsBlobDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.projects)
      .where(eq(schema.projects.workspaceId, ws))
      .returning({ stateJson: schema.projects.stateJson });
    await Promise.all(
      deleted.map((row) =>
        row.stateJson
          ? deleteProjectBlobsBestEffort(row.stateJson as ProjectRecord).catch(() => undefined)
          : Promise.resolve()
      )
    );
    await cleanupLocalWsBlobDir();
    return deleted.length;
  }

  const targetState = getProjectStoreState();
  let removedProjects: ProjectRecord[] = [];
  await withStoreLock(targetState, async () => {
    const store = await readStoreRaw(targetState);
    const kept: ProjectRecord[] = [];
    for (const p of store.projects) {
      const belongs =
        (p.workspaceId || DEFAULT_WORKSPACE_ID) === ws ||
        (ws === DEFAULT_WORKSPACE_ID && p.workspaceId === 'ws-default');
      if (belongs) {
        removedProjects.push(p);
      } else {
        kept.push(p);
      }
    }
    if (removedProjects.length > 0) {
      store.projects = kept;
      await commitStoreMutation(targetState, store);
    }
  });

  if (removedProjects.length > 0) {
    await Promise.all(
      removedProjects.map((p) => deleteProjectBlobsBestEffort(p).catch(() => undefined))
    );
  }
  await cleanupLocalWsBlobDir();
  return removedProjects.length;
}

export async function duplicateProject(
  projectId: string,
  workspaceId?: string,
  options?: { locale?: UiLocale }
): Promise<ProjectRecord | null> {
  const source = await getProjectById(projectId, workspaceId);
  if (!source) return null;
  const suffix = Date.now().toString(36).slice(-5);
  const copyLabel = options?.locale === 'en' ? 'Copy' : '副本';
  const clone: ProjectRecord = JSON.parse(JSON.stringify(source));
  clone.id = `proj-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
  clone.name = `${source.name} (${copyLabel})`;
  clone.slug = `${source.slug}-copy-${suffix}`;
  clone.shareSlug = generateHighEntropyShareSlug();
  clone.shareEnabled = false;
  delete clone.shareConfig;
  clone.updatedAt = new Date().toISOString();
  clone.versions = clone.versions.map((v) => ({ ...v, projectId: clone.id }));
  clone.comments = clone.comments.map((c) => ({ ...c, projectId: clone.id }));
  return saveProject(clone);
}

function isWeakLegacyShareSlug(slug: string | undefined): boolean {
  const trimmed = (slug || '').trim();
  return !trimmed || trimmed.length < 20 || trimmed.endsWith('-live');
}

export interface UpdateProjectShareSettingsInput {
  shareEnabled?: boolean;
  rotateSlug?: boolean;
  /** Pin `/share/[slug]` to a specific historical version ID (`null` or `""` clears pin back to live files) */
  pinnedVersionId?: string | null;
  /** Optional plaintext passcode to protect `/share/[slug]` (`null` or `""` clears passcode) */
  passcode?: string | null;
  /** Optional ISO-8601 expiry timestamp (`null` or `""` clears expiry) */
  expiresAt?: string | null;
  /** Allow or disallow guest review comments on `/share/[slug]` */
  allowComments?: boolean;
  /** Expose internal workspace comments on `/share/[slug]` (defaults to false) */
  exposeInternalComments?: boolean;
}

/**
 * Atomically updates a project's explicit public share opt-in state, fine-grained share security
 * controls (`pinnedVersionId`, scrypt `passcode`, `expiresAt`, `allowComments`, `exposeInternalComments`),
 * and/or rotates its share slug to a fresh 128-bit cryptographic token.
 */
export async function updateProjectShareSettings(
  projectId: string,
  workspaceId: string | undefined,
  input: UpdateProjectShareSettingsInput
): Promise<ProjectRecord | null> {
  let prehashedPasscode: string | null | undefined = undefined;
  if (input.passcode !== undefined) {
    if (input.passcode === null || String(input.passcode).trim() === '') {
      prehashedPasscode = null;
    } else {
      const cleanPasscode = String(input.passcode).trim();
      if (cleanPasscode.length > 128) {
        throw new Error('访问口令长度不能超过 128 个字符');
      }
      prehashedPasscode = await hashPasswordAsync(cleanPasscode);
    }
  }

  let normalizedExpiresAt: string | null | undefined = undefined;
  if (input.expiresAt !== undefined) {
    if (input.expiresAt === null || String(input.expiresAt).trim() === '') {
      normalizedExpiresAt = null;
    } else {
      const parsedMs = Date.parse(String(input.expiresAt).trim());
      if (!Number.isFinite(parsedMs)) {
        throw new Error('无效的分享过期时间格式');
      }
      normalizedExpiresAt = new Date(parsedMs).toISOString();
    }
  }

  return updateProjectAtomic(projectId, workspaceId, (existing) => {
    const nextEnabled =
      typeof input.shareEnabled === 'boolean' ? input.shareEnabled : Boolean(existing.shareEnabled);
    const shouldUpgradeLegacySlug =
      nextEnabled && !existing.shareEnabled && isWeakLegacyShareSlug(existing.shareSlug);
    const nextSlug =
      input.rotateSlug || shouldUpgradeLegacySlug
        ? generateHighEntropyShareSlug()
        : existing.shareSlug || generateHighEntropyShareSlug();

    const prevCfg = existing.shareConfig;
    let nextCfg: PublicShareConfig | undefined = prevCfg ? { ...prevCfg } : undefined;
    const ensureCfg = (): PublicShareConfig => {
      if (!nextCfg) nextCfg = {};
      return nextCfg;
    };

    if (input.pinnedVersionId !== undefined) {
      const cleanPin =
        input.pinnedVersionId === null ? '' : String(input.pinnedVersionId || '').trim();
      if (!cleanPin) {
        if (nextCfg) delete nextCfg.pinnedVersionId;
      } else {
        const existsVer = existing.versions.some(
          (v) => v.id === cleanPin && v.kind === 'prototype_html'
        );
        if (!existsVer) {
          throw new Error(`指定的历史版本快照不存在 (${cleanPin})`);
        }
        ensureCfg().pinnedVersionId = cleanPin;
      }
    }

    if (prehashedPasscode !== undefined) {
      if (prehashedPasscode === null) {
        if (nextCfg) {
          delete nextCfg.passcodeHash;
          delete nextCfg.hasPasscode;
        }
      } else {
        const cfg = ensureCfg();
        cfg.passcodeHash = prehashedPasscode;
        cfg.hasPasscode = true;
      }
    } else if (nextCfg?.passcodeHash) {
      nextCfg.hasPasscode = true;
    }

    if (normalizedExpiresAt !== undefined) {
      if (normalizedExpiresAt === null) {
        if (nextCfg) delete nextCfg.expiresAt;
      } else {
        ensureCfg().expiresAt = normalizedExpiresAt;
      }
    }

    if (typeof input.allowComments === 'boolean') {
      ensureCfg().allowComments = input.allowComments;
    }

    if (typeof input.exposeInternalComments === 'boolean') {
      ensureCfg().exposeInternalComments = input.exposeInternalComments;
    }

    if (nextCfg && Object.keys(nextCfg).length === 0) {
      nextCfg = undefined;
    }

    const cfgUnchanged = JSON.stringify(prevCfg ?? null) === JSON.stringify(nextCfg ?? null);
    if (
      nextEnabled === Boolean(existing.shareEnabled) &&
      nextSlug === existing.shareSlug &&
      cfgUnchanged
    ) {
      return existing;
    }

    const updated: ProjectRecord = {
      ...existing,
      shareEnabled: nextEnabled,
      shareSlug: nextSlug,
      ...(nextCfg ? { shareConfig: nextCfg } : {}),
    };
    if (!nextCfg) {
      delete updated.shareConfig;
    }
    return updated;
  });
}

export async function addProjectComment(
  projectId: string,
  input: Omit<ProjectCommentRecord, 'id' | 'projectId' | 'createdAt' | 'status'>,
  workspaceId?: string
): Promise<ProjectRecord | null> {
  return updateProjectAtomic(projectId, workspaceId, (existing) => {
    const nextComment: ProjectCommentRecord = {
      ...input,
      id: `cmt-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      projectId: existing.id,
      anchoredVersion: input.anchoredVersion ?? existing.versions.length,
      status: 'open',
      createdAt: new Date().toISOString(),
    };
    return {
      ...existing,
      comments: [nextComment, ...existing.comments],
    };
  });
}
