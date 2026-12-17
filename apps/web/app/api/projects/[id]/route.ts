import { NextResponse } from 'next/server';
import {
  cancelProjectAgentRuns,
  cancelProjectTensionShuffleJobs,
} from '@hidesign/agent-core';
import {
  deleteProject,
  deleteProjectNotifications,
  duplicateProject,
  getAuthMode,
  getProjectById,
  getUserUnreadNotificationCount,
  resolveRequestUser,
  updateProjectAtomic,
  updateProjectShareSettings,
} from '@hidesign/db';
import {
  applyProjectPatch,
  isViewNavigationOnlyProjectPatch,
  resolveRequestUiLocale,
  stripHistoricalVersionContent,
  type ApplyProjectPatchMergeSummary,
  type ProjectPatchPayload,
} from '@hidesign/shared';
import {
  buildServerVersionActor,
  checkWorkspacePermission,
  getRequestSessionToken,
} from '../../../../src/lib/authz';
import {
  publishCollabProjectDeleted,
  publishCollabProjectUpdate,
  publishRealtimeUserNotificationsSync,
} from '../../../../src/lib/collabHub';
import { resolveAuthorizedProjectForUser } from '../../../../src/lib/workspaceBootstrap';

export const dynamic = 'force-dynamic';

const MAX_CLIENT_PATCH_SEQ_BUCKETS = 256;
const MAX_SUPERSEDED_SEQS_PER_BUCKET = 64;
const supersededPatchSeqsByClientProject = new Map<string, Set<number>>();

function getSupersededSeqSet(key: string, create: boolean): Set<number> | undefined {
  const existing = supersededPatchSeqsByClientProject.get(key);
  if (existing) {
    supersededPatchSeqsByClientProject.delete(key);
    supersededPatchSeqsByClientProject.set(key, existing);
    return existing;
  }
  if (!create) return undefined;
  if (supersededPatchSeqsByClientProject.size >= MAX_CLIENT_PATCH_SEQ_BUCKETS) {
    const oldest = supersededPatchSeqsByClientProject.keys().next().value;
    if (oldest !== undefined) supersededPatchSeqsByClientProject.delete(oldest);
  }
  const created = new Set<number>();
  supersededPatchSeqsByClientProject.set(key, created);
  return created;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await context.params;
  const url = new URL(request.url);
  const lite = url.searchParams.get('lite') === '1';
  const project = await getProjectById(id, user.workspaceId);
  if (project) {
    return NextResponse.json({
      project: lite ? stripHistoricalVersionContent(project) : project,
    });
  }
  if (url.searchParams.get('autoSwitch') === '1') {
    const sessionToken = getRequestSessionToken(request);
    const resolved = await resolveAuthorizedProjectForUser({
      projectId: id,
      user,
      authMode: getAuthMode(),
      sessionToken,
      skipCurrentWorkspaceCheck: true,
    });
    if (resolved.project) {
      return NextResponse.json({
        project: lite ? stripHistoricalVersionContent(resolved.project) : resolved.project,
        switchedWorkspace: resolved.switchedWorkspace,
        workspaceId: resolved.user.workspaceId,
        user: resolved.user,
      });
    }
  }
  return NextResponse.json({ error: 'Project not found' }, { status: 404 });
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:write');
    if (denied) return denied;
    const { id } = await context.params;
    let rawPatch: unknown;
    try {
      rawPatch = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }
    // Share slugs are strictly server-minted via POST action="update-share"
    const { shareSlug: _ignoreShareSlug, ...safePatch } = rawPatch as ProjectPatchPayload;
    const senderClientId =
      typeof safePatch.collabClientId === 'string'
        ? safePatch.collabClientId.trim().slice(0, 80) || undefined
        : undefined;
    const actor = buildServerVersionActor(user, getAuthMode());
    let mergeSummary: ApplyProjectPatchMergeSummary = {
      mergedFiles: [],
      conflictFiles: [],
      sketchCrdtMerged: false,
    };
    const reqLocale = resolveRequestUiLocale(request.headers);
    const clientSeqKey = senderClientId
      ? `${user.workspaceId}:${id}:${senderClientId}`
      : undefined;
    const incomingSeq =
      typeof safePatch.clientPatchSeq === 'number' &&
      Number.isFinite(safePatch.clientPatchSeq) &&
      safePatch.clientPatchSeq > 0
        ? Math.trunc(safePatch.clientPatchSeq)
        : undefined;
    const supersededSeqs = Array.isArray(safePatch.supersededClientPatchSeqs)
      ? safePatch.supersededClientPatchSeqs
          .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0)
          .map((n) => Math.trunc(n))
          .slice(-MAX_SUPERSEDED_SEQS_PER_BUCKET)
      : [];
    let wasSuperseded = false;
    let wasNoopViewPatch = false;
    const isViewOnlyPatch = isViewNavigationOnlyProjectPatch(safePatch);
    const saved = await updateProjectAtomic(
      id,
      user.workspaceId,
      (existing) => {
        if (clientSeqKey && (incomingSeq !== undefined || supersededSeqs.length > 0)) {
          const supSet = getSupersededSeqSet(clientSeqKey, true)!;
          if (incomingSeq !== undefined && supSet.has(incomingSeq)) {
            wasSuperseded = true;
            return existing;
          }
          if (incomingSeq !== undefined) {
            supSet.add(incomingSeq);
          }
          for (const s of supersededSeqs) {
            supSet.add(s);
          }
          while (supSet.size > MAX_SUPERSEDED_SEQS_PER_BUCKET) {
            const oldestSeq = supSet.values().next().value;
            if (oldestSeq === undefined) break;
            supSet.delete(oldestSeq);
          }
        }
        const patched = applyProjectPatch(existing, safePatch, {
          actor,
          stripNewVersionActor: !actor,
          locale: reqLocale,
          onMergeSummary: (summary) => {
            mergeSummary = summary;
          },
        });
        if (
          isViewOnlyPatch &&
          patched.activeStage === existing.activeStage &&
          patched.activeScreenFilePath === existing.activeScreenFilePath
        ) {
          wasNoopViewPatch = true;
          return existing;
        }
        return patched;
      },
      { preserveUpdatedAt: isViewOnlyPatch }
    );
    if (!saved) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }
    if (wasSuperseded) {
      return NextResponse.json({
        ok: true,
        id: saved.id,
        updatedAt: saved.updatedAt,
        superseded: true,
      });
    }
    const changedKeySet = new Set(
      Object.keys(safePatch).filter(
        (k) =>
          k !== 'collabClientId' &&
          k !== 'clientPatchSeq' &&
          k !== 'supersededClientPatchSeqs' &&
          k !== 'baseFiles' &&
          k !== 'baseProductGraph' &&
          k !== 'knownVersionIds' &&
          k !== 'clearedProjectKeys'
      )
    );
    if (Array.isArray(safePatch.clearedProjectKeys)) {
      for (const ck of safePatch.clearedProjectKeys) {
        if (ck === 'stageSync' || ck === 'activeVersionByKey') {
          changedKeySet.add(ck);
        }
      }
    }
    const changedKeys = Array.from(changedKeySet);
    if (!wasNoopViewPatch && changedKeys.length > 0) {
      publishCollabProjectUpdate({
        workspaceId: user.workspaceId,
        projectId: saved.id,
        senderClientId,
        senderUserId: user.id,
        senderUserName: user.name,
        updatedAt: saved.updatedAt,
        changedKeys,
        project: saved,
      });
    }
    const hasMergeSummary =
      mergeSummary.mergedFiles.length > 0 ||
      mergeSummary.conflictFiles.length > 0 ||
      mergeSummary.sketchCrdtMerged ||
      Boolean(mergeSummary.productGraphMerged);
    const { searchParams } = new URL(request.url);
    const compact = searchParams.get('compact') === '1';
    const lite = searchParams.get('lite') === '1';
    if (compact && !hasMergeSummary) {
      return NextResponse.json({
        ok: true,
        id: saved.id,
        updatedAt: saved.updatedAt,
      });
    }
    return NextResponse.json({
      project: lite ? stripHistoricalVersionContent(saved) : saved,
      ...(hasMergeSummary ? { mergeSummary } : {}),
    });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;
    const lite = new URL(request.url).searchParams.get('lite') === '1';
    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      shareEnabled?: boolean;
      rotateSlug?: boolean;
      collabClientId?: string;
    };
    const senderClientId =
      typeof body.collabClientId === 'string'
        ? body.collabClientId.trim().slice(0, 80) || undefined
        : undefined;
    if (body.action === 'duplicate') {
      const denied = checkWorkspacePermission(user, 'project:write');
      if (denied) return denied;
      const reqLocale = resolveRequestUiLocale(
        request.headers,
        (body as { locale?: unknown }).locale
      );
      const cloned = await duplicateProject(id, user.workspaceId, { locale: reqLocale });
      if (!cloned) return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      return NextResponse.json(
        { project: lite ? stripHistoricalVersionContent(cloned) : cloned },
        { status: 201 }
      );
    }
    if (body.action === 'update-share') {
      const denied = checkWorkspacePermission(user, 'project:share');
      if (denied) return denied;
      const updated = await updateProjectShareSettings(id, user.workspaceId, {
        shareEnabled:
          typeof body.shareEnabled === 'boolean' ? body.shareEnabled : undefined,
        rotateSlug: body.rotateSlug === true,
      });
      if (!updated) return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      publishCollabProjectUpdate({
        workspaceId: user.workspaceId,
        projectId: updated.id,
        senderClientId,
        senderUserId: user.id,
        senderUserName: user.name,
        updatedAt: updated.updatedAt,
        changedKeys: ['shareEnabled', 'shareSlug'],
        project: updated,
      });
      return NextResponse.json({
        project: lite ? stripHistoricalVersionContent(updated) : updated,
      });
    }
    return NextResponse.json({ error: 'Unsupported action' }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:delete');
    if (denied) return denied;
    const { id } = await context.params;
    await cancelProjectAgentRuns(id, user.workspaceId).catch(() => 0);
    cancelProjectTensionShuffleJobs(id, user.workspaceId);
    const ok = await deleteProject(id, user.workspaceId);
    if (!ok) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }
    const notifCleanup = await deleteProjectNotifications(id, user.workspaceId).catch(() => ({
      removedCount: 0,
      affectedUserIds: [],
    }));
    if (notifCleanup.affectedUserIds.length > 0) {
      await Promise.all(
        notifCleanup.affectedUserIds.map(async (uid) => {
          const unreadCount = await getUserUnreadNotificationCount(uid).catch(() => undefined);
          publishRealtimeUserNotificationsSync(uid, {
            unreadCount,
            deletedProjectId: id,
          });
        })
      );
    }
    publishCollabProjectDeleted({
      workspaceId: user.workspaceId,
      projectId: id,
      senderUserId: user.id,
    });
    return NextResponse.json({ ok: true, id });
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
