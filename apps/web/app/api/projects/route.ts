import { NextResponse } from 'next/server';
import {
  countTrashedProjects,
  createNewProject,
  getCustomDsRecord,
  listProjectSummariesPage,
  listProjectsPage,
  listWorkspaceBrandKits,
  listWorkspaceResources,
  resolveRequestUser,
} from '@hidesign/db';
import {
  resolveRequestUiLocale,
  resolveWorkspaceResourceByUri,
  stripHistoricalVersionContent,
  stripProjectForListSummary,
  toProjectSummaryDescriptor,
  type StageMode,
  type WorkspaceBrandKitRecord,
} from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../src/lib/authz';
import {
  API_BODY_LIMIT_MULTIMODAL_BYTES,
  readJsonBodyWithLimit,
} from '../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const searchParams = new URL(request.url).searchParams;
    const summary = searchParams.get('summary') === '1';
    const trashedOnly = searchParams.get('trashed') === '1';
    const includeTrashCount = searchParams.get('includeTrashCount') === '1';
    const rawLimit = searchParams.get('limit');
    const parsedLimit =
      rawLimit !== null && rawLimit.trim() !== '' ? Number(rawLimit) : undefined;
    const limit =
      typeof parsedLimit === 'number' && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(200, Math.floor(parsedLimit))
        : undefined;
    const cursor = searchParams.get('cursor')?.trim() || undefined;
    const hasExplicitPagination = Boolean(limit || cursor);
    const listOpts =
      hasExplicitPagination || trashedOnly
        ? { limit, cursor, ...(trashedOnly ? { trashedOnly: true } : {}) }
        : undefined;
    const trashedCount = includeTrashCount
      ? await countTrashedProjects(user.workspaceId)
      : undefined;

    if (summary) {
      const page = await listProjectSummariesPage(user.workspaceId, listOpts);
      return NextResponse.json({
        projects: page.items.map(stripProjectForListSummary),
        // Metadata-only descriptors (omits duplicate coverHtml, sketchSceneJson & productGraph -> ~50% smaller wire payload)
        summaries: page.items.map(toProjectSummaryDescriptor),
        ...(includeTrashCount ? { trashedCount } : {}),
        ...(hasExplicitPagination ? { nextCursor: page.nextCursor, hasMore: page.hasMore } : {}),
      });
    }
    const page = await listProjectsPage(user.workspaceId, listOpts);
    const lite = searchParams.get('lite') === '1';
    return NextResponse.json({
      projects: lite ? page.items.map(stripHistoricalVersionContent) : page.items,
      ...(includeTrashCount ? { trashedCount } : {}),
      ...(hasExplicitPagination ? { nextCursor: page.nextCursor, hasMore: page.hasMore } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: 500 });
  }
}

function parseStage(value: unknown): StageMode | undefined {
  return value === 'idea' || value === 'sketch' || value === 'prototype' ? value : undefined;
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:write', request);
    if (denied) return denied;
    const parsedBody = await readJsonBodyWithLimit<Record<string, unknown>>(request, {
      maxBytes: API_BODY_LIMIT_MULTIMODAL_BYTES,
      invalidBodyError: 'Invalid JSON body',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;
    const rawBrief = typeof body.brief === 'string' ? body.brief.trim() : '';
    const rawName = typeof body.name === 'string' ? body.name.trim() : '';
    let designSystemSlug =
      typeof body.designSystemSlug === 'string' ? body.designSystemSlug.trim() || undefined : undefined;
    const hasExplicitDesignSystemSlug = Boolean(designSystemSlug);
    let designSystemLocked = body.designSystemLocked === true;
    const explicitUnbindBrandKit = body.brandKitId === null;
    const requestedBrandKitId =
      typeof body.brandKitId === 'string' ? body.brandKitId.trim() || undefined : undefined;
    const rawBoundUris = Array.isArray(body.boundResourceUris)
      ? body.boundResourceUris.filter((u): u is string => typeof u === 'string' && Boolean(u.trim()))
      : [];

    let verifiedBrandKit: WorkspaceBrandKitRecord | undefined = undefined;
    const [workspaceKits, workspaceResources] = await Promise.all([
      explicitUnbindBrandKit
        ? Promise.resolve([] as WorkspaceBrandKitRecord[])
        : listWorkspaceBrandKits(user.workspaceId),
      !explicitUnbindBrandKit || rawBoundUris.length > 0 || Boolean(designSystemSlug)
        ? listWorkspaceResources({ workspaceId: user.workspaceId })
        : Promise.resolve([]),
    ]);

    if (!explicitUnbindBrandKit) {
      if (requestedBrandKitId) {
        const hitKit = workspaceKits.find(
          (k) =>
            !k.deprecated &&
            (k.id === requestedBrandKitId || k.slug === requestedBrandKitId)
        );
        if (hitKit) {
          verifiedBrandKit = hitKit;
          if (!designSystemLocked && hitKit.designSystemSlug) {
            designSystemSlug = hitKit.designSystemSlug;
            designSystemLocked = true;
          }
        }
      } else {
        const defaultOrOfficialKit =
          workspaceKits.find((k) => k.isDefault && k.officialLocked && !k.deprecated) ||
          workspaceKits.find((k) => k.isDefault && !k.deprecated) ||
          (!designSystemLocked
            ? workspaceKits.find((k) => k.officialLocked && !k.deprecated)
            : undefined);
        if (defaultOrOfficialKit) {
          verifiedBrandKit = defaultOrOfficialKit;
          if (!hasExplicitDesignSystemSlug && !designSystemLocked && defaultOrOfficialKit.designSystemSlug) {
            designSystemSlug = defaultOrOfficialKit.designSystemSlug;
          }
        }
      }
    }

    const sharedPool = workspaceResources.filter((r) => !r.projectId && !r.deprecated);
    const verifiedBoundResourceUris: string[] = [];
    const initialResourceLock: Record<string, string> = {};

    for (const rawUri of rawBoundUris) {
      const trimmed = rawUri.trim();
      const byId = sharedPool.find((r) => r.id === trimmed || r.slug === trimmed);
      const hit = byId ? { resource: byId } : resolveWorkspaceResourceByUri(trimmed, sharedPool);
      if (hit && !verifiedBoundResourceUris.includes(hit.resource.uri)) {
        verifiedBoundResourceUris.push(hit.resource.uri);
        initialResourceLock[hit.resource.uri] = hit.resource.sha256;
      }
    }

    if (designSystemSlug) {
      const customDs = await getCustomDsRecord(designSystemSlug, user.workspaceId).catch(() => null);
      const dsLinks = customDs?.manifest.linkedResources;
      if (dsLinks) {
        if (!verifiedBrandKit && !explicitUnbindBrandKit && dsLinks.brandKitId) {
          const dsKit = workspaceKits.find(
            (k) =>
              !k.deprecated &&
              (k.id === dsLinks.brandKitId || k.slug === dsLinks.brandKitId)
          );
          if (dsKit) {
            verifiedBrandKit = dsKit;
          }
        }
        const dsUris = [
          dsLinks.fontDisplayUri,
          dsLinks.fontBodyUri,
          dsLinks.fontMonoUri,
          dsLinks.logoUri,
          ...(dsLinks.iconPackUris || []),
        ].filter((u): u is string => Boolean(u));
        for (const dsUri of dsUris) {
          const hit = resolveWorkspaceResourceByUri(dsUri, sharedPool);
          if (hit) {
            initialResourceLock[hit.resource.uri] = hit.resource.sha256;
          }
        }
      }
    }

    for (const kitUri of verifiedBrandKit?.resourceUris || []) {
      const hit = resolveWorkspaceResourceByUri(kitUri, sharedPool);
      if (hit) {
        initialResourceLock[hit.resource.uri] = hit.resource.sha256;
      }
    }

    const stage = parseStage(body.stage);

    const reqLocale = resolveRequestUiLocale(request.headers, body.locale);
    const brief =
      rawBrief ||
      rawName ||
      (reqLocale === 'en' ? 'New product design concept' : '全新产品设计构想');
    const name = rawName || brief.slice(0, 18);
    const project = await createNewProject(name, brief, {
      workspaceId: user.workspaceId,
      designSystemSlug,
      designSystemLocked,
      brandKitId: verifiedBrandKit?.id,
      ...(verifiedBoundResourceUris.length > 0
        ? { boundResourceUris: verifiedBoundResourceUris }
        : {}),
      ...(Object.keys(initialResourceLock).length > 0
        ? { resourceLock: initialResourceLock }
        : {}),
      stage,
    });
    return NextResponse.json({ project }, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: 500 });
  }
}
