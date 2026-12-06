import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  addProjectComment,
  createNotifications,
  getAuthMode,
  getMailerCapabilities,
  getProjectByShareSlug,
  getUserUnreadNotificationCount,
  listWorkspaceMembersInternal,
  sendMentionNotificationEmail,
} from '@hidesign/db';
import {
  normalizeScreenFilePath,
  resolveEntryScreenFilePath,
  resolveMentionedMembers,
  resolveRequestUiLocale,
} from '@hidesign/shared';
import {
  buildPublicShareResponseData,
  sanitizePublicProject,
} from '../../../../src/lib/publicShare';
import { extractClientIp } from '../../../../src/lib/requestClientIp';
import {
  publishCollabCommentUpdate,
  publishRealtimeUserNotification,
} from '../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

const MAX_COMMENT_LENGTH = 2000;
const MAX_AUTHOR_LENGTH = 80;
const MAX_ROLE_LENGTH = 60;

function getShareCommentRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_SHARE_COMMENT_RATE_LIMIT_PER_MIN || 15);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 15;
}

export async function GET(
  _req: Request,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = await getProjectByShareSlug(slug, { requireExplicitOptIn: true });
  if (!project) {
    return NextResponse.json(
      { error: 'Share link not found or disabled' },
      { status: 404, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const payload = await buildPublicShareResponseData(project);
  return NextResponse.json(payload, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const clientIp = extractClientIp(request);
    const slugLimit = getShareCommentRateLimitPerMin();
    const [slugRl, ipRl] = await Promise.all([
      checkRateLimit(`share-comment:${slug}:${clientIp}`, slugLimit, 60),
      checkRateLimit(`share-comment-ip:${clientIp}`, Math.max(slugLimit * 2, 30), 60),
    ]);
    if (!slugRl.allowed || !ipRl.allowed) {
      const blocked = !slugRl.allowed ? slugRl : ipRl;
      const retryAfter = Math.max(1, blocked.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: '提交批注过于频繁，请稍后再试' },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': String(blocked.limit),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    const project = await getProjectByShareSlug(slug, { requireExplicitOptIn: true });
    if (!project) {
      return NextResponse.json({ error: 'Share link not found or disabled' }, { status: 404 });
    }
    let body: {
      author?: string;
      role?: string;
      filePath?: string;
      elementId?: string;
      elementLabel?: string;
      selector?: string;
      htmlHint?: string;
      xPct?: number;
      yPct?: number;
      anchorRect?: { x: number; y: number; width: number; height: number };
      text?: string;
    };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      body = parsed as typeof body;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const text = body.text?.trim();
    if (!text) {
      return NextResponse.json({ error: 'Comment text is required' }, { status: 400 });
    }
    if (text.length > MAX_COMMENT_LENGTH) {
      return NextResponse.json(
        { error: `批注内容不能超过 ${MAX_COMMENT_LENGTH} 字` },
        { status: 400 }
      );
    }

    const requestedFile = body.filePath
      ? normalizeScreenFilePath(body.filePath) || body.filePath
      : '';
    const hasFiles = Object.keys(project.files || {}).length > 0;
    const resolvedFilePath =
      requestedFile && (!hasFiles || requestedFile in project.files)
        ? requestedFile
        : resolveEntryScreenFilePath(project);

    const reqLocale = resolveRequestUiLocale(request.headers);
    const guestAuthor = (
      body.author?.trim() || (reqLocale === 'en' ? 'Guest Reviewer' : '评审访客')
    ).slice(0, MAX_AUTHOR_LENGTH);
    const isAccountsMode = getAuthMode() === 'accounts';
    const wsDirectory = isAccountsMode
      ? await listWorkspaceMembersInternal(project.workspaceId).catch(() => ({
          workspaceName: '',
          members: [],
        }))
      : { workspaceName: '', members: [] };

    const resolvedMentions = resolveMentionedMembers({
      body: text,
      workspaceMembers: wsDirectory.members,
    });

    const updated = await addProjectComment(project.id, {
      filePath: resolvedFilePath,
      author: guestAuthor,
      role: (body.role?.trim() || 'Stakeholder').slice(0, MAX_ROLE_LENGTH),
      elementId: (body.elementId || 'page-root').slice(0, 120),
      elementLabel: (
        body.elementLabel || (reqLocale === 'en' ? 'Whole Screen' : '整体页面')
      ).slice(0, 160),
      selector: body.selector ? body.selector.slice(0, 300) : undefined,
      htmlHint: body.htmlHint ? body.htmlHint.slice(0, 400) : undefined,
      xPct: body.xPct,
      yPct: body.yPct,
      anchorRect: body.anchorRect,
      anchoredVersion: project.versions.length,
      body: text,
      ...(resolvedMentions.length > 0 ? { mentions: resolvedMentions } : {}),
    });

    if (updated) {
      publishCollabCommentUpdate({
        workspaceId: updated.workspaceId,
        projectId: updated.id,
        senderUserName: guestAuthor,
        comments: updated.comments,
        updatedAt: updated.updatedAt,
      });

      if (resolvedMentions.length > 0 && isAccountsMode) {
        const createdComment = updated.comments[0];
        const originHeader = request.headers.get('origin') || '';
        const appBase =
          (process.env.HIDESIGN_APP_URL || '').trim().replace(/\/+$/, '') ||
          (originHeader && /^https?:\/\//i.test(originHeader) ? originHeader.replace(/\/+$/, '') : '');
        const projectUrl = appBase ? `${appBase}/p/${encodeURIComponent(updated.id)}` : undefined;
        const createdNotifs = await createNotifications(
          resolvedMentions.map((m) => ({
            userId: m.userId,
            workspaceId: updated.workspaceId,
            workspaceName: wsDirectory.workspaceName || undefined,
            type: 'comment_mention' as const,
            title: `${guestAuthor}（公开评审）在「${updated.name}」中 @提到了你`,
            body: text.slice(0, 240),
            actorName: guestAuthor,
            projectId: updated.id,
            projectName: updated.name,
            screenFilePath: resolvedFilePath,
            commentId: createdComment?.id,
          }))
        ).catch(() => []);

        const memberEmailById = new Map(wsDirectory.members.map((m) => [m.userId, m]));
        const awaitEmailDelivery = getMailerCapabilities().mode === 'local-outbox';
        await Promise.all(
          createdNotifs.map(async (ntf) => {
            const unreadCount = await getUserUnreadNotificationCount(ntf.userId).catch(
              () => undefined
            );
            publishRealtimeUserNotification(ntf.userId, ntf, unreadCount);
            const recipient = memberEmailById.get(ntf.userId);
            if (recipient?.email) {
              const emailTask = sendMentionNotificationEmail({
                to: recipient.email,
                recipientName: recipient.name,
                actorName: `${guestAuthor}（公开评审）`,
                projectName: updated.name,
                screenFilePath: resolvedFilePath,
                commentBody: text,
                projectUrl,
              }).catch(() => undefined);
              if (awaitEmailDelivery) {
                await emailTask;
              }
            }
          })
        );
      }
    }

    return NextResponse.json(
      { project: updated ? sanitizePublicProject(updated) : null },
      { status: 201 }
    );
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
