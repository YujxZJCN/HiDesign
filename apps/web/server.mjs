import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import next from 'next';
import { getCollabRuntime } from './src/lib/collabRuntime.mjs';
import { upgradeHttpToWebSocket } from './src/lib/wsCodec.mjs';

const CA_ENV_KEYS = [
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'PIP_CERT',
  'GIT_SSL_CAINFO',
  'AWS_CA_BUNDLE',
  'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
  'npm_config_cafile',
];
const PEM_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\r\n]+[\s\S]+?-----END CERTIFICATE-----/g;

function sanitizeStartupTlsEnvironment() {
  for (const key of CA_ENV_KEYS) {
    const val = process.env[key]?.trim();
    if (!val) continue;
    try {
      const st = fs.statSync(val);
      if (!st.isFile() || st.size <= 0) delete process.env[key];
    } catch {
      delete process.env[key];
    }
  }
  if (process.env.SSL_CERT_DIR?.trim()) {
    const validDirs = process.env.SSL_CERT_DIR
      .split(path.delimiter)
      .map((d) => d.trim())
      .filter((d) => {
        if (!d) return false;
        try {
          return fs.statSync(d).isDirectory();
        } catch {
          return false;
        }
      });
    if (validDirs.length > 0) process.env.SSL_CERT_DIR = validDirs.join(path.delimiter);
    else delete process.env.SSL_CERT_DIR;
  }

  const readPems = (fp) => {
    if (!fp) return [];
    try {
      return (fs.readFileSync(fp, 'utf8').match(PEM_BLOCK_RE) || []).map((b) => b.trim());
    } catch {
      return [];
    }
  };
  const sslFile = process.env.SSL_CERT_FILE?.trim();
  const sslPems = readPems(sslFile);
  const extraPems = readPems(process.env.NODE_EXTRA_CA_CERTS?.trim());

  if (sslFile && sslPems.length < 20) {
    if (sslPems.length > 0 && !process.env.NODE_EXTRA_CA_CERTS) {
      process.env.NODE_EXTRA_CA_CERTS = sslFile;
    }
    delete process.env.SSL_CERT_FILE;
  }

  if (typeof tls.setDefaultCACertificates === 'function' && typeof tls.getCACertificates === 'function') {
    try {
      const merged = new Set([
        ...(tls.getCACertificates('bundled') || []),
        ...(tls.getCACertificates('extra') || []),
        ...sslPems,
        ...extraPems,
      ]);
      if (merged.size > 0) {
        tls.setDefaultCACertificates(Array.from(merged));
      }
    } catch {
      // ignore if restricted by runtime flags
    }
  }
}

async function stripDeadLoopbackProxiesAtBoot() {
  const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  const checked = new Map();
  let strippedAny = false;
  for (const key of proxyKeys) {
    const raw = process.env[key]?.trim();
    if (!raw) continue;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const isLoopback =
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1' ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
    if (!isLoopback) continue;
    const defaultPort =
      parsed.protocol === 'https:'
        ? 443
        : parsed.protocol === 'socks5:' ||
            parsed.protocol === 'socks5h:' ||
            parsed.protocol === 'socks:'
          ? 1080
          : 80;
    const port = Number(parsed.port || defaultPort);
    const k = `${host}:${port}`;
    if (!checked.has(k)) {
      const alive = await new Promise((resolve) => {
        const sock = net.connect({ host, port });
        const done = (ok) => {
          sock.destroy();
          resolve(ok);
        };
        sock.setTimeout(200);
        sock.once('connect', () => done(true));
        sock.once('timeout', () => done(false));
        sock.once('error', () => done(false));
      });
      checked.set(k, alive);
    }
    if (!checked.get(k)) {
      delete process.env[key];
      strippedAny = true;
    }
  }
  if (
    strippedAny &&
    process.env.NODE_EXTRA_CA_CERTS &&
    /[\\/]proxy_cert_\d+\.pem$/i.test(process.env.NODE_EXTRA_CA_CERTS.trim())
  ) {
    delete process.env.NODE_EXTRA_CA_CERTS;
  }
}

sanitizeStartupTlsEnvironment();

// Guard against Node 25's stub global `localStorage` when invoked without `--no-experimental-webstorage`
if (
  'localStorage' in globalThis &&
  typeof globalThis.localStorage !== 'undefined' &&
  typeof globalThis.localStorage?.getItem !== 'function'
) {
  try {
    Reflect.deleteProperty(globalThis, 'localStorage');
  } catch {
    // ignore if non-configurable
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveDefaultServerHostname(env = process.env) {
  const explicitHost = (env.HOSTNAME || '').trim();
  if (explicitHost) return explicitHost;
  const rawMode = (env.HIDESIGN_AUTH_MODE || 'none').trim().toLowerCase();
  const isAuthenticatedMode = rawMode === 'password' || rawMode === 'accounts';
  return isAuthenticatedMode ? '0.0.0.0' : '127.0.0.1';
}

export function parseCliArgs(argv, env = process.env) {
  let dev = env.NODE_ENV !== 'production';
  let port = Number(env.PORT || 3000);
  let hostname = resolveDefaultServerHostname(env);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dev') dev = true;
    else if (arg === '--prod' || arg === '--start') dev = false;
    else if ((arg === '-p' || arg === '--port') && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) port = Math.floor(parsed);
    } else if ((arg === '-H' || arg === '--hostname') && argv[i + 1]) {
      hostname = argv[++i];
    }
  }
  return { dev, port, hostname };
}

const WRITE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const INTERNAL_SOCKET_IP_HEADER = 'x-hidesign-socket-ip';
const INTERNAL_SOCKET_SIG_HEADER = 'x-hidesign-socket-sig';

function getInternalSocketSecret(env = process.env) {
  if (!env.__HIDESIGN_INTERNAL_SOCKET_SECRET) {
    env.__HIDESIGN_INTERNAL_SOCKET_SECRET = crypto.randomBytes(32).toString('hex');
  }
  return env.__HIDESIGN_INTERNAL_SOCKET_SECRET;
}

export function normalizeIncomingSocketIp(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let token = raw.trim();
  if (!token) return '';
  if (token.startsWith('[')) {
    const endIdx = token.indexOf(']');
    if (endIdx > 1) token = token.slice(1, endIdx);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(token)) {
    token = token.split(':')[0];
  }
  if (/^::ffff:/i.test(token)) {
    token = token.slice(7);
  }
  return token.trim().slice(0, 64);
}

export function stampVerifiedSocketIpHeader(req, env = process.env) {
  // Always strip any externally supplied internal socket headers to prevent forgery
  delete req.headers[INTERNAL_SOCKET_IP_HEADER];
  delete req.headers[INTERNAL_SOCKET_SIG_HEADER];

  const trustProxy = Boolean(
    (env.HIDESIGN_TRUST_PROXY_USER_HEADER || '').trim() ||
      /^(1|true|yes|on)$/i.test((env.HIDESIGN_TRUST_PROXY || '').trim())
  );
  if (!trustProxy) {
    delete req.headers['x-forwarded-for'];
    delete req.headers['x-real-ip'];
  }

  const sockIp = normalizeIncomingSocketIp(req.socket?.remoteAddress);
  if (sockIp) {
    const secret = getInternalSocketSecret(env);
    req.headers[INTERNAL_SOCKET_IP_HEADER] = sockIp;
    req.headers[INTERNAL_SOCKET_SIG_HEADER] = crypto
      .createHmac('sha256', secret)
      .update(sockIp)
      .digest('hex');
  }
}

export function resolveServerRequestLocale(headers = {}) {
  const explicitHeader = String(headers['x-hidesign-locale'] || '').trim().toLowerCase();
  if (explicitHeader.startsWith('en')) return 'en';
  if (explicitHeader.startsWith('zh')) return 'zh';

  const cookieStr = String(headers.cookie || '');
  const cookieMatch = cookieStr.match(/(?:^|;\s*)hidesign_locale=([^;]+)/);
  if (cookieMatch) {
    try {
      const val = decodeURIComponent(cookieMatch[1].trim()).toLowerCase();
      if (val.startsWith('en')) return 'en';
      if (val.startsWith('zh')) return 'zh';
    } catch {
      // ignore malformed cookie
    }
  }

  const acceptLang = String(headers['accept-language'] || '').trim().toLowerCase();
  if (acceptLang.startsWith('en')) return 'en';
  return 'zh';
}

export function resolveServerApiBodyLimitBytes(pathname, method = 'POST') {
  const upperMethod = String(method || 'GET').toUpperCase();
  if (!WRITE_HTTP_METHODS.has(upperMethod)) return null;
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return null;

  if (pathname === '/api/auth/profile') return 512 * 1024;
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
    return 64 * 1024;
  }
  if (
    pathname === '/api/assets/import' ||
    pathname === '/api/assets/extract-url' ||
    pathname === '/api/mcp'
  ) {
    return 5 * 1024 * 1024;
  }
  if (pathname === '/api/assets' || pathname === '/api/workspace/brand-assets') {
    return 8 * 1024 * 1024;
  }
  if (/^\/api\/projects\/[^/]+\/(?:comments|shuffle-tension)$/.test(pathname)) {
    return 512 * 1024;
  }
  if (
    pathname === '/api/resources' ||
    pathname.startsWith('/api/resources/') ||
    pathname === '/api/projects/import'
  ) {
    return 36 * 1024 * 1024;
  }
  if (
    pathname.startsWith('/api/agent/') ||
    pathname === '/api/projects' ||
    pathname.startsWith('/api/projects/') ||
    pathname.startsWith('/api/collab/projects/')
  ) {
    return 20 * 1024 * 1024;
  }
  return 1 * 1024 * 1024;
}

function sendPayloadTooLarge(res, reqHeaders, maxBytes, onFlushed) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    if (typeof onFlushed === 'function') onFlushed();
    return;
  }
  const isEn = resolveServerRequestLocale(reqHeaders) === 'en';
  let flushed = false;
  const done = () => {
    if (flushed) return;
    flushed = true;
    if (typeof onFlushed === 'function') onFlushed();
  };
  const fallbackTimer = setTimeout(done, 120);
  fallbackTimer.unref?.();
  res.writeHead(413, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'close',
  });
  res.end(
    JSON.stringify({
      error: isEn ? 'Request payload exceeds size limit' : '请求体超出大小限制',
      code: 'PAYLOAD_TOO_LARGE',
      maxBytes,
    }),
    () => {
      clearTimeout(fallbackTimer);
      done();
    }
  );
}

/**
 * Enforces tiered streaming request-body byte ceilings on Node `IncomingMessage` without
 * prematurely switching `req` into flowing mode before Next.js attaches its reader.
 * Returns `true` when immediately rejected via `Content-Length` (`413` already sent).
 */
export function guardIncomingRequestBodyBytes(req, res) {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname;
  } catch {
    return false;
  }
  const maxBytes = resolveServerApiBodyLimitBytes(pathname, req.method);
  if (maxBytes === null) return false;

  const rawCl = req.headers['content-length'];
  if (rawCl !== undefined) {
    const declared = Number(rawCl);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause?.();
      sendPayloadTooLarge(res, req.headers, maxBytes, () => {
        if (!req.destroyed) req.destroy();
      });
      return true;
    }
  }

  let receivedBytes = 0;
  let abortedForLimit = false;
  const origEmit = req.emit.bind(req);
  req.emit = function patchedEmit(event, ...args) {
    if (abortedForLimit && (event === 'data' || event === 'readable')) {
      return false;
    }
    if (event === 'data' && args[0] != null) {
      const chunk = args[0];
      const len = Buffer.isBuffer(chunk)
        ? chunk.length
        : typeof chunk === 'string'
          ? Buffer.byteLength(chunk)
          : Number(chunk?.byteLength || 0);
      receivedBytes += len;
      if (receivedBytes > maxBytes) {
        abortedForLimit = true;
        req.pause?.();
        sendPayloadTooLarge(res, req.headers, maxBytes, () => {
          if (!req.destroyed) req.destroy();
        });
        origEmit('end');
        return false;
      }
    }
    return origEmit(event, ...args);
  };
  return false;
}

function extractAllowedHostsForHttp(req, env = process.env) {
  const trustProxy = Boolean(
    (env.HIDESIGN_TRUST_PROXY_USER_HEADER || '').trim() ||
      /^(1|true|yes|on)$/i.test((env.HIDESIGN_TRUST_PROXY || '').trim())
  );
  const forwardedHost = trustProxy
    ? String(req.headers['x-forwarded-host'] || '')
        .split(',')[0]
        .trim()
    : '';
  const host = String(req.headers.host || '').trim();
  const allowed = new Set();
  const primary = forwardedHost || host;
  if (primary) allowed.add(primary.toLowerCase());
  for (const cfgKey of ['HIDESIGN_APP_URL', 'NEXT_PUBLIC_APP_URL']) {
    const val = String(env[cfgKey] || '').trim();
    if (val && /^https?:\/\//i.test(val)) {
      try {
        allowed.add(new URL(val).host.toLowerCase());
      } catch {
        // ignore malformed URL env
      }
    }
  }
  return allowed;
}

export function isSameOriginHttpWriteAllowed(req, env = process.env) {
  const method = String(req.method || 'GET').toUpperCase();
  if (!WRITE_HTTP_METHODS.has(method)) return true;

  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname;
  } catch {
    return false;
  }
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return true;

  const allowedHosts = extractAllowedHostsForHttp(req, env);
  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    const origin = String(rawOrigin).trim();
    if (!origin || origin.toLowerCase() === 'null' || !/^https?:\/\//i.test(origin)) {
      return false;
    }
    try {
      const parsed = new URL(origin);
      return allowedHosts.size > 0 && allowedHosts.has(parsed.host.toLowerCase());
    } catch {
      return false;
    }
  }

  const rawReferer = req.headers.referer;
  if (rawReferer !== undefined && String(rawReferer).trim() !== '') {
    try {
      const parsed = new URL(String(rawReferer).trim());
      if (!/^https?:$/i.test(parsed.protocol)) return false;
      return allowedHosts.size > 0 && allowedHosts.has(parsed.host.toLowerCase());
    } catch {
      return false;
    }
  }

  const secFetchSite = String(req.headers['sec-fetch-site'] || '')
    .trim()
    .toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }

  return true;
}

export function isOriginAllowedForUpgrade(req, env = process.env) {
  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) return true; // Non-browser WS clients without Origin header
  const origin = String(rawOrigin).trim();
  if (!origin || origin.toLowerCase() === 'null' || !/^https?:\/\//i.test(origin)) {
    return false;
  }
  const allowedHosts = extractAllowedHostsForHttp(req, env);
  if (allowedHosts.size === 0) return false;
  try {
    const parsedOrigin = new URL(origin);
    return allowedHosts.has(parsedOrigin.host.toLowerCase());
  } catch {
    return false;
  }
}

async function main() {
  await stripDeadLoopbackProxiesAtBoot();
  const { dev, port, hostname } = parseCliArgs(process.argv.slice(2));
  const runtime = getCollabRuntime();
  runtime.wsServerEnabled = true;

  const nextApp = next({
    dev,
    dir: __dirname,
    hostname,
    port,
  });

  await nextApp.prepare();
  const handle = nextApp.getRequestHandler();
  // NextCustomServer exposes the active dev HMR + router upgrade handler on `.upgradeHandler`
  // (`getInit().upgradeHandler`); `.getUpgradeHandler()` delegates to the inner server which misses
  // `/_next/webpack-hmr` in dev mode and stalls browser WebSocket queues.
  const nextUpgrade =
    typeof nextApp.upgradeHandler === 'function'
      ? nextApp.upgradeHandler
      : nextApp.getUpgradeHandler();

  // Prevent NextCustomServer from registering a duplicate raw 'upgrade' listener that collides with /api/collab/ws
  if (nextApp && typeof nextApp === 'object' && 'didWebSocketSetup' in nextApp) {
    nextApp.didWebSocketSetup = true;
  }

  const server = http.createServer((req, res) => {
    stampVerifiedSocketIpHeader(req);
    if (!isSameOriginHttpWriteAllowed(req)) {
      const isEn = resolveServerRequestLocale(req.headers) === 'en';
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          error: isEn
            ? 'Cross-origin request blocked by security policy (Origin/Host mismatch)'
            : '跨站请求已被安全策略拦截（Origin/Host 不同源）',
          code: 'CSRF_ORIGIN_MISMATCH',
        })
      );
      return;
    }
    if (guardIncomingRequestBodyBytes(req, res)) {
      return;
    }
    void handle(req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    let urlObj = null;
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      pathname = urlObj.pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== '/api/collab/ws') {
      // Forward HMR (`/_next/webpack-hmr`) and any other Next.js upgrades cleanly
      void Promise.resolve(nextUpgrade(req, socket, head)).catch(() => {
        socket.destroy();
      });
      return;
    }

    if (!isOriginAllowedForUpgrade(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ticket = urlObj.searchParams.get('ticket') || '';
    const clientId = (urlObj.searchParams.get('clientId') || '').trim().slice(0, 80);
    const verified = runtime.verifyTicket(ticket);
    if (!verified || !clientId) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = upgradeHttpToWebSocket(req, socket, head);
    if (!ws) return;

    const initialStage = urlObj.searchParams.get('stage');
    const initialScreen = urlObj.searchParams.get('screen') || undefined;

    const leave = runtime.joinRoom({
      clientId,
      workspaceId: verified.workspaceId,
      projectId: verified.projectId,
      userId: verified.userId,
      userName: verified.userName,
      avatarUrl: verified.avatarUrl,
      role: verified.role,
      isWorkspaceOwner: verified.isWorkspaceOwner,
      canWrite: Boolean(verified.canWrite),
      color: verified.color,
      stage:
        initialStage === 'idea' || initialStage === 'sketch' || initialStage === 'prototype'
          ? initialStage
          : 'idea',
      screenFilePath: initialScreen,
      transport: 'ws',
      send: (msg, opts) => ws.sendJson(msg, opts),
      sendWsFrame: (frameBuf, opts) => ws.sendRawFrame(frameBuf, opts),
      close: (code, reason) => ws.close(code, reason),
    });

    const heartbeatTimer = setInterval(() => {
      if (!ws.isOpen) {
        clearInterval(heartbeatTimer);
        return;
      }
      ws.ping();
    }, 25_000);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    ws.onPong(() => {
      runtime.touchPeer(verified.workspaceId, verified.projectId, clientId);
    });

    ws.onMessage((rawText) => {
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        const isEn = resolveServerRequestLocale(req.headers) === 'en';
        ws.sendJson({
          type: 'error',
          code: 'INVALID_JSON',
          message: isEn ? 'Invalid message format' : '无效的消息格式',
        });
        return;
      }
      runtime.handleClientMessage(
        verified.workspaceId,
        verified.projectId,
        clientId,
        parsed,
        verified.userId
      );
    });

    ws.onClose(() => {
      clearInterval(heartbeatTimer);
      leave();
    });
  });

  server.listen(port, hostname, () => {
    const displayHost = hostname === '0.0.0.0' ? 'localhost' : hostname;
    console.log(
      `> HiDesign ready on http://${displayHost}:${port} (mode=${dev ? 'dev' : 'prod'}, ws=/api/collab/ws)`
    );
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;

    const hardForceTimer = setTimeout(() => process.exit(0), 6000);
    if (typeof hardForceTimer.unref === 'function') hardForceTimer.unref();

    const finishExit = async () => {
      try {
        if (typeof globalThis.__hidesignFlushPendingProjectStoreWrites === 'function') {
          await Promise.race([
            Promise.resolve(globalThis.__hidesignFlushPendingProjectStoreWrites()).catch(
              () => undefined
            ),
            new Promise((resolve) => {
              const t = setTimeout(resolve, 2500);
              if (typeof t.unref === 'function') t.unref();
            }),
          ]);
        }
        if (typeof globalThis.__hidesignFlushPendingProjectStoreWritesSync === 'function') {
          try {
            globalThis.__hidesignFlushPendingProjectStoreWritesSync();
          } catch {
            // ignore
          }
        }
        if (typeof globalThis.__hidesignClosePgDb === 'function') {
          await Promise.race([
            Promise.resolve(globalThis.__hidesignClosePgDb()).catch(() => undefined),
            new Promise((resolve) => {
              const t = setTimeout(resolve, 2500);
              if (typeof t.unref === 'function') t.unref();
            }),
          ]);
        }
      } finally {
        clearTimeout(hardForceTimer);
        process.exit(0);
      }
    };

    try {
      runtime.shutdown?.();
    } catch {
      // ignore
    }

    let closedServer = false;
    const onServerClosed = () => {
      if (closedServer) return;
      closedServer = true;
      clearTimeout(idleRetryTimer);
      clearTimeout(drainTimer);
      void finishExit();
    };

    server.close(onServerClosed);
    // Close already-idle HTTP keep-alive sockets immediately, and re-sweep briefly after
    // SSE streams finish flushing their closing chunk and become idle keep-alive sockets.
    server.closeIdleConnections?.();
    const idleRetryTimer = setTimeout(() => {
      server.closeIdleConnections?.();
    }, 100);
    if (typeof idleRetryTimer.unref === 'function') idleRetryTimer.unref();

    const drainTimer = setTimeout(() => {
      server.closeAllConnections?.();
      onServerClosed();
    }, 2000);
    if (typeof drainTimer.unref === 'function') drainTimer.unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  main().catch((err) => {
    console.error('Failed to start HiDesign server:', err);
    process.exit(1);
  });
}
