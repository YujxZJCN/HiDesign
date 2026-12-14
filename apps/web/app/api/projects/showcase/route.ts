import { NextResponse } from 'next/server';
import {
  instantiateShowcaseProject,
  listShowcaseBlueprints,
  resolveRequestUser,
} from '@hidesign/db';
import { resolveRequestUiLocale, stripHistoricalVersionContent } from '@hidesign/shared';
import { checkWorkspacePermission } from '../../../../src/lib/authz';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  return NextResponse.json({ showcases: listShowcaseBlueprints() });
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:write');
    if (denied) return denied;

    let body: { slug?: string; locale?: string } = {};
    const contentType = request.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const parsed: unknown = await request.json().catch(() => null);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      body = parsed as { slug?: string; locale?: string };
    }

    const locale = resolveRequestUiLocale(
      request.headers,
      body.locale === 'en' || body.locale === 'zh' ? body.locale : undefined
    );
    const lite = new URL(request.url).searchParams.get('lite') === '1';
    const created = await instantiateShowcaseProject({
      workspaceId: user.workspaceId,
      slug: typeof body.slug === 'string' ? body.slug.trim() || undefined : undefined,
      locale,
    });

    return NextResponse.json(
      { project: lite ? stripHistoricalVersionContent(created) : created },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
