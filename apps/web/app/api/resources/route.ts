import { NextResponse } from 'next/server';
import {
  createWorkspaceResource,
  listWorkspaceBrandKits,
  listWorkspaceResourceFeeds,
  listWorkspaceResources,
  listWorkspaceResourceSubscriptions,
  resolveRequestUser,
  ResourceActionError,
} from '@hidesign/db';
import {
  isWorkspaceResourceKind,
  type AudioTriggerTag,
  type ResourceLicenseType,
  type SpriteAnimationRange,
  type WorkspaceResourceKind,
} from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../src/lib/authz';
import { publishWorkspaceResourcesUpdated } from '../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_RESOURCES_BYTES,
  readJsonBodyWithLimit,
} from '../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const url = new URL(request.url);
    const projectId = url.searchParams.get('projectId')?.trim() || undefined;
    const onlyProjectTemp = url.searchParams.get('onlyProjectTemp') === '1';
    const includeAllProjectScoped = url.searchParams.get('includeProjectScoped') === '1';
    const rawKind = url.searchParams.get('kind')?.trim();
    const kind: WorkspaceResourceKind | undefined = isWorkspaceResourceKind(rawKind)
      ? rawKind
      : undefined;
    const excludeDeprecated = url.searchParams.get('excludeDeprecated') === '1';
    const includeRefCounts = url.searchParams.get('refCounts') !== '0';

    const [resources, brandKits, feeds, subscriptions] = await Promise.all([
      listWorkspaceResources({
        workspaceId: user.workspaceId,
        projectId,
        onlyProjectTemp,
        includeAllProjectScoped,
        kind,
        excludeDeprecated,
        includeRefCounts,
      }),
      listWorkspaceBrandKits(user.workspaceId, { excludeDeprecated }),
      listWorkspaceResourceFeeds(user.workspaceId),
      listWorkspaceResourceSubscriptions(user.workspaceId),
    ]);

    return NextResponse.json(
      {
        resources,
        brandKits,
        feeds,
        subscriptions,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    const actor = {
      userId: user.id,
      userName: user.name,
      role: user.role,
      isWorkspaceOwner: user.isWorkspaceOwner,
    };

    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      const rawProjectId = String(form.get('projectId') || '').trim() || null;
      const perm = rawProjectId ? 'project:write' : 'design_system:write';
      const denied = checkWorkspacePermission(user, perm, request);
      if (denied) return denied;

      const rawKind = String(form.get('kind') || '').trim();
      if (!isWorkspaceResourceKind(rawKind)) {
        return NextResponse.json(
          { error: localizeRequestError(request, '不支持的设计资源类别') },
          { status: 400 }
        );
      }

      const fileEntry = form.get('file');
      if (!fileEntry || typeof (fileEntry as Blob).arrayBuffer !== 'function') {
        return NextResponse.json(
          { error: localizeRequestError(request, '缺少有效的资源文件内容') },
          { status: 400 }
        );
      }
      const fileBlob = fileEntry as File;
      const buffer = Buffer.from(await fileBlob.arrayBuffer());
      const darkEntry = form.get('darkVariantFile');
      const darkBuffer =
        darkEntry && typeof (darkEntry as Blob).arrayBuffer === 'function'
          ? Buffer.from(await (darkEntry as Blob).arrayBuffer())
          : undefined;

      const rawName =
        String(form.get('name') || '').trim() ||
        (fileBlob.name ? fileBlob.name.replace(/\.[a-z0-9]{2,14}$/i, '') : 'Resource');

      const created = await createWorkspaceResource({
        workspaceId: user.workspaceId,
        projectId: rawProjectId,
        kind: rawKind,
        name: rawName,
        slugHint: String(form.get('slugHint') || '').trim() || undefined,
        buffer,
        mimeTypeHint: fileBlob.type || fileBlob.name,
        darkVariantBuffer: darkBuffer,
        posterDataUrl: String(form.get('posterDataUrl') || '').trim() || undefined,
        officialLocked: form.get('officialLocked') === 'true' || form.get('officialLocked') === '1',
        licenseType: (String(form.get('licenseType') || '').trim() ||
          undefined) as ResourceLicenseType | undefined,
        licenseNote: String(form.get('licenseNote') || '').trim() || undefined,
        fontFamily: String(form.get('fontFamily') || '').trim() || undefined,
        fontWeight: String(form.get('fontWeight') || '').trim() || undefined,
        fontStyle: form.get('fontStyle') === 'italic' ? 'italic' : undefined,
        autoCompressFontToWoff: form.get('autoCompressFontToWoff') !== 'false',
        actor,
      });

      publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: 'resource_created',
      resourceId: created.id,
      senderUserId: user.id,
    });

    return NextResponse.json({ resource: created }, { status: 201 });
    }

    const parsed = await readJsonBodyWithLimit<{
      projectId?: string | null;
      kind?: string;
      name?: string;
      slugHint?: string;
      dataUrl?: string;
      base64?: string;
      textContent?: string;
      mimeTypeHint?: string;
      darkVariantDataUrl?: string;
      posterDataUrl?: string;
      officialLocked?: boolean;
      licenseType?: ResourceLicenseType;
      licenseNote?: string;
      fontFamily?: string;
      fontWeight?: string;
      fontStyle?: 'normal' | 'italic';
      autoCompressFontToWoff?: boolean;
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
      invalidBodyError: '无效的设计资源上传数据',
    });
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const rawProjectId =
      typeof body.projectId === 'string' && body.projectId.trim()
        ? body.projectId.trim()
        : null;
    const perm = rawProjectId ? 'project:write' : 'design_system:write';
    const denied = checkWorkspacePermission(user, perm, request);
    if (denied) return denied;

    if (!isWorkspaceResourceKind(body.kind)) {
      return NextResponse.json(
        { error: localizeRequestError(request, '不支持的设计资源类别') },
        { status: 400 }
      );
    }

    const created = await createWorkspaceResource({
      workspaceId: user.workspaceId,
      projectId: rawProjectId,
      kind: body.kind,
      name: typeof body.name === 'string' ? body.name : '',
      slugHint: typeof body.slugHint === 'string' ? body.slugHint : undefined,
      dataUrl: typeof body.dataUrl === 'string' ? body.dataUrl : undefined,
      base64: typeof body.base64 === 'string' ? body.base64 : undefined,
      textContent: typeof body.textContent === 'string' ? body.textContent : undefined,
      mimeTypeHint: typeof body.mimeTypeHint === 'string' ? body.mimeTypeHint : undefined,
      darkVariantDataUrl:
        typeof body.darkVariantDataUrl === 'string' ? body.darkVariantDataUrl : undefined,
      posterDataUrl: typeof body.posterDataUrl === 'string' ? body.posterDataUrl : undefined,
      officialLocked: Boolean(body.officialLocked),
      licenseType: body.licenseType,
      licenseNote: typeof body.licenseNote === 'string' ? body.licenseNote : undefined,
      fontFamily: typeof body.fontFamily === 'string' ? body.fontFamily : undefined,
      fontWeight: typeof body.fontWeight === 'string' ? body.fontWeight : undefined,
      fontStyle: body.fontStyle === 'italic' ? 'italic' : undefined,
      autoCompressFontToWoff: body.autoCompressFontToWoff,
      spriteConfig: body.spriteConfig,
      audioConfig: body.audioConfig,
      actor,
    });

    publishWorkspaceResourcesUpdated(user.workspaceId, {
      action: 'resource_created',
      resourceId: created.id,
      senderUserId: user.id,
    });

    return NextResponse.json({ resource: created }, { status: 201 });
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
