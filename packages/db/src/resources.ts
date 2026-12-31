import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm';
import {
  buildCanonicalResourceUri,
  computeProjectResourceClosure,
  extractReferencedResourceUris,
  isWorkspaceResourceKind,
  normalizeResourceLicenseType,
  resolveWorkspaceResourceByUri,
  WORKSPACE_ROLE_RANK,
  type AudioTriggerTag,
  type HiDesignEmbeddedResourceBundle,
  type ResourceLicenseType,
  type SpriteAnimationRange,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceFeedRecord,
  type WorkspaceResourceHistoryEntry,
  type WorkspaceResourceKind,
  type WorkspaceResourceMeta,
  type WorkspaceResourceRecord,
  type WorkspaceResourceSubscriptionRecord,
  type WorkspaceRole,
} from '@hidesign/shared';
import { listWorkspaceBrandAssets } from './brandAssets';
import { listCustomDsRecords } from './customDesignSystems';
import { getPgDb } from './pgClient';
import { listProjects } from './repository';
import {
  MAX_WORKSPACE_RESOURCE_BYTES,
  parseAndValidateResourcePayload,
  parseRasterImageDimensionsAndMeta,
  parseVectorSvgResource,
} from './resourceParsers';
import * as schema from './schema';
import { createBlobStorage, resolveDataRoot } from './storage';

const DEFAULT_WORKSPACE_ID = 'ws-demo';
export const MAX_RESOURCES_PER_WORKSPACE = 500;
export const DEFAULT_CAS_GC_GRACE_MS = 24 * 60 * 60 * 1000; // 24h grace window before unreferenced blob purge

export class ResourceActionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = 'RESOURCE_ERROR') {
    super(message);
    this.name = 'ResourceActionError';
    this.status = status;
    this.code = code;
  }
}

export interface ResourceActorContext {
  userId?: string;
  userName?: string;
  role?: WorkspaceRole;
  isWorkspaceOwner?: boolean;
}

function canManageOfficialLock(actor?: ResourceActorContext): boolean {
  if (!actor || !actor.role) return true; // local single-user mode without RBAC restriction
  if (actor.isWorkspaceOwner) return true;
  return (WORKSPACE_ROLE_RANK[actor.role] || 0) >= WORKSPACE_ROLE_RANK.admin;
}

interface LocalCasBlobEntry {
  sha256: string;
  storageKey: string;
  mimeType: string;
  byteSize: number;
  refCount: number;
  zeroRefSince?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface LocalResourcesStore {
  casBlobs: Record<string, LocalCasBlobEntry>;
  resources: WorkspaceResourceRecord[];
  brandKits: WorkspaceBrandKitRecord[];
  feeds: WorkspaceResourceFeedRecord[];
  subscriptions: WorkspaceResourceSubscriptionRecord[];
}

const RESOURCES_STORE_FILE = () => path.join(resolveDataRoot(), 'resources-library.json');

let resourcesLockChain: Promise<unknown> = Promise.resolve();
function withResourcesLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = resourcesLockChain.then(fn, fn);
  resourcesLockChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function readLocalResourcesStore(): Promise<LocalResourcesStore> {
  try {
    const raw = await fs.readFile(RESOURCES_STORE_FILE(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalResourcesStore>;
    return {
      casBlobs:
        parsed.casBlobs && typeof parsed.casBlobs === 'object' ? parsed.casBlobs : {},
      resources: Array.isArray(parsed.resources) ? parsed.resources : [],
      brandKits: Array.isArray(parsed.brandKits) ? parsed.brandKits : [],
      feeds: Array.isArray(parsed.feeds) ? parsed.feeds : [],
      subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
    };
  } catch {
    return {
      casBlobs: {},
      resources: [],
      brandKits: [],
      feeds: [],
      subscriptions: [],
    };
  }
}

async function writeLocalResourcesStore(store: LocalResourcesStore): Promise<void> {
  const dir = resolveDataRoot();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const filePath = RESOURCES_STORE_FILE();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.rename(tmpPath, filePath);
}

export function buildCasStorageKey(sha256: string): string {
  const clean = sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) {
    throw new ResourceActionError('无效的资源内容哈希 (SHA-256)', 400, 'INVALID_SHA256');
  }
  return `sha256/${clean.slice(0, 2)}/${clean}`;
}

export function computeSha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function decodeResourceInputToBuffer(input: {
  buffer?: Buffer | Uint8Array;
  base64?: string;
  dataUrl?: string;
  textContent?: string;
}): { buffer: Buffer; mimeTypeHint?: string } {
  if (input.buffer) {
    return {
      buffer: Buffer.isBuffer(input.buffer) ? input.buffer : Buffer.from(input.buffer),
    };
  }
  if (typeof input.dataUrl === 'string' && input.dataUrl.trim()) {
    const trimmed = input.dataUrl.trim();
    const m = /^data:([a-zA-Z0-9.+/-]+)(?:;charset=[a-zA-Z0-9_-]+)?(;base64)?,([\s\S]*)$/.exec(
      trimmed
    );
    if (!m) {
      throw new ResourceActionError(
        '上传的资源 Data URL 格式无效',
        400,
        'INVALID_DATA_URL'
      );
    }
    const mimeTypeHint = m[1]!.toLowerCase();
    const isBase64 = Boolean(m[2]);
    const payload = m[3] || '';
    const buffer = isBase64
      ? Buffer.from(payload.replace(/\s+/g, ''), 'base64')
      : Buffer.from(
          (() => {
            try {
              return decodeURIComponent(payload);
            } catch {
              return payload;
            }
          })(),
          'utf8'
        );
    return { buffer, mimeTypeHint };
  }
  if (typeof input.base64 === 'string' && input.base64.trim()) {
    return {
      buffer: Buffer.from(input.base64.replace(/\s+/g, ''), 'base64'),
    };
  }
  if (typeof input.textContent === 'string') {
    return {
      buffer: Buffer.from(input.textContent, 'utf8'),
    };
  }
  throw new ResourceActionError('缺少有效的资源文件内容', 400, 'EMPTY_PAYLOAD');
}

const casShaLockChains = new Map<string, Promise<unknown>>();
function withCasShaLock<T>(sha256: string, fn: () => Promise<T>): Promise<T> {
  const key = sha256.trim().toLowerCase();
  const prev = casShaLockChains.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  casShaLockChains.set(key, tail);
  void tail.then(() => {
    if (casShaLockChains.get(key) === tail) {
      casShaLockChains.delete(key);
    }
  });
  return next;
}

/**
 * Stores a binary buffer in Content-Addressed Storage (`blobs/sha256/<aa>/<sha256>`)
 * and increments its CAS reference count. Duplicate uploads across projects or workspaces
 * occupy 0 extra disk bytes.
 */
export async function putCasBlob(
  buffer: Buffer,
  mimeType: string
): Promise<{ sha256: string; storageKey: string; byteSize: number }> {
  const sha256 = computeSha256Hex(buffer);
  const storageKey = buildCasStorageKey(sha256);
  const byteSize = buffer.length;
  const storage = createBlobStorage();

  return withCasShaLock(sha256, async () => {
    const pgDb = getPgDb();
    if (pgDb) {
      const now = new Date();
      await pgDb
        .insert(schema.casBlobs)
        .values({
          sha256,
          storageKey,
          mimeType,
          byteSize,
          refCount: 1,
          zeroRefSince: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.casBlobs.sha256,
          set: {
            refCount: sql`${schema.casBlobs.refCount} + 1`,
            zeroRefSince: null,
            updatedAt: now,
          },
        });
      // Write or re-verify physical blob AFTER cas_blobs row is live so a concurrent multi-process
      // sweep can never unlink the backing file after ref_count is incremented.
      if (!(await storage.hasObject(storageKey))) {
        await storage.putObject(storageKey, buffer, mimeType);
      }
      if (storage.kind === 'local') {
        await pgDb
          .insert(schema.casBlobPayloads)
          .values({ sha256, data: buffer })
          .onConflictDoNothing();
      }
      return { sha256, storageKey, byteSize };
    }

    await withResourcesLock(async () => {
      if (!(await storage.hasObject(storageKey))) {
        await storage.putObject(storageKey, buffer, mimeType);
      }
      const store = await readLocalResourcesStore();
      const nowIso = new Date().toISOString();
      const existing = store.casBlobs[sha256];
      if (existing) {
        existing.refCount = Math.max(0, existing.refCount || 0) + 1;
        existing.zeroRefSince = null;
        existing.updatedAt = nowIso;
      } else {
        store.casBlobs[sha256] = {
          sha256,
          storageKey,
          mimeType,
          byteSize,
          refCount: 1,
          zeroRefSince: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
      }
      await writeLocalResourcesStore(store);
    });

    return { sha256, storageKey, byteSize };
  });
}

export async function retainCasBlob(sha256: string): Promise<boolean> {
  const clean = (sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) return false;

  return withCasShaLock(clean, async () => {
    const pgDb = getPgDb();
    if (pgDb) {
      const updated = await pgDb
        .update(schema.casBlobs)
        .set({
          refCount: sql`${schema.casBlobs.refCount} + 1`,
          zeroRefSince: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.casBlobs.sha256, clean))
        .returning({ sha256: schema.casBlobs.sha256 });
      return updated.length > 0;
    }

    return withResourcesLock(async () => {
      const store = await readLocalResourcesStore();
      const entry = store.casBlobs[clean];
      if (!entry) return false;
      entry.refCount = Math.max(0, entry.refCount || 0) + 1;
      entry.zeroRefSince = null;
      entry.updatedAt = new Date().toISOString();
      await writeLocalResourcesStore(store);
      return true;
    });
  });
}

export async function releaseCasBlobs(sha256List: readonly string[]): Promise<void> {
  const counts = new Map<string, number>();
  for (const raw of sha256List) {
    const clean = (raw || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(clean)) continue;
    counts.set(clean, (counts.get(clean) || 0) + 1);
  }
  if (counts.size === 0) return;

  const pgDb = getPgDb();
  if (pgDb) {
    const now = new Date();
    for (const [sha, dec] of counts.entries()) {
      await pgDb
        .update(schema.casBlobs)
        .set({
          refCount: sql`GREATEST(0, ${schema.casBlobs.refCount} - ${dec})`,
          zeroRefSince: sql`CASE WHEN GREATEST(0, ${schema.casBlobs.refCount} - ${dec}) = 0 THEN COALESCE(${schema.casBlobs.zeroRefSince}, NOW()) ELSE NULL END`,
          updatedAt: now,
        })
        .where(eq(schema.casBlobs.sha256, sha));
    }
    return;
  }

  await withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    const nowIso = new Date().toISOString();
    let dirty = false;
    for (const [sha, dec] of counts.entries()) {
      const entry = store.casBlobs[sha];
      if (!entry) continue;
      entry.refCount = Math.max(0, (entry.refCount || 0) - dec);
      entry.zeroRefSince = entry.refCount === 0 ? entry.zeroRefSince || nowIso : null;
      entry.updatedAt = nowIso;
      dirty = true;
    }
    if (dirty) {
      await writeLocalResourcesStore(store);
    }
  });
}

export async function getCasBlobBuffer(
  sha256: string
): Promise<{ buffer: Buffer; mimeType: string; byteSize: number } | null> {
  const clean = (sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) return null;
  const storageKey = buildCasStorageKey(clean);
  const storage = createBlobStorage();

  const pgDb = getPgDb();
  if (pgDb) {
    const [meta] = await pgDb
      .select()
      .from(schema.casBlobs)
      .where(eq(schema.casBlobs.sha256, clean))
      .limit(1);
    let buf = await storage.getObjectBuffer(meta?.storageKey || storageKey);
    if (!buf && storage.kind === 'local') {
      const [payload] = await pgDb
        .select()
        .from(schema.casBlobPayloads)
        .where(eq(schema.casBlobPayloads.sha256, clean))
        .limit(1);
      if (payload?.data) {
        buf = Buffer.isBuffer(payload.data) ? payload.data : Buffer.from(payload.data);
        await storage.putObject(storageKey, buf, meta?.mimeType).catch(() => undefined);
      }
    }
    if (!buf) return null;
    return {
      buffer: buf,
      mimeType: meta?.mimeType || 'application/octet-stream',
      byteSize: buf.length,
    };
  }

  const store = await readLocalResourcesStore();
  const entry = store.casBlobs[clean];
  const buf = await storage.getObjectBuffer(entry?.storageKey || storageKey);
  if (!buf) return null;
  return {
    buffer: buf,
    mimeType: entry?.mimeType || 'application/octet-stream',
    byteSize: buf.length,
  };
}

/**
 * Sweeps CAS blobs whose `ref_count === 0` and whose `zero_ref_since` has aged past `gracePeriodMs`.
 * Uses atomic conditional `DELETE ... WHERE ref_count <= 0 AND zero_ref_since <= cutoffDate RETURNING ...`
 * in PostgreSQL and serialized `withResourcesLock` + per-`sha256` mutexes so concurrent `retainCasBlob` /
 * `putCasBlob` writers can never suffer live-blob unlink races.
 */
export async function sweepZeroRefCasBlobs(
  gracePeriodMs = DEFAULT_CAS_GC_GRACE_MS,
  nowMs = Date.now()
): Promise<number> {
  const cutoffDate = new Date(nowMs - Math.max(0, gracePeriodMs));
  const storage = createBlobStorage();

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.casBlobs)
      .where(
        and(
          lte(schema.casBlobs.refCount, 0),
          lte(schema.casBlobs.zeroRefSince, cutoffDate)
        )
      )
      .returning({
        sha256: schema.casBlobs.sha256,
        storageKey: schema.casBlobs.storageKey,
      });
    if (deleted.length === 0) return 0;
    await Promise.all(
      deleted.map((row) =>
        withCasShaLock(row.sha256, async () => {
          const [recreated] = await pgDb
            .select({ sha256: schema.casBlobs.sha256 })
            .from(schema.casBlobs)
            .where(eq(schema.casBlobs.sha256, row.sha256))
            .limit(1);
          if (!recreated) {
            await storage.deleteObject(row.storageKey).catch(() => undefined);
          }
        })
      )
    );
    return deleted.length;
  }

  let purgedCount = 0;
  await withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    const toUnlink: Array<{ sha256: string; storageKey: string }> = [];
    for (const [sha, entry] of Object.entries(store.casBlobs)) {
      if ((entry.refCount || 0) <= 0 && entry.zeroRefSince) {
        const ts = Date.parse(entry.zeroRefSince);
        if (Number.isFinite(ts) && ts <= cutoffDate.getTime()) {
          toUnlink.push({ sha256: sha, storageKey: entry.storageKey });
          delete store.casBlobs[sha];
        }
      }
    }
    if (toUnlink.length > 0) {
      await writeLocalResourcesStore(store);
      await Promise.all(
        toUnlink.map((item) => storage.deleteObject(item.storageKey).catch(() => undefined))
      );
      purgedCount = toUnlink.length;
    }
  });
  return purgedCount;
}

function toResourceSlugBase(name: string, kind: WorkspaceResourceKind): string {
  const ascii = name
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,14}$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 40);
  if (ascii) return ascii;
  const hash4 = crypto.createHash('sha1').update(name).digest('hex').slice(0, 6);
  return `${kind}-${hash4}`;
}

function mapPgRowToResource(
  row: typeof schema.workspaceResources.$inferSelect
): WorkspaceResourceRecord {
  const kind: WorkspaceResourceKind = isWorkspaceResourceKind(row.kind) ? row.kind : 'image';
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.projectId ? { projectId: row.projectId } : {}),
    kind,
    name: row.name,
    slug: row.slug,
    uri: row.uri,
    mimeType: row.mimeType,
    byteSize: Number(row.byteSize || 0),
    sha256: row.sha256,
    ...(row.darkVariantSha256 ? { darkVariantSha256: row.darkVariantSha256 } : {}),
    ...(row.darkVariantMimeType ? { darkVariantMimeType: row.darkVariantMimeType } : {}),
    ...(row.darkVariantByteSize != null
      ? { darkVariantByteSize: Number(row.darkVariantByteSize) }
      : {}),
    ...(row.posterDataUrl ? { posterDataUrl: row.posterDataUrl } : {}),
    ...(row.inlinePreviewText ? { inlinePreviewText: row.inlinePreviewText } : {}),
    ...(row.darkInlinePreviewText ? { darkInlinePreviewText: row.darkInlinePreviewText } : {}),
    officialLocked: Boolean(row.officialLocked),
    deprecated: Boolean(row.deprecated),
    licenseType: normalizeResourceLicenseType(row.licenseType),
    ...(row.licenseNote ? { licenseNote: row.licenseNote } : {}),
    ...(row.sourceFeedId ? { sourceFeedId: row.sourceFeedId } : {}),
    version: Math.max(1, Number(row.version || 1)),
    ...(Array.isArray(row.historyJson) && row.historyJson.length > 0
      ? { history: row.historyJson as WorkspaceResourceHistoryEntry[] }
      : {}),
    metaJson: row.metaJson as WorkspaceResourceMeta,
    ...(row.createdByUserId ? { createdByUserId: row.createdByUserId } : {}),
    ...(row.createdByName ? { createdByName: row.createdByName } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapPgRowToBrandKit(
  row: typeof schema.workspaceBrandKits.$inferSelect
): WorkspaceBrandKitRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    slug: row.slug,
    description: row.description || '',
    ...(row.designSystemSlug ? { designSystemSlug: row.designSystemSlug } : {}),
    resourceUris: Array.isArray(row.resourceUrisJson)
      ? (row.resourceUrisJson as unknown[]).filter((u): u is string => typeof u === 'string')
      : [],
    ...(Array.isArray(row.tagsJson) && row.tagsJson.length > 0
      ? { tags: (row.tagsJson as unknown[]).filter((t): t is string => typeof t === 'string') }
      : {}),
    isDefault: Boolean(row.isDefault),
    officialLocked: Boolean(row.officialLocked),
    deprecated: Boolean(row.deprecated),
    ...(row.sourceFeedId ? { sourceFeedId: row.sourceFeedId } : {}),
    ...(row.createdByUserId ? { createdByUserId: row.createdByUserId } : {}),
    ...(row.createdByName ? { createdByName: row.createdByName } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function listRawWorkspaceResourcesInternal(
  workspaceId: string
): Promise<WorkspaceResourceRecord[]> {
  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select()
      .from(schema.workspaceResources)
      .where(eq(schema.workspaceResources.workspaceId, workspaceId))
      .orderBy(desc(schema.workspaceResources.createdAt));
    return rows.map(mapPgRowToResource);
  }
  const store = await readLocalResourcesStore();
  return store.resources
    .filter((r) => (r.workspaceId || DEFAULT_WORKSPACE_ID) === workspaceId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Losslessly migrates any legacy `workspace_brand_assets` rows (Base64 `dataUrl`) into
 * CAS `blobs/sha256/...` + `workspace_resources` without mutating or deleting legacy rows,
 * preserving 100% compatibility with `brand-asset://<id>` and existing `/api/workspace/brand-assets`.
 */
export async function ensureLegacyBrandAssetsMigrated(workspaceId?: string): Promise<void> {
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  if (ws === '__public__') return;

  const legacyAssets = await listWorkspaceBrandAssets(ws).catch(() => []);
  if (legacyAssets.length === 0) return;

  const existing = await listRawWorkspaceResourcesInternal(ws);
  const migratedLegacyIds = new Set<string>();
  const usedUris = new Set<string>();
  for (const res of existing) {
    usedUris.add(res.uri.toLowerCase());
    if ('legacyBrandAssetId' in res.metaJson && typeof res.metaJson.legacyBrandAssetId === 'string') {
      migratedLegacyIds.add(res.metaJson.legacyBrandAssetId);
    }
  }

  for (const legacy of legacyAssets) {
    if (migratedLegacyIds.has(legacy.id)) continue;
    try {
      const { buffer, mimeTypeHint } = decodeResourceInputToBuffer({ dataUrl: legacy.dataUrl });
      const targetKind: WorkspaceResourceKind =
        legacy.kind === 'font'
          ? 'font'
          : legacy.kind === 'logo'
            ? 'vector'
            : 'image';

      const parsed = parseAndValidateResourcePayload({
        kind: targetKind,
        name: legacy.name,
        buffer,
        mimeTypeHint: legacy.mimeType || mimeTypeHint,
        fontFamily: legacy.fontFamily,
        fontWeight: legacy.fontWeight,
        fontStyle: legacy.fontStyle === 'italic' ? 'italic' : 'normal',
        // Keep exact byte representation for migrated legacy fonts
        autoCompressFontToWoff: false,
      });

      if (
        parsed.metaJson.kind === 'font' ||
        parsed.metaJson.kind === 'vector' ||
        parsed.metaJson.kind === 'image'
      ) {
        parsed.metaJson.legacyBrandAssetId = legacy.id;
      }

      let slug = toResourceSlugBase(legacy.slug || legacy.name, targetKind);
      let uri = buildCanonicalResourceUri(targetKind, slug);
      while (usedUris.has(uri.toLowerCase())) {
        slug = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
        uri = buildCanonicalResourceUri(targetKind, slug);
      }
      usedUris.add(uri.toLowerCase());

      const cas = await putCasBlob(parsed.buffer, parsed.mimeType);
      const record: WorkspaceResourceRecord = {
        id: `res-${legacy.id}`,
        workspaceId: ws,
        kind: targetKind,
        name: legacy.name,
        slug,
        uri,
        mimeType: parsed.mimeType,
        byteSize: cas.byteSize,
        sha256: cas.sha256,
        ...(parsed.inlinePreviewText ? { inlinePreviewText: parsed.inlinePreviewText } : {}),
        officialLocked: false,
        deprecated: false,
        licenseType: 'enterprise-licensed',
        version: 1,
        metaJson: parsed.metaJson,
        ...(legacy.createdByUserId ? { createdByUserId: legacy.createdByUserId } : {}),
        ...(legacy.createdByName ? { createdByName: legacy.createdByName } : {}),
        createdAt: legacy.createdAt,
        updatedAt: legacy.updatedAt,
      };

      const pgDb = getPgDb();
      if (pgDb) {
        await pgDb
          .insert(schema.workspaceResources)
          .values({
            id: record.id,
            workspaceId: record.workspaceId,
            projectId: null,
            kind: record.kind,
            name: record.name,
            slug: record.slug,
            uri: record.uri,
            mimeType: record.mimeType,
            byteSize: record.byteSize,
            sha256: record.sha256,
            inlinePreviewText: record.inlinePreviewText ?? null,
            officialLocked: false,
            deprecated: false,
            licenseType: record.licenseType,
            version: 1,
            historyJson: [],
            metaJson: record.metaJson,
            createdByUserId: record.createdByUserId ?? null,
            createdByName: record.createdByName ?? null,
            createdAt: new Date(record.createdAt),
            updatedAt: new Date(record.updatedAt),
          })
          .onConflictDoNothing();
      } else {
        await withResourcesLock(async () => {
          const store = await readLocalResourcesStore();
          if (!store.resources.some((r) => r.id === record.id)) {
            store.resources.unshift(record);
            await writeLocalResourcesStore(store);
          }
        });
      }
    } catch {
      // Skip malformed legacy row safely without blocking workspace load
    }
  }
}

export interface ListWorkspaceResourcesOptions {
  workspaceId?: string;
  /** When set, returns L2 workspace shared resources PLUS L1 temporary resources scoped to `projectId` */
  projectId?: string | null;
  /** When true, returns ONLY L1 temporary resources scoped to `projectId` */
  onlyProjectTemp?: boolean;
  /** When true, returns all L2 workspace shared resources AND all L1 project-scoped resources in `workspaceId` */
  includeAllProjectScoped?: boolean;
  /** Filter by specific resource kind */
  kind?: WorkspaceResourceKind;
  /** Include soft-deprecated resources (defaults to true for management views, false when `excludeDeprecated` is true) */
  excludeDeprecated?: boolean;
  /** Compute live `projectRefCount` & `publicShareRefCount` across workspace projects */
  includeRefCounts?: boolean;
}

export async function computeWorkspaceResourceUsageMap(
  workspaceId: string,
  resources?: readonly WorkspaceResourceRecord[]
): Promise<Map<string, { projectRefCount: number; publicShareRefCount: number }>> {
  const usage = new Map<string, { projectRefCount: number; publicShareRefCount: number }>();
  const allRes = resources || (await listRawWorkspaceResourcesInternal(workspaceId));
  if (allRes.length === 0) return usage;

  for (const r of allRes) {
    usage.set(r.id, { projectRefCount: 0, publicShareRefCount: 0 });
  }

  const [projects, brandKits, customSystems] = await Promise.all([
    listProjects(workspaceId).catch(() => []),
    listWorkspaceBrandKits(workspaceId).catch(() => []),
    listCustomDsRecords(workspaceId).catch(() => []),
  ]);

  const dsBySlug = new Map(customSystems.map((ds) => [ds.slug, ds]));

  for (const proj of projects) {
    if (proj.deletedAt) continue;
    const dsItem = dsBySlug.get(proj.productGraph.designSystemSlug);
    const closure = computeProjectResourceClosure(proj, allRes, {
      designSystemLinkedResources: dsItem?.linkedResources,
      brandKits,
    });
    const usedIds = new Set(closure.resources.map((r) => r.id));

    // Also count explicitly bound non-font resources (e.g. skill/checklist/glossary/stencil)
    for (const boundUri of proj.productGraph.boundResourceUris || []) {
      const hit = resolveWorkspaceResourceByUri(boundUri, allRes);
      if (hit) usedIds.add(hit.resource.id);
    }
    const kitId = proj.productGraph.brandKitId || dsItem?.linkedResources?.brandKitId;
    if (kitId) {
      const kit = brandKits.find((k) => k.id === kitId || k.slug === kitId);
      if (kit) {
        for (const u of kit.resourceUris) {
          const hit = resolveWorkspaceResourceByUri(u, allRes);
          if (hit) usedIds.add(hit.resource.id);
        }
      }
    }

    const addUriAndTransitiveRefs = (targetSet: Set<string>, rawUri: string) => {
      const hit = resolveWorkspaceResourceByUri(rawUri, allRes);
      if (!hit || targetSet.has(hit.resource.id)) return;
      targetSet.add(hit.resource.id);
      if (hit.resource.metaJson.kind === 'dataset') {
        for (const child of hit.resource.metaJson.referencedResourceUris || []) {
          addUriAndTransitiveRefs(targetSet, child);
        }
      }
      if (hit.resource.inlinePreviewText) {
        for (const child of extractReferencedResourceUris(hit.resource.inlinePreviewText)) {
          addUriAndTransitiveRefs(targetSet, child);
        }
      }
    };

    // Include historical prototype_html snapshots (`version.resourceLock` & `version.content`)
    // so Version Tree diffs and pinned historical shares can NEVER suffer broken assets on hard delete.
    for (const ver of proj.versions || []) {
      if (ver.resourceLock) {
        for (const u of Object.keys(ver.resourceLock)) {
          addUriAndTransitiveRefs(usedIds, u);
        }
      }
      if (ver.kind === 'prototype_html' && typeof ver.content === 'string' && ver.content) {
        for (const u of extractReferencedResourceUris(ver.content)) {
          addUriAndTransitiveRefs(usedIds, u);
        }
      }
    }

    const publicShareUsedIds = new Set<string>();
    if (proj.shareEnabled) {
      const pinnedVerId = proj.shareConfig?.pinnedVersionId?.trim();
      if (pinnedVerId) {
        const targetIdx = (proj.versions || []).findIndex(
          (v) => v.id === pinnedVerId && v.kind === 'prototype_html' && typeof v.content === 'string'
        );
        if (targetIdx >= 0) {
          const targetVer = proj.versions[targetIdx]!;
          const pinnedFiles: Record<string, string> = {};
          const pinnedLock: Record<string, string> = {};
          for (let i = 0; i <= targetIdx; i += 1) {
            const v = proj.versions[i]!;
            if (v.kind === 'prototype_html' && v.filePath && typeof v.content === 'string') {
              if (v.filePath in proj.files || v.filePath === targetVer.filePath) {
                pinnedFiles[v.filePath] = v.content;
                if (v.resourceLock) Object.assign(pinnedLock, v.resourceLock);
              }
            }
          }
          if (targetVer.groupId) {
            for (const v of proj.versions) {
              if (
                v.groupId === targetVer.groupId &&
                v.kind === 'prototype_html' &&
                v.filePath &&
                typeof v.content === 'string'
              ) {
                pinnedFiles[v.filePath] = v.content;
                if (v.resourceLock) Object.assign(pinnedLock, v.resourceLock);
              }
            }
          }
          if (targetVer.filePath) {
            pinnedFiles[targetVer.filePath] = targetVer.content;
            if (targetVer.resourceLock) Object.assign(pinnedLock, targetVer.resourceLock);
          }
          const pinnedClosure = computeProjectResourceClosure(
            { ...proj, files: pinnedFiles },
            allRes,
            {
              designSystemLinkedResources: dsItem?.linkedResources,
              brandKits,
              versionResourceLock: Object.keys(pinnedLock).length > 0 ? pinnedLock : undefined,
            }
          );
          for (const r of pinnedClosure.resources) publicShareUsedIds.add(r.id);
          for (const u of Object.keys(pinnedLock)) addUriAndTransitiveRefs(publicShareUsedIds, u);
        }
      } else {
        for (const r of closure.resources) publicShareUsedIds.add(r.id);
      }
    }

    for (const id of usedIds) {
      const cur = usage.get(id);
      if (cur) {
        cur.projectRefCount += 1;
      }
    }
    for (const id of publicShareUsedIds) {
      const cur = usage.get(id);
      if (cur) {
        cur.publicShareRefCount += 1;
      }
    }
  }

  return usage;
}

export async function listWorkspaceResources(
  opts?: ListWorkspaceResourcesOptions | string
): Promise<WorkspaceResourceRecord[]> {
  const options: ListWorkspaceResourcesOptions =
    typeof opts === 'string' ? { workspaceId: opts } : opts || {};
  const ws = (options.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  if (ws === '__public__') return [];

  await ensureLegacyBrandAssetsMigrated(ws);
  let items = await listRawWorkspaceResourcesInternal(ws);

  if (options.onlyProjectTemp) {
    const pid = (options.projectId || '').trim();
    items = pid ? items.filter((r) => r.projectId === pid) : [];
  } else if (options.includeAllProjectScoped) {
    // Keep all L2 shared and L1 project-scoped resources belonging to `ws`, prioritizing L2 shared first
    items = [
      ...items.filter((r) => !r.projectId),
      ...items.filter((r) => Boolean(r.projectId)),
    ];
  } else if (options.projectId) {
    const pid = options.projectId.trim();
    items = [
      ...items.filter((r) => r.projectId === pid),
      ...items.filter((r) => !r.projectId),
    ];
  } else {
    // Workspace shared library excludes other projects' private temporary assets
    items = items.filter((r) => !r.projectId);
  }

  if (options.kind) {
    items = items.filter((r) => r.kind === options.kind);
  }
  if (options.excludeDeprecated) {
    items = items.filter((r) => !r.deprecated);
  }

  if (options.includeRefCounts) {
    const usage = await computeWorkspaceResourceUsageMap(ws, items);
    items = items.map((r) => {
      const counts = usage.get(r.id);
      return {
        ...r,
        projectRefCount: counts?.projectRefCount ?? 0,
        publicShareRefCount: counts?.publicShareRefCount ?? 0,
      };
    });
  }

  return items;
}

export async function getWorkspaceResourceById(
  resourceId: string,
  workspaceId?: string
): Promise<WorkspaceResourceRecord | null> {
  const id = (resourceId || '').trim();
  if (!id) return null;
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  if (ws === '__public__') return null;

  await ensureLegacyBrandAssetsMigrated(ws);
  const pgDb = getPgDb();
  if (pgDb) {
    const [row] = await pgDb
      .select()
      .from(schema.workspaceResources)
      .where(
        and(
          eq(schema.workspaceResources.id, id),
          eq(schema.workspaceResources.workspaceId, ws)
        )
      )
      .limit(1);
    return row ? mapPgRowToResource(row) : null;
  }

  const store = await readLocalResourcesStore();
  return (
    store.resources.find(
      (r) => r.id === id && (r.workspaceId || DEFAULT_WORKSPACE_ID) === ws
    ) || null
  );
}

export interface CreateWorkspaceResourceInput {
  workspaceId?: string;
  /** Non-null creates an L1 project-temporary resource; null/omitted creates an L2 workspace shared resource */
  projectId?: string | null;
  kind: WorkspaceResourceKind;
  name: string;
  slugHint?: string;
  buffer?: Buffer | Uint8Array;
  base64?: string;
  dataUrl?: string;
  textContent?: string;
  mimeTypeHint?: string;
  darkVariantDataUrl?: string;
  darkVariantBuffer?: Buffer | Uint8Array;
  posterDataUrl?: string;
  officialLocked?: boolean;
  licenseType?: ResourceLicenseType;
  licenseNote?: string;
  sourceFeedId?: string;
  fontFamily?: string;
  fontWeight?: string;
  fontStyle?: 'normal' | 'italic';
  autoCompressFontToWoff?: boolean;
  spriteConfig?: {
    frameWidth?: number;
    frameHeight?: number;
    fps?: number;
    animations?: Record<string, SpriteAnimationRange>;
  };
  audioConfig?: {
    triggerTags?: AudioTriggerTag[];
    seamlessLoop?: boolean;
  };
  /** Zero-copy CAS creation path for internal `hidesign://feed/` subscriptions */
  existingCasPayload?: {
    sha256: string;
    mimeType: string;
    byteSize: number;
    metaJson: WorkspaceResourceMeta;
    inlinePreviewText?: string;
    darkVariantSha256?: string;
    darkVariantMimeType?: string;
    darkVariantByteSize?: number;
    darkInlinePreviewText?: string;
  };
  actor?: ResourceActorContext;
}

export async function createWorkspaceResource(
  input: CreateWorkspaceResourceInput
): Promise<WorkspaceResourceRecord> {
  const ws = (input.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  if (!isWorkspaceResourceKind(input.kind)) {
    throw new ResourceActionError('不支持的设计资源类别', 400, 'INVALID_RESOURCE_KIND');
  }
  if (input.officialLocked && !canManageOfficialLock(input.actor)) {
    throw new ResourceActionError(
      '仅空间所有者或管理员可将资源设为官方锁定',
      403,
      'OFFICIAL_LOCKED'
    );
  }

  const cleanName =
    String(input.name || '')
      .replace(/[\0-\x1f\x7f]+/g, ' ')
      .trim()
      .slice(0, 96) || `Resource ${input.kind}`;

  const projectId = input.projectId?.trim() || null;

  let sha256: string;
  let mimeType: string;
  let byteSize: number;
  let metaJson: WorkspaceResourceMeta;
  let inlinePreviewText: string | undefined;
  let darkVariantSha256: string | undefined;
  let darkVariantMimeType: string | undefined;
  let darkVariantByteSize: number | undefined;
  let darkInlinePreviewText: string | undefined;

  if (input.existingCasPayload) {
    const ok = await retainCasBlob(input.existingCasPayload.sha256);
    if (!ok) {
      throw new ResourceActionError('引用的底层 CAS 资源块不存在', 404, 'CAS_BLOB_MISSING');
    }
    sha256 = input.existingCasPayload.sha256;
    mimeType = input.existingCasPayload.mimeType;
    byteSize = input.existingCasPayload.byteSize;
    metaJson = input.existingCasPayload.metaJson;
    inlinePreviewText = input.existingCasPayload.inlinePreviewText;
    if (input.existingCasPayload.darkVariantSha256) {
      await retainCasBlob(input.existingCasPayload.darkVariantSha256);
      darkVariantSha256 = input.existingCasPayload.darkVariantSha256;
      darkVariantMimeType = input.existingCasPayload.darkVariantMimeType;
      darkVariantByteSize = input.existingCasPayload.darkVariantByteSize;
      darkInlinePreviewText = input.existingCasPayload.darkInlinePreviewText;
    }
  } else {
    const decoded = decodeResourceInputToBuffer(input);
    const parsed = parseAndValidateResourcePayload({
      kind: input.kind,
      name: cleanName,
      buffer: decoded.buffer,
      mimeTypeHint: input.mimeTypeHint || decoded.mimeTypeHint,
      fontFamily: input.fontFamily,
      fontWeight: input.fontWeight,
      fontStyle: input.fontStyle,
      autoCompressFontToWoff: input.autoCompressFontToWoff,
      spriteConfig: input.spriteConfig,
      audioConfig: input.audioConfig,
    });

    const cas = await putCasBlob(parsed.buffer, parsed.mimeType);
    sha256 = cas.sha256;
    mimeType = parsed.mimeType;
    byteSize = cas.byteSize;
    metaJson = parsed.metaJson;
    inlinePreviewText = parsed.inlinePreviewText;

    if (input.darkVariantBuffer || input.darkVariantDataUrl) {
      const darkDecoded = decodeResourceInputToBuffer({
        buffer: input.darkVariantBuffer,
        dataUrl: input.darkVariantDataUrl,
      });
      if (darkDecoded.buffer.length > MAX_WORKSPACE_RESOURCE_BYTES) {
        throw new ResourceActionError('单个设计资源文件不能超过 25MB', 400, 'PAYLOAD_TOO_LARGE');
      }
      const darkText = darkDecoded.buffer.subarray(0, 512).toString('utf8');
      if (/<svg\b/i.test(darkText)) {
        const darkSvg = parseVectorSvgResource(darkDecoded.buffer.toString('utf8'));
        const darkBuf = Buffer.from(darkSvg.sanitizedSvg, 'utf8');
        const darkCas = await putCasBlob(darkBuf, 'image/svg+xml');
        darkVariantSha256 = darkCas.sha256;
        darkVariantMimeType = 'image/svg+xml';
        darkVariantByteSize = darkCas.byteSize;
        if (darkBuf.length <= 24 * 1024) {
          darkInlinePreviewText = darkSvg.sanitizedSvg;
        }
      } else {
        const raster = parseRasterImageDimensionsAndMeta(darkDecoded.buffer);
        const darkCas = await putCasBlob(darkDecoded.buffer, raster.mimeType);
        darkVariantSha256 = darkCas.sha256;
        darkVariantMimeType = raster.mimeType;
        darkVariantByteSize = darkCas.byteSize;
      }
      if (metaJson.kind === 'vector') {
        metaJson = { ...metaJson, hasDarkVariant: true };
      }
    }
  }

  const existingAll = await listRawWorkspaceResourcesInternal(ws);
  if (existingAll.length >= MAX_RESOURCES_PER_WORKSPACE) {
    throw new ResourceActionError(
      `每个工作空间最多保存 ${MAX_RESOURCES_PER_WORKSPACE} 项设计资源`,
      400,
      'RESOURCE_QUOTA_EXCEEDED'
    );
  }

  const scopeUris = new Set(
    existingAll
      .filter((r) => (r.projectId || null) === projectId)
      .map((r) => r.uri.toLowerCase())
  );

  const stemWithoutExt = cleanName.replace(/\.[a-z0-9]{1,12}$/i, '');
  const slugSeed =
    input.slugHint ||
    (metaJson.kind === 'font' && !/[a-zA-Z0-9]/.test(stemWithoutExt)
      ? metaJson.fontFamily
      : '') ||
    cleanName;

  let slug = toResourceSlugBase(slugSeed, input.kind);
  let uri = buildCanonicalResourceUri(input.kind, slug);
  while (scopeUris.has(uri.toLowerCase())) {
    slug = `${toResourceSlugBase(slugSeed, input.kind)}-${crypto.randomBytes(2).toString('hex')}`;
    uri = buildCanonicalResourceUri(input.kind, slug);
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const id = `res-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const licenseType = normalizeResourceLicenseType(input.licenseType);
  const posterDataUrl =
    typeof input.posterDataUrl === 'string' && input.posterDataUrl.startsWith('data:image/')
      ? input.posterDataUrl.slice(0, 128 * 1024)
      : undefined;

  const record: WorkspaceResourceRecord = {
    id,
    workspaceId: ws,
    ...(projectId ? { projectId } : {}),
    kind: input.kind,
    name: cleanName,
    slug,
    uri,
    mimeType,
    byteSize,
    sha256,
    ...(darkVariantSha256 ? { darkVariantSha256 } : {}),
    ...(darkVariantMimeType ? { darkVariantMimeType } : {}),
    ...(darkVariantByteSize !== undefined ? { darkVariantByteSize } : {}),
    ...(posterDataUrl ? { posterDataUrl } : {}),
    ...(inlinePreviewText ? { inlinePreviewText } : {}),
    ...(darkInlinePreviewText ? { darkInlinePreviewText } : {}),
    officialLocked: Boolean(input.officialLocked),
    deprecated: false,
    licenseType,
    ...(input.licenseNote?.trim() ? { licenseNote: input.licenseNote.trim().slice(0, 240) } : {}),
    ...(input.sourceFeedId ? { sourceFeedId: input.sourceFeedId } : {}),
    version: 1,
    metaJson,
    ...(input.actor?.userId ? { createdByUserId: input.actor.userId } : {}),
    ...(input.actor?.userName ? { createdByName: input.actor.userName } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const pgDb = getPgDb();
  if (pgDb) {
    await pgDb.insert(schema.workspaceResources).values({
      id: record.id,
      workspaceId: record.workspaceId,
      projectId,
      kind: record.kind,
      name: record.name,
      slug: record.slug,
      uri: record.uri,
      mimeType: record.mimeType,
      byteSize: record.byteSize,
      sha256: record.sha256,
      darkVariantSha256: record.darkVariantSha256 ?? null,
      darkVariantMimeType: record.darkVariantMimeType ?? null,
      darkVariantByteSize: record.darkVariantByteSize ?? null,
      posterDataUrl: record.posterDataUrl ?? null,
      inlinePreviewText: record.inlinePreviewText ?? null,
      darkInlinePreviewText: record.darkInlinePreviewText ?? null,
      officialLocked: record.officialLocked,
      deprecated: record.deprecated,
      licenseType: record.licenseType,
      licenseNote: record.licenseNote ?? null,
      sourceFeedId: record.sourceFeedId ?? null,
      version: record.version,
      historyJson: [],
      metaJson: record.metaJson,
      createdByUserId: record.createdByUserId ?? null,
      createdByName: record.createdByName ?? null,
      createdAt: now,
      updatedAt: now,
    });
    return record;
  }

  await withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    store.resources.unshift(record);
    await writeLocalResourcesStore(store);
  });

  return record;
}

export interface UpdateWorkspaceResourceInput {
  id: string;
  workspaceId?: string;
  name?: string;
  officialLocked?: boolean;
  deprecated?: boolean;
  licenseType?: ResourceLicenseType;
  licenseNote?: string | null;
  posterDataUrl?: string | null;
  /** Promote an L1 project temporary resource into the L2 workspace shared library */
  promoteToWorkspace?: boolean;
  /** Upload a new version while retaining previous SHA-256 history for `resourceLock` immutability */
  buffer?: Buffer | Uint8Array;
  dataUrl?: string;
  textContent?: string;
  mimeTypeHint?: string;
  /** Pair or clear a dark-background Logo variant */
  darkVariantBuffer?: Buffer | Uint8Array;
  darkVariantDataUrl?: string;
  clearDarkVariant?: boolean;
  fontFamily?: string;
  fontWeight?: string;
  fontStyle?: 'normal' | 'italic';
  spriteConfig?: {
    frameWidth?: number;
    frameHeight?: number;
    fps?: number;
    animations?: Record<string, SpriteAnimationRange>;
  };
  audioConfig?: {
    triggerTags?: AudioTriggerTag[];
    seamlessLoop?: boolean;
  };
  /** Zero-copy CAS version update path for internal `hidesign://feed/` subscriptions */
  existingCasPayload?: {
    sha256: string;
    mimeType: string;
    byteSize: number;
    metaJson: WorkspaceResourceMeta;
    inlinePreviewText?: string;
    darkVariantSha256?: string;
    darkVariantMimeType?: string;
    darkVariantByteSize?: number;
    darkInlinePreviewText?: string;
  };
  actor?: ResourceActorContext;
}

export async function updateWorkspaceResource(
  input: UpdateWorkspaceResourceInput
): Promise<WorkspaceResourceRecord> {
  const ws = (input.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const existing = await getWorkspaceResourceById(input.id, ws);
  if (!existing) {
    throw new ResourceActionError('目标设计资源不存在', 404, 'RESOURCE_NOT_FOUND');
  }

  if (
    (existing.officialLocked || input.officialLocked !== undefined) &&
    !canManageOfficialLock(input.actor)
  ) {
    throw new ResourceActionError(
      '该资源已被设为官方锁定，仅空间所有者或管理员可修改',
      403,
      'OFFICIAL_LOCKED'
    );
  }

  const next: WorkspaceResourceRecord = {
    ...existing,
    history: [...(existing.history || [])],
  };

  if (typeof input.name === 'string' && input.name.trim()) {
    next.name = input.name.replace(/[\0-\x1f\x7f]+/g, ' ').trim().slice(0, 96);
  }
  if (typeof input.officialLocked === 'boolean') {
    next.officialLocked = input.officialLocked;
  }
  if (typeof input.deprecated === 'boolean') {
    next.deprecated = input.deprecated;
  }
  if (input.licenseType !== undefined) {
    next.licenseType = normalizeResourceLicenseType(input.licenseType);
  }
  if (input.licenseNote !== undefined) {
    if (input.licenseNote && input.licenseNote.trim()) {
      next.licenseNote = input.licenseNote.trim().slice(0, 240);
    } else {
      delete next.licenseNote;
    }
  }
  if (input.posterDataUrl !== undefined) {
    if (input.posterDataUrl && input.posterDataUrl.startsWith('data:image/')) {
      next.posterDataUrl = input.posterDataUrl.slice(0, 128 * 1024);
    } else {
      delete next.posterDataUrl;
    }
  }

  // Promote L1 project-temp asset to L2 workspace shared library
  if (input.promoteToWorkspace && next.projectId) {
    const allWs = await listRawWorkspaceResourcesInternal(ws);
    const sharedUris = new Set(
      allWs
        .filter((r) => !r.projectId && r.id !== next.id)
        .map((r) => r.uri.toLowerCase())
    );
    delete next.projectId;
    if (sharedUris.has(next.uri.toLowerCase())) {
      next.slug = `${next.slug}-${crypto.randomBytes(2).toString('hex')}`;
      next.uri = buildCanonicalResourceUri(next.kind, next.slug);
    }
  }

  // Upload a new file version (preserving historical SHA-256 in CAS for `resourceLock` snapshots!)
  if (input.existingCasPayload) {
    const p = input.existingCasPayload;
    const shaChanged = p.sha256 !== next.sha256;
    const darkChanged = (p.darkVariantSha256 || '') !== (next.darkVariantSha256 || '');
    if (shaChanged || darkChanged) {
      if (shaChanged) {
        const ok = await retainCasBlob(p.sha256);
        if (!ok) {
          throw new ResourceActionError('源订阅文件块不存在', 404, 'CAS_NOT_FOUND');
        }
      }
      if (darkChanged && p.darkVariantSha256) {
        await retainCasBlob(p.darkVariantSha256);
      }
      next.history = [
        ...(next.history || []),
        {
          version: next.version,
          sha256: next.sha256,
          mimeType: next.mimeType,
          byteSize: next.byteSize,
          ...(next.darkVariantSha256 ? { darkVariantSha256: next.darkVariantSha256 } : {}),
          ...(next.darkVariantMimeType ? { darkVariantMimeType: next.darkVariantMimeType } : {}),
          ...(next.darkVariantByteSize !== undefined
            ? { darkVariantByteSize: next.darkVariantByteSize }
            : {}),
          updatedAt: next.updatedAt,
        },
      ];
      next.version += 1;
      next.sha256 = p.sha256;
      next.mimeType = p.mimeType;
      next.byteSize = p.byteSize;
      next.metaJson = p.metaJson;
      if (p.inlinePreviewText) next.inlinePreviewText = p.inlinePreviewText;
      else delete next.inlinePreviewText;
      if (p.darkVariantSha256) {
        next.darkVariantSha256 = p.darkVariantSha256;
        next.darkVariantMimeType = p.darkVariantMimeType || 'image/svg+xml';
        next.darkVariantByteSize = p.darkVariantByteSize || 0;
        if (p.darkInlinePreviewText) next.darkInlinePreviewText = p.darkInlinePreviewText;
      } else {
        delete next.darkVariantSha256;
        delete next.darkVariantMimeType;
        delete next.darkVariantByteSize;
        delete next.darkInlinePreviewText;
      }
    }
  }
  const hasNewPayload = Boolean(
    !input.existingCasPayload &&
      (input.buffer ||
        (typeof input.dataUrl === 'string' && input.dataUrl.trim()) ||
        typeof input.textContent === 'string')
  );
  if (hasNewPayload) {
    const decoded = decodeResourceInputToBuffer(input);
    const parsed = parseAndValidateResourcePayload({
      kind: next.kind,
      name: next.name,
      buffer: decoded.buffer,
      mimeTypeHint: input.mimeTypeHint || decoded.mimeTypeHint,
      fontFamily:
        input.fontFamily ||
        (next.metaJson.kind === 'font' ? next.metaJson.fontFamily : undefined),
      fontWeight:
        input.fontWeight ||
        (next.metaJson.kind === 'font' ? next.metaJson.fontWeight : undefined),
      fontStyle:
        input.fontStyle ||
        (next.metaJson.kind === 'font' ? next.metaJson.fontStyle : undefined),
      spriteConfig: input.spriteConfig,
      audioConfig: input.audioConfig,
    });

    const cas = await putCasBlob(parsed.buffer, parsed.mimeType);
    if (cas.sha256 !== next.sha256) {
      next.history = [
        ...(next.history || []),
        {
          version: next.version,
          sha256: next.sha256,
          mimeType: next.mimeType,
          byteSize: next.byteSize,
          ...(next.darkVariantSha256 ? { darkVariantSha256: next.darkVariantSha256 } : {}),
          ...(next.darkVariantMimeType ? { darkVariantMimeType: next.darkVariantMimeType } : {}),
          ...(next.darkVariantByteSize !== undefined
            ? { darkVariantByteSize: next.darkVariantByteSize }
            : {}),
          updatedAt: next.updatedAt,
        },
      ];
      next.version += 1;
      next.sha256 = cas.sha256;
      next.mimeType = parsed.mimeType;
      next.byteSize = cas.byteSize;
      next.metaJson =
        next.darkVariantSha256 && parsed.metaJson.kind === 'vector'
          ? { ...parsed.metaJson, hasDarkVariant: true }
          : parsed.metaJson;
      if (parsed.inlinePreviewText) {
        next.inlinePreviewText = parsed.inlinePreviewText;
      } else {
        delete next.inlinePreviewText;
      }
    } else {
      // Identical content re-uploaded -> release extra refCount increment from putCasBlob
      await releaseCasBlobs([cas.sha256]);
    }
  } else if (input.spriteConfig && next.metaJson.kind === 'spritesheet') {
    const fw = Math.max(1, Math.round(input.spriteConfig.frameWidth || next.metaJson.frameWidth));
    const fh = Math.max(1, Math.round(input.spriteConfig.frameHeight || next.metaJson.frameHeight));
    const cols = Math.max(1, Math.floor(next.metaJson.width / fw));
    const rows = Math.max(1, Math.floor(next.metaJson.height / fh));
    next.metaJson = {
      ...next.metaJson,
      frameWidth: fw,
      frameHeight: fh,
      columns: cols,
      rows,
      frameCount: Math.max(1, cols * rows),
      fps: input.spriteConfig.fps || next.metaJson.fps,
      animations: input.spriteConfig.animations || next.metaJson.animations,
    };
  } else if (input.audioConfig && next.metaJson.kind === 'audio') {
    next.metaJson = {
      ...next.metaJson,
      ...(input.audioConfig.triggerTags ? { triggerTags: input.audioConfig.triggerTags } : {}),
      ...(typeof input.audioConfig.seamlessLoop === 'boolean'
        ? { seamlessLoop: input.audioConfig.seamlessLoop }
        : {}),
    };
  } else if (
    (input.fontFamily || input.fontWeight || input.fontStyle) &&
    next.metaJson.kind === 'font'
  ) {
    next.metaJson = {
      ...next.metaJson,
      ...(input.fontFamily
        ? { fontFamily: input.fontFamily.replace(/["'\\;\r\n{}]/g, '').trim() }
        : {}),
      ...(input.fontWeight
        ? { fontWeight: input.fontWeight.replace(/[^0-9\s]/g, '').trim() || '400' }
        : {}),
      ...(input.fontStyle ? { fontStyle: input.fontStyle } : {}),
    };
  }

  // Pair or clear dark-background Logo variant
  if (input.clearDarkVariant && next.darkVariantSha256) {
    const oldDark = next.darkVariantSha256;
    const stillInHistory = (next.history || []).some((h) => h.darkVariantSha256 === oldDark);
    if (!stillInHistory) {
      await releaseCasBlobs([oldDark]);
    }
    delete next.darkVariantSha256;
    delete next.darkVariantMimeType;
    delete next.darkVariantByteSize;
    delete next.darkInlinePreviewText;
    if (next.metaJson.kind === 'vector') {
      next.metaJson = { ...next.metaJson, hasDarkVariant: false };
    }
  } else if (input.darkVariantBuffer || input.darkVariantDataUrl) {
    const darkDecoded = decodeResourceInputToBuffer({
      buffer: input.darkVariantBuffer,
      dataUrl: input.darkVariantDataUrl,
    });
    if (darkDecoded.buffer.length > MAX_WORKSPACE_RESOURCE_BYTES) {
      throw new ResourceActionError('单个设计资源文件不能超过 25MB', 400, 'PAYLOAD_TOO_LARGE');
    }
    const prevDark = next.darkVariantSha256;
    const darkHead = darkDecoded.buffer.subarray(0, 512).toString('utf8');
    if (/<svg\b/i.test(darkHead)) {
      const darkSvg = parseVectorSvgResource(darkDecoded.buffer.toString('utf8'));
      const darkBuf = Buffer.from(darkSvg.sanitizedSvg, 'utf8');
      const darkCas = await putCasBlob(darkBuf, 'image/svg+xml');
      next.darkVariantSha256 = darkCas.sha256;
      next.darkVariantMimeType = 'image/svg+xml';
      next.darkVariantByteSize = darkCas.byteSize;
      if (darkBuf.length <= 24 * 1024) {
        next.darkInlinePreviewText = darkSvg.sanitizedSvg;
      } else {
        delete next.darkInlinePreviewText;
      }
    } else {
      const raster = parseRasterImageDimensionsAndMeta(darkDecoded.buffer);
      const darkCas = await putCasBlob(darkDecoded.buffer, raster.mimeType);
      next.darkVariantSha256 = darkCas.sha256;
      next.darkVariantMimeType = raster.mimeType;
      next.darkVariantByteSize = darkCas.byteSize;
      delete next.darkInlinePreviewText;
    }
    if (
      prevDark &&
      prevDark !== next.darkVariantSha256 &&
      !(next.history || []).some((h) => h.darkVariantSha256 === prevDark)
    ) {
      await releaseCasBlobs([prevDark]);
    }
    if (next.metaJson.kind === 'vector') {
      next.metaJson = { ...next.metaJson, hasDarkVariant: true };
    }
  }

  const now = new Date();
  next.updatedAt = now.toISOString();

  const pgDb = getPgDb();
  if (pgDb) {
    await pgDb
      .update(schema.workspaceResources)
      .set({
        projectId: next.projectId ?? null,
        name: next.name,
        slug: next.slug,
        uri: next.uri,
        mimeType: next.mimeType,
        byteSize: next.byteSize,
        sha256: next.sha256,
        darkVariantSha256: next.darkVariantSha256 ?? null,
        darkVariantMimeType: next.darkVariantMimeType ?? null,
        darkVariantByteSize: next.darkVariantByteSize ?? null,
        posterDataUrl: next.posterDataUrl ?? null,
        inlinePreviewText: next.inlinePreviewText ?? null,
        darkInlinePreviewText: next.darkInlinePreviewText ?? null,
        officialLocked: next.officialLocked,
        deprecated: next.deprecated,
        licenseType: next.licenseType,
        licenseNote: next.licenseNote ?? null,
        version: next.version,
        historyJson: next.history || [],
        metaJson: next.metaJson,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.workspaceResources.id, next.id),
          eq(schema.workspaceResources.workspaceId, ws)
        )
      );
    return next;
  }

  await withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    const idx = store.resources.findIndex(
      (r) => r.id === next.id && (r.workspaceId || DEFAULT_WORKSPACE_ID) === ws
    );
    if (idx >= 0) {
      store.resources[idx] = next;
      await writeLocalResourcesStore(store);
    }
  });

  return next;
}

function collectAllResourceSha256s(res: WorkspaceResourceRecord): string[] {
  const out: string[] = [res.sha256];
  if (res.darkVariantSha256) out.push(res.darkVariantSha256);
  for (const h of res.history || []) {
    if (h.sha256) out.push(h.sha256);
    if (h.darkVariantSha256) out.push(h.darkVariantSha256);
  }
  return out;
}

export async function deleteWorkspaceResource(
  resourceId: string,
  workspaceId?: string,
  opts?: { actor?: ResourceActorContext; force?: boolean }
): Promise<{ deleted: boolean; resource?: WorkspaceResourceRecord }> {
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const existing = await getWorkspaceResourceById(resourceId, ws);
  if (!existing) {
    return { deleted: false };
  }

  if (existing.officialLocked && !canManageOfficialLock(opts?.actor)) {
    throw new ResourceActionError(
      '该资源已被设为官方锁定，仅空间所有者或管理员可删除',
      403,
      'OFFICIAL_LOCKED'
    );
  }

  if (!opts?.force) {
    const usage = await computeWorkspaceResourceUsageMap(ws);
    const counts = usage.get(existing.id);
    if (counts && (counts.projectRefCount > 0 || counts.publicShareRefCount > 0)) {
      throw new ResourceActionError(
        `该资源正被 ${counts.projectRefCount} 个项目引用，为防止历史页面与分享链接裂图，请改为标记「已废弃」`,
        409,
        'RESOURCE_IN_USE'
      );
    }
  }

  const pgDb = getPgDb();
  if (pgDb) {
    await pgDb
      .delete(schema.workspaceResources)
      .where(
        and(
          eq(schema.workspaceResources.id, existing.id),
          eq(schema.workspaceResources.workspaceId, ws)
        )
      );
  } else {
    await withResourcesLock(async () => {
      const store = await readLocalResourcesStore();
      store.resources = store.resources.filter(
        (r) => !(r.id === existing.id && (r.workspaceId || DEFAULT_WORKSPACE_ID) === ws)
      );
      await writeLocalResourcesStore(store);
    });
  }

  await releaseCasBlobs(collectAllResourceSha256s(existing));
  return { deleted: true, resource: existing };
}

// ============================================================================
// Brand Kits (品牌套装)
// ============================================================================

export async function listWorkspaceBrandKits(
  workspaceId?: string,
  opts?: { excludeDeprecated?: boolean }
): Promise<WorkspaceBrandKitRecord[]> {
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  if (ws === '__public__') return [];

  const pgDb = getPgDb();
  let list: WorkspaceBrandKitRecord[];
  if (pgDb) {
    const rows = await pgDb
      .select()
      .from(schema.workspaceBrandKits)
      .where(eq(schema.workspaceBrandKits.workspaceId, ws))
      .orderBy(desc(schema.workspaceBrandKits.updatedAt));
    list = rows.map(mapPgRowToBrandKit);
  } else {
    const store = await readLocalResourcesStore();
    list = store.brandKits
      .filter((k) => (k.workspaceId || DEFAULT_WORKSPACE_ID) === ws)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  if (opts?.excludeDeprecated) {
    list = list.filter((k) => !k.deprecated);
  }
  return list;
}

export async function getWorkspaceBrandKit(
  idOrSlug: string,
  workspaceId?: string
): Promise<WorkspaceBrandKitRecord | null> {
  const key = (idOrSlug || '').trim();
  if (!key) return null;
  const kits = await listWorkspaceBrandKits(workspaceId);
  return kits.find((k) => k.id === key || k.slug === key) || null;
}

export interface UpsertWorkspaceBrandKitInput {
  id?: string;
  workspaceId?: string;
  name: string;
  slugHint?: string;
  description?: string;
  designSystemSlug?: string | null;
  resourceUris: string[];
  tags?: string[];
  isDefault?: boolean;
  officialLocked?: boolean;
  deprecated?: boolean;
  sourceFeedId?: string;
  actor?: ResourceActorContext;
}

export async function upsertWorkspaceBrandKit(
  input: UpsertWorkspaceBrandKitInput
): Promise<WorkspaceBrandKitRecord> {
  const ws = (input.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const cleanName =
    String(input.name || '')
      .replace(/[\0-\x1f\x7f]+/g, ' ')
      .trim()
      .slice(0, 80) || 'Brand Kit';

  const existingList = await listWorkspaceBrandKits(ws);
  const existing = input.id ? existingList.find((k) => k.id === input.id) : undefined;

  if (
    (existing?.officialLocked || input.officialLocked !== undefined) &&
    !canManageOfficialLock(input.actor)
  ) {
    if (existing?.officialLocked || input.officialLocked === true) {
      throw new ResourceActionError(
        '官方锁定的品牌套装仅允许空间所有者或管理员修改',
        403,
        'OFFICIAL_LOCKED'
      );
    }
  }

  const usedSlugs = new Set(
    existingList.filter((k) => k.id !== existing?.id).map((k) => k.slug.toLowerCase())
  );
  let slug =
    existing?.slug ||
    (input.slugHint || cleanName)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 40) ||
    `kit-${crypto.randomBytes(3).toString('hex')}`;
  while (usedSlugs.has(slug.toLowerCase())) {
    slug = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const id = existing?.id || `kit-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const dedupUris = Array.from(
    new Set(
      (input.resourceUris || [])
        .map((u) => (typeof u === 'string' ? u.trim() : ''))
        .filter(Boolean)
    )
  );
  const tags = Array.isArray(input.tags)
    ? Array.from(new Set(input.tags.map((t) => String(t || '').trim()).filter(Boolean))).slice(0, 12)
    : existing?.tags;
  const isDefault = input.isDefault ?? existing?.isDefault ?? false;

  const record: WorkspaceBrandKitRecord = {
    id,
    workspaceId: ws,
    name: cleanName,
    slug,
    description:
      input.description !== undefined
        ? String(input.description || '').trim().slice(0, 280)
        : existing?.description || '',
    ...(input.designSystemSlug !== undefined
      ? input.designSystemSlug
        ? { designSystemSlug: input.designSystemSlug.trim() }
        : {}
      : existing?.designSystemSlug
        ? { designSystemSlug: existing.designSystemSlug }
        : {}),
    resourceUris: dedupUris,
    ...(tags && tags.length > 0 ? { tags } : {}),
    isDefault,
    officialLocked: input.officialLocked ?? existing?.officialLocked ?? false,
    deprecated: input.deprecated ?? existing?.deprecated ?? false,
    ...(input.sourceFeedId || existing?.sourceFeedId
      ? { sourceFeedId: input.sourceFeedId || existing?.sourceFeedId }
      : {}),
    ...(existing?.createdByUserId || input.actor?.userId
      ? { createdByUserId: existing?.createdByUserId || input.actor?.userId }
      : {}),
    ...(existing?.createdByName || input.actor?.userName
      ? { createdByName: existing?.createdByName || input.actor?.userName }
      : {}),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const pgDb = getPgDb();
  if (pgDb) {
    if (isDefault) {
      await pgDb
        .update(schema.workspaceBrandKits)
        .set({ isDefault: false })
        .where(eq(schema.workspaceBrandKits.workspaceId, ws));
    }
    await pgDb
      .insert(schema.workspaceBrandKits)
      .values({
        id: record.id,
        workspaceId: ws,
        name: record.name,
        slug: record.slug,
        description: record.description,
        designSystemSlug: record.designSystemSlug ?? null,
        resourceUrisJson: record.resourceUris,
        tagsJson: record.tags || [],
        isDefault: record.isDefault,
        officialLocked: record.officialLocked,
        deprecated: record.deprecated,
        sourceFeedId: record.sourceFeedId ?? null,
        createdByUserId: record.createdByUserId ?? null,
        createdByName: record.createdByName ?? null,
        createdAt: new Date(record.createdAt),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.workspaceBrandKits.id,
        set: {
          name: record.name,
          slug: record.slug,
          description: record.description,
          designSystemSlug: record.designSystemSlug ?? null,
          resourceUrisJson: record.resourceUris,
          tagsJson: record.tags || [],
          isDefault: record.isDefault,
          officialLocked: record.officialLocked,
          deprecated: record.deprecated,
          updatedAt: now,
        },
        where: eq(schema.workspaceBrandKits.workspaceId, ws),
      });
    return record;
  }

  await withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    if (isDefault) {
      for (const k of store.brandKits) {
        if ((k.workspaceId || DEFAULT_WORKSPACE_ID) === ws) {
          k.isDefault = false;
        }
      }
    }
    const idx = store.brandKits.findIndex(
      (k) => k.id === record.id && (k.workspaceId || DEFAULT_WORKSPACE_ID) === ws
    );
    if (idx >= 0) {
      store.brandKits[idx] = record;
    } else {
      store.brandKits.unshift(record);
    }
    await writeLocalResourcesStore(store);
  });

  return record;
}

export async function deleteWorkspaceBrandKit(
  kitId: string,
  workspaceId?: string,
  actor?: ResourceActorContext
): Promise<boolean> {
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const existing = await getWorkspaceBrandKit(kitId, ws);
  if (!existing) return false;
  if (existing.officialLocked && !canManageOfficialLock(actor)) {
    throw new ResourceActionError(
      '官方锁定的品牌套装仅允许空间所有者或管理员删除',
      403,
      'OFFICIAL_LOCKED'
    );
  }

  const pgDb = getPgDb();
  if (pgDb) {
    const removed = await pgDb
      .delete(schema.workspaceBrandKits)
      .where(
        and(
          eq(schema.workspaceBrandKits.id, existing.id),
          eq(schema.workspaceBrandKits.workspaceId, ws)
        )
      )
      .returning({ id: schema.workspaceBrandKits.id });
    return removed.length > 0;
  }

  return withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    const before = store.brandKits.length;
    store.brandKits = store.brandKits.filter(
      (k) => !(k.id === existing.id && (k.workspaceId || DEFAULT_WORKSPACE_ID) === ws)
    );
    if (store.brandKits.length === before) return false;
    await writeLocalResourcesStore(store);
    return true;
  });
}

// ============================================================================
// Cross-Workspace Brand Kit Feeds (`hidesign://feed/<slug>` & `https://...`)
// ============================================================================

export async function listWorkspaceResourceFeeds(
  workspaceId?: string
): Promise<WorkspaceResourceFeedRecord[]> {
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  if (ws === '__public__') return [];
  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select()
      .from(schema.workspaceResourceFeeds)
      .where(eq(schema.workspaceResourceFeeds.workspaceId, ws))
      .orderBy(desc(schema.workspaceResourceFeeds.updatedAt));
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      slug: r.slug,
      name: r.name,
      description: r.description,
      brandKitId: r.brandKitId,
      visibility: r.visibility === 'public' ? 'public' : 'authenticated',
      enabled: Boolean(r.enabled),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
  }
  const store = await readLocalResourcesStore();
  return store.feeds.filter((f) => (f.workspaceId || DEFAULT_WORKSPACE_ID) === ws);
}

export async function getResourceFeedBySlug(
  feedSlug: string
): Promise<WorkspaceResourceFeedRecord | null> {
  const clean = (feedSlug || '').trim().toLowerCase();
  if (!clean) return null;
  const pgDb = getPgDb();
  if (pgDb) {
    const [r] = await pgDb
      .select()
      .from(schema.workspaceResourceFeeds)
      .where(eq(schema.workspaceResourceFeeds.slug, clean))
      .limit(1);
    if (!r) return null;
    return {
      id: r.id,
      workspaceId: r.workspaceId,
      slug: r.slug,
      name: r.name,
      description: r.description,
      brandKitId: r.brandKitId,
      visibility: r.visibility === 'public' ? 'public' : 'authenticated',
      enabled: Boolean(r.enabled),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }
  const store = await readLocalResourcesStore();
  return store.feeds.find((f) => f.slug.toLowerCase() === clean) || null;
}

export async function upsertWorkspaceResourceFeed(input: {
  id?: string;
  workspaceId?: string;
  slug: string;
  name: string;
  description?: string;
  brandKitId: string;
  visibility?: 'authenticated' | 'public';
  enabled?: boolean;
  actor?: ResourceActorContext;
}): Promise<WorkspaceResourceFeedRecord> {
  if (!canManageOfficialLock(input.actor)) {
    throw new ResourceActionError(
      '仅空间所有者或管理员可发布跨空间品牌订阅源',
      403,
      'OFFICIAL_LOCKED'
    );
  }
  const ws = (input.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const cleanSlug = input.slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 48);
  if (!cleanSlug) {
    throw new ResourceActionError('品牌订阅源标识 (slug) 不能为空', 400, 'INVALID_FEED_SLUG');
  }
  const kit = await getWorkspaceBrandKit(input.brandKitId, ws);
  if (!kit) {
    throw new ResourceActionError('关联的品牌套装不存在', 404, 'KIT_NOT_FOUND');
  }

  const existingBySlug = await getResourceFeedBySlug(cleanSlug);
  if (existingBySlug && existingBySlug.workspaceId !== ws) {
    throw new ResourceActionError(
      `订阅源标识 "${cleanSlug}" 已被其他工作空间占用`,
      409,
      'FEED_SLUG_CONFLICT'
    );
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const record: WorkspaceResourceFeedRecord = {
    id:
      existingBySlug?.id ||
      input.id ||
      `rfeed-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    workspaceId: ws,
    slug: cleanSlug,
    name: input.name.trim() || kit.name,
    description: (input.description ?? existingBySlug?.description ?? kit.description ?? '').trim(),
    brandKitId: kit.id,
    visibility: input.visibility === 'public' ? 'public' : 'authenticated',
    enabled: input.enabled ?? true,
    createdAt: existingBySlug?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const pgDb = getPgDb();
  if (pgDb) {
    await pgDb
      .insert(schema.workspaceResourceFeeds)
      .values({
        id: record.id,
        workspaceId: ws,
        slug: record.slug,
        name: record.name,
        description: record.description,
        brandKitId: record.brandKitId,
        visibility: record.visibility,
        enabled: record.enabled,
        createdAt: new Date(record.createdAt),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.workspaceResourceFeeds.id,
        set: {
          slug: record.slug,
          name: record.name,
          description: record.description,
          brandKitId: record.brandKitId,
          visibility: record.visibility,
          enabled: record.enabled,
          updatedAt: now,
        },
        where: eq(schema.workspaceResourceFeeds.workspaceId, ws),
      });
    return record;
  }

  await withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    const idx = store.feeds.findIndex((f) => f.id === record.id);
    if (idx >= 0) store.feeds[idx] = record;
    else store.feeds.unshift(record);
    await writeLocalResourcesStore(store);
  });
  return record;
}

export async function deleteWorkspaceResourceFeed(
  feedId: string,
  workspaceId?: string,
  actor?: ResourceActorContext
): Promise<boolean> {
  if (!canManageOfficialLock(actor)) {
    throw new ResourceActionError(
      '仅空间所有者或管理员可移除跨空间品牌订阅源',
      403,
      'OFFICIAL_LOCKED'
    );
  }
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const pgDb = getPgDb();
  if (pgDb) {
    const del = await pgDb
      .delete(schema.workspaceResourceFeeds)
      .where(
        and(
          eq(schema.workspaceResourceFeeds.id, feedId),
          eq(schema.workspaceResourceFeeds.workspaceId, ws)
        )
      )
      .returning({ id: schema.workspaceResourceFeeds.id });
    return del.length > 0;
  }
  return withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    const before = store.feeds.length;
    store.feeds = store.feeds.filter(
      (f) => !(f.id === feedId && (f.workspaceId || DEFAULT_WORKSPACE_ID) === ws)
    );
    if (store.feeds.length === before) return false;
    await writeLocalResourcesStore(store);
    return true;
  });
}

export async function listWorkspaceResourceSubscriptions(
  workspaceId?: string
): Promise<WorkspaceResourceSubscriptionRecord[]> {
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  if (ws === '__public__') return [];
  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select()
      .from(schema.workspaceResourceSubscriptions)
      .where(eq(schema.workspaceResourceSubscriptions.workspaceId, ws))
      .orderBy(desc(schema.workspaceResourceSubscriptions.updatedAt));
    return rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspaceId,
      name: r.name,
      url: r.url,
      autoSync: Boolean(r.autoSync),
      status: r.status === 'synced' || r.status === 'error' ? r.status : 'idle',
      ...(r.lastSyncedAt ? { lastSyncedAt: r.lastSyncedAt.toISOString() } : {}),
      ...(r.lastError ? { lastError: r.lastError } : {}),
      ...(r.syncedBrandKitId ? { syncedBrandKitId: r.syncedBrandKitId } : {}),
      syncedResourceIds: Array.isArray(r.syncedResourceIdsJson)
        ? (r.syncedResourceIdsJson as string[])
        : [],
      itemCount: Number(r.itemCount || 0),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
  }
  const store = await readLocalResourcesStore();
  return store.subscriptions.filter((s) => (s.workspaceId || DEFAULT_WORKSPACE_ID) === ws);
}

export async function upsertWorkspaceResourceSubscription(
  record: WorkspaceResourceSubscriptionRecord
): Promise<WorkspaceResourceSubscriptionRecord> {
  const ws = (record.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const now = new Date();
  const normalized: WorkspaceResourceSubscriptionRecord = {
    ...record,
    workspaceId: ws,
    updatedAt: record.updatedAt || now.toISOString(),
    createdAt: record.createdAt || now.toISOString(),
  };

  const pgDb = getPgDb();
  if (pgDb) {
    await pgDb
      .insert(schema.workspaceResourceSubscriptions)
      .values({
        id: normalized.id,
        workspaceId: ws,
        name: normalized.name,
        url: normalized.url,
        autoSync: normalized.autoSync,
        status: normalized.status,
        lastSyncedAt: normalized.lastSyncedAt ? new Date(normalized.lastSyncedAt) : null,
        lastError: normalized.lastError ?? null,
        syncedBrandKitId: normalized.syncedBrandKitId ?? null,
        syncedResourceIdsJson: normalized.syncedResourceIds,
        itemCount: normalized.itemCount,
        createdAt: new Date(normalized.createdAt),
        updatedAt: new Date(normalized.updatedAt),
      })
      .onConflictDoUpdate({
        target: schema.workspaceResourceSubscriptions.id,
        set: {
          name: normalized.name,
          url: normalized.url,
          autoSync: normalized.autoSync,
          status: normalized.status,
          lastSyncedAt: normalized.lastSyncedAt ? new Date(normalized.lastSyncedAt) : null,
          lastError: normalized.lastError ?? null,
          syncedBrandKitId: normalized.syncedBrandKitId ?? null,
          syncedResourceIdsJson: normalized.syncedResourceIds,
          itemCount: normalized.itemCount,
          updatedAt: new Date(normalized.updatedAt),
        },
        where: eq(schema.workspaceResourceSubscriptions.workspaceId, ws),
      });
    return normalized;
  }

  await withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    const idx = store.subscriptions.findIndex(
      (s) => s.id === normalized.id && (s.workspaceId || DEFAULT_WORKSPACE_ID) === ws
    );
    if (idx >= 0) store.subscriptions[idx] = normalized;
    else store.subscriptions.unshift(normalized);
    await writeLocalResourcesStore(store);
  });
  return normalized;
}

export async function deleteWorkspaceResourceSubscription(
  subId: string,
  workspaceId?: string
): Promise<boolean> {
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const pgDb = getPgDb();
  if (pgDb) {
    const del = await pgDb
      .delete(schema.workspaceResourceSubscriptions)
      .where(
        and(
          eq(schema.workspaceResourceSubscriptions.id, subId),
          eq(schema.workspaceResourceSubscriptions.workspaceId, ws)
        )
      )
      .returning({ id: schema.workspaceResourceSubscriptions.id });
    return del.length > 0;
  }
  return withResourcesLock(async () => {
    const store = await readLocalResourcesStore();
    const before = store.subscriptions.length;
    store.subscriptions = store.subscriptions.filter(
      (s) => !(s.id === subId && (s.workspaceId || DEFAULT_WORKSPACE_ID) === ws)
    );
    if (store.subscriptions.length === before) return false;
    await writeLocalResourcesStore(store);
    return true;
  });
}

export async function deleteResourcesByWorkspace(workspaceId: string): Promise<number> {
  const ws = (workspaceId || '').trim();
  if (!ws) return 0;

  const existing = await listRawWorkspaceResourcesInternal(ws);
  const shasToRelease = existing.flatMap(collectAllResourceSha256s);

  const pgDb = getPgDb();
  if (pgDb) {
    await Promise.all([
      pgDb.delete(schema.workspaceResources).where(eq(schema.workspaceResources.workspaceId, ws)),
      pgDb.delete(schema.workspaceBrandKits).where(eq(schema.workspaceBrandKits.workspaceId, ws)),
      pgDb
        .delete(schema.workspaceResourceFeeds)
        .where(eq(schema.workspaceResourceFeeds.workspaceId, ws)),
      pgDb
        .delete(schema.workspaceResourceSubscriptions)
        .where(eq(schema.workspaceResourceSubscriptions.workspaceId, ws)),
    ]);
  } else {
    await withResourcesLock(async () => {
      const store = await readLocalResourcesStore();
      store.resources = store.resources.filter(
        (r) => (r.workspaceId || DEFAULT_WORKSPACE_ID) !== ws
      );
      store.brandKits = store.brandKits.filter(
        (k) => (k.workspaceId || DEFAULT_WORKSPACE_ID) !== ws
      );
      store.feeds = store.feeds.filter((f) => (f.workspaceId || DEFAULT_WORKSPACE_ID) !== ws);
      store.subscriptions = store.subscriptions.filter(
        (s) => (s.workspaceId || DEFAULT_WORKSPACE_ID) !== ws
      );
      await writeLocalResourcesStore(store);
    });
  }

  if (shasToRelease.length > 0) {
    await releaseCasBlobs(shasToRelease);
  }
  return existing.length;
}

export interface RestoreArchivedResourceBundleOptions {
  workspaceId?: string;
  targetProjectId: string;
  bundle: HiDesignEmbeddedResourceBundle;
  canWriteDesignSystem: boolean;
  targetDesignSystemSlug?: string;
  archivedDesignSystemSlug?: string;
  actor?: ResourceActorContext;
}

export interface RestoreArchivedResourceBundleResult {
  uriRewriteMap: Record<string, string>;
  iconPackSlugRewriteMap: Record<string, string>;
  shaRewriteMap: Record<string, string>;
  restoredBrandKitId?: string;
  downgradedBrandKitUris?: string[];
  restoredResourceCount: number;
  reusedResourceCount: number;
}

function escapeReForUri(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rewriteResourceUrisInText(
  text: string,
  uriRewriteMap: Record<string, string>,
  iconPackSlugRewriteMap: Record<string, string>
): string {
  if (!text) return text;
  let out = text;
  const entries = Object.entries(uriRewriteMap).sort((a, b) => b[0].length - a[0].length);
  for (const [oldUri, newUri] of entries) {
    if (oldUri !== newUri && out.includes(oldUri)) {
      out = out.split(oldUri).join(newUri);
    }
  }
  for (const [oldPackSlug, newPackSlug] of Object.entries(iconPackSlugRewriteMap)) {
    if (oldPackSlug === newPackSlug) continue;
    const prefixRe = new RegExp(`res://icon/${escapeReForUri(oldPackSlug)}/`, 'gi');
    out = out.replace(prefixRe, `res://icon/${newPackSlug}/`);
  }
  return out;
}

function rewriteSingleResourceUri(
  uri: string,
  uriRewriteMap: Record<string, string>,
  iconPackSlugRewriteMap: Record<string, string>
): string {
  const trimmed = (uri || '').trim();
  if (!trimmed) return trimmed;
  if (uriRewriteMap[trimmed]) return uriRewriteMap[trimmed]!;
  const lower = trimmed.toLowerCase();
  const ciHit = Object.entries(uriRewriteMap).find(([k]) => k.toLowerCase() === lower);
  if (ciHit) return ciHit[1];
  for (const [oldPackSlug, newPackSlug] of Object.entries(iconPackSlugRewriteMap)) {
    const prefix = `res://icon/${oldPackSlug}/`;
    if (lower.startsWith(prefix.toLowerCase())) {
      return `res://icon/${newPackSlug}/${trimmed.slice(prefix.length)}`;
    }
  }
  return trimmed;
}

/**
 * Restores a `.hidesign.json` minimal-closure `resourceBundle` (CAS binary blobs, 15-kind resources,
 * and optional Brand Kit) into `workspaceId`:
 * - Automatically deduplicates by `sha256` (+ `darkVariantSha256` & font family) against existing L2 shared resources;
 * - Resolves same-`kind+slug` but different-content collisions by disambiguating the imported slug and returning `uriRewriteMap`;
 * - Falls back to project-private `projectId = targetProjectId` scope when `!canWriteDesignSystem` (or when originally `projectScoped`).
 */
export async function restoreArchivedResourceBundle(
  opts: RestoreArchivedResourceBundleOptions
): Promise<RestoreArchivedResourceBundleResult> {
  const ws = (opts.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const targetProjectId = opts.targetProjectId.trim();
  const uriRewriteMap: Record<string, string> = {};
  const iconPackSlugRewriteMap: Record<string, string> = {};
  const shaRewriteMap: Record<string, string> = {};
  let restoredResourceCount = 0;
  let reusedResourceCount = 0;

  if (!opts.bundle || typeof opts.bundle !== 'object') {
    return {
      uriRewriteMap,
      iconPackSlugRewriteMap,
      shaRewriteMap,
      restoredResourceCount: 0,
      reusedResourceCount: 0,
    };
  }

  // 1. Decode & cryptographically verify every embedded CAS blob against its claimed SHA-256
  const verifiedBlobsBySha = new Map<string, { buffer: Buffer; mimeType: string }>();
  for (const rawBlob of opts.bundle.blobs || []) {
    if (!rawBlob || typeof rawBlob !== 'object') continue;
    const claimedSha = String(rawBlob.sha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(claimedSha) || typeof rawBlob.base64 !== 'string') continue;
    const buf = Buffer.from(rawBlob.base64.replace(/\s+/g, ''), 'base64');
    if (buf.length === 0 || buf.length > MAX_WORKSPACE_RESOURCE_BYTES) continue;
    if (computeSha256Hex(buf) !== claimedSha) continue;
    verifiedBlobsBySha.set(claimedSha, {
      buffer: buf,
      mimeType: String(rawBlob.mimeType || 'application/octet-stream').trim(),
    });
  }

  await ensureLegacyBrandAssetsMigrated(ws);
  const existingAll = await listRawWorkspaceResourcesInternal(ws);
  const existingShared: WorkspaceResourceRecord[] = existingAll.filter((r) => !r.projectId);
  const usedSharedUris = new Set(existingShared.map((r) => r.uri.toLowerCase()));
  const usedProjectUris = new Set(
    existingAll
      .filter((r) => r.projectId === targetProjectId)
      .map((r) => r.uri.toLowerCase())
  );
  let totalWorkspaceCount = existingAll.length;

  const rawResources = Array.isArray(opts.bundle.resources) ? opts.bundle.resources : [];
  const compositeKinds = new Set<WorkspaceResourceKind>(['dataset', 'component', 'template']);
  const leafResources = rawResources.filter((r) => r && !compositeKinds.has(r.kind));
  const compositeResources = rawResources.filter((r) => r && compositeKinds.has(r.kind));

  // Topologically sort composite resources bottom-up (dependencies before dependents) so multi-hop
  // `template -> component -> dataset` slug collisions and deduplications rewrite transitively even
  // when exported in BFS parent-before-child order.
  const compositeIdxByUri = new Map<string, number>();
  compositeResources.forEach((c, idx) => {
    if (c.uri) compositeIdxByUri.set(c.uri.trim().toLowerCase(), idx);
    if (c.id) compositeIdxByUri.set(`res://${c.kind}/${c.id}`.toLowerCase(), idx);
  });
  const compositeDeps: Array<Set<number>> = compositeResources.map((c, idx) => {
    const deps = new Set<number>();
    const sha = String(c.sha256 || '').trim().toLowerCase();
    const blob = verifiedBlobsBySha.get(sha);
    if (blob) {
      for (const refUri of extractReferencedResourceUris(blob.buffer.toString('utf8'))) {
        const depIdx = compositeIdxByUri.get(refUri.toLowerCase());
        if (depIdx !== undefined && depIdx !== idx) {
          deps.add(depIdx);
        }
      }
    }
    return deps;
  });

  const peeledSet = new Set<number>();
  const acyclicCompositeIndices: number[] = [];
  while (peeledSet.size < compositeResources.length) {
    let progressed = false;
    for (let i = 0; i < compositeResources.length; i += 1) {
      if (peeledSet.has(i)) continue;
      let hasUnresolvedDep = false;
      for (const dep of compositeDeps[i]!) {
        if (!peeledSet.has(dep)) {
          hasUnresolvedDep = true;
          break;
        }
      }
      if (!hasUnresolvedDep) {
        peeledSet.add(i);
        acyclicCompositeIndices.push(i);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  const cyclicCompositeIndices: number[] = [];
  for (let i = 0; i < compositeResources.length; i += 1) {
    if (!peeledSet.has(i)) cyclicCompositeIndices.push(i);
  }

  const prePlannedTargetByResource = new WeakMap<
    HiDesignEmbeddedResourceBundle['resources'][number],
    { slug: string; uri: string; scopedProjectId: string | null }
  >();

  const allocateResourceUri = (
    archRes: HiDesignEmbeddedResourceBundle['resources'][number],
    scopedProjectId: string | null
  ): { slug: string; uri: string } => {
    const cleanName =
      String(archRes.name || '')
        .replace(/[\0-\x1f\x7f]+/g, ' ')
        .trim()
        .slice(0, 96) || `Resource ${archRes.kind}`;
    const baseSlug = toResourceSlugBase(archRes.slug || cleanName, archRes.kind);
    let slug = baseSlug;
    let uri = buildCanonicalResourceUri(archRes.kind, slug);
    while (
      usedSharedUris.has(uri.toLowerCase()) ||
      (scopedProjectId ? usedProjectUris.has(uri.toLowerCase()) : false)
    ) {
      slug = `${baseSlug.slice(0, 34).replace(/-+$/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
      uri = buildCanonicalResourceUri(archRes.kind, slug);
    }
    if (scopedProjectId) {
      usedProjectUris.add(uri.toLowerCase());
    } else {
      usedSharedUris.add(uri.toLowerCase());
    }
    return { slug, uri };
  };

  const processSingleArchivedResource = async (
    archRes: HiDesignEmbeddedResourceBundle['resources'][number]
  ) => {
    if (!archRes || !isWorkspaceResourceKind(archRes.kind)) return;
    const origSha = String(archRes.sha256 || '').trim().toLowerCase();
    const primaryBlob = verifiedBlobsBySha.get(origSha);
    if (!primaryBlob) return;

    let workingBuffer = primaryBlob.buffer;
    if (
      compositeKinds.has(archRes.kind) &&
      (Object.keys(uriRewriteMap).length > 0 || Object.keys(iconPackSlugRewriteMap).length > 0)
    ) {
      const origText = workingBuffer.toString('utf8');
      const nextText = rewriteResourceUrisInText(
        origText,
        uriRewriteMap,
        iconPackSlugRewriteMap
      );
      if (nextText !== origText) {
        workingBuffer = Buffer.from(nextText, 'utf8');
      }
    }

    const rawMeta = archRes.metaJson as Partial<WorkspaceResourceMeta> | undefined;
    const fontFamily =
      rawMeta && rawMeta.kind === 'font' && typeof rawMeta.fontFamily === 'string'
        ? rawMeta.fontFamily
        : undefined;
    const fontWeight =
      rawMeta && rawMeta.kind === 'font' && typeof rawMeta.fontWeight === 'string'
        ? rawMeta.fontWeight
        : undefined;
    const fontStyle =
      rawMeta &&
      rawMeta.kind === 'font' &&
      (rawMeta.fontStyle === 'normal' || rawMeta.fontStyle === 'italic')
        ? rawMeta.fontStyle
        : undefined;
    const spriteConfig =
      rawMeta && rawMeta.kind === 'spritesheet'
        ? {
            frameWidth: rawMeta.frameWidth,
            frameHeight: rawMeta.frameHeight,
            fps: rawMeta.fps,
            animations: rawMeta.animations,
          }
        : undefined;
    const audioConfig =
      rawMeta && rawMeta.kind === 'audio'
        ? {
            triggerTags: rawMeta.triggerTags,
            seamlessLoop: rawMeta.seamlessLoop,
          }
        : undefined;

    let parsed: ReturnType<typeof parseAndValidateResourcePayload>;
    try {
      parsed = parseAndValidateResourcePayload({
        kind: archRes.kind,
        name: archRes.name || archRes.slug || archRes.kind,
        buffer: workingBuffer,
        mimeTypeHint: archRes.mimeType || primaryBlob.mimeType,
        fontFamily,
        fontWeight,
        fontStyle,
        autoCompressFontToWoff: false,
        spriteConfig,
        audioConfig,
      });
    } catch {
      return;
    }

    const finalPrimarySha = computeSha256Hex(parsed.buffer);
    if (finalPrimarySha !== origSha) {
      shaRewriteMap[origSha] = finalPrimarySha;
    }

    let validatedDark:
      | {
          buffer: Buffer;
          mimeType: string;
          sha256: string;
          inlinePreviewText?: string;
        }
      | undefined;
    if (archRes.darkVariantSha256) {
      const darkBlob = verifiedBlobsBySha.get(archRes.darkVariantSha256.trim().toLowerCase());
      if (darkBlob) {
        try {
          const darkHead = darkBlob.buffer.subarray(0, 512).toString('utf8');
          if (/<svg\b/i.test(darkHead)) {
            const darkSvg = parseVectorSvgResource(darkBlob.buffer.toString('utf8'));
            const darkBuf = Buffer.from(darkSvg.sanitizedSvg, 'utf8');
            validatedDark = {
              buffer: darkBuf,
              mimeType: 'image/svg+xml',
              sha256: computeSha256Hex(darkBuf),
              ...(darkBuf.length <= 24 * 1024 ? { inlinePreviewText: darkSvg.sanitizedSvg } : {}),
            };
          } else {
            const raster = parseRasterImageDimensionsAndMeta(darkBlob.buffer);
            validatedDark = {
              buffer: darkBlob.buffer,
              mimeType: raster.mimeType,
              sha256: computeSha256Hex(darkBlob.buffer),
            };
          }
        } catch {
          validatedDark = undefined;
        }
      }
    }

    // Check SHA-256 deduplication against existing L2 shared resources in target workspace
    const dedupCandidates = existingShared.filter((r) => {
      if (r.deprecated || r.kind !== archRes.kind) return false;
      if (r.sha256 !== finalPrimarySha) return false;
      if ((r.darkVariantSha256 || '') !== (validatedDark?.sha256 || '')) return false;
      if (r.kind === 'font' && r.metaJson.kind === 'font' && parsed.metaJson.kind === 'font') {
        if (
          r.metaJson.fontFamily.trim().toLowerCase() !==
          parsed.metaJson.fontFamily.trim().toLowerCase()
        ) {
          return false;
        }
        if (
          (r.metaJson.fontWeight || '').trim() !== (parsed.metaJson.fontWeight || '').trim() ||
          (r.metaJson.fontStyle || 'normal') !== (parsed.metaJson.fontStyle || 'normal')
        ) {
          return false;
        }
      }
      return true;
    });
    let matchedShared: WorkspaceResourceRecord | undefined =
      dedupCandidates.find(
        (r) => r.slug.toLowerCase() === String(archRes.slug || '').trim().toLowerCase()
      ) || dedupCandidates[0];

    // If matchedShared lacks historical blobs required by archived version locks and the caller
    // cannot mutate L2 shared resources (`!canWriteDesignSystem` or `officialLocked`), fall back
    // to a project-scoped L1 resource instead of mutating L2 without RBAC permission.
    if (matchedShared && Array.isArray(archRes.history) && archRes.history.length > 0) {
      const existingShas = new Set<string>([
        matchedShared.sha256.toLowerCase(),
        ...(matchedShared.history || []).map((h) => h.sha256.toLowerCase()),
      ]);
      const hasMissingValidHistory = archRes.history.some((h) => {
        if (!h || typeof h !== 'object') return false;
        const hSha = String(h.sha256 || '').trim().toLowerCase();
        return Boolean(hSha && !existingShas.has(hSha) && verifiedBlobsBySha.has(hSha));
      });
      if (hasMissingValidHistory && (!opts.canWriteDesignSystem || matchedShared.officialLocked)) {
        matchedShared = undefined;
      }
    }

    // Prepare any valid historical CAS blobs referenced by historical version locks
    const prepareValidHistoryEntries = async (
      excludeShas: Set<string>
    ): Promise<WorkspaceResourceHistoryEntry[]> => {
      const restoredHist: WorkspaceResourceHistoryEntry[] = [];
      for (const h of archRes.history || []) {
        if (!h || typeof h !== 'object') continue;
        const hSha = String(h.sha256 || '').trim().toLowerCase();
        if (!hSha) continue;
        const hBlob = verifiedBlobsBySha.get(hSha);
        if (!hBlob) continue;
        let histBuf = hBlob.buffer;
        if (
          compositeKinds.has(archRes.kind) &&
          (Object.keys(uriRewriteMap).length > 0 || Object.keys(iconPackSlugRewriteMap).length > 0)
        ) {
          const origHistText = histBuf.toString('utf8');
          const nextHistText = rewriteResourceUrisInText(
            origHistText,
            uriRewriteMap,
            iconPackSlugRewriteMap
          );
          if (nextHistText !== origHistText) {
            histBuf = Buffer.from(nextHistText, 'utf8');
          }
        }
        const candidateHistSha = computeSha256Hex(histBuf);
        if (excludeShas.has(candidateHistSha)) {
          if (candidateHistSha !== hSha) shaRewriteMap[hSha] = candidateHistSha;
          continue;
        }
        const hCas = await putCasBlob(histBuf, h.mimeType || hBlob.mimeType);
        if (hCas.sha256 !== hSha) {
          shaRewriteMap[hSha] = hCas.sha256;
        }
        let hDarkSha: string | undefined;
        let hDarkMime: string | undefined;
        let hDarkSize: number | undefined;
        if (h.darkVariantSha256) {
          const hdBlob = verifiedBlobsBySha.get(h.darkVariantSha256.trim().toLowerCase());
          if (hdBlob) {
            const hdCas = await putCasBlob(
              hdBlob.buffer,
              h.darkVariantMimeType || hdBlob.mimeType
            );
            hDarkSha = hdCas.sha256;
            hDarkMime = h.darkVariantMimeType || hdBlob.mimeType;
            hDarkSize = hdCas.byteSize;
          }
        }
        excludeShas.add(hCas.sha256);
        restoredHist.push({
          version: Math.max(1, Number(h.version || restoredHist.length + 1)),
          sha256: hCas.sha256,
          mimeType: h.mimeType || hBlob.mimeType,
          byteSize: hCas.byteSize,
          ...(hDarkSha ? { darkVariantSha256: hDarkSha } : {}),
          ...(hDarkMime ? { darkVariantMimeType: hDarkMime } : {}),
          ...(hDarkSize !== undefined ? { darkVariantByteSize: hDarkSize } : {}),
          updatedAt:
            typeof h.updatedAt === 'string' && Number.isFinite(Date.parse(h.updatedAt))
              ? h.updatedAt
              : new Date().toISOString(),
        });
      }
      return restoredHist;
    };

    if (matchedShared) {
      reusedResourceCount += 1;
      if (archRes.uri && matchedShared.uri !== archRes.uri) {
        uriRewriteMap[archRes.uri] = matchedShared.uri;
        if (archRes.kind === 'icon-pack' && archRes.slug && matchedShared.slug !== archRes.slug) {
          iconPackSlugRewriteMap[archRes.slug] = matchedShared.slug;
        }
      }
      if (archRes.id) {
        const idAlias = `res://${archRes.kind}/${archRes.id}`;
        if (idAlias !== matchedShared.uri) {
          uriRewriteMap[idAlias] = matchedShared.uri;
        }
      }
      // Backfill any missing historical blobs onto matchedShared.history when authorized
      if (
        opts.canWriteDesignSystem &&
        !matchedShared.officialLocked &&
        Array.isArray(archRes.history) &&
        archRes.history.length > 0
      ) {
        const existingHistShas = new Set<string>([
          matchedShared.sha256,
          ...(matchedShared.history || []).map((h) => h.sha256),
        ]);
        const appendedHist = await prepareValidHistoryEntries(existingHistShas);
        if (appendedHist.length > 0) {
          const updatedHistory = [...(matchedShared.history || []), ...appendedHist];
          matchedShared.history = updatedHistory;
          const pgDb = getPgDb();
          if (pgDb) {
            await pgDb
              .update(schema.workspaceResources)
              .set({ historyJson: updatedHistory })
              .where(
                and(
                  eq(schema.workspaceResources.id, matchedShared.id),
                  eq(schema.workspaceResources.workspaceId, ws)
                )
              );
          } else {
            await withResourcesLock(async () => {
              const store = await readLocalResourcesStore();
              const target = store.resources.find(
                (r) => r.id === matchedShared.id && (r.workspaceId || DEFAULT_WORKSPACE_ID) === ws
              );
              if (target) {
                target.history = updatedHistory;
                await writeLocalResourcesStore(store);
              }
            });
          }
        }
      }
      return;
    }

    if (totalWorkspaceCount >= MAX_RESOURCES_PER_WORKSPACE) {
      return;
    }

    const prePlanned = prePlannedTargetByResource.get(archRes);
    const scopedProjectId =
      prePlanned !== undefined
        ? prePlanned.scopedProjectId
        : !opts.canWriteDesignSystem || archRes.projectScoped
          ? targetProjectId
          : null;

    const primaryCas = await putCasBlob(parsed.buffer, parsed.mimeType);
    let darkCas: { sha256: string; byteSize: number } | undefined;
    if (validatedDark) {
      darkCas = await putCasBlob(validatedDark.buffer, validatedDark.mimeType);
    }
    const finalMeta: WorkspaceResourceMeta =
      darkCas && parsed.metaJson.kind === 'vector'
        ? { ...parsed.metaJson, hasDarkVariant: true }
        : parsed.metaJson;

    const restoredHistory = await prepareValidHistoryEntries(new Set([primaryCas.sha256]));

    const cleanName =
      String(archRes.name || '')
        .replace(/[\0-\x1f\x7f]+/g, ' ')
        .trim()
        .slice(0, 96) || `Resource ${archRes.kind}`;
    const { slug, uri } = prePlanned
      ? { slug: prePlanned.slug, uri: prePlanned.uri }
      : allocateResourceUri(archRes, scopedProjectId);

    const now = new Date();
    const nowIso = now.toISOString();
    const id = `res-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const posterDataUrl =
      typeof archRes.posterDataUrl === 'string' && archRes.posterDataUrl.startsWith('data:image/')
        ? archRes.posterDataUrl.slice(0, 128 * 1024)
        : undefined;
    const version = Math.max(
      1,
      Number(archRes.version || 1),
      restoredHistory.length > 0 ? restoredHistory.length + 1 : 1
    );

    const record: WorkspaceResourceRecord = {
      id,
      workspaceId: ws,
      ...(scopedProjectId ? { projectId: scopedProjectId } : {}),
      kind: archRes.kind,
      name: cleanName,
      slug,
      uri,
      mimeType: parsed.mimeType,
      byteSize: primaryCas.byteSize,
      sha256: primaryCas.sha256,
      ...(darkCas && validatedDark
        ? {
            darkVariantSha256: darkCas.sha256,
            darkVariantMimeType: validatedDark.mimeType,
            darkVariantByteSize: darkCas.byteSize,
            ...(validatedDark.inlinePreviewText
              ? { darkInlinePreviewText: validatedDark.inlinePreviewText }
              : {}),
          }
        : {}),
      ...(posterDataUrl ? { posterDataUrl } : {}),
      ...(parsed.inlinePreviewText ? { inlinePreviewText: parsed.inlinePreviewText } : {}),
      officialLocked: false,
      deprecated: false,
      licenseType: normalizeResourceLicenseType(archRes.licenseType),
      ...(typeof archRes.licenseNote === 'string' && archRes.licenseNote.trim()
        ? { licenseNote: archRes.licenseNote.trim().slice(0, 240) }
        : {}),
      version,
      ...(restoredHistory.length > 0 ? { history: restoredHistory } : {}),
      metaJson: finalMeta,
      ...(opts.actor?.userId ? { createdByUserId: opts.actor.userId } : {}),
      ...(opts.actor?.userName ? { createdByName: opts.actor.userName } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const pgDb = getPgDb();
    if (pgDb) {
      await pgDb.insert(schema.workspaceResources).values({
        id: record.id,
        workspaceId: record.workspaceId,
        projectId: scopedProjectId,
        kind: record.kind,
        name: record.name,
        slug: record.slug,
        uri: record.uri,
        mimeType: record.mimeType,
        byteSize: record.byteSize,
        sha256: record.sha256,
        darkVariantSha256: record.darkVariantSha256 ?? null,
        darkVariantMimeType: record.darkVariantMimeType ?? null,
        darkVariantByteSize: record.darkVariantByteSize ?? null,
        posterDataUrl: record.posterDataUrl ?? null,
        inlinePreviewText: record.inlinePreviewText ?? null,
        darkInlinePreviewText: record.darkInlinePreviewText ?? null,
        officialLocked: false,
        deprecated: false,
        licenseType: record.licenseType,
        licenseNote: record.licenseNote ?? null,
        sourceFeedId: null,
        version: record.version,
        historyJson: restoredHistory,
        metaJson: record.metaJson,
        createdByUserId: record.createdByUserId ?? null,
        createdByName: record.createdByName ?? null,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      await withResourcesLock(async () => {
        const store = await readLocalResourcesStore();
        store.resources.unshift(record);
        await writeLocalResourcesStore(store);
      });
    }

    totalWorkspaceCount += 1;
    restoredResourceCount += 1;
    if (!scopedProjectId) {
      existingShared.push(record);
    }

    if (archRes.uri && record.uri !== archRes.uri) {
      uriRewriteMap[archRes.uri] = record.uri;
      if (archRes.kind === 'icon-pack' && archRes.slug && record.slug !== archRes.slug) {
        iconPackSlugRewriteMap[archRes.slug] = record.slug;
      }
    }
    if (archRes.id) {
      const idAlias = `res://${archRes.kind}/${archRes.id}`;
      if (idAlias !== record.uri) {
        uriRewriteMap[idAlias] = record.uri;
      }
    }
  };

  for (const leafRes of leafResources) {
    await processSingleArchivedResource(leafRes);
  }
  for (const compIdx of acyclicCompositeIndices) {
    await processSingleArchivedResource(compositeResources[compIdx]!);
  }
  if (cyclicCompositeIndices.length > 0) {
    for (const cycIdx of cyclicCompositeIndices) {
      const cycRes = compositeResources[cycIdx]!;
      const origSha = String(cycRes.sha256 || '').trim().toLowerCase();
      const blob = verifiedBlobsBySha.get(origSha);
      if (!blob) continue;
      const origText = blob.buffer.toString('utf8');
      const afterPriorRewrites = rewriteResourceUrisInText(
        origText,
        uriRewriteMap,
        iconPackSlugRewriteMap
      );
      const exactExisting =
        afterPriorRewrites === origText
          ? existingShared.find(
              (r) => !r.deprecated && r.kind === cycRes.kind && r.sha256 === origSha
            )
          : undefined;
      if (exactExisting) {
        if (cycRes.uri && exactExisting.uri !== cycRes.uri) {
          uriRewriteMap[cycRes.uri] = exactExisting.uri;
        }
        continue;
      }
      const scopedProjectId =
        !opts.canWriteDesignSystem || cycRes.projectScoped ? targetProjectId : null;
      const allocated = allocateResourceUri(cycRes, scopedProjectId);
      prePlannedTargetByResource.set(cycRes, {
        ...allocated,
        scopedProjectId,
      });
      if (cycRes.uri && allocated.uri !== cycRes.uri) {
        uriRewriteMap[cycRes.uri] = allocated.uri;
      }
      if (cycRes.id) {
        const idAlias = `res://${cycRes.kind}/${cycRes.id}`;
        if (idAlias !== allocated.uri) {
          uriRewriteMap[idAlias] = allocated.uri;
        }
      }
    }
    for (const cycIdx of cyclicCompositeIndices) {
      await processSingleArchivedResource(compositeResources[cycIdx]!);
    }
  }

  // 3. Restore or deduplicate Brand Kit
  let restoredBrandKitId: string | undefined;
  let downgradedBrandKitUris: string[] | undefined;

  if (opts.bundle.brandKit && typeof opts.bundle.brandKit === 'object') {
    const rawKit = opts.bundle.brandKit;
    const mappedKitUris = Array.from(
      new Set(
        (rawKit.resourceUris || [])
          .map((u) => rewriteSingleResourceUri(u, uriRewriteMap, iconPackSlugRewriteMap))
          .filter(Boolean)
      )
    );
    const rawKitDs =
      typeof rawKit.designSystemSlug === 'string' && rawKit.designSystemSlug.trim()
        ? rawKit.designSystemSlug.trim()
        : undefined;
    const kitDsSlug =
      rawKitDs &&
      opts.archivedDesignSystemSlug &&
      rawKitDs.toLowerCase() === opts.archivedDesignSystemSlug.toLowerCase() &&
      opts.targetDesignSystemSlug
        ? opts.targetDesignSystemSlug
        : rawKitDs;

    const existingKits = await listWorkspaceBrandKits(ws);
    const sortedMappedKey = [...mappedKitUris].sort().join('|');
    const sharedUriSet = new Set(existingShared.map((r) => r.uri));
    const sharedKitUris = mappedKitUris.filter((u) => sharedUriSet.has(u));
    const projectOnlyKitUris = mappedKitUris.filter((u) => !sharedUriSet.has(u));

    const matchedKits =
      projectOnlyKitUris.length === 0
        ? existingKits.filter((k) => {
            if (k.deprecated) return false;
            if ([...k.resourceUris].sort().join('|') !== sortedMappedKey) return false;
            if ((k.designSystemSlug || '') === (kitDsSlug || '')) return true;
            return (
              Boolean(rawKit.name) &&
              k.name.trim().toLowerCase() === String(rawKit.name).trim().toLowerCase()
            );
          })
        : [];
    const matchedKit =
      matchedKits.find(
        (k) => k.slug.toLowerCase() === String(rawKit.slug || '').trim().toLowerCase()
      ) || matchedKits[0];

    if (matchedKit) {
      restoredBrandKitId = matchedKit.id;
    } else if (opts.canWriteDesignSystem && sharedKitUris.length > 0) {
      const createdKit = await upsertWorkspaceBrandKit({
        workspaceId: ws,
        name: rawKit.name || 'Imported Brand Kit',
        slugHint: rawKit.slug || rawKit.name,
        description: rawKit.description || '',
        designSystemSlug: kitDsSlug,
        resourceUris: sharedKitUris,
        tags: rawKit.tags,
        isDefault: false,
        actor: opts.actor,
      });
      restoredBrandKitId = createdKit.id;
      if (projectOnlyKitUris.length > 0) {
        downgradedBrandKitUris = projectOnlyKitUris;
      }
    } else if (mappedKitUris.length > 0) {
      downgradedBrandKitUris = mappedKitUris;
    }
  }

  return {
    uriRewriteMap,
    iconPackSlugRewriteMap,
    shaRewriteMap,
    ...(restoredBrandKitId ? { restoredBrandKitId } : {}),
    ...(downgradedBrandKitUris ? { downgradedBrandKitUris } : {}),
    restoredResourceCount,
    reusedResourceCount,
  };
}
