import { NextResponse } from 'next/server';
import {
  instantiateShowcaseProject,
  listShowcaseBlueprints,
  resolveRequestUser,
} from '@hidesign/db';
import { resolveRequestUiLocale, stripHistoricalVersionContent } from '@hidesign/shared';
import { checkWorkspacePermission } from '../../../../src/lib/authz';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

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
    const denied = checkWorkspacePermission(user, 'project:write', request);
    if (denied) return denied;

    let body: { slug?: string; locale?: string } = {};
    const contentType = request.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const parsedBody = await readJsonBodyWithLimit<{ slug?: string; locale?: string }>(request, {
        maxBytes: API_BODY_LIMIT_AUTH_BYTES,
        invalidBodyError: 'Invalid JSON body',
      });
      if (!parsedBody.ok) return parsedBody.response;
      body = parsedBody.data;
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
