import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import {
  isLocalCliProvider,
  LOCAL_CLI_DEFAULT_MODEL,
  type AiProviderId,
  type ByokProviderConfig,
  type ByokVaultStatus,
  type SavedModelProfile,
} from '@hidesign/shared';
import { assertEncryptionKeySecurity, decryptSecret, encryptSecret, maskApiKey } from './crypto';
import { getPgDb } from './pgClient';
import * as schema from './schema';
import { resolveDataRoot } from './storage';

export interface StoredModelProfile {
  id: string;
  provider: AiProviderId;
  model: string;
  baseUrl?: string;
  encryptedApiKey: string;
  keyPreview: string;
  visionSupported?: boolean;
  updatedAt: string;
}

export interface StoredVaultEntry {
  workspaceId: string;
  provider: AiProviderId;
  model: string;
  baseUrl?: string;
  encryptedApiKey: string;
  keyPreview: string;
  visionSupported?: boolean;
  updatedAt: string;
  profiles?: StoredModelProfile[];
}

export interface PgVaultRowShape {
  workspaceId: string;
  provider: string;
  model: string;
  baseUrl: string | null;
  encryptedApiKey: string;
  keyPreview: string;
  visionSupported: boolean | null;
  profiles: unknown;
  updatedAt: Date;
}

interface VaultStoreEnvelope {
  version: 1;
  vaults: Record<string, StoredVaultEntry>;
}

const KEYLESS_LOCAL_AUTH_MARKER = 'local-cli:none';
const LOCAL_CLI_KEY_PREVIEW = '本地 CLI 授权';

const VAULT_FILE = () => path.join(resolveDataRoot(), 'vault.json');
const LEGACY_AUTH_FILE = () => path.join(resolveDataRoot(), 'auth.json');

let vaultWriteChain: Promise<unknown> = Promise.resolve();
function withVaultLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = vaultWriteChain.then(fn, fn);
  vaultWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function isKeylessStoredSecret(provider: AiProviderId, encryptedApiKey?: string): boolean {
  return (
    isLocalCliProvider(provider) ||
    !encryptedApiKey ||
    encryptedApiKey === KEYLESS_LOCAL_AUTH_MARKER
  );
}

function makeModelProfileId(provider: AiProviderId, model: string): string {
  return `${provider}::${model.trim()}`;
}

export function getNormalizedStoredProfiles(entry: StoredVaultEntry): StoredModelProfile[] {
  const activeId = makeModelProfileId(entry.provider, entry.model);
  const baseList: StoredModelProfile[] = Array.isArray(entry.profiles)
    ? entry.profiles.filter(
        (p) =>
          p &&
          typeof p.provider === 'string' &&
          typeof p.model === 'string' &&
          p.model.trim().length > 0 &&
          (isLocalCliProvider(p.provider) ||
            (typeof p.encryptedApiKey === 'string' && p.encryptedApiKey.length > 0))
      )
    : [];

  const activeIsLocal = isLocalCliProvider(entry.provider);
  const activeProfile: StoredModelProfile = {
    id: activeId,
    provider: entry.provider,
    model: entry.model.trim(),
    baseUrl: activeIsLocal ? undefined : entry.baseUrl,
    encryptedApiKey: activeIsLocal ? KEYLESS_LOCAL_AUTH_MARKER : entry.encryptedApiKey,
    keyPreview: activeIsLocal ? LOCAL_CLI_KEY_PREVIEW : entry.keyPreview,
    visionSupported: entry.visionSupported,
    updatedAt: entry.updatedAt,
  };

  const dedup = new Map<string, StoredModelProfile>();
  for (const p of baseList) {
    const id = makeModelProfileId(p.provider, p.model);
    const local = isLocalCliProvider(p.provider);
    dedup.set(id, {
      ...p,
      id,
      model: p.model.trim(),
      baseUrl: local ? undefined : p.baseUrl,
      encryptedApiKey: local ? KEYLESS_LOCAL_AUTH_MARKER : p.encryptedApiKey,
      keyPreview: local ? LOCAL_CLI_KEY_PREVIEW : p.keyPreview,
    });
  }
  dedup.set(activeId, activeProfile);

  return Array.from(dedup.values()).sort((a, b) => {
    if (a.id === activeId) return -1;
    if (b.id === activeId) return 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

function toPublicSavedModel(p: StoredModelProfile): SavedModelProfile {
  return {
    id: p.id,
    provider: p.provider,
    model: p.model,
    baseUrl: p.baseUrl,
    keyPreview: p.keyPreview,
    visionOverride: p.visionSupported,
    visionSupported: p.visionSupported,
    updatedAt: p.updatedAt,
  };
}

export function buildVaultStatusFromEntry(entry: StoredVaultEntry): ByokVaultStatus {
  const profiles = getNormalizedStoredProfiles(entry);
  const activeModelId = makeModelProfileId(entry.provider, entry.model);
  return {
    configured: true,
    provider: entry.provider,
    model: entry.model,
    baseUrl: entry.baseUrl,
    keyPreview: entry.keyPreview,
    visionOverride: entry.visionSupported,
    visionSupported: entry.visionSupported,
    updatedAt: entry.updatedAt,
    activeModelId,
    savedModels: profiles.map(toPublicSavedModel),
  };
}

/**
 * Converts a PostgreSQL `workspace_vault_secrets` row (including optional `profiles` JSONB column)
 * into the unified `StoredVaultEntry` shape so PG achieves 100% multi-model parity with local vaults.
 */
export function pgRowToStoredVaultEntry(row: PgVaultRowShape): StoredVaultEntry {
  const updatedAt =
    row.updatedAt instanceof Date
      ? row.updatedAt.toISOString()
      : new Date(row.updatedAt || Date.now()).toISOString();
  const rawProfiles = Array.isArray(row.profiles)
    ? (row.profiles as StoredModelProfile[])
    : undefined;
  return {
    workspaceId: row.workspaceId,
    provider: row.provider as AiProviderId,
    model: row.model,
    baseUrl: row.baseUrl || undefined,
    encryptedApiKey: row.encryptedApiKey,
    keyPreview: row.keyPreview,
    visionSupported: typeof row.visionSupported === 'boolean' ? row.visionSupported : undefined,
    updatedAt,
    profiles: rawProfiles,
  };
}

/**
 * Pure multi-model save state transition shared identically by PostgreSQL and local JSON vaults.
 */
export function computeNextVaultEntryOnSave(
  workspaceId: string,
  existing: StoredVaultEntry | undefined,
  cfg: ByokProviderConfig,
  nowIso = new Date().toISOString()
): StoredVaultEntry | null {
  const isLocal = isLocalCliProvider(cfg.provider);
  const key = isLocal ? '' : (cfg.apiKey || '').trim();
  const model = (cfg.model || '').trim() || (isLocal ? LOCAL_CLI_DEFAULT_MODEL : '');
  if (!model) {
    throw new Error('请填写模型名称');
  }
  const visionOverride =
    typeof cfg.visionSupported === 'boolean' ? cfg.visionSupported : undefined;
  const existingProfiles = existing ? getNormalizedStoredProfiles(existing) : [];
  const targetId = makeModelProfileId(cfg.provider, model);
  const baseUrl = isLocal ? undefined : cfg.baseUrl?.trim() || undefined;

  let encryptedApiKey: string;
  let keyPreview: string;

  if (isLocal) {
    encryptedApiKey = KEYLESS_LOCAL_AUTH_MARKER;
    keyPreview = LOCAL_CLI_KEY_PREVIEW;
  } else {
    assertEncryptionKeySecurity();
    const existingCloudProfiles = existingProfiles.filter(
      (p) => !isKeylessStoredSecret(p.provider, p.encryptedApiKey)
    );
    const matchedProfile = existingCloudProfiles.find((p) => p.id === targetId);
    const sameProviderProfile = existingCloudProfiles.find((p) => p.provider === cfg.provider);
    const fallbackCloudEntry =
      existing && !isKeylessStoredSecret(existing.provider, existing.encryptedApiKey)
        ? existing
        : existingCloudProfiles[0];
    const canReuseCrossProviderProxyKey = Boolean(baseUrl && fallbackCloudEntry);
    const fallbackSource =
      matchedProfile ||
      sameProviderProfile ||
      (canReuseCrossProviderProxyKey ? fallbackCloudEntry : undefined);

    if (!key && !fallbackSource) {
      if (existingCloudProfiles.length > 0) {
        throw new Error('切换至新供应商时请填写对应 API Key，或填写自定义 Base URL 复用中转密钥');
      }
      throw new Error('请填写 API Key 后再保存');
    }

    encryptedApiKey = key ? encryptSecret(key) : fallbackSource!.encryptedApiKey;
    keyPreview = key ? maskApiKey(key) : fallbackSource!.keyPreview;
  }

  const nextProfile: StoredModelProfile = {
    id: targetId,
    provider: cfg.provider,
    model,
    baseUrl,
    encryptedApiKey,
    keyPreview,
    visionSupported: visionOverride,
    updatedAt: nowIso,
  };

  const nextProfiles = [nextProfile, ...existingProfiles.filter((p) => p.id !== targetId)];

  return {
    workspaceId,
    provider: cfg.provider,
    model,
    baseUrl,
    encryptedApiKey,
    keyPreview,
    visionSupported: visionOverride,
    updatedAt: nowIso,
    profiles: nextProfiles,
  };
}

export function computeNextVaultEntryOnActivate(
  workspaceId: string,
  existing: StoredVaultEntry | undefined,
  modelId: string,
  nowIso = new Date().toISOString()
): StoredVaultEntry | null {
  if (!existing) return null;
  const profiles = getNormalizedStoredProfiles(existing);
  const target = profiles.find((p) => p.id === modelId);
  if (!target) return null;

  const updatedTarget: StoredModelProfile = { ...target, updatedAt: nowIso };
  return {
    workspaceId,
    provider: updatedTarget.provider,
    model: updatedTarget.model,
    baseUrl: updatedTarget.baseUrl,
    encryptedApiKey: updatedTarget.encryptedApiKey,
    keyPreview: updatedTarget.keyPreview,
    visionSupported: updatedTarget.visionSupported,
    updatedAt: nowIso,
    profiles: [updatedTarget, ...profiles.filter((p) => p.id !== modelId)],
  };
}

export function computeNextVaultEntryOnDeleteModel(
  workspaceId: string,
  existing: StoredVaultEntry | undefined,
  modelId: string,
  nowIso = new Date().toISOString()
): StoredVaultEntry | null {
  if (!existing) return null;
  const profiles = getNormalizedStoredProfiles(existing);
  const remaining = profiles.filter((p) => p.id !== modelId);
  if (remaining.length === 0) return null;

  const activeId = makeModelProfileId(existing.provider, existing.model);
  const nextActive =
    activeId === modelId ? remaining[0] : remaining.find((p) => p.id === activeId) || remaining[0];
  return {
    workspaceId,
    provider: nextActive.provider,
    model: nextActive.model,
    baseUrl: nextActive.baseUrl,
    encryptedApiKey: nextActive.encryptedApiKey,
    keyPreview: nextActive.keyPreview,
    visionSupported: nextActive.visionSupported,
    updatedAt: nowIso,
    profiles: remaining,
  };
}

export function resolveByokConfigFromEntry(
  entry: StoredVaultEntry,
  target?: { provider?: AiProviderId; model?: string }
): ByokProviderConfig | undefined {
  try {
    let source: StoredModelProfile | StoredVaultEntry = entry;
    if (target?.provider) {
      const profiles = getNormalizedStoredProfiles(entry);
      const exact = target.model?.trim()
        ? profiles.find((p) => p.id === makeModelProfileId(target.provider!, target.model!))
        : undefined;
      const sameProvider = profiles.find((p) => p.provider === target.provider);
      if (exact) {
        source = exact;
      } else if (sameProvider) {
        source = sameProvider;
      } else if (!isLocalCliProvider(target.provider) && isLocalCliProvider(source.provider)) {
        // When active profile is a keyless local CLI but caller is testing a new cloud provider
        // (e.g. via a custom relay Base URL), fall back to the most recent saved cloud profile
        // so cross-provider proxy key reuse stays consistent with saveWorkspaceByokSecret.
        const fallbackCloud = profiles.find(
          (p) => !isKeylessStoredSecret(p.provider, p.encryptedApiKey)
        );
        if (fallbackCloud) {
          source = fallbackCloud;
        }
      }
    }
    if (isLocalCliProvider(source.provider)) {
      return {
        provider: source.provider,
        model: source.model || LOCAL_CLI_DEFAULT_MODEL,
        apiKey: '',
        visionSupported: source.visionSupported,
      };
    }
    if (isKeylessStoredSecret(source.provider, source.encryptedApiKey)) {
      return undefined;
    }
    const apiKey = decryptSecret(source.encryptedApiKey);
    return {
      provider: source.provider,
      model: source.model,
      baseUrl: source.baseUrl,
      apiKey,
      visionSupported: source.visionSupported,
    };
  } catch {
    return undefined;
  }
}

function extractVaultMap(raw: unknown): Record<string, StoredVaultEntry> {
  if (!raw || typeof raw !== 'object') return {};
  const candidate = (raw as { vaults?: unknown }).vaults;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return {};
  }
  return candidate as Record<string, StoredVaultEntry>;
}

/**
 * Reads the local encrypted BYOK & local-CLI vault from `vault.json`.
 * When `vault.json` does not yet exist (`ENOENT`), seamlessly falls back to
 * legacy `auth.json`'s `vaults` field without modifying or deleting `auth.json`.
 * Once `vault.json` is written on the next save/switch/delete, `vault.json`
 * becomes authoritative so cleared secrets never resurrect from legacy `auth.json`.
 */
async function readVaultStore(): Promise<VaultStoreEnvelope> {
  const vaultPath = VAULT_FILE();
  try {
    const raw = await fs.readFile(vaultPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<VaultStoreEnvelope>;
    return {
      version: 1,
      vaults: extractVaultMap(parsed),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      return { version: 1, vaults: {} };
    }
  }

  // Seamless backward-compatible fallback read from legacy `.hidesign-data/auth.json`
  try {
    const legacyRaw = await fs.readFile(LEGACY_AUTH_FILE(), 'utf8');
    const parsedLegacy = JSON.parse(legacyRaw) as { vaults?: Record<string, StoredVaultEntry> };
    return {
      version: 1,
      vaults: extractVaultMap(parsedLegacy),
    };
  } catch {
    return { version: 1, vaults: {} };
  }
}

async function writeVaultStore(store: VaultStoreEnvelope): Promise<void> {
  const filePath = VAULT_FILE();
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmpPath, filePath);
}

const PG_VAULT_LOCK_NAMESPACE = 742910500;

function pgVaultAdvisoryLockKey(workspaceId: string): number {
  const hash = crypto.createHash('sha256').update(`vault:${workspaceId}`).digest();
  // Signed 32-bit int safe for PostgreSQL pg_advisory_xact_lock(int4, int4)
  return hash.readInt32BE(0);
}

export async function saveWorkspaceByokSecret(
  workspaceId: string,
  cfg: ByokProviderConfig
): Promise<ByokVaultStatus> {
  const isLocal = isLocalCliProvider(cfg.provider);
  const model = (cfg.model || '').trim() || (isLocal ? LOCAL_CLI_DEFAULT_MODEL : '');
  if (!model) {
    throw new Error('请填写模型名称');
  }
  const pgDb = getPgDb();

  if (pgDb) {
    return pgDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${PG_VAULT_LOCK_NAMESPACE}, ${pgVaultAdvisoryLockKey(workspaceId)})`
      );
      const [existingRow] = await tx
        .select()
        .from(schema.workspaceVaultSecrets)
        .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId))
        .for('update')
        .limit(1);

      const existingEntry = existingRow ? pgRowToStoredVaultEntry(existingRow) : undefined;
      const now = new Date();
      const nextEntry = computeNextVaultEntryOnSave(
        workspaceId,
        existingEntry,
        cfg,
        now.toISOString()
      );
      if (!nextEntry) {
        return { configured: false };
      }

      const visionVal =
        typeof nextEntry.visionSupported === 'boolean' ? nextEntry.visionSupported : null;
      await tx
        .insert(schema.workspaceVaultSecrets)
        .values({
          workspaceId,
          provider: nextEntry.provider,
          model: nextEntry.model,
          baseUrl: nextEntry.baseUrl || null,
          encryptedApiKey: nextEntry.encryptedApiKey,
          keyPreview: nextEntry.keyPreview,
          visionSupported: visionVal,
          profiles: nextEntry.profiles || [],
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.workspaceVaultSecrets.workspaceId,
          set: {
            provider: nextEntry.provider,
            model: nextEntry.model,
            baseUrl: nextEntry.baseUrl || null,
            encryptedApiKey: nextEntry.encryptedApiKey,
            keyPreview: nextEntry.keyPreview,
            visionSupported: visionVal,
            profiles: nextEntry.profiles || [],
            updatedAt: now,
          },
        });
      return buildVaultStatusFromEntry(nextEntry);
    });
  }

  return withVaultLock(async () => {
    const store = await readVaultStore();
    const existing = store.vaults[workspaceId];
    const nextEntry = computeNextVaultEntryOnSave(workspaceId, existing, cfg);
    if (!nextEntry) {
      return { configured: false };
    }
    store.vaults[workspaceId] = nextEntry;
    await writeVaultStore(store);
    return buildVaultStatusFromEntry(nextEntry);
  });
}

export async function activateWorkspaceSavedModel(
  workspaceId: string,
  modelId: string
): Promise<ByokVaultStatus | null> {
  const pgDb = getPgDb();
  if (pgDb) {
    return pgDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${PG_VAULT_LOCK_NAMESPACE}, ${pgVaultAdvisoryLockKey(workspaceId)})`
      );
      const [existingRow] = await tx
        .select()
        .from(schema.workspaceVaultSecrets)
        .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId))
        .for('update')
        .limit(1);
      if (!existingRow) return null;
      const now = new Date();
      const nextEntry = computeNextVaultEntryOnActivate(
        workspaceId,
        pgRowToStoredVaultEntry(existingRow),
        modelId,
        now.toISOString()
      );
      if (!nextEntry) return null;
      await tx
        .update(schema.workspaceVaultSecrets)
        .set({
          provider: nextEntry.provider,
          model: nextEntry.model,
          baseUrl: nextEntry.baseUrl || null,
          encryptedApiKey: nextEntry.encryptedApiKey,
          keyPreview: nextEntry.keyPreview,
          visionSupported:
            typeof nextEntry.visionSupported === 'boolean' ? nextEntry.visionSupported : null,
          profiles: nextEntry.profiles || [],
          updatedAt: now,
        })
        .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId));
      return buildVaultStatusFromEntry(nextEntry);
    });
  }

  return withVaultLock(async () => {
    const store = await readVaultStore();
    const nextEntry = computeNextVaultEntryOnActivate(
      workspaceId,
      store.vaults[workspaceId],
      modelId
    );
    if (!nextEntry) return null;
    store.vaults[workspaceId] = nextEntry;
    await writeVaultStore(store);
    return buildVaultStatusFromEntry(nextEntry);
  });
}

export async function deleteWorkspaceSavedModel(
  workspaceId: string,
  modelId: string
): Promise<ByokVaultStatus> {
  const pgDb = getPgDb();
  if (pgDb) {
    return pgDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(${PG_VAULT_LOCK_NAMESPACE}, ${pgVaultAdvisoryLockKey(workspaceId)})`
      );
      const [existingRow] = await tx
        .select()
        .from(schema.workspaceVaultSecrets)
        .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId))
        .for('update')
        .limit(1);
      if (!existingRow) return { configured: false };
      const now = new Date();
      const nextEntry = computeNextVaultEntryOnDeleteModel(
        workspaceId,
        pgRowToStoredVaultEntry(existingRow),
        modelId,
        now.toISOString()
      );
      if (!nextEntry) {
        await tx
          .delete(schema.workspaceVaultSecrets)
          .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId));
        return { configured: false };
      }
      await tx
        .update(schema.workspaceVaultSecrets)
        .set({
          provider: nextEntry.provider,
          model: nextEntry.model,
          baseUrl: nextEntry.baseUrl || null,
          encryptedApiKey: nextEntry.encryptedApiKey,
          keyPreview: nextEntry.keyPreview,
          visionSupported:
            typeof nextEntry.visionSupported === 'boolean' ? nextEntry.visionSupported : null,
          profiles: nextEntry.profiles || [],
          updatedAt: now,
        })
        .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId));
      return buildVaultStatusFromEntry(nextEntry);
    });
  }

  return withVaultLock(async () => {
    const store = await readVaultStore();
    const existing = store.vaults[workspaceId];
    if (!existing) return { configured: false };

    const nextEntry = computeNextVaultEntryOnDeleteModel(workspaceId, existing, modelId);
    if (!nextEntry) {
      delete store.vaults[workspaceId];
      await writeVaultStore(store);
      return { configured: false };
    }
    store.vaults[workspaceId] = nextEntry;
    await writeVaultStore(store);
    return buildVaultStatusFromEntry(nextEntry);
  });
}

export async function getWorkspaceByokStatus(workspaceId: string): Promise<ByokVaultStatus> {
  const pgDb = getPgDb();
  if (pgDb) {
    const [row] = await pgDb
      .select()
      .from(schema.workspaceVaultSecrets)
      .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId))
      .limit(1);
    if (!row) return { configured: false };
    return buildVaultStatusFromEntry(pgRowToStoredVaultEntry(row));
  }

  const store = await readVaultStore();
  const entry = store.vaults[workspaceId];
  if (!entry) return { configured: false };
  return buildVaultStatusFromEntry(entry);
}

export async function getWorkspaceByokConfig(
  workspaceId: string,
  target?: { provider?: AiProviderId; model?: string }
): Promise<ByokProviderConfig | undefined> {
  const pgDb = getPgDb();
  if (pgDb) {
    const [row] = await pgDb
      .select()
      .from(schema.workspaceVaultSecrets)
      .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId))
      .limit(1);
    if (!row) return undefined;
    return resolveByokConfigFromEntry(pgRowToStoredVaultEntry(row), target);
  }

  const store = await readVaultStore();
  const entry = store.vaults[workspaceId];
  if (!entry) return undefined;
  return resolveByokConfigFromEntry(entry, target);
}

export async function deleteWorkspaceByokSecret(workspaceId: string): Promise<void> {
  const pgDb = getPgDb();
  if (pgDb) {
    await pgDb
      .delete(schema.workspaceVaultSecrets)
      .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId));
    return;
  }

  await withVaultLock(async () => {
    const store = await readVaultStore();
    delete store.vaults[workspaceId];
    await writeVaultStore(store);
  });
}
