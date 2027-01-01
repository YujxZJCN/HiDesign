import { NextResponse } from 'next/server';
import {
  computeWorkspaceResourceUsageMap,
  deleteWorkspaceResource,
  getCasBlobBuffer,
  getWorkspaceResourceById,
  resolveRequestUser,
  ResourceActionError,
  updateWorkspaceResource,
} from '@hidesign/db';
import type {
  AudioTriggerTag,
  ResourceLicenseType,
  SpriteAnimationRange,
} from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../../src/lib/authz';
import { publishWorkspaceResourcesUpdated } from '../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_RESOURCES_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;
    const resource = await getWorkspaceResourceById(id, user.workspaceId);
    if (!resource) {
      return NextResponse.json(
        { error: localizeRequestError(request, '目标设计资源不存在') },
        { status: 404 }
      );
    }

    const url = new URL(request.url);
    let textContent: string | undefined;
    if (url.searchParams.get('content') === '1') {
      const isText = /^(?:application\/json|text\/|image\/svg\+xml)/i.test(resource.mimeType);
      if (isText) {
        const blob = await getCasBlobBuffer(resource.sha256);
        if (blob) {
          textContent = blob.buffer.toString('utf8');
        }
      }
    }

    return NextResponse.json(
      {
        resource,
        ...(textContent !== undefined ? { textContent } : {}),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;

    const existing = await getWorkspaceResourceById(id, user.workspaceId);
    if (!existing) {
      return NextResponse.json(
        { error: localizeRequestError(request, '目标设计资源不存在') },
        { status: 404 }
      );
    }

    const parsed = await readJsonBodyWithLimit<{
      name?: string;
      officialLocked?: boolean;
      deprecated?: boolean;
      licenseType?: ResourceLicenseType;
      licenseNote?: string | null;
      posterDataUrl?: string | null;
      promoteToWorkspace?: boolean;
      dataUrl?: string;
      textContent?: string;
      mimeTypeHint?: string;
      darkVariantDataUrl?: string;
      clearDarkVariant?: boolean;
      fontFamily?: string;
      fontWeight?: string;
      fontStyle?: 'normal' | 'italic';
      spriteConfig?: {
        frameWidth?: number;
        frameHeight?: number;
        fps?: number;
        animations?: Record<string, SpriteAnimationRange>;
      };
      audioConfig?: {
        triggerTags?: AudioTriggerTag[];
        seamlessLoop?: boolean;
      };
    }>(request, {
      maxBytes: API_BODY_LIMIT_RESOURCES_BYTES,
      invalidBodyError: '无效的设计资源更新请求',
    });
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const perm =
      existing.projectId && !body.promoteToWorkspace ? 'project:write' : 'design_system:write';
    const denied = checkWorkspacePermission(user, perm, request);
    if (denied) return denied;

    const updated = await updateWorkspaceResource({
      id,
      workspaceId: user.workspaceId,
      name: body.name,
      officialLocked: body.officialLocked,
      deprecated: body.deprecated,
      licenseType: body.licenseType,
      licenseNote: body.licenseNote,
      posterDataUrl: body.posterDataUrl,
      promoteToWorkspace: body.promoteToWorkspace,
      dataUrl: body.dataUrl,
      textContent: body.textContent,
      mimeTypeHint: body.mimeTypeHint,
      darkVariantDataUrl: body.darkVariantDataUrl,
      clearDarkVariant: body.clearDarkVariant,
      fontFamily: body.fontFamily,
      fontWeight: body.fontWeight,
      fontStyle: body.fontStyle,
      spriteConfig: body.spriteConfig,
      audioConfig: body.audioConfig,
      actor: {
        userId: user.id,
        userName: user.name,
        role: user.role,
        isWorkspaceOwner: user.isWorkspaceOwner,
      },
    });

    const usage = !updated.projectId
      ? await computeWorkspaceResourceUsageMap(user.workspaceId).catch(() => null)
      : null;
    const counts = usage?.get(updated.id);
    const enriched = counts
      ? {
          ...updated,
          projectRefCount: counts.projectRefCount,
          publicShareRefCount: counts.publicShareRefCount,
        }
      : updated;

    publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: body.promoteToWorkspace ? 'resource_promoted' : 'resource_updated',
      resourceId: updated.id,
      senderUserId: user.id,
    });

    return NextResponse.json({ resource: enriched });
  } catch (err) {
    if (err instanceof ResourceActionError) {
      return NextResponse.json(
        { error: localizeRequestError(request, err.message), code: err.code },
        { status: err.status }
      );
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 400 });
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { id } = await context.params;
    const existing = await getWorkspaceResourceById(id, user.workspaceId);
    if (!existing) {
      return NextResponse.json(
        { error: localizeRequestError(request, '目标设计资源不存在') },
        { status: 404 }
      );
    }

    const perm = existing.projectId ? 'project:write' : 'design_system:write';
    const denied = checkWorkspacePermission(user, perm, request);
    if (denied) return denied;

    const result = await deleteWorkspaceResource(id, user.workspaceId, {
      actor: {
        userId: user.id,
        userName: user.name,
        role: user.role,
        isWorkspaceOwner: user.isWorkspaceOwner,
      },
    });

    if (result.deleted) {
      publishWorkspaceResourcesUpdated(user.workspaceId, {
        action: 'resource_deleted',
        resourceId: id,
        senderUserId: user.id,
      });
    }

    return NextResponse.json({ ok: result.deleted });
  } catch (err) {
    if (err instanceof ResourceActionError) {
      return NextResponse.json(
        { error: localizeRequestError(request, err.message), code: err.code },
        { status: err.status }
      );
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 400 });
  }
}
