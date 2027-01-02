import { NextResponse } from 'next/server';
import {
  addProjectComment,
  createNotifications,
  deleteCommentNotifications,
  getAuthMode,
  getMailerCapabilities,
  getProjectById,
  getUserUnreadNotificationCount,
  listWorkspaceMembersInternal,
  resolveRequestUser,
  sendMentionNotificationEmail,
  updateProjectAtomic,
} from '@hidesign/db';
import {
  canDeleteProjectComment,
  formatCollaboratorDisplayName,
  hasWorkspacePermission,
  resolveMentionedMembers,
  resolveRequestUiLocale,
  stripHistoricalVersionContent,
} from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../../../src/lib/authz';
import {
  API_BODY_LIMIT_PROFILE_BYTES,
  readJsonBodyWithLimit,
} from '../../../../../src/lib/requestBodyLimit';
import { resolveSafeAppOrigin } from '../../../../../src/lib/requestOrigin';
import {
  publishCollabCommentUpdate,
  publishRealtimeUserNotification,
  publishRealtimeUserNotificationsSync,
} from '../../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await context.params;
  const project = await getProjectById(id, user.workspaceId);
  if (!project) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }
  return NextResponse.json({
    comments: project.comments,
    updatedAt: project.updatedAt,
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const createDenied = checkWorkspacePermission(user, 'comment:create', request);
  if (createDenied) return createDenied;
  const { id } = await context.params;

  const parsedBody = await readJsonBodyWithLimit<{
    filePath?: string;
    author?: string;
    role?: string;
    elementId?: string;
    elementLabel?: string;
    selector?: string;
    htmlHint?: string;
    xPct?: number;
    yPct?: number;
    anchorRect?: { x: number; y: number; width: number; height: number };
    anchoredVersion?: number;
    body?: string;
    mentionedUserIds?: string[];
    collabClientId?: string;
  }>(request, {
    maxBytes: API_BODY_LIMIT_PROFILE_BYTES,
    invalidBodyError: 'Invalid JSON body',
  });
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  const body = parsedBody.data;

  const trimmedBody = body.body?.trim();
  if (!trimmedBody) {
    return NextResponse.json(
      { error: localizeRequestError(request, '评论内容不能为空') },
      { status: 400 }
    );
  }

  // In multi-account mode, enforce server-authenticated `user.name` and role label to prevent spoofing
  const reqLocale = resolveRequestUiLocale(request.headers);
  const enforceServerAuthor = getAuthMode() === 'accounts' && !user.isGuest;
  const fallbackLocalAuthor =
    reqLocale === 'en'
      ? formatCollaboratorDisplayName(user.name, 'en') || 'Me (Owner)'
      : user.name || '我 (Owner)';
  const resolvedAuthor = enforceServerAuthor
    ? (user.name || user.email || '成员').slice(0, 80)
    : (body.author?.trim() || fallbackLocalAuthor).slice(0, 80);

  const defaultRoleLabel = user.isWorkspaceOwner || user.role === 'owner'
    ? '空间所有者'
    : user.role === 'admin'
      ? '管理员'
      : user.role === 'viewer'
        ? '评审成员'
        : '协作编辑';

  const resolvedRoleLabel = enforceServerAuthor
    ? defaultRoleLabel
    : (body.role?.trim() || defaultRoleLabel).slice(0, 60);

  const isAccountsMode = getAuthMode() === 'accounts';
  const hasPotentialMention =
    trimmedBody.includes('@') ||
    (Array.isArray(body.mentionedUserIds) && body.mentionedUserIds.length > 0);
  const wsDirectory =
    isAccountsMode && !user.isGuest && hasPotentialMention
      ? await listWorkspaceMembersInternal(user.workspaceId).catch(() => ({
          workspaceName: user.workspaceName,
          members: [],
        }))
      : { workspaceName: user.workspaceName, members: [] };

  const resolvedMentions = resolveMentionedMembers({
    body: trimmedBody.slice(0, 2000),
    workspaceMembers: wsDirectory.members,
    explicitUserIds: Array.isArray(body.mentionedUserIds) ? body.mentionedUserIds : undefined,
    excludeUserId: user.isGuest ? undefined : user.id,
  });

  const updated = await addProjectComment(
    id,
    {
      filePath: body.filePath || 'index.html',
      author: resolvedAuthor,
      ...(user.isGuest ? {} : { authorUserId: user.id }),
      role: resolvedRoleLabel,
      elementId: (body.elementId || 'canvas').slice(0, 120),
      elementLabel: (
        body.elementLabel || (reqLocale === 'en' ? 'Element' : '画布元素')
      ).slice(0, 160),
      selector: body.selector ? body.selector.slice(0, 300) : undefined,
      htmlHint: body.htmlHint ? body.htmlHint.slice(0, 400) : undefined,
      xPct: body.xPct,
      yPct: body.yPct,
      anchorRect: body.anchorRect,
      anchoredVersion: body.anchoredVersion,
      body: trimmedBody.slice(0, 2000),
      visibility: 'internal',
      ...(resolvedMentions.length > 0 ? { mentions: resolvedMentions } : {}),
    },
    user.workspaceId
  );

  if (!updated) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }

  const createdComment = updated.comments[0];
  const senderClientId =
    typeof body.collabClientId === 'string' ? body.collabClientId.trim().slice(0, 80) || undefined : undefined;

  publishCollabCommentUpdate({
    workspaceId: user.workspaceId,
    projectId: updated.id,
    senderClientId,
    senderUserId: user.id,
    senderUserName: resolvedAuthor,
    comments: updated.comments,
    updatedAt: updated.updatedAt,
  });

  if (resolvedMentions.length > 0 && isAccountsMode) {
    const appBase = resolveSafeAppOrigin(request) || '';
    const projectUrl = appBase ? `${appBase}/p/${encodeURIComponent(updated.id)}` : undefined;
    const createdNotifs = await createNotifications(
      resolvedMentions.map((m) => ({
        userId: m.userId,
        workspaceId: user.workspaceId,
        workspaceName: wsDirectory.workspaceName || user.workspaceName,
        type: 'comment_mention' as const,
        title: `${resolvedAuthor} 在「${updated.name}」中 @提到了你`,
        body: trimmedBody.slice(0, 240),
        actorUserId: user.isGuest ? undefined : user.id,
        actorName: resolvedAuthor,
        projectId: updated.id,
        projectName: updated.name,
        screenFilePath: createdComment?.filePath || body.filePath || 'index.html',
        commentId: createdComment?.id,
        meta: { isPublicShare: false },
      }))
    ).catch(() => []);

    const memberEmailById = new Map(wsDirectory.members.map((m) => [m.userId, m]));
    const awaitEmailDelivery = getMailerCapabilities().mode === 'local-outbox';
    await Promise.all(
      createdNotifs.map(async (ntf) => {
        const unreadCount = await getUserUnreadNotificationCount(ntf.userId).catch(() => undefined);
        publishRealtimeUserNotification(ntf.userId, ntf, unreadCount);
        const recipient = memberEmailById.get(ntf.userId);
        if (recipient?.email) {
          const emailTask = sendMentionNotificationEmail({
            to: recipient.email,
            recipientName: recipient.name,
            actorName: resolvedAuthor,
            projectName: updated.name,
            screenFilePath: ntf.screenFilePath,
            commentBody: trimmedBody,
            projectUrl,
            locale: recipient.preferredLocale === 'en' ? 'en' : 'zh',
          }).catch(() => undefined);
          if (awaitEmailDelivery) {
            await emailTask;
          }
        }
      })
    );
  }

  const reqUrl = new URL(request.url);
  if (reqUrl.searchParams.get('compact') === '1') {
    return NextResponse.json(
      { comments: updated.comments, updatedAt: updated.updatedAt, mentions: resolvedMentions },
      { status: 201 }
    );
  }
  const lite = reqUrl.searchParams.get('lite') === '1';
  return NextResponse.json(
    {
      project: lite ? stripHistoricalVersionContent(updated) : updated,
      comments: updated.comments,
      mentions: resolvedMentions,
    },
    { status: 201 }
  );
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await context.params;

  const parsedBody = await readJsonBodyWithLimit<{
    commentId?: string;
    status?: 'open' | 'resolved_by_agent';
    delete?: boolean;
    collabClientId?: string;
  }>(request, {
    maxBytes: API_BODY_LIMIT_PROFILE_BYTES,
    invalidBodyError: 'Invalid JSON body',
  });
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.data;

  const commentId = typeof body.commentId === 'string' ? body.commentId.trim() : '';
  if (!commentId) {
    return NextResponse.json({ error: 'Missing commentId' }, { status: 400 });
  }

  const canManageAll = hasWorkspacePermission(user.role, 'comment:manage', {
    isWorkspaceOwner: user.isWorkspaceOwner,
  });

  if (body.delete) {
    // Non-admin ownership & existence validation executes atomically inside updateProjectAtomic below
    // (avoids redundant pre-read of the full project record and guarantees no TOCTOU drift).
  } else if (body.status === 'open' || body.status === 'resolved_by_agent') {
    const denied = checkWorkspacePermission(user, 'comment:manage', request);
    if (denied) return denied;
  } else {
    return NextResponse.json(
      { error: localizeRequestError(request, '缺少有效的批注操作参数') },
      { status: 400 }
    );
  }

  let deleteForbidden = false;
  let commentNotFound = false;
  const saved = await updateProjectAtomic(id, user.workspaceId, (project) => {
    if (body.delete) {
      const targetComment = project.comments.find((c) => c.id === commentId);
      if (!targetComment) {
        if (!canManageAll) {
          commentNotFound = true;
        }
        return project;
      }
      if (!canDeleteProjectComment(user, targetComment)) {
        deleteForbidden = true;
        return project;
      }
      return {
        ...project,
        comments: project.comments.filter((c) => c.id !== commentId),
      };
    }
    if (body.status === 'open' || body.status === 'resolved_by_agent') {
      const nextStatus = body.status;
      const target = project.comments.find((c) => c.id === commentId);
      if (!target || target.status === nextStatus) {
        return project;
      }
      return {
        ...project,
        comments: project.comments.map((c) =>
          c.id === commentId ? { ...c, status: nextStatus } : c
        ),
      };
    }
    return project;
  });

  if (commentNotFound) {
    return NextResponse.json({ error: 'Comment not found' }, { status: 404 });
  }
  if (deleteForbidden) {
    return NextResponse.json(
      { error: localizeRequestError(request, '当前角色仅可删除本人发表的批注'), code: 'FORBIDDEN' },
      { status: 403 }
    );
  }
  if (!saved) {
    return NextResponse.json({ error: 'Project not found' }, { status: 404 });
  }
  if (body.delete) {
    const notifCleanup = await deleteCommentNotifications(commentId, saved.id).catch(() => ({
      removedCount: 0,
      affectedUserIds: [],
    }));
    if (notifCleanup.affectedUserIds.length > 0) {
      await Promise.all(
        notifCleanup.affectedUserIds.map(async (uid) => {
          const unreadCount = await getUserUnreadNotificationCount(uid).catch(() => undefined);
          publishRealtimeUserNotificationsSync(uid, {
            unreadCount,
            deletedCommentId: commentId,
          });
        })
      );
    }
  }
  const senderClientId =
    typeof body.collabClientId === 'string'
      ? body.collabClientId.trim().slice(0, 80) || undefined
      : undefined;
  publishCollabCommentUpdate({
    workspaceId: user.workspaceId,
    projectId: saved.id,
    senderClientId,
    senderUserId: user.id,
    senderUserName: user.name,
    comments: saved.comments,
    updatedAt: saved.updatedAt,
  });
  const reqUrl = new URL(request.url);
  if (reqUrl.searchParams.get('compact') === '1') {
    return NextResponse.json({ comments: saved.comments, updatedAt: saved.updatedAt });
  }
  const lite = reqUrl.searchParams.get('lite') === '1';
  return NextResponse.json({
    project: lite ? stripHistoricalVersionContent(saved) : saved,
    comments: saved.comments,
  });
}
