import { NextResponse } from 'next/server';
import {
  buildBrandKitFeedManifest,
  readAuthorizedFeedBlob,
} from '@hidesign/agent-core';
import {
  authenticatePersonalAccessToken,
  extractPatFromRequestHeaders,
  resolveRequestUser,
  ResourceActionError,
} from '@hidesign/db';
import { localizeRequestError } from '../../../../../src/lib/authz';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const url = new URL(request.url);
    const baseOrigin = `${url.protocol}//${url.host}`;
    const built = await buildBrandKitFeedManifest(slug, { baseOrigin });

    if (built.feed.visibility === 'authenticated') {
      const user = await resolveRequestUser(request);
      const rawPat = !user ? extractPatFromRequestHeaders(request.headers) : null;
      const patAuth = rawPat ? await authenticatePersonalAccessToken(rawPat) : null;
      if ((!user || user.isGuest) && !patAuth) {
        return NextResponse.json(
          { error: localizeRequestError(request, '该品牌套装订阅源需要登录鉴权后访问') },
          { status: 401 }
        );
      }
    }

    const blobSha = url.searchParams.get('blob')?.trim();
    if (blobSha) {
      const blob = await readAuthorizedFeedBlob(slug, blobSha);
      if (!blob) {
        return NextResponse.json(
          { error: localizeRequestError(request, '目标资源文件不存在或未在该订阅源中公开') },
          { status: 404 }
        );
      }
      return new Response(new Uint8Array(blob.buffer), {
        status: 200,
        headers: {
          'Content-Type': blob.mimeType || 'application/octet-stream',
          'Content-Length': String(blob.buffer.byteLength),
          'Cache-Control': 'public, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    return NextResponse.json(built.manifest, {
      headers: {
        'Cache-Control': 'no-store',
      },
    });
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
