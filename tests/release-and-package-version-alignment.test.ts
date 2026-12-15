import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(process.cwd());

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

const WORKSPACE_MANIFESTS = [
  'apps/web/package.json',
  'packages/shared/package.json',
  'packages/db/package.json',
  'packages/open-design-kit/package.json',
  'packages/agent-core/package.json',
] as const;

test('Root package.json, package-lock.json, all @hidesign/* workspace manifests, and MCP runtime versions stay strictly synchronized', async () => {
  const rootPkg = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')
  ) as {
    name: string;
    version: string;
    private: boolean;
  };

  assert.equal(rootPkg.name, 'hidesign');
  assert.equal(rootPkg.private, true);
  assert.match(rootPkg.version, SEMVER_RE);

  const lockJson = JSON.parse(
    await fs.readFile(path.join(REPO_ROOT, 'package-lock.json'), 'utf8')
  ) as {
    name: string;
    version: string;
    packages: Record<string, { name?: string; version?: string }>;
  };

  assert.equal(lockJson.name, 'hidesign');
  assert.equal(lockJson.version, rootPkg.version);
  assert.equal(lockJson.packages['']?.name, 'hidesign');
  assert.equal(lockJson.packages['']?.version, rootPkg.version);

  for (const rel of WORKSPACE_MANIFESTS) {
    const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, rel), 'utf8')) as {
      name: string;
      version: string;
      private: boolean;
    };
    assert.match(pkg.name, /^@hidesign\/[a-z0-9-]+$/, `${rel} must use @hidesign/* scope`);
    assert.equal(
      pkg.version,
      rootPkg.version,
      `Expected ${rel} version (${pkg.version}) to match root package.json (${rootPkg.version})`
    );

    const lockKey = rel.replace(/\/package\.json$/, '');
    assert.equal(
      lockJson.packages[lockKey]?.version,
      rootPkg.version,
      `Expected package-lock.json["${lockKey}"].version to match ${rootPkg.version}`
    );
  }

  // Runtime MCP client/server version handshakes must match root package.json version
  const [cliRunnerSrc, mcpServerSrc] = await Promise.all([
    fs.readFile(path.join(REPO_ROOT, 'packages/agent-core/src/localCliRunner.ts'), 'utf8'),
    fs.readFile(path.join(REPO_ROOT, 'packages/agent-core/src/localMcpServer.ts'), 'utf8'),
  ]);
  assert.ok(
    cliRunnerSrc.includes(`clientInfo: { name: 'hidesign', title: 'HiDesign', version: '${rootPkg.version}' }`),
    `localCliRunner.ts clientInfo.version must match ${rootPkg.version}`
  );
  assert.match(
    mcpServerSrc,
    new RegExp(`name:\\s*'hidesign-local-mcp',[\\s\\S]{0,80}?version:\\s*'${rootPkg.version.replaceAll('.', '\\.')}'`),
    `localMcpServer.ts serverInfo.version must match ${rootPkg.version}`
  );
});

test('GHCR release workflow enforces semver tag resolution, manifest parity, and multi-arch verification scripts across edge cases', async () => {
  const workflowSrc = await fs.readFile(
    path.join(REPO_ROOT, '.github/workflows/docker-publish.yml'),
    'utf8'
  );

  // 1. Extract and execute the actual bash release-version resolver from docker-publish.yml
  const resolveMatch = workflowSrc.match(
    /- name: Resolve release version and target ref[\s\S]*?run: \|\n((?:(?: {10}.*)?\n)+?)(?= {6}- name:)/
  );
  assert.ok(resolveMatch, 'Expected Resolve release version step in docker-publish.yml');
  const resolveScript = resolveMatch[1]
    .split('\n')
    .map((l) => (l.startsWith('          ') ? l.slice(10) : l))
    .join('\n');

  // 2. Extract and execute the workspace package version parity check step
  const parityMatch = workflowSrc.match(
    /- name: Verify workspace package versions match release tag[\s\S]*?run: \|\n((?:(?: {10}.*)?\n)+?)(?= {6}- name:)/
  );
  assert.ok(parityMatch, 'Expected Verify workspace package versions step in docker-publish.yml');
  const parityScript = parityMatch[1]
    .split('\n')
    .map((l) => (l.startsWith('          ') ? l.slice(10) : l))
    .join('\n');

  const rootVersion = (
    JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    }
  ).version;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-release-wf-'));
  try {
    const runResolve = async (env: Record<string, string>) => {
      const outPath = path.join(tmpDir, `out-${Math.random().toString(36).slice(2)}.txt`);
      await fs.writeFile(outPath, '', 'utf8');
      const res = spawnSync('bash', ['-c', resolveScript], {
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          REGISTRY: 'ghcr-reg',
          REPO_OWNER: 'YujxZJCN',
          GITHUB_OUTPUT: outPath,
          ...env,
        },
        encoding: 'utf8',
      });
      const rawOut = await fs.readFile(outPath, 'utf8');
      const parsed: Record<string, string> = {};
      for (const line of rawOut.split('\n')) {
        const idx = line.indexOf('=');
        if (idx > 0) parsed[line.slice(0, idx)] = line.slice(idx + 1);
      }
      return { status: res.status, stderr: res.stderr, stdout: res.stdout, outputs: parsed };
    };

    // Stable tag push v0.2.0 -> bare semver 0.2.0, is_stable=true, lowercase owner image
    const stableTag = await runResolve({
      GITHUB_REF: 'refs/tags/v0.2.0',
      INPUT_RELEASE_VERSION: '',
    });
    assert.equal(stableTag.status, 0);
    assert.deepEqual(stableTag.outputs, {
      version: '0.2.0',
      tag: 'v0.2.0',
      checkout_ref: 'refs/tags/v0.2.0',
      is_stable: 'true',
      image: 'ghcr-reg/yujxzjcn/hidesign',
    });

    // Pre-release dispatch v0.3.0-rc.1 -> bare 0.3.0-rc.1, is_stable=false (does NOT clobber :latest)
    const prereleaseDispatch = await runResolve({
      GITHUB_REF: 'refs/heads/main',
      INPUT_RELEASE_VERSION: 'v0.3.0-rc.1',
    });
    assert.equal(prereleaseDispatch.status, 0);
    assert.equal(prereleaseDispatch.outputs.version, '0.3.0-rc.1');
    assert.equal(prereleaseDispatch.outputs.checkout_ref, 'refs/tags/v0.3.0-rc.1');
    assert.equal(prereleaseDispatch.outputs.is_stable, 'false');

    // Empty ref + empty input -> fails closed
    const missingInput = await runResolve({
      GITHUB_REF: 'refs/heads/main',
      INPUT_RELEASE_VERSION: '',
    });
    assert.notEqual(missingInput.status, 0);

    // Malformed semver (e.g. sha-7fd2236 or main or 0.2 or 01.2.0) -> fails closed
    for (const badVer of ['sha-7fd2236', 'main', '0.2', '01.2.0', '0.2.0;rm']) {
      const bad = await runResolve({
        GITHUB_REF: 'refs/heads/main',
        INPUT_RELEASE_VERSION: badVer,
      });
      assert.notEqual(bad.status, 0, `Expected resolver to reject invalid version "${badVer}"`);
    }

    // Workspace parity check passes for current rootVersion and fails on mismatched version
    const parityOut = path.join(tmpDir, 'parity-out.txt');
    await fs.writeFile(parityOut, '', 'utf8');
    const parityOk = spawnSync('bash', ['-c', parityScript], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        EXPECTED_VERSION: rootVersion,
        GITHUB_OUTPUT: parityOut,
      },
      encoding: 'utf8',
    });
    assert.equal(parityOk.status, 0, parityOk.stderr);

    const parityMismatch = spawnSync('bash', ['-c', parityScript], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        EXPECTED_VERSION: '99.99.99',
        GITHUB_OUTPUT: parityOut,
      },
      encoding: 'utf8',
    });
    assert.notEqual(parityMismatch.status, 0);
    assert.match(parityMismatch.stderr, /Version mismatch/);

    // 3. Extract and execute the verify-ghcr.py multi-arch manifest verifier across edge cases
    const verifyPyMatch = workflowSrc.match(
      /cat <<'PY' > "\$\{RUNNER_TEMP\}\/verify-ghcr\.py"\n((?:(?: {10}.*)?\n)+?) {10}PY\n/
    );
    assert.ok(verifyPyMatch, 'Expected verify-ghcr.py block in docker-publish.yml');
    const verifyPyCode = verifyPyMatch[1]
      .split('\n')
      .map((l) => (l.startsWith('          ') ? l.slice(10) : l))
      .join('\n');

    const expectedDigest = `sha256:${'b'.repeat(64)}`;
    const runVerifyPy = (payload: unknown, expectedVersion = '0.2.0') =>
      spawnSync('python3', ['-c', verifyPyCode], {
        input: JSON.stringify(payload),
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          EXPECTED_DIGEST: expectedDigest,
          EXPECTED_VERSION: expectedVersion,
        },
        encoding: 'utf8',
      });

    const validInspection = {
      manifest: { digest: expectedDigest },
      image: {
        'linux/amd64': {
          config: { Labels: { 'org.opencontainers.image.version': '0.2.0' } },
        },
        'linux/arm64': {
          config: { Labels: { 'org.opencontainers.image.version': '0.2.0' } },
        },
      },
    };
    assert.equal(runVerifyPy(validInspection).status, 0);

    // Missing linux/arm64 -> fails
    assert.notEqual(
      runVerifyPy({
        manifest: { digest: expectedDigest },
        image: {
          'linux/amd64': validInspection.image['linux/amd64'],
        },
      }).status,
      0
    );

    // Mismatched OCI version label -> fails
    assert.notEqual(runVerifyPy(validInspection, '0.2.1').status, 0);

    // Mismatched top-level manifest digest -> fails
    assert.notEqual(
      runVerifyPy({
        ...validInspection,
        manifest: { digest: `sha256:${'c'.repeat(64)}` },
      }).status,
      0
    );

    // 4. Extract and test the legacy branch/SHA pruning Python step against a local mock API server
    const prunePyMatch = workflowSrc.match(
      /- name: Prune legacy branch and commit-SHA package versions[\s\S]*?python3 - <<'PY'\n((?:(?: {10}.*)?\n)+?) {10}PY\n/
    );
    assert.ok(prunePyMatch, 'Expected Prune legacy branch and commit-SHA step in docker-publish.yml');
    const rawPrunePy = prunePyMatch[1]
      .split('\n')
      .map((l) => (l.startsWith('          ') ? l.slice(10) : l))
      .join('\n');

    const http = await import('node:http');
    const deletedIds: number[] = [];
    let simulateForbidden = false;
    const mockServer = http.createServer((req, res) => {
      if (simulateForbidden) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Resource not accessible by integration' }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/users/YujxZJCN/packages/container/hidesign/versions')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 101,
              name: expectedDigest,
              metadata: { container: { tags: ['latest', '0.2.0'] } },
            },
            {
              id: 102,
              name: `sha256:${'1'.repeat(64)}`,
              metadata: { container: { tags: ['0.1.0'] } },
            },
            {
              id: 103,
              name: `sha256:${'2'.repeat(64)}`,
              metadata: { container: { tags: ['0.3.0-rc.1'] } },
            },
            {
              id: 104,
              name: `sha256:${'3'.repeat(64)}`,
              metadata: { container: { tags: [] } }, // untagged child arch manifest: MUST keep
            },
            {
              id: 105,
              name: `sha256:${'4'.repeat(64)}`,
              metadata: { container: { tags: ['latest', 'sha-7fd2236'] } }, // carries latest: MUST keep
            },
            {
              id: 106,
              name: `sha256:${'5'.repeat(64)}`,
              metadata: { container: { tags: ['0.2.0', 'sha-7fd2236'] } }, // carries semver: MUST keep
            },
            {
              id: 201,
              name: `sha256:${'6'.repeat(64)}`,
              metadata: { container: { tags: ['sha-7fd2236', 'main'] } }, // legacy only: MUST prune
            },
            {
              id: 202,
              name: `sha256:${'7'.repeat(64)}`,
              metadata: { container: { tags: ['sha-e244696'] } }, // legacy only: MUST prune
            },
          ])
        );
        return;
      }
      const delMatch = req.url?.match(/\/users\/YujxZJCN\/packages\/container\/hidesign\/versions\/(\d+)$/);
      if (req.method === 'DELETE' && delMatch) {
        deletedIds.push(Number(delMatch[1]));
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = mockServer.address();
      assert.ok(addr && typeof addr === 'object');
      const localPrunePy = rawPrunePy.replaceAll(
        'https://api.github.com',
        `http://127.0.0.1:${addr.port}`
      );

      const pruneRes = await execFileAsync('python3', ['-c', localPrunePy], {
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          GITHUB_TOKEN: 'mock-token',
          REPO_OWNER: 'YujxZJCN',
          VERSION_DIGEST: expectedDigest,
        },
        encoding: 'utf8',
      });
      assert.deepEqual(deletedIds, [201, 202]);
      assert.match(pruneRes.stdout, /Pruned 2 legacy/);

      // HTTP 403 must degrade gracefully with exit code 0 instead of breaking release publishing
      simulateForbidden = true;
      const forbiddenRes = await execFileAsync('python3', ['-c', localPrunePy], {
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          GITHUB_TOKEN: 'mock-token',
          REPO_OWNER: 'YujxZJCN',
          VERSION_DIGEST: expectedDigest,
        },
        encoding: 'utf8',
      });
      assert.match(forbiddenRes.stdout, /Skipping legacy GHCR tag cleanup/);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
