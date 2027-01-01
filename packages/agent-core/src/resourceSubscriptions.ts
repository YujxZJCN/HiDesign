import crypto from 'node:crypto';
import {
  computeSha256Hex,
  createWorkspaceResource,
  getCasBlobBuffer,
  getCustomDsRecord,
  getResourceFeedBySlug,
  getWorkspaceBrandKit,
  listWorkspaceResourceSubscriptions,
  listWorkspaceResources,
  MAX_WORKSPACE_RESOURCE_BYTES,
  ResourceActionError,
  updateWorkspaceResource,
  upsertWorkspaceBrandKit,
  upsertWorkspaceResourceSubscription,
  type ResourceActorContext,
} from '@hidesign/db';
import {
  isWorkspaceResourceKind,
  normalizeResourceLicenseType,
  resolveWorkspaceResourceByUri,
  type DesignSystemLinkedResources,
  type ResourceLicenseType,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceFeedRecord,
  type WorkspaceResourceKind,
  type WorkspaceResourceMeta,
  type WorkspaceResourceRecord,
  type WorkspaceResourceSubscriptionRecord,
} from '@hidesign/shared';
import {
  createCustomDesignSystem,
  loadAssetCatalog,
  updateCustomDesignSystem,
} from './assetsLoader';
import {
  assertSafeOutboundUrl,
  readResponseTextWithLimit,
  safeFetchExternalUrl,
  type OutboundUrlGuardOptions,
} from './urlGuard';

export interface BrandKitFeedResourceItem {
  slug: string;
  kind: WorkspaceResourceKind;
  name: string;
  uri: string;
  sha256: string;
  mimeType: string;
  byteSize: number;
  metaJson: WorkspaceResourceMeta;
  inlinePreviewText?: string;
  darkVariantSha256?: string;
  darkVariantMimeType?: string;
  darkVariantByteSize?: number;
  darkInlinePreviewText?: string;
  posterDataUrl?: string;
  licenseType: ResourceLicenseType;
  licenseNote?: string;
  blobUrl?: string;
  darkBlobUrl?: string;
}

export interface BrandKitFeedDesignSystemItem {
  slug: string;
  name: string;
  category: string;
  description: string;
  tags?: string[];
  tokensCss: string;
  designMd: string;
  linkedResources?: DesignSystemLinkedResources;
}

export interface BrandKitFeedManifest {
  protocol: 'hidesign-brand-kit-feed/v1';
  generatedAt: string;
  feed: {
    slug: string;
    name: string;
    description: string;
    visibility: 'authenticated' | 'public';
  };
  brandKit: {
    slug: string;
    name: string;
    description: string;
    designSystemSlug?: string;
    resourceUris: string[];
    tags?: string[];
  };
  designSystem?: BrandKitFeedDesignSystemItem;
  resources: BrandKitFeedResourceItem[];
}

export function parseInternalResourceFeedSlug(rawUrl: string): string | null {
  const trimmed = String(rawUrl || '').trim();
  const m = trimmed.match(/^hidesign:\/\/feeds?\/([a-zA-Z0-9_-]{1,64})\/?$/i);
  return m?.[1] ? m[1].toLowerCase() : null;
}

export async function buildBrandKitFeedManifest(
  feedSlug: string,
  opts?: {
    baseOrigin?: string;
    includeInternalRecords?: boolean;
  }
): Promise<{
  feed: WorkspaceResourceFeedRecord;
  kit: WorkspaceBrandKitRecord;
  sourceResources: WorkspaceResourceRecord[];
  manifest: BrandKitFeedManifest;
}> {
  const feed = await getResourceFeedBySlug(feedSlug);
  if (!feed || !feed.enabled) {
    throw new ResourceActionError('目标品牌套装订阅源不存在或已停用', 404, 'FEED_NOT_FOUND');
  }
  const kit = await getWorkspaceBrandKit(feed.brandKitId, feed.workspaceId);
  if (!kit) {
    throw new ResourceActionError('订阅源关联的品牌套装不存在', 404, 'KIT_NOT_FOUND');
  }

  const wsResources = await listWorkspaceResources({
    workspaceId: feed.workspaceId,
    excludeDeprecated: false,
  });

  let designSystem: BrandKitFeedDesignSystemItem | undefined;
  if (kit.designSystemSlug) {
    const customRec = await getCustomDsRecord(kit.designSystemSlug);
    if (customRec && (customRec.workspaceId || 'ws-demo') === feed.workspaceId) {
      designSystem = {
        slug: customRec.slug,
        name: customRec.manifest.name,
        category: customRec.manifest.category,
        description: customRec.manifest.description,
        ...(customRec.manifest.tags ? { tags: customRec.manifest.tags } : {}),
        tokensCss: customRec.tokensCss,
        designMd: customRec.designMd,
        ...(customRec.manifest.linkedResources
          ? { linkedResources: customRec.manifest.linkedResources }
          : {}),
      };
    }
  }

  const uriQueue = new Set<string>(kit.resourceUris || []);
  if (designSystem?.linkedResources) {
    const lr = designSystem.linkedResources;
    if (lr.fontDisplayUri) uriQueue.add(lr.fontDisplayUri);
    if (lr.fontBodyUri) uriQueue.add(lr.fontBodyUri);
    if (lr.fontMonoUri) uriQueue.add(lr.fontMonoUri);
    if (lr.logoUri) uriQueue.add(lr.logoUri);
    for (const u of lr.iconPackUris || []) uriQueue.add(u);
  }

  const seenIds = new Set<string>();
  const sourceResources: WorkspaceResourceRecord[] = [];
  for (const uri of uriQueue) {
    const hit = resolveWorkspaceResourceByUri(uri, wsResources);
    if (hit && !seenIds.has(hit.resource.id)) {
      seenIds.add(hit.resource.id);
      sourceResources.push(hit.resource);
    }
  }

  const originPrefix = opts?.baseOrigin ? opts.baseOrigin.replace(/\/+$/, '') : '';
  const feedEndpoint = `${originPrefix}/api/resources/feeds/${encodeURIComponent(feed.slug)}`;

  const manifest: BrandKitFeedManifest = {
    protocol: 'hidesign-brand-kit-feed/v1',
    generatedAt: new Date().toISOString(),
    feed: {
      slug: feed.slug,
      name: feed.name,
      description: feed.description,
      visibility: feed.visibility,
    },
    brandKit: {
      slug: kit.slug,
      name: kit.name,
      description: kit.description,
      ...(kit.designSystemSlug ? { designSystemSlug: kit.designSystemSlug } : {}),
      resourceUris: kit.resourceUris,
      ...(kit.tags ? { tags: kit.tags } : {}),
    },
    ...(designSystem ? { designSystem } : {}),
    resources: sourceResources.map((r) => ({
      slug: r.slug,
      kind: r.kind,
      name: r.name,
      uri: r.uri,
      sha256: r.sha256,
      mimeType: r.mimeType,
      byteSize: r.byteSize,
      metaJson: r.metaJson,
      ...(r.inlinePreviewText ? { inlinePreviewText: r.inlinePreviewText } : {}),
      ...(r.darkVariantSha256 ? { darkVariantSha256: r.darkVariantSha256 } : {}),
      ...(r.darkVariantMimeType ? { darkVariantMimeType: r.darkVariantMimeType } : {}),
      ...(r.darkVariantByteSize !== undefined
        ? { darkVariantByteSize: r.darkVariantByteSize }
        : {}),
      ...(r.darkInlinePreviewText ? { darkInlinePreviewText: r.darkInlinePreviewText } : {}),
      ...(r.posterDataUrl ? { posterDataUrl: r.posterDataUrl } : {}),
      licenseType: r.licenseType,
      ...(r.licenseNote ? { licenseNote: r.licenseNote } : {}),
      blobUrl: `${feedEndpoint}?blob=${r.sha256}`,
      ...(r.darkVariantSha256 ? { darkBlobUrl: `${feedEndpoint}?blob=${r.darkVariantSha256}` } : {}),
    })),
  };

  return { feed, kit, sourceResources, manifest };
}

export async function readAuthorizedFeedBlob(
  feedSlug: string,
  requestedSha256: string
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const cleanSha = String(requestedSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanSha)) return null;
  const { sourceResources } = await buildBrandKitFeedManifest(feedSlug);
  const allowed = sourceResources.find(
    (r) => r.sha256 === cleanSha || r.darkVariantSha256 === cleanSha
  );
  if (!allowed) return null;
  const blob = await getCasBlobBuffer(cleanSha);
  if (!blob) return null;
  return {
    buffer: blob.buffer,
    mimeType:
      allowed.darkVariantSha256 === cleanSha
        ? allowed.darkVariantMimeType || 'image/svg+xml'
        : blob.mimeType,
  };
}

async function readRemoteBinaryWithLimit(
  res: Response,
  maxBytes: number
): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`订阅源资源文件超出体积限制（最大 25 MB）`);
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks);
}

export interface SyncBrandKitFeedResult {
  subscription: WorkspaceResourceSubscriptionRecord;
  brandKit: WorkspaceBrandKitRecord;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  bytesDownloaded: number;
  channel: 'internal-zero-copy' | 'external-https';
}

const workspaceFeedSyncChains = new Map<string, Promise<unknown>>();

function withWorkspaceFeedSyncLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const key = (workspaceId || 'ws-demo').trim() || 'ws-demo';
  const prev = workspaceFeedSyncChains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.then(
    () => undefined,
    () => undefined
  );
  workspaceFeedSyncChains.set(key, tracked);
  void tracked.finally(() => {
    if (workspaceFeedSyncChains.get(key) === tracked) {
      workspaceFeedSyncChains.delete(key);
    }
  });
  return next;
}

export async function subscribeAndSyncBrandKitFeed(opts: {
  workspaceId: string;
  url?: string;
  subscriptionId?: string;
  name?: string;
  autoSync?: boolean;
  actor?: ResourceActorContext & { isAuthenticated?: boolean };
  guard?: OutboundUrlGuardOptions & { baseFetch?: typeof globalThis.fetch };
}): Promise<SyncBrandKitFeedResult> {
  const wsId = (opts.workspaceId || '').trim() || 'ws-demo';
  return withWorkspaceFeedSyncLock(wsId, () => runSubscribeAndSyncBrandKitFeedUnlocked(wsId, opts));
}

async function runSubscribeAndSyncBrandKitFeedUnlocked(
  wsId: string,
  opts: {
    workspaceId: string;
    url?: string;
    subscriptionId?: string;
    name?: string;
    autoSync?: boolean;
    actor?: ResourceActorContext & { isAuthenticated?: boolean };
    guard?: OutboundUrlGuardOptions & { baseFetch?: typeof globalThis.fetch };
  }
): Promise<SyncBrandKitFeedResult> {
  const existingSubs = await listWorkspaceResourceSubscriptions(wsId);
  const existingSub = opts.subscriptionId
    ? existingSubs.find((s) => s.id === opts.subscriptionId)
    : opts.url
      ? existingSubs.find((s) => s.url.trim().toLowerCase() === opts.url!.trim().toLowerCase())
      : undefined;

  const targetUrl = (opts.url || existingSub?.url || '').trim();
  if (!targetUrl) {
    throw new ResourceActionError('请输入品牌套装订阅源地址', 400, 'MISSING_FEED_URL');
  }

  const subId =
    existingSub?.id ||
    `rsub-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const nowIso = new Date().toISOString();

  const internalSlug = parseInternalResourceFeedSlug(targetUrl);
  let manifest: BrandKitFeedManifest;
  let internalSourceMap: Map<string, WorkspaceResourceRecord> | null = null;
  let resolvedRemoteFeedUrl = targetUrl;
  const channel: 'internal-zero-copy' | 'external-https' = internalSlug
    ? 'internal-zero-copy'
    : 'external-https';

  try {
    if (internalSlug) {
      const built = await buildBrandKitFeedManifest(internalSlug);
      if (built.feed.workspaceId === wsId) {
        throw new ResourceActionError(
          '无需订阅当前空间自身发布的品牌套装源',
          400,
          'SELF_FEED_SUBSCRIPTION'
        );
      }
      if (built.feed.visibility === 'authenticated' && opts.actor?.isAuthenticated === false) {
        throw new ResourceActionError(
          '该内部品牌套装源仅允许已登录成员订阅',
          403,
          'FEED_AUTH_REQUIRED'
        );
      }
      manifest = built.manifest;
      internalSourceMap = new Map(built.sourceResources.map((r) => [r.uri, r]));
    } else {
      await assertSafeOutboundUrl(targetUrl, {
        label: '品牌套装订阅源',
        ...opts.guard,
      });
      const { response: feedRes, finalUrl } = await safeFetchExternalUrl(targetUrl, {
        label: '品牌套装订阅源',
        timeoutMs: 15_000,
        headers: { Accept: 'application/json' },
        ...opts.guard,
      });
      if (!feedRes.ok) {
        await feedRes.body?.cancel().catch(() => undefined);
        throw new Error(`品牌套装订阅源请求失败（HTTP ${feedRes.status}）`);
      }
      resolvedRemoteFeedUrl = finalUrl;
      const textRead = await readResponseTextWithLimit(feedRes, 4 * 1024 * 1024);
      const parsed = JSON.parse(textRead.text) as BrandKitFeedManifest;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.protocol !== 'hidesign-brand-kit-feed/v1' ||
        !parsed.brandKit ||
        !Array.isArray(parsed.resources)
      ) {
        throw new Error('目标地址返回的不是有效的 HiDesign 品牌套装订阅源清单');
      }
      manifest = parsed;
    }

    const currentResources = await listWorkspaceResources({
      workspaceId: wsId,
      excludeDeprecated: false,
    });

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let bytesDownloaded = 0;
    const syncedResourceIds: string[] = [];
    const sourceUriToLocalUri = new Map<string, string>();

    for (const item of manifest.resources.slice(0, 120)) {
      if (!isWorkspaceResourceKind(item.kind) || !/^[a-f0-9]{64}$/i.test(item.sha256)) {
        continue;
      }
      const existingRes = currentResources.find(
        (r) =>
          !r.projectId &&
          ((r.sourceFeedId === subId && r.kind === item.kind && r.slug === item.slug) ||
            r.uri === item.uri)
      );

      const unchanged =
        existingRes &&
        existingRes.sha256 === item.sha256.toLowerCase() &&
        (existingRes.darkVariantSha256 || '') === (item.darkVariantSha256 || '').toLowerCase();

      if (unchanged && existingRes) {
        skippedCount += 1;
        syncedResourceIds.push(existingRes.id);
        sourceUriToLocalUri.set(item.uri, existingRes.uri);
        continue;
      }

      if (internalSourceMap) {
        // Channel 1: Zero-copy CAS sharing via `existingCasPayload` (`retainCasBlob`)
        const srcRec = internalSourceMap.get(item.uri);
        if (!srcRec) continue;
        const casPayload = {
          sha256: srcRec.sha256,
          mimeType: srcRec.mimeType,
          byteSize: srcRec.byteSize,
          metaJson: srcRec.metaJson,
          ...(srcRec.inlinePreviewText ? { inlinePreviewText: srcRec.inlinePreviewText } : {}),
          ...(srcRec.darkVariantSha256 ? { darkVariantSha256: srcRec.darkVariantSha256 } : {}),
          ...(srcRec.darkVariantMimeType
            ? { darkVariantMimeType: srcRec.darkVariantMimeType }
            : {}),
          ...(srcRec.darkVariantByteSize !== undefined
            ? { darkVariantByteSize: srcRec.darkVariantByteSize }
            : {}),
          ...(srcRec.darkInlinePreviewText
            ? { darkInlinePreviewText: srcRec.darkInlinePreviewText }
            : {}),
        };

        if (existingRes) {
          const updated = await updateWorkspaceResource({
            id: existingRes.id,
            workspaceId: wsId,
            name: item.name,
            licenseType: normalizeResourceLicenseType(item.licenseType),
            licenseNote: item.licenseNote ?? null,
            posterDataUrl: item.posterDataUrl ?? null,
            existingCasPayload: casPayload,
            actor: opts.actor,
          });
          updatedCount += 1;
          syncedResourceIds.push(updated.id);
          sourceUriToLocalUri.set(item.uri, updated.uri);
        } else {
          const created = await createWorkspaceResource({
            workspaceId: wsId,
            kind: item.kind,
            name: item.name,
            slugHint: item.slug,
            posterDataUrl: item.posterDataUrl,
            licenseType: normalizeResourceLicenseType(item.licenseType),
            licenseNote: item.licenseNote,
            sourceFeedId: subId,
            existingCasPayload: casPayload,
            actor: opts.actor,
          });
          createdCount += 1;
          syncedResourceIds.push(created.id);
          sourceUriToLocalUri.set(item.uri, created.uri);
        }
      } else {
        // Channel 2: External HTTPS incremental SHA-256 download
        if (!item.blobUrl) continue;
        const resolvedBlobUrl = new URL(item.blobUrl, resolvedRemoteFeedUrl).toString();
        const { response: blobRes } = await safeFetchExternalUrl(resolvedBlobUrl, {
          label: `订阅资源 ${item.name}`,
          timeoutMs: 25_000,
          ...opts.guard,
        });
        if (!blobRes.ok) {
          await blobRes.body?.cancel().catch(() => undefined);
          throw new Error(`拉取订阅资源 "${item.name}" 失败（HTTP ${blobRes.status}）`);
        }
        const buf = await readRemoteBinaryWithLimit(blobRes, MAX_WORKSPACE_RESOURCE_BYTES);
        const actualSha = computeSha256Hex(buf);
        if (actualSha !== item.sha256.toLowerCase()) {
          throw new Error(
            `订阅资源 "${item.name}" SHA-256 校验不一致（期望 ${item.sha256.slice(0, 12)}，实测 ${actualSha.slice(0, 12)}）`
          );
        }
        bytesDownloaded += buf.byteLength;

        let darkBuf: Buffer | undefined;
        if (item.darkVariantSha256 && item.darkBlobUrl) {
          const resolvedDarkUrl = new URL(item.darkBlobUrl, resolvedRemoteFeedUrl).toString();
          const { response: darkRes } = await safeFetchExternalUrl(resolvedDarkUrl, {
            label: `订阅深底变体 ${item.name}`,
            timeoutMs: 15_000,
            ...opts.guard,
          });
          if (darkRes.ok) {
            const candidateDark = await readRemoteBinaryWithLimit(
              darkRes,
              MAX_WORKSPACE_RESOURCE_BYTES
            );
            if (computeSha256Hex(candidateDark) === item.darkVariantSha256.toLowerCase()) {
              darkBuf = candidateDark;
              bytesDownloaded += candidateDark.byteLength;
            }
          } else {
            await darkRes.body?.cancel().catch(() => undefined);
          }
        }

        if (existingRes) {
          const updated = await updateWorkspaceResource({
            id: existingRes.id,
            workspaceId: wsId,
            name: item.name,
            buffer: buf,
            mimeTypeHint: item.mimeType,
            ...(darkBuf ? { darkVariantBuffer: darkBuf } : {}),
            posterDataUrl: item.posterDataUrl ?? null,
            licenseType: normalizeResourceLicenseType(item.licenseType),
            licenseNote: item.licenseNote ?? null,
            actor: opts.actor,
          });
          updatedCount += 1;
          syncedResourceIds.push(updated.id);
          sourceUriToLocalUri.set(item.uri, updated.uri);
        } else {
          const created = await createWorkspaceResource({
            workspaceId: wsId,
            kind: item.kind,
            name: item.name,
            slugHint: item.slug,
            buffer: buf,
            mimeTypeHint: item.mimeType,
            ...(darkBuf ? { darkVariantBuffer: darkBuf } : {}),
            posterDataUrl: item.posterDataUrl,
            licenseType: normalizeResourceLicenseType(item.licenseType),
            licenseNote: item.licenseNote,
            sourceFeedId: subId,
            actor: opts.actor,
          });
          createdCount += 1;
          syncedResourceIds.push(created.id);
          sourceUriToLocalUri.set(item.uri, created.uri);
        }
      }
    }

    const remapUri = (u?: string) => (u ? sourceUriToLocalUri.get(u) || u : undefined);

    // Sync embedded custom Design System if included in the Brand Kit Feed
    let localDesignSystemSlug = manifest.brandKit.designSystemSlug;
    if (manifest.designSystem) {
      const ds = manifest.designSystem;
      const remappedLinks: DesignSystemLinkedResources | undefined = ds.linkedResources
        ? {
            ...(ds.linkedResources.fontDisplayUri
              ? { fontDisplayUri: remapUri(ds.linkedResources.fontDisplayUri) }
              : {}),
            ...(ds.linkedResources.fontBodyUri
              ? { fontBodyUri: remapUri(ds.linkedResources.fontBodyUri) }
              : {}),
            ...(ds.linkedResources.fontMonoUri
              ? { fontMonoUri: remapUri(ds.linkedResources.fontMonoUri) }
              : {}),
            ...(ds.linkedResources.logoUri
              ? { logoUri: remapUri(ds.linkedResources.logoUri) }
              : {}),
            ...(ds.linkedResources.iconPackUris
              ? {
                  iconPackUris: ds.linkedResources.iconPackUris
                    .map((u) => remapUri(u))
                    .filter((u): u is string => Boolean(u)),
                }
              : {}),
          }
        : undefined;

      const catalog = await loadAssetCatalog(wsId);
      const existingDs = catalog.designSystems.find(
        (d) =>
          d.isCustom &&
          (d.source?.subscriptionId === subId || d.slug === ds.slug)
      );
      if (existingDs) {
        const updatedDs = await updateCustomDesignSystem(
          {
            slug: existingDs.slug,
            name: ds.name,
            category: ds.category,
            description: ds.description,
            tags: ds.tags,
            tokensCss: ds.tokensCss,
            designMd: ds.designMd,
            linkedResources: remappedLinks,
            source: {
              type: 'subscription',
              url: targetUrl,
              subscriptionId: subId,
              syncedAt: nowIso,
            },
          },
          wsId
        );
        localDesignSystemSlug = updatedDs.slug;
      } else {
        const createdDs = await createCustomDesignSystem(
          {
            name: ds.name,
            slugHint: ds.slug.replace(/^custom-/, ''),
            category: ds.category,
            description: ds.description,
            tags: ds.tags,
            tokensCss: ds.tokensCss,
            designMd: ds.designMd,
            linkedResources: remappedLinks,
            source: {
              type: 'subscription',
              url: targetUrl,
              subscriptionId: subId,
              syncedAt: nowIso,
            },
            skipLlmEnrichment: true,
          },
          wsId
        );
        localDesignSystemSlug = createdDs.slug;
      }
    }

    const remappedKitUris = Array.from(
      new Set(
        (manifest.brandKit.resourceUris || [])
          .map((u) => remapUri(u))
          .filter((u): u is string => Boolean(u))
      )
    );

    const syncedKit = await upsertWorkspaceBrandKit({
      id: existingSub?.syncedBrandKitId,
      workspaceId: wsId,
      name: opts.name?.trim() || manifest.brandKit.name,
      slugHint: manifest.brandKit.slug,
      description: manifest.brandKit.description,
      designSystemSlug: localDesignSystemSlug || null,
      resourceUris: remappedKitUris,
      tags: manifest.brandKit.tags,
      sourceFeedId: subId,
      actor: opts.actor,
    });

    const savedSub = await upsertWorkspaceResourceSubscription({
      id: subId,
      workspaceId: wsId,
      name: opts.name?.trim() || existingSub?.name || manifest.feed?.name || manifest.brandKit.name,
      url: targetUrl,
      autoSync: opts.autoSync ?? existingSub?.autoSync ?? true,
      status: 'synced',
      lastSyncedAt: nowIso,
      syncedBrandKitId: syncedKit.id,
      syncedResourceIds,
      itemCount: syncedResourceIds.length,
      createdAt: existingSub?.createdAt || nowIso,
      updatedAt: nowIso,
    });

    return {
      subscription: savedSub,
      brandKit: syncedKit,
      createdCount,
      updatedCount,
      skippedCount,
      bytesDownloaded,
      channel,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (existingSub) {
      await upsertWorkspaceResourceSubscription({
        ...existingSub,
        status: 'error',
        lastError: errMsg.slice(0, 320),
        updatedAt: nowIso,
      }).catch(() => undefined);
    }
    throw err;
  }
}
