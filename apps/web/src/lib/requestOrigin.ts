/**
 * Unified request origin & same-origin CSRF validation utilities.
 * Uses strictly standard Web APIs (`Request`, `URL`) so it runs identically
 * in Next.js Middleware (Edge runtime), Node.js Route Handlers, and unit tests.
 */

export function isReverseProxyTrusted(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(
    (env.HIDESIGN_TRUST_PROXY_USER_HEADER || '').trim() ||
      /^(1|true|yes|on)$/i.test((env.HIDESIGN_TRUST_PROXY || '').trim())
  );
}

function parseConfiguredAppUrl(raw?: string): URL | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

export function resolveTrustedRequestHost(
  request: Pick<Request, 'headers' | 'url'>,
  env: Record<string, string | undefined> = process.env
): { host?: string; proto: 'http' | 'https' } {
  const trustProxy = isReverseProxyTrusted(env);
  const forwardedHost = trustProxy
    ? request.headers.get('x-forwarded-host')?.split(',')[0]?.trim()
    : undefined;
  const headerHost = request.headers.get('host')?.trim();
  let urlHost: string | undefined;
  let urlProto: 'http' | 'https' = 'http';
  try {
    const parsedUrl = new URL(request.url);
    urlHost = parsedUrl.host || undefined;
    if (parsedUrl.protocol === 'https:') urlProto = 'https';
  } catch {
    if (request.url.startsWith('https://')) urlProto = 'https';
  }

  const forwardedProtoRaw = trustProxy
    ? request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
    : undefined;
  const proto: 'http' | 'https' =
    forwardedProtoRaw === 'https'
      ? 'https'
      : forwardedProtoRaw === 'http'
        ? 'http'
        : urlProto;

  return {
    host: forwardedHost || headerHost || urlHost,
    proto,
  };
}

/**
 * Resolves a phishing-safe external base URL (without trailing slash) for outbound
 * emails (`@mention` notifications, password-reset links, etc.).
 *
 * Precedence:
 * 1. Explicit `HIDESIGN_APP_URL` or `NEXT_PUBLIC_APP_URL` environment variable.
 * 2. Incoming `Origin` header ONLY IF its `host` matches the request's trusted `Host`.
 * 3. Trusted `Host` header + resolved protocol (`http` / `https`), or `request.url` origin.
 */
export function resolveSafeAppOrigin(
  request: Pick<Request, 'headers' | 'url'>,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const configuredRaw = (env.HIDESIGN_APP_URL || env.NEXT_PUBLIC_APP_URL || '').trim();
  const configuredParsed = parseConfiguredAppUrl(configuredRaw);
  if (configuredParsed) {
    const cleanPath =
      configuredParsed.pathname && configuredParsed.pathname !== '/'
        ? configuredParsed.pathname.replace(/\/+$/, '')
        : '';
    return `${configuredParsed.origin}${cleanPath}`;
  }

  const { host, proto } = resolveTrustedRequestHost(request, env);

  const originHeader = request.headers.get('origin')?.trim();
  if (originHeader && /^https?:\/\//i.test(originHeader)) {
    try {
      const parsedOrigin = new URL(originHeader);
      if (host && parsedOrigin.host.toLowerCase() === host.toLowerCase()) {
        return parsedOrigin.origin;
      }
    } catch {
      // ignore malformed Origin header
    }
  }

  if (host) {
    return `${proto}://${host}`;
  }

  try {
    return new URL(request.url).origin;
  } catch {
    return undefined;
  }
}

const WRITE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface CsrfCheckResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Validates that a state-changing `/api/*` HTTP request did not originate from
 * a cross-origin browser page (CSRF defense across `none`, `password`, and `accounts` modes).
 */
export function verifySameOriginWriteRequest(
  request: Pick<Request, 'method' | 'headers' | 'url'>,
  env: Record<string, string | undefined> = process.env
): CsrfCheckResult {
  const method = (request.method || 'GET').toUpperCase();
  if (!WRITE_HTTP_METHODS.has(method)) {
    return { allowed: true };
  }

  // `/api/mcp` authenticates exclusively via explicit Personal Access Token headers (`hd_pat_...`)
  // and never reads ambient browser session cookies, so non-browser / IDE webview clients
  // (e.g. Cursor, Claude Code, Windsurf) carrying a PAT header are exempt from cookie CSRF checks.
  try {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/api/mcp') {
      const patHdr = request.headers.get('x-hidesign-pat')?.trim() || '';
      const authHdr = request.headers.get('authorization')?.trim() || '';
      if (patHdr.startsWith('hd_pat_') || /^Bearer\s+hd_pat_/i.test(authHdr)) {
        return { allowed: true };
      }
    }
  } catch {
    // fall through to standard origin checks
  }

  const allowedHosts = new Set<string>();
  const { host: trustedHost } = resolveTrustedRequestHost(request, env);
  if (trustedHost) {
    allowedHosts.add(trustedHost.toLowerCase());
  }
  const appUrl = parseConfiguredAppUrl(env.HIDESIGN_APP_URL);
  if (appUrl?.host) {
    allowedHosts.add(appUrl.host.toLowerCase());
  }
  const publicAppUrl = parseConfiguredAppUrl(env.NEXT_PUBLIC_APP_URL);
  if (publicAppUrl?.host) {
    allowedHosts.add(publicAppUrl.host.toLowerCase());
  }

  const rawOrigin = request.headers.get('origin');
  if (rawOrigin !== null) {
    const origin = rawOrigin.trim();
    if (!origin || origin.toLowerCase() === 'null' || !/^https?:\/\//i.test(origin)) {
      return { allowed: false, reason: 'Invalid or opaque Origin header on write request' };
    }
    try {
      const parsedOrigin = new URL(origin);
      if (allowedHosts.size === 0 || !allowedHosts.has(parsedOrigin.host.toLowerCase())) {
        return { allowed: false, reason: 'Origin header does not match Host' };
      }
      return { allowed: true };
    } catch {
      return { allowed: false, reason: 'Malformed Origin header' };
    }
  }

  const rawReferer = request.headers.get('referer');
  if (rawReferer !== null && rawReferer.trim() !== '') {
    try {
      const parsedReferer = new URL(rawReferer.trim());
      if (
        !/^https?:$/i.test(parsedReferer.protocol) ||
        allowedHosts.size === 0 ||
        !allowedHosts.has(parsedReferer.host.toLowerCase())
      ) {
        return { allowed: false, reason: 'Referer header does not match Host' };
      }
      return { allowed: true };
    } catch {
      return { allowed: false, reason: 'Malformed Referer header' };
    }
  }

  const secFetchSite = (request.headers.get('sec-fetch-site') || '').trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return { allowed: false, reason: 'Blocked non-same-origin browser write request' };
  }

  return { allowed: true };
}
