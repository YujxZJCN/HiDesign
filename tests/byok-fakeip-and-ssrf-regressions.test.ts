import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeByokBaseUrl,
  createSafeByokFetch,
  detectLocalFakeIpRuntime,
  formatModelErrorForUser,
  isFakeIpProxyAllowed,
  isImageUnsupportedError,
  validateByokBaseUrlSync,
} from '../packages/agent-core/src/index';
import { computeNextVaultEntryOnSave, saveWorkspaceByokSecret } from '../packages/db/src/vault';
import { POST as authLoginPost } from '../apps/web/app/api/auth/login/route';
import { PATCH as byokPatch, POST as byokSavePost } from '../apps/web/app/api/settings/byok/route';
import { POST as byokTestPost } from '../apps/web/app/api/settings/byok/test/route';

const NON_FAKE_IP_IFACES = () => ({
  lo0: [
    {
      address: '127.0.0.1',
      netmask: '255.0.0.0',
      family: 'IPv4' as const,
      mac: '00:00:00:00:00:00',
      internal: true,
      cidr: '127.0.0.1/8',
    },
  ],
  eth0: [
    {
      address: '10.0.0.12',
      netmask: '255.255.255.0',
      family: 'IPv4' as const,
      mac: 'aa:bb:cc:dd:ee:ff',
      internal: false,
      cidr: '10.0.0.12/24',
    },
  ],
});

const CLASH_TUN_IFACES = () => ({
  ...NON_FAKE_IP_IFACES(),
  utun4: [
    {
      address: '198.18.0.1',
      netmask: '255.255.255.0',
      family: 'IPv4' as const,
      mac: '00:00:00:00:00:00',
      internal: false,
      cidr: '198.18.0.1/24',
    },
  ],
});

const SINGBOX_TUN_IFACES = () => ({
  ...NON_FAKE_IP_IFACES(),
  tun0: [
    {
      address: '172.19.0.1',
      netmask: '255.255.255.252',
      family: 'IPv4' as const,
      mac: '00:00:00:00:00:00',
      internal: false,
      cidr: '172.19.0.1/30',
    },
  ],
});

const PUBLIC_DNS = () => ['8.8.8.8', '1.1.1.1'];
const FAKE_IP_DNS = () => ['198.18.0.2'];

async function withIsolatedEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<T>
): Promise<T> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-fakeip-test-'));
  const saved: Record<string, string | undefined> = {};
  const keys = new Set<string>([
    'HIDESIGN_DATA_DIR',
    'HIDESIGN_AUTH_MODE',
    'HIDESIGN_ACCESS_PASSWORD',
    'HIDESIGN_ALLOW_PRIVATE_BASE_URL',
    'HIDESIGN_ALLOW_FAKE_IP_PROXY',
    'HIDESIGN_BYOK_TEST_RATE_LIMIT_PER_MIN',
    'HIDESIGN_ENCRYPTION_KEY',
    ...Object.keys(overrides),
  ]);
  for (const k of keys) {
    saved[k] = process.env[k];
  }
  try {
    process.env.HIDESIGN_DATA_DIR = tmpDir;
    delete process.env.HIDESIGN_ALLOW_PRIVATE_BASE_URL;
    delete process.env.HIDESIGN_ALLOW_FAKE_IP_PROXY;
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return await fn(tmpDir);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const match = raw.match(/hidesign_session=[^;]+/);
  assert.ok(match, `expected hidesign_session cookie, got: ${raw}`);
  return match[0];
}

test('Fake-IP transparent proxy detection & policy allow legitimate public FQDNs while keeping strict SSRF guards on cloud servers', async () => {
  const protectedEnv = { HIDESIGN_AUTH_MODE: 'accounts' };

  // 1. Local Clash/Surge TUN interface auto-detected
  assert.equal(
    detectLocalFakeIpRuntime({
      networkInterfaces: CLASH_TUN_IFACES,
      dnsServers: PUBLIC_DNS,
    }).active,
    true
  );
  // 2. Local Fake-IP DNS server (including host:port syntax) auto-detected
  assert.equal(
    detectLocalFakeIpRuntime({
      networkInterfaces: NON_FAKE_IP_IFACES,
      dnsServers: () => ['198.18.0.2:53'],
    }).active,
    true
  );
  // 3. Sing-box / Hiddify TUN (172.19.0.1 on tun0) auto-detected, whereas non-TUN Docker bridge is NOT
  assert.equal(
    detectLocalFakeIpRuntime({
      networkInterfaces: SINGBOX_TUN_IFACES,
      dnsServers: PUBLIC_DNS,
    }).active,
    true
  );
  assert.equal(
    detectLocalFakeIpRuntime({
      networkInterfaces: () => ({
        docker0: [
          {
            address: '172.19.0.1',
            netmask: '255.255.0.0',
            family: 'IPv4' as const,
            mac: '02:42:ac:13:00:01',
            internal: false,
            cidr: '172.19.0.1/16',
          },
        ],
      }),
      dnsServers: PUBLIC_DNS,
    }).active,
    false
  );

  // 4. Legitimate public FQDN resolving to Fake-IPv4 + Fake-IPv6 (including macOS TUN ::ffff:0:c612:21 AAAA synthesis) passes under local TUN runtime
  const allowedUrl = await assertSafeByokBaseUrl('https://llm-gateway.example.com', {
    env: protectedEnv,
    networkInterfaces: CLASH_TUN_IFACES,
    dnsServers: FAKE_IP_DNS,
    lookup: async () => [
      { address: '198.18.0.33', family: 4 },
      { address: '::ffff:0:c612:21', family: 6 },
      { address: 'fc00::123', family: 6 },
    ],
  });
  assert.equal(allowedUrl, 'https://llm-gateway.example.com');

  // Surge IPv6 Fake-IP & IPv4-mapped IPv6 Fake-IP also pass under Fake-IP runtime
  const surgeAllowed = await assertSafeByokBaseUrl('https://openrouter.ai/api/v1', {
    env: protectedEnv,
    networkInterfaces: CLASH_TUN_IFACES,
    dnsServers: FAKE_IP_DNS,
    lookup: async () => [
      { address: '::ffff:198.18.0.44', family: 6 },
      { address: 'fdfe:dcba:9876::44', family: 6 },
    ],
  });
  assert.equal(surgeAllowed, 'https://openrouter.ai/api/v1');

  // 5. Non-Fake-IP cloud server STILL blocks 198.18.0.0/15 & fc00::/18 unless explicitly opted in
  await assert.rejects(
    () =>
      assertSafeByokBaseUrl('https://llm-gateway.example.com', {
        env: protectedEnv,
        networkInterfaces: NON_FAKE_IP_IFACES,
        dnsServers: PUBLIC_DNS,
        lookup: async () => [{ address: '198.18.0.33', family: 4 }],
      }),
    /Fake-IP.*SSRF/
  );
  await assert.rejects(
    () =>
      assertSafeByokBaseUrl('https://llm-gateway.example.com', {
        env: protectedEnv,
        networkInterfaces: NON_FAKE_IP_IFACES,
        dnsServers: PUBLIC_DNS,
        lookup: async () => [{ address: '::ffff:0:c612:21', family: 6 }],
      }),
    /Fake-IP.*SSRF/
  );
  await assert.rejects(
    () =>
      assertSafeByokBaseUrl('https://llm-gateway.example.com', {
        env: protectedEnv,
        networkInterfaces: NON_FAKE_IP_IFACES,
        dnsServers: PUBLIC_DNS,
        lookup: async () => [{ address: 'fc00::123', family: 6 }],
      }),
    /Fake-IP.*SSRF/
  );

  // 6. Explicit HIDESIGN_ALLOW_FAKE_IP_PROXY=true enables Docker / router Fake-IP deployments
  const dockerAllowed = await assertSafeByokBaseUrl('https://llm-gateway.example.com/v1', {
    env: { ...protectedEnv, HIDESIGN_ALLOW_FAKE_IP_PROXY: 'true' },
    networkInterfaces: NON_FAKE_IP_IFACES,
    dnsServers: PUBLIC_DNS,
    lookup: async () => [{ address: '198.18.0.33', family: 4 }],
  });
  assert.equal(dockerAllowed, 'https://llm-gateway.example.com/v1');

  // 7. Explicit HIDESIGN_ALLOW_FAKE_IP_PROXY=false overrides auto-detection and strictly rejects Fake-IP
  assert.equal(
    isFakeIpProxyAllowed(
      { ...protectedEnv, HIDESIGN_ALLOW_FAKE_IP_PROXY: 'false' },
      { networkInterfaces: CLASH_TUN_IFACES, dnsServers: FAKE_IP_DNS }
    ),
    false
  );
  await assert.rejects(
    () =>
      assertSafeByokBaseUrl('https://llm-gateway.example.com', {
        env: { ...protectedEnv, HIDESIGN_ALLOW_FAKE_IP_PROXY: 'false' },
        networkInterfaces: CLASH_TUN_IFACES,
        dnsServers: FAKE_IP_DNS,
        lookup: async () => [{ address: '198.18.0.33', family: 4 }],
      }),
    /SSRF/
  );
});

test('SSRF hardening stays intact under Fake-IP: literal Fake-IPs, gateway/DNS anchors, real ULA/IMDS, tunneling, mixed records, and reflection domains are blocked', async () => {
  const fakeIpEnabledEnv = {
    HIDESIGN_AUTH_MODE: 'accounts',
    HIDESIGN_ALLOW_FAKE_IP_PROXY: 'true',
  };
  const localModeEnv = { HIDESIGN_AUTH_MODE: 'none' };

  // 1. Literal Fake-IPs remain blocked in protected mode even when HIDESIGN_ALLOW_FAKE_IP_PROXY=true
  for (const literalFakeIp of [
    'http://198.18.0.33/v1',
    'http://198.18.0.1/v1',
    'http://[::ffff:198.18.0.33]/v1',
    'http://[::ffff:0:c612:21]/v1',
    'http://[fc00::123]/v1',
    'http://[fdfe:dcba:9876::5]/v1',
  ]) {
    assert.equal(
      validateByokBaseUrlSync(literalFakeIp, fakeIpEnabledEnv).ok,
      false,
      `literal Fake-IP must be blocked: ${literalFakeIp}`
    );
  }

  // 2. DNS resolving to Fake-IP gateway/DNS anchors or host local IPs remains blocked
  for (const anchorIp of [
    '198.18.0.0',
    '198.18.0.1',
    '198.18.0.2',
    '::ffff:198.18.0.1',
    '::ffff:0:198.18.0.1',
    '::ffff:0:c612:2',
    'fc00::1',
    'fc00::2',
    'fdfe:dcba:9876::1',
  ]) {
    await assert.rejects(
      () =>
        assertSafeByokBaseUrl('https://relay.example.com/v1', {
          env: fakeIpEnabledEnv,
          networkInterfaces: CLASH_TUN_IFACES,
          dnsServers: FAKE_IP_DNS,
          lookup: async () => [{ address: anchorIp, family: anchorIp.includes(':') ? 6 : 4 }],
        }),
      /SSRF/,
      `reserved Fake-IP anchor ${anchorIp} must be blocked`
    );
  }

  // 3. Real IPv6 ULA (fd00::/8, fc00:4000::/18), AWS IPv6 IMDS, tunneling encodings, and mixed records remain blocked
  for (const badRecords of [
    [{ address: 'fd00::1', family: 6 }],
    [{ address: 'fc00:4000::1', family: 6 }],
    [{ address: 'fd00:ec2::254', family: 6 }],
    [{ address: '2002:c612:0021::1', family: 6 }],
    [{ address: '::ffff:0:127.0.0.1', family: 6 }],
    [{ address: '64:ff9b::198.18.0.33', family: 6 }],
    [
      { address: '198.18.0.33', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
    [
      { address: '198.18.0.33', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ],
  ]) {
    await assert.rejects(
      () =>
        assertSafeByokBaseUrl('https://relay.example.com/v1', {
          env: fakeIpEnabledEnv,
          networkInterfaces: CLASH_TUN_IFACES,
          dnsServers: FAKE_IP_DNS,
          lookup: async () => badRecords,
        }),
      /SSRF/
    );
  }

  // 4. Wildcard IP-reflection & loopback-alias domains blocked synchronously BEFORE DNS lookup (even under Fake-IP!)
  for (const privateReflection of [
    'https://127.0.0.1.nip.io/v1',
    'https://127-0-0-1.sslip.io/v1',
    'https://7f000001.nip.io/v1',
    'https://app.10.0.0.5.xip.io/v1',
    'https://192-168-1-1.traefik.me/v1',
    'https://--ffff-127-0-0-1.sslip.io/v1',
    'https://app.localtest.me/v1',
    'https://lvh.me/v1',
    'https://vcap.me/v1',
  ]) {
    assert.equal(
      validateByokBaseUrlSync(privateReflection, fakeIpEnabledEnv).ok,
      false,
      `private reflection domain must be blocked synchronously: ${privateReflection}`
    );
  }

  // Cloud metadata reflection & hostnames blocked unconditionally even in local `none` mode
  for (const metadataReflection of [
    'https://169.254.169.254.nip.io/latest/meta-data/',
    'https://169-254-169-254.sslip.io/latest/meta-data/',
    'https://a9fea9fe.nip.io/latest/meta-data/',
    'https://fd00-ec2--254.sslip.io/latest/meta-data/',
    'https://169.254.169.254.evil.example.com/v1',
    'http://metadata.tencentyun.com/latest/meta-data/',
    'http://instance-data.ec2.internal/latest/meta-data/',
  ]) {
    assert.equal(
      validateByokBaseUrlSync(metadataReflection, localModeEnv).ok,
      false,
      `metadata target must be blocked in local mode: ${metadataReflection}`
    );
    assert.equal(
      validateByokBaseUrlSync(metadataReflection, fakeIpEnabledEnv).ok,
      false,
      `metadata target must be blocked in protected mode: ${metadataReflection}`
    );
  }

  // Legitimate domains (including numeric dashes on normal domains or public IP on nip.io) are NOT false-positived
  for (const legitUrl of [
    'https://llm-gateway.example.com',
    'https://llm-gateway.example.com/v1',
    'https://api-10-2-3-4.example.com/v1',
    'https://1.1.1.1.nip.io/v1',
    'https://openrouter.ai/api/v1',
  ]) {
    assert.equal(
      validateByokBaseUrlSync(legitUrl, fakeIpEnabledEnv).ok,
      true,
      `legitimate domain must not be false-positived: ${legitUrl}`
    );
  }
});

test('createSafeByokFetch works under Fake-IP, validates each redirect hop once, and still blocks redirects into SSRF targets', async () => {
  const protectedEnv = { HIDESIGN_AUTH_MODE: 'accounts' };
  const lookupCalls: string[] = [];

  const safeFetch = createSafeByokFetch({
    env: protectedEnv,
    networkInterfaces: CLASH_TUN_IFACES,
    dnsServers: FAKE_IP_DNS,
    lookup: async (h) => {
      lookupCalls.push(h);
      if (h === 'llm-gateway.example.com') return [{ address: '198.18.0.33', family: 4 }];
      if (h === 'relay-next.example.com') return [{ address: '198.18.0.34', family: 4 }];
      return [{ address: '127.0.0.1', family: 4 }];
    },
    baseFetch: async (url) => {
      const u = String(url);
      if (u.startsWith('https://llm-gateway.example.com/')) {
        return new Response('redirecting', {
          status: 307,
          headers: { location: 'https://relay-next.example.com/v1/chat/completions' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const okRes = await safeFetch('https://llm-gateway.example.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer sk-test' },
    body: '{}',
  });
  assert.equal(okRes.status, 200);
  // Each hop validated once (no redundant double lookup)
  assert.deepEqual(lookupCalls, ['llm-gateway.example.com', 'relay-next.example.com']);

  const badRedirectFetch = createSafeByokFetch({
    env: protectedEnv,
    networkInterfaces: CLASH_TUN_IFACES,
    dnsServers: FAKE_IP_DNS,
    lookup: async () => [{ address: '198.18.0.33', family: 4 }],
    baseFetch: async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254.nip.io/latest/meta-data/' },
      }),
  });
  await assert.rejects(
    () => badRedirectFetch('https://llm-gateway.example.com/v1/chat/completions'),
    /SSRF/
  );
});

test('formatModelErrorForUser provides accurate hints for Fake-IP, metadata, syntax, private LAN, and wrapped cause errors', () => {
  const fakeIpDiag = formatModelErrorForUser(
    new Error('自定义 Base URL 域名解析到了受限的保留/透明代理 Fake-IP 地址段 (198.18.0.0/15)，已拦截（SSRF 防护）'),
    'openai',
    'gpt-5.2-pro'
  );
  assert.match(fakeIpDiag.hint, /HIDESIGN_ALLOW_FAKE_IP_PROXY=true/);
  assert.doesNotMatch(fakeIpDiag.hint, /^请使用公开可访问/);

  const metaDiag = formatModelErrorForUser(
    new Error('自定义 Base URL 指向云元数据地址，已出于安全原因拦截（SSRF 防护）'),
    'openai',
    'gpt-4o'
  );
  assert.match(metaDiag.hint, /云元数据/);

  const syntaxDiag = formatModelErrorForUser(
    new Error('自定义 Base URL 格式不正确，请填写完整的 http(s):// 地址'),
    'openai',
    'gpt-4o'
  );
  assert.match(syntaxDiag.hint, /https:\/\//);

  const privateDiag = formatModelErrorForUser(
    new Error('受保护部署模式下不允许自定义 Base URL 指向内网地址 (192.168.0.0/16)（SSRF 防护）'),
    'openai',
    'gpt-4o'
  );
  assert.match(privateDiag.hint, /HIDESIGN_ALLOW_PRIVATE_BASE_URL=true/);

  // Wrapped cause error (e.g. fetch failed wrapping SSRF redirect block) must unwrap SSRF cleanly
  const wrappedSsrf = new Error('fetch failed', {
    cause: new Error('自定义 Base URL 重定向次数过多，已拦截（SSRF 防护）'),
  });
  const wrappedDiag = formatModelErrorForUser(wrappedSsrf, 'openai', 'gpt-4o');
  assert.match(wrappedDiag.error, /重定向次数过多/);
});

test('BYOK vault & API routes reject empty API key on fresh workspace, reject non-object test JSON with 400, return hints, and allow Fake-IP save when enabled', async () => {
  // Pure vault transition must throw on missing API key even when existing vault is undefined
  assert.throws(
    () =>
      computeNextVaultEntryOnSave('ws-fresh', undefined, {
        provider: 'openai',
        model: 'gpt-5.2-pro',
        apiKey: '',
        baseUrl: 'https://llm-gateway.example.com',
      }),
    /请填写 API Key 后再保存/
  );

  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'password',
      HIDESIGN_ACCESS_PASSWORD: 'FakeIp-Test-Password!',
      HIDESIGN_ALLOW_FAKE_IP_PROXY: 'true',
      HIDESIGN_BYOK_TEST_RATE_LIMIT_PER_MIN: '20',
    },
    async () => {
      await assert.rejects(
        () =>
          saveWorkspaceByokSecret('ws-fresh-2', {
            provider: 'openai',
            model: 'gpt-5.2-pro',
            apiKey: '',
          }),
        /API Key/
      );

      const loginRes = await authLoginPost(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'FakeIp-Test-Password!' }),
        })
      );
      const cookie = extractSessionCookie(loginRes);

      // Malformed / non-object JSON to /api/settings/byok/test must return 400 (never 500)
      for (const badBody of ['null', '[]', '{not-json']) {
        const res = await byokTestPost(
          new Request('http://localhost:3000/api/settings/byok/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie, 'x-forwarded-for': '203.0.113.10' },
            body: badBody,
          })
        );
        assert.equal(res.status, 400, `byok/test must reject ${badBody} with 400`);
      }

      // SSRF rejection on /api/settings/byok and /api/settings/byok/test returns structured error + hint
      const badSave = await byokSavePost(
        new Request('http://localhost:3000/api/settings/byok', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({
            provider: 'openai',
            model: 'gpt-5.2-pro',
            apiKey: 'sk-test-123456',
            baseUrl: 'http://192.168.1.25:11434/v1',
          }),
        })
      );
      assert.equal(badSave.status, 400);
      const badSaveJson = (await badSave.json()) as { error?: string; hint?: string };
      assert.match(badSaveJson.error || '', /SSRF/);
      assert.match(badSaveJson.hint || '', /HIDESIGN_ALLOW_PRIVATE_BASE_URL=true/);

      const badTest = await byokTestPost(
        new Request('http://localhost:3000/api/settings/byok/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie, 'x-forwarded-for': '203.0.113.11' },
          body: JSON.stringify({
            provider: 'openai',
            model: 'gpt-5.2-pro',
            apiKey: 'sk-test-123456',
            baseUrl: 'http://192.168.1.25:11434/v1',
          }),
        })
      );
      assert.equal(badTest.status, 400);
      const badTestJson = (await badTest.json()) as {
        error?: string;
        hint?: string;
        result?: { ok: boolean; error?: string; hint?: string };
      };
      assert.match(badTestJson.result?.hint || '', /HIDESIGN_ALLOW_PRIVATE_BASE_URL=true/);

      // Saving missing API key on fresh workspace returns 400 (never 200 configured:false)
      const emptyKeySave = await byokSavePost(
        new Request('http://localhost:3000/api/settings/byok', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({
            provider: 'openai',
            model: 'gpt-5.2-pro',
            apiKey: '',
            baseUrl: 'https://llm-gateway.example.com',
          }),
        })
      );
      assert.equal(emptyKeySave.status, 400);

      // Saving valid public FQDN succeeds cleanly in protected mode WITHOUT needing manual HIDESIGN_ALLOW_FAKE_IP_PROXY
      // (auto-detects local Fake-IP TUN on Fake-IP hosts, and resolves public IP normally on non-Fake-IP hosts)
      delete process.env.HIDESIGN_ALLOW_FAKE_IP_PROXY;
      const autoOkSave = await byokSavePost(
        new Request('http://localhost:3000/api/settings/byok', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({
            provider: 'openai',
            model: 'gpt-5.2-pro',
            apiKey: 'sk-test-valid-9999',
            baseUrl: 'https://llm-gateway.example.com',
          }),
        })
      );
      assert.equal(autoOkSave.status, 200);
      const okSaveJson = (await autoOkSave.json()) as {
        vault?: { configured: boolean; baseUrl?: string; model?: string };
      };
      assert.equal(okSaveJson.vault?.configured, true);
      assert.equal(okSaveJson.vault?.baseUrl, 'https://llm-gateway.example.com');
      assert.equal(okSaveJson.vault?.model, 'gpt-5.2-pro');
    }
  );
});

test('ModelSettingsModal prevents duplicate stacked error boxes and clears stale feedback when editing Base URL / API Key', async () => {
  const modalSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/StudioModals.tsx'),
    'utf8'
  );
  const appSrc = await fs.readFile(
    path.resolve(process.cwd(), 'apps/web/src/components/od/OpenDesignApp.tsx'),
    'utf8'
  );

  // Deduplicated error rendering guard: never render failed testResult beneath saveError
  assert.match(modalSrc, /\{testResult && \(testResult\.ok \|\| !saveError\) && \(/);
  // Base URL input calls clearFeedback()
  assert.match(
    modalSrc,
    /setDraft\(\{ \.\.\.draft, baseUrl: e\.target\.value \}\);\s*clearFeedback\(\);/
  );
  // API Key input calls clearFeedback()
  assert.match(
    modalSrc,
    /setDraft\(\{ \.\.\.draft, apiKey: e\.target\.value \}\);\s*clearFeedback\(\);/
  );
  // Save handler forwards hint & requires vault.configured
  assert.match(appSrc, /res\.ok && json\.vault && json\.vault\.configured/);
  assert.match(appSrc, /saveErr\.hint = json\.hint\.trim\(\)/);
  // In-flight connectivity test abort + sequence guard prevents stale test results/vision updates
  assert.match(modalSrc, /const cancelPendingTest = \(\) =>/);
  assert.match(modalSrc, /signal: controller\.signal/);
  assert.match(modalSrc, /if \(seq !== testSeqRef\.current \|\| controller\.signal\.aborted\)/);
});

test('Review regressions: prefixed dashed IPv6/metadata SSRF bypasses, AI SDK APICallError/RetryError diagnostics, and strict BYOK route payload validation', async () => {
  const fakeIpEnabledEnv = {
    HIDESIGN_AUTH_MODE: 'accounts',
    HIDESIGN_ALLOW_FAKE_IP_PROXY: 'true',
  };
  const localEnv = { HIDESIGN_AUTH_MODE: 'none' };

  // 1. Prefixed dashed IPv6 & dashed IMDS & extra loopback/reflection domains & metadata subdomains MUST be blocked
  for (const metadataBypass of [
    'https://my-fd00-ec2--254.sslip.io/latest/meta-data/',
    'https://app--ffff-a9fe-a9fe.sslip.io/latest/meta-data/',
    'https://app--ffff-169-254-169-254.sslip.io/latest/meta-data/',
    'https://169-254-169-254.evil.example.com/v1',
    'https://169-254-170-2.evil.example.com/v1',
    'https://100-100-100-200.evil.example.com/v1',
    'http://v1.metadata.goog/computeMetadata/v1/',
    'http://v1.metadata.google.internal/computeMetadata/v1/',
  ]) {
    assert.equal(
      validateByokBaseUrlSync(metadataBypass, localEnv).ok,
      false,
      `metadata bypass must be blocked in local mode: ${metadataBypass}`
    );
    assert.equal(
      validateByokBaseUrlSync(metadataBypass, fakeIpEnabledEnv).ok,
      false,
      `metadata bypass must be blocked in protected mode: ${metadataBypass}`
    );
  }

  for (const privateBypass of [
    'https://app---1.sslip.io/v1',
    'https://app-0-0-0-0-0-0-0-1.sslip.io/v1',
    'https://app--ffff-7f00-1.sslip.io/v1',
    'https://localho.st/v1',
    'https://api.localho.st/v1',
    'https://127.0.0.1.xip.name/v1',
  ]) {
    assert.equal(
      validateByokBaseUrlSync(privateBypass, fakeIpEnabledEnv).ok,
      false,
      `private reflection/loopback bypass must be blocked: ${privateBypass}`
    );
  }

  // Legitimate prefixed public IPv6 on sslip.io MUST NOT false-positive (leftmost-longest IPv6 parse)
  assert.equal(
    validateByokBaseUrlSync('https://app-2606-4700-4700--1111.sslip.io/v1', fakeIpEnabledEnv).ok,
    true
  );

  // Non-string rawUrl fails safely without throwing TypeError
  assert.equal(validateByokBaseUrlSync(123 as unknown as string, fakeIpEnabledEnv).ok, false);

  // 2. Non-contradictory hints for literal Fake-IP, reserved Fake-IP gateway anchor, and redirect blocks
  const literalFakeIpErr = validateByokBaseUrlSync('http://198.18.0.33/v1', fakeIpEnabledEnv);
  assert.equal(literalFakeIpErr.ok, false);
  const literalFakeIpDiag = formatModelErrorForUser(new Error(literalFakeIpErr.error), 'openai', 'gpt-4o');
  assert.doesNotMatch(literalFakeIpDiag.hint, /HIDESIGN_ALLOW_FAKE_IP_PROXY=true/);

  await assert.rejects(
    async () => {
      try {
        await assertSafeByokBaseUrl('https://relay.example.com/v1', {
          env: fakeIpEnabledEnv,
          networkInterfaces: CLASH_TUN_IFACES,
          dnsServers: FAKE_IP_DNS,
          lookup: async () => [{ address: '198.18.0.1', family: 4 }],
        });
      } catch (e) {
        const anchorDiag = formatModelErrorForUser(e, 'openai', 'gpt-4o');
        assert.match(anchorDiag.error, /本机或透明代理网关保留地址/);
        assert.doesNotMatch(anchorDiag.hint, /HIDESIGN_ALLOW_FAKE_IP_PROXY=true/);
        throw e;
      }
    },
    /SSRF/
  );

  const redirectDiag = formatModelErrorForUser(
    new Error('自定义 Base URL 重定向次数过多，已拦截（SSRF 防护）'),
    'openai',
    'gpt-4o'
  );
  assert.doesNotMatch(redirectDiag.hint, /HIDESIGN_ALLOW_PRIVATE_BASE_URL=true/);
  assert.match(redirectDiag.hint, /重定向/);

  // 3. Vercel AI SDK AI_APICallError / AI_RetryError / HTTP2 empty message / HTML landing page / nested cause
  const empty401 = Object.assign(new Error(''), {
    name: 'AI_APICallError',
    statusCode: 401,
    responseBody: JSON.stringify({ code: 'INVALID_API_KEY', message: 'Invalid API key' }),
  });
  const d401 = formatModelErrorForUser(empty401, 'openai', 'gpt-5.2-pro');
  assert.match(d401.error, /API Key 认证失败/);

  // OpenAI real 401 message ("Incorrect API key provided: sk-...") must match 401 and NOT leak raw key
  const openai401 = Object.assign(
    new Error('Incorrect API key provided: sk-secret-leak-test. You can find your API key at ...'),
    { statusCode: 401 }
  );
  const dOpenai401 = formatModelErrorForUser(openai401, 'openai', 'gpt-4o');
  assert.match(dOpenai401.error, /API Key 认证失败/);
  assert.doesNotMatch(dOpenai401.error, /sk-secret-leak-test/);

  const empty403 = Object.assign(new Error(''), { statusCode: 403, responseBody: 'Access denied' });
  assert.match(formatModelErrorForUser(empty403, 'openai', 'gpt-4o').error, /403/);

  const empty404 = Object.assign(new Error(''), { statusCode: 404, responseBody: 'Not Found' });
  const d404 = formatModelErrorForUser(empty404, 'openai', 'gpt-5.2-pro');
  assert.match(d404.error, /gpt-5\.2-pro/);
  assert.match(d404.hint, /\/v1/);

  const retry502 = Object.assign(new Error('Failed after 2 attempts. Last error: '), {
    name: 'AI_RetryError',
    lastError: Object.assign(new Error(''), { statusCode: 502, responseBody: 'Bad Gateway' }),
  });
  assert.match(formatModelErrorForUser(retry502, 'openai', 'gpt-4o').error, /502/);

  const html200 = Object.assign(new Error('Invalid JSON response'), {
    statusCode: 200,
    cause: new Error('JSON parsing failed: Text: <!doctype html><html><body>Welcome</body></html>'),
  });
  assert.match(formatModelErrorForUser(html200, 'openai', 'gpt-4o').error, /非 JSON 响应/);

  const deepNestedSsrf = Object.assign(new Error('Failed after 2 attempts. Last error: Cannot connect to API'), {
    lastError: new Error('Cannot connect to API', {
      cause: new TypeError('fetch failed', {
        cause: new Error('自定义 Base URL 域名解析到了受限的内网地址，已拦截（SSRF 防护）'),
      }),
    }),
  });
  assert.match(formatModelErrorForUser(deepNestedSsrf, 'openai', 'gpt-4o').error, /SSRF/);

  // Empty unknown error must never produce an empty error string
  assert.ok(formatModelErrorForUser(new Error(''), 'openai', 'gpt-4o').error.length > 0);

  // isImageUnsupportedError inspects AI_APICallError responseBody even when message is empty
  const bodyVisionErr = Object.assign(new Error(''), {
    statusCode: 400,
    responseBody: JSON.stringify({ message: 'Model does not support image_url inputs' }),
  });
  assert.equal(isImageUnsupportedError(bodyVisionErr), true);

  // 4. BYOK save/test/patch routes strictly validate provider & field types with HTTP 400 (never 200 bogus provider or 500 TypeError)
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'password',
      HIDESIGN_ACCESS_PASSWORD: 'Strict-Validation-Pass!',
      HIDESIGN_BYOK_TEST_RATE_LIMIT_PER_MIN: '30',
    },
    async () => {
      const loginRes = await authLoginPost(
        new Request('http://localhost:3000/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: 'Strict-Validation-Pass!' }),
        })
      );
      const cookie = extractSessionCookie(loginRes);

      for (const badPayload of [
        { provider: 'bogus-provider', model: 'gpt-4o', apiKey: 'sk-123' },
        { provider: 'openai', model: 123, apiKey: 'sk-123' },
        { provider: 'openai', model: 'gpt-4o', apiKey: 123 },
        { provider: 'openai', model: 'gpt-4o', apiKey: 'sk-123', baseUrl: 123 },
      ]) {
        const saveRes = await byokSavePost(
          new Request('http://localhost:3000/api/settings/byok', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie },
            body: JSON.stringify(badPayload),
          })
        );
        assert.equal(saveRes.status, 400, `byok POST must reject ${JSON.stringify(badPayload)} with 400`);

        const testRes = await byokTestPost(
          new Request('http://localhost:3000/api/settings/byok/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', cookie, 'x-forwarded-for': '203.0.113.20' },
            body: JSON.stringify(badPayload),
          })
        );
        assert.equal(testRes.status, 400, `byok/test POST must reject ${JSON.stringify(badPayload)} with 400`);
      }

      const badPatch = await byokPatch(
        new Request('http://localhost:3000/api/settings/byok', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', cookie },
          body: JSON.stringify({ modelId: 123 }),
        })
      );
      assert.equal(badPatch.status, 400);
    }
  );
});
