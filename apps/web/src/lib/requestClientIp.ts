import crypto from 'node:crypto';
import { isReverseProxyTrusted } from './requestOrigin';

export const INTERNAL_SOCKET_IP_HEADER = 'x-hidesign-socket-ip';
export const INTERNAL_SOCKET_SIG_HEADER = 'x-hidesign-socket-sig';

const attachedSocketIps = new WeakMap<Request, string>();

export function getInternalSocketHmacSecret(
  env: Record<string, string | undefined> = process.env
): string {
  const existing = (env.__HIDESIGN_INTERNAL_SOCKET_SECRET || '').trim();
  if (existing) return existing;
  const generated = crypto.randomBytes(32).toString('hex');
  if (env === process.env) {
    process.env.__HIDESIGN_INTERNAL_SOCKET_SECRET = generated;
  }
  return generated;
}

export function normalizeClientIpToken(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let token = raw.trim();
  if (!token) return null;

  // Strip bracketed IPv6 with optional port: `[2001:db8::1]:44321` -> `2001:db8::1`
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']');
    if (closeIdx > 1) {
      token = token.slice(1, closeIdx);
    }
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(token)) {
    // Strip port from IPv4 `203.0.113.9:51234`
    token = token.split(':')[0]!;
  }

  // Strip IPv4-mapped IPv6 prefix `::ffff:203.0.113.9`
  if (/^::ffff:/i.test(token)) {
    token = token.slice(7);
  }

  const cleaned = token.trim().slice(0, 64);
  return cleaned || null;
}

export function signInternalSocketIp(
  ip: string,
  env: Record<string, string | undefined> = process.env
): string {
  const secret = getInternalSocketHmacSecret(env);
  return crypto.createHmac('sha256', secret).update(ip).digest('hex');
}

export function verifyInternalSocketIp(
  ip: string | null | undefined,
  signature: string | null | undefined,
  env: Record<string, string | undefined> = process.env
): string | null {
  const normIp = normalizeClientIpToken(ip);
  const sig = (signature || '').trim();
  if (!normIp || !/^[0-9a-f]{64}$/i.test(sig)) return null;
  const expected = signInternalSocketIp(normIp, env);
  const actualBuf = Buffer.from(sig, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (actualBuf.length !== expectedBuf.length) return null;
  return crypto.timingSafeEqual(actualBuf, expectedBuf) ? normIp : null;
}

/**
 * Attaches a verified direct TCP socket remote address onto a Web `Request` instance
 * (useful in direct route handler unit tests without forging proxy headers).
 */
export function attachVerifiedSocketIp<T extends Request>(request: T, remoteAddress: string): T {
  const norm = normalizeClientIpToken(remoteAddress);
  if (norm) {
    attachedSocketIps.set(request, norm);
  }
  return request;
}

function extractVerifiedDirectSocketIp(
  request: Request,
  env: Record<string, string | undefined>
): string | null {
  const weakMapped = attachedSocketIps.get(request);
  if (weakMapped) return weakMapped;
  const rawSockIp = request.headers.get(INTERNAL_SOCKET_IP_HEADER);
  const rawSockSig = request.headers.get(INTERNAL_SOCKET_SIG_HEADER);
  if (!rawSockIp || !rawSockSig) return null;
  return verifyInternalSocketIp(rawSockIp, rawSockSig, env);
}

/**
 * Extracts a bounded, anti-spoofing client IP key for rate limiting:
 * - Only trusts `X-Forwarded-For` / `X-Real-IP` when `isReverseProxyTrusted(env)` is explicitly enabled.
 * - On direct connections (`HIDESIGN_TRUST_PROXY` unset/false), completely ignores `X-Forwarded-For`
 *   and `X-Real-IP` so attackers cannot spoof random IPs to bypass auth/share rate limits, and uses
 *   the HMAC-verified real TCP socket remote address stamped by `server.mjs` so distinct direct-connect
 *   users do not lock each other out in a single shared `'local'` bucket.
 */
export function extractClientIp(
  request: Request,
  env: Record<string, string | undefined> = process.env
): string {
  if (isReverseProxyTrusted(env)) {
    const xff = request.headers.get('x-forwarded-for');
    if (xff) {
      const first = normalizeClientIpToken(xff.split(',')[0]);
      if (first) return first;
    }
    const realIp = normalizeClientIpToken(request.headers.get('x-real-ip'));
    if (realIp) return realIp;
  }

  const verifiedSocketIp = extractVerifiedDirectSocketIp(request, env);
  if (verifiedSocketIp) {
    return verifiedSocketIp;
  }

  return 'local';
}
