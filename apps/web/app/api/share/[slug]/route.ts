import { NextResponse } from 'next/server';
import { checkRateLimit } from '@hidesign/agent-core';
import {
  addProjectComment,
  createNotifications,
  getAuthMode,
  getProjectByShareSlug,
  getUserUnreadNotificationCount,
  listWorkspaceMembersInternal,
  verifyPasswordAsync,
} from '@hidesign/db';
import {
  normalizeScreenFilePath,
  resolveEntryScreenFilePath,
  resolveMentionedMembers,
  resolveRequestUiLocale,
  translateUiText,
  type ProjectRecord,
} from '@hidesign/shared';
import { isHttpsRequest } from '../../../../src/lib/authz';
import {
  publishCollabCommentUpdate,
  publishRealtimeUserNotification,
} from '../../../../src/lib/collabHub';
import {
  buildPublicShareResponseData,
  createSharePasscodeUnlockToken,
  isPublicShareExpired,
  isPublicSharePinnedVersionMissing,
  sanitizePublicProject,
  SHARE_PASSCODE_HEADER_NAME,
  SHARE_UNLOCK_COOKIE_NAME,
  verifySharePasscodeUnlockToken,
} from '../../../../src/lib/publicShare';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';
import { extractClientIp } from '../../../../src/lib/requestClientIp';

export const dynamic = 'force-dynamic';

const MAX_COMMENT_LENGTH = 2000;
const MAX_AUTHOR_LENGTH = 80;
const MAX_ROLE_LENGTH = 60;

function getShareCommentRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_SHARE_COMMENT_RATE_LIMIT_PER_MIN || 15);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 15;
}

function getSharePasscodeRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_SHARE_PASSCODE_RATE_LIMIT_PER_MIN || 8);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 8;
}

function extractCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return part.slice(eq + 1).trim();
      }
    }
  }
  return null;
}

async function isRequestAuthorizedForSharePasscode(
  request: Request,
  slug: string,
  project: ProjectRecord
): Promise<boolean> {
  const passcodeHash = project.shareConfig?.passcodeHash;
  if (!passcodeHash) return true;

  const unlockCookie = extractCookieValue(request.headers.get('cookie'), SHARE_UNLOCK_COOKIE_NAME);
  if (verifySharePasscodeUnlockToken(unlockCookie, slug, passcodeHash)) {
    return true;
  }

  const headerPasscode = request.headers.get(SHARE_PASSCODE_HEADER_NAME)?.trim();
  if (headerPasscode) {
    return verifyPasswordAsync(headerPasscode, passcodeHash).catch(() => false);
  }

  return false;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const reqLocale = resolveRequestUiLocale(request.headers);
  const project = await getProjectByShareSlug(slug, { requireExplicitOptIn: true });
  if (!project) {
    return NextResponse.json(
      { error: translateUiText('公开分享链接已关闭或失效', reqLocale) },
      { status: 404, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  if (isPublicShareExpired(project)) {
    return NextResponse.json(
      {
        error: translateUiText('该分享链接已过期', reqLocale),
        code: 'SHARE_EXPIRED',
      },
      { status: 410, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  if (isPublicSharePinnedVersionMissing(project)) {
    return NextResponse.json(
      {
        error: translateUiText('该分享链接锁定的历史版本已被删除', reqLocale),
        code: 'SHARE_PINNED_VERSION_MISSING',
      },
      { status: 410, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  const unlocked = await isRequestAuthorizedForSharePasscode(request, slug, project);
  if (!unlocked) {
    return NextResponse.json(
      {
        error: translateUiText('该分享链接受访问口令保护', reqLocale),
        code: 'SHARE_PASSCODE_REQUIRED',
        requiresPasscode: true,
      },
      { status: 401, headers: { 'Cache-Control': 'no-store' } }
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
    const reqLocale = resolveRequestUiLocale(request.headers);
    const clientIp = extractClientIp(request);

    const parsedBody = await readJsonBodyWithLimit<{
      action?: string;
      passcode?: string;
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
    }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: 'Invalid JSON body',
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;

    // Action 1: Passcode unlock (`POST /api/share/[slug]` with `{ action: 'unlock', passcode }`)
    if (body.action === 'unlock') {
      const unlockLimit = getSharePasscodeRateLimitPerMin();
      const [slugUnlockRl, ipUnlockRl] = await Promise.all([
        checkRateLimit(`share-unlock:${slug}:${clientIp}`, unlockLimit, 60),
        checkRateLimit(`share-unlock-ip:${clientIp}`, Math.max(unlockLimit * 2, 16), 60),
      ]);
      if (!slugUnlockRl.allowed || !ipUnlockRl.allowed) {
        const blocked = !slugUnlockRl.allowed ? slugUnlockRl : ipUnlockRl;
        const retryAfter = Math.max(1, blocked.resetAtEpochSec - Math.floor(Date.now() / 1000));
        return NextResponse.json(
          {
            error: translateUiText('口令验证尝试过于频繁，请稍后再试', reqLocale),
            code: 'RATE_LIMITED',
          },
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
        return NextResponse.json(
          { error: translateUiText('公开分享链接已关闭或失效', reqLocale) },
          { status: 404 }
        );
      }
      if (isPublicShareExpired(project)) {
        return NextResponse.json(
          { error: translateUiText('该分享链接已过期', reqLocale), code: 'SHARE_EXPIRED' },
          { status: 410 }
        );
      }
      if (isPublicSharePinnedVersionMissing(project)) {
        return NextResponse.json(
          {
            error: translateUiText('该分享链接锁定的历史版本已被删除', reqLocale),
            code: 'SHARE_PINNED_VERSION_MISSING',
          },
          { status: 410 }
        );
      }
      const passcodeHash = project.shareConfig?.passcodeHash;
      if (passcodeHash) {
        const candidate = typeof body.passcode === 'string' ? body.passcode.trim() : '';
        const ok = candidate
          ? await verifyPasswordAsync(candidate, passcodeHash).catch(() => false)
          : false;
        if (!ok) {
          return NextResponse.json(
            {
              error: translateUiText('访问口令不正确', reqLocale),
              code: 'INVALID_SHARE_PASSCODE',
            },
            { status: 401, headers: { 'Cache-Control': 'no-store' } }
          );
        }
      }

      const payload = await buildPublicShareResponseData(project);
      const res = NextResponse.json(
        { ok: true, ...payload },
        { headers: { 'Cache-Control': 'no-store' } }
      );
      if (passcodeHash) {
        const token = createSharePasscodeUnlockToken(slug, passcodeHash);
        res.cookies.set(SHARE_UNLOCK_COOKIE_NAME, token, {
          httpOnly: true,
          sameSite: 'lax',
          secure: isHttpsRequest(request),
          path: '/',
          maxAge: 60 * 60 * 24,
        });
      }
      return res;
    }

    // Action 2: Submit external guest review comment
    const slugLimit = getShareCommentRateLimitPerMin();
    const [slugRl, ipRl] = await Promise.all([
      checkRateLimit(`share-comment:${slug}:${clientIp}`, slugLimit, 60),
      checkRateLimit(`share-comment-ip:${clientIp}`, Math.max(slugLimit * 2, 30), 60),
    ]);
    if (!slugRl.allowed || !ipRl.allowed) {
      const blocked = !slugRl.allowed ? slugRl : ipRl;
      const retryAfter = Math.max(1, blocked.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: translateUiText('提交批注过于频繁，请稍后再试', reqLocale) },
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

    const rawProject = await getProjectByShareSlug(slug, { requireExplicitOptIn: true });
    if (!rawProject) {
      return NextResponse.json(
        { error: translateUiText('公开分享链接已关闭或失效', reqLocale) },
        { status: 404 }
      );
    }
    if (isPublicShareExpired(rawProject)) {
      return NextResponse.json(
        { error: translateUiText('该分享链接已过期', reqLocale), code: 'SHARE_EXPIRED' },
        { status: 410 }
      );
    }
    if (isPublicSharePinnedVersionMissing(rawProject)) {
      return NextResponse.json(
        {
          error: translateUiText('该分享链接锁定的历史版本已被删除', reqLocale),
          code: 'SHARE_PINNED_VERSION_MISSING',
        },
        { status: 410 }
      );
    }
    const unlocked = await isRequestAuthorizedForSharePasscode(request, slug, rawProject);
    if (!unlocked) {
      return NextResponse.json(
        {
          error: translateUiText('该分享链接受访问口令保护', reqLocale),
          code: 'SHARE_PASSCODE_REQUIRED',
          requiresPasscode: true,
        },
        { status: 401 }
      );
    }
    if (rawProject.shareConfig?.allowComments === false) {
      return NextResponse.json(
        {
          error: translateUiText('该分享链接已关闭访客批注', reqLocale),
          code: 'SHARE_COMMENTS_DISABLED',
        },
        { status: 403 }
      );
    }

    const text = body.text?.trim();
    if (!text) {
      return NextResponse.json(
        { error: translateUiText('评论内容不能为空', reqLocale) },
        { status: 400 }
      );
    }
    if (text.length > MAX_COMMENT_LENGTH) {
      return NextResponse.json(
        { error: translateUiText(`批注内容不能超过 ${MAX_COMMENT_LENGTH} 字`, reqLocale) },
        { status: 400 }
      );
    }

    const project = sanitizePublicProject(rawProject);
    const requestedFile = body.filePath
      ? normalizeScreenFilePath(body.filePath) || body.filePath
      : '';
    const hasFiles = Object.keys(project.files || {}).length > 0;
    const resolvedFilePath =
      requestedFile && (!hasFiles || requestedFile in project.files)
        ? requestedFile
        : resolveEntryScreenFilePath(project);

    const guestAuthor = (
      body.author?.trim() || (reqLocale === 'en' ? 'Guest Reviewer' : '评审访客')
    ).slice(0, MAX_AUTHOR_LENGTH);
    const isAccountsMode = getAuthMode() === 'accounts';
    const wsDirectory = isAccountsMode
      ? await listWorkspaceMembersInternal(rawProject.workspaceId).catch(() => ({
          workspaceName: '',
          members: [],
        }))
      : { workspaceName: '', members: [] };

    const resolvedMentions = resolveMentionedMembers({
      body: text,
      workspaceMembers: wsDirectory.members,
    });

    const updated = await addProjectComment(rawProject.id, {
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
      visibility: 'public',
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

      // Anonymous public share comments create quiet in-app workspace notifications ONLY —
      // NEVER dispatch external SMTP/Resend `@mention` emails from unauthenticated public visitors.
      if (resolvedMentions.length > 0 && isAccountsMode) {
        const createdComment = updated.comments[0];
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
            meta: { isPublicShare: true },
          }))
        ).catch(() => []);

        await Promise.all(
          createdNotifs.map(async (ntf) => {
            const unreadCount = await getUserUnreadNotificationCount(ntf.userId).catch(
              () => undefined
            );
            publishRealtimeUserNotification(ntf.userId, ntf, unreadCount);
          })
        );
      }
    }

    return NextResponse.json(
      { project: updated ? sanitizePublicProject(updated) : null },
      { status: 201 }
    );
  } catch (err) {
    const reqLocale = resolveRequestUiLocale(request.headers);
    const rawMsg = err instanceof Error ? err.message : '操作失败';
    return NextResponse.json({ error: translateUiText(rawMsg, reqLocale) }, { status: 500 });
  }
}
