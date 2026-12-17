import crypto from 'node:crypto';
import {
  deleteDsSubscription,
  getDsSubscription,
  listCustomDsRecords,
  listDsSubscriptions,
  upsertDsSubscription,
} from '@hidesign/db';
import type {
  CreateDesignSystemSubscriptionRequest,
  DesignSystemCatalogItem,
  DesignSystemSubscriptionRecord,
  DesignSystemSubscriptionSyncResult,
  ParsedImportDesignSystemDraft,
  UpdateDesignSystemSubscriptionRequest,
} from '@hidesign/shared';
import {
  createCustomDesignSystem,
  deleteCustomDesignSystem,
  loadAssetCatalog,
  updateCustomDesignSystem,
} from './assetsLoader';
import { parseRemoteDesignSystemPayloads } from './designSystemImport';
import {
  fetchRemoteDesignSystemSource,
  MAX_REMOTE_DESIGN_SYSTEM_ITEMS,
  parseGithubSourceSpec,
  resolveSubscriptionCandidateUrls,
} from './designSystemRemoteSource';
import {
  assertSafeOutboundUrl,
  type OutboundUrlGuardOptions,
} from './urlGuard';

export { parseGithubSourceSpec, resolveSubscriptionCandidateUrls };

const MAX_SUBSCRIPTIONS_PER_WORKSPACE = 20;
const MAX_ITEMS_PER_SUBSCRIPTION = MAX_REMOTE_DESIGN_SYSTEM_ITEMS;
const DEFAULT_AUTO_SYNC_STALE_MS = 6 * 60 * 60 * 1000; // 6 hours

const workspaceSubLocks = new Map<string, Promise<unknown>>();
function withWorkspaceSubLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const key = (workspaceId || 'ws-demo').trim();
  const prev = workspaceSubLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => undefined,
    () => undefined
  );
  workspaceSubLocks.set(key, cleanup);
  void cleanup.finally(() => {
    if (workspaceSubLocks.get(key) === cleanup) {
      workspaceSubLocks.delete(key);
    }
  });
  return next;
}

export interface SubscriptionSyncOptions {
  guard?: OutboundUrlGuardOptions & { baseFetch?: typeof globalThis.fetch };
}

function assignUniqueUpstreamKeys(drafts: readonly ParsedImportDesignSystemDraft[]): string[] {
  const seen = new Map<string, number>();
  return drafts.map((draft, index) => {
    const base =
      (draft.upstreamSlug || draft.slugHint || draft.name || `item-${index}`)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 58) || `item-${index}`;
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base}-${count}`;
  });
}

async function fetchAndParseSubscriptionFeed(
  rawUrl: string,
  categoryOverride?: string,
  opts?: SubscriptionSyncOptions
): Promise<{
  finalUrl: string;
  feedTitle?: string;
  feedDescription?: string;
  drafts: ParsedImportDesignSystemDraft[];
  warnings: string[];
}> {
  const fetched = await fetchRemoteDesignSystemSource(rawUrl, {
    label: '订阅地址',
    maxItems: MAX_ITEMS_PER_SUBSCRIPTION,
    guard: opts?.guard,
  });

  const parsed = parseRemoteDesignSystemPayloads(fetched, {
    categoryOverride,
    maxItems: MAX_ITEMS_PER_SUBSCRIPTION,
  });

  return {
    finalUrl: fetched.finalUrl,
    feedTitle: fetched.feedTitle,
    feedDescription: fetched.feedDescription,
    drafts: parsed.drafts.slice(0, MAX_ITEMS_PER_SUBSCRIPTION),
    warnings: parsed.warnings,
  };
}

export async function listWorkspaceSubscriptions(
  workspaceId: string
): Promise<DesignSystemSubscriptionRecord[]> {
  return listDsSubscriptions(workspaceId);
}

async function syncWorkspaceSubscriptionUnlocked(
  subscriptionId: string,
  workspaceId: string,
  opts?: SubscriptionSyncOptions
): Promise<DesignSystemSubscriptionSyncResult> {
  const existingSub = await getDsSubscription(subscriptionId, workspaceId);
  if (!existingSub) {
    throw new Error('未找到对应的设计规范订阅');
  }

  const nowIso = new Date().toISOString();
  try {
    const feed = await fetchAndParseSubscriptionFeed(
      existingSub.url,
      existingSub.categoryOverride,
      opts
    );

    const existingCustoms = await listCustomDsRecords(workspaceId);
    const existingByUpstreamKey = new Map<string, DesignSystemCatalogItem>();
    for (const ds of existingCustoms) {
      if (
        ds.source?.type === 'subscription' &&
        ds.source.subscriptionId === existingSub.id &&
        ds.source.upstreamSlug
      ) {
        if (!existingByUpstreamKey.has(ds.source.upstreamSlug)) {
          existingByUpstreamKey.set(ds.source.upstreamSlug, ds);
        }
      }
    }

    const created: DesignSystemCatalogItem[] = [];
    const updated: DesignSystemCatalogItem[] = [];
    const nextSyncedSlugs: string[] = [];
    const subName =
      existingSub.name.trim() || feed.feedTitle || resolveSubscriptionCandidateUrls(existingSub.url).defaultName;
    const upstreamKeys = assignUniqueUpstreamKeys(feed.drafts);

    for (let idx = 0; idx < feed.drafts.length; idx += 1) {
      const draft = feed.drafts[idx];
      const upstreamKey = upstreamKeys[idx];
      const sourceMeta = {
        type: 'subscription' as const,
        url: draft.sourceUrl || feed.finalUrl,
        subscriptionId: existingSub.id,
        subscriptionName: subName,
        upstreamSlug: upstreamKey,
        format: draft.detectedFormat,
        syncedAt: nowIso,
      };

      const matched = existingByUpstreamKey.get(upstreamKey);
      if (matched) {
        const up = await updateCustomDesignSystem(
          {
            slug: matched.slug,
            name: draft.name,
            category: existingSub.categoryOverride || draft.category,
            description: draft.description,
            tags: draft.tags,
            source: sourceMeta,
            tokensCss: draft.tokensCss,
            designMd: draft.designMd,
          },
          workspaceId
        );
        updated.push(up);
        nextSyncedSlugs.push(up.slug);
      } else {
        const item = await createCustomDesignSystem(
          {
            name: draft.name,
            slugHint: draft.slugHint || upstreamKey,
            category: existingSub.categoryOverride || draft.category,
            description: draft.description,
            tags: draft.tags,
            source: sourceMeta,
            styleMood: draft.styleMood,
            accentColor: draft.swatch.accent,
            bgColor: draft.swatch.bg,
            inkColor: draft.swatch.ink,
            tokensCss: draft.tokensCss,
            designMd: draft.designMd,
            skipLlmEnrichment: true,
          },
          workspaceId
        );
        created.push(item);
        nextSyncedSlugs.push(item.slug);
      }
    }

    const dedupedSlugs = Array.from(new Set(nextSyncedSlugs));
    const savedSub = await upsertDsSubscription({
      ...existingSub,
      name: subName.slice(0, 48),
      description: feed.feedDescription || existingSub.description,
      status: 'synced',
      lastSyncedAt: nowIso,
      lastError: undefined,
      itemCount: dedupedSlugs.length,
      syncedSlugs: dedupedSlugs,
      updatedAt: nowIso,
    });

    return {
      subscription: savedSub,
      created,
      updated,
      warnings: feed.warnings,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err) || '同步失败';
    await upsertDsSubscription({
      ...existingSub,
      status: 'error',
      lastError: errMsg.slice(0, 240),
      updatedAt: nowIso,
    });
    throw err;
  }
}

/**
 * Syncs a persisted workspace subscription idempotently (serialized per workspace):
 * - Updates already-synced design systems in place (keeping existing slugs intact so projects stay linked)
 * - Creates newly added items from the feed
 * - Records status, lastSyncedAt, itemCount, and syncedSlugs (or lastError on failure without deleting existing items)
 */
export async function syncWorkspaceSubscription(
  subscriptionId: string,
  workspaceId: string,
  opts?: SubscriptionSyncOptions
): Promise<DesignSystemSubscriptionSyncResult> {
  return withWorkspaceSubLock(workspaceId, () =>
    syncWorkspaceSubscriptionUnlocked(subscriptionId, workspaceId, opts)
  );
}

export async function createAndSyncSubscription(
  input: CreateDesignSystemSubscriptionRequest,
  workspaceId: string,
  opts?: SubscriptionSyncOptions
): Promise<{
  result: DesignSystemSubscriptionSyncResult;
  subscriptions: DesignSystemSubscriptionRecord[];
  catalog: Awaited<ReturnType<typeof loadAssetCatalog>>;
}> {
  return withWorkspaceSubLock(workspaceId, async () => {
    const existingSubs = await listDsSubscriptions(workspaceId);
    if (existingSubs.length >= MAX_SUBSCRIPTIONS_PER_WORKSPACE) {
      throw new Error(`每个工作空间最多添加 ${MAX_SUBSCRIPTIONS_PER_WORKSPACE} 个设计规范订阅`);
    }

    const { canonicalUrl, candidates, defaultName } = resolveSubscriptionCandidateUrls(input.url);
    // Pre-validate canonical URL & first candidate for SSRF before persisting anything
    await assertSafeOutboundUrl(canonicalUrl, { label: '订阅地址', ...opts?.guard });
    if (candidates[0] && candidates[0] !== canonicalUrl) {
      await assertSafeOutboundUrl(candidates[0], { label: '订阅地址', ...opts?.guard });
    }

    const dup = existingSubs.find(
      (s) => s.url.trim().toLowerCase() === canonicalUrl.trim().toLowerCase()
    );
    if (dup) {
      throw new Error(`已订阅该地址（${dup.name}），可直接点击「同步」拉取最新规范`);
    }

    // Fetch & parse BEFORE persisting subscription so dead/malformed URLs don't pollute the subscription list
    const feed = await fetchAndParseSubscriptionFeed(
      input.url,
      input.categoryOverride?.trim() || undefined,
      opts
    );

    const nowIso = new Date().toISOString();
    const id = `sub-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const subName =
      (input.name || '').trim().slice(0, 48) ||
      (feed.feedTitle || '').trim().slice(0, 48) ||
      defaultName;
    const categoryOverride = (input.categoryOverride || '').trim().slice(0, 24) || undefined;

    const created: DesignSystemCatalogItem[] = [];
    const syncedSlugs: string[] = [];
    const upstreamKeys = assignUniqueUpstreamKeys(feed.drafts);

    for (let idx = 0; idx < feed.drafts.length; idx += 1) {
      const draft = feed.drafts[idx];
      const upstreamKey = upstreamKeys[idx];
      const item = await createCustomDesignSystem(
        {
          name: draft.name,
          slugHint: draft.slugHint || upstreamKey,
          category: categoryOverride || draft.category,
          description: draft.description,
          tags: draft.tags,
          source: {
            type: 'subscription',
            url: draft.sourceUrl || feed.finalUrl,
            subscriptionId: id,
            subscriptionName: subName,
            upstreamSlug: upstreamKey,
            format: draft.detectedFormat,
            syncedAt: nowIso,
          },
          styleMood: draft.styleMood,
          accentColor: draft.swatch.accent,
          bgColor: draft.swatch.bg,
          inkColor: draft.swatch.ink,
          tokensCss: draft.tokensCss,
          designMd: draft.designMd,
          skipLlmEnrichment: true,
        },
        workspaceId
      );
      created.push(item);
      syncedSlugs.push(item.slug);
    }

    const dedupedSlugs = Array.from(new Set(syncedSlugs));
    const savedSub = await upsertDsSubscription({
      id,
      workspaceId,
      name: subName,
      url: canonicalUrl,
      description: feed.feedDescription,
      categoryOverride,
      autoSync: Boolean(input.autoSync),
      status: 'synced',
      lastSyncedAt: nowIso,
      itemCount: dedupedSlugs.length,
      syncedSlugs: dedupedSlugs,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const [subscriptions, catalog] = await Promise.all([
      listDsSubscriptions(workspaceId),
      loadAssetCatalog(workspaceId),
    ]);

    return {
      result: {
        subscription: savedSub,
        created,
        updated: [],
        warnings: feed.warnings,
      },
      subscriptions,
      catalog,
    };
  });
}

export async function syncAllWorkspaceSubscriptions(
  workspaceId: string,
  opts?: SubscriptionSyncOptions
): Promise<{
  results: Array<{
    subscriptionId: string;
    name: string;
    ok: boolean;
    createdCount: number;
    updatedCount: number;
    error?: string;
  }>;
  subscriptions: DesignSystemSubscriptionRecord[];
  catalog: Awaited<ReturnType<typeof loadAssetCatalog>>;
}> {
  return withWorkspaceSubLock(workspaceId, async () => {
    const subs = await listDsSubscriptions(workspaceId);
    const results: Array<{
      subscriptionId: string;
      name: string;
      ok: boolean;
      createdCount: number;
      updatedCount: number;
      error?: string;
    }> = [];

    for (const sub of subs) {
      try {
        const res = await syncWorkspaceSubscriptionUnlocked(sub.id, workspaceId, opts);
        results.push({
          subscriptionId: sub.id,
          name: res.subscription.name,
          ok: true,
          createdCount: res.created.length,
          updatedCount: res.updated.length,
        });
      } catch (err) {
        results.push({
          subscriptionId: sub.id,
          name: sub.name,
          ok: false,
          createdCount: 0,
          updatedCount: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const [subscriptions, catalog] = await Promise.all([
      listDsSubscriptions(workspaceId),
      loadAssetCatalog(workspaceId),
    ]);
    return { results, subscriptions, catalog };
  });
}

/**
 * Syncs only subscriptions with `autoSync: true` whose `lastSyncedAt` is missing or older
 * than `staleAfterMs` (default 6 hours). Safe to call opportunistically on workspace load.
 */
export async function syncDueWorkspaceSubscriptions(
  workspaceId: string,
  opts?: SubscriptionSyncOptions & { staleAfterMs?: number }
): Promise<{
  syncedCount: number;
  results: Array<{
    subscriptionId: string;
    name: string;
    ok: boolean;
    createdCount: number;
    updatedCount: number;
    error?: string;
  }>;
  subscriptions: DesignSystemSubscriptionRecord[];
  catalog?: Awaited<ReturnType<typeof loadAssetCatalog>>;
}> {
  return withWorkspaceSubLock(workspaceId, async () => {
    const staleAfterMs =
      typeof opts?.staleAfterMs === 'number' && opts.staleAfterMs >= 0
        ? opts.staleAfterMs
        : DEFAULT_AUTO_SYNC_STALE_MS;
    const now = Date.now();
    const subs = await listDsSubscriptions(workspaceId);
    const due = subs.filter((s) => {
      if (!s.autoSync) return false;
      if (!s.lastSyncedAt) return true;
      const lastTs = Date.parse(s.lastSyncedAt);
      return !Number.isFinite(lastTs) || now - lastTs >= staleAfterMs;
    });

    if (due.length === 0) {
      return { syncedCount: 0, results: [], subscriptions: subs };
    }

    const results: Array<{
      subscriptionId: string;
      name: string;
      ok: boolean;
      createdCount: number;
      updatedCount: number;
      error?: string;
    }> = [];
    for (const sub of due) {
      try {
        const res = await syncWorkspaceSubscriptionUnlocked(sub.id, workspaceId, opts);
        results.push({
          subscriptionId: sub.id,
          name: res.subscription.name,
          ok: true,
          createdCount: res.created.length,
          updatedCount: res.updated.length,
        });
      } catch (err) {
        results.push({
          subscriptionId: sub.id,
          name: sub.name,
          ok: false,
          createdCount: 0,
          updatedCount: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const [subscriptions, catalog] = await Promise.all([
      listDsSubscriptions(workspaceId),
      loadAssetCatalog(workspaceId),
    ]);
    return {
      syncedCount: results.filter((r) => r.ok).length,
      results,
      subscriptions,
      catalog,
    };
  });
}

export async function updateWorkspaceSubscription(
  input: UpdateDesignSystemSubscriptionRequest,
  workspaceId: string,
  opts?: SubscriptionSyncOptions
): Promise<{
  subscription: DesignSystemSubscriptionRecord;
  syncResult?: DesignSystemSubscriptionSyncResult;
  subscriptions: DesignSystemSubscriptionRecord[];
  catalog: Awaited<ReturnType<typeof loadAssetCatalog>>;
}> {
  return withWorkspaceSubLock(workspaceId, async () => {
    const existing = await getDsSubscription(input.id, workspaceId);
    if (!existing) {
      throw new Error('未找到对应的设计规范订阅');
    }

    let nextUrl = existing.url;
    if (typeof input.url === 'string' && input.url.trim()) {
      const resolved = resolveSubscriptionCandidateUrls(input.url);
      await assertSafeOutboundUrl(resolved.canonicalUrl, { label: '订阅地址', ...opts?.guard });
      if (resolved.candidates[0] && resolved.candidates[0] !== resolved.canonicalUrl) {
        await assertSafeOutboundUrl(resolved.candidates[0], { label: '订阅地址', ...opts?.guard });
      }
      const existingSubs = await listDsSubscriptions(workspaceId);
      const dup = existingSubs.find(
        (s) =>
          s.id !== existing.id &&
          s.url.trim().toLowerCase() === resolved.canonicalUrl.trim().toLowerCase()
      );
      if (dup) {
        throw new Error(`已订阅该地址（${dup.name}），请勿重复添加相同订阅源`);
      }
      nextUrl = resolved.canonicalUrl;
    }

    const nextName =
      typeof input.name === 'string' && input.name.trim()
        ? input.name.trim().slice(0, 48)
        : existing.name;
    const nextDescription =
      input.description === null
        ? undefined
        : typeof input.description === 'string'
          ? input.description.trim().slice(0, 240) || undefined
          : existing.description;
    const nextCategoryOverride =
      input.categoryOverride === null
        ? undefined
        : typeof input.categoryOverride === 'string'
          ? input.categoryOverride.trim().slice(0, 24) || undefined
          : existing.categoryOverride;

    let saved = await upsertDsSubscription({
      ...existing,
      name: nextName,
      url: nextUrl,
      description: nextDescription,
      categoryOverride: nextCategoryOverride,
      autoSync: input.autoSync !== undefined ? Boolean(input.autoSync) : existing.autoSync,
      updatedAt: new Date().toISOString(),
    });

    let syncResult: DesignSystemSubscriptionSyncResult | undefined;
    if (input.resync) {
      syncResult = await syncWorkspaceSubscriptionUnlocked(saved.id, workspaceId, opts);
      saved = syncResult.subscription;
    }

    const [subscriptions, catalog] = await Promise.all([
      listDsSubscriptions(workspaceId),
      loadAssetCatalog(workspaceId),
    ]);

    return { subscription: saved, syncResult, subscriptions, catalog };
  });
}

export async function deleteWorkspaceSubscription(
  subscriptionId: string,
  workspaceId: string,
  opts?: { removeItems?: boolean }
): Promise<{
  removed: boolean;
  removedSlugs: string[];
  detachedSlugs: string[];
  subscriptions: DesignSystemSubscriptionRecord[];
  catalog: Awaited<ReturnType<typeof loadAssetCatalog>>;
}> {
  return withWorkspaceSubLock(workspaceId, async () => {
    const deleted = await deleteDsSubscription(subscriptionId, workspaceId);
    if (!deleted) {
      const [subscriptions, catalog] = await Promise.all([
        listDsSubscriptions(workspaceId),
        loadAssetCatalog(workspaceId),
      ]);
      return { removed: false, removedSlugs: [], detachedSlugs: [], subscriptions, catalog };
    }

    const removeItems = opts?.removeItems !== false;
    const existingCustoms = await listCustomDsRecords(workspaceId);
    const ownedItems = existingCustoms.filter(
      (ds) =>
        ds.source?.type === 'subscription' && ds.source.subscriptionId === deleted.id
    );

    const removedSlugs: string[] = [];
    const detachedSlugs: string[] = [];

    for (const ds of ownedItems) {
      if (removeItems) {
        const ok = await deleteCustomDesignSystem(ds.slug, workspaceId).catch(() => false);
        if (ok) removedSlugs.push(ds.slug);
      } else {
        await updateCustomDesignSystem(
          {
            slug: ds.slug,
            source: {
              type: 'manual',
              ...(ds.source?.url ? { url: ds.source.url } : {}),
              syncedAt: new Date().toISOString(),
            },
          },
          workspaceId
        ).catch(() => undefined);
        detachedSlugs.push(ds.slug);
      }
    }

    const [subscriptions, catalog] = await Promise.all([
      listDsSubscriptions(workspaceId),
      loadAssetCatalog(workspaceId),
    ]);

    return {
      removed: true,
      removedSlugs,
      detachedSlugs,
      subscriptions,
      catalog,
    };
  });
}
