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
  type ModelRoutingRole,
  type SavedModelProfile,
} from '@hidesign/shared';
import {
  assertEncryptionKeySecurity,
  decryptSecret,
  encryptSecret,
  isEncryptionKeyWeakOrDefault,
  maskApiKey,
  reencryptSecretPayload,
} from './crypto';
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
  routingRole?: ModelRoutingRole;
  failoverDisabled?: boolean;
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

export function normalizeModelProfileBaseUrl(baseUrl?: string): string {
  return (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

export function makeModelProfileId(
  provider: AiProviderId,
  model: string,
  baseUrl?: string
): string {
  const baseId = `${provider}::${model.trim()}`;
  if (isLocalCliProvider(provider)) return baseId;
  const normalizedBase = normalizeModelProfileBaseUrl(baseUrl);
  if (!normalizedBase) return baseId;
  if (normalizedBase === 'official') return `${baseId}::official`;
  const shortHash = crypto
    .createHash('sha256')
    .update(normalizedBase)
    .digest('hex')
    .slice(0, 8);
  return `${baseId}::${shortHash}`;
}

function matchesProfileEndpoint(
  p: Pick<StoredModelProfile, 'provider' | 'model' | 'baseUrl'>,
  provider: AiProviderId,
  model: string,
  baseUrl?: string
): boolean {
  if (p.provider !== provider || p.model.trim() !== model.trim()) return false;
  if (isLocalCliProvider(provider)) return true;
  return normalizeModelProfileBaseUrl(p.baseUrl) === normalizeModelProfileBaseUrl(baseUrl);
}

function findProfileByModelId(
  profiles: StoredModelProfile[],
  modelId: string
): StoredModelProfile | undefined {
  const trimmedId = (modelId || '').trim();
  if (!trimmedId) return undefined;
  const exact = profiles.find((p) => p.id === trimmedId);
  if (exact) return exact;
  // Also match canonical baseUrl-hashed ID against legacy 2-segment stored profiles
  const byHashed = profiles.find(
    (p) => makeModelProfileId(p.provider, p.model, p.baseUrl) === trimmedId
  );
  if (byHashed) return byHashed;
  // Legacy 2-segment ID fallback (`provider::model`) — never cross-match a distinct 3-segment gateway-hashed profile
  const parts = trimmedId.split('::');
  if (parts.length === 2) {
    return profiles.find(
      (p) =>
        p.id.split('::').length === 2 &&
        p.provider === parts[0] &&
        p.model.trim() === parts[1].trim()
    );
  }
  return undefined;
}

export function getNormalizedStoredProfiles(entry: StoredVaultEntry): StoredModelProfile[] {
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
  const activeModel = entry.model.trim();
  const activeBaseUrl = activeIsLocal ? undefined : entry.baseUrl?.trim() || undefined;

  // Normalize stored profiles while preserving distinct IDs across different baseUrls
  const normalizedList: StoredModelProfile[] = [];
  const usedIds = new Set<string>();

  for (const p of baseList) {
    const local = isLocalCliProvider(p.provider);
    const cleanModel = p.model.trim();
    const cleanBaseUrl = local ? undefined : p.baseUrl?.trim() || undefined;
    const legacyId = `${p.provider}::${cleanModel}`;

    // Check if an already-normalized entry matches this exact (provider, model, baseUrl)
    const existingSameIdx = normalizedList.findIndex((item) =>
      matchesProfileEndpoint(item, p.provider, cleanModel, cleanBaseUrl)
    );
    if (existingSameIdx >= 0) {
      const keepId = normalizedList[existingSameIdx].id;
      normalizedList[existingSameIdx] = {
        ...p,
        id: keepId,
        model: cleanModel,
        baseUrl: cleanBaseUrl,
        encryptedApiKey: local ? KEYLESS_LOCAL_AUTH_MARKER : p.encryptedApiKey,
        keyPreview: local ? LOCAL_CLI_KEY_PREVIEW : p.keyPreview,
      };
      continue;
    }

    const candidateId =
      typeof p.id === 'string' && p.id.startsWith(`${legacyId}`) && !usedIds.has(p.id)
        ? p.id
        : !usedIds.has(legacyId)
          ? legacyId
          : makeModelProfileId(p.provider, cleanModel, cleanBaseUrl || 'official');
    usedIds.add(candidateId);
    normalizedList.push({
      ...p,
      id: candidateId,
      model: cleanModel,
      baseUrl: cleanBaseUrl,
      encryptedApiKey: local ? KEYLESS_LOCAL_AUTH_MARKER : p.encryptedApiKey,
      keyPreview: local ? LOCAL_CLI_KEY_PREVIEW : p.keyPreview,
    });
  }

  const matchedActiveIdx = normalizedList.findIndex((item) =>
    matchesProfileEndpoint(item, entry.provider, activeModel, activeBaseUrl)
  );
  const legacyActiveId = `${entry.provider}::${activeModel}`;
  const activeId =
    matchedActiveIdx >= 0
      ? normalizedList[matchedActiveIdx].id
      : !usedIds.has(legacyActiveId)
        ? legacyActiveId
        : makeModelProfileId(entry.provider, activeModel, activeBaseUrl || 'official');

  const existingMatchedActive = matchedActiveIdx >= 0 ? normalizedList[matchedActiveIdx] : undefined;
  const activeProfile: StoredModelProfile = {
    id: activeId,
    provider: entry.provider,
    model: activeModel,
    baseUrl: activeBaseUrl,
    encryptedApiKey: activeIsLocal ? KEYLESS_LOCAL_AUTH_MARKER : entry.encryptedApiKey,
    keyPreview: activeIsLocal ? LOCAL_CLI_KEY_PREVIEW : entry.keyPreview,
    visionSupported: entry.visionSupported,
    ...(existingMatchedActive?.routingRole ? { routingRole: existingMatchedActive.routingRole } : {}),
    ...(typeof existingMatchedActive?.failoverDisabled === 'boolean'
      ? { failoverDisabled: existingMatchedActive.failoverDisabled }
      : {}),
    updatedAt: entry.updatedAt,
  };

  if (matchedActiveIdx >= 0) {
    normalizedList[matchedActiveIdx] = activeProfile;
  } else {
    normalizedList.unshift(activeProfile);
  }

  return normalizedList.sort((a, b) => {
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
    ...(p.routingRole ? { routingRole: p.routingRole } : {}),
    ...(typeof p.failoverDisabled === 'boolean' ? { failoverDisabled: p.failoverDisabled } : {}),
    updatedAt: p.updatedAt,
  };
}

export function buildVaultStatusFromEntry(entry: StoredVaultEntry): ByokVaultStatus {
  const profiles = getNormalizedStoredProfiles(entry);
  const activeProfile = profiles.find((p) =>
    matchesProfileEndpoint(p, entry.provider, entry.model, entry.baseUrl)
  );
  const activeModelId = activeProfile?.id || `${entry.provider}::${entry.model.trim()}`;
  const fastProfile = profiles.find((p) => p.routingRole === 'fast' || p.routingRole === 'both');
  const flagshipProfile = profiles.find(
    (p) => p.routingRole === 'flagship' || p.routingRole === 'both'
  );
  const workspaceFailoverDisabled =
    profiles.length > 0 && profiles.every((p) => Boolean(p.failoverDisabled));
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
    ...(fastProfile ? { fastModelId: fastProfile.id } : {}),
    ...(flagshipProfile ? { flagshipModelId: flagshipProfile.id } : {}),
    autoFailoverEnabled: !workspaceFailoverDisabled,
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

export interface SaveVaultEntryOptions {
  /** When editing an existing saved profile, update or replace this profile ID in place */
  editingModelId?: string;
  /** Whether the saved profile should become the workspace's active Default model */
  setAsDefault?: boolean;
}

/**
 * Pure multi-model save state transition shared identically by PostgreSQL and local JSON vaults.
 */
export function computeNextVaultEntryOnSave(
  workspaceId: string,
  existing: StoredVaultEntry | undefined,
  cfg: ByokProviderConfig,
  nowIso = new Date().toISOString(),
  options?: SaveVaultEntryOptions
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
  const currentActiveProfile = existing
    ? existingProfiles.find((p) =>
        matchesProfileEndpoint(p, existing.provider, existing.model, existing.baseUrl)
      ) || existingProfiles[0]
    : undefined;
  const requestedEditingId = options?.editingModelId?.trim() || '';
  const editingTarget = requestedEditingId
    ? findProfileByModelId(existingProfiles, requestedEditingId)
    : undefined;
  if (requestedEditingId && !editingTarget) {
    throw new Error('该模型已被修改或移除，请重新打开后再试');
  }
  const wasEditingActive = Boolean(
    editingTarget && currentActiveProfile && editingTarget.id === currentActiveProfile.id
  );
  const baseUrl = isLocal ? undefined : cfg.baseUrl?.trim() || undefined;
  const legacyId = `${cfg.provider}::${model}`;
  const exactEndpointMatch = existingProfiles.find((p) =>
    matchesProfileEndpoint(p, cfg.provider, model, baseUrl)
  );
  if (editingTarget && exactEndpointMatch && exactEndpointMatch.id !== editingTarget.id) {
    throw new Error(
      '列表中已存在相同供应商与接口地址的同名模型，请直接编辑该模型或修改名称/接口地址'
    );
  }
  const remainingWithoutEditing = editingTarget
    ? existingProfiles.filter((p) => p.id !== editingTarget.id)
    : existingProfiles;
  const legacyIdOccupiedByOtherGateway = remainingWithoutEditing.some(
    (p) => p.id === legacyId && !matchesProfileEndpoint(p, cfg.provider, model, baseUrl)
  );
  const targetId = exactEndpointMatch
    ? exactEndpointMatch.id
    : legacyIdOccupiedByOtherGateway
      ? makeModelProfileId(cfg.provider, model, baseUrl || 'official')
      : legacyId;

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
    const editingCloudSource =
      editingTarget &&
      !isKeylessStoredSecret(editingTarget.provider, editingTarget.encryptedApiKey) &&
      (editingTarget.provider === cfg.provider || Boolean(baseUrl))
        ? editingTarget
        : undefined;
    const sameBaseUrlProfile = baseUrl
      ? existingCloudProfiles.find(
          (p) => normalizeModelProfileBaseUrl(p.baseUrl) === normalizeModelProfileBaseUrl(baseUrl)
        )
      : undefined;
    const sameProviderProfile =
      existingCloudProfiles.find(
        (p) =>
          p.provider === cfg.provider &&
          normalizeModelProfileBaseUrl(p.baseUrl) === normalizeModelProfileBaseUrl(baseUrl)
      ) || existingCloudProfiles.find((p) => p.provider === cfg.provider);
    const fallbackCloudEntry =
      existing && !isKeylessStoredSecret(existing.provider, existing.encryptedApiKey)
        ? existing
        : existingCloudProfiles[0];
    const canReuseCrossProviderProxyKey = Boolean(
      baseUrl && (sameBaseUrlProfile || fallbackCloudEntry)
    );
    const fallbackSource =
      editingCloudSource ||
      matchedProfile ||
      sameBaseUrlProfile ||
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

  const inheritWorkspaceFailoverDisabled =
    !exactEndpointMatch &&
    !editingTarget &&
    existingProfiles.length > 0 &&
    existingProfiles.every((p) => Boolean(p.failoverDisabled));

  const hasFastRole =
    exactEndpointMatch?.routingRole === 'fast' ||
    exactEndpointMatch?.routingRole === 'both' ||
    editingTarget?.routingRole === 'fast' ||
    editingTarget?.routingRole === 'both';
  const hasFlagshipRole =
    exactEndpointMatch?.routingRole === 'flagship' ||
    exactEndpointMatch?.routingRole === 'both' ||
    editingTarget?.routingRole === 'flagship' ||
    editingTarget?.routingRole === 'both';
  const mergedRoutingRole: ModelRoutingRole | undefined =
    hasFastRole && hasFlagshipRole
      ? 'both'
      : hasFastRole
        ? 'fast'
        : hasFlagshipRole
          ? 'flagship'
          : undefined;
  const preservedFailoverDisabled =
    typeof exactEndpointMatch?.failoverDisabled === 'boolean'
      ? exactEndpointMatch.failoverDisabled
      : typeof editingTarget?.failoverDisabled === 'boolean'
        ? editingTarget.failoverDisabled
        : inheritWorkspaceFailoverDisabled
          ? true
          : undefined;

  const nextProfile: StoredModelProfile = {
    id: targetId,
    provider: cfg.provider,
    model,
    baseUrl,
    encryptedApiKey,
    keyPreview,
    visionSupported: visionOverride,
    ...(mergedRoutingRole ? { routingRole: mergedRoutingRole } : {}),
    ...(typeof preservedFailoverDisabled === 'boolean'
      ? { failoverDisabled: preservedFailoverDisabled }
      : {}),
    updatedAt: nowIso,
  };

  const otherProfiles = existingProfiles.filter(
    (p) => p.id !== targetId && p.id !== editingTarget?.id
  );
  const wasMatchingActive = Boolean(
    exactEndpointMatch && currentActiveProfile && exactEndpointMatch.id === currentActiveProfile.id
  );
  const shouldActivate =
    otherProfiles.length === 0 ||
    !currentActiveProfile ||
    wasEditingActive ||
    wasMatchingActive
      ? true
      : typeof options?.setAsDefault === 'boolean'
        ? options.setAsDefault
        : editingTarget
          ? false
          : true;

  if (!shouldActivate) {
    const preservedActive =
      otherProfiles.find((p) => p.id === currentActiveProfile!.id) || otherProfiles[0];
    return {
      workspaceId,
      provider: preservedActive.provider,
      model: preservedActive.model,
      baseUrl: preservedActive.baseUrl,
      encryptedApiKey: preservedActive.encryptedApiKey,
      keyPreview: preservedActive.keyPreview,
      visionSupported: preservedActive.visionSupported,
      updatedAt: nowIso,
      profiles: [
        preservedActive,
        nextProfile,
        ...otherProfiles.filter((p) => p.id !== preservedActive.id),
      ],
    };
  }

  const nextProfiles = [nextProfile, ...otherProfiles];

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
  const target = findProfileByModelId(profiles, modelId);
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
    profiles: [updatedTarget, ...profiles.filter((p) => p.id !== target.id)],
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
  const target = findProfileByModelId(profiles, modelId);
  if (!target) {
    return existing;
  }
  const remaining = profiles.filter((p) => p.id !== target.id);
  if (remaining.length === 0) return null;

  const activeProfile = profiles.find((p) =>
    matchesProfileEndpoint(p, existing.provider, existing.model, existing.baseUrl)
  );
  const activeId = activeProfile?.id || `${existing.provider}::${existing.model.trim()}`;
  const nextActive =
    activeId === target.id ? remaining[0] : remaining.find((p) => p.id === activeId) || remaining[0];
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
  target?: { provider?: AiProviderId; model?: string; baseUrl?: string; editingModelId?: string }
): ByokProviderConfig | undefined {
  try {
    let source: StoredModelProfile | StoredVaultEntry = entry;
    if (target?.provider) {
      const profiles = getNormalizedStoredProfiles(entry);
      const targetIsLocal = isLocalCliProvider(target.provider);
      const trimmedTargetBase = (target.baseUrl || '').trim();
      const exactEndpoint =
        target.model?.trim() && target.baseUrl !== undefined
          ? profiles.find((p) =>
              matchesProfileEndpoint(p, target.provider!, target.model!, target.baseUrl)
            )
          : undefined;
      const requestedEditingId = target.editingModelId?.trim() || '';
      const editingCandidate = requestedEditingId
        ? findProfileByModelId(profiles, requestedEditingId)
        : undefined;
      if (requestedEditingId && !editingCandidate) {
        return undefined;
      }
      const validEditingTarget =
        editingCandidate &&
        (targetIsLocal
          ? editingCandidate.provider === target.provider
          : !isKeylessStoredSecret(editingCandidate.provider, editingCandidate.encryptedApiKey) &&
            (editingCandidate.provider === target.provider || Boolean(trimmedTargetBase)))
          ? editingCandidate
          : undefined;
      const sameBaseUrl =
        !targetIsLocal && trimmedTargetBase
          ? profiles.find(
              (p) =>
                !isKeylessStoredSecret(p.provider, p.encryptedApiKey) &&
                normalizeModelProfileBaseUrl(p.baseUrl) ===
                  normalizeModelProfileBaseUrl(trimmedTargetBase)
            )
          : undefined;
      const exactModel = target.model?.trim()
        ? profiles.find(
            (p) => p.provider === target.provider && p.model.trim() === target.model!.trim()
          )
        : undefined;
      const sameProvider =
        target.baseUrl !== undefined
          ? profiles.find(
              (p) =>
                p.provider === target.provider &&
                normalizeModelProfileBaseUrl(p.baseUrl) ===
                  normalizeModelProfileBaseUrl(target.baseUrl)
            ) || profiles.find((p) => p.provider === target.provider)
          : profiles.find((p) => p.provider === target.provider);
      if (validEditingTarget) {
        source = validEditingTarget;
      } else if (exactEndpoint) {
        source = exactEndpoint;
      } else if (sameBaseUrl) {
        source = sameBaseUrl;
      } else if (exactModel) {
        source = exactModel;
      } else if (sameProvider) {
        source = sameProvider;
      } else if (
        !targetIsLocal &&
        (isLocalCliProvider(source.provider) || Boolean(trimmedTargetBase))
      ) {
        // When active profile is a keyless local CLI or caller specifies a custom relay Base URL,
        // fall back to the most recent saved cloud profile so cross-provider proxy key reuse stays
        // consistent with saveWorkspaceByokSecret.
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
  cfg: ByokProviderConfig,
  options?: SaveVaultEntryOptions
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
        now.toISOString(),
        options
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
    const nextEntry = computeNextVaultEntryOnSave(workspaceId, existing, cfg, undefined, options);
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

export interface ModelRoutingUpdatePatch {
  /** Profile ID to designate for fast Q&A / tension shuffle tasks (`null` or `""` clears fast routing) */
  fastModelId?: string | null;
  /** Profile ID to designate for flagship prototype coding tasks (`null` or `""` clears flagship routing) */
  flagshipModelId?: string | null;
  /** Enable or disable automatic 429/5xx failover across saved profiles */
  autoFailoverEnabled?: boolean;
}

export function computeNextVaultEntryOnUpdateRouting(
  workspaceId: string,
  existing: StoredVaultEntry | undefined,
  patch: ModelRoutingUpdatePatch,
  nowIso = new Date().toISOString()
): StoredVaultEntry | null {
  if (!existing) return null;
  const profiles = getNormalizedStoredProfiles(existing);
  if (profiles.length === 0) return null;

  const fastTarget =
    typeof patch.fastModelId === 'string' && patch.fastModelId.trim()
      ? findProfileByModelId(profiles, patch.fastModelId.trim())
      : undefined;
  if (typeof patch.fastModelId === 'string' && patch.fastModelId.trim() && !fastTarget) {
    throw new Error('未找到所选的日常问答模型');
  }

  const flagshipTarget =
    typeof patch.flagshipModelId === 'string' && patch.flagshipModelId.trim()
      ? findProfileByModelId(profiles, patch.flagshipModelId.trim())
      : undefined;
  if (typeof patch.flagshipModelId === 'string' && patch.flagshipModelId.trim() && !flagshipTarget) {
    throw new Error('未找到所选的主力生成模型');
  }

  const nextProfiles = profiles.map((p) => {
    let hasFast = p.routingRole === 'fast' || p.routingRole === 'both';
    let hasFlagship = p.routingRole === 'flagship' || p.routingRole === 'both';
    if (patch.fastModelId !== undefined) {
      hasFast = Boolean(fastTarget && p.id === fastTarget.id);
    }
    if (patch.flagshipModelId !== undefined) {
      hasFlagship = Boolean(flagshipTarget && p.id === flagshipTarget.id);
    }
    const nextRole: ModelRoutingRole | undefined =
      hasFast && hasFlagship
        ? 'both'
        : hasFast
          ? 'fast'
          : hasFlagship
            ? 'flagship'
            : undefined;
    let nextFailoverDisabled = p.failoverDisabled;
    if (typeof patch.autoFailoverEnabled === 'boolean') {
      nextFailoverDisabled = patch.autoFailoverEnabled ? undefined : true;
    }
    const copy: StoredModelProfile = { ...p };
    if (nextRole) {
      copy.routingRole = nextRole;
    } else {
      delete copy.routingRole;
    }
    if (nextFailoverDisabled) {
      copy.failoverDisabled = true;
    } else {
      delete copy.failoverDisabled;
    }
    return copy;
  });

  return {
    ...existing,
    workspaceId,
    updatedAt: nowIso,
    profiles: nextProfiles,
  };
}

export async function updateWorkspaceModelRouting(
  workspaceId: string,
  patch: ModelRoutingUpdatePatch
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
      const nextEntry = computeNextVaultEntryOnUpdateRouting(
        workspaceId,
        pgRowToStoredVaultEntry(existingRow),
        patch,
        now.toISOString()
      );
      if (!nextEntry) return null;
      await tx
        .update(schema.workspaceVaultSecrets)
        .set({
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
    if (!existing) return null;
    const nextEntry = computeNextVaultEntryOnUpdateRouting(workspaceId, existing, patch);
    if (!nextEntry) return null;
    store.vaults[workspaceId] = nextEntry;
    await writeVaultStore(store);
    return buildVaultStatusFromEntry(nextEntry);
  });
}

function decryptStoredProfileToByokConfig(profile: StoredModelProfile): ByokProviderConfig | undefined {
  try {
    if (isLocalCliProvider(profile.provider)) {
      return {
        provider: profile.provider,
        model: profile.model || LOCAL_CLI_DEFAULT_MODEL,
        apiKey: '',
        visionSupported: profile.visionSupported,
      };
    }
    if (isKeylessStoredSecret(profile.provider, profile.encryptedApiKey)) {
      return undefined;
    }
    const apiKey = decryptSecret(profile.encryptedApiKey);
    return {
      provider: profile.provider,
      model: profile.model,
      baseUrl: profile.baseUrl,
      apiKey,
      visionSupported: profile.visionSupported,
    };
  } catch {
    return undefined;
  }
}

export interface ResolveByokRoutingChainOptions {
  /** Workload tier: 'fast' prefers profile with routingRole='fast'; 'flagship' prefers routingRole='flagship' */
  taskTier?: 'fast' | 'flagship' | 'default';
  /** Whether local-cli profiles are permitted in the current runtime environment (default: true) */
  allowLocalCli?: boolean;
}

/**
 * Resolves the ordered `[primary, ...failoverBackups]` BYOK config chain from a `StoredVaultEntry`:
 * - Selects the task-routed primary profile (`routingRole === 'fast'` for fast Q&A / tension shuffle,
 *   `routingRole === 'flagship'` for prototype coding, falling back to the workspace's active profile).
 * - Appends remaining non-disabled saved profiles in priority order when automatic 429/5xx failover is enabled.
 */
export function resolveByokRoutingChainFromEntry(
  entry: StoredVaultEntry,
  opts?: ResolveByokRoutingChainOptions
): ByokProviderConfig[] {
  const allowLocalCli = opts?.allowLocalCli ?? true;
  const profiles = getNormalizedStoredProfiles(entry).filter(
    (p) => allowLocalCli || !isLocalCliProvider(p.provider)
  );
  if (profiles.length === 0) return [];

  const activeProfile =
    profiles.find((p) => matchesProfileEndpoint(p, entry.provider, entry.model, entry.baseUrl)) ||
    profiles[0];

  let primaryProfile = activeProfile;
  if (opts?.taskTier === 'fast') {
    const fast = profiles.find((p) => p.routingRole === 'fast' || p.routingRole === 'both');
    if (fast) primaryProfile = fast;
  } else if (opts?.taskTier === 'flagship') {
    const flagship = profiles.find(
      (p) => p.routingRole === 'flagship' || p.routingRole === 'both'
    );
    if (flagship) primaryProfile = flagship;
  }

  const orderedProfiles: StoredModelProfile[] = [primaryProfile];
  const autoFailoverActive = !profiles.every((p) => Boolean(p.failoverDisabled));
  if (autoFailoverActive) {
    // Active profile is the highest-priority backup if primary was routed to a fast/flagship profile
    if (activeProfile.id !== primaryProfile.id && !activeProfile.failoverDisabled) {
      orderedProfiles.push(activeProfile);
    }
    for (const p of profiles) {
      if (p.id === primaryProfile.id || p.id === activeProfile.id) continue;
      if (p.failoverDisabled) continue;
      orderedProfiles.push(p);
    }
  }

  const out: ByokProviderConfig[] = [];
  for (const p of orderedProfiles) {
    const cfg = decryptStoredProfileToByokConfig(p);
    if (cfg) out.push(cfg);
  }
  return out;
}

export async function getWorkspaceByokRoutingChain(
  workspaceId: string,
  opts?: ResolveByokRoutingChainOptions
): Promise<ByokProviderConfig[]> {
  const pgDb = getPgDb();
  if (pgDb) {
    const [row] = await pgDb
      .select()
      .from(schema.workspaceVaultSecrets)
      .where(eq(schema.workspaceVaultSecrets.workspaceId, workspaceId))
      .limit(1);
    if (!row) return [];
    return resolveByokRoutingChainFromEntry(pgRowToStoredVaultEntry(row), opts);
  }

  const store = await readVaultStore();
  const entry = store.vaults[workspaceId];
  if (!entry) return [];
  return resolveByokRoutingChainFromEntry(entry, opts);
}

export async function getWorkspaceByokConfig(
  workspaceId: string,
  target?: { provider?: AiProviderId; model?: string; baseUrl?: string; editingModelId?: string }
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

export interface RotateWorkspaceVaultKeysOptions {
  /** Optional previous encryption key; omit when upgrading from `none`-mode local dev fallback key */
  oldKey?: string;
  /** Target strong 32+ character encryption key */
  newKey: string;
  /** Validate decryption & key strength without writing back to disk or PostgreSQL */
  dryRun?: boolean;
  /** Unit-test escape hatch for non-production test keys */
  allowWeakNewKey?: boolean;
}

export interface VaultKeyRotationReport {
  backend: 'postgres' | 'local';
  dryRun: boolean;
  workspacesScanned: number;
  workspacesRotated: number;
  secretsRotated: number;
  usedLegacyFallbackCount: number;
  alreadyCurrentCount: number;
}

function rotateStoredVaultEntrySecrets(
  entry: StoredVaultEntry,
  opts: RotateWorkspaceVaultKeysOptions
): {
  nextEntry: StoredVaultEntry;
  secretsRotated: number;
  usedLegacyFallbackCount: number;
  alreadyCurrentCount: number;
} {
  let secretsRotated = 0;
  let usedLegacyFallbackCount = 0;
  let alreadyCurrentCount = 0;
  const nowIso = new Date().toISOString();

  let nextActiveEncryptedKey = entry.encryptedApiKey;
  if (!isKeylessStoredSecret(entry.provider, entry.encryptedApiKey)) {
    const res = reencryptSecretPayload(entry.encryptedApiKey, {
      oldKey: opts.oldKey,
      newKey: opts.newKey,
      allowWeakNewKey: opts.allowWeakNewKey,
    });
    nextActiveEncryptedKey = res.rotated;
    secretsRotated += 1;
    if (res.usedLegacyFallback) usedLegacyFallbackCount += 1;
    if (res.alreadyCurrent) alreadyCurrentCount += 1;
  }

  let nextProfiles: StoredModelProfile[] | undefined;
  if (Array.isArray(entry.profiles)) {
    nextProfiles = entry.profiles.map((p) => {
      if (isKeylessStoredSecret(p.provider, p.encryptedApiKey)) {
        return { ...p };
      }
      const res = reencryptSecretPayload(p.encryptedApiKey, {
        oldKey: opts.oldKey,
        newKey: opts.newKey,
        allowWeakNewKey: opts.allowWeakNewKey,
      });
      secretsRotated += 1;
      if (res.usedLegacyFallback) usedLegacyFallbackCount += 1;
      if (res.alreadyCurrent) alreadyCurrentCount += 1;
      return {
        ...p,
        encryptedApiKey: res.rotated,
        updatedAt: nowIso,
      };
    });
  }

  return {
    nextEntry: {
      ...entry,
      encryptedApiKey: nextActiveEncryptedKey,
      ...(nextProfiles ? { profiles: nextProfiles } : {}),
      updatedAt: secretsRotated > 0 ? nowIso : entry.updatedAt,
    },
    secretsRotated,
    usedLegacyFallbackCount,
    alreadyCurrentCount,
  };
}

/**
 * Atomically rotates all BYOK vault ciphertexts (active workspace secret + every saved multi-model
 * profile) from either the `none`-mode local dev fallback key or an explicit `oldKey` to `newKey`.
 * Supports both PostgreSQL (`workspace_vault_secrets`) and local encrypted `vault.json`.
 */
export async function rotateAllWorkspaceVaultKeys(
  opts: RotateWorkspaceVaultKeysOptions
): Promise<VaultKeyRotationReport> {
  const trimmedNewKey = (opts.newKey || '').trim();
  if (!trimmedNewKey) {
    throw new Error('缺少新加密密钥（HIDESIGN_NEW_ENCRYPTION_KEY / HIDESIGN_ENCRYPTION_KEY）');
  }
  if (!opts.allowWeakNewKey && isEncryptionKeyWeakOrDefault(trimmedNewKey)) {
    throw new Error(
      '目标加密密钥强度不足：请提供至少 32 字符的高强度随机密钥，且不得使用默认占位值'
    );
  }
  const dryRun = Boolean(opts.dryRun);
  const pgDb = getPgDb();

  if (pgDb) {
    return pgDb.transaction(async (tx) => {
      const rows = await tx.select().from(schema.workspaceVaultSecrets).for('update');
      let workspacesRotated = 0;
      let secretsRotated = 0;
      let usedLegacyFallbackCount = 0;
      let alreadyCurrentCount = 0;

      for (const row of rows) {
        const entry = pgRowToStoredVaultEntry(row);
        const rotated = rotateStoredVaultEntrySecrets(entry, opts);
        if (rotated.secretsRotated > 0) {
          workspacesRotated += 1;
          secretsRotated += rotated.secretsRotated;
          usedLegacyFallbackCount += rotated.usedLegacyFallbackCount;
          alreadyCurrentCount += rotated.alreadyCurrentCount;
          if (!dryRun) {
            await tx
              .update(schema.workspaceVaultSecrets)
              .set({
                encryptedApiKey: rotated.nextEntry.encryptedApiKey,
                profiles: rotated.nextEntry.profiles || [],
                updatedAt: new Date(),
              })
              .where(eq(schema.workspaceVaultSecrets.workspaceId, row.workspaceId));
          }
        }
      }

      return {
        backend: 'postgres',
        dryRun,
        workspacesScanned: rows.length,
        workspacesRotated,
        secretsRotated,
        usedLegacyFallbackCount,
        alreadyCurrentCount,
      };
    });
  }

  return withVaultLock(async () => {
    const store = await readVaultStore();
    const wsIds = Object.keys(store.vaults);
    const nextVaults: Record<string, StoredVaultEntry> = {};
    let workspacesRotated = 0;
    let secretsRotated = 0;
    let usedLegacyFallbackCount = 0;
    let alreadyCurrentCount = 0;

    for (const wsId of wsIds) {
      const entry = store.vaults[wsId];
      if (!entry) continue;
      const rotated = rotateStoredVaultEntrySecrets(entry, opts);
      nextVaults[wsId] = rotated.nextEntry;
      if (rotated.secretsRotated > 0) {
        workspacesRotated += 1;
        secretsRotated += rotated.secretsRotated;
        usedLegacyFallbackCount += rotated.usedLegacyFallbackCount;
        alreadyCurrentCount += rotated.alreadyCurrentCount;
      }
    }

    if (!dryRun && secretsRotated > 0) {
      await writeVaultStore({ version: 1, vaults: nextVaults });
    }

    return {
      backend: 'local',
      dryRun,
      workspacesScanned: wsIds.length,
      workspacesRotated,
      secretsRotated,
      usedLegacyFallbackCount,
      alreadyCurrentCount,
    };
  });
}
