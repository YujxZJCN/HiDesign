import { NextResponse } from 'next/server';
import {
  countTrashedProjects,
  createNewProject,
  listProjectSummariesPage,
  listProjectsPage,
  listWorkspaceBrandKits,
  resolveRequestUser,
} from '@hidesign/db';
import {
  resolveRequestUiLocale,
  stripHistoricalVersionContent,
  stripProjectForListSummary,
  toProjectSummaryDescriptor,
  type StageMode,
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
    const designSystemSlug =
      typeof body.designSystemSlug === 'string' ? body.designSystemSlug.trim() || undefined : undefined;
    const designSystemLocked = body.designSystemLocked === true;
    const explicitUnbindBrandKit = body.brandKitId === null;
    const requestedBrandKitId =
      typeof body.brandKitId === 'string' ? body.brandKitId.trim() || undefined : undefined;
    let verifiedBrandKitId: string | undefined = undefined;
    if (!explicitUnbindBrandKit) {
      const workspaceKits = await listWorkspaceBrandKits(user.workspaceId);
      if (requestedBrandKitId) {
        if (workspaceKits.some((k) => k.id === requestedBrandKitId && !k.deprecated)) {
          verifiedBrandKitId = requestedBrandKitId;
        }
      } else {
        const defaultKit = workspaceKits.find((k) => k.isDefault && !k.deprecated);
        if (defaultKit) {
          verifiedBrandKitId = defaultKit.id;
        }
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
      brandKitId: verifiedBrandKitId,
      stage,
    });
    return NextResponse.json({ project }, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: 500 });
  }
}
