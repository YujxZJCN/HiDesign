import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  buildLiveSanitizedCliEnv,
  createResilientOutboundFetch,
  createSafeByokFetch,
  ensureHealthyNodeTlsStore,
  extractPemCertificatesFromText,
  formatModelErrorForUser,
  isPreResponseNetworkError,
  parseScutilProxyOutput,
   ProxyTunnelError,
  resetNetworkTransportCachesForTests,
  resolveExplicitHttpProxyFromEnv,
  sanitizeDeadProxyAndCaEnv,
  shouldBypassProxy,
  testModelConnectivity,
} from '../packages/agent-core/src/index';

function listenOnEphemeralPort(server: http.Server | https.Server | net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to resolve ephemeral port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server | https.Server | net.Server): Promise<void> {
  return new Promise((resolve) => {
    if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

async function getClosedLoopbackPort(): Promise<number> {
  const srv = net.createServer();
  const port = await listenOnEphemeralPort(srv);
  await closeServer(srv);
  return port;
}

async function generateTestTlsKeyPair(tmpDir: string): Promise<{ certPem: string; keyPem: string; certPath: string }> {
  const keyPath = path.join(tmpDir, 'test-key.pem');
  const certPath = path.join(tmpDir, 'test-cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=relay.example.test',
      '-addext',
      'subjectAltName=DNS:relay.example.test,DNS:other.example.test,DNS:localhost,IP:127.0.0.1',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' }
  );
  const [certPem, keyPem] = await Promise.all([
    fs.readFile(certPath, 'utf8'),
    fs.readFile(keyPath, 'utf8'),
  ]);
  return { certPem, keyPem, certPath };
}

test('ensureHealthyNodeTlsStore strips missing CA files, absorbs partial SSL_CERT_FILE without dropping public roots, and preserves full bundles', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-tls-store-'));
  try {
    const { certPem, certPath } = await generateTestTlsKeyPair(tmpDir);
    const singleBlocks = extractPemCertificatesFromText(certPem);
    assert.equal(singleBlocks.length, 1);

    // 1. Missing CA files & missing SSL_CERT_DIR entries are cleaned; partial 1-cert SSL_CERT_FILE
    //    is absorbed into NODE_EXTRA_CA_CERTS and cleared from SSL_CERT_FILE
    const validCertDir = path.join(tmpDir, 'certs-dir');
    await fs.mkdir(validCertDir, { recursive: true });
    const mockEnv: NodeJS.ProcessEnv = {
      SSL_CERT_FILE: certPath,
      CURL_CA_BUNDLE: path.join(tmpDir, 'does-not-exist.pem'),
      REQUESTS_CA_BUNDLE: path.join(tmpDir, 'missing-requests.pem'),
      SSL_CERT_DIR: `${path.join(tmpDir, 'missing-dir')}${path.delimiter}${validCertDir}`,
    };

    const merged = ensureHealthyNodeTlsStore(mockEnv);
    assert.equal(mockEnv.CURL_CA_BUNDLE, undefined, 'missing CURL_CA_BUNDLE must be deleted');
    assert.equal(mockEnv.REQUESTS_CA_BUNDLE, undefined, 'missing REQUESTS_CA_BUNDLE must be deleted');
    assert.equal(mockEnv.SSL_CERT_DIR, validCertDir, 'only existing SSL_CERT_DIR entries kept');
    assert.equal(
      mockEnv.SSL_CERT_FILE,
      undefined,
      '1-cert SSL_CERT_FILE must be cleared so shared-OpenSSL never drops public roots'
    );
    assert.equal(
      mockEnv.NODE_EXTRA_CA_CERTS,
      certPath,
      'valid 1-cert SSL_CERT_FILE promoted to additive NODE_EXTRA_CA_CERTS'
    );
    assert.ok(merged.length > 50, 'merged store must retain bundled public Mozilla Root CAs');
    assert.ok(merged.includes(singleBlocks[0]), 'merged store must include custom CA certificate');

    // 2. Full root bundle (>= 20 certs) in SSL_CERT_FILE is preserved intact
    const fullBundlePath = path.join(tmpDir, 'full-bundle.pem');
    const twentyFiveCerts = merged.slice(0, 25).join('\n');
    await fs.writeFile(fullBundlePath, twentyFiveCerts, 'utf8');
    const fullEnv: NodeJS.ProcessEnv = {
      SSL_CERT_FILE: fullBundlePath,
    };
    ensureHealthyNodeTlsStore(fullEnv);
    assert.equal(fullEnv.SSL_CERT_FILE, fullBundlePath, 'full >=20 cert bundle stays in SSL_CERT_FILE');
  } finally {
    resetNetworkTransportCachesForTests();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('shouldBypassProxy, parseScutilProxyOutput, and resolveExplicitHttpProxyFromEnv handle CIDR, port, wildcard, and scheme edge cases', () => {
  resetNetworkTransportCachesForTests();

  const scutilSample = `<dictionary> {
  ExceptionsList : <array> {
    0 : 192.168.0.0/16
    1 : *.corp.example.com
    2 : docs.example.org
    3 : *.local
    4 : 198.18.0.0/15
    5 : localhost
    6 : 10.0.0.0/8
  }
  ExcludeSimpleHostnames : 1
  HTTPEnable : 1
  HTTPPort : 1082
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 1082
  HTTPSProxy : 127.0.0.1
}`;

  const parsed = parseScutilProxyOutput(scutilSample);
  assert.equal(parsed.httpProxy, 'http://127.0.0.1:1082');
  assert.equal(parsed.httpsProxy, 'http://127.0.0.1:1082');
  assert.equal(parsed.excludeSimpleHostnames, true);
  assert.ok(parsed.exceptions.includes('192.168.0.0/16'));
  assert.ok(parsed.exceptions.includes('*.corp.example.com'));

  // Bypass checks: loopback, RFC1918, CIDR, wildcard domain, bare simple hostnames, port-specific NO_PROXY
  assert.equal(shouldBypassProxy(new URL('http://localhost:3000/api'), parsed.exceptions, true), true);
  assert.equal(shouldBypassProxy(new URL('http://127.0.0.1:8080/v1'), [], false), true);
  assert.equal(shouldBypassProxy(new URL('http://[::1]:8080/v1'), [], false), true);
  assert.equal(shouldBypassProxy(new URL('http://192.168.1.50:11434/v1'), parsed.exceptions, true), true);
  assert.equal(shouldBypassProxy(new URL('http://intranet-service/v1'), parsed.exceptions, true), true);
  assert.equal(shouldBypassProxy(new URL('https://pay.corp.example.com/v1'), parsed.exceptions, true), true);
  assert.equal(shouldBypassProxy(new URL('https://evilcorp.example.com/v1'), parsed.exceptions, true), false);
  assert.equal(shouldBypassProxy(new URL('https://llm-gateway.example.com/v1'), parsed.exceptions, true), false);
  assert.equal(shouldBypassProxy(new URL('https://example.com:8443/v1'), ['example.com:8443'], false), true);
  assert.equal(shouldBypassProxy(new URL('https://example.com:443/v1'), ['example.com:8443'], false), false);
  assert.equal(shouldBypassProxy(new URL('https://anything.example.com/v1'), ['*'], false), true);

  // SOCKS5 / SOCKS5h proxies are supported; non-proxy schemes (e.g. ftp://) return null gracefully
  assert.equal(
    resolveExplicitHttpProxyFromEnv(new URL('https://api.openai.com/v1'), {
      ALL_PROXY: 'socks5://127.0.0.1:1080',
    }),
    'socks5://127.0.0.1:1080'
  );
  assert.equal(
    resolveExplicitHttpProxyFromEnv(new URL('https://api.openai.com/v1'), {
      HTTPS_PROXY: 'socks5h://user:pass@127.0.0.1:7891',
    }),
    'socks5h://user:pass@127.0.0.1:7891'
  );
  assert.equal(
    resolveExplicitHttpProxyFromEnv(new URL('https://api.openai.com/v1'), {
      ALL_PROXY: 'ftp://127.0.0.1:21',
    }),
    null
  );
  assert.equal(
    resolveExplicitHttpProxyFromEnv(new URL('https://api.openai.com/v1'), {
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1',
    }),
    'http://127.0.0.1:7890/'
  );

  const socksOnlyScutil = `<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1086
  SOCKSProxy : 127.0.0.1
}`;
  const parsedSocks = parseScutilProxyOutput(socksOnlyScutil);
  assert.equal(parsedSocks.httpProxy, undefined);
  assert.equal(parsedSocks.httpsProxy, undefined);
  assert.equal(parsedSocks.socksProxy, 'socks5h://127.0.0.1:1086');
});

test('End-to-end HTTPS CONNECT proxy tunnel supports custom CA, Proxy-Authorization isolation, SSE streaming, gzip, 204, redirects, dead-proxy fallback, and macOS system proxy fallback', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-proxy-e2e-'));
  const savedSslCertFile = process.env.SSL_CERT_FILE;
  const savedExtraCa = process.env.NODE_EXTRA_CA_CERTS;
  resetNetworkTransportCachesForTests();

  const { certPem, keyPem, certPath } = await generateTestTlsKeyPair(tmpDir);

  let originHitCount = 0;
  let leakedProxyAuthToOrigin = false;
  let leakedAuthOnCrossOriginRedirect = false;

  const httpsOrigin = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    originHitCount += 1;
    if (req.headers['proxy-authorization']) {
      leakedProxyAuthToOrigin = true;
    }

    const url = new URL(req.url || '/', 'https://relay.example.test');
    if (url.pathname === '/v1/gzip-json') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const payload = JSON.stringify({
          ok: true,
          method: req.method,
          echoBody: Buffer.concat(chunks).toString('utf8'),
        });
        const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'));
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'Content-Length': String(gz.byteLength),
        });
        res.end(gz);
      });
      return;
    }

    if (url.pathname === '/v1/sse') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('data: {"delta":"Hello "}\n\n');
      setTimeout(() => {
        res.write('data: {"delta":"World"}\n\n');
        res.end('data: [DONE]\n\n');
      }, 15);
      return;
    }

    if (url.pathname === '/v1/empty-204') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === '/v1/redirect-307') {
      req.resume();
      res.writeHead(307, {
        Location: `https://relay.example.test:${originPort}/v1/gzip-json`,
      });
      res.end();
      return;
    }

    if (url.pathname === '/v1/redirect-cross-origin') {
      res.writeHead(302, {
        Location: `https://other.example.test:${originPort}/v1/check-cross-auth`,
      });
      res.end();
      return;
    }

    if (url.pathname === '/v1/check-cross-auth') {
      if (req.headers.authorization) {
        leakedAuthOnCrossOriginRedirect = true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ authPresent: Boolean(req.headers.authorization) }));
      return;
    }

    // OpenAI-compatible /v1/chat/completions mock for testModelConnectivity
    if (url.pathname === '/v1/chat/completions') {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test-1',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'gpt-5.2-pro',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'OK' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 9 },
        })
      );
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  const originPort = await listenOnEphemeralPort(httpsOrigin);

  // Real HTTP CONNECT proxy mapping relay.example.test / other.example.test -> 127.0.0.1:originPort
  let proxyConnectCount = 0;
  let requireProxyAuth = true;
  const activeTunnelSockets = new Set<net.Socket>();
  const connectProxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  connectProxy.on('connect', (req, clientSocket, head) => {
    proxyConnectCount += 1;
    activeTunnelSockets.add(clientSocket);
    clientSocket.once('close', () => activeTunnelSockets.delete(clientSocket));
    if (requireProxyAuth) {
      const expected = `Basic ${Buffer.from('proxyuser:proxypass', 'utf8').toString('base64')}`;
      if (req.headers['proxy-authorization'] !== expected) {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        clientSocket.destroy();
        return;
      }
    }
    const [, portStr] = (req.url || '').split(':');
    const upstreamPort = Number(portStr) || originPort;
    const upstream = net.connect({ host: '127.0.0.1', port: upstreamPort }, () => {
      activeTunnelSockets.add(upstream);
      upstream.once('close', () => activeTunnelSockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.byteLength > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  const proxyPort = await listenOnEphemeralPort(connectProxy);

  try {
    // Simulate broken shared-OpenSSL 1-cert SSL_CERT_FILE environment:
    // ensureHealthyNodeTlsStore must absorb certPath so TLS to relay.example.test succeeds!
    process.env.SSL_CERT_FILE = certPath;
    delete process.env.NODE_EXTRA_CA_CERTS;
    ensureHealthyNodeTlsStore();

    const authedProxyUrl = `http://proxyuser:proxypass@127.0.0.1:${proxyPort}`;
    const proxyFetch = createResilientOutboundFetch({
      env: { HTTPS_PROXY: authedProxyUrl },
    });

    // 1. POST Request with ReadableStream body -> 307 redirect -> gzip JSON response via CONNECT tunnel
    const reqObj = new Request(`https://relay.example.test:${originPort}/v1/redirect-307`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sk-test-not-logged',
      },
      body: JSON.stringify({ hello: 'tunnel' }),
    });
    const res1 = await proxyFetch(reqObj);
    assert.equal(res1.status, 200);
    const json1 = (await res1.json()) as { ok: boolean; method: string; echoBody: string };
    assert.equal(json1.ok, true);
    assert.equal(json1.method, 'POST');
    assert.equal(json1.echoBody, '{"hello":"tunnel"}');
    assert.equal(leakedProxyAuthToOrigin, false, 'Proxy-Authorization must NEVER leak to HTTPS origin');
    assert.ok(proxyConnectCount >= 2, 'both initial request and 307 hop routed through CONNECT proxy');

    // 2. Cross-origin 302 redirect strips Authorization header
    const resCross = await proxyFetch(
      `https://relay.example.test:${originPort}/v1/redirect-cross-origin`,
      {
        headers: { Authorization: 'Bearer sk-should-strip' },
      }
    );
    assert.equal(resCross.status, 200);
    const crossJson = (await resCross.json()) as { authPresent: boolean };
    assert.equal(crossJson.authPresent, false);
    assert.equal(leakedAuthOnCrossOriginRedirect, false);

    // 3. Streaming SSE over CONNECT tunnel
    const resSse = await proxyFetch(`https://relay.example.test:${originPort}/v1/sse`);
    assert.equal(resSse.status, 200);
    const sseText = await resSse.text();
    assert.match(sseText, /Hello /);
    assert.match(sseText, /World/);
    assert.match(sseText, /\[DONE\]/);

    // 4. Null-body 204 No Content response does not crash Response constructor
    const res204 = await proxyFetch(`https://relay.example.test:${originPort}/v1/empty-204`);
    assert.equal(res204.status, 204);

    // 5. Dead loopback HTTPS_PROXY falls back cleanly to macOS system proxy (or direct) before any origin bytes are sent
    requireProxyAuth = false;
    const deadPort = await getClosedLoopbackPort();
    const hitsBeforeDeadFallback = originHitCount;
    const deadEnvWithMacFallbackFetch = createResilientOutboundFetch({
      env: { HTTPS_PROXY: `http://127.0.0.1:${deadPort}` },
      directFetch: async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' }),
        });
      },
      macSystemProxyLookup: async () => `http://127.0.0.1:${proxyPort}`,
    });
    const fallbackRes = await deadEnvWithMacFallbackFetch(
      `https://relay.example.test:${originPort}/v1/gzip-json`,
      {
        method: 'POST',
        body: '{"fallback":true}',
      }
    );
    assert.equal(fallbackRes.status, 200);
    const fallbackJson = (await fallbackRes.json()) as { echoBody: string };
    assert.equal(fallbackJson.echoBody, '{"fallback":true}');
    assert.equal(
      originHitCount - hitsBeforeDeadFallback,
      1,
      'origin must receive exactly 1 POST when dead proxy failed before CONNECT'
    );

    // 6. Full testModelConnectivity + createSafeByokFetch succeeds over HTTPS proxy + custom CA
    const savedHttpsProxy = process.env.HTTPS_PROXY;
    const savedDataDir = process.env.HIDESIGN_DATA_DIR;
    const savedAuthMode = process.env.HIDESIGN_AUTH_MODE;
    try {
      process.env.HIDESIGN_DATA_DIR = tmpDir;
      process.env.HIDESIGN_AUTH_MODE = 'none';
      process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
      resetNetworkTransportCachesForTests();

      const safeFetch = createSafeByokFetch({
        env: { HIDESIGN_AUTH_MODE: 'accounts', HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      const safeRes = await safeFetch(`https://relay.example.test:${originPort}/v1/gzip-json`, {
        method: 'POST',
        body: 'ping',
      });
      assert.equal(safeRes.status, 200);

      const conn = await testModelConnectivity({
        provider: 'openai',
        model: 'gpt-5.2-pro',
        apiKey: 'sk-test-local-mock',
        baseUrl: `https://relay.example.test:${originPort}/v1`,
      });
      assert.equal(conn.ok, true);
      assert.equal(conn.visionSupported, true);
      assert.equal(conn.visionSource, 'probed');
      assert.equal(conn.replyPreview, 'OK');
    } finally {
      if (savedHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = savedHttpsProxy;
      if (savedDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
      else process.env.HIDESIGN_DATA_DIR = savedDataDir;
      if (savedAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
      else process.env.HIDESIGN_AUTH_MODE = savedAuthMode;
    }

    // 7. sanitizeDeadProxyAndCaEnv & buildLiveSanitizedCliEnv strip dead loopback proxy + ephemeral proxy_cert_*.pem
    //    while preserving live loopback proxy ports!
    const ephemeralCertPath = path.join(tmpDir, 'proxy_cert_999999.pem');
    await fs.writeFile(ephemeralCertPath, certPem, 'utf8');

    const cliEnvDead = await buildLiveSanitizedCliEnv(
      { HIDESIGN_LOCAL_MCP_TOKEN: 'tok-live' },
      {
        PATH: '/usr/bin',
        HOME: tmpDir,
        HTTPS_PROXY: `http://127.0.0.1:${deadPort}`,
        HTTP_PROXY: `http://127.0.0.1:${deadPort}`,
        SSL_CERT_FILE: ephemeralCertPath,
        CURL_CA_BUNDLE: path.join(tmpDir, 'deleted_cert.pem'),
      }
    );
    assert.equal(cliEnvDead.HTTPS_PROXY, undefined, 'dead loopback HTTPS_PROXY must be stripped');
    assert.equal(cliEnvDead.HTTP_PROXY, undefined, 'dead loopback HTTP_PROXY must be stripped');
    assert.equal(cliEnvDead.CURL_CA_BUNDLE, undefined, 'deleted CURL_CA_BUNDLE must be stripped');
    assert.equal(cliEnvDead.SSL_CERT_FILE, undefined, '1-cert SSL_CERT_FILE must be stripped');
    assert.equal(
      cliEnvDead.NODE_EXTRA_CA_CERTS,
      undefined,
      'ephemeral proxy_cert_*.pem must be cleaned when its loopback proxy died'
    );
    assert.equal(cliEnvDead.HIDESIGN_LOCAL_MCP_TOKEN, 'tok-live');

    const liveProxyEnvObj: Record<string, string | undefined> = {
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      HTTP_PROXY: 'http://proxy.corp.example:8080',
    };
    await sanitizeDeadProxyAndCaEnv(liveProxyEnvObj);
    assert.equal(
      liveProxyEnvObj.HTTPS_PROXY,
      `http://127.0.0.1:${proxyPort}`,
      'listening loopback proxy must be preserved'
    );
    assert.equal(
      liveProxyEnvObj.HTTP_PROXY,
      'http://proxy.corp.example:8080',
      'non-loopback corporate proxy must be preserved without probing'
    );
  } finally {
    if (savedSslCertFile === undefined) delete process.env.SSL_CERT_FILE;
    else process.env.SSL_CERT_FILE = savedSslCertFile;
    if (savedExtraCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
    else process.env.NODE_EXTRA_CA_CERTS = savedExtraCa;
    resetNetworkTransportCachesForTests();
    ensureHealthyNodeTlsStore();
    for (const sock of activeTunnelSockets) {
      sock.destroy();
    }
    await closeServer(connectProxy);
    await closeServer(httpsOrigin);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('formatModelErrorForUser distinguishes TLS certificate, DNS resolution, and network/proxy timeout hints cleanly', () => {
  const tlsWrapped = new TypeError('fetch failed', {
    cause: Object.assign(new Error('unable to get local issuer certificate'), {
      code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    }),
  });
  const tlsDiag = formatModelErrorForUser(tlsWrapped, 'openai', 'gpt-5.2-pro');
  assert.equal(tlsDiag.error, '连接模型接口超时或网络不可达');
  assert.match(tlsDiag.hint, /TLS 证书/);
  assert.match(tlsDiag.hint, /NODE_EXTRA_CA_CERTS/);

  const dnsWrapped = new TypeError('fetch failed', {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND typo-gateway.example.com'), {
      code: 'ENOTFOUND',
    }),
  });
  const dnsDiag = formatModelErrorForUser(dnsWrapped, 'openai', 'gpt-5.2-pro');
  assert.equal(dnsDiag.error, '连接模型接口超时或网络不可达');
  assert.match(dnsDiag.hint, /域名/);

  const timeoutDiag = formatModelErrorForUser(new Error('connect ETIMEDOUT 203.0.113.5:443'), 'openai', 'gpt-5.2-pro');
  assert.equal(timeoutDiag.error, '连接模型接口超时或网络不可达');
  assert.match(timeoutDiag.hint, /网络代理/);

  // Port numbers containing 401 / 402 / 404 / 429 / 502 MUST NEVER be misclassified as HTTP status codes
  for (const port of [54012, 54021, 8404, 54290, 55020, 4010]) {
    const portRefused = new TypeError('fetch failed', {
      cause: Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port}`), {
        code: 'ECONNREFUSED',
      }),
    });
    const diag = formatModelErrorForUser(portRefused, 'openai', 'gpt-5.2-pro');
    assert.equal(diag.error, '连接模型接口超时或网络不可达', `port ${port} must map to network error`);
  }

  // HTTP 407 Proxy Authentication Required & SOCKS5 auth errors must point to proxy credentials, NOT LLM API Key
  const proxy407 = new TypeError('fetch failed', {
    cause: new ProxyTunnelError(
      'Proxy 127.0.0.1:7890 rejected CONNECT to api.openai.com:443 with HTTP 407 (Proxy Authentication Required)',
      { beforeOriginRequest: true }
    ),
  });
  const diag407 = formatModelErrorForUser(proxy407, 'openai', 'gpt-5.2-pro');
  assert.equal(diag407.error, '连接模型接口超时或网络不可达');
  assert.match(diag407.hint, /407/);
  assert.doesNotMatch(diag407.hint, /API Key/);

  // Proxy CONNECT 502 must report proxy tunnel failure rather than upstream LLM 5xx
  const proxy502 = new ProxyTunnelError(
    'Proxy 127.0.0.1:7890 rejected CONNECT to api.openai.com:443 with HTTP 502',
    { beforeOriginRequest: true }
  );
  const diag502 = formatModelErrorForUser(proxy502, 'openai', 'gpt-5.2-pro');
  assert.equal(diag502.error, '连接模型接口超时或网络不可达');
  assert.match(diag502.hint, /代理/);

  // TLS connection timeout over proxy must NOT falsely blame X.509 certificate verification
  const tlsTimeout = new Error('TLS connection to api.openai.com over proxy timed out');
  const diagTlsTimeout = formatModelErrorForUser(tlsTimeout, 'openai', 'gpt-5.2-pro');
  assert.equal(diagTlsTimeout.error, '连接模型接口超时或网络不可达');
  assert.doesNotMatch(diagTlsTimeout.hint, /NODE_EXTRA_CA_CERTS/);
});

test('Adversarial proxy edge cases: plain HTTP proxy forwarding, HEAD, redirect manual/error modes, AbortSignal, CONNECT 502 fallback, and no duplicate POST after origin reset', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-proxy-adv-'));
  const savedExtraCa = process.env.NODE_EXTRA_CA_CERTS;
  resetNetworkTransportCachesForTests();

  const { certPem, keyPem, certPath } = await generateTestTlsKeyPair(tmpDir);
  process.env.NODE_EXTRA_CA_CERTS = certPath;
  ensureHealthyNodeTlsStore();

  let httpsOriginPostCount = 0;
  const httpsResetOrigin = https.createServer({ key: keyPem, cert: certPem }, (req, _res) => {
    httpsOriginPostCount += 1;
    req.on('data', () => {});
    req.on('end', () => {
      // Simulate origin crashing AFTER receiving POST body
      req.socket.destroy();
    });
  });
  const resetOriginPort = await listenOnEphemeralPort(httpsResetOrigin);

  const activeSockets = new Set<net.Socket>();
  let rejectConnectWith502 = false;
  let receivedPlainHttpProxyAuth = '';

  const mixedProxy = http.createServer((req, res) => {
    receivedPlainHttpProxyAuth = String(req.headers['proxy-authorization'] || '');
    if (req.url?.includes('/redirect-plain')) {
      res.writeHead(302, { Location: 'http://plain.example.test/ok' });
      res.end();
      return;
    }
    if (req.url?.includes('/slow-stream')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('chunk-1\n');
      const t = setTimeout(() => res.end('chunk-2\n'), 5000);
      res.once('close', () => clearTimeout(t));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Method': req.method || '' });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(JSON.stringify({ proxiedUrl: req.url, host: req.headers.host }));
  });

  mixedProxy.on('connect', (_req, clientSocket, head) => {
    activeSockets.add(clientSocket);
    clientSocket.once('close', () => activeSockets.delete(clientSocket));
    if (rejectConnectWith502) {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect({ host: '127.0.0.1', port: resetOriginPort }, () => {
      activeSockets.add(upstream);
      upstream.once('close', () => activeSockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.byteLength > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  const mixedProxyPort = await listenOnEphemeralPort(mixedProxy);

  try {
    let directFallbackCalls = 0;
    const f = createResilientOutboundFetch({
      env: {
        HTTP_PROXY: `http://u1:p1@127.0.0.1:${mixedProxyPort}`,
        HTTPS_PROXY: `http://127.0.0.1:${mixedProxyPort}`,
      },
      directFetch: async () => {
        directFallbackCalls += 1;
        return new Response(JSON.stringify({ fromDirect: true }), { status: 200 });
      },
    });

    // 1. Plain HTTP GET + HEAD via HTTP_PROXY with Proxy-Authorization
    const getRes = await f('http://plain.example.test:8080/hello?x=1');
    assert.equal(getRes.status, 200);
    assert.match(receivedPlainHttpProxyAuth, /^Basic /);
    const getJson = (await getRes.json()) as { proxiedUrl: string; host: string };
    assert.equal(getJson.proxiedUrl, 'http://plain.example.test:8080/hello?x=1');
    assert.equal(getJson.host, 'plain.example.test:8080');

    const headRes = await f('http://plain.example.test:8080/hello', { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), '');

    // 2. redirect: 'manual' returns raw 302; redirect: 'error' rejects 302
    const manualRes = await f('http://plain.example.test/redirect-plain', { redirect: 'manual' });
    assert.equal(manualRes.status, 302);
    assert.equal(manualRes.headers.get('location'), 'http://plain.example.test/ok');

    await assert.rejects(
      () => f('http://plain.example.test/redirect-plain', { redirect: 'error' }),
      /redirect mode is set to error/
    );

    // 3. Mid-stream AbortSignal cancels proxied response stream promptly
    const ac = new AbortController();
    const slowRes = await f('http://plain.example.test/slow-stream', { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(() => slowRes.text(), /abort/i);

    // 4. Origin socket reset AFTER CONNECT 200 + TLS handshake MUST NOT double-send POST via direct fallback
    await assert.rejects(() =>
      f(`https://relay.example.test:${resetOriginPort}/v1/chat/completions`, {
        method: 'POST',
        body: '{"nonIdempotent":true}',
      })
    );
    assert.equal(httpsOriginPostCount, 1);
    assert.equal(
      directFallbackCalls,
      0,
      'must NEVER replay POST to directFetch after origin already received request over established tunnel'
    );

    // 5. Proxy rejecting CONNECT with 502 BEFORE TLS handshake safely falls back to directFetch
    rejectConnectWith502 = true;
    const preOriginRes = await f(
      `https://relay.example.test:${resetOriginPort}/v1/chat/completions`,
      {
        method: 'POST',
        body: '{"safePreConnectFallback":true}',
      }
    );
    assert.equal(preOriginRes.status, 200);
    assert.equal(directFallbackCalls, 1, 'must fall back cleanly when CONNECT failed before TLS/origin');
    assert.equal(httpsOriginPostCount, 1, 'failed CONNECT sent zero requests to origin');
  } finally {
    if (savedExtraCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
    else process.env.NODE_EXTRA_CA_CERTS = savedExtraCa;
    resetNetworkTransportCachesForTests();
    for (const s of activeSockets) s.destroy();
    await closeServer(mixedProxy);
    await closeServer(httpsResetOrigin);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});


test('End-to-end RFC 1928/1929 SOCKS5 & SOCKS5h tunnel supports auth, HTTPS custom CA, SSE, plain HTTP, dead-proxy fallback, and macOS SOCKS system proxy', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-socks5-e2e-'));
  resetNetworkTransportCachesForTests();

  const { certPem, keyPem, certPath } = await generateTestTlsKeyPair(tmpDir);

  const httpsOrigin = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: socks-chunk-1\n\n');
        res.end('data: socks-chunk-2\n\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tls: true,
          method: req.method,
          contentLength: req.headers['content-length'],
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
  });
  const httpsPort = await listenOnEphemeralPort(httpsOrigin);

  const httpOrigin = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        tls: false,
        path: req.url,
        host: req.headers.host,
        leakedProxyAuth: Boolean(req.headers['proxy-authorization']),
      })
    );
  });
  const httpPort = await listenOnEphemeralPort(httpOrigin);

  // Minimal RFC 1928 + RFC 1929 SOCKS5 test server
  const socksSockets = new Set<net.Socket>();
  let socksConnections = 0;
  let lastSocksDomain = '';
  const socksServer = net.createServer((client) => {
    socksConnections += 1;
    socksSockets.add(client);
    client.once('close', () => socksSockets.delete(client));

    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let buf = Buffer.alloc(0);

    client.on('data', (chunk: Buffer) => {
      if (stage === 'tunnel') return;
      buf = Buffer.concat([buf, chunk]);

      while (buf.byteLength > 0 && stage !== 'tunnel') {
        if (stage === 'greeting') {
          if (buf.byteLength < 2) return;
          const nmethods = buf[1];
          if (buf.byteLength < 2 + nmethods) return;
          const methods = buf.subarray(2, 2 + nmethods);
          buf = buf.subarray(2 + nmethods);
          if (methods.includes(0x02)) {
            client.write(Buffer.from([0x05, 0x02]));
            stage = 'auth';
          } else {
            client.write(Buffer.from([0x05, 0xff]));
            client.destroy();
            return;
          }
          continue;
        }

        if (stage === 'auth') {
          if (buf.byteLength < 2) return;
          const ulen = buf[1];
          if (buf.byteLength < 3 + ulen) return;
          const plen = buf[2 + ulen];
          if (buf.byteLength < 3 + ulen + plen) return;
          const user = buf.subarray(2, 2 + ulen).toString('utf8');
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buf = buf.subarray(3 + ulen + plen);
          if (user === 's5user' && pass === 's5:pass@1') {
            client.write(Buffer.from([0x01, 0x00]));
            stage = 'request';
          } else {
            client.write(Buffer.from([0x01, 0x01]));
            client.destroy();
            return;
          }
          continue;
        }

        if (stage === 'request') {
          if (buf.byteLength < 4) return;
          const atyp = buf[3];
          let offset = 4;
          let targetPort = 0;
          if (atyp === 0x03) {
            if (buf.byteLength < 5) return;
            const dlen = buf[4];
            if (buf.byteLength < 5 + dlen + 2) return;
            lastSocksDomain = buf.subarray(5, 5 + dlen).toString('utf8');
            targetPort = buf.readUInt16BE(5 + dlen);
            offset = 5 + dlen + 2;
          } else if (atyp === 0x01) {
            if (buf.byteLength < 10) return;
            targetPort = buf.readUInt16BE(8);
            offset = 10;
          } else {
            client.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            client.destroy();
            return;
          }
          const rest = buf.subarray(offset);
          buf = Buffer.alloc(0);
          stage = 'tunnel';

          const upstream = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
            socksSockets.add(upstream);
            upstream.once('close', () => socksSockets.delete(upstream));
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x00]));
            if (rest.byteLength > 0) upstream.write(rest);
            upstream.pipe(client);
            client.pipe(upstream);
          });
          upstream.on('error', () => client.destroy());
          client.on('error', () => upstream.destroy());
          return;
        }
      }
    });
  });
  const socksPort = await listenOnEphemeralPort(socksServer);

  try {
    const socksProxyUrl = `socks5h://s5user:${encodeURIComponent('s5:pass@1')}@127.0.0.1:${socksPort}`;
    const socksFetch = createResilientOutboundFetch({
      env: {
        ALL_PROXY: socksProxyUrl,
        NODE_EXTRA_CA_CERTS: certPath,
      },
    });

    // 1. HTTPS POST + custom CA via opts.env + remote domain ATYP=0x03 over SOCKS5h
    const httpsRes = await socksFetch(`https://relay.example.test:${httpsPort}/v1/echo`, {
      method: 'POST',
      body: '{"via":"socks5h"}',
    });
    assert.equal(httpsRes.status, 200);
    const httpsJson = (await httpsRes.json()) as { tls: boolean; method: string; body: string };
    assert.equal(httpsJson.tls, true);
    assert.equal(httpsJson.method, 'POST');
    assert.equal(httpsJson.body, '{"via":"socks5h"}');
    assert.equal(lastSocksDomain, 'relay.example.test');

    // 2. Streaming SSE over SOCKS5 TLS
    const sseRes = await socksFetch(`https://relay.example.test:${httpsPort}/v1/sse`);
    assert.match(await sseRes.text(), /socks-chunk-2/);

    // 3. Plain HTTP over SOCKS5 strips #fragment and never leaks proxy credentials
    const plainRes = await socksFetch(
      `http://relay.example.test:${httpPort}/v1/plain?q=1#ignore-fragment`
    );
    const plainJson = (await plainRes.json()) as {
      tls: boolean;
      path: string;
      host: string;
      leakedProxyAuth: boolean;
    };
    assert.equal(plainJson.tls, false);
    assert.equal(plainJson.path, '/v1/plain?q=1');
    assert.equal(plainJson.host, `relay.example.test:${httpPort}`);
    assert.equal(plainJson.leakedProxyAuth, false);

    // 4. Wrong SOCKS5 password when direct also fails surfaces 407 proxy auth context
    const badAuthFetch = createResilientOutboundFetch({
      env: { ALL_PROXY: `socks5://s5user:wrongpass@127.0.0.1:${socksPort}` },
      directFetch: async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        });
      },
    });
    let caughtAuthErr: unknown;
    try {
      await badAuthFetch(`https://relay.example.test:${httpsPort}/v1/echo`);
    } catch (e) {
      caughtAuthErr = e;
    }
    assert.ok(caughtAuthErr);
    const authDiag = formatModelErrorForUser(caughtAuthErr, 'openai', 'gpt-5.2-pro');
    assert.equal(authDiag.error, '连接模型接口超时或网络不可达');
    assert.match(authDiag.hint, /407/);

    // 5. macOS System Proxy primary mode (when TUN is off) tries scutil proxy first, and falls back to direct if dead
    const deadSocksPort = await getClosedLoopbackPort();
    let directCalled = 0;
    const macPrimaryDeadFallback = createResilientOutboundFetch({
      env: {},
      preferMacSystemProxyWhenNoTun: true,
      macSystemProxyLookup: async () => `socks5h://127.0.0.1:${deadSocksPort}`,
      directFetch: async () => {
        directCalled += 1;
        return new Response(JSON.stringify({ directOk: true }), { status: 200 });
      },
    });
    const macFallbackRes = await macPrimaryDeadFallback('https://api.openai.com/v1/models');
    assert.equal(macFallbackRes.status, 200);
    assert.equal(directCalled, 1);
    assert.ok(socksConnections >= 3);
  } finally {
    resetNetworkTransportCachesForTests();
    for (const s of socksSockets) s.destroy();
    await closeServer(socksServer);
    await closeServer(httpOrigin);
    await closeServer(httpsOrigin);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Compression, protocol & socket hygiene: raw RFC 1951 deflate, 1-byte zlib deflate, 0-byte gzip/br, redirect socket close on cancel, #fragment strip, empty POST Content-Length, LF CONNECT, and >32KiB CONNECT header limit', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-proto-hygiene-'));
  resetNetworkTransportCachesForTests();

  const { certPem, keyPem, certPath } = await generateTestTlsKeyPair(tmpDir);

  const httpsOrigin = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        method: req.method,
        contentLength: req.headers['content-length'],
        transferEncoding: req.headers['transfer-encoding'] || null,
      })
    );
  });
  const httpsPort = await listenOnEphemeralPort(httpsOrigin);

  const openProxySideSockets = new Set<net.Socket>();
  let slowGzipRedirectSocketClosed = false;
  let lastPlainRequestUrl = '';
  let connectMode: 'lf-200' | 'oversized-headers' = 'lf-200';

  const proxy = http.createServer((req, res) => {
    lastPlainRequestUrl = req.url || '';
    if (req.url?.includes('/raw-deflate')) {
      const raw = zlib.deflateRawSync(Buffer.from('{"deflate":"raw-rfc1951"}', 'utf8'));
      res.writeHead(200, { 'Content-Encoding': 'deflate', 'Content-Type': 'application/json' });
      res.end(raw);
      return;
    }
    if (req.url?.includes('/drip-zlib-deflate')) {
      const wrapped = zlib.deflateSync(Buffer.from('{"deflate":"zlib-rfc1950"}', 'utf8'));
      res.writeHead(200, { 'Content-Encoding': 'deflate', 'Content-Type': 'application/json' });
      res.write(wrapped.subarray(0, 1));
      setTimeout(() => res.end(wrapped.subarray(1)), 10);
      return;
    }
    if (req.url?.includes('/empty-gzip')) {
      res.writeHead(200, {
        'Content-Encoding': 'gzip',
        'Content-Type': 'text/plain',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    if (req.url?.includes('/empty-br')) {
      res.writeHead(200, {
        'Content-Encoding': 'br',
        'Content-Type': 'text/plain',
        'Content-Length': '0',
      });
      res.end();
      return;
    }
    if (req.url?.includes('/hanging-gzip-302')) {
      req.socket.once('close', () => {
        slowGzipRedirectSocketClosed = true;
      });
      res.writeHead(302, {
        'Content-Encoding': 'gzip',
        Location: 'http://plain.example.test/final-ok',
      });
      res.write(Buffer.from([0x1f, 0x8b]));
      // Intentionally leave response stream open to verify res.body.cancel() destroys socket!
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });

  proxy.on('connect', (_req, clientSocket) => {
    openProxySideSockets.add(clientSocket);
    clientSocket.once('close', () => openProxySideSockets.delete(clientSocket));

    if (connectMode === 'oversized-headers') {
      // Malicious proxy sending > 32 KiB without header terminator (http.Server uses allowHalfOpen=true)
      clientSocket.on('error', () => {});
      clientSocket.once('end', () => clientSocket.end());
      clientSocket.resume();
      clientSocket.write('HTTP/1.1 200 OK\r\nX-Spam: ' + 'A'.repeat(40 * 1024));
      return;
    }

    const upstream = net.connect({ host: '127.0.0.1', port: httpsPort }, () => {
      openProxySideSockets.add(upstream);
      upstream.once('close', () => {
        openProxySideSockets.delete(upstream);
        clientSocket.destroy();
      });
      clientSocket.once('close', () => upstream.destroy());
      // Bare LF `\n\n` header terminator per RFC 9112 §2.2
      clientSocket.write('HTTP/1.0 200 Connection established\n\n');
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  const proxyPort = await listenOnEphemeralPort(proxy);

  try {
    const f = createResilientOutboundFetch({
      env: {
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        NODE_EXTRA_CA_CERTS: certPath,
      },
    });

    // 1. Raw RFC 1951 deflate & 1-byte-dripped RFC 1950 zlib deflate
    const rRaw = await f('http://plain.example.test/raw-deflate');
    assert.deepEqual(await rRaw.json(), { deflate: 'raw-rfc1951' });

    const rZlib = await f('http://plain.example.test/drip-zlib-deflate');
    assert.deepEqual(await rZlib.json(), { deflate: 'zlib-rfc1950' });

    // 2. 0-byte Content-Encoding: gzip & br responses yield "" without Z_BUF_ERROR
    const rEmptyGzip = await f('http://plain.example.test/empty-gzip');
    assert.equal(await rEmptyGzip.text(), '');
    const rEmptyBr = await f('http://plain.example.test/empty-br');
    assert.equal(await rEmptyBr.text(), '');

    // 3. Compressed 302 redirect cancels stream and immediately closes hanging upstream socket
    const rRedirect = await f('http://plain.example.test/hanging-gzip-302');
    assert.equal(rRedirect.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      slowGzipRedirectSocketClosed,
      true,
      'cancelling compressed redirect body must close underlying socket immediately'
    );

    // 4. Plain HTTP proxy strips #fragment from request-target per RFC 9112 §3.2.2
    await f('http://plain.example.test/page?k=v#section-anchor');
    assert.equal(lastPlainRequestUrl, 'http://plain.example.test/page?k=v');

    // 5. LF-only `\n\n` CONNECT 200 + empty-body POST sends Content-Length: 0 (not chunked)
    const emptyPostRes = await f(`https://relay.example.test:${httpsPort}/v1/empty-post`, {
      method: 'POST',
    });
    const emptyPostJson = (await emptyPostRes.json()) as {
      method: string;
      contentLength: string;
      transferEncoding: string | null;
    };
    assert.equal(emptyPostJson.method, 'POST');
    assert.equal(emptyPostJson.contentLength, '0');
    assert.equal(emptyPostJson.transferEncoding, null);

    // 6. Malicious > 32 KiB CONNECT headers abort cleanly, fall back before origin bytes, and close socket
    connectMode = 'oversized-headers';
    let fallbackHit = false;
    const fWithDirectFallback = createResilientOutboundFetch({
      env: {
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        NODE_EXTRA_CA_CERTS: certPath,
      },
      directFetch: async () => {
        fallbackHit = true;
        return new Response('{"safe":true}', { status: 200 });
      },
    });
    const resOversized = await fWithDirectFallback(
      `https://relay.example.test:${httpsPort}/v1/test`
    );
    assert.equal(resOversized.status, 200);
    assert.equal(fallbackHit, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(openProxySideSockets.size, 0, 'oversized CONNECT socket must be destroyed cleanly');
  } finally {
    resetNetworkTransportCachesForTests();
    for (const s of openProxySideSockets) s.destroy();
    await closeServer(proxy);
    await closeServer(httpsOrigin);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-hop SSRF redirect pivot behind CONNECT proxy, per-hop NO_PROXY redirect enforcement, TLS poisoning error detection, and post-boot CA deletion cleanup', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-ssrf-pivot-'));
  resetNetworkTransportCachesForTests();

  const { certPem, keyPem, certPath } = await generateTestTlsKeyPair(tmpDir);

  let targetMode: 'imds' | 'loopback' | 'noproxy-hop' = 'imds';
  const httpsOrigin = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    const u = new URL(req.url || '/', 'https://relay.example.test');
    if (u.pathname === '/v1/hop0') {
      req.resume();
      res.writeHead(307, {
        Location: `https://other.example.test:${originPort}/v1/hop1`,
      });
      res.end();
      return;
    }
    if (u.pathname === '/v1/hop1') {
      req.resume();
      const evilTarget =
        targetMode === 'imds'
          ? 'http://169.254.169.254/latest/meta-data/iam/security-credentials/'
          : targetMode === 'loopback'
            ? 'http://127.0.0.1:8080/internal-admin'
            : 'https://direct-only.example.test/final';
      res.writeHead(302, { Location: evilTarget });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  const originPort = await listenOnEphemeralPort(httpsOrigin);

  const requestedProxyTargets: string[] = [];
  const activeSockets = new Set<net.Socket>();
  const proxy = http.createServer((req, res) => {
    requestedProxyTargets.push(`HTTP:${req.url}`);
    res.writeHead(500);
    res.end('Should never reach proxy for blocked hop');
  });
  proxy.on('connect', (req, clientSocket) => {
    requestedProxyTargets.push(`CONNECT:${req.url}`);
    activeSockets.add(clientSocket);
    clientSocket.once('close', () => activeSockets.delete(clientSocket));
    const upstream = net.connect({ host: '127.0.0.1', port: originPort }, () => {
      activeSockets.add(upstream);
      upstream.once('close', () => activeSockets.delete(upstream));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  const proxyPort = await listenOnEphemeralPort(proxy);

  try {
    const safeFetch = createSafeByokFetch({
      env: {
        HIDESIGN_AUTH_MODE: 'accounts',
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        NODE_EXTRA_CA_CERTS: certPath,
      },
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    // 1. Hop 0 (307) -> Hop 1 (302) -> Hop 2 (169.254.169.254 IMDS): blocked BEFORE proxy sees Hop 2!
    targetMode = 'imds';
    requestedProxyTargets.length = 0;
    await assert.rejects(
      () =>
        safeFetch(`https://relay.example.test:${originPort}/v1/hop0`, {
          method: 'POST',
          body: '{"prompt":"hi"}',
        }),
      /SSRF|元数据/
    );
    assert.deepEqual(requestedProxyTargets, [
      `CONNECT:relay.example.test:${originPort}`,
      `CONNECT:other.example.test:${originPort}`,
    ]);

    // 2. Hop 0 (307) -> Hop 1 (302) -> Hop 2 (127.0.0.1 loopback in protected mode): blocked BEFORE proxy sees Hop 2!
    targetMode = 'loopback';
    requestedProxyTargets.length = 0;
    await assert.rejects(
      () =>
        safeFetch(`https://relay.example.test:${originPort}/v1/hop0`, {
          method: 'POST',
          body: '{"prompt":"hi"}',
        }),
      /SSRF|回环/
    );
    assert.deepEqual(requestedProxyTargets, [
      `CONNECT:relay.example.test:${originPort}`,
      `CONNECT:other.example.test:${originPort}`,
    ]);

    // 3. Per-hop NO_PROXY enforcement in createResilientOutboundFetch: Hop 2 matching NO_PROXY bypasses proxy!
    targetMode = 'noproxy-hop';
    requestedProxyTargets.length = 0;
    let directReceivedUrl = '';
    const resilientFetch = createResilientOutboundFetch({
      env: {
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: 'direct-only.example.test',
        NODE_EXTRA_CA_CERTS: certPath,
      },
      directFetch: async (input) => {
        directReceivedUrl = String(input);
        return new Response('{"fromDirectHop2":true}', { status: 200 });
      },
    });
    const hopRes = await resilientFetch(`https://relay.example.test:${originPort}/v1/hop0`);
    assert.equal(hopRes.status, 200);
    assert.equal(directReceivedUrl, 'https://direct-only.example.test/final');
    assert.equal(
      requestedProxyTargets.some((t) => t.includes('direct-only.example.test')),
      false,
      'NO_PROXY redirect target must NEVER be sent to proxy'
    );

    // 4. isPreResponseNetworkError recognizes DNS-poisoned TLS mismatch & TLS alert resets
    assert.equal(
      isPreResponseNetworkError(
        new TypeError('fetch failed', {
          cause: Object.assign(
            new Error("Hostname/IP does not match certificate's altnames"),
            { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }
          ),
        })
      ),
      true
    );
    assert.equal(
      isPreResponseNetworkError(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('write EPROTO: ssl3_get_record:wrong version number'), {
            code: 'EPROTO',
          }),
        })
      ),
      true
    );

    // 5. Post-boot deletion of ephemeral CA file in process.env is detected via stat signature and cleaned!
    const savedCurlCa = process.env.CURL_CA_BUNDLE;
    const ephemeralCa = path.join(tmpDir, 'ephemeral_boot_ca.pem');
    await fs.writeFile(ephemeralCa, certPem, 'utf8');
    try {
      process.env.CURL_CA_BUNDLE = ephemeralCa;
      ensureHealthyNodeTlsStore(process.env);
      assert.equal(process.env.CURL_CA_BUNDLE, ephemeralCa, 'existing CA file kept initially');

      // Delete file after initial cache population
      await fs.unlink(ephemeralCa);
      ensureHealthyNodeTlsStore(process.env);
      assert.equal(
        process.env.CURL_CA_BUNDLE,
        undefined,
        'subsequently deleted CA file must be detected and stripped from process.env'
      );
    } finally {
      if (savedCurlCa === undefined) delete process.env.CURL_CA_BUNDLE;
      else process.env.CURL_CA_BUNDLE = savedCurlCa;
    }
  } finally {
    resetNetworkTransportCachesForTests();
    for (const s of activeSockets) s.destroy();
    await closeServer(proxy);
    await closeServer(httpsOrigin);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
