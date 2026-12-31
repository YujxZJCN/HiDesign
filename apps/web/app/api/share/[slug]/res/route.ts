import { NextResponse } from 'next/server';
import { getCasBlobBuffer, getProjectByShareSlug, verifyPasswordAsync } from '@hidesign/db';
import {
  isPublicShareExpired,
  isPublicSharePinnedVersionMissing,
  SHARE_PASSCODE_HEADER_NAME,
  SHARE_UNLOCK_COOKIE_NAME,
  verifySharePasscodeUnlockToken,
} from '../../../../../src/lib/publicShare';
import { verifyPublicShareResourceAccessToken } from '../../../../../src/lib/resourceExportCompiler';

export const dynamic = 'force-dynamic';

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

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> }
) {
  const { slug } = await context.params;
  const project = await getProjectByShareSlug(slug);
  if (!project || !project.shareEnabled) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  if (isPublicShareExpired(project) || isPublicSharePinnedVersionMissing(project)) {
    return NextResponse.json({ error: 'Share link expired' }, { status: 410 });
  }

  // Enforce passcode unlock cookie / header if this public share is passcode-protected
  const passcodeHash = project.shareConfig?.passcodeHash;
  if (passcodeHash) {
    const unlockCookie = extractCookieValue(request.headers.get('cookie'), SHARE_UNLOCK_COOKIE_NAME);
    let unlocked = verifySharePasscodeUnlockToken(unlockCookie, slug, passcodeHash);
    if (!unlocked) {
      const headerPasscode = request.headers.get(SHARE_PASSCODE_HEADER_NAME)?.trim();
      if (headerPasscode) {
        unlocked = await verifyPasswordAsync(headerPasscode, passcodeHash).catch(() => false);
      }
    }
    if (!unlocked) {
      return NextResponse.json({ error: 'Share passcode required' }, { status: 401 });
    }
  }

  const url = new URL(request.url);
  const sha = (url.searchParams.get('sha') || '').trim().toLowerCase();
  const token = (url.searchParams.get('token') || '').trim();

  // Strictly verify HMAC signature, expiry, shareSlug binding, AND membership of `sha` in minimal closure!
  if (!verifyPublicShareResourceAccessToken(token, slug, sha)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const etag = `"share-sha256-${sha}"`;
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'private, max-age=3600',
      },
    });
  }

  const blob = await getCasBlobBuffer(sha);
  if (!blob) {
    return NextResponse.json({ error: 'Resource not found' }, { status: 404 });
  }

  return new Response(new Uint8Array(blob.buffer), {
    status: 200,
    headers: {
      'Content-Type': blob.mimeType,
      'Content-Length': String(blob.byteSize),
      ETag: etag,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
