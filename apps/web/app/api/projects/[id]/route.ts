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
  isProjectTrashed,
  resolveRequestUser,
  restoreTrashedProject,
  softDeleteProject,
  updateProjectAtomic,
  updateProjectLifecycleMetadata,
  updateProjectShareSettings,
} from '@hidesign/db';
import {
  applyProjectPatch,
  isViewNavigationOnlyProjectPatch,
  normalizeProjectLifecycleStatus,
  resolveRequestUiLocale,
  stripHistoricalVersionContent,
  type ApplyProjectPatchMergeSummary,
  type ProjectPatchPayload,
} from '@hidesign/shared';
import {
  buildServerVersionActor,
  checkWorkspacePermission,
  getRequestSessionToken,
  localizeRequestError,
} from '../../../../src/lib/authz';
import {
  publishCollabProjectDeleted,
  publishCollabProjectUpdate,
  publishRealtimeUserNotificationsSync,
} from '../../../../src/lib/collabHub';
import { sanitizeWorkspaceProjectShareSecrets } from '../../../../src/lib/publicShare';
import {
  API_BODY_LIMIT_MULTIMODAL_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';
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
    const clean = sanitizeWorkspaceProjectShareSecrets(project);
    return NextResponse.json({
      project: lite ? stripHistoricalVersionContent(clean) : clean,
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
      const clean = sanitizeWorkspaceProjectShareSecrets(resolved.project);
      return NextResponse.json({
        project: lite ? stripHistoricalVersionContent(clean) : clean,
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
    const denied = checkWorkspacePermission(user, 'project:write', request);
    if (denied) return denied;
    const { id } = await context.params;
    const parsedPatch = await readJsonBodyWithLimit<
      ProjectPatchPayload & { shareConfig?: unknown }
    >(request, {
      maxBytes: API_BODY_LIMIT_MULTIMODAL_BYTES,
      invalidBodyError: 'Invalid JSON body',
    });
    if (!parsedPatch.ok) {
      return parsedPatch.response;
    }
    // Share slugs, share security controls, and soft-delete state are strictly server-managed
    const {
      shareSlug: _ignoreShareSlug,
      shareConfig: _ignoreShareConfig,
      deletedAt: _ignoreDeletedAt,
      ...safePatch
    } = parsedPatch.data as ProjectPatchPayload & { shareConfig?: unknown; deletedAt?: unknown };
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
    let wasTrashed = false;
    const isViewOnlyPatch = isViewNavigationOnlyProjectPatch(safePatch);
    const saved = await updateProjectAtomic(
      id,
      user.workspaceId,
      (existing) => {
        if (isProjectTrashed(existing)) {
          wasTrashed = true;
          return existing;
        }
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
    if (!saved || wasTrashed) {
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
        if (ck === 'stageSync' || ck === 'activeVersionByKey' || ck === 'resourceLock') {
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
    const cleanSaved = sanitizeWorkspaceProjectShareSecrets(saved);
    return NextResponse.json({
      project: lite ? stripHistoricalVersionContent(cleanSaved) : cleanSaved,
      ...(hasMergeSummary ? { mergeSummary } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: 500 });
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
    const parsedBody = await readJsonBodyWithLimit<{
      action?: string;
      shareEnabled?: boolean;
      rotateSlug?: boolean;
      pinnedVersionId?: string | null;
      passcode?: string | null;
      expiresAt?: string | null;
      allowComments?: boolean;
      exposeInternalComments?: boolean;
      lifecycleStatus?: unknown;
      folder?: string | null;
      tags?: string[] | string | null;
      collabClientId?: string;
      locale?: unknown;
    }>(request, {
      maxBytes: API_BODY_LIMIT_MULTIMODAL_BYTES,
      invalidBodyError: 'Invalid JSON body',
    });
    if (!parsedBody.ok && parsedBody.status === 413) {
      return parsedBody.response;
    }
    const body = parsedBody.ok ? parsedBody.data : {};
    const senderClientId =
      typeof body.collabClientId === 'string'
        ? body.collabClientId.trim().slice(0, 80) || undefined
        : undefined;
    if (body.action === 'duplicate') {
      const denied = checkWorkspacePermission(user, 'project:write', request);
      if (denied) return denied;
      const reqLocale = resolveRequestUiLocale(request.headers, body.locale);
      const cloned = await duplicateProject(id, user.workspaceId, { locale: reqLocale });
      if (!cloned) return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      const cleanCloned = sanitizeWorkspaceProjectShareSecrets(cloned);
      return NextResponse.json(
        { project: lite ? stripHistoricalVersionContent(cleanCloned) : cleanCloned },
        { status: 201 }
      );
    }
    if (body.action === 'restore') {
      const denied = checkWorkspacePermission(user, 'project:write', request);
      if (denied) return denied;
      const restored = await restoreTrashedProject(id, user.workspaceId);
      if (!restored) return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      const cleanRestored = sanitizeWorkspaceProjectShareSecrets(restored);
      publishCollabProjectUpdate({
        workspaceId: user.workspaceId,
        projectId: cleanRestored.id,
        senderClientId,
        senderUserId: user.id,
        senderUserName: user.name,
        updatedAt: cleanRestored.updatedAt,
        changedKeys: ['deletedAt'],
        project: cleanRestored,
      });
      return NextResponse.json({
        project: lite ? stripHistoricalVersionContent(cleanRestored) : cleanRestored,
      });
    }
    if (body.action === 'update-lifecycle') {
      const denied = checkWorkspacePermission(user, 'project:write', request);
      if (denied) return denied;
      const activeExisting = await getProjectById(id, user.workspaceId);
      if (!activeExisting) {
        return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      }
      const updated = await updateProjectLifecycleMetadata(id, user.workspaceId, {
        ...(body.lifecycleStatus !== undefined
          ? { lifecycleStatus: normalizeProjectLifecycleStatus(body.lifecycleStatus) }
          : {}),
        ...(body.folder !== undefined ? { folder: body.folder } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
      });
      if (!updated) return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      const cleanUpdated = sanitizeWorkspaceProjectShareSecrets(updated);
      publishCollabProjectUpdate({
        workspaceId: user.workspaceId,
        projectId: cleanUpdated.id,
        senderClientId,
        senderUserId: user.id,
        senderUserName: user.name,
        updatedAt: cleanUpdated.updatedAt,
        changedKeys: ['lifecycleStatus', 'folder', 'tags'],
        project: cleanUpdated,
      });
      return NextResponse.json({
        project: lite ? stripHistoricalVersionContent(cleanUpdated) : cleanUpdated,
      });
    }
    if (body.action === 'update-share') {
      const denied = checkWorkspacePermission(user, 'project:share', request);
      if (denied) return denied;
      const activeExisting = await getProjectById(id, user.workspaceId);
      if (!activeExisting) {
        return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      }
      let updated;
      try {
        updated = await updateProjectShareSettings(id, user.workspaceId, {
          shareEnabled:
            typeof body.shareEnabled === 'boolean' ? body.shareEnabled : undefined,
          rotateSlug: body.rotateSlug === true,
          ...(body.pinnedVersionId !== undefined ? { pinnedVersionId: body.pinnedVersionId } : {}),
          ...(body.passcode !== undefined ? { passcode: body.passcode } : {}),
          ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
          ...(typeof body.allowComments === 'boolean' ? { allowComments: body.allowComments } : {}),
          ...(typeof body.exposeInternalComments === 'boolean'
            ? { exposeInternalComments: body.exposeInternalComments }
            : {}),
        });
      } catch (shareErr) {
        const msg = shareErr instanceof Error ? shareErr.message : String(shareErr);
        return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: 400 });
      }
      if (!updated) return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      const cleanUpdated = sanitizeWorkspaceProjectShareSecrets(updated);
      publishCollabProjectUpdate({
        workspaceId: user.workspaceId,
        projectId: cleanUpdated.id,
        senderClientId,
        senderUserId: user.id,
        senderUserName: user.name,
        updatedAt: cleanUpdated.updatedAt,
        changedKeys: ['shareEnabled', 'shareSlug', 'shareConfig'],
        project: cleanUpdated,
      });
      return NextResponse.json({
        project: lite ? stripHistoricalVersionContent(cleanUpdated) : cleanUpdated,
      });
    }
    return NextResponse.json({ error: 'Unsupported action' }, { status: 400 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: 500 });
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:delete', request);
    if (denied) return denied;
    const { id } = await context.params;
    const url = new URL(request.url);
    const permanent = url.searchParams.get('permanent') === '1';

    await cancelProjectAgentRuns(id, user.workspaceId).catch(() => 0);
    cancelProjectTensionShuffleJobs(id, user.workspaceId);

    let deletedAt: string | undefined;
    if (permanent) {
      const ok = await deleteProject(id, user.workspaceId);
      if (!ok) {
        return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      }
    } else {
      const existing = await getProjectById(id, user.workspaceId, { includeTrashed: true });
      if (!existing) {
        return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      }
      const trashed = isProjectTrashed(existing)
        ? existing
        : await softDeleteProject(id, user.workspaceId);
      if (!trashed) {
        return NextResponse.json({ error: 'Project not found' }, { status: 404 });
      }
      deletedAt = trashed.deletedAt || undefined;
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
    return NextResponse.json({
      ok: true,
      id,
      permanent,
      ...(deletedAt ? { deletedAt } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status: 500 });
  }
}
