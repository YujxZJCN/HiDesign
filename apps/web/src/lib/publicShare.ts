import crypto from 'node:crypto';
import { loadDesignSystemBundle } from '@hidesign/agent-core';
import { listWorkspaceBrandAssets } from '@hidesign/db';
import {
  buildBrandAssetsFontFaceCss,
  isPrototypeDesignSystemOverridden,
  normalizeProjectScreens,
  type ProjectRecord,
  type PublicProjectRecord,
  type PublicShareConfig,
} from '@hidesign/shared';

export const SHARE_UNLOCK_COOKIE_NAME = 'hidesign_share_unlock';
export const SHARE_PASSCODE_HEADER_NAME = 'x-hidesign-share-passcode';

export function isPublicShareExpired(
  project: Pick<ProjectRecord, 'shareConfig'>,
  nowMs = Date.now()
): boolean {
  const raw = project.shareConfig?.expiresAt;
  if (!raw || typeof raw !== 'string') return false;
  const expMs = Date.parse(raw);
  if (!Number.isFinite(expMs)) return false;
  return expMs <= nowMs;
}

export function sanitizeShareConfigForClient(
  cfg?: PublicShareConfig
): PublicShareConfig | undefined {
  if (!cfg) return undefined;
  const hasPasscode = Boolean(cfg.passcodeHash || cfg.hasPasscode);
  const out: PublicShareConfig = {
    ...(cfg.pinnedVersionId ? { pinnedVersionId: cfg.pinnedVersionId } : {}),
    ...(hasPasscode ? { hasPasscode: true } : {}),
    ...(cfg.expiresAt ? { expiresAt: cfg.expiresAt } : {}),
    ...(typeof cfg.allowComments === 'boolean' ? { allowComments: cfg.allowComments } : {}),
    ...(typeof cfg.exposeInternalComments === 'boolean'
      ? { exposeInternalComments: cfg.exposeInternalComments }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Strips `shareConfig.passcodeHash` while preserving `shareConfig.hasPasscode` before returning
 * `ProjectRecord` payloads over authenticated workspace APIs.
 */
export function sanitizeWorkspaceProjectShareSecrets(project: ProjectRecord): ProjectRecord {
  if (!project.shareConfig?.passcodeHash) return project;
  const safeCfg = sanitizeShareConfigForClient(project.shareConfig);
  const next: ProjectRecord = { ...project };
  if (safeCfg) {
    next.shareConfig = safeCfg;
  } else {
    delete next.shareConfig;
  }
  return next;
}

export function isPublicSharePinnedVersionMissing(project: ProjectRecord): boolean {
  const pinnedId = project.shareConfig?.pinnedVersionId?.trim();
  if (!pinnedId) return false;
  return !project.versions.some(
    (v) => v.id === pinnedId && v.kind === 'prototype_html' && typeof v.content === 'string'
  );
}

function resolvePublicShareFiles(project: ProjectRecord): {
  files: Record<string, string>;
  isPinnedSnapshot: boolean;
  pinnedVersionMissing?: boolean;
} {
  const pinnedId = project.shareConfig?.pinnedVersionId?.trim();
  if (!pinnedId) {
    return { files: project.files, isPinnedSnapshot: false };
  }
  const targetIdx = project.versions.findIndex(
    (v) => v.id === pinnedId && v.kind === 'prototype_html' && typeof v.content === 'string'
  );
  if (targetIdx < 0) {
    // Fail closed: NEVER expose live unshared draft `project.files` if a pinned version was deleted
    return { files: {}, isPinnedSnapshot: false, pinnedVersionMissing: true };
  }
  const targetVer = project.versions[targetIdx]!;
  const snapshotFiles: Record<string, string> = {};

  // Replay historical prototype_html snapshots up to targetIdx for screens present in the project
  for (let i = 0; i <= targetIdx; i += 1) {
    const v = project.versions[i]!;
    if (v.kind === 'prototype_html' && v.filePath && typeof v.content === 'string') {
      if (v.filePath in project.files || v.filePath === targetVer.filePath) {
        snapshotFiles[v.filePath] = v.content;
      }
    }
  }

  // If targetVer belongs to a coordinated multi-page groupId, apply all sibling snapshots in that group
  if (targetVer.groupId) {
    for (const v of project.versions) {
      if (
        v.groupId === targetVer.groupId &&
        v.kind === 'prototype_html' &&
        v.filePath &&
        typeof v.content === 'string'
      ) {
        snapshotFiles[v.filePath] = v.content;
      }
    }
  }

  if (targetVer.filePath) {
    snapshotFiles[targetVer.filePath] = targetVer.content;
  }

  if (Object.keys(snapshotFiles).length === 0) {
    return { files: {}, isPinnedSnapshot: false, pinnedVersionMissing: true };
  }
  return { files: snapshotFiles, isPinnedSnapshot: true };
}

/**
 * Strips private workspace data (internal workspaceId, stageSync metadata, activeVersionByKey,
 * passcodeHash, AI chat messages, internal critiques, internal team comments & member directory
 * by default, and historical version source/labels/branches/paths/notes) before serving a project
 * over a public share link.
 */
export function sanitizePublicProject(project: ProjectRecord): PublicProjectRecord {
  const { files: effectiveFiles, isPinnedSnapshot } = resolvePublicShareFiles(project);
  const normalized = normalizeProjectScreens({
    ...project,
    files: effectiveFiles,
  });
  const dsOverride = !isPinnedSnapshot && isPrototypeDesignSystemOverridden(normalized);
  const exposeInternalComments = project.shareConfig?.exposeInternalComments === true;
  const visibleComments = exposeInternalComments
    ? normalized.comments
    : normalized.comments.filter((c) => c.visibility === 'public');

  const {
    workspaceId: _stripWorkspaceId,
    stageSync: _stripStageSync,
    activeVersionByKey: _stripActiveVersionByKey,
    shareConfig: rawShareConfig,
    ...publicBase
  } = normalized;

  const safeShareCfg = sanitizeShareConfigForClient(rawShareConfig);

  return {
    ...publicBase,
    ...(dsOverride
      ? { designSystemOverride: true }
      : isPinnedSnapshot
        ? { designSystemOverride: false }
        : {}),
    ...(safeShareCfg ? { shareConfig: safeShareCfg } : {}),
    sketchSceneJson: '{}',
    messages: [],
    critiques: [],
    comments: visibleComments.map((c) => {
      const { authorUserId: _stripAuthorUserId, mentions, ...publicComment } = c;
      if (!exposeInternalComments) {
        // Default strict isolation: never expose internal member names/mentions on public shares
        return publicComment;
      }
      return {
        ...publicComment,
        ...(Array.isArray(mentions) && mentions.length > 0
          ? {
              mentions: mentions.map((m) => ({
                userId: '',
                name: m.name,
              })),
            }
          : {}),
      };
    }),
    // Preserve versions.length for comment anchor resolution without exposing any private
    // version history metadata (labels, deleted file names, branch names, creator identities, notes, or contents).
    versions: normalized.versions.map((v, idx) => ({
      id: `pub-v-${idx + 1}`,
      projectId: normalized.id,
      parentVersionId: null,
      branchName: '',
      stage: v.stage,
      kind: v.kind,
      filePath: '',
      label: '',
      content: '',
      createdAt: v.createdAt,
    })),
  };
}

export interface PublicShareMeta {
  allowComments: boolean;
  isPinnedSnapshot: boolean;
  expiresAt?: string;
}

export interface PublicShareResponseData {
  project: PublicProjectRecord;
  tokensCss: string;
  designSystemLabel?: string;
  shareMeta: PublicShareMeta;
}

/**
 * Resolves the sanitized public share payload, active design system `tokensCss`,
 * and human-readable `designSystemLabel` for workspace custom design systems so the
 * public share header never exposes raw `custom-*` slugs or internal workspace IDs.
 */
export async function buildPublicShareResponseData(
  project: ProjectRecord
): Promise<PublicShareResponseData> {
  let tokensCss = '';
  let designSystemLabel = '';
  try {
    const [ds, brandAssets] = await Promise.all([
      loadDesignSystemBundle(project.productGraph.designSystemSlug, project.workspaceId),
      listWorkspaceBrandAssets(project.workspaceId).catch(() => []),
    ]);
    const brandFontCss = buildBrandAssetsFontFaceCss(brandAssets);
    tokensCss = [ds.tokensCss, brandFontCss].filter(Boolean).join('\n');
    if (ds.isCustom && ds.manifestJson) {
      try {
        const parsed = JSON.parse(ds.manifestJson) as { name?: string };
        if (typeof parsed.name === 'string' && parsed.name.trim()) {
          designSystemLabel = parsed.name.trim();
        }
      } catch {
        // Ignore malformed custom manifest JSON
      }
    }
  } catch {
    tokensCss = '';
  }
  const { isPinnedSnapshot } = resolvePublicShareFiles(project);
  return {
    project: sanitizePublicProject(project),
    tokensCss,
    designSystemLabel: designSystemLabel || undefined,
    shareMeta: {
      allowComments: project.shareConfig?.allowComments !== false,
      isPinnedSnapshot,
      ...(project.shareConfig?.expiresAt ? { expiresAt: project.shareConfig.expiresAt } : {}),
    },
  };
}

function getShareCookieSigningSecret(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.HIDESIGN_ENCRYPTION_KEY?.trim() ||
    env.HIDESIGN_AUTH_SECRET?.trim() ||
    env.__HIDESIGN_INTERNAL_SOCKET_SECRET?.trim() ||
    'hidesign-share-unlock-fallback-secret'
  );
}

export function createSharePasscodeUnlockToken(
  slug: string,
  passcodeHash: string,
  ttlSeconds = 60 * 60 * 24,
  env: NodeJS.ProcessEnv = process.env
): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const hashTag = crypto.createHash('sha256').update(passcodeHash).digest('hex').slice(0, 16);
  const payload = `${slug}.${hashTag}.${exp}`;
  const sig = crypto
    .createHmac('sha256', getShareCookieSigningSecret(env))
    .update(payload)
    .digest('base64url');
  return `${Buffer.from(payload, 'utf8').toString('base64url')}.${sig}`;
}

export function verifySharePasscodeUnlockToken(
  token: string | null | undefined,
  slug: string,
  passcodeHash: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!token || typeof token !== 'string') return false;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const encodedPayload = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  let payload = '';
  try {
    payload = Buffer.from(encodedPayload, 'base64url').toString('utf8');
  } catch {
    return false;
  }
  const expectedSig = crypto
    .createHmac('sha256', getShareCookieSigningSecret(env))
    .update(payload)
    .digest('base64url');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return false;
  }
  const parts = payload.split('.');
  if (parts.length < 3) return false;
  const exp = Number(parts[parts.length - 1]);
  const hashTag = parts[parts.length - 2];
  const tokenSlug = parts.slice(0, -2).join('.');
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expectedHashTag = crypto
    .createHash('sha256')
    .update(passcodeHash)
    .digest('hex')
    .slice(0, 16);
  return tokenSlug === slug && hashTag === expectedHashTag;
}
