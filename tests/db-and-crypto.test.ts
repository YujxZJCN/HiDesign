import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  maskApiKey,
  verifyPassword,
} from '../packages/db/src/crypto.ts';
import {
  createNewProject,
  deleteProject,
  duplicateProject,
  getProjectById,
  listProjects,
} from '../packages/db/src/repository.ts';
import {
  getSessionUserByToken,
  getWorkspaceByokConfig,
  loginUser,
  registerUser,
  revokeSessionToken,
  saveWorkspaceByokSecret,
} from '../packages/db/src/auth.ts';
import {
  getDailyRunQuotaLimit,
  getPersistentWorkspaceUsage,
  recordPersistentWorkspaceUsage,
} from '../packages/db/src/usage.ts';
import {
  deleteCustomDsRecord,
  getCustomDsRecord,
  listCustomDsRecords,
  upsertCustomDsRecord,
} from '../packages/db/src/customDesignSystems.ts';
import {
  deleteCustomDesignSystem,
  updateCustomDesignSystem,
} from '../packages/agent-core/src/assetsLoader.ts';

test('AES-256-GCM BYOK secret encryption round-trips and detects tampering', () => {
  const key = 'test-master-secret-key-32-bytes-minimum';
  const plaintext = 'sk-or-v1-secret-api-key-9876543210';
  const encrypted = encryptSecret(plaintext, key);

  assert.ok(encrypted.startsWith('v1:'));
  assert.equal(encrypted.includes(plaintext), false);
  assert.equal(decryptSecret(encrypted, key), plaintext);
  assert.equal(maskApiKey(plaintext), 'sk-or•••3210');

  // Tamper ciphertext byte -> must throw auth tag verification error
  const parts = encrypted.split(':');
  const flippedFirstByte = parts[3].slice(0, 2).toLowerCase() === 'ff' ? '00' : 'ff';
  const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${flippedFirstByte}${parts[3].slice(2)}`;
  assert.throws(() => decryptSecret(tampered, key));
});

test('scrypt password hashing verifies valid passwords and rejects wrong ones', () => {
  const hash = hashPassword('Str0ngP@ss!');
  assert.ok(hash.startsWith('scrypt:'));
  assert.equal(verifyPassword('Str0ngP@ss!', hash), true);
  assert.equal(verifyPassword('wrong-pass', hash), false);
});

test('atomic repository handles concurrent writes, duplicate, delete, and multi-tenant isolation', async () => {
  const origCwd = process.cwd();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-test-'));
  try {
    process.chdir(tmpDir);

    // Register user + login + session + BYOK vault in isolated temp data dir
    const reg = await registerUser({
      email: 'alice@hidesign.test',
      password: 'password123',
      name: 'Alice',
    });
    assert.equal(reg.user.email, 'alice@hidesign.test');
    const fetchedUser = await getSessionUserByToken(reg.token);
    assert.equal(fetchedUser?.workspaceId, reg.user.workspaceId);

    const logged = await loginUser({ email: 'alice@hidesign.test', password: 'password123' });
    assert.equal(logged.user.id, reg.user.id);

    await saveWorkspaceByokSecret(reg.user.workspaceId, {
      provider: 'openrouter',
      model: 'anthropic/claude-sonnet-4',
      apiKey: 'sk-test-vault-12345678',
    });
    const vaultCfg = await getWorkspaceByokConfig(reg.user.workspaceId);
    assert.equal(vaultCfg?.apiKey, 'sk-test-vault-12345678');

    // Updating model + visionSupported with blank apiKey must preserve existing encrypted key
    await saveWorkspaceByokSecret(reg.user.workspaceId, {
      provider: 'deepseek',
      model: 'deepseek-flash',
      baseUrl: 'https://llm-gateway.example.com/v1',
      apiKey: '',
      visionSupported: true,
    });
    const updatedVaultCfg = await getWorkspaceByokConfig(reg.user.workspaceId);
    assert.equal(updatedVaultCfg?.apiKey, 'sk-test-vault-12345678');
    assert.equal(updatedVaultCfg?.model, 'deepseek-flash');
    assert.equal(updatedVaultCfg?.visionSupported, true);

    await revokeSessionToken(reg.token);
    assert.equal(await getSessionUserByToken(reg.token), null);

    // 10 parallel project creations must all persist without race-condition loss
    const ws = reg.user.workspaceId;
    const created = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        createNewProject(`并发项目 ${i}`, `测试简报 ${i}`, { workspaceId: ws })
      )
    );
    const listed = await listProjects(ws);
    for (const item of created) {
      assert.ok(listed.some((p) => p.id === item.id), `missing project ${item.id}`);
    }

    // Verify newly created projects are 100% zero-template blank canvases (no hardcoded task tracker bleed)
    assert.equal(Object.keys(created[0].files).length, 0);
    assert.equal(created[0].productGraph.screens.length, 0);
    assert.equal(created[0].productGraph.tensionCards.length, 0);
    assert.equal(created[0].productGraph.genuiSurfaces.length, 0);
    assert.equal(created[0].critiques.length, 0);
    assert.equal(created[0].messages.length, 0);

    // Persistent usage metering round-trips across reads (default unlimited)
    const savedLimit = process.env.HIDESIGN_DAILY_RUN_LIMIT;
    delete process.env.HIDESIGN_DAILY_RUN_LIMIT;
    try {
      const uBefore = await getPersistentWorkspaceUsage(ws);
      assert.equal(uBefore.agentRuns, 0);
      assert.equal(uBefore.dailyRunLimit, null);
      assert.equal(uBefore.remainingRuns, null);
      const uAfter = await recordPersistentWorkspaceUsage(ws, 850);
      assert.equal(uAfter.agentRuns, 1);
      assert.equal(uAfter.estimatedTokens, 850);
      assert.equal(uAfter.dailyRunLimit, null);
      assert.equal(uAfter.remainingRuns, null);
      const uRead = await getPersistentWorkspaceUsage(ws);
      assert.equal(uRead.agentRuns, 1);
      assert.equal(uRead.estimatedTokens, 850);
      assert.equal(uRead.dailyRunLimit, null);
      assert.equal(uRead.remainingRuns, null);
    } finally {
      if (savedLimit === undefined) delete process.env.HIDESIGN_DAILY_RUN_LIMIT;
      else process.env.HIDESIGN_DAILY_RUN_LIMIT = savedLimit;
    }

    // Persistent Custom Design System CRUD round-trip
    await upsertCustomDsRecord({
      slug: 'custom-aurora-test',
      workspaceId: ws,
      manifest: {
        slug: 'custom-aurora-test',
        name: 'Aurora Test DS',
        tagline: '测试自定义规范',
        category: '自定义规范',
        isCustom: true,
        hasComponentsHtml: true,
        swatch: { bg: '#ffffff', fg: '#141413', accent: '#0f766e' },
      },
      designMd: '# Aurora Test DS',
      tokensCss: ':root { --accent: #0f766e; }',
      componentsHtml: '<div>Aurora</div>',
    });
    const customList = await listCustomDsRecords(ws);
    assert.ok(customList.some((d) => d.slug === 'custom-aurora-test'));
    const fetchedDs = await getCustomDsRecord('custom-aurora-test');
    assert.equal(fetchedDs?.designMd, '# Aurora Test DS');
    // Multi-tenant ownership guard must block cross-workspace modification/deletion
    await assert.rejects(
      () =>
        updateCustomDesignSystem(
          { slug: 'custom-aurora-test', name: 'Hijacked' },
          'ws-other-tenant'
        ),
      /Forbidden/
    );
    await assert.rejects(
      () => deleteCustomDesignSystem('custom-aurora-test', 'ws-other-tenant'),
      /Forbidden/
    );
    assert.equal(await deleteCustomDsRecord('custom-aurora-test'), true);
    assert.equal(await getCustomDsRecord('custom-aurora-test'), null);

    // Tenant isolation: another workspace must not read Alice's project
    const crossTenant = await getProjectById(created[0].id, 'ws-other-tenant');
    assert.equal(crossTenant, null);

    // Duplicate & delete
    const cloned = await duplicateProject(created[0].id, ws);
    assert.ok(cloned && cloned.id !== created[0].id);
    assert.match(cloned.name, /\(副本\)/);

    const deleted = await deleteProject(cloned.id, ws);
    assert.equal(deleted, true);
    assert.equal(await getProjectById(cloned.id, ws), null);
  } finally {
    process.chdir(origCwd);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('persistent usage daily run quota is opt-in (default unlimited) and floors positive integers', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-usage-limit-'));
  const savedDataDir = process.env.HIDESIGN_DATA_DIR;
  const savedLimit = process.env.HIDESIGN_DAILY_RUN_LIMIT;
  const savedDbUrl = process.env.DATABASE_URL;
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;

  try {
    const ws = 'ws-usage-opt-in';

    // Unset, empty, <= 0, sub-1 floats, and non-numeric values all mean unlimited (null)
    for (const raw of [undefined, '', '   ', '0', '-1', '-200', '0.9', 'abc', 'Infinity']) {
      if (raw === undefined) delete process.env.HIDESIGN_DAILY_RUN_LIMIT;
      else process.env.HIDESIGN_DAILY_RUN_LIMIT = raw;

      assert.equal(
        getDailyRunQuotaLimit(),
        null,
        `HIDESIGN_DAILY_RUN_LIMIT=${String(raw)} must disable daily cap`
      );
      const summary = await getPersistentWorkspaceUsage(ws);
      assert.equal(summary.dailyRunLimit, null);
      assert.equal(summary.remainingRuns, null);
    }

    // Usage statistics still persist when unlimited
    delete process.env.HIDESIGN_DAILY_RUN_LIMIT;
    const r1 = await recordPersistentWorkspaceUsage(ws, 120);
    assert.equal(r1.agentRuns, 1);
    assert.equal(r1.estimatedTokens, 120);
    assert.equal(r1.dailyRunLimit, null);
    assert.equal(r1.remainingRuns, null);

    // Explicit positive float floors to positive integer and computes remainingRuns accurately
    process.env.HIDESIGN_DAILY_RUN_LIMIT = '3.9';
    assert.equal(getDailyRunQuotaLimit(), 3);
    const readWithLimit = await getPersistentWorkspaceUsage(ws);
    assert.equal(readWithLimit.dailyRunLimit, 3);
    assert.equal(readWithLimit.remainingRuns, 2);

    const r2 = await recordPersistentWorkspaceUsage(ws, 80);
    assert.equal(r2.agentRuns, 2);
    assert.equal(r2.estimatedTokens, 200);
    assert.equal(r2.dailyRunLimit, 3);
    assert.equal(r2.remainingRuns, 1);

    const r3 = await recordPersistentWorkspaceUsage(ws, 50);
    assert.equal(r3.agentRuns, 3);
    assert.equal(r3.remainingRuns, 0);

    // Exceeding limit clamps remainingRuns at 0
    const r4 = await recordPersistentWorkspaceUsage(ws, 50);
    assert.equal(r4.agentRuns, 4);
    assert.equal(r4.remainingRuns, 0);

    // Non-finite or negative estimatedTokens must sanitize to 0 (never corrupt usage.json with null/NaN)
    const rNaN = await recordPersistentWorkspaceUsage(ws, Number.NaN);
    assert.equal(rNaN.agentRuns, 5);
    assert.equal(rNaN.estimatedTokens, 300);
    const rInf = await recordPersistentWorkspaceUsage(ws, Number.POSITIVE_INFINITY);
    assert.equal(rInf.agentRuns, 6);
    assert.equal(rInf.estimatedTokens, 300);
    const rNeg = await recordPersistentWorkspaceUsage(ws, -999);
    assert.equal(rNeg.agentRuns, 7);
    assert.equal(rNeg.estimatedTokens, 300);

    // Reading back a corrupted usage.json entry recovers non-finite values cleanly
    const usageFilePath = path.join(tmpDir, 'usage.json');
    const rawUsage = JSON.parse(await fs.readFile(usageFilePath, 'utf8')) as Record<string, unknown>;
    rawUsage[`ws-corrupt:${r4.windowDate}`] = { runs: 2, tokens: null };
    await fs.writeFile(usageFilePath, JSON.stringify(rawUsage), 'utf8');
    const recovered = await getPersistentWorkspaceUsage('ws-corrupt');
    assert.equal(recovered.agentRuns, 2);
    assert.equal(recovered.estimatedTokens, 0);
  } finally {
    if (savedDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = savedDataDir;
    if (savedLimit === undefined) delete process.env.HIDESIGN_DAILY_RUN_LIMIT;
    else process.env.HIDESIGN_DAILY_RUN_LIMIT = savedLimit;
    if (savedDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDbUrl;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
