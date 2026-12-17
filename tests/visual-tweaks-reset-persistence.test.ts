import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  applyDesignTweaksPatch,
  applyProjectPatch,
  applyScopeOptionUpdate,
  buildExplicitTweaksCss,
  computeProjectPatch,
  DEFAULT_DESIGN_TWEAKS,
  mergeAgentResultIntoLatestProject,
  mergeProductGraphThreeWay,
  type ApplyProjectPatchMergeSummary,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  createNewProject,
  flushPendingProjectStoreWrites,
  getProjectById,
  registerUser,
  saveProject,
  saveWorkspaceByokSecret,
  getWorkspaceByokStatus,
  updateUserProfile,
  upsertCustomDsRecord,
  getCustomDsRecord,
  upsertDsSubscription,
  getDsSubscription,
} from '../packages/db/src/index.ts';
import { updateCustomDesignSystem } from '../packages/agent-core/src/assetsLoader.ts';
import { GET as projectGet, PUT as projectPut } from '../apps/web/app/api/projects/[id]/route.ts';

async function withIsolatedEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<T>
): Promise<T> {
  const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'hidesign-reset-persist-'));
  const saved: Record<string, string | undefined> = {};
  const allKeys = new Set(['HIDESIGN_DATA_DIR', 'DATABASE_URL', ...Object.keys(overrides)]);
  for (const k of allKeys) {
    saved[k] = process.env[k];
  }
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn(tmpDir);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    for (const k of allKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Failed to allocate port')));
      }
    });
  });
}

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
      }
    });
    ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error('CDP WebSocket closed mid-command'));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP connect timeout')), 4000);
      const onOpen = () => {
        clearTimeout(t);
        ws.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = () => {
        clearTimeout(t);
        ws.removeEventListener('open', onOpen);
        reject(new Error(`Failed to connect CDP WebSocket: ${wsUrl}`));
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onErr, { once: true });
    });
    return new SimpleCdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP timeout on ${method}`));
        }
      }, 6000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'CDP Runtime.evaluate exception'
      );
    }
    return res.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

test('Visual Tweaks individual & full reset ("恢复设计规范默认样式") persist across JSON wire serialization, ?compact=1 PUT, coalesced flush, and cold reload', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async (tmpDir) => {
    const created = await createNewProject('巷口烘焙微调持久化测试', '测试外观微调重置后刷新不回弹', {
      workspaceId: 'ws-demo',
    });

    // Step 1: Customize every tweak item via real client patch pipeline (computeProjectPatch -> JSON.stringify -> PUT ?compact=1)
    const customizedLocal: ProjectRecord = {
      ...created,
      activeStage: 'prototype',
      files: {
        'index.html': '<!doctype html><html><head><title>巷口烘焙</title></head><body><h1>今日出炉</h1></body></html>',
      },
      productGraph: {
        ...created.productGraph,
        tweaks: applyDesignTweaksPatch(created.productGraph.tweaks, {
          accentColor: '#be123c',
          radiusPx: 16,
          densityScale: 1.18,
          fontMood: 'editorial',
          darkMode: true,
          themePolarity: 'dark',
        }),
      },
    };
    const customizeWireBody = JSON.stringify(computeProjectPatch(created, customizedLocal));
    const putCustomRes = await projectPut(
      new Request(`http://localhost/api/projects/${created.id}?compact=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: customizeWireBody,
      }),
      { params: Promise.resolve({ id: created.id }) }
    );
    assert.equal(putCustomRes.status, 200);

    const afterCustom = await getProjectById(created.id, 'ws-demo');
    assert.ok(afterCustom);
    assert.equal(afterCustom.productGraph.tweaks.accentColor, '#be123c');
    assert.equal(afterCustom.productGraph.tweaks.radiusPx, 16);
    assert.equal(afterCustom.productGraph.tweaks.densityScale, 1.18);
    assert.equal(afterCustom.productGraph.tweaks.fontMood, 'editorial');
    assert.equal(afterCustom.productGraph.tweaks.darkMode, true);
    assert.equal(afterCustom.productGraph.tweaks.themePolarity, 'dark');

    // Step 2: Individual tweak reset — reset ONLY accentColor back to "跟随规范" (undefined), preserving radiusPx/density/font/theme
    const resetAccentOnlyLocal: ProjectRecord = {
      ...afterCustom,
      productGraph: {
        ...afterCustom.productGraph,
        tweaks: applyDesignTweaksPatch(afterCustom.productGraph.tweaks, {
          accentColor: undefined,
        }),
      },
    };
    assert.equal('accentColor' in resetAccentOnlyLocal.productGraph.tweaks, false);
    const putResetAccentRes = await projectPut(
      new Request(`http://localhost/api/projects/${created.id}?compact=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(computeProjectPatch(afterCustom, resetAccentOnlyLocal)),
      }),
      { params: Promise.resolve({ id: created.id }) }
    );
    assert.equal(putResetAccentRes.status, 200);

    const afterAccentReset = await getProjectById(created.id, 'ws-demo');
    assert.ok(afterAccentReset);
    assert.equal(afterAccentReset.productGraph.tweaks.accentColor, undefined);
    assert.equal('accentColor' in afterAccentReset.productGraph.tweaks, false);
    assert.equal(afterAccentReset.productGraph.tweaks.radiusPx, 16, 'sibling radiusPx must survive');
    assert.equal(afterAccentReset.productGraph.tweaks.fontMood, 'editorial');

    // Step 3: Individual tweak reset — reset ONLY radiusPx back to "跟随规范" (undefined)
    const resetRadiusOnlyLocal: ProjectRecord = {
      ...afterAccentReset,
      productGraph: {
        ...afterAccentReset.productGraph,
        tweaks: applyDesignTweaksPatch(afterAccentReset.productGraph.tweaks, {
          radiusPx: undefined,
        }),
      },
    };
    const putResetRadiusRes = await projectPut(
      new Request(`http://localhost/api/projects/${created.id}?compact=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(computeProjectPatch(afterAccentReset, resetRadiusOnlyLocal)),
      }),
      { params: Promise.resolve({ id: created.id }) }
    );
    assert.equal(putResetRadiusRes.status, 200);

    const afterRadiusReset = await getProjectById(created.id, 'ws-demo');
    assert.ok(afterRadiusReset);
    assert.equal(afterRadiusReset.productGraph.tweaks.radiusPx, undefined);
    assert.equal('radiusPx' in afterRadiusReset.productGraph.tweaks, false);
    assert.equal(afterRadiusReset.productGraph.tweaks.densityScale, 1.18);

    // Step 4: Re-customize accentColor & radiusPx, then click "恢复设计规范默认样式" (full reset)
    const reCustomized = await saveProject({
      ...afterRadiusReset,
      productGraph: {
        ...afterRadiusReset.productGraph,
        tweaks: {
          accentColor: '#1d4ed8',
          radiusPx: 14,
          densityScale: 1.22,
          fontMood: 'mono',
          darkMode: true,
          themePolarity: 'dark',
        },
      },
    });
    const fullResetLocal: ProjectRecord = {
      ...reCustomized,
      productGraph: {
        ...reCustomized.productGraph,
        tweaks: applyDesignTweaksPatch(reCustomized.productGraph.tweaks, {
          accentColor: undefined,
          radiusPx: undefined,
          densityScale: 1,
          fontMood: 'design-system',
          darkMode: false,
          themePolarity: 'auto',
        }),
      },
    };

    const fullResetPutRes = await projectPut(
      new Request(`http://localhost/api/projects/${created.id}?compact=1&lite=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(computeProjectPatch(reCustomized, fullResetLocal)),
      }),
      { params: Promise.resolve({ id: created.id }) }
    );
    assert.equal(fullResetPutRes.status, 200);

    // Immediate GET before 100ms coalesced disk timer fires (simulating instant browser refresh!)
    const immediateGetRes = await projectGet(
      new Request(`http://localhost/api/projects/${created.id}?lite=1`),
      { params: Promise.resolve({ id: created.id }) }
    );
    assert.equal(immediateGetRes.status, 200);
    const immediateJson = (await immediateGetRes.json()) as { project: ProjectRecord };
    assert.deepEqual(immediateJson.project.productGraph.tweaks, {
      ...DEFAULT_DESIGN_TWEAKS,
    });
    assert.equal(
      buildExplicitTweaksCss(immediateJson.project.productGraph.tweaks, ':root { --accent: #1847b8; }'),
      '',
      'reset tweaks must emit zero explicit CSS override'
    );

    // Flush coalesced store writes to projects.json on disk and verify raw JSON file has no stale accentColor / radiusPx
    await flushPendingProjectStoreWrites(tmpDir);
    const rawDisk = JSON.parse(
      await fsPromises.readFile(path.join(tmpDir, 'projects.json'), 'utf8')
    ) as { projects: ProjectRecord[] };
    const onDiskProj = rawDisk.projects.find((p) => p.id === created.id);
    assert.ok(onDiskProj);
    assert.equal('accentColor' in onDiskProj.productGraph.tweaks, false);
    assert.equal('radiusPx' in onDiskProj.productGraph.tweaks, false);
    assert.deepEqual(onDiskProj.productGraph.tweaks, {
      ...DEFAULT_DESIGN_TWEAKS,
    });
  });
});

test('Switching Design System, direct PUT null tombstones, and concurrent 3-way tweaks reset never resurrect cleared accentColor or radiusPx', async () => {
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const base = await createNewProject('切换规范清微调测试', '测试切换规范与3路并发重置', {
      workspaceId: 'ws-demo',
    });
    const withOverrides = await saveProject({
      ...base,
      productGraph: {
        ...base.productGraph,
        designSystemSlug: 'claude',
        designSystemLocked: true,
        tweaks: {
          accentColor: '#15803d',
          radiusPx: 12,
          densityScale: 1.08,
          fontMood: 'sans',
          darkMode: true,
          themePolarity: 'dark',
        },
      },
    });

    // 1. Switching Design System (mirrors OpenDesignApp.applyDesignSystemToActive) clears accentColor/radiusPx/fontMood/polarity while keeping densityScale
    const switchedDsLocal: ProjectRecord = {
      ...withOverrides,
      productGraph: {
        ...withOverrides.productGraph,
        designSystemSlug: 'vercel',
        designSystemLocked: true,
        tweaks: applyDesignTweaksPatch(
          withOverrides.productGraph.tweaks,
          {
            densityScale: withOverrides.productGraph.tweaks.densityScale,
            fontMood: 'design-system',
            darkMode: false,
            themePolarity: 'auto',
          },
          { replaceOptionalIfOmitted: true }
        ),
      },
    };
    const wireSwitchPatch = JSON.parse(
      JSON.stringify(computeProjectPatch(withOverrides, switchedDsLocal))
    );
    const afterSwitch = applyProjectPatch(withOverrides, wireSwitchPatch);
    assert.equal(afterSwitch.productGraph.designSystemSlug, 'vercel');
    assert.equal(afterSwitch.productGraph.tweaks.accentColor, undefined);
    assert.equal(afterSwitch.productGraph.tweaks.radiusPx, undefined);
    assert.equal(afterSwitch.productGraph.tweaks.densityScale, 1.08);
    assert.equal(afterSwitch.productGraph.tweaks.fontMood, 'design-system');
    assert.equal(afterSwitch.productGraph.tweaks.themePolarity, 'auto');

    // 2. Direct partial PUT without baseProductGraph: untouched tweaks survive, while explicit null tombstones clear
    const partialDarkOnly = applyProjectPatch(withOverrides, {
      productGraph: {
        tweaks: { darkMode: false } as unknown as ProjectRecord['productGraph']['tweaks'],
      } as unknown as ProjectRecord['productGraph'],
    });
    assert.equal(partialDarkOnly.productGraph.tweaks.accentColor, '#15803d');
    assert.equal(partialDarkOnly.productGraph.tweaks.radiusPx, 12);
    assert.equal(partialDarkOnly.productGraph.tweaks.darkMode, false);

    const partialNullTombstone = applyProjectPatch(withOverrides, {
      productGraph: {
        tweaks: {
          accentColor: null,
          radiusPx: null,
        } as unknown as ProjectRecord['productGraph']['tweaks'],
      } as unknown as ProjectRecord['productGraph'],
    });
    assert.equal(partialNullTombstone.productGraph.tweaks.accentColor, undefined);
    assert.equal('accentColor' in partialNullTombstone.productGraph.tweaks, false);
    assert.equal(partialNullTombstone.productGraph.tweaks.radiusPx, undefined);
    assert.equal('radiusPx' in partialNullTombstone.productGraph.tweaks, false);
    assert.equal(partialNullTombstone.productGraph.tweaks.densityScale, 1.08);

    // 3. Concurrent 3-way tweaks merge: User A resets accentColor & radiusPx while User B concurrently changes densityScale
    const serverAfterUserB = applyProjectPatch(withOverrides, {
      productGraph: {
        ...withOverrides.productGraph,
        tweaks: { ...withOverrides.productGraph.tweaks, densityScale: 1.24 },
      },
      baseProductGraph: withOverrides.productGraph,
    });
    const userAResetLocal: ProjectRecord = {
      ...withOverrides,
      productGraph: {
        ...withOverrides.productGraph,
        tweaks: applyDesignTweaksPatch(withOverrides.productGraph.tweaks, {
          accentColor: undefined,
          radiusPx: undefined,
        }),
      },
    };
    let mergeSummary: ApplyProjectPatchMergeSummary | null = null;
    const mergedBoth = applyProjectPatch(
      serverAfterUserB,
      JSON.parse(JSON.stringify(computeProjectPatch(withOverrides, userAResetLocal))),
      {
        onMergeSummary: (s) => {
          mergeSummary = s;
        },
      }
    );
    assert.equal(mergedBoth.productGraph.tweaks.accentColor, undefined);
    assert.equal(mergedBoth.productGraph.tweaks.radiusPx, undefined);
    assert.equal(mergedBoth.productGraph.tweaks.densityScale, 1.24);
    assert.equal(
      mergeSummary?.productGraphMerged,
      true,
      '3-way concurrent tweaks merge must set productGraphMerged=true so ?compact=1 returns merged project'
    );
  });
});

test('Horizontal audit: clearing optional fields across ProductGraph, ProjectRecord, Versions, Scope options, Custom DS, Profile, and Vault never bounces back on reload', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
    },
    async () => {
      const reg = await registerUser({
        email: 'audit-clear@example.com',
        password: 'Password123!',
        name: 'Audit Designer',
      });
      const wsId = reg.user.workspaceId;

      // A. ProductGraph optional configs: designSystemLocked, wireframeConfig, prototypeConfig, prototypeConfig.entryFilePath, scope option description/tag
      const baseProj = await createNewProject('全量可选字段置空审计', '初始简报', {
        workspaceId: wsId,
        designSystemSlug: 'vercel',
        designSystemLocked: true,
      });
      const richProj = await saveProject({
        ...baseProj,
        files: {
          'index.html': '<!doctype html><html><body>Home</body></html>',
          'detail.html': '<!doctype html><html><body>Detail</body></html>',
        },
        versions: [
          {
            id: 'ver-1',
            projectId: baseProj.id,
            parentVersionId: null,
            branchName: 'main',
            stage: 'prototype',
            kind: 'prototype_html',
            filePath: 'index.html',
            label: '首版快照',
            content: '<!doctype html><html><body>Home</body></html>',
            note: '需要被清空的里程碑备注',
            pinned: true,
            createdAt: new Date().toISOString(),
          },
        ],
        activeVersionByKey: { 'index.html': 'ver-1' },
        stageSync: {
          sketchSyncedIdeaRev: 'rev-1',
          dismissedSketchIdeaRev: 'rev-1',
        },
        shareEnabled: true,
        productGraph: {
          ...baseProj.productGraph,
          designSystemLocked: true,
          wireframeConfig: { device: 'mobile', layout: 'multi-flow' },
          prototypeConfig: { architecture: 'multi-page', entryFilePath: 'detail.html' },
          genuiSurfaces: [
            {
              id: 'scope-v1',
              stage: 'idea',
              kind: 'multi-choice',
              title: '产品功能',
              description: '表面描述',
              options: [
                {
                  id: 'opt-1',
                  label: '出炉预约',
                  description: '支持提前锁单',
                  tag: '核心',
                },
                {
                  id: 'opt-2',
                  label: '会员积分',
                  description: '买单返积分',
                  tag: '可选',
                },
              ],
              defaultSelected: ['opt-1'],
              resolvedValue: ['opt-1', 'opt-2'],
            },
          ],
        },
      });

      // 1) Clear entryFilePath only, clear scope option description & tag, clear version note & unpin
      const afterScopeClear = applyScopeOptionUpdate(richProj, 'scope-v1', 'opt-1', {
        description: '',
        tag: '',
      });
      const step1Local: ProjectRecord = {
        ...afterScopeClear,
        versions: afterScopeClear.versions.map((v) => {
          const copy = { ...v, pinned: false };
          delete copy.note;
          return copy;
        }),
        productGraph: {
          ...afterScopeClear.productGraph,
          prototypeConfig: {
            architecture: 'multi-page',
          },
        },
      };
      const step1Saved = applyProjectPatch(
        richProj,
        JSON.parse(JSON.stringify(computeProjectPatch(richProj, step1Local)))
      );
      assert.equal(step1Saved.productGraph.prototypeConfig?.architecture, 'multi-page');
      assert.equal(step1Saved.productGraph.prototypeConfig?.entryFilePath, undefined);
      assert.equal('entryFilePath' in (step1Saved.productGraph.prototypeConfig || {}), false);
      const opt1 = step1Saved.productGraph.genuiSurfaces[0]?.options.find((o) => o.id === 'opt-1');
      assert.equal(opt1?.description, undefined);
      assert.equal(opt1?.tag, undefined);
      assert.equal(step1Saved.versions[0]?.note, undefined);
      assert.equal(step1Saved.versions[0]?.pinned, false);

      // 2) Clear designSystemLocked, wireframeConfig, prototypeConfig, stageSync, activeVersionByKey, and shareEnabled -> undefined
      const step2Local: ProjectRecord = {
        ...step1Saved,
        productGraph: {
          ...step1Saved.productGraph,
        },
      };
      delete step2Local.productGraph.designSystemLocked;
      delete step2Local.productGraph.wireframeConfig;
      delete step2Local.productGraph.prototypeConfig;
      delete step2Local.stageSync;
      delete step2Local.activeVersionByKey;
      delete step2Local.shareEnabled;

      const step2WirePatch = JSON.parse(
        JSON.stringify(computeProjectPatch(step1Saved, step2Local))
      );
      const step2Saved = applyProjectPatch(step1Saved, step2WirePatch);
      assert.equal(step2Saved.productGraph.designSystemLocked, undefined);
      assert.equal('designSystemLocked' in step2Saved.productGraph, false);
      assert.equal(step2Saved.productGraph.wireframeConfig, undefined);
      assert.equal('wireframeConfig' in step2Saved.productGraph, false);
      assert.equal(step2Saved.productGraph.prototypeConfig, undefined);
      assert.equal('prototypeConfig' in step2Saved.productGraph, false);
      assert.equal(step2Saved.stageSync, undefined);
      assert.equal('stageSync' in step2Saved, false);
      assert.equal(step2Saved.activeVersionByKey, undefined);
      assert.equal('activeVersionByKey' in step2Saved, false);
      assert.equal(step2Saved.shareEnabled, false);

      // 3) 3-way ProductGraph merge when baseGraph had undefined wireframeConfig / prototypeConfig:
      //    teammate's concurrent addition MUST NOT be wiped by another user editing brief!
      const emptyOptBase = step2Saved.productGraph;
      const teammateCurrent = {
        ...emptyOptBase,
        wireframeConfig: { device: 'mobile' as const, layout: 'multi-flow' as const },
        prototypeConfig: { architecture: 'multi-page' as const, entryFilePath: 'detail.html' },
        designSystemLocked: true,
      };
      const userBriefIncoming = {
        ...emptyOptBase,
        brief: '并发更新简报但未触碰线框与架构配置',
      };
      const threeWayPreserved = mergeProductGraphThreeWay(
        emptyOptBase,
        teammateCurrent,
        userBriefIncoming
      );
      assert.equal(threeWayPreserved.brief, '并发更新简报但未触碰线框与架构配置');
      assert.deepEqual(threeWayPreserved.wireframeConfig, {
        device: 'mobile',
        layout: 'multi-flow',
      });
      assert.deepEqual(threeWayPreserved.prototypeConfig, {
        architecture: 'multi-page',
        entryFilePath: 'detail.html',
      });
      assert.equal(threeWayPreserved.designSystemLocked, true);

      // 4) mergeAgentResultIntoLatestProject clearing designSystemLocked in Stage 1
      const agentUnlocked: ProjectRecord = {
        ...richProj,
        productGraph: {
          ...richProj.productGraph,
          designSystemSlug: 'claude',
        },
      };
      delete agentUnlocked.productGraph.designSystemLocked;
      const mergedAgent = mergeAgentResultIntoLatestProject(
        richProj,
        agentUnlocked,
        'idea',
        richProj
      );
      assert.equal(mergedAgent.productGraph.designSystemLocked, undefined);
      assert.equal('designSystemLocked' in mergedAgent.productGraph, false);

      // B. Account Profile: set avatarUrl then clear avatarUrl (null) -> stays undefined
      const withAvatar = await updateUserProfile(reg.user, {
        avatarUrl: 'https://example.com/avatar.png',
      });
      assert.equal(withAvatar.avatarUrl, 'https://example.com/avatar.png');
      const clearedAvatar = await updateUserProfile(withAvatar, {
        avatarUrl: null,
      });
      assert.equal(clearedAvatar.avatarUrl, undefined);

      // C. BYOK Vault: set visionSupported=false then reset visionSupported=undefined (auto) -> clears override
      await saveWorkspaceByokSecret(wsId, {
        provider: 'openai',
        model: 'gpt-4o',
        apiKey: 'sk-test-clear-optional-1234567890',
        visionSupported: false,
      });
      const statusForcedOff = await getWorkspaceByokStatus(wsId);
      assert.equal(statusForcedOff.visionOverride, false);
      await saveWorkspaceByokSecret(wsId, {
        provider: 'openai',
        model: 'gpt-4o',
        apiKey: '',
        visionSupported: undefined,
      });
      const statusAuto = await getWorkspaceByokStatus(wsId);
      assert.equal(statusAuto.visionOverride, undefined);

      // D. Custom Design System: clear description (''), tags (null), source (null), category ('') -> '自定义品牌'
      await upsertCustomDsRecord({
        slug: 'custom-clear-audit',
        workspaceId: wsId,
        manifest: {
          id: 'custom-clear-audit',
          slug: 'custom-clear-audit',
          name: 'Clear Audit DS',
          category: '电商消费',
          description: '原始描述',
          tags: ['烘焙', '暖色'],
          source: { type: 'url', url: 'https://example.com' },
          swatch: { accent: '#1847b8', bg: '#f8f7f2', ink: '#172554' },
          files: ['manifest.json', 'DESIGN.md', 'tokens.css', 'components.html'],
          isCustom: true,
          hasComponentsHtml: true,
        },
        designMd: '# Clear Audit DS',
        tokensCss: ':root { --accent: #1847b8; --bg: #f8f7f2; --fg: #172554; }',
        componentsHtml: '<div>Specimen</div>',
      });
      const updatedDs = await updateCustomDesignSystem(
        {
          slug: 'custom-clear-audit',
          category: '',
          description: '',
          tags: null,
          source: null,
        },
        wsId
      );
      assert.equal(updatedDs.category, '自定义品牌');
      assert.equal(updatedDs.description, '');
      assert.equal(updatedDs.tags, undefined);
      assert.equal(updatedDs.source, undefined);
      const reloadedDs = await getCustomDsRecord('custom-clear-audit', wsId);
      assert.equal(reloadedDs?.manifest.tags, undefined);
      assert.equal(reloadedDs?.manifest.source, undefined);
      assert.equal(reloadedDs?.manifest.description, '');

      // E. Design System Subscription: clear categoryOverride -> undefined
      await upsertDsSubscription({
        id: 'sub-clear-1',
        workspaceId: wsId,
        name: 'Team Feed',
        url: 'https://example.com/ds-feed.json',
        categoryOverride: '企业中台',
        autoSync: true,
        status: 'synced',
        itemCount: 1,
        syncedSlugs: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      await upsertDsSubscription({
        ...(await getDsSubscription('sub-clear-1', wsId))!,
        categoryOverride: undefined,
      });
      const reloadedSub = await getDsSubscription('sub-clear-1', wsId);
      assert.equal(reloadedSub?.categoryOverride, undefined);
    }
  );
});

const PROD_BUILD_ID_PATH = path.join(process.cwd(), 'apps/web/.next/BUILD_ID');
const HAS_PROD_BUILD = fs.existsSync(PROD_BUILD_ID_PATH);
const CHROME_BINARY = findChromeBinary();

function isProdBuildFreshForTweaksE2E(): boolean {
  if (!HAS_PROD_BUILD) return false;
  try {
    const buildMtime = fs.statSync(PROD_BUILD_ID_PATH).mtimeMs;
    const watchedPaths = [
      'packages/shared/src/prototypeTheme.ts',
      'packages/shared/src/stageWorkflow.ts',
      'packages/shared/src/collabCrdt.ts',
      'apps/web/app/api/projects/[id]/route.ts',
      'apps/web/src/components/od/OpenDesignApp.tsx',
      'apps/web/src/components/od/ProjectRightWorkspace.tsx',
    ];
    return watchedPaths.every((rel) => {
      const abs = path.join(process.cwd(), rel);
      return !fs.existsSync(abs) || fs.statSync(abs).mtimeMs <= buildMtime;
    });
  } catch {
    return false;
  }
}

test(
  'Real Headless Chrome E2E (RUN_CHROME_E2E=1): Stage 3 Visual Tweaks modify -> individual reset -> "恢复设计规范默认样式" -> immediate page reload keeps defaults & flushes uncommitted slider drafts on reload',
  {
    skip:
      process.env.RUN_CHROME_E2E !== '1' &&
      (!isProdBuildFreshForTweaksE2E() ||
        !CHROME_BINARY ||
        process.env.CI === 'true' ||
        process.env.SKIP_CHROME_E2E === '1'),
  },
  async () => {
    assert.ok(CHROME_BINARY, 'Expected Google Chrome / Chromium binary');
    assert.ok(
      fs.existsSync(path.join(process.cwd(), 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` first)'
    );

    // Guardrail check: snapshot user data dir mtime if present to prove zero touch
    const userProjectsFile = path.join(process.cwd(), '.hidesign-data/projects.json');
    const userProjectsMtimeBefore = fs.existsSync(userProjectsFile)
      ? fs.statSync(userProjectsFile).mtimeMs
      : null;

    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-tweaks-reset-e2e-data-'));
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-tweaks-reset-e2e-chrome-'));
    const nextPort = await getFreePort();
    const cdpPort = await getFreePort();
    let nextProc: ReturnType<typeof spawn> | null = null;
    let chromeProc: ReturnType<typeof spawn> | null = null;
    let cdp: SimpleCdpClient | null = null;

    try {
      const projId = 'proj-tweaks-reset-e2e';
      const nowIso = new Date().toISOString();
      const seedProject: ProjectRecord = {
        id: projId,
        workspaceId: 'ws-demo',
        name: '巷口烘焙微调回归测试',
        slug: 'bakery-tweaks-reset-e2e',
        activeStage: 'prototype',
        activeScreenFilePath: 'index.html',
        shareSlug: 'share-tweaks-reset-e2e-token-123456',
        shareEnabled: false,
        sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
        productGraph: {
          brief: '社区手作面包坊出炉预约',
          activeTensionId: '',
          designSystemSlug: 'claude',
          wireframeTemplateSlug: 'wireframe-sketch',
          prototypeTemplateSlug: 'web-prototype',
          tweaks: {
            densityScale: 1,
            fontMood: 'design-system',
            darkMode: false,
            themePolarity: 'auto',
          },
          tensionCards: [],
          genuiSurfaces: [],
          screens: [
            {
              id: 'scr-index',
              code: '01',
              title: '今日出炉',
              route: '/index',
              filePath: 'index.html',
              purpose: '出炉时刻表与锁单',
            },
          ],
        },
        files: {
          'index.html': `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>巷口烘焙 · 今日出炉</title>
  <style>
    :root { --bg: #f8f7f2; --fg: #172554; --accent: #1847b8; --radius: 10px; }
    body { margin: 0; padding: 32px; background: var(--bg); color: var(--fg); font-family: sans-serif; }
    .card { padding: 20px; border-radius: var(--radius); border: 1px solid rgba(0,0,0,0.1); }
    .cta { background: var(--accent); color: #fff; border: 0; border-radius: var(--radius); padding: 10px 18px; }
  </style>
</head>
<body>
  <main data-hidesign-state-view="populated">
    <h1>今日出炉</h1>
    <div class="card">
      <p>海盐黄油卷 ¥8</p>
      <button class="cta" type="button">选时段锁单</button>
    </div>
  </main>
</body>
</html>`,
        },
        versions: [],
        comments: [],
        critiques: [],
        messages: [],
        updatedAt: nowIso,
      };

      fs.writeFileSync(
        path.join(tmpDataDir, 'projects.json'),
        JSON.stringify({ projects: [seedProject] }, null, 2)
      );

      nextProc = spawn(
        process.execPath,
        ['server.mjs', '--prod', '--port', String(nextPort)],
        {
          cwd: path.join(process.cwd(), 'apps/web'),
          env: {
            ...process.env,
            NODE_ENV: 'production',
            HIDESIGN_DATA_DIR: tmpDataDir,
            HIDESIGN_AUTH_MODE: 'none',
          },
          stdio: 'ignore',
        }
      );

      let serverReady = false;
      for (let i = 0; i < 60; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            serverReady = true;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(serverReady, 'Isolated Next.js production server failed to start');

      chromeProc = spawn(CHROME_BINARY, [
        '--headless=new',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-proxy-server',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        'about:blank',
      ]);

      let pageWs = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const hit = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (hit?.webSocketDebuggerUrl) {
            pageWs = hit.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(pageWs, 'Failed to attach to Headless Chrome CDP');
      cdp = await SimpleCdpClient.connect(pageWs);
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 960,
        deviceScaleFactor: 1,
        mobile: false,
      });

      const openTweaksDrawer = async () => {
        for (let i = 0; i < 50; i += 1) {
          const opened = await cdp!.evalJson<boolean>(`(() => {
            if (document.querySelector('[data-tweaks-drawer="true"]')) return true;
            const btn = document.querySelector('button[title*="外观微调"], button[title*="Visual Tweaks"]');
            if (btn) {
              btn.click();
              return Boolean(document.querySelector('[data-tweaks-drawer="true"]'));
            }
            return false;
          })()`);
          if (opened) return;
          await new Promise((r) => setTimeout(r, 120));
        }
        throw new Error('Timed out opening [data-tweaks-drawer="true"]');
      };

      const readTweaksUiSnapshot = async () =>
        cdp!.evalJson<{
          activeFontLabel: string;
          hasAccentReset: boolean;
          hasRadiusReset: boolean;
          hasDensityReset: boolean;
          drawerText: string;
        }>(`(() => {
          const drawer = document.querySelector('[data-tweaks-drawer="true"]');
          if (!drawer) throw new Error('Missing tweaks drawer');
          const fontBtns = Array.from(drawer.querySelectorAll('button')).filter((b) =>
            ['跟随规范', '现代无衬线', '编辑衬线', '等宽工程', 'Auto', 'Modern Sans', 'Editorial Serif', 'Engineering Mono'].includes((b.textContent || '').trim())
          );
          const activeFont = fontBtns.find((b) => b.className.includes('bg-[#141413]'));
          return {
            activeFontLabel: (activeFont?.textContent || '').trim(),
            hasAccentReset: Boolean(drawer.querySelector('[data-reset-tweak="accentColor"]')),
            hasRadiusReset: Boolean(drawer.querySelector('[data-reset-tweak="radiusPx"]')),
            hasDensityReset: Boolean(drawer.querySelector('[data-reset-tweak="densityScale"]')),
            drawerText: (drawer.textContent || '').replace(/\\s+/g, ' ').trim(),
          };
        })()`);

      const reloadAndOpenTweaks = async () => {
        await cdp!.evalJson(`window.location.reload()`);
        await new Promise((r) => setTimeout(r, 350));
        await openTweaksDrawer();
      };

      const fetchServerTweaks = async () => {
        const res = await fetch(`http://127.0.0.1:${nextPort}/api/projects/${projId}?lite=1`, {
          cache: 'no-store',
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as { project: ProjectRecord };
        return json.project.productGraph.tweaks;
      };

      await cdp.send('Page.navigate', {
        url: `http://127.0.0.1:${nextPort}/p/${projId}`,
      });
      await openTweaksDrawer();

      // 1. Modify all 5 tweaks in the real Tweaks drawer
      await cdp.evalJson(`(() => {
        const drawer = document.querySelector('[data-tweaks-drawer="true"]');
        if (!drawer) throw new Error('Missing tweaks drawer');
        // Font: 编辑衬线
        const editorialBtn = Array.from(drawer.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('编辑衬线') || (b.textContent || '').includes('Editorial')
        );
        editorialBtn?.click();

        // Accent color: #be123c (5th swatch)
        const swatchBtns = Array.from(drawer.querySelectorAll('button')).filter((b) =>
          (b.getAttribute('style') || '').includes('background')
        );
        swatchBtns[4]?.click();

        // Radius slider -> 15 & Density slider -> 1.18
        const ranges = Array.from(drawer.querySelectorAll('input[type="range"]'));
        const setRange = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          setter?.call(el, String(val));
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
        };
        setRange(ranges[0], 15);
        setRange(ranges[1], 1.19);

        // Theme polarity: 深色
        const darkBtn = Array.from(drawer.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('深色') || (b.textContent || '').includes('Dark')
        );
        darkBtn?.click();
      })()`);

      await new Promise((r) => setTimeout(r, 350));
      const modifiedServerTweaks = await fetchServerTweaks();
      assert.equal(modifiedServerTweaks.accentColor, '#be123c');
      assert.equal(modifiedServerTweaks.radiusPx, 15);
      assert.equal(modifiedServerTweaks.densityScale, 1.19);
      assert.equal(modifiedServerTweaks.fontMood, 'editorial');
      assert.equal(modifiedServerTweaks.themePolarity, 'dark');

      // Reload to confirm customized tweaks persisted
      await reloadAndOpenTweaks();
      const afterModifyReloadUi = await readTweaksUiSnapshot();
      assert.equal(afterModifyReloadUi.hasAccentReset, true);
      assert.equal(afterModifyReloadUi.hasRadiusReset, true);
      assert.equal(afterModifyReloadUi.hasDensityReset, true);
      assert.ok(afterModifyReloadUi.drawerText.includes('#be123c'));
      assert.ok(afterModifyReloadUi.drawerText.includes('15px'));
      assert.ok(afterModifyReloadUi.drawerText.includes('119%'));

      // 2. Click individual accentColor "跟随规范" reset -> IMMEDIATELY reload page!
      await cdp.evalJson(`(() => {
        const btn = document.querySelector('[data-reset-tweak="accentColor"]');
        if (!btn) throw new Error('Missing accentColor reset button');
        btn.click();
      })()`);
      // Wait just long enough for local PUT dispatch / immediate reload
      await new Promise((r) => setTimeout(r, 80));
      await reloadAndOpenTweaks();
      const afterAccentResetUi = await readTweaksUiSnapshot();
      assert.equal(
        afterAccentResetUi.hasAccentReset,
        false,
        'accentColor must stay reset to 跟随规范 after immediate browser reload'
      );
      assert.equal(afterAccentResetUi.hasRadiusReset, true, 'radiusPx=15px must remain intact');

      // 3. Re-pick an accent color (#1d4ed8), wait 120ms, then click "恢复设计规范默认样式" and IMMEDIATELY reload!
      await cdp.evalJson(`(() => {
        const drawer = document.querySelector('[data-tweaks-drawer="true"]');
        const swatchBtns = Array.from(drawer.querySelectorAll('button')).filter((b) =>
          (b.getAttribute('style') || '').includes('background')
        );
        swatchBtns[1]?.click();
      })()`);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal((await fetchServerTweaks()).accentColor, '#1d4ed8');

      await cdp.evalJson(`(() => {
        const resetAllBtn = document.querySelector('[data-reset-all-tweaks="true"]');
        if (!resetAllBtn) throw new Error('Missing 恢复设计规范默认样式 button');
        resetAllBtn.click();
      })()`);
      await new Promise((r) => setTimeout(r, 80));
      await reloadAndOpenTweaks();

      const afterFullResetUi = await readTweaksUiSnapshot();
      assert.equal(afterFullResetUi.hasAccentReset, false, 'accentColor must stay 跟随规范 after full reset + reload');
      assert.equal(afterFullResetUi.hasRadiusReset, false, 'radiusPx must stay 跟随规范 after full reset + reload');
      assert.equal(afterFullResetUi.hasDensityReset, false, 'densityScale must stay 100% after full reset + reload');
      assert.ok(
        afterFullResetUi.activeFontLabel === '跟随规范' || afterFullResetUi.activeFontLabel === 'Auto',
        `Expected active font button to be 跟随规范/Auto, got "${afterFullResetUi.activeFontLabel}"`
      );

      const serverAfterFullReset = await fetchServerTweaks();
      assert.deepEqual(serverAfterFullReset, {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
        themePolarity: 'auto',
      });
      assert.equal('accentColor' in serverAfterFullReset, false);
      assert.equal('radiusPx' in serverAfterFullReset, false);

      // Verify preview iframe has NO explicit #hidesign-user-tweaks overrides after full reset + reload
      const iframeSrcDoc = await cdp.evalJson<string>(`(() => {
        const frame = document.querySelector('iframe');
        return frame ? frame.srcdoc || '' : '';
      })()`);
      assert.equal(
        iframeSrcDoc.includes('id="hidesign-user-tweaks"'),
        false,
        'Reset tweaks must not inject #hidesign-user-tweaks into prototype iframe after reload'
      );

      // 4. Uncommitted 240ms debounced slider change -> synchronous window.location.reload() (`beforeunload`/`pagehide` keepalive flush!)
      await cdp.evalJson(`(() => {
        const drawer = document.querySelector('[data-tweaks-drawer="true"]');
        const ranges = Array.from(drawer.querySelectorAll('input[type="range"]'));
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(ranges[0], '13');
        ranges[0].dispatchEvent(new Event('input', { bubbles: true }));
        ranges[0].dispatchEvent(new Event('change', { bubbles: true }));
        // Reload IMMEDIATELY (0ms, before 240ms slider debounce timer fires!)
        window.location.reload();
      })()`);
      await new Promise((r) => setTimeout(r, 450));
      await openTweaksDrawer();
      const afterKeepaliveSliderReload = await fetchServerTweaks();
      assert.equal(
        afterKeepaliveSliderReload.radiusPx,
        13,
        'Uncommitted slider draft must flush via keepalive during immediate page reload'
      );

      // Final burst stress: click swatch (#1d4ed8) + click "恢复设计规范默认样式" + immediate 0ms synchronous reload -> coalesced keepalive must converge to clean default!
      await cdp.evalJson(`(() => {
        const drawer = document.querySelector('[data-tweaks-drawer="true"]');
        const swatchBtns = Array.from(drawer.querySelectorAll('button')).filter((b) =>
          (b.getAttribute('style') || '').includes('background')
        );
        swatchBtns[1]?.click();
        const resetAllBtn = document.querySelector('[data-reset-all-tweaks="true"]');
        resetAllBtn.click();
        window.location.reload();
      })()`);
      await new Promise((r) => setTimeout(r, 450));
      await openTweaksDrawer();
      const finalServerTweaks = await fetchServerTweaks();
      assert.deepEqual(finalServerTweaks, {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
        themePolarity: 'auto',
      });
    } finally {
      cdp?.close();
      if (chromeProc) {
        try {
          chromeProc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      if (nextProc) {
        try {
          nextProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });

      if (userProjectsMtimeBefore !== null) {
        assert.equal(
          fs.statSync(userProjectsFile).mtimeMs,
          userProjectsMtimeBefore,
          'Guardrail violation: .hidesign-data/projects.json must never be touched by tests'
        );
      }
    }
  }
);
