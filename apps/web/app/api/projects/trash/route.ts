import { NextResponse } from 'next/server';
import {
  emptyWorkspaceTrash,
  listProjectSummariesPage,
  resolveRequestUser,
} from '@hidesign/db';
import {
  stripProjectForListSummary,
  toProjectSummaryDescriptor,
  TRASH_RETENTION_DAYS,
} from '@hidesign/shared';
import { checkWorkspacePermission } from '../../../../src/lib/authz';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const page = await listProjectSummariesPage(user.workspaceId, { trashedOnly: true });
    return NextResponse.json({
      projects: page.items.map(stripProjectForListSummary),
      summaries: page.items.map(toProjectSummaryDescriptor),
      trashedCount: page.items.length,
      retentionDays: TRASH_RETENTION_DAYS,
    });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:delete', request);
    if (denied) return denied;
    const purgedCount = await emptyWorkspaceTrash(user.workspaceId);
    return NextResponse.json({ ok: true, purgedCount });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
