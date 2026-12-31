import { NextResponse } from 'next/server';
import {
  getCasBlobBuffer,
  listWorkspaceResources,
  resolveRequestUser,
} from '@hidesign/db';
import { localizeRequestError } from '../../../../../src/lib/authz';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ sha256: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { sha256: rawSha } = await context.params;
    const sha256 = (rawSha || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      return NextResponse.json(
        { error: localizeRequestError(request, '无效的资源内容哈希 (SHA-256)') },
        { status: 400 }
      );
    }

    // Strict workspace isolation: verify at least one resource (current, darkVariant, or historical version)
    // in the caller's workspace references this CAS SHA-256 digest before streaming bytes.
    const url = new URL(request.url);
    const projectId = url.searchParams.get('projectId')?.trim() || undefined;
    const wsResources = await listWorkspaceResources({
      workspaceId: user.workspaceId,
      projectId,
      includeAllProjectScoped: !projectId,
    });

    const authorized = wsResources.some(
      (r) =>
        r.sha256 === sha256 ||
        r.darkVariantSha256 === sha256 ||
        Boolean((r.history || []).some((h) => h.sha256 === sha256 || h.darkVariantSha256 === sha256))
    );
    if (!authorized) {
      return NextResponse.json(
        { error: localizeRequestError(request, '目标设计资源不存在') },
        { status: 404 }
      );
    }

    const etag = `"sha256-${sha256}"`;
    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: etag,
          'Cache-Control': 'private, max-age=31536000, immutable',
        },
      });
    }

    const blob = await getCasBlobBuffer(sha256);
    if (!blob) {
      return NextResponse.json(
        { error: localizeRequestError(request, '引用的底层 CAS 资源块不存在') },
        { status: 404 }
      );
    }

    return new Response(new Uint8Array(blob.buffer), {
      status: 200,
      headers: {
        'Content-Type': blob.mimeType,
        'Content-Length': String(blob.byteSize),
        ETag: etag,
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}
