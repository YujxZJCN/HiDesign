import { NextResponse } from 'next/server';
import {
  createNewProject,
  listProjectSummaries,
  listProjects,
  resolveRequestUser,
} from '@hidesign/db';
import {
  resolveRequestUiLocale,
  stripHistoricalVersionContent,
  stripProjectForListSummary,
  type StageMode,
} from '@hidesign/shared';
import { checkWorkspacePermission } from '../../../src/lib/authz';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const searchParams = new URL(request.url).searchParams;
    const summary = searchParams.get('summary') === '1';
    if (summary) {
      const summaries = await listProjectSummaries(user.workspaceId);
      return NextResponse.json({
        projects: summaries.map(stripProjectForListSummary),
        summaries,
      });
    }
    const projects = await listProjects(user.workspaceId);
    const lite = searchParams.get('lite') === '1';
    return NextResponse.json({
      projects: lite ? projects.map(stripHistoricalVersionContent) : projects,
    });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

function parseStage(value: unknown): StageMode | undefined {
  return value === 'idea' || value === 'sketch' || value === 'prototype' ? value : undefined;
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:write');
    if (denied) return denied;
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    const body = rawBody as Record<string, unknown>;
    const rawBrief = typeof body.brief === 'string' ? body.brief.trim() : '';
    const rawName = typeof body.name === 'string' ? body.name.trim() : '';
    const designSystemSlug =
      typeof body.designSystemSlug === 'string' ? body.designSystemSlug.trim() || undefined : undefined;
    const designSystemLocked = body.designSystemLocked === true;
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
      stage,
    });
    return NextResponse.json({ project }, { status: 201 });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
