import { NextResponse } from 'next/server';
import {
  parseCookieHeaderLocale,
  resolveRequestUiLocale,
  translateUiText,
  UI_LOCALE_HEADER_NAME,
  type UiLocale,
} from '@hidesign/shared';

export const API_BODY_LIMIT_AUTH_BYTES = 64 * 1024; // 64 KB: login, register, password reset, public share comments, invites, BYOK
export const API_BODY_LIMIT_PROFILE_BYTES = 512 * 1024; // 512 KB: profile avatar dataUrl + comment pins
export const API_BODY_LIMIT_IMPORT_BYTES = 5 * 1024 * 1024; // 5 MB: design system bundle / URL extract
export const API_BODY_LIMIT_ASSETS_BYTES = 8 * 1024 * 1024; // 8 MB: custom design system with reference image
export const API_BODY_LIMIT_MULTIMODAL_BYTES = 20 * 1024 * 1024; // 20 MB: multimodal agent runs & full project saves
export const API_BODY_LIMIT_RESOURCES_BYTES = 36 * 1024 * 1024; // 36 MB: 25 MB CJK commercial fonts & multimedia resources
export const API_BODY_LIMIT_DEFAULT_BYTES = 1 * 1024 * 1024; // 1 MB default cap for other API writes

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Resolves the tiered maximum HTTP request body byte limit for `/api/*` write endpoints.
 * Keep synchronized with `resolveApiBodyLimitBytes` in `apps/web/server.mjs`.
 */
export function resolveApiBodyLimitBytes(pathname: string, method = 'POST'): number | null {
  const upperMethod = (method || 'GET').toUpperCase();
  if (!WRITE_METHODS.has(upperMethod)) return null;
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return null;

  if (pathname === '/api/auth/profile') {
    return API_BODY_LIMIT_PROFILE_BYTES;
  }
  if (
    pathname.startsWith('/api/auth/') ||
    pathname.startsWith('/api/share/') ||
    pathname.startsWith('/api/workspaces') ||
    pathname.startsWith('/api/settings/') ||
    pathname.startsWith('/api/notifications') ||
    pathname === '/api/collab/ticket' ||
    pathname === '/api/assets/subscriptions' ||
    /^\/api\/projects\/[^/]+\/export\/ai-transpile$/.test(pathname)
  ) {
    return API_BODY_LIMIT_AUTH_BYTES;
  }
  if (
    pathname === '/api/assets/import' ||
    pathname === '/api/assets/extract-url' ||
    pathname === '/api/mcp'
  ) {
    return API_BODY_LIMIT_IMPORT_BYTES;
  }
  if (pathname === '/api/assets' || pathname === '/api/workspace/brand-assets') {
    return API_BODY_LIMIT_ASSETS_BYTES;
  }
  if (/^\/api\/projects\/[^/]+\/(?:comments|shuffle-tension)$/.test(pathname)) {
    return API_BODY_LIMIT_PROFILE_BYTES;
  }
  if (
    pathname === '/api/resources' ||
    pathname.startsWith('/api/resources/') ||
    pathname === '/api/projects/import'
  ) {
    return API_BODY_LIMIT_RESOURCES_BYTES;
  }
  if (
    pathname.startsWith('/api/agent/') ||
    pathname === '/api/projects' ||
    pathname.startsWith('/api/projects/') ||
    pathname.startsWith('/api/collab/projects/')
  ) {
    return API_BODY_LIMIT_MULTIMODAL_BYTES;
  }
  return API_BODY_LIMIT_DEFAULT_BYTES;
}

export function resolveApiErrorLocale(headers: Headers): UiLocale {
  const explicitHeader = headers.get(UI_LOCALE_HEADER_NAME)?.trim();
  if (explicitHeader) {
    return resolveRequestUiLocale(headers);
  }
  const cookieLocale = parseCookieHeaderLocale(headers.get('cookie'));
  if (cookieLocale) {
    return cookieLocale;
  }
  const acceptLang = (headers.get('accept-language') || '').trim().toLowerCase();
  if (acceptLang.startsWith('en')) {
    return 'en';
  }
  return 'zh';
}

export function buildPayloadTooLargeResponse(request: Request, maxBytes: number): NextResponse {
  const locale = resolveApiErrorLocale(request.headers);
  const message = translateUiText('请求体超出大小限制', locale);
  return NextResponse.json(
    {
      error: message,
      code: 'PAYLOAD_TOO_LARGE',
      maxBytes,
    },
    {
      status: 413,
      headers: { 'Cache-Control': 'no-store' },
    }
  );
}

export type ReadJsonBodyResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: 400 | 413; response: NextResponse };

/**
 * Streams `request.body` chunk-by-chunk with an immediate byte ceiling check so oversized JSON
 * payloads abort with `413 Payload Too Large` BEFORE full memory buffering or `JSON.parse`.
 */
export async function readJsonBodyWithLimit<T = Record<string, unknown>>(
  request: Request,
  options?: {
    maxBytes?: number;
    requireObject?: boolean;
    allowEmptyBody?: boolean;
    invalidBodyError?: string;
  }
): Promise<ReadJsonBodyResult<T>> {
  let pathname = '/api';
  try {
    pathname = new URL(request.url, 'http://localhost').pathname;
  } catch {
    // fallback to default API limit
  }
  const maxBytes =
    options?.maxBytes ??
    resolveApiBodyLimitBytes(pathname, request.method) ??
    API_BODY_LIMIT_DEFAULT_BYTES;
  const requireObject = options?.requireObject !== false;
  const rawInvalidMsg = options?.invalidBodyError || 'Invalid JSON body';
  const resolveLocalizedInvalidMsg = () =>
    translateUiText(rawInvalidMsg, resolveApiErrorLocale(request.headers));

  const rawContentLength = request.headers.get('content-length');
  if (rawContentLength !== null) {
    const declaredLength = Number(rawContentLength);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        response: buildPayloadTooLargeResponse(request, maxBytes),
      };
    }
  }

  let rawText = '';
  if (!request.body) {
    rawText = '';
  } else {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return {
              ok: false,
              status: 413,
              response: buildPayloadTooLargeResponse(request, maxBytes),
            };
          }
          chunks.push(value);
        }
      }
    } catch {
      return {
        ok: false,
        status: 400,
        response: NextResponse.json({ error: resolveLocalizedInvalidMsg() }, { status: 400 }),
      };
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    rawText = new TextDecoder('utf-8').decode(merged);
  }

  if (options?.allowEmptyBody && rawText.trim() === '') {
    return { ok: true, data: {} as T };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      status: 400,
      response: NextResponse.json({ error: resolveLocalizedInvalidMsg() }, { status: 400 }),
    };
  }

  if (requireObject && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
    return {
      ok: false,
      status: 400,
      response: NextResponse.json({ error: resolveLocalizedInvalidMsg() }, { status: 400 }),
    };
  }

  return { ok: true, data: parsed as T };
}
