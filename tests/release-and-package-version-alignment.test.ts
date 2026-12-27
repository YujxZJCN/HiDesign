import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(process.cwd());
const RECONCILE_SCRIPT = path.join(REPO_ROOT, '.github/scripts/ghcr-reconcile.py');
const SMOKE_BOOT_SCRIPT = path.join(REPO_ROOT, '.github/scripts/docker-smoke-boot.sh');
const WORKFLOW_PATH = path.join(REPO_ROOT, '.github/workflows/docker-publish.yml');

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

const WORKSPACE_MANIFESTS = [
  'apps/web/package.json',
  'packages/shared/package.json',
  'packages/db/package.json',
  'packages/open-design-kit/package.json',
  'packages/agent-core/package.json',
] as const;

function parseGithubOutput(raw: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) parsed[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return parsed;
}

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

  const [cliRunnerSrc, mcpServerSrc, webMcpSrc, specExporterSrc, readmeEn, readmeZh] =
    await Promise.all([
      fs.readFile(path.join(REPO_ROOT, 'packages/agent-core/src/localCliRunner.ts'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'packages/agent-core/src/localMcpServer.ts'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'apps/web/app/api/mcp/route.ts'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'apps/web/src/lib/productSpecExporter.ts'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'README.md'), 'utf8'),
      fs.readFile(path.join(REPO_ROOT, 'README.zh-CN.md'), 'utf8'),
    ]);
  assert.ok(
    cliRunnerSrc.includes(
      `clientInfo: { name: 'hidesign', title: 'HiDesign', version: '${rootPkg.version}' }`
    ),
    `localCliRunner.ts clientInfo.version must match ${rootPkg.version}`
  );
  assert.match(
    mcpServerSrc,
    new RegExp(
      `name:\\s*'hidesign-local-mcp',[\\s\\S]{0,80}?version:\\s*'${rootPkg.version.replaceAll('.', '\\.')}'`
    ),
    `localMcpServer.ts serverInfo.version must match ${rootPkg.version}`
  );
  const handoffMatches = [
    ...webMcpSrc.matchAll(/name:\s*'hidesign-mcp-handoff',[\s\S]{0,80}?version:\s*'([^']+)'/g),
  ].map((m) => m[1]);
  assert.equal(handoffMatches.length, 2, 'Expected 2 hidesign-mcp-handoff serverInfo blocks');
  assert.deepEqual(
    handoffMatches,
    [rootPkg.version, rootPkg.version],
    `apps/web/app/api/mcp/route.ts serverInfo.version must match ${rootPkg.version}`
  );
  assert.ok(
    specExporterSrc.includes(`appVersion: opts?.appVersion || '${rootPkg.version}'`),
    `productSpecExporter.ts default appVersion must match ${rootPkg.version}`
  );
  assert.ok(
    readmeEn.includes(`:\`${rootPkg.version}\``) || readmeEn.includes(`:${rootPkg.version}\``),
    `README.md Docker version pin example must reference :${rootPkg.version}`
  );
  assert.ok(
    readmeZh.includes(`:${rootPkg.version}\``),
    `README.zh-CN.md Docker version pin example must reference :${rootPkg.version}`
  );

  // Verify the reconciler's self-check and verify-workspace pass directly on the repository
  const selfCheck = spawnSync('python3', [RECONCILE_SCRIPT, 'self-check'], { encoding: 'utf8' });
  assert.equal(selfCheck.status, 0, selfCheck.stderr);

  const wsVerify = spawnSync(
    'python3',
    [RECONCILE_SCRIPT, 'verify-workspace', '--repo-root', REPO_ROOT, '--expected-version', rootPkg.version],
    { encoding: 'utf8' }
  );
  assert.equal(wsVerify.status, 0, wsVerify.stderr);
});

test('ghcr-reconcile.py enforces semver resolution, full manifest+lockfile+MCP parity, immutable tag conflict protection, and :latest rollback prevention', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-reconcile-test-'));
  try {
    const runReconcile = async (args: string[]) => {
      const outPath = path.join(tmpDir, `out-${Math.random().toString(36).slice(2)}.txt`);
      await fs.writeFile(outPath, '', 'utf8');
      const fullArgs = args.includes('--no-output')
        ? args.filter((a) => a !== '--no-output')
        : [...args, '--github-output', outPath];
      const res = spawnSync('python3', [RECONCILE_SCRIPT, ...fullArgs], {
        encoding: 'utf8',
      });
      const outputs = parseGithubOutput(await fs.readFile(outPath, 'utf8'));
      return { status: res.status, stdout: res.stdout, stderr: res.stderr, outputs };
    };

    // 1. resolve-release: stable tag push, pre-release dispatch, whitespace trimming, conflict & malformed rejection
    const stableTag = await runReconcile([
      'resolve-release',
      '--github-ref',
      'refs/tags/v0.2.0',
      '--input-release-version',
      '',
      '--repo-owner',
      'YujxZJCN',
      '--registry',
      'ghcr-reg',
    ]);
    assert.equal(stableTag.status, 0, stableTag.stderr);
    assert.deepEqual(stableTag.outputs, {
      version: '0.2.0',
      tag: 'v0.2.0',
      checkout_ref: 'refs/tags/v0.2.0',
      is_stable: 'true',
      image: 'ghcr-reg/yujxzjcn/hidesign',
    });

    const trimmedDispatch = await runReconcile([
      'resolve-release',
      '--github-ref',
      'refs/heads/main',
      '--input-release-version',
      '  v0.3.0-rc.1  ',
      '--repo-owner',
      'YujxZJCN',
      '--registry',
      'ghcr-reg',
    ]);
    assert.equal(trimmedDispatch.status, 0, trimmedDispatch.stderr);
    assert.equal(trimmedDispatch.outputs.version, '0.3.0-rc.1');
    assert.equal(trimmedDispatch.outputs.checkout_ref, 'refs/tags/v0.3.0-rc.1');
    assert.equal(trimmedDispatch.outputs.is_stable, 'false');

    // Conflicting tag ref vs release_version input must fail closed
    const conflictingRef = await runReconcile([
      'resolve-release',
      '--github-ref',
      'refs/tags/v0.2.0',
      '--input-release-version',
      '0.2.1',
      '--repo-owner',
      'YujxZJCN',
      '--registry',
      'ghcr-reg',
    ]);
    assert.notEqual(conflictingRef.status, 0);
    assert.match(conflictingRef.stderr, /conflicting tag ref/);

    // Empty / whitespace-only / malformed inputs must fail closed
    for (const badVer of ['', '   ', 'sha-7fd2236', 'main', '0.2', '01.2.0', '0.2.0;rm', '0.2.0-']) {
      const bad = await runReconcile([
        'resolve-release',
        '--github-ref',
        'refs/heads/main',
        '--input-release-version',
        badVer,
        '--repo-owner',
        'YujxZJCN',
        '--registry',
        'ghcr-reg',
      ]);
      assert.notEqual(bad.status, 0, `Expected resolver to reject "${badVer}"`);
    }

    // 2. verify-workspace: detects drift in package.json, package-lock.json, or MCP runtime source
    const mismatchVer = spawnSync(
      'python3',
      [RECONCILE_SCRIPT, 'verify-workspace', '--repo-root', REPO_ROOT, '--expected-version', '99.99.99'],
      { encoding: 'utf8' }
    );
    assert.notEqual(mismatchVer.status, 0);
    assert.match(mismatchVer.stderr, /Version mismatch/);

    const fakeRepo = path.join(tmpDir, 'fake-repo');
    await fs.mkdir(path.join(fakeRepo, 'packages/agent-core/src'), { recursive: true });
    for (const rel of ['package.json', 'package-lock.json', ...WORKSPACE_MANIFESTS]) {
      await fs.mkdir(path.dirname(path.join(fakeRepo, rel)), { recursive: true });
      await fs.copyFile(path.join(REPO_ROOT, rel), path.join(fakeRepo, rel));
    }
    await fs.copyFile(
      path.join(REPO_ROOT, 'packages/agent-core/src/localCliRunner.ts'),
      path.join(fakeRepo, 'packages/agent-core/src/localCliRunner.ts')
    );
    await fs.copyFile(
      path.join(REPO_ROOT, 'packages/agent-core/src/localMcpServer.ts'),
      path.join(fakeRepo, 'packages/agent-core/src/localMcpServer.ts')
    );

    const rootVersion = (
      JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
        version: string;
      }
    ).version;

    // Drift package-lock.json root version -> must fail closed
    const lockCopy = JSON.parse(await fs.readFile(path.join(fakeRepo, 'package-lock.json'), 'utf8')) as {
      version: string;
    };
    lockCopy.version = '0.0.9';
    await fs.writeFile(path.join(fakeRepo, 'package-lock.json'), JSON.stringify(lockCopy), 'utf8');
    const driftedLockRes = spawnSync(
      'python3',
      [RECONCILE_SCRIPT, 'verify-workspace', '--repo-root', fakeRepo, '--expected-version', rootVersion],
      { encoding: 'utf8' }
    );
    assert.notEqual(driftedLockRes.status, 0);
    assert.match(driftedLockRes.stderr, /package-lock\.json/);

    // Restore lockfile, drift MCP server version -> must fail closed
    await fs.copyFile(path.join(REPO_ROOT, 'package-lock.json'), path.join(fakeRepo, 'package-lock.json'));
    const mcpDrifted = (
      await fs.readFile(path.join(fakeRepo, 'packages/agent-core/src/localMcpServer.ts'), 'utf8')
    ).replace(`version: '${rootVersion}'`, "version: '0.0.1'");
    await fs.writeFile(path.join(fakeRepo, 'packages/agent-core/src/localMcpServer.ts'), mcpDrifted, 'utf8');
    const driftedMcpRes = spawnSync(
      'python3',
      [RECONCILE_SCRIPT, 'verify-workspace', '--repo-root', fakeRepo, '--expected-version', rootVersion],
      { encoding: 'utf8' }
    );
    assert.notEqual(driftedMcpRes.status, 0);
    assert.match(driftedMcpRes.stderr, /localMcpServer\.ts/);

    // Historical tags without online /api/mcp or productSpecExporter.ts remain backward-compatible
    await fs.copyFile(
      path.join(REPO_ROOT, 'packages/agent-core/src/localMcpServer.ts'),
      path.join(fakeRepo, 'packages/agent-core/src/localMcpServer.ts')
    );
    const historicalPassRes = spawnSync(
      'python3',
      [RECONCILE_SCRIPT, 'verify-workspace', '--repo-root', fakeRepo, '--expected-version', rootVersion],
      { encoding: 'utf8' }
    );
    assert.equal(historicalPassRes.status, 0, historicalPassRes.stderr);

    // Drift online /api/mcp serverInfo.version -> must fail closed when present
    await fs.mkdir(path.join(fakeRepo, 'apps/web/app/api/mcp'), { recursive: true });
    await fs.mkdir(path.join(fakeRepo, 'apps/web/src/lib'), { recursive: true });
    await fs.copyFile(
      path.join(REPO_ROOT, 'apps/web/src/lib/productSpecExporter.ts'),
      path.join(fakeRepo, 'apps/web/src/lib/productSpecExporter.ts')
    );
    const webMcpDrifted = (
      await fs.readFile(path.join(REPO_ROOT, 'apps/web/app/api/mcp/route.ts'), 'utf8')
    ).replace(`version: '${rootVersion}'`, "version: '0.0.2'");
    await fs.writeFile(path.join(fakeRepo, 'apps/web/app/api/mcp/route.ts'), webMcpDrifted, 'utf8');
    const driftedWebMcpRes = spawnSync(
      'python3',
      [RECONCILE_SCRIPT, 'verify-workspace', '--repo-root', fakeRepo, '--expected-version', rootVersion],
      { encoding: 'utf8' }
    );
    assert.notEqual(driftedWebMcpRes.status, 0);
    assert.match(driftedWebMcpRes.stderr, /api\/mcp\/route\.ts/);

    // Restore /api/mcp, drift productSpecExporter.ts default appVersion -> must fail closed
    await fs.copyFile(
      path.join(REPO_ROOT, 'apps/web/app/api/mcp/route.ts'),
      path.join(fakeRepo, 'apps/web/app/api/mcp/route.ts')
    );
    const specDrifted = (
      await fs.readFile(path.join(REPO_ROOT, 'apps/web/src/lib/productSpecExporter.ts'), 'utf8')
    ).replace(
      `appVersion: opts?.appVersion || '${rootVersion}'`,
      "appVersion: opts?.appVersion || '0.0.2'"
    );
    await fs.writeFile(
      path.join(fakeRepo, 'apps/web/src/lib/productSpecExporter.ts'),
      specDrifted,
      'utf8'
    );
    const driftedSpecRes = spawnSync(
      'python3',
      [RECONCILE_SCRIPT, 'verify-workspace', '--repo-root', fakeRepo, '--expected-version', rootVersion],
      { encoding: 'utf8' }
    );
    assert.notEqual(driftedSpecRes.status, 0);
    assert.match(driftedSpecRes.stderr, /productSpecExporter\.ts/);

    // 3. image-state: complete vs repair vs immutable tag identity conflict
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const digest020 = `sha256:${'2'.repeat(64)}`;
    const writeInspection = async (name: string, payload: unknown) => {
      const fp = path.join(tmpDir, name);
      await fs.writeFile(fp, JSON.stringify(payload), 'utf8');
      return fp;
    };

    const complete020Path = await writeInspection('complete-020.json', {
      manifest: { digest: digest020 },
      image: {
        'linux/amd64': {
          config: {
            Labels: {
              'org.opencontainers.image.version': '0.2.0',
              'org.opencontainers.image.revision': shaA,
            },
          },
        },
        'linux/arm64': {
          config: {
            Labels: {
              'org.opencontainers.image.version': '0.2.0',
              'org.opencontainers.image.revision': shaA,
            },
          },
        },
      },
    });

    const completeState = await runReconcile([
      'image-state',
      '--inspection',
      complete020Path,
      '--expected-version',
      '0.2.0',
      '--expected-revision',
      shaA,
      '--expected-digest',
      digest020,
      '--require-complete',
    ]);
    assert.equal(completeState.status, 0, completeState.stderr);
    assert.equal(completeState.outputs.state, 'complete');
    assert.equal(completeState.outputs.digest, digest020);
    assert.equal(completeState.outputs.missing_platforms, '');

    // Immutable version tag conflict (moved git tag to shaB) -> MUST fail closed
    const conflictState = await runReconcile([
      'image-state',
      '--inspection',
      complete020Path,
      '--expected-version',
      '0.2.0',
      '--expected-revision',
      shaB,
    ]);
    assert.notEqual(conflictState.status, 0);
    assert.match(conflictState.stderr, /existing version tag identity conflict/);

    // Incomplete single-arch manifest -> state=repair without --require-complete, fails with --require-complete
    const partialPath = await writeInspection('partial-020.json', {
      manifest: { digest: digest020 },
      image: {
        'linux/amd64': {
          config: {
            Labels: {
              'org.opencontainers.image.version': '0.2.0',
              'org.opencontainers.image.revision': shaA,
            },
          },
        },
      },
    });
    const repairState = await runReconcile([
      'image-state',
      '--inspection',
      partialPath,
      '--expected-version',
      '0.2.0',
      '--expected-revision',
      shaA,
    ]);
    assert.equal(repairState.status, 0, repairState.stderr);
    assert.equal(repairState.outputs.state, 'repair');
    assert.equal(repairState.outputs.missing_platforms, 'linux/arm64');

    const rejectedPartial = await runReconcile([
      'image-state',
      '--inspection',
      partialPath,
      '--expected-version',
      '0.2.0',
      '--expected-revision',
      shaA,
      '--require-complete',
    ]);
    assert.notEqual(rejectedPartial.status, 0);

    // Cross-platform revision disagreement -> fails closed
    const splitBrainPath = await writeInspection('split-brain.json', {
      manifest: { digest: digest020 },
      image: {
        'linux/amd64': {
          config: {
            Labels: {
              'org.opencontainers.image.version': '0.2.0',
              'org.opencontainers.image.revision': shaA,
            },
          },
        },
        'linux/arm64': {
          config: {
            Labels: {
              'org.opencontainers.image.version': '0.2.0',
              'org.opencontainers.image.revision': shaB,
            },
          },
        },
      },
    });
    const splitBrainRes = await runReconcile([
      'image-state',
      '--inspection',
      splitBrainPath,
      '--expected-version',
      '0.2.0',
      '--expected-revision',
      shaA,
    ]);
    assert.notEqual(splitBrainRes.status, 0);
    assert.match(splitBrainRes.stderr, /disagree/);

    // 4. latest-action: prevents :latest rollback on older patch/minor, supports numeric 0.10.0 > 0.2.0, noop, promote, prerelease
    const digest030 = `sha256:${'3'.repeat(64)}`;
    const latest030Path = await writeInspection('latest-030.json', {
      manifest: { digest: digest030 },
      image: {
        'linux/amd64': {
          config: {
            Labels: {
              'org.opencontainers.image.version': '0.3.0',
              'org.opencontainers.image.revision': shaB,
            },
          },
        },
        'linux/arm64': {
          config: {
            Labels: {
              'org.opencontainers.image.version': '0.3.0',
              'org.opencontainers.image.revision': shaB,
            },
          },
        },
      },
    });

    // Re-dispatching 0.2.0 or backporting 0.2.1 when :latest is 0.3.0 MUST return skip-newer (never roll :latest backward!)
    for (const olderVer of ['0.2.0', '0.2.1', '0.1.9']) {
      const skipNewer = await runReconcile([
        'latest-action',
        '--inspection',
        latest030Path,
        '--target-digest',
        digest020,
        '--target-version',
        olderVer,
        '--is-stable',
        'true',
      ]);
      assert.equal(skipNewer.status, 0, skipNewer.stderr);
      assert.equal(skipNewer.outputs.action, 'skip-newer');
      assert.equal(skipNewer.outputs.current_version, '0.3.0');
    }

    // Same version + same digest + complete platforms -> noop
    const noopLatest = await runReconcile([
      'latest-action',
      '--inspection',
      complete020Path,
      '--target-digest',
      digest020,
      '--target-version',
      '0.2.0',
      '--is-stable',
      'true',
    ]);
    assert.equal(noopLatest.status, 0, noopLatest.stderr);
    assert.equal(noopLatest.outputs.action, 'noop');

    // Numeric semver comparison: 0.10.0 > 0.3.0 -> promote (NOT lexicographic '0.10.0' < '0.3.0'!)
    const promote010 = await runReconcile([
      'latest-action',
      '--inspection',
      latest030Path,
      '--target-digest',
      `sha256:${'9'.repeat(64)}`,
      '--target-version',
      '0.10.0',
      '--is-stable',
      'true',
    ]);
    assert.equal(promote010.status, 0, promote010.stderr);
    assert.equal(promote010.outputs.action, 'promote');

    // Pre-release -> skip-prerelease
    const skipPre = await runReconcile([
      'latest-action',
      '--inspection',
      complete020Path,
      '--target-digest',
      `sha256:${'8'.repeat(64)}`,
      '--target-version',
      '0.4.0-rc.1',
      '--is-stable',
      'false',
    ]);
    assert.equal(skipPre.status, 0, skipPre.stderr);
    assert.equal(skipPre.outputs.action, 'skip-prerelease');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ghcr-reconcile.py prune-legacy paginates across 100+ package versions, preserves semver/latest/untagged blobs, and degrades cleanly on HTTP 403', async () => {
  const keepDigest = `sha256:${'f'.repeat(64)}`;
  const deletedIds: number[] = [];
  const requestedPages: number[] = [];
  let simulateForbidden = false;

  // Page 1: 100 entries (current release, historical semver, pre-release, mixed semver+sha, latest+sha, 1 legacy, and 94 untagged blobs)
  const page1 = [
    {
      id: 101,
      name: keepDigest,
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
      name: `sha256:${'4'.repeat(64)}`,
      metadata: { container: { tags: ['latest', 'sha-7fd2236'] } }, // carries latest -> keep
    },
    {
      id: 105,
      name: `sha256:${'5'.repeat(64)}`,
      metadata: { container: { tags: ['0.2.0', 'sha-7fd2236'] } }, // carries semver -> keep
    },
    {
      id: 201,
      name: `sha256:${'6'.repeat(64)}`,
      metadata: { container: { tags: ['sha-7fd2236', 'main'] } }, // legacy on page 1 -> prune
    },
    ...Array.from({ length: 94 }, (_, idx) => ({
      id: 1000 + idx,
      name: `sha256:${String(idx).padStart(64, '0')}`,
      metadata: { container: { tags: [] } }, // untagged child arch manifest -> keep
    })),
  ];
  assert.equal(page1.length, 100);

  // Page 2: legacy versions pushed past the first 100 entries by untagged blobs
  const page2 = [
    {
      id: 202,
      name: `sha256:${'7'.repeat(64)}`,
      metadata: { container: { tags: ['sha-e244696'] } }, // legacy on page 2 -> prune
    },
    {
      id: 203,
      name: `sha256:${'8'.repeat(64)}`,
      metadata: { container: { tags: ['master'] } }, // legacy branch tag on page 2 -> prune
    },
  ];

  const mockServer = http.createServer((req, res) => {
    if (simulateForbidden) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Resource not accessible by integration' }));
      return;
    }
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (
      req.method === 'GET' &&
      parsedUrl.pathname === '/users/YujxZJCN/packages/container/hidesign/versions'
    ) {
      const page = Number(parsedUrl.searchParams.get('page') || '1');
      requestedPages.push(page);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(page === 1 ? page1 : page === 2 ? page2 : []));
      return;
    }
    const delMatch = parsedUrl.pathname.match(
      /^\/users\/YujxZJCN\/packages\/container\/hidesign\/versions\/(\d+)$/
    );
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
    const apiBase = `http://127.0.0.1:${addr.port}`;

    const pruneRes = await execFileAsync(
      'python3',
      [
        RECONCILE_SCRIPT,
        'prune-legacy',
        '--owner',
        'YujxZJCN',
        '--package',
        'hidesign',
        '--keep-digest',
        keepDigest,
        '--api-base',
        apiBase,
      ],
      {
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          GITHUB_TOKEN: 'mock-token',
        },
        encoding: 'utf8',
      }
    );
    assert.deepEqual(requestedPages, [1, 2]);
    assert.deepEqual(deletedIds, [201, 202, 203]);
    assert.match(pruneRes.stdout, /Pruned 3 legacy/);

    simulateForbidden = true;
    const forbiddenRes = await execFileAsync(
      'python3',
      [
        RECONCILE_SCRIPT,
        'prune-legacy',
        '--owner',
        'YujxZJCN',
        '--package',
        'hidesign',
        '--keep-digest',
        keepDigest,
        '--api-base',
        apiBase,
      ],
      {
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          GITHUB_TOKEN: 'mock-token',
        },
        encoding: 'utf8',
      }
    );
    assert.match(forbiddenRes.stdout, /Skipping legacy GHCR tag cleanup/);
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});

test('docker-publish.yml and docker-smoke-boot.sh enforce serialized release concurrency, idempotent noop skipping, and runtime container health checks', async () => {
  const [workflowSrc, bootSrc] = await Promise.all([
    fs.readFile(WORKFLOW_PATH, 'utf8'),
    fs.readFile(SMOKE_BOOT_SCRIPT, 'utf8'),
  ]);

  // Bash syntax validation on docker-smoke-boot.sh
  const syntaxCheck = spawnSync('bash', ['-n', SMOKE_BOOT_SCRIPT], { encoding: 'utf8' });
  assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr);

  // Missing image-ref argument fails closed
  const emptyInvoke = spawnSync('bash', [SMOKE_BOOT_SCRIPT], { encoding: 'utf8' });
  assert.notEqual(emptyInvoke.status, 0);

  // Smoke boot script checks /api/health, /, running state, and non-root `node` user
  assert.match(bootSrc, /\/api\/health/);
  assert.match(bootSrc, /hidesign-web/);
  assert.match(bootSrc, /id -un/);
  assert.match(bootSrc, /"node"/);

  // Workflow contracts: serialized release concurrency group, idempotent build skip, no-rollback latest, and runtime boot in both smoke and release verify
  assert.match(workflowSrc, /format\('\{0\}-release',\s*github\.workflow\)/);
  assert.match(workflowSrc, /if:\s*\$\{\{\s*needs\.prepare\.outputs\.version_state\s*!=\s*'complete'\s*\}\}/);
  assert.match(workflowSrc, /needs\.build\.result\s*==\s*'skipped'/);
  assert.match(workflowSrc, /latest-action/);
  assert.match(workflowSrc, /\$\{LATEST_ACTION\}"\s*!=\s*"skip-newer"/);
  assert.match(workflowSrc, /load:\s*true/);
  assert.match(workflowSrc, /docker pull "\$\{IMAGE_REPO\}:\$\{RELEASE_VERSION\}"/);
  assert.equal(
    (workflowSrc.match(/bash (?:\.docker-control\/)?\.github\/scripts\/docker-smoke-boot\.sh/g) || []).length,
    2,
    'Expected docker-smoke-boot.sh invocation in both PR smoke job and post-logout release verification'
  );
});
