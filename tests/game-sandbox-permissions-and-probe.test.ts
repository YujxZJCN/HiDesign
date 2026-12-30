import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { NextRequest } from 'next/server';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  applyProjectPatch,
  collapseProjectToSingleScreen,
  computeProjectPatch,
  deleteScreenFromProject,
  isDesktopFirstPrototypeViewport,
  isEditTargetCanvasOrHotkeyCapture,
  isFullscreenOrCanvasGamePrototypeHtml,
  mergeAgentResultIntoLatestProject,
  mergeProductGraphThreeWay,
  mergeRefreshedProjectSummaries,
  normalizeProjectScreens,
  rewriteScreenReferencesInProject,
  shouldRunMobile390FirstFrameProbe,
  shouldSuppressHostPrototypeHistoryHotkey,
  toProjectListSummary,
  stripProjectForListSummary,
  type ProjectRecord,
} from '../packages/shared/src/index.ts';
import {
  closePgDb,
  createNewProject,
  flushPendingProjectStoreWrites,
  getProjectById,
  saveProject,
  updateProjectShareSettings,
} from '../packages/db/src/index.ts';
import {
  buildManualEditBridge,
  buildPrototypeSandboxCspContent,
  formatSelfHealPromptFromTelemetry,
  injectHiDesignPreviewBridges,
  injectReadOnlyPreviewBridges,
  stampSourceIds,
  type ManualEditTarget,
} from '../packages/open-design-kit/src/edit-mode/index.ts';
import {
  auditPrototypeHtml,
  buildPrototypeStageSystemRules,
  streamCloudDesignAgent,
} from '../packages/agent-core/src/index.ts';
import { GET as projectGet, PUT as projectPut } from '../apps/web/app/api/projects/[id]/route.ts';
import { GET as shareGet } from '../apps/web/app/api/share/[slug]/route.ts';
import { buildInteractiveMultiPageBundleHtml } from '../apps/web/src/lib/exporters.ts';
import { buildVersionPreviewSrcDoc } from '../apps/web/src/lib/versionPreviewDoc.ts';

const ROOT = process.cwd();

async function withIsolatedEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<T>
): Promise<T> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-game-sandbox-'));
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
    await closePgDb().catch(() => undefined);
    for (const k of allKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function makeBaseProject(overrides?: Partial<ProjectRecord>): ProjectRecord {
  const base: ProjectRecord = {
    id: 'proj-game-test',
    workspaceId: 'ws-demo',
    name: 'Starfighter Arcade',
    slug: 'starfighter-arcade',
    activeStage: 'prototype',
    activeScreenFilePath: 'index.html',
    sketchSceneJson: '{}',
    files: {
      'index.html': '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app">Game</div></body></html>',
    },
    productGraph: {
      brief: '太空街机射击游戏',
      activeTensionId: '',
      tensionCards: [],
      genuiSurfaces: [],
      designSystemSlug: 'linear',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: true },
      screens: [
        {
          id: 'scr-1',
          code: '01',
          title: 'Main Arena',
          route: '/index',
          filePath: 'index.html',
          purpose: '核心战斗舞台',
        },
      ],
    },
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    shareSlug: 'share-starfighter',
    shareEnabled: false,
    updatedAt: '2026-12-30T00:00:00.000Z',
  };
  return normalizeProjectScreens({
    ...base,
    ...overrides,
    productGraph: {
      ...base.productGraph,
      ...(overrides?.productGraph || {}),
    },
  });
}

function extractInlineScripts(html: string): string[] {
  const out: string[] = [];
  const re = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (/\bsrc\s*=/i.test(m[1] || '')) continue;
    const body = (m[2] || '').trim();
    if (body) out.push(body);
  }
  return out;
}

test('Fix 1: allowExternalAssets persists across UI config updates, API PATCH, public share snapshots, screen ops, 3-way merges, and AI architecture sync, while CSP allows Phaser/PixiJS/Three.js CDN + worker/data/blob fetches', async () => {
  // 1. Relaxed CSP enables external HTTPS engine scripts, blob workers, and data:/blob: fetch while keeping frame/object/base/form locked
  const relaxedCsp = buildPrototypeSandboxCspContent({ allowExternalAssets: true });
  assert.ok(relaxedCsp.includes("script-src 'unsafe-inline' 'unsafe-eval' blob: https:"));
  assert.ok(relaxedCsp.includes('worker-src blob:'), 'PixiJS/Three.js/Phaser WebWorkers require worker-src blob:');
  assert.ok(
    relaxedCsp.includes('connect-src https: data: blob:'),
    'Three.js GLTFLoader & PixiJS Assets fetch(data:/blob:) require connect-src https: data: blob:'
  );
  assert.ok(relaxedCsp.includes('img-src data: blob: https: http:'));
  assert.ok(relaxedCsp.includes('media-src data: blob: https: http:'));
  assert.ok(relaxedCsp.includes("frame-src 'none'"));
  assert.ok(relaxedCsp.includes("object-src 'none'"));
  assert.ok(relaxedCsp.includes("base-uri 'none'"));
  assert.ok(relaxedCsp.includes("form-action 'none'"));

  const phaserHtml = `<!doctype html>
<html>
<head>
  <script src="https://cdn.example.com/npm/phaser@3.80.1/dist/phaser.min.js"></script>
  <script type="importmap">{"imports":{"three":"https://cdn.example.com/npm/three@0.170.0/build/three.module.js"}}</script>
</head>
<body>
  <div id="game"></div>
  <script type="module">
    import * as THREE from 'three';
    console.log(Boolean(THREE), typeof Phaser);
  </script>
</body>
</html>`;
  const strictAudit = auditPrototypeHtml(phaserHtml, {}, { allowExternalAssets: false });
  assert.equal(strictAudit.syntaxError, undefined);
  assert.ok(strictAudit.warnings.some((w) => w.includes('Sandbox CSP Blocked Script')));

  const relaxedAudit = auditPrototypeHtml(phaserHtml, {}, { allowExternalAssets: true });
  assert.equal(relaxedAudit.syntaxError, undefined);
  assert.deepEqual(relaxedAudit.warnings, []);

  // System prompt informs AI when allowExternalAssets is enabled without altering default strict prompt
  const defaultRules = buildPrototypeStageSystemRules({ hasExistingPrototype: false });
  assert.ok(defaultRules.includes('NEVER rely on external image, audio, script, or icon-font CDN URLs'));
  const cdnEnabledRules = buildPrototypeStageSystemRules({
    hasExistingPrototype: false,
    prototypeConfig: { architecture: 'single-spa', allowExternalAssets: true },
  });
  assert.ok(cdnEnabledRules.includes('allowExternalAssets: true'));
  assert.ok(cdnEnabledRules.includes('Phaser'));
  assert.ok(cdnEnabledRules.includes('PixiJS'));
  assert.ok(cdnEnabledRules.includes('Three.js'));

  // 2. Verify OpenDesignApp.tsx handleUpdatePrototypeConfig & handleSetEntryScreen and ProjectRightWorkspace.tsx warmSrcDocs cache invalidation
  const [openDesignAppSrc, prwSrc] = await Promise.all([
    fs.readFile(path.join(ROOT, 'apps/web/src/components/od/OpenDesignApp.tsx'), 'utf8'),
    fs.readFile(path.join(ROOT, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
  ]);
  assert.match(
    openDesignAppSrc,
    /const handleUpdatePrototypeConfig = useCallback\([\s\S]*?'allowExternalAssets' in patch[\s\S]*?allowExternalAssets:\s*nextAllowExt/,
    'handleUpdatePrototypeConfig must apply and preserve allowExternalAssets'
  );
  assert.match(
    openDesignAppSrc,
    /const handleSetEntryScreen = useCallback\([\s\S]*?\.\.\.\(latest\.productGraph\.prototypeConfig \|\| \{\}\)/,
    'handleSetEntryScreen must preserve existing prototypeConfig fields including allowExternalAssets'
  );
  assert.match(
    openDesignAppSrc,
    /existing\.productGraph\.prototypeConfig\?\.allowExternalAssets ===\s*normalizedServer\.productGraph\.prototypeConfig\?\.allowExternalAssets/,
    'background hydration equality check must compare prototypeConfig.allowExternalAssets'
  );
  assert.match(
    prwSrc,
    /warmSrcDocAllowExtRef\.current !== allowExternalPrototypeAssets[\s\S]*?cache\.clear\(\);\s*inPlaceMap\.clear\(\);/,
    'ProjectRightWorkspace warmSrcDocs must invalidate cached srcDocs and bump reloadRev when allowExternalAssets toggles'
  );
  assert.match(
    prwSrc,
    /popstateEpoch,\s*navEnvRev,\s*allowExternalPrototypeAssets,\s*\]\);/,
    'ProjectRightWorkspace warmSrcDocs useMemo deps must include allowExternalPrototypeAssets'
  );

  // 3. Screen operations, collapseProjectToSingleScreen, list summary refresh, and 3-way CRDT / Agent merges preserve allowExternalAssets
  const multiWithExt = makeBaseProject({
    files: {
      'index.html': phaserHtml,
      'leaderboard.html': '<!doctype html><html><body>Leaderboard</body></html>',
    },
    productGraph: {
      ...makeBaseProject().productGraph,
      prototypeConfig: {
        architecture: 'multi-page',
        entryFilePath: 'index.html',
        allowExternalAssets: true,
      },
    },
  });
  const renamed = rewriteScreenReferencesInProject(multiWithExt, 'index.html', {
    newFilePath: 'arena.html',
    newTitle: 'Arena',
  });
  assert.equal(renamed.project.productGraph.prototypeConfig?.allowExternalAssets, true);
  assert.equal(renamed.project.productGraph.prototypeConfig?.entryFilePath, 'arena.html');

  const collapsed = collapseProjectToSingleScreen(renamed.project, 'arena.html');
  assert.equal(collapsed.project.productGraph.prototypeConfig?.architecture, 'single-spa');
  assert.equal(collapsed.project.productGraph.prototypeConfig?.allowExternalAssets, true);

  const collapsedEmpty = collapseProjectToSingleScreen(
    makeBaseProject({
      files: {},
      productGraph: {
        ...makeBaseProject().productGraph,
        screens: [],
        prototypeConfig: { architecture: 'multi-page', allowExternalAssets: true },
      },
    })
  );
  assert.equal(collapsedEmpty.project.productGraph.prototypeConfig?.allowExternalAssets, true);

  const deletedRes = deleteScreenFromProject(multiWithExt, 'leaderboard.html');
  assert.equal(deletedRes.deleted, true);
  assert.equal(deletedRes.project.productGraph.prototypeConfig?.allowExternalAssets, true);

  // mergeRefreshedProjectList syncs prototypeConfig.allowExternalAssets onto open hydrated project
  const openHydrated = makeBaseProject({
    updatedAt: '2026-12-30T01:00:00.000Z',
    productGraph: {
      ...makeBaseProject().productGraph,
      prototypeConfig: { architecture: 'single-spa', allowExternalAssets: false },
    },
  });
  const newerSummaryShell = stripProjectForListSummary(
    toProjectListSummary({
      ...openHydrated,
      updatedAt: '2026-12-30T02:00:00.000Z',
      productGraph: {
        ...openHydrated.productGraph,
        prototypeConfig: { architecture: 'single-spa', allowExternalAssets: true },
      },
    })
  );
  const refreshedList = mergeRefreshedProjectSummaries([openHydrated], [newerSummaryShell], {
    openProjectIds: [openHydrated.id],
  });
  assert.equal(
    refreshedList.projects[0]?.productGraph.prototypeConfig?.allowExternalAssets,
    true,
    'mergeRefreshedProjectSummaries must propagate updated prototypeConfig.allowExternalAssets to open project tabs'
  );

  // 3-way ProductGraph merge when one peer toggles allowExternalAssets and another changes entryFilePath
  const baseGraph = multiWithExt.productGraph;
  const peerAGraph = {
    ...baseGraph,
    prototypeConfig: { ...baseGraph.prototypeConfig!, entryFilePath: 'leaderboard.html' },
  };
  const peerBGraph = {
    ...baseGraph,
    prototypeConfig: { ...baseGraph.prototypeConfig!, allowExternalAssets: false },
  };
  const mergedGraph = mergeProductGraphThreeWay(baseGraph, peerAGraph, peerBGraph);
  assert.deepEqual(mergedGraph.prototypeConfig, {
    architecture: 'multi-page',
    entryFilePath: 'leaderboard.html',
    allowExternalAssets: false,
  });

  const patchedViaApply = applyProjectPatch(multiWithExt, {
    baseProductGraph: baseGraph,
    productGraph: peerBGraph,
  });
  assert.equal(patchedViaApply.productGraph.prototypeConfig?.allowExternalAssets, false);
  assert.equal(patchedViaApply.productGraph.prototypeConfig?.entryFilePath, 'index.html');

  // 3b. Regression: clearing allowExternalAssets to undefined via 3-way applyProjectPatch must NOT resurrect stale true!
  const clearedAllowExtGraph = {
    ...baseGraph,
    prototypeConfig: {
      architecture: 'multi-page' as const,
      entryFilePath: 'index.html',
    },
  };
  const clearedViaApply = applyProjectPatch(multiWithExt, {
    baseProductGraph: baseGraph,
    productGraph: JSON.parse(JSON.stringify(clearedAllowExtGraph)),
  });
  assert.equal(
    clearedViaApply.productGraph.prototypeConfig?.allowExternalAssets,
    undefined,
    '3-way applyProjectPatch must clear allowExternalAssets when deleted from incoming prototypeConfig relative to baseProductGraph'
  );

  // 3c. Regression: 3-way CRDT merge when baseGraph.prototypeConfig is undefined must NOT clobber architecture='single-spa' with default 'auto'
  const freshBaseGraph = { ...baseGraph };
  delete freshBaseGraph.prototypeConfig;
  const curSingleWithExt = {
    ...freshBaseGraph,
    prototypeConfig: { architecture: 'single-spa' as const, allowExternalAssets: true },
  };
  const incAutoWithEntry = {
    ...freshBaseGraph,
    prototypeConfig: { architecture: 'auto' as const, entryFilePath: 'index.html' },
  };
  const mergedFromUndefinedBase = mergeProductGraphThreeWay(
    freshBaseGraph,
    curSingleWithExt,
    incAutoWithEntry
  );
  assert.deepEqual(mergedFromUndefinedBase.prototypeConfig, {
    architecture: 'single-spa',
    entryFilePath: 'index.html',
    allowExternalAssets: true,
  });

  // 4. AI Agent set_prototype_architecture AND automatic archSynced fallback preserve allowExternalAssets
  let stepIdx = 0;
  const archToolModel = new MockLanguageModelV1({
    doStream: async () => {
      stepIdx += 1;
      if (stepIdx === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-set-arch',
                toolName: 'set_prototype_architecture',
                args: JSON.stringify({ architecture: 'single-spa', entryFilePath: 'index.html' }),
              },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { promptTokens: 50, completionTokens: 30 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: 'Architecture updated.' },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { promptTokens: 50, completionTokens: 10 },
            },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });

  const baseForAgent = makeBaseProject({
    productGraph: {
      ...makeBaseProject().productGraph,
      prototypeConfig: { architecture: 'auto', allowExternalAssets: true },
    },
  });
  const archRunRes = await streamCloudDesignAgent(
    baseForAgent,
    {
      projectId: baseForAgent.id,
      stage: 'prototype',
      prompt: '切换为单页 SPA 游戏架构',
    },
    () => {},
    undefined,
    { model: archToolModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );
  const finalAgentProj = archRunRes.project;
  assert.equal(finalAgentProj.productGraph.prototypeConfig?.architecture, 'single-spa');
  assert.equal(
    finalAgentProj.productGraph.prototypeConfig?.allowExternalAssets,
    true,
    'set_prototype_architecture tool must NOT wipe allowExternalAssets'
  );
  const mergedAfterAgent = mergeAgentResultIntoLatestProject(
    baseForAgent,
    finalAgentProj,
    'prototype',
    baseForAgent
  );
  assert.equal(mergedAfterAgent.productGraph.prototypeConfig?.allowExternalAssets, true);

  // Also test automatic multi-page archSynced fallback when model writes a 2nd screen from single-spa without calling set_prototype_architecture
  let splitStep = 0;
  const autoSyncModel = new MockLanguageModelV1({
    doStream: async () => {
      splitStep += 1;
      if (splitStep === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-write-2',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'gameover.html',
                  title: 'Game Over',
                  label: '新增结算页',
                  html: '<!doctype html><html><body><h1>Game Over</h1><button type="button" data-nav-target="index.html">Retry</button></body></html>',
                }),
              },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { promptTokens: 60, completionTokens: 40 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      }
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-delta', textDelta: 'Added game over screen.' },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { promptTokens: 60, completionTokens: 15 },
            },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
  const splitRunRes = await streamCloudDesignAgent(
    finalAgentProj,
    {
      projectId: finalAgentProj.id,
      stage: 'prototype',
      prompt: '新增结算页 gameover.html',
    },
    () => {},
    undefined,
    { model: autoSyncModel, provider: 'openai', modelId: 'mock-gpt', visionSupported: true }
  );
  const splitAgentProj = splitRunRes.project;
  assert.equal(splitAgentProj.productGraph.prototypeConfig?.architecture, 'multi-page');
  assert.equal(
    splitAgentProj.productGraph.prototypeConfig?.allowExternalAssets,
    true,
    'Automatic archSynced fallback must preserve allowExternalAssets'
  );

  // 5. Full HTTP API round-trip: UI toggle -> computeProjectPatch -> PUT /api/projects/[id] -> GET /api/projects/[id] -> Public Share Snapshot & Exports
  await withIsolatedEnv({ HIDESIGN_AUTH_MODE: 'none' }, async () => {
    const created = await createNewProject('Three.js Racer', '3D 网页赛车游戏', {
      workspaceId: 'ws-demo',
      stage: 'prototype',
    });
    const seeded = await saveProject({
      ...created,
      files: { 'index.html': phaserHtml },
      versions: [
        {
          id: 'ver-game-v1',
          projectId: created.id,
          parentVersionId: null,
          branchName: 'main',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: 'Initial Game v1',
          content: phaserHtml,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    // Simulate handleUpdatePrototypeConfig({ allowExternalAssets: true })
    const toggledOn: ProjectRecord = normalizeProjectScreens({
      ...seeded,
      productGraph: {
        ...seeded.productGraph,
        prototypeConfig: {
          architecture: seeded.productGraph.prototypeConfig?.architecture || 'auto',
          ...(seeded.productGraph.prototypeConfig?.entryFilePath
            ? { entryFilePath: seeded.productGraph.prototypeConfig.entryFilePath }
            : {}),
          allowExternalAssets: true,
        },
      },
    });
    const patchOn = computeProjectPatch(seeded, toggledOn);
    const putOnRes = await projectPut(
      new NextRequest(`http://localhost/api/projects/${seeded.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patchOn),
      }),
      { params: Promise.resolve({ id: seeded.id }) }
    );
    assert.equal(putOnRes.status, 200);
    const putOnJson = (await putOnRes.json()) as { project: ProjectRecord };
    assert.equal(putOnJson.project.productGraph.prototypeConfig?.allowExternalAssets, true);

    // Cold reload via GET /api/projects/[id] & getProjectById
    const getRes = await projectGet(
      new NextRequest(`http://localhost/api/projects/${seeded.id}`),
      { params: Promise.resolve({ id: seeded.id }) }
    );
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as { project: ProjectRecord };
    assert.equal(getJson.project.productGraph.prototypeConfig?.allowExternalAssets, true);

    const diskProj = await getProjectById(seeded.id, 'ws-demo');
    assert.equal(diskProj?.productGraph.prototypeConfig?.allowExternalAssets, true);

    // Public Share API (both live and pinnedVersionId snapshot!) preserves allowExternalAssets
    const sharedPinned = await updateProjectShareSettings(seeded.id, 'ws-demo', {
      shareEnabled: true,
      pinnedVersionId: 'ver-game-v1',
    });
    assert.ok(sharedPinned?.shareSlug);

    const shareRes = await shareGet(
      new NextRequest(`http://localhost/api/share/${sharedPinned!.shareSlug}`),
      { params: Promise.resolve({ slug: sharedPinned!.shareSlug }) }
    );
    assert.equal(shareRes.status, 200);
    const shareJson = (await shareRes.json()) as { project: ProjectRecord };
    assert.equal(
      shareJson.project.productGraph.prototypeConfig?.allowExternalAssets,
      true,
      'Public share snapshot (including pinnedVersionId) must preserve prototypeConfig.allowExternalAssets'
    );

    // Verify all preview srcDoc builders inject relaxed CSP when allowExternalAssets is true
    const shareSrcDoc = injectReadOnlyPreviewBridges(phaserHtml, {
      allowExternalAssets: Boolean(
        shareJson.project.productGraph.prototypeConfig?.allowExternalAssets
      ),
    });
    assert.ok(shareSrcDoc.includes("script-src 'unsafe-inline' 'unsafe-eval' blob: https:"));
    assert.ok(shareSrcDoc.includes('worker-src blob:'));
    assert.ok(shareSrcDoc.includes('connect-src https: data: blob:'));

    const vdiffDoc = buildVersionPreviewSrcDoc(
      phaserHtml,
      '',
      diskProj!.productGraph.tweaks,
      'preview',
      { allowExternalAssets: true }
    );
    assert.ok(vdiffDoc.includes('worker-src blob:'));
    assert.ok(vdiffDoc.includes('connect-src https: data: blob:'));

    const bundleHtml = buildInteractiveMultiPageBundleHtml(diskProj!, '', 'zh');
    assert.ok(bundleHtml.includes('worker-src blob:'));
    assert.ok(bundleHtml.includes('connect-src https: data: blob:'));

    // Toggle back OFF -> persists false cleanly without stale resurrection
    const toggledOff: ProjectRecord = normalizeProjectScreens({
      ...getJson.project,
      productGraph: {
        ...getJson.project.productGraph,
        prototypeConfig: {
          ...getJson.project.productGraph.prototypeConfig!,
          allowExternalAssets: false,
        },
      },
    });
    const patchOff = computeProjectPatch(getJson.project, toggledOff);
    const putOffRes = await projectPut(
      new NextRequest(`http://localhost/api/projects/${seeded.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patchOff),
      }),
      { params: Promise.resolve({ id: seeded.id }) }
    );
    assert.equal(putOffRes.status, 200);
    const afterOff = await getProjectById(seeded.id, 'ws-demo');
    assert.equal(afterOff?.productGraph.prototypeConfig?.allowExternalAssets, false);
  });
});

test('Fix 2: Preview, Deck, Share, Version Studio, and Interactive Bundle iframes grant allow-pointer-lock & allow="fullscreen", and game canvas focus never triggers host Cmd/Ctrl+Z, Cmd+Shift+Z, or Cmd/Ctrl+Y', async () => {
  // 1. Static verification of iframe sandbox="... allow-pointer-lock" & allow="fullscreen" across interactive hosts
  const [prwSrc, shareSrc, vdiffSrc, exportersSrc] = await Promise.all([
    fs.readFile(path.join(ROOT, 'apps/web/src/components/od/ProjectRightWorkspace.tsx'), 'utf8'),
    fs.readFile(path.join(ROOT, 'apps/web/app/share/[slug]/page.tsx'), 'utf8'),
    fs.readFile(path.join(ROOT, 'apps/web/src/components/od/VersionVisualStage.tsx'), 'utf8'),
    fs.readFile(path.join(ROOT, 'apps/web/src/lib/exporters.ts'), 'utf8'),
  ]);

  const prwInteractiveIframes = prwSrc.match(
    /sandbox="allow-scripts allow-forms allow-pointer-lock"\s+allow="fullscreen"/g
  );
  assert.equal(
    prwInteractiveIframes?.length,
    2,
    'Expected both warm workspace preview iframe and Deck presentation iframe to grant allow-pointer-lock + allow="fullscreen"'
  );
  assert.equal(
    prwSrc.includes('sandbox="allow-scripts allow-forms"'),
    false,
    'No interactive preview iframe in ProjectRightWorkspace should remain without allow-pointer-lock'
  );

  assert.match(
    shareSrc,
    /title="Public Shared Prototype"[\s\S]{0,160}sandbox="allow-scripts allow-forms allow-pointer-lock"\s+allow="fullscreen"/,
    'Public Share iframe must grant allow-pointer-lock and allow="fullscreen"'
  );

  const vdiffInteractiveIframes = vdiffSrc.match(
    /sandbox="allow-scripts allow-forms allow-pointer-lock"\s+allow="fullscreen"/g
  );
  assert.equal(
    vdiffInteractiveIframes?.length,
    3,
    'All 3 VersionVisualStage interactive preview/compare iframes must grant allow-pointer-lock + allow="fullscreen"'
  );

  assert.match(
    exportersSrc,
    /<iframe id="preview-frame" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock" allow="fullscreen"/,
    'Exported standalone interactive bundle iframe must grant allow-pointer-lock and allow="fullscreen"'
  );

  // 2. Runtime verification inside inject.ts (Direct Edit OFF — normal preview, Deck, and Public Share):
  //    In-game Cmd/Ctrl+Z, Cmd+Shift+Z, and Cmd/Ctrl+Y must NEVER be preventDefault()-ed or forwarded to host!
  const gameWithUndoHtml = `<!doctype html>
<html>
<body>
  <canvas id="game-canvas" tabindex="0" width="800" height="600"></canvas>
  <script>
    window.__GAME_HOTKEYS__ = [];
    window.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && !e.defaultPrevented) {
        window.__GAME_HOTKEYS__.push((e.shiftKey ? 'shift+' : '') + e.key.toLowerCase());
      }
    });
  </script>
</body>
</html>`;
  const previewDoc = injectHiDesignPreviewBridges(gameWithUndoHtml, {
    editModeEnabled: false,
    parentOrigin: 'http://localhost:3000',
  });

  const postedFromInject: Array<Record<string, unknown>> = [];
  const winListeners = new Map<string, Array<(e: Record<string, unknown>) => void>>();
  const docEl = {
    clientWidth: 800,
    clientHeight: 600,
    attrs: new Map<string, string>([
      ['data-hidesign-state', 'populated'],
      ['data-hidesign-state-native', 'true'],
    ]),
    style: { colorScheme: '', setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, contains() { return false; } },
    getAttribute(k: string) { return this.attrs.get(k) ?? null; },
    setAttribute(k: string, v: string) { this.attrs.set(k, v); },
    removeAttribute(k: string) { this.attrs.delete(k); },
    toggleAttribute() { return false; },
    addEventListener() {},
  };
  const canvasTarget = {
    tagName: 'CANVAS',
    isContentEditable: false,
    closest(sel: string) {
      return sel.includes('canvas') ? canvasTarget : null;
    },
  };
  const mockDoc: Record<string, unknown> = {
    readyState: 'complete',
    documentElement: docEl,
    body: { tagName: 'BODY', firstElementChild: null, children: [], appendChild() {} },
    activeElement: canvasTarget,
    pointerLockElement: null,
    fullscreenElement: null,
    getElementById() { return null; },
    createElement() { return { id: '', innerHTML: '', style: {}, setAttribute() {} }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
  };
  const mockWin: Record<string, unknown> = {
    origin: 'null',
    location: { href: 'about:srcdoc', protocol: 'about:', search: '', hash: '' },
    navigator: {},
    innerWidth: 800,
    innerHeight: 600,
    parent: {
      postMessage(msg: Record<string, unknown>) {
        postedFromInject.push(msg);
      },
    },
    CustomEvent: class {
      type: string;
      detail: unknown;
      constructor(t: string, i?: { detail?: unknown }) {
        this.type = t;
        this.detail = i?.detail;
      }
    },
    dispatchEvent() {},
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    addEventListener(type: string, fn: (e: Record<string, unknown>) => void) {
      const list = winListeners.get(type) || [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener() {},
  };

  const ctx = vm.createContext({
    window: mockWin,
    self: mockWin,
    document: mockDoc,
    navigator: mockWin.navigator,
    location: mockWin.location,
    URL,
    URLSearchParams,
    Promise,
    WeakMap,
    Math,
    Date,
    String,
    Number,
    Boolean,
    Array,
    Object,
    RegExp,
    JSON,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
  });
  for (const sc of extractInlineScripts(previewDoc)) {
    vm.runInContext(sc, ctx);
  }

  const fireKeydown = (init: {
    key: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    prePrevented?: boolean;
  }) => {
    let prevented = Boolean(init.prePrevented);
    const ev: Record<string, unknown> = {
      key: init.key,
      metaKey: Boolean(init.metaKey),
      ctrlKey: Boolean(init.ctrlKey),
      shiftKey: Boolean(init.shiftKey),
      altKey: false,
      target: canvasTarget,
      get defaultPrevented() {
        return prevented;
      },
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
      stopImmediatePropagation() {},
    };
    for (const fn of winListeners.get('keydown') || []) {
      fn(ev);
    }
    return prevented;
  };

  postedFromInject.length = 0;
  assert.equal(fireKeydown({ key: 'z', metaKey: true }), false, 'Cmd+Z must not be preventDefault()-ed by inject.ts');
  assert.equal(fireKeydown({ key: 'z', ctrlKey: true }), false, 'Ctrl+Z must not be preventDefault()-ed by inject.ts');
  assert.equal(fireKeydown({ key: 'z', metaKey: true, shiftKey: true }), false, 'Cmd+Shift+Z must not be preventDefault()-ed');
  assert.equal(fireKeydown({ key: 'y', ctrlKey: true }), false, 'Ctrl+Y must not be preventDefault()-ed');
  assert.equal(fireKeydown({ key: 'y', metaKey: true }), false, 'Cmd+Y must not be preventDefault()-ed');
  assert.equal(
    postedFromInject.some((m) => m.type === 'od-edit-history-hotkey'),
    false,
    'inject.ts must NEVER post od-edit-history-hotkey outside Direct Edit mode'
  );
  assert.deepEqual(Array.from(mockWin.__GAME_HOTKEYS__ as string[]), ['z', 'z', 'shift+z', 'y', 'y']);

  // Escape while pointer-locked or fullscreen (or game preventDefault) must NOT post HIDESIGN_IFRAME_ESCAPE
  mockDoc.pointerLockElement = canvasTarget;
  fireKeydown({ key: 'Escape' });
  assert.equal(postedFromInject.some((m) => m.type === 'HIDESIGN_IFRAME_ESCAPE'), false);
  mockDoc.pointerLockElement = null;
  mockDoc.fullscreenElement = canvasTarget;
  fireKeydown({ key: 'Escape' });
  assert.equal(postedFromInject.some((m) => m.type === 'HIDESIGN_IFRAME_ESCAPE'), false);
  mockDoc.fullscreenElement = null;
  fireKeydown({ key: 'Escape', prePrevented: true });
  assert.equal(postedFromInject.some((m) => m.type === 'HIDESIGN_IFRAME_ESCAPE'), false);
  // Normal Escape when not pointer-locked/fullscreen still exits Deck/tools cleanly
  fireKeydown({ key: 'Escape' });
  assert.equal(postedFromInject.some((m) => m.type === 'HIDESIGN_IFRAME_ESCAPE'), true);

  // 3. Runtime verification inside bridge.ts (even when Direct Edit IS enabled):
  //    Canvas focus, pointer-lock/fullscreen, defaultPrevented, or native <input> focus yields cleanly,
  //    while ordinary DOM element focus still dispatches od-edit-history-hotkey for Cmd/Ctrl+Z, Cmd+Shift+Z, and Cmd/Ctrl+Y.
  const bridgeHtml = buildManualEditBridge(true, 'http://localhost:3000');
  const bridgeScript = extractInlineScripts(bridgeHtml)[0];
  assert.ok(bridgeScript);

  const postedFromBridge: Array<Record<string, unknown>> = [];
  const bridgeWinListeners = new Map<string, Array<(e: Record<string, unknown>) => void>>();
  const plainDiv = {
    tagName: 'DIV',
    isContentEditable: false,
    closest() { return null; },
  };
  const nativeInput = {
    tagName: 'INPUT',
    isContentEditable: false,
    closest() { return null; },
  };
  const bridgeDoc: Record<string, unknown> = {
    readyState: 'complete',
    documentElement: docEl,
    body: {
      tagName: 'BODY',
      children: [],
      appendChild() {},
      removeChild() {},
      contains() { return true; },
      querySelectorAll() { return []; },
    },
    head: { appendChild() {} },
    activeElement: canvasTarget,
    pointerLockElement: null,
    fullscreenElement: null,
    getElementById() { return null; },
    createElement() {
      return {
        id: '',
        style: {},
        classList: { add() {}, remove() {} },
        setAttribute() {},
        appendChild() {},
        addEventListener() {},
      };
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
  };
  const bridgeWin: Record<string, unknown> = {
    parent: {
      postMessage(msg: Record<string, unknown>) {
        postedFromBridge.push(msg);
      },
    },
    innerWidth: 800,
    innerHeight: 600,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle() {
      return { display: 'block', visibility: 'visible', opacity: '1', position: 'static' };
    },
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    addEventListener(type: string, fn: (e: Record<string, unknown>) => void) {
      const list = bridgeWinListeners.get(type) || [];
      list.push(fn);
      bridgeWinListeners.set(type, list);
    },
    removeEventListener() {},
  };
  const bridgeCtx = vm.createContext({
    window: bridgeWin,
    self: bridgeWin,
    document: bridgeDoc,
    navigator: {},
    Math,
    Date,
    String,
    Number,
    Boolean,
    Array,
    Object,
    RegExp,
    JSON,
    Error,
    WeakMap,
    Set,
    Map,
    setTimeout,
    clearTimeout,
    parseFloat,
    parseInt,
    isNaN,
    isFinite,
  });
  vm.runInContext(bridgeScript, bridgeCtx);

  const fireBridgeKey = (targetEl: unknown, key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean }) => {
    let prevented = false;
    const ev: Record<string, unknown> = {
      key,
      metaKey: Boolean(mods.meta),
      ctrlKey: Boolean(mods.ctrl),
      shiftKey: Boolean(mods.shift),
      altKey: false,
      defaultPrevented: false,
      target: targetEl,
      preventDefault() { prevented = true; },
      stopPropagation() {},
      stopImmediatePropagation() {},
    };
    for (const fn of bridgeWinListeners.get('keydown') || []) {
      fn(ev);
    }
    return prevented;
  };

  // Focus on <canvas>: suppressed!
  postedFromBridge.length = 0;
  bridgeDoc.activeElement = canvasTarget;
  assert.equal(fireBridgeKey(canvasTarget, 'z', { meta: true }), false);
  assert.equal(fireBridgeKey(canvasTarget, 'z', { meta: true, shift: true }), false);
  assert.equal(fireBridgeKey(canvasTarget, 'y', { ctrl: true }), false);
  assert.equal(fireBridgeKey(canvasTarget, 'y', { meta: true }), false);
  assert.equal(postedFromBridge.some((m) => m.type === 'od-edit-history-hotkey'), false);

  // Focus on native <input>: suppressed!
  bridgeDoc.activeElement = nativeInput;
  assert.equal(fireBridgeKey(nativeInput, 'z', { meta: true }), false);
  assert.equal(postedFromBridge.some((m) => m.type === 'od-edit-history-hotkey'), false);

  // Focus on regular <div> in Direct Edit mode (no pointer-lock): forwarded cleanly!
  bridgeDoc.activeElement = plainDiv;
  assert.equal(fireBridgeKey(plainDiv, 'z', { meta: true }), true);
  assert.deepEqual(JSON.parse(JSON.stringify(postedFromBridge.at(-1))), {
    type: 'od-edit-history-hotkey',
    action: 'undo',
  });
  assert.equal(fireBridgeKey(plainDiv, 'z', { meta: true, shift: true }), true);
  assert.deepEqual(JSON.parse(JSON.stringify(postedFromBridge.at(-1))), {
    type: 'od-edit-history-hotkey',
    action: 'redo',
  });
  assert.equal(fireBridgeKey(plainDiv, 'y', { meta: true }), true);
  assert.deepEqual(JSON.parse(JSON.stringify(postedFromBridge.at(-1))), {
    type: 'od-edit-history-hotkey',
    action: 'redo',
  });

  // Verify ProjectRightWorkspace message handler guards od-edit-history-hotkey/delete/duplicate & Deck Escape fullscreen/pointer-lock grace window
  assert.match(
    prwSrc,
    /if \(msg\.type === 'od-edit-history-hotkey'\) \{\s*if \(!state\.canWriteProject \|\| !state\.editMode\) return;\s*if \(isIframeEditHotkeySuppressed\(\)\) return;/,
    'ProjectRightWorkspace od-edit-history-hotkey message listener must enforce shouldSuppressHostPrototypeHistoryHotkey'
  );
  assert.match(
    prwSrc,
    /useEffect\(\(\) => \{\s*if \(!deckMode\) return;\s*const onKey = \(e: KeyboardEvent\) => \{\s*if \(e\.defaultPrevented\) return;\s*if \(hasActiveOrJustExitedHostLockOrFs\(\)\) return;/,
    'Presentation Deck Escape/Arrow listener must yield during active or just-exited Pointer Lock / Fullscreen'
  );

  // 4. Host window shortcut boundary helper (shouldSuppressHostPrototypeHistoryHotkey)
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: false,
      activeElementTagName: 'IFRAME',
      targetTagName: 'BODY',
    }),
    true,
    'Iframe focus while Direct Edit is off must suppress host Cmd/Ctrl+Z & Cmd/Ctrl+Y'
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      activeElementTagName: 'IFRAME',
      isCanvasGameHtml: true,
    }),
    true,
    'Game iframe focus must suppress host undo/redo even if Direct Edit toggle was left open'
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      targetTagName: 'CANVAS',
    }),
    true
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      hasPointerLockOrFullscreen: true,
    }),
    true
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      deckMode: true,
    }),
    true
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      hasOpenModalDialog: true,
      inManualEditPanel: false,
    }),
    true
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      inManualEditPanel: true,
      inEditableField: true,
      targetTagName: 'INPUT',
    }),
    false,
    'ManualEditPanel inputs must continue to drive workspace prototype undo/redo'
  );

  // 5. Coexistence boundary matrix between Direct Edit HUD DOM elements and <canvas> / [data-hidesign-hotkey-capture="true"]:
  assert.equal(isEditTargetCanvasOrHotkeyCapture(null), false);
  assert.equal(isEditTargetCanvasOrHotkeyCapture({ tagName: 'h1', attributes: {} }), false);
  assert.equal(isEditTargetCanvasOrHotkeyCapture({ tagName: 'button', attributes: {} }), false);
  assert.equal(isEditTargetCanvasOrHotkeyCapture({ tagName: 'canvas', attributes: {} }), true);
  assert.equal(
    isEditTargetCanvasOrHotkeyCapture({
      tagName: 'div',
      attributes: { 'data-hidesign-hotkey-capture': 'true' },
    }),
    true
  );
  assert.equal(
    isEditTargetCanvasOrHotkeyCapture({
      tagName: 'span',
      attributes: {},
      capturesHotkeys: true,
    }),
    true,
    'Descendant inside [data-hidesign-hotkey-capture="true"] marked capturesHotkeys=true must be recognized'
  );
  assert.equal(
    isEditTargetCanvasOrHotkeyCapture({
      tagName: 'span',
      attributes: {},
      ancestors: [{ tagName: 'div', attributes: { 'data-hidesign-hotkey-capture': 'true' } }],
    }),
    true,
    'Descendant whose ancestor carries data-hidesign-hotkey-capture="true" must be recognized even without precomputed capturesHotkeys'
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: false,
      activeElementTagName: 'DIV',
      targetTagName: 'DIV',
      isCanvasGameHtml: true,
      selectedEditTarget: { tagName: 'canvas', attributes: {} },
    }),
    false,
    'Stale selectedEditTarget when Direct Edit is OFF (editMode === false) must never block host stage Undo/Redo'
  );

  // (a) Game page with Direct Edit ON: selecting or interacting with non-<canvas> HUD DOM elements
  //     (including pressing Cmd/Ctrl+Z right after deleting HUD <h1> when selectedEditTarget becomes null)
  //     MUST NOT be suppressed by isCanvasGameHtml!
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      activeElementTagName: 'IFRAME',
      isCanvasGameHtml: true,
      selectedEditTarget: { tagName: 'h1', attributes: {} },
      iframeCanvasFocused: false,
    }),
    false,
    'Iframe Direct Edit hotkey on HUD <h1> inside a <canvas> game page must NOT be suppressed'
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      activeElementTagName: 'IFRAME',
      isCanvasGameHtml: true,
      selectedEditTarget: { tagName: 'button', attributes: {} },
    }),
    false,
    'Host window keydown while a non-<canvas> HUD <button> is selected in Direct Edit must NOT be suppressed'
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      activeElementTagName: 'IFRAME',
      isCanvasGameHtml: true,
      selectedEditTarget: null,
      iframeCanvasFocused: false,
    }),
    false,
    'Immediate Cmd/Ctrl+Z right after deleting HUD <h1> (selectedEditTarget === null, iframeCanvasFocused === false) must NOT be suppressed'
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      activeElementTagName: 'IFRAME',
      isCanvasGameHtml: true,
      selectedEditTarget: null,
      iframeCanvasFocused: true,
    }),
    true,
    'Pressing Escape after clicking <canvas> (selectedEditTarget === null, iframeCanvasFocused === true) must still keep in-game Cmd/Ctrl+Z with the game'
  );

  // (b) Selecting <canvas> or [data-hidesign-hotkey-capture="true"] in Direct Edit and clicking host blank area
  //     MUST suppress host Delete / Backspace / Cmd+D / Cmd+Z (even on pages where isCanvasGameHtml is false)
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      activeElementTagName: 'DIV',
      targetTagName: 'DIV',
      isCanvasGameHtml: true,
      selectedEditTarget: { tagName: 'canvas', attributes: {} },
    }),
    true,
    'Host blank area focus while <canvas> is selected must suppress host Delete/Duplicate/Undo hotkeys'
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      activeElementTagName: 'DIV',
      targetTagName: 'DIV',
      isCanvasGameHtml: false,
      selectedEditTarget: {
        tagName: 'div',
        attributes: { 'data-hidesign-hotkey-capture': 'true' },
      },
    }),
    true,
    'Host blank area focus while [data-hidesign-hotkey-capture="true"] is selected must suppress host hotkeys'
  );
  assert.equal(
    shouldSuppressHostPrototypeHistoryHotkey({
      editMode: true,
      activeElementTagName: 'INPUT',
      targetTagName: 'INPUT',
      inManualEditPanel: true,
      inEditableField: true,
      selectedEditTarget: { tagName: 'canvas', attributes: {} },
    }),
    false,
    'Editing <canvas> CSS fields inside ManualEditPanel must still allow Cmd/Ctrl+Z style undo'
  );

  assert.match(
    prwSrc,
    /!isEditTargetCanvasOrHotkeyCapture\(selectedEditTarget\)/,
    'ProjectRightWorkspace host Delete/Backspace and Cmd/Ctrl+D handlers must guard against selected <canvas> / hotkey-capture targets'
  );
  assert.match(
    prwSrc,
    /msg\.type === 'od-edit-canvas-focus'/,
    'ProjectRightWorkspace message bridge must track od-edit-canvas-focus transitions per screen'
  );
  assert.match(
    prwSrc,
    /selectedEditTargetFileKeyRef/,
    'ProjectRightWorkspace must scope selectedEditTarget ownership to the active screen fileKey across warm multi-screen switches'
  );
  assert.match(
    prwSrc,
    /canvasFocused:\s*trackedCanvasFocused/,
    'ProjectRightWorkspace syncIframeRuntime must preserve tracked per-screen canvasFocused across Undo/Redo iframe reloads'
  );
});

test('Fix 3: First-frame narrow-screen 390px probe skips desktop-first viewports and fullscreen/engine <canvas> games while keeping primary runtime audit and responsive/mobile 390px checks intact', () => {
  // 1. Engine & fullscreen <canvas> game detection (static + dynamic JS engines without literal <canvas>)
  const phaserNoCanvasTag = `<!doctype html><html><head><script src="https://cdn.example.com/npm/phaser@3/dist/phaser.min.js"></script></head><body><div id="mount"></div><script>new Phaser.Game({ type: Phaser.AUTO, width: 960, height: 540, parent: 'mount' });</script></body></html>`;
  const pixiNoCanvasTag = `<!doctype html><html><head><script src="https://cdn.example.com/release/pixi.min.js"></script></head><body><script>const app = new PIXI.Application({ width: 800, height: 600 }); document.body.appendChild(app.view);</script></body></html>`;
  const threeModuleNoCanvasTag = `<!doctype html><html><body><script type="module">import * as THREE from 'https://cdn.example.com/three/three.module.js'; const r = new THREE.WebGLRenderer(); document.body.appendChild(r.domElement);</script></body></html>`;
  const fullscreenVanillaCanvas = `<!doctype html><html><head><style>html,body{margin:0;overflow:hidden;height:100%}canvas{width:100vw;height:100vh;display:block}</style></head><body><canvas id="c"></canvas><script>const c=document.getElementById('c');const ctx=c.getContext('2d');</script></body></html>`;
  const stage800CanvasGame = `<!doctype html><html><body><div class="hud">Score: 0</div><canvas id="arena" width="800" height="600"></canvas><script>const ctx=arena.getContext('2d');window.addEventListener('keydown',()=>{});function loop(){requestAnimationFrame(loop);}loop();</script></body></html>`;

  for (const [label, html] of [
    ['Phaser CDN', phaserNoCanvasTag],
    ['PixiJS CDN', pixiNoCanvasTag],
    ['Three.js ES module', threeModuleNoCanvasTag],
    ['Fullscreen 100vw x 100vh canvas', fullscreenVanillaCanvas],
    ['800x600 stage canvas + rAF game loop', stage800CanvasGame],
  ] as const) {
    assert.equal(isFullscreenOrCanvasGamePrototypeHtml(html), true, `${label} must be recognized as canvas game`);
    const proj = makeBaseProject({
      files: { 'index.html': html },
      productGraph: {
        ...makeBaseProject().productGraph,
        brief: '休闲小应用',
        wireframeConfig: { device: 'auto', layout: 'auto' },
      },
    });
    assert.equal(
      shouldRunMobile390FirstFrameProbe(proj, 'index.html', { activeViewport: 'mobile' }),
      false,
      `${label} must skip 390px narrow-screen self-heal probe even if viewport is mobile`
    );
  }

  // 2. False-positive guard: Mobile/Responsive app with an embedded Chart.js <canvas> MUST still run 390px probe!
  const mobileFitnessWithChart = `<!doctype html><html><head><style>.shell{max-width:430px;margin:auto;padding:16px}</style></head><body><div class="shell"><h1>本周训练量</h1><canvas id="weeklyChart" width="360" height="160"></canvas><table><tr><td>周一</td><td>45 min</td></tr></table></div><script>new Chart(document.getElementById('weeklyChart'), { type: 'bar', data: {} });</script></body></html>`;
  assert.equal(isFullscreenOrCanvasGamePrototypeHtml(mobileFitnessWithChart), false);
  const mobileChartProj = makeBaseProject({
    files: { 'index.html': mobileFitnessWithChart },
    productGraph: {
      ...makeBaseProject().productGraph,
      brief: '移动端健身打卡记录',
      wireframeConfig: { device: 'mobile', layout: 'single' },
    },
  });
  assert.equal(
    shouldRunMobile390FirstFrameProbe(mobileChartProj, 'index.html'),
    true,
    'Mobile app containing a Chart.js canvas widget must STILL run the 390px overflow probe'
  );

  // 3. Desktop-first viewport detection & probe gating
  // 3a. Explicit wireframeConfig.device === 'desktop'
  const responsiveHtml = `<!doctype html><html><head><style>@media (max-width: 640px) { .grid { display: block; } }</style></head><body><main class="grid">Dashboard</main></body></html>`;
  const explicitDesktopProj = makeBaseProject({
    files: { 'index.html': responsiveHtml },
    productGraph: {
      ...makeBaseProject().productGraph,
      brief: '通用协作看板',
      wireframeConfig: { device: 'desktop', layout: 'single' },
    },
  });
  assert.equal(isDesktopFirstPrototypeViewport(explicitDesktopProj, 'index.html'), true);
  assert.equal(shouldRunMobile390FirstFrameProbe(explicitDesktopProj, 'index.html'), false);

  // 3b. Auto-device with desktop-locked CSS (min-width: 1024px, fixed meta viewport width=1280, or 100vh overflow:hidden desktop workbench)
  for (const [label, html] of [
    [
      'meta viewport width=1280',
      '<!doctype html><html><head><meta name="viewport" content="width=1280, initial-scale=1"></head><body><div>Cockpit</div></body></html>',
    ],
    [
      'body min-width 1024px',
      '<!doctype html><html><head><style>body { min-width: 1024px; margin: 0; }</style></head><body><div>Admin</div></body></html>',
    ],
    [
      '100vh overflow:hidden desktop IDE workbench',
      '<!doctype html><html><head><style>html, body { height: 100vh; overflow: hidden; margin: 0; } .ide { display: grid; grid-template-columns: 240px 1fr 320px; }</style></head><body><div class="ide"><aside>Files</aside><main>Stage</main><aside>Props</aside></div></body></html>',
    ],
  ] as const) {
    const autoDesktopProj = makeBaseProject({
      files: { 'index.html': html },
      productGraph: {
        ...makeBaseProject().productGraph,
        brief: '在线工具',
        wireframeConfig: { device: 'auto', layout: 'auto' },
      },
    });
    assert.equal(isDesktopFirstPrototypeViewport(autoDesktopProj, 'index.html'), true, label);
    assert.equal(shouldRunMobile390FirstFrameProbe(autoDesktopProj, 'index.html'), false, label);
  }

  // 3c. Auto-device with explicit desktop-only brief vs responsive web app with mobile @media
  const desktopBriefProj = makeBaseProject({
    files: { 'index.html': '<!doctype html><html><body><main>Workbench</main></body></html>' },
    productGraph: {
      ...makeBaseProject().productGraph,
      brief: 'PC端专业音视频非线性剪辑桌面工作台',
      wireframeConfig: { device: 'auto', layout: 'auto' },
    },
  });
  assert.equal(shouldRunMobile390FirstFrameProbe(desktopBriefProj, 'index.html'), false);

  const responsiveAutoProj = makeBaseProject({
    files: { 'index.html': responsiveHtml },
    productGraph: {
      ...makeBaseProject().productGraph,
      brief: '团队任务管理应用',
      wireframeConfig: { device: 'auto', layout: 'auto' },
    },
  });
  assert.equal(
    shouldRunMobile390FirstFrameProbe(responsiveAutoProj, 'index.html'),
    true,
    'Auto-device web app with mobile @media rules must continue running the 390px overflow probe'
  );

  // 3d. Classic <480px 2D <canvas width="400" height="400"> setInterval Snake/Gomoku game & Matter.js physics CDN game
  const snake400SetIntervalHtml = `<!doctype html><html><body><div class="score">Score: 0</div><canvas id="c" width="400" height="400"></canvas><script>const ctx=document.getElementById('c').getContext('2d');document.addEventListener('keydown',(e)=>{});setInterval(()=>{ctx.clearRect(0,0,400,400);ctx.fillRect(10,10,20,20);},120);</script></body></html>`;
  const matterPhysicsHtml = `<!doctype html><html><head><script src="https://cdn.example.com/npm/matter-js@0.20.0/build/matter.min.js"></script></head><body><script>const engine = Matter.Engine.create();</script></body></html>`;
  assert.equal(isFullscreenOrCanvasGamePrototypeHtml(snake400SetIntervalHtml), true);
  assert.equal(isFullscreenOrCanvasGamePrototypeHtml(matterPhysicsHtml), true);
  assert.equal(
    shouldRunMobile390FirstFrameProbe(
      makeBaseProject({ files: { 'index.html': snake400SetIntervalHtml } }),
      'index.html',
      { activeViewport: 'mobile' }
    ),
    false,
    '400x400 setInterval <canvas> Snake game must skip 390px narrow-screen probe'
  );

  // 3e. 2-column fixed-sidebar desktop CSS Grid (`260px 1fr`, zero @media rules) skips 390px probe by default
  const twoColDesktopSidebarHtml = `<!doctype html><html><head><style>.layout { display: grid; grid-template-columns: 260px 1fr; min-height: 100vh; }</style></head><body><div class="layout"><aside>Nav</aside><main>Data</main></div></body></html>`;
  const twoColDesktopProj = makeBaseProject({
    files: { 'index.html': twoColDesktopSidebarHtml },
    productGraph: {
      ...makeBaseProject().productGraph,
      brief: '企业运营管理平台',
      wireframeConfig: { device: 'auto', layout: 'auto' },
    },
  });
  assert.equal(isDesktopFirstPrototypeViewport(twoColDesktopProj, 'index.html'), true);
  assert.equal(
    shouldRunMobile390FirstFrameProbe(twoColDesktopProj, 'index.html', { activeViewport: 'desktop' }),
    false
  );

  // 3f. Multi-screen per-filePath isolation:
  //     - index.html = mobile companion shell (.shell { max-width: 430px }) -> runs 390px probe
  //     - marketing.html = responsive landing page -> runs 390px probe
  //     - cockpit.html = desktop-locked screen (<meta name="viewport" content="width=1440"> / min-width: 1200px) -> skips 390px probe even if activeViewport === 'mobile'
  //     - play.html = fullscreen <canvas> game -> skips 390px probe
  const hybridMultiProj = makeBaseProject({
    files: {
      'index.html': '<!doctype html><html><head><style>.shell{max-width:430px;margin:auto}</style></head><body><div class="shell">Mobile Companion</div></body></html>',
      'marketing.html': responsiveHtml,
      'cockpit.html': '<!doctype html><html><head><meta name="viewport" content="width=1440"><style>body{min-width:1200px}</style></head><body><div>Big Screen Cockpit</div></body></html>',
      'play.html': fullscreenVanillaCanvas,
    },
    productGraph: {
      ...makeBaseProject().productGraph,
      brief: '多端互动平台',
      wireframeConfig: { device: 'auto', layout: 'multi-flow' },
    },
  });
  assert.equal(shouldRunMobile390FirstFrameProbe(hybridMultiProj, 'index.html'), true);
  assert.equal(shouldRunMobile390FirstFrameProbe(hybridMultiProj, 'marketing.html'), true);
  assert.equal(isDesktopFirstPrototypeViewport(hybridMultiProj, 'cockpit.html'), true);
  assert.equal(
    shouldRunMobile390FirstFrameProbe(hybridMultiProj, 'cockpit.html', { activeViewport: 'mobile' }),
    false,
    'Mobile entry index.html must NEVER contaminate desktop-locked cockpit.html into running 390px probe'
  );
  assert.equal(
    shouldRunMobile390FirstFrameProbe(hybridMultiProj, 'play.html', { activeViewport: 'mobile' }),
    false,
    'Canvas game play.html must skip 390px probe without suppressing index.html or marketing.html'
  );

  // 4. Runtime DOM-level guard inside inject.ts runFirstFrameAudit:
  //    Even inside a 390x844 frame, a wide stage <canvas width="800" height="600"> game does NOT emit mobileOverflow,
  //    while still reporting real JS runtime errors!
  const runAuditInMock390 = (opts: { isGameCanvas: boolean }) => {
    const docHtml = injectHiDesignPreviewBridges(
      opts.isGameCanvas
        ? `<!doctype html><html><body style="margin:0;overflow:hidden"><canvas id="game" width="800" height="600"></canvas><script>undefinedGameInitCall();</script></body></html>`
        : `<!doctype html><html><body><div id="wide-bar" style="width:540px">Wide</div></body></html>`,
      { filePath: 'index.html', parentOrigin: 'http://localhost:3000' }
    );
    const postedAudit: Array<Record<string, unknown>> = [];
    const auditListeners = new Map<string, Array<(e: Record<string, unknown>) => void>>();
    const stageChild = {
      nodeType: 1,
      tagName: opts.isGameCanvas ? 'CANVAS' : 'DIV',
      id: opts.isGameCanvas ? 'game' : 'wide-bar',
      className: '',
      children: [],
      childNodes: [],
      parentElement: null as unknown,
      getAttribute(k: string) {
        if (opts.isGameCanvas && k === 'width') return '800';
        if (opts.isGameCanvas && k === 'height') return '600';
        if (k === 'id') return opts.isGameCanvas ? 'game' : 'wide-bar';
        return null;
      },
      hasAttribute(k: string) {
        return this.getAttribute(k) !== null;
      },
      setAttribute() {},
      closest() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      getBoundingClientRect() {
        return opts.isGameCanvas
          ? { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }
          : { left: 0, top: 0, right: 540, bottom: 40, width: 540, height: 40 };
      },
    };
    const bodyEl = {
      nodeType: 1,
      tagName: 'BODY',
      id: '',
      className: '',
      scrollWidth: opts.isGameCanvas ? 800 : 540,
      firstElementChild: stageChild,
      children: [stageChild],
      childNodes: [stageChild],
      parentElement: null as unknown,
      appendChild() {},
      getAttribute() { return null; },
      hasAttribute() { return false; },
      setAttribute() {},
      closest() { return null; },
      querySelector() { return null; },
      getElementsByTagName(tag: string) {
        if (tag === '*') return [stageChild];
        if (opts.isGameCanvas && tag.toLowerCase() === 'canvas') return [stageChild];
        return [];
      },
      querySelectorAll(sel: string) {
        if (sel === '*') return [stageChild];
        if (sel === 'canvas') return opts.isGameCanvas ? [stageChild] : [];
        return [];
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 };
      },
    };
    stageChild.parentElement = bodyEl;
    const rootEl = {
      nodeType: 1,
      tagName: 'HTML',
      clientWidth: 390,
      clientHeight: 844,
      scrollWidth: opts.isGameCanvas ? 800 : 540,
      children: [bodyEl],
      childNodes: [bodyEl],
      attrs: new Map<string, string>([
        ['data-hidesign-state', 'populated'],
        ['data-hidesign-state-native', 'true'],
      ]),
      style: { colorScheme: '', setProperty() {}, removeProperty() {} },
      classList: { add() {}, remove() {}, contains() { return false; } },
      getAttribute(k: string) { return this.attrs.get(k) ?? null; },
      hasAttribute(k: string) { return this.attrs.has(k); },
      setAttribute(k: string, v: string) { this.attrs.set(k, v); },
      removeAttribute(k: string) { this.attrs.delete(k); },
      toggleAttribute() { return false; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 };
      },
    };
    bodyEl.parentElement = rootEl;
    const auditDoc: Record<string, unknown> = {
      readyState: 'complete',
      documentElement: rootEl,
      head: { appendChild() {}, querySelectorAll() { return []; } },
      body: bodyEl,
      styleSheets: [],
      getElementById() { return null; },
      createElement() {
        return {
          id: '',
          innerHTML: '',
          textContent: '',
          style: {},
          setAttribute() {},
          parentNode: null,
        };
      },
      querySelector() { return null; },
      querySelectorAll(sel: string) {
        return bodyEl.querySelectorAll(sel);
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const auditWin: Record<string, unknown> = {
      origin: 'null',
      location: { href: 'about:srcdoc', protocol: 'about:', search: '', hash: '' },
      navigator: {},
      innerWidth: 390,
      innerHeight: 844,
      parent: {
        postMessage(msg: Record<string, unknown>) {
          postedAudit.push(msg);
        },
      },
      getComputedStyle(el: unknown) {
        const isRootOrBody = el === bodyEl || el === rootEl;
        return {
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          overflow: opts.isGameCanvas && isRootOrBody ? 'hidden' : 'visible',
          position: 'static',
          color: 'rgb(255, 255, 255)',
          backgroundColor: 'rgb(0, 0, 0)',
          backgroundImage: 'none',
          fontSize: '16px',
          fontWeight: '400',
        };
      },
      CustomEvent: class {
        type: string;
        detail: unknown;
        constructor(t: string, i?: { detail?: unknown }) {
          this.type = t;
          this.detail = i?.detail;
        }
      },
      dispatchEvent() {},
      requestAnimationFrame() { return 1; },
      cancelAnimationFrame() {},
      addEventListener(type: string, fn: (e: Record<string, unknown>) => void) {
        const list = auditListeners.get(type) || [];
        list.push(fn);
        auditListeners.set(type, list);
      },
      removeEventListener() {},
    };
    const auditCtx = vm.createContext({
      window: auditWin,
      self: auditWin,
      document: auditDoc,
      navigator: {},
      location: auditWin.location,
      URL,
      URLSearchParams,
      Promise,
      WeakMap,
      Math,
      Date,
      String,
      Number,
      Boolean,
      Array,
      Object,
      RegExp,
      JSON,
      Error,
      parseInt,
      parseFloat,
      encodeURIComponent,
      decodeURIComponent,
      setTimeout,
      clearTimeout,
    });
    for (const sc of extractInlineScripts(docHtml)) {
      try {
        vm.runInContext(sc, auditCtx);
      } catch (err) {
        for (const errFn of auditListeners.get('error') || []) {
          errFn({ message: err instanceof Error ? err.message : String(err), lineno: 1 });
        }
      }
    }
    for (const msgFn of auditListeners.get('message') || []) {
      msgFn({
        origin: 'http://localhost:3000',
        data: { type: 'HIDESIGN_RUN_FIRST_FRAME_AUDIT', requestId: 'req-audit', checkOverflow: true },
      });
    }
    return postedAudit.find(
      (m) => m.type === 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY' && m.requestId === 'req-audit'
    ) as
      | {
          telemetry: {
            runtimeErrors: string[];
            mobileOverflow: { overflowPx: number } | null;
          };
        }
      | undefined;
  };

  const gameTelemetryMsg = runAuditInMock390({ isGameCanvas: true });
  assert.ok(gameTelemetryMsg, 'Expected HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY response for game');
  assert.equal(
    gameTelemetryMsg!.telemetry.mobileOverflow,
    null,
    '800x600 game canvas inside 390px frame must NOT report mobileOverflow'
  );
  assert.ok(
    gameTelemetryMsg!.telemetry.runtimeErrors.some((e) => e.includes('undefinedGameInitCall')),
    'Primary runtime script error telemetry must remain active on canvas games'
  );

  // Control check in identical 390px harness: non-game 540px div DOES report +150px mobileOverflow!
  const nonGameTelemetryMsg = runAuditInMock390({ isGameCanvas: false });
  assert.ok(nonGameTelemetryMsg);
  assert.equal(nonGameTelemetryMsg!.telemetry.mobileOverflow?.overflowPx, 150);

  // formatSelfHealPromptFromTelemetry adapts asset guidance when allowExternalAssets is enabled
  const cdnHealZh = formatSelfHealPromptFromTelemetry(
    'index.html',
    {
      runtimeErrors: [],
      contrastFailures: [],
      unlabeledButtons: [],
      mobileOverflow: null,
      blockedOrBrokenAssets: ['Broken image failed to render on img#sprite: https://cdn.example.com/404.png'],
    },
    'zh',
    { allowExternalAssets: true }
  );
  assert.ok(cdnHealZh.prompt.includes('HTTPS CDN'));
  assert.equal(cdnHealZh.prompt.includes('沙箱拦截'), false);
});

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (fsSync.existsSync(p)) return p;
  }
  return null;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

test('Real Headless Chromium verification: sandboxed game srcdoc iframe enforces CSP worker-src/connect-src, grants fullscreenEnabled + pointer-lock, preserves canvas undo/redo, and skips 390px game overflow', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary found on host');
    return;
  }

  const relaxedGameSrcDoc = injectHiDesignPreviewBridges(
    `<!doctype html>
<html>
<body style="margin:0;overflow:hidden">
  <canvas id="game" tabindex="0" width="800" height="600"></canvas>
  <script>
    (async () => {
      let workerOk = false;
      try {
        const wUrl = URL.createObjectURL(new Blob(['self.onmessage = () => self.postMessage("worker-ok");'], { type: 'application/javascript' }));
        workerOk = await new Promise((resolve) => {
          const w = new Worker(wUrl);
          const timer = setTimeout(() => resolve(false), 1500);
          w.onmessage = (e) => { clearTimeout(timer); w.terminate(); resolve(e.data === 'worker-ok'); };
          w.onerror = () => { clearTimeout(timer); resolve(false); };
          w.postMessage('ping');
        });
      } catch {
        workerOk = false;
      }

      let dataFetchOk = false;
      let blobFetchOk = false;
      try {
        const dj = await fetch('data:application/json,%7B%22ok%22%3Atrue%7D').then((r) => r.json());
        dataFetchOk = Boolean(dj && dj.ok === true);
        const bUrl = URL.createObjectURL(new Blob(['blob-payload'], { type: 'text/plain' }));
        const bt = await fetch(bUrl).then((r) => r.text());
        blobFetchOk = bt === 'blob-payload';
      } catch {
        // leave false
      }

      const cv = document.getElementById('game');
      cv.focus();
      let gameReceivedCmdZ = false;
      window.addEventListener('keydown', (ev) => {
        if (ev.metaKey && ev.key.toLowerCase() === 'z' && !ev.defaultPrevented) {
          gameReceivedCmdZ = true;
        }
      });
      cv.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true }));

      parent.postMessage({
        type: '__CHROME_GAME_VERIFY__',
        fullscreenEnabled: Boolean(document.fullscreenEnabled),
        hasRequestPointerLock: typeof cv.requestPointerLock === 'function',
        workerOk,
        dataFetchOk,
        blobFetchOk,
        gameReceivedCmdZ,
      }, '*');
    })();
  </script>
</body>
</html>`,
    {
      allowExternalAssets: true,
      editModeEnabled: false,
      filePath: 'index.html',
    }
  );

  const strictProbeSrcDoc = injectHiDesignPreviewBridges(
    `<!doctype html>
<html>
<body>
  <script>
    (async () => {
      let strictDataFetchBlocked = false;
      try {
        await fetch('data:text/plain,hello');
      } catch {
        strictDataFetchBlocked = true;
      }
      parent.postMessage({ type: '__CHROME_STRICT_VERIFY__', strictDataFetchBlocked }, '*');
    })();
  </script>
</body>
</html>`,
    { allowExternalAssets: false, editModeEnabled: false }
  );

  // Non-tabindex 400x400 <canvas> game with Direct Edit enabled (editModeEnabled: true):
  // clicking <canvas> leaves document.activeElement === BODY in real Chromium; Cmd+Z / Cmd+Y / Backspace
  // and post-pointerlockchange Escape must NOT leak od-edit-history-hotkey / od-edit-delete-hotkey / HIDESIGN_IFRAME_ESCAPE,
  // and 390x844 runFirstFrameAudit must NOT emit mobileOverflow on the 400x400 board!
  const editModeNonTabindexCanvasSrcDoc = injectHiDesignPreviewBridges(
    `<!doctype html>
<html>
<body>
  <div id="hud">Score: 0</div>
  <canvas id="board" width="400" height="400"></canvas>
  <script>
    window.addEventListener('load', async () => {
      let dataModuleOk = false;
      try {
        const mod = await import('data:text/javascript,export const ENGINE_READY = 42;');
        dataModuleOk = Boolean(mod && mod.ENGINE_READY === 42);
      } catch {
        dataModuleOk = false;
      }

      const board = document.getElementById('board');
      // Simulate real pointer interaction on a <canvas> that has NO tabindex attribute
      board.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      board.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      board.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      const activeTagAfterCanvasClick = document.activeElement ? document.activeElement.tagName : '';

      const gameKeys = [];
      window.addEventListener('keydown', (ev) => {
        if (!ev.defaultPrevented) {
          gameKeys.push((ev.metaKey ? 'meta+' : '') + ev.key);
        }
      });

      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', metaKey: true, bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));

      // Simulate browser clearing pointerLockElement and firing pointerlockchange right before Escape keydown
      document.dispatchEvent(new Event('pointerlockchange'));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

      parent.postMessage({
        type: '__CHROME_EDITMODE_CANVAS_VERIFY__',
        dataModuleOk,
        activeTagAfterCanvasClick,
        gameKeys,
      }, '*');
    });
  </script>
</body>
</html>`,
    { allowExternalAssets: true, editModeEnabled: true, filePath: 'board.html' }
  );

  const hostHtml = `<!doctype html>
<html>
<body>
  <script>
    window.__TEST_RESULTS__ = null;
    (async () => {
      const hostHotkeys = [];
      const hostEscapesFromBoard = [];
      let boardFrameWin = null;
      window.addEventListener('message', (ev) => {
        if (!ev.data) return;
        if (
          ev.data.type === 'od-edit-history-hotkey' ||
          ev.data.type === 'od-edit-delete-hotkey' ||
          ev.data.type === 'od-edit-duplicate-hotkey'
        ) {
          hostHotkeys.push(ev.data);
        }
        if (boardFrameWin && ev.source === boardFrameWin && ev.data.type === 'HIDESIGN_IFRAME_ESCAPE') {
          hostEscapesFromBoard.push(ev.data);
        }
      });

      const relaxedPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Relaxed game iframe timeout')), 8000);
        const f = document.createElement('iframe');
        f.setAttribute('sandbox', 'allow-scripts allow-forms allow-pointer-lock');
        f.setAttribute('allow', 'fullscreen');
        f.style.cssText = 'position:fixed;left:-2000px;top:0;width:390px;height:844px;';
        let capResult = null;
        let auditResult = null;
        const onMsg = (ev) => {
          if (ev.source !== f.contentWindow || !ev.data) return;
          if (ev.data.type === '__CHROME_GAME_VERIFY__') {
            capResult = ev.data;
            f.contentWindow.postMessage({ type: 'HIDESIGN_RUN_FIRST_FRAME_AUDIT', requestId: 'chrome-game-audit', checkOverflow: true }, '*');
          } else if (ev.data.type === 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY' && ev.data.requestId === 'chrome-game-audit') {
            auditResult = ev.data.telemetry;
          }
          if (capResult && auditResult) {
            clearTimeout(timer);
            window.removeEventListener('message', onMsg);
            f.remove();
            resolve({ capResult, auditResult });
          }
        };
        window.addEventListener('message', onMsg);
        f.srcdoc = ${JSON.stringify(relaxedGameSrcDoc).replace(/</g, '\\u003c')};
        document.body.appendChild(f);
      });

      const strictPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Strict iframe timeout')), 8000);
        const sf = document.createElement('iframe');
        sf.setAttribute('sandbox', 'allow-scripts allow-forms allow-pointer-lock');
        sf.setAttribute('allow', 'fullscreen');
        sf.style.cssText = 'width:400px;height:300px;';
        const onMsg = (ev) => {
          if (ev.source !== sf.contentWindow || !ev.data) return;
          if (ev.data.type === '__CHROME_STRICT_VERIFY__') {
            clearTimeout(timer);
            window.removeEventListener('message', onMsg);
            sf.remove();
            resolve(ev.data);
          }
        };
        window.addEventListener('message', onMsg);
        sf.srcdoc = ${JSON.stringify(strictProbeSrcDoc).replace(/</g, '\\u003c')};
        document.body.appendChild(sf);
      });

      const boardPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Edit-mode 400x400 canvas iframe timeout')), 8000);
        const bf = document.createElement('iframe');
        bf.setAttribute('sandbox', 'allow-scripts allow-forms allow-pointer-lock');
        bf.setAttribute('allow', 'fullscreen');
        bf.style.cssText = 'position:fixed;left:-2000px;top:0;width:390px;height:844px;';
        let boardCap = null;
        let boardAudit = null;
        const onMsg = (ev) => {
          if (ev.source !== bf.contentWindow || !ev.data) return;
          if (ev.data.type === '__CHROME_EDITMODE_CANVAS_VERIFY__') {
            boardCap = ev.data;
            bf.contentWindow.postMessage({ type: 'HIDESIGN_RUN_FIRST_FRAME_AUDIT', requestId: 'chrome-board-audit', checkOverflow: true }, '*');
          } else if (ev.data.type === 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY' && ev.data.requestId === 'chrome-board-audit') {
            boardAudit = ev.data.telemetry;
          }
          if (boardCap && boardAudit) {
            clearTimeout(timer);
            window.removeEventListener('message', onMsg);
            bf.remove();
            resolve({ boardCap, boardAudit });
          }
        };
        window.addEventListener('message', onMsg);
        bf.srcdoc = ${JSON.stringify(editModeNonTabindexCanvasSrcDoc).replace(/</g, '\\u003c')};
        document.body.appendChild(bf);
        boardFrameWin = bf.contentWindow;
      });

      const [relaxed, strict, board] = await Promise.all([relaxedPromise, strictPromise, boardPromise]);
      window.__TEST_RESULTS__ = { relaxed, strict, board, hostHotkeys, hostEscapesFromBoard };
    })().catch((err) => {
      window.__TEST_RESULTS__ = { error: String(err && err.message ? err.message : err) };
    });
  </script>
</body>
</html>`;

  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(hostHtml);
  });
  const [httpPort, cdpPort] = await Promise.all([getFreePort(), getFreePort()]);
  await new Promise<void>((resolve) => srv.listen(httpPort, '127.0.0.1', () => resolve()));
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-game-chrome-'));
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-proxy-server',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      `http://127.0.0.1:${httpPort}/`,
    ],
    { stdio: 'ignore' }
  );

  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
          r.json()
        )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const page = list.find((it) => it.type === 'page' && it.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(wsUrl, 'Failed to connect to headless Chrome CDP');

    const evalCdp = async <T>(expression: string): Promise<T> => {
      const ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', (e) => reject(e), { once: true });
      });
      try {
        const result = await new Promise<T>((resolve, reject) => {
          ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(String(ev.data)) as {
              id?: number;
              result?: { result?: { value?: T }; exceptionDetails?: unknown };
            };
            if (msg.id !== 1) return;
            if (msg.result?.exceptionDetails) {
              reject(new Error(JSON.stringify(msg.result.exceptionDetails)));
              return;
            }
            resolve(msg.result?.result?.value as T);
          });
          ws.send(
            JSON.stringify({
              id: 1,
              method: 'Runtime.evaluate',
              params: { expression, returnByValue: true, awaitPromise: true },
            })
          );
        });
        return result;
      } finally {
        ws.close();
      }
    };

    let out: {
      error?: string;
      relaxed?: {
        capResult: {
          fullscreenEnabled: boolean;
          hasRequestPointerLock: boolean;
          workerOk: boolean;
          dataFetchOk: boolean;
          blobFetchOk: boolean;
          gameReceivedCmdZ: boolean;
        };
        auditResult: { mobileOverflow: unknown };
      };
      strict?: { strictDataFetchBlocked: boolean };
      board?: {
        boardCap: {
          dataModuleOk: boolean;
          activeTagAfterCanvasClick: string;
          gameKeys: string[];
        };
        boardAudit: { mobileOverflow: unknown };
      };
      hostHotkeys?: unknown[];
      hostEscapesFromBoard?: unknown[];
    } | null = null;
    for (let i = 0; i < 80; i += 1) {
      out = await evalCdp('window.__TEST_RESULTS__');
      if (out) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(out, 'Timed out waiting for Chromium game verification');
    assert.equal(out?.error, undefined, `Chromium verification error: ${out?.error}`);
    assert.equal(out?.relaxed?.capResult.fullscreenEnabled, true, 'allow="fullscreen" must enable document.fullscreenEnabled inside opaque srcdoc iframe');
    assert.equal(out?.relaxed?.capResult.hasRequestPointerLock, true);
    assert.equal(out?.relaxed?.capResult.workerOk, true, 'worker-src blob: must allow WebWorker execution');
    assert.equal(out?.relaxed?.capResult.dataFetchOk, true, 'connect-src https: data: blob: must allow fetch(data:...)');
    assert.equal(out?.relaxed?.capResult.blobFetchOk, true, 'connect-src https: data: blob: must allow fetch(blob:...)');
    assert.equal(out?.relaxed?.capResult.gameReceivedCmdZ, true, 'In-game Cmd+Z on <canvas> must not be preventDefault()-ed');
    assert.equal(out?.relaxed?.auditResult.mobileOverflow, null, 'Real 390x844 Chromium frame must not report mobileOverflow on 800x600 game canvas');
    assert.equal(out?.strict?.strictDataFetchBlocked, true, 'Strict CSP (allowExternalAssets=false) must still enforce connect-src none');
    assert.equal(out?.board?.boardCap.dataModuleOk, true, 'script-src data: must allow dynamic ES module import(data:text/javascript,...)');
    assert.equal(
      out?.board?.boardCap.activeTagAfterCanvasClick,
      'BODY',
      'Clicking a non-tabindex <canvas> leaves document.activeElement on BODY in real Chromium'
    );
    assert.deepEqual(
      out?.board?.boardCap.gameKeys,
      ['meta+z', 'meta+y', 'Backspace', 'Escape'],
      'Direct Edit bridge must yield Cmd+Z, Cmd+Y, and Backspace to the game after clicking a non-tabindex <canvas>'
    );
    assert.equal(
      out?.board?.boardAudit.mobileOverflow,
      null,
      'Real 390x844 Chromium frame must not report mobileOverflow on a 400x400 <canvas> board without overflow:hidden'
    );
    assert.deepEqual(out?.hostHotkeys, [], 'No od-edit-history-hotkey or od-edit-delete-hotkey should be posted to host');
    assert.deepEqual(
      out?.hostEscapesFromBoard,
      [],
      'Escape right after pointerlockchange exit must not prematurely post HIDESIGN_IFRAME_ESCAPE'
    );
  } finally {
    chrome.kill('SIGKILL');
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Real Headless Chromium E2E: Direct Edit (editMode: true) coexistence on a single <canvas> game page between <canvas> focus/selection and HUD <h1>/<button> Delete, Duplicate, and Cmd/Ctrl+Z Undo/Redo', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary found on host');
    return;
  }

  const initialGameHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { margin: 0; background: #111; color: #fff; font-family: sans-serif; }
    .hud { padding: 12px 16px; display: flex; align-items: center; gap: 16px; background: #222; }
    #hud-title { margin: 0; padding: 4px 8px; font-size: 20px; line-height: 28px; }
    .hud-btn { padding: 8px 16px; font-size: 14px; cursor: pointer; }
    #arena { display: block; width: 420px; height: 260px; background: #0a2540; }
    #hotkey-zone { width: 180px; height: 42px; background: #2c2416; display: flex; align-items: center; }
    #hotkey-zone-child { padding: 6px 10px; font-size: 13px; }
  </style>
</head>
<body>
  <div class="hud">
    <h1 id="hud-title">STARFIGHTER</h1>
    <button id="hud-pause" class="hud-btn" type="button">PAUSE</button>
    <div id="hotkey-zone" data-hidesign-hotkey-capture="true">
      <span id="hotkey-zone-child">CAPTURE ZONE</span>
    </div>
  </div>
  <canvas id="arena" tabindex="0" width="420" height="260"></canvas>
  <script>
    const cv = document.getElementById('arena');
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#0f6';
    ctx.fillRect(20, 20, 60, 60);
    // Real HTML5 keyboard games auto-focus <canvas tabindex="0"> on startup AND often attach capture-phase keydown listeners
    cv.focus();
    window.__GAME_CAPTURED_KEYS__ = [];
    window.addEventListener('keydown', (ev) => {
      if (!ev.defaultPrevented) {
        const mods = [
          ev.ctrlKey ? 'ctrl' : '',
          ev.metaKey ? 'meta' : '',
          ev.shiftKey ? 'shift' : '',
        ].filter(Boolean).join('+');
        const combo = (mods ? mods + '+' : '') + ev.key;
        window.__GAME_CAPTURED_KEYS__.push(combo);
        const lower = String(ev.key || '').toLowerCase();
        if (
          ev.key === 'Delete' ||
          ev.key === 'Backspace' ||
          ((ev.ctrlKey || ev.metaKey) && (lower === 'z' || lower === 'y' || lower === 'd'))
        ) {
          ev.preventDefault();
        }
      }
    }, true);
    window.addEventListener('message', (ev) => {
      if (!ev.data || typeof ev.data !== 'object') return;
      if (ev.data.type === '__TEST_CLEAR_GAME_KEYS__') {
        window.__GAME_CAPTURED_KEYS__.length = 0;
        return;
      }
      if (ev.data.type === '__TEST_QUERY_STATE__') {
        const centerOf = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        };
        const h1 = document.querySelector('h1');
        const btn = document.querySelector('button.hud-btn');
        const liveCv = document.getElementById('arena');
        const cap = document.getElementById('hotkey-zone-child');
        parent.postMessage({
          type: '__TEST_STATE_REPORT__',
          reqId: ev.data.reqId,
          hudTitle: centerOf(h1),
          hudButton: centerOf(btn),
          arenaCanvas: centerOf(liveCv),
          captureChild: centerOf(cap),
          domCounts: {
            h1: document.querySelectorAll('h1').length,
            h1Text: h1 ? (h1.textContent || '').trim() : '',
            buttons: document.querySelectorAll('button.hud-btn').length,
            canvas: document.querySelectorAll('canvas#arena').length,
            captureChild: document.querySelectorAll('#hotkey-zone-child').length,
          },
          gameKeys: Array.from(window.__GAME_CAPTURED_KEYS__),
          iframeActiveTag: document.activeElement ? document.activeElement.tagName : '',
        }, '*');
      }
    });
    function loop() { requestAnimationFrame(loop); }
    loop();
  </script>
</body>
</html>`;

  assert.equal(
    isFullscreenOrCanvasGamePrototypeHtml(initialGameHtml),
    true,
    'Fixture must be classified as a <canvas> game prototype'
  );

  // Real Node-backed host workspace state machine running the exact production guard + patcher functions
  let rawHtml = initialGameHtml;
  const editMode = true;
  let selectedEditTarget: ManualEditTarget | null = null;
  let iframeCanvasFocused: boolean | undefined = undefined;
  const latestTargetsById = new Map<string, ManualEditTarget>();
  const undoStack: Array<{ beforeHtml: string; afterHtml: string }> = [];
  const redoStack: Array<{ beforeHtml: string; afterHtml: string }> = [];

  const buildPreviewSrcDoc = (html: string) =>
    injectHiDesignPreviewBridges(stampSourceIds(html), {
      allowExternalAssets: true,
      alreadyStamped: true,
      // Mirror ProjectRightWorkspace.tsx: srcDoc mounts with editModeEnabled: false and enables Direct Edit via onLoad syncIframeRuntime
      editModeEnabled: false,
      filePath: 'index.html',
    });

  type IframeSyncCommand =
    | { kind: 'post'; payload: Record<string, unknown> }
    | {
        kind: 'browser-patch';
        action: 'remove-element' | 'duplicate-element';
        targetId: string;
        beforeHtml: string;
        baseStampedHtml: string;
      }
    | { kind: 'reload-srcdoc'; srcDoc: string; focusHostStage: boolean };

  const requestBrowserPatch = (
    action: 'remove-element' | 'duplicate-element',
    targetId: string
  ): IframeSyncCommand[] => {
    const beforeHtml = rawHtml;
    const baseStampedHtml = stampSourceIds(beforeHtml);
    if (action === 'remove-element') {
      selectedEditTarget = null;
    }
    return [{ kind: 'browser-patch', action, targetId, beforeHtml, baseStampedHtml }];
  };

  const runHostUndo = (focusHostStage: boolean): IframeSyncCommand[] => {
    const entry = undoStack.pop();
    if (!entry) return [];
    redoStack.push({ beforeHtml: entry.beforeHtml, afterHtml: rawHtml });
    rawHtml = entry.beforeHtml;
    return [{ kind: 'reload-srcdoc', srcDoc: buildPreviewSrcDoc(rawHtml), focusHostStage }];
  };

  const runHostRedo = (focusHostStage: boolean): IframeSyncCommand[] => {
    const entry = redoStack.pop();
    if (!entry) return [];
    undoStack.push({ beforeHtml: rawHtml, afterHtml: entry.afterHtml });
    rawHtml = entry.afterHtml;
    return [{ kind: 'reload-srcdoc', srcDoc: buildPreviewSrcDoc(rawHtml), focusHostStage }];
  };

  const lookupTarget = (id: string | undefined | null): ManualEditTarget | null => {
    if (!id) return null;
    if (selectedEditTarget?.id === id) return selectedEditTarget;
    return latestTargetsById.get(id) ?? null;
  };

  const hostPageHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { margin: 0; background: #f4f3ef; }
    #host-stage { padding: 48px; outline: none; }
    #host-blank { height: 48px; margin-bottom: 12px; background: #e5e3dc; display: flex; align-items: center; padding: 0 12px; font: 12px sans-serif; }
    #preview-frame { width: 560px; height: 430px; border: 1px solid #ccc; display: block; background: #000; }
  </style>
</head>
<body>
  <div id="host-stage" tabindex="-1" data-prototype-stage="true">
    <div id="host-blank">Host Workspace Blank Chrome (click here to move focus outside iframe)</div>
    <iframe
      id="preview-frame"
      sandbox="allow-scripts allow-forms allow-pointer-lock"
      allow="fullscreen"
    ></iframe>
  </div>
  <script>
    const frame = document.getElementById('preview-frame');
    const hostStage = document.getElementById('host-stage');
    window.__FRAME_LOAD_SEQ__ = 0;
    window.__RPC_PENDING__ = 0;
    window.__RPC_ERRORS__ = [];
    let rpcChain = Promise.resolve();

    frame.addEventListener('load', () => {
      window.__FRAME_LOAD_SEQ__ += 1;
      enqueueRpc({ source: 'iframe-onload' });
    });
    frame.srcdoc = ${JSON.stringify(buildPreviewSrcDoc(rawHtml)).replace(/</g, '\\u003c')};

    function enqueueRpc(body) {
      window.__LAST_RPC_BODY__ = body;
      window.__RPC_PENDING__ += 1;
      rpcChain = rpcChain
        .then(async () => {
          const resp = await fetch('/rpc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }).then((r) => r.json());
          for (const cmd of resp.commands || []) {
            if (cmd.kind === 'post' && frame.contentWindow) {
              frame.contentWindow.postMessage(cmd.payload, '*');
            } else if (cmd.kind === 'browser-patch') {
              const doc = new DOMParser().parseFromString(cmd.baseStampedHtml, 'text/html');
              const el = doc.querySelector('[data-od-id="' + CSS.escape(cmd.targetId) + '"]');
              if (el && el.parentElement) {
                if (cmd.action === 'remove-element') {
                  el.remove();
                  if (frame.contentWindow) {
                    frame.contentWindow.postMessage({ type: 'od-edit-remove-element', id: cmd.targetId }, '*');
                  }
                } else if (cmd.action === 'duplicate-element') {
                  const clone = el.cloneNode(true);
                  const stripOd = (node) => {
                    if (node.removeAttribute) node.removeAttribute('data-od-id');
                    for (const ch of node.children || []) stripOd(ch);
                  };
                  stripOd(clone);
                  el.parentElement.insertBefore(clone, el.nextSibling);
                }
                const nextHtml = '<!doctype html>\\n' + doc.documentElement.outerHTML;
                const commitResp = await fetch('/commit-patch', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ beforeHtml: cmd.beforeHtml, nextHtml }),
                }).then((r) => r.json());
                if (cmd.action === 'duplicate-element' && frame.contentWindow) {
                  frame.contentWindow.postMessage(
                    { type: 'od-edit-sync-structural-html', html: commitResp.stampedHtml },
                    '*'
                  );
                }
              }
            } else if (cmd.kind === 'reload-srcdoc') {
              if (cmd.focusHostStage && document.activeElement === frame) {
                hostStage.focus({ preventScroll: true });
              }
              await new Promise((resolve) => {
                frame.addEventListener('load', () => resolve(), { once: true });
                frame.srcdoc = cmd.srcDoc;
              });
            }
          }
        })
        .catch((err) => {
          window.__RPC_ERRORS__.push(String(err && err.stack ? err.stack : err));
        })
        .finally(() => {
          window.__RPC_PENDING__ -= 1;
        });
      return rpcChain;
    }

    window.addEventListener('message', (ev) => {
      if (ev.source !== frame.contentWindow || !ev.data || typeof ev.data !== 'object') return;
      const t = ev.data.type;
      if (
        t === 'od-edit-targets' ||
        t === 'od-edit-canvas-focus' ||
        t === 'od-edit-select' ||
        t === 'od-edit-background' ||
        t === 'od-edit-history-hotkey' ||
        t === 'od-edit-delete-hotkey' ||
        t === 'od-edit-duplicate-hotkey' ||
        t === 'HIDESIGN_IFRAME_ESCAPE'
      ) {
        enqueueRpc({ source: 'iframe-message', msg: ev.data });
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target;
      const activeEl = document.activeElement;
      const keyLower = String(e.key || '').toLowerCase();
      const isMod = (e.metaKey || e.ctrlKey) && !e.altKey;
      const isHistory = isMod && (keyLower === 'z' || (!e.shiftKey && keyLower === 'y'));
      const isDup = isMod && !e.shiftKey && keyLower === 'd';
      const isDel = !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'Delete' || e.key === 'Backspace');
      if (!isHistory && !isDup && !isDel) return;
      e.preventDefault();
      enqueueRpc({
        source: 'host-keydown',
        key: e.key,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        defaultPrevented: false,
        targetTagName: target && target.tagName ? target.tagName : null,
        activeElementTagName: activeEl && activeEl.tagName ? activeEl.tagName : null,
        focusWasFrame: activeEl === frame,
      });
    });
  </script>
</body>
</html>`;

  const srv = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/commit-patch') {
      let body = '';
      req.on('data', (chunk) => {
        body += String(chunk);
      });
      req.on('end', () => {
        const { beforeHtml, nextHtml } = JSON.parse(body) as {
          beforeHtml: string;
          nextHtml: string;
        };
        const stampedNext = stampSourceIds(nextHtml);
        rawHtml = stampedNext;
        undoStack.push({ beforeHtml, afterHtml: stampedNext });
        redoStack.length = 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, stampedHtml: stampedNext }));
      });
      return;
    }
    if (req.method === 'POST' && req.url === '/rpc') {
      let body = '';
      req.on('data', (chunk) => {
        body += String(chunk);
      });
      req.on('end', () => {
        const payload = JSON.parse(body) as
          | { source: 'iframe-onload' }
          | { source: 'iframe-message'; msg: Record<string, unknown> }
          | {
              source: 'host-keydown';
              key: string;
              metaKey: boolean;
              ctrlKey: boolean;
              shiftKey: boolean;
              altKey: boolean;
              defaultPrevented: boolean;
              targetTagName: string | null;
              activeElementTagName: string | null;
              focusWasFrame: boolean;
            };
        let commands: IframeSyncCommand[] = [];

        if (payload.source === 'iframe-onload') {
          commands = [
            {
              kind: 'post',
              payload: {
                type: 'od-edit-mode',
                enabled: editMode,
                inspectOnly: false,
                ...(typeof iframeCanvasFocused === 'boolean'
                  ? { canvasFocused: iframeCanvasFocused }
                  : {}),
              },
            },
            {
              kind: 'post',
              payload: selectedEditTarget
                ? { type: 'od-edit-selected-target', id: selectedEditTarget.id, emitSelect: true }
                : { type: 'od-edit-selected-target', id: null },
            },
          ];
        } else if (payload.source === 'iframe-message') {
          const msg = payload.msg;
          if (msg.type === 'od-edit-targets' && Array.isArray(msg.targets)) {
            for (const item of msg.targets as ManualEditTarget[]) {
              if (item && typeof item.id === 'string') latestTargetsById.set(item.id, item);
            }
          } else if (msg.type === 'od-edit-canvas-focus') {
            iframeCanvasFocused = Boolean(msg.focused);
          } else if (msg.type === 'od-edit-select' && msg.target) {
            const target = msg.target as ManualEditTarget;
            latestTargetsById.set(target.id, target);
            iframeCanvasFocused = isEditTargetCanvasOrHotkeyCapture(target);
            selectedEditTarget = target;
          } else if (msg.type === 'od-edit-background') {
            selectedEditTarget = null;
          } else if (msg.type === 'HIDESIGN_IFRAME_ESCAPE') {
            if (selectedEditTarget) {
              selectedEditTarget = null;
              commands = [{ kind: 'post', payload: { type: 'od-edit-selected-target', id: null } }];
            }
          } else {
            const isIframeSuppressed = (targetOverride?: ManualEditTarget | null) =>
              shouldSuppressHostPrototypeHistoryHotkey({
                editMode,
                activeElementTagName: 'IFRAME',
                isCanvasGameHtml: isFullscreenOrCanvasGamePrototypeHtml(rawHtml),
                selectedEditTarget:
                  targetOverride !== undefined ? targetOverride : selectedEditTarget,
                iframeCanvasFocused: iframeCanvasFocused === true ? true : false,
              });

            if (msg.type === 'od-edit-history-hotkey') {
              if (!isIframeSuppressed()) {
                commands =
                  msg.action === 'redo' ? runHostRedo(true) : runHostUndo(true);
              }
            } else if (msg.type === 'od-edit-delete-hotkey') {
              const delId = (msg.id as string | undefined) || selectedEditTarget?.id;
              const matched = lookupTarget(delId);
              if (
                delId &&
                !isEditTargetCanvasOrHotkeyCapture(matched) &&
                !isIframeSuppressed(matched)
              ) {
                commands = requestBrowserPatch('remove-element', delId);
              }
            } else if (msg.type === 'od-edit-duplicate-hotkey') {
              const dupId = (msg.id as string | undefined) || selectedEditTarget?.id;
              const matched = lookupTarget(dupId);
              if (
                dupId &&
                !dupId.startsWith('od-dyn:') &&
                !isEditTargetCanvasOrHotkeyCapture(matched) &&
                !isIframeSuppressed(matched)
              ) {
                commands = requestBrowserPatch('duplicate-element', dupId);
              }
            }
          }
        } else if (payload.source === 'host-keydown') {
          const guardInput = {
            defaultPrevented: payload.defaultPrevented,
            editMode,
            targetTagName: payload.targetTagName,
            activeElementTagName: payload.activeElementTagName,
            isCanvasGameHtml: isFullscreenOrCanvasGamePrototypeHtml(rawHtml),
            selectedEditTarget,
            iframeCanvasFocused,
          };
          const keyLower = payload.key.toLowerCase();
          const isMod = (payload.metaKey || payload.ctrlKey) && !payload.altKey;
          if (isMod && (keyLower === 'z' || (!payload.shiftKey && keyLower === 'y'))) {
            if (!shouldSuppressHostPrototypeHistoryHotkey(guardInput)) {
              const isRedo = keyLower === 'y' || payload.shiftKey;
              commands = isRedo
                ? runHostRedo(payload.focusWasFrame)
                : runHostUndo(payload.focusWasFrame);
            }
          } else if (
            selectedEditTarget &&
            !isEditTargetCanvasOrHotkeyCapture(selectedEditTarget) &&
            isMod &&
            !payload.shiftKey &&
            keyLower === 'd' &&
            !selectedEditTarget.id.startsWith('od-dyn:')
          ) {
            if (!shouldSuppressHostPrototypeHistoryHotkey(guardInput)) {
              commands = requestBrowserPatch('duplicate-element', selectedEditTarget.id);
            }
          } else if (
            selectedEditTarget &&
            !isEditTargetCanvasOrHotkeyCapture(selectedEditTarget) &&
            !payload.metaKey &&
            !payload.ctrlKey &&
            !payload.altKey &&
            (payload.key === 'Delete' || payload.key === 'Backspace')
          ) {
            if (!shouldSuppressHostPrototypeHistoryHotkey(guardInput)) {
              commands = requestBrowserPatch('remove-element', selectedEditTarget.id);
            }
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, commands }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(hostPageHtml);
  });

  const [httpPort, cdpPort] = await Promise.all([getFreePort(), getFreePort()]);
  await new Promise<void>((resolve) => srv.listen(httpPort, '127.0.0.1', () => resolve()));
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-game-hud-coexist-'));
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-proxy-server',
      '--window-size=1280,800',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      `http://127.0.0.1:${httpPort}/`,
    ],
    { stdio: 'ignore' }
  );

  try {
    let wsUrl = '';
    for (let i = 0; i < 60; i += 1) {
      try {
        const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
          r.json()
        )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const page = list.find((it) => it.type === 'page' && it.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(wsUrl, 'Failed to connect to headless Chrome CDP');

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (e) => reject(e), { once: true });
    });

    let nextCdpId = 1;
    const sendCdp = <T = unknown>(
      method: string,
      params: Record<string, unknown> = {}
    ): Promise<T> => {
      const id = nextCdpId++;
      return new Promise<T>((resolve, reject) => {
        const onMsg = (ev: MessageEvent) => {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            error?: { message?: string };
            result?: T;
          };
          if (msg.id !== id) return;
          ws.removeEventListener('message', onMsg);
          if (msg.error) {
            reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            return;
          }
          resolve(msg.result as T);
        };
        ws.addEventListener('message', onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });
    };

    try {
      await sendCdp('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });

      const evalInHost = async <T>(expression: string): Promise<T> => {
        const res = await sendCdp<{
          result?: { value?: T };
          exceptionDetails?: unknown;
        }>('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (res?.exceptionDetails) {
          throw new Error(JSON.stringify(res.exceptionDetails));
        }
        return res?.result?.value as T;
      };

      const waitForIdle = async (label = '') => {
        await new Promise((r) => setTimeout(r, 60));
        for (let i = 0; i < 80; i += 1) {
          const st = await evalInHost<{ seq: number; pending: number; last: unknown; errs: string[] }>(
            `({ seq: window.__FRAME_LOAD_SEQ__, pending: window.__RPC_PENDING__, last: window.__LAST_RPC_BODY__, errs: window.__RPC_ERRORS__ })`
          );
          if (st.seq >= 1 && st.pending === 0) {
            return;
          }
          if (i === 79) {
            throw new Error('waitForIdle timeout at ' + label + ': ' + JSON.stringify(st));
          }
          await new Promise((r) => setTimeout(r, 30));
        }
      };

      const getIframeTargetWsUrl = async (): Promise<string> => {
        for (let i = 0; i < 50; i += 1) {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
          const hit = list.find(
            (it) => it.type === 'iframe' && it.url === 'about:srcdoc' && it.webSocketDebuggerUrl
          );
          if (hit?.webSocketDebuggerUrl) return hit.webSocketDebuggerUrl;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error('Failed to locate sandboxed about:srcdoc OOPIF CDP target');
      };

      const clickHostAt = async (x: number, y: number) => {
        await sendCdp('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x,
          y,
          button: 'left',
          buttons: 1,
          clickCount: 1,
        });
        await sendCdp('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button: 'left',
          buttons: 0,
          clickCount: 1,
        });
        await waitForIdle('clickHostAt');
      };

      const clickIframeAt = async (
        localX: number,
        localY: number,
        opts?: { shift?: boolean }
      ) => {
        await evalInHost(`document.getElementById('preview-frame').focus()`);
        const iframeWsUrl = await getIframeTargetWsUrl();
        const iws = new WebSocket(iframeWsUrl);
        await new Promise<void>((resolve, reject) => {
          iws.addEventListener('open', () => resolve(), { once: true });
          iws.addEventListener('error', (e) => reject(e), { once: true });
        });
        const sendToIframe = (id: number, method: string, params: Record<string, unknown>) =>
          new Promise<void>((resolve, reject) => {
            const onMsg = (ev: MessageEvent) => {
              const msg = JSON.parse(String(ev.data)) as { id?: number; error?: { message?: string } };
              if (msg.id !== id) return;
              iws.removeEventListener('message', onMsg);
              if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
              else resolve();
            };
            iws.addEventListener('message', onMsg);
            iws.send(JSON.stringify({ id, method, params }));
          });
        try {
          const rx = Math.round(localX);
          const ry = Math.round(localY);
          const modifiers = opts?.shift ? 8 : 0;
          await sendToIframe(1, 'Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: rx,
            y: ry,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            modifiers,
          });
          await sendToIframe(2, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: rx,
            y: ry,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            modifiers,
          });
        } finally {
          iws.close();
        }
        await waitForIdle('clickIframeAt');
      };

      const pressKey = async (opts: {
        key: string;
        code: string;
        vk: number;
        ctrl?: boolean;
        meta?: boolean;
        shift?: boolean;
      }) => {
        const modifiers =
          (opts.ctrl ? 2 : 0) | (opts.meta ? 4 : 0) | (opts.shift ? 8 : 0);
        await sendCdp('Input.dispatchKeyEvent', {
          type: 'rawKeyDown',
          key: opts.key,
          code: opts.code,
          windowsVirtualKeyCode: opts.vk,
          nativeVirtualKeyCode: opts.vk,
          modifiers,
        });
        await sendCdp('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: opts.key,
          code: opts.code,
          windowsVirtualKeyCode: opts.vk,
          nativeVirtualKeyCode: opts.vk,
          modifiers,
        });
        await waitForIdle();
      };

      await waitForIdle();

      // Measure real viewport coordinates of host blank chrome and elements inside the opaque-origin sandboxed srcdoc iframe
      const getCoords = () =>
        evalInHost<{
          hostBlank: { x: number; y: number };
          hudTitle: { x: number; y: number } | null;
          hudButton: { x: number; y: number } | null;
          arenaCanvas: { x: number; y: number } | null;
          captureChild: { x: number; y: number } | null;
          domCounts: { h1: number; h1Text: string; buttons: number; canvas: number; captureChild: number };
          gameKeys: string[];
          iframeActiveTag: string;
          hostActiveId: string;
          rpcErrors: string[];
        }>(`new Promise((resolve, reject) => {
          const blankR = document.getElementById('host-blank').getBoundingClientRect();
          const frame = document.getElementById('preview-frame');
          const fr = frame.getBoundingClientRect();
          const reqId = 'q-' + Date.now() + '-' + Math.random();
          const timer = setTimeout(() => {
            window.removeEventListener('message', onMsg);
            reject(new Error('Iframe __TEST_QUERY_STATE__ timeout'));
          }, 4000);
          function toLocal(pt) {
            if (!pt) return null;
            return {
              x: Math.round(pt.x),
              y: Math.round(pt.y),
            };
          }
          function onMsg(ev) {
            if (ev.source !== frame.contentWindow || !ev.data || ev.data.type !== '__TEST_STATE_REPORT__' || ev.data.reqId !== reqId) return;
            clearTimeout(timer);
            window.removeEventListener('message', onMsg);
            resolve({
              hostBlank: {
                x: Math.round(blankR.left + blankR.width / 2),
                y: Math.round(blankR.top + blankR.height / 2),
              },
              hudTitle: toLocal(ev.data.hudTitle),
              hudButton: toLocal(ev.data.hudButton),
              arenaCanvas: toLocal(ev.data.arenaCanvas),
              captureChild: toLocal(ev.data.captureChild),
              domCounts: ev.data.domCounts,
              gameKeys: ev.data.gameKeys,
              iframeActiveTag: ev.data.iframeActiveTag,
              hostActiveId: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : '',
              rpcErrors: Array.from(window.__RPC_ERRORS__ || []),
            });
          }
          window.addEventListener('message', onMsg);
          frame.contentWindow.postMessage({ type: '__TEST_QUERY_STATE__', reqId }, '*');
        })`);

      const clearGameKeys = () =>
        evalInHost<void>(`(() => {
          const win = document.getElementById('preview-frame').contentWindow;
          if (win) win.postMessage({ type: '__TEST_CLEAR_GAME_KEYS__' }, '*');
        })()`);

      let snap = await getCoords();
      assert.ok(snap.hudButton && snap.arenaCanvas && snap.hudTitle && snap.captureChild);
      assert.deepEqual(snap.domCounts, {
        h1: 1,
        h1Text: 'STARFIGHTER',
        buttons: 1,
        canvas: 1,
        captureChild: 1,
      });

      // Phase 1: Click HUD <button> on the game page & press Ctrl+D inside iframe -> duplicates <button> (seeds non-empty undoStack!)
      await clickIframeAt(snap.hudButton!.x, snap.hudButton!.y);
      assert.equal(selectedEditTarget?.tagName, 'button');
      assert.equal(iframeCanvasFocused, false);
      await pressKey({ key: 'd', code: 'KeyD', vk: 68, ctrl: true });
      snap = await getCoords();
      assert.equal(snap.domCounts.buttons, 2, 'Ctrl+D on HUD <button> in game page must duplicate the button');
      assert.equal(undoStack.length, 1);

      // Phase 2: Click <canvas id="arena"> on the SAME game page while undoStack is non-empty ->
      //          Ctrl+Z, Ctrl+Y, Ctrl+Shift+Z, Ctrl+D, Delete, and Backspace must ALL go to the game and NEVER undo/delete/duplicate on host!
      await clearGameKeys();
      await clickIframeAt(snap.arenaCanvas!.x, snap.arenaCanvas!.y);
      assert.equal(selectedEditTarget?.tagName, 'canvas');
      assert.equal(selectedEditTarget?.capturesHotkeys, true);
      assert.equal(iframeCanvasFocused, true);

      await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
      await pressKey({ key: 'y', code: 'KeyY', vk: 89, ctrl: true });
      await pressKey({ key: 'Z', code: 'KeyZ', vk: 90, ctrl: true, shift: true });
      await pressKey({ key: 'd', code: 'KeyD', vk: 68, ctrl: true });
      await pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
      await pressKey({ key: 'Backspace', code: 'Backspace', vk: 8 });

      snap = await getCoords();
      assert.deepEqual(
        snap.gameKeys,
        ['ctrl+z', 'ctrl+y', 'ctrl+shift+Z', 'ctrl+d', 'Delete', 'Backspace'],
        'When <canvas> is clicked in Direct Edit mode, all hotkeys must be delivered unprevented to the game'
      );
      assert.equal(snap.domCounts.canvas, 1, '<canvas> must neither be deleted nor duplicated');
      assert.equal(snap.domCounts.buttons, 2, 'Non-empty host undoStack must NOT be undone while <canvas> is focused');
      assert.equal(undoStack.length, 1);

      // Phase 3: With <canvas> STILL selected, click host workspace blank chrome outside the iframe
      //          and press Delete, Backspace, Ctrl+D, and Ctrl+Z -> ALL must be suppressed!
      await clickHostAt(snap.hostBlank.x, snap.hostBlank.y);
      snap = await getCoords();
      assert.equal(snap.hostActiveId, 'host-stage');
      assert.equal(selectedEditTarget?.tagName, 'canvas');

      await pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
      await pressKey({ key: 'Backspace', code: 'Backspace', vk: 8 });
      await pressKey({ key: 'd', code: 'KeyD', vk: 68, ctrl: true });
      await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });

      snap = await getCoords();
      assert.equal(snap.domCounts.canvas, 1, 'Host blank area Delete/Backspace/Ctrl+D must NOT delete or clone selected <canvas>');
      assert.equal(snap.domCounts.buttons, 2, 'Host blank area Ctrl+Z must NOT undo HUD history while <canvas> is selected');
      assert.equal(undoStack.length, 1);

      // Phase 3b: Click descendant inside [data-hidesign-hotkey-capture="true"], then click host blank area and press Delete + Ctrl+D
      assert.deepEqual(snap.rpcErrors, []);
      await clickIframeAt(snap.captureChild!.x, snap.captureChild!.y);
      assert.equal(selectedEditTarget?.tagName, 'span');
      assert.equal(selectedEditTarget?.capturesHotkeys, true);
      assert.equal(iframeCanvasFocused, true);
      await clickHostAt(snap.hostBlank.x, snap.hostBlank.y);
      await pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
      await pressKey({ key: 'd', code: 'KeyD', vk: 68, ctrl: true });
      snap = await getCoords();
      assert.equal(
        snap.domCounts.captureChild,
        1,
        'Descendant inside [data-hidesign-hotkey-capture="true"] must also be protected from host Delete/Ctrl+D'
      );

      // Phase 4: Click HUD <h1>STARFIGHTER</h1> on the SAME game page (shifting away from <canvas tabindex="0">),
      //          press Delete to remove <h1> (clearing selectedEditTarget to null), then IMMEDIATELY press Ctrl+Z to Undo!
      await clearGameKeys();
      await clickIframeAt(snap.hudTitle!.x, snap.hudTitle!.y);
      assert.equal(selectedEditTarget?.tagName, 'h1');
      assert.equal(iframeCanvasFocused, false);
      snap = await getCoords();
      assert.notEqual(
        snap.iframeActiveTag,
        'CANVAS',
        'Selecting HUD <h1> in Direct Edit must blur previous <canvas tabindex="0"> focus'
      );

      await pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
      snap = await getCoords();
      assert.equal(snap.domCounts.h1, 0, 'Delete on selected HUD <h1> must remove <h1> from the game page');
      assert.equal(selectedEditTarget, null, 'Deleting HUD <h1> clears selectedEditTarget to null');
      assert.equal(rawHtml.includes('STARFIGHTER'), false);

      // Immediate Ctrl+Z while selectedEditTarget === null and focus is still inside the game iframe!
      await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
      snap = await getCoords();
      assert.equal(
        snap.domCounts.h1,
        1,
        'Immediate Ctrl+Z after deleting HUD <h1> must restore <h1> even though selectedEditTarget was null on a <canvas> game page'
      );
      assert.equal(snap.domCounts.h1Text, 'STARFIGHTER');
      assert.equal(rawHtml.includes('STARFIGHTER'), true);

      // Phase 5: Immediate Ctrl+Y (Redo) & Ctrl+Z (Undo) both on host stage AND directly inside the reloaded iframe
      //          (verifies startup cv.focus() during Undo reload did NOT hijack canvasInteractionFocused back to true!)
      assert.equal(
        iframeCanvasFocused,
        false,
        'Undo reload on a game calling cv.focus() on startup must preserve iframeCanvasFocused === false via syncIframeRuntime'
      );
      await evalInHost(`document.getElementById('preview-frame').focus()`);
      await pressKey({ key: 'y', code: 'KeyY', vk: 89, ctrl: true });
      snap = await getCoords();
      assert.equal(snap.domCounts.h1, 0, 'Ctrl+Y inside reloaded iframe must redo the HUD <h1> deletion despite startup cv.focus()');
      await evalInHost(`document.getElementById('preview-frame').focus()`);
      await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
      snap = await getCoords();
      assert.equal(snap.domCounts.h1, 1, 'Ctrl+Z inside reloaded iframe must restore HUD <h1> again');
      assert.deepEqual(
        snap.gameKeys,
        [],
        'Pre-author keyboard guard must prevent capture-phase game keydown listeners from intercepting HUD Delete/Undo/Redo'
      );

      // Phase 6: Click HUD <button> -> press Backspace to delete -> press Ctrl+Z to undo
      await clickIframeAt(snap.hudButton!.x, snap.hudButton!.y);
      assert.equal(selectedEditTarget?.tagName, 'button');
      await pressKey({ key: 'Backspace', code: 'Backspace', vk: 8 });
      snap = await getCoords();
      assert.equal(snap.domCounts.buttons, 1, 'Backspace on selected HUD <button> must delete it');
      await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
      snap = await getCoords();
      assert.equal(snap.domCounts.buttons, 2, 'Immediate Ctrl+Z after deleting HUD <button> must restore it');

      // Phase 6b: Multi-select Shift+Click toggle-off (<h1 selected> -> Shift+Click <canvas> -> Shift+Click <canvas> again to remove <canvas>)
      //           must restore canvasInteractionFocused === false, blur <canvas>, and keep HUD <h1> Delete + Ctrl+Z working!
      await clickIframeAt(snap.hudTitle!.x, snap.hudTitle!.y);
      assert.equal(selectedEditTarget?.tagName, 'h1');
      assert.equal(iframeCanvasFocused, false);
      await clickIframeAt(snap.arenaCanvas!.x, snap.arenaCanvas!.y, { shift: true });
      assert.equal(selectedEditTarget?.tagName, 'canvas');
      assert.equal(iframeCanvasFocused, true);
      await clickIframeAt(snap.arenaCanvas!.x, snap.arenaCanvas!.y, { shift: true });
      assert.equal(selectedEditTarget?.tagName, 'h1');
      assert.equal(
        iframeCanvasFocused,
        false,
        'Shift+Click toggling <canvas> OFF from multi-selection must sync canvasInteractionFocused back to false'
      );
      snap = await getCoords();
      assert.notEqual(
        snap.iframeActiveTag,
        'CANVAS',
        'Shift+Click toggling <canvas> OFF must blur <canvas tabindex="0">'
      );
      await clearGameKeys();
      await pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
      snap = await getCoords();
      assert.equal(snap.domCounts.h1, 0, 'HUD <h1> Delete must work right after Shift+Click unselects <canvas>');
      await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
      snap = await getCoords();
      assert.equal(snap.domCounts.h1, 1, 'Ctrl+Z must restore HUD <h1> after Shift+Click toggle-off Delete');

      // Phase 7: Click <canvas> again (with non-empty undoStack), press Escape (deselecting <canvas> via od-edit-selected-target id=null),
      //          and press Ctrl+Z inside the game -> Ctrl+Z must STILL belong to the game and NOT undo HUD history!
      await clearGameKeys();
      await clickIframeAt(snap.arenaCanvas!.x, snap.arenaCanvas!.y);
      assert.equal(selectedEditTarget?.tagName, 'canvas');
      assert.equal(iframeCanvasFocused, true);
      await pressKey({ key: 'Escape', code: 'Escape', vk: 27 });
      assert.equal(selectedEditTarget, null);
      await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
      snap = await getCoords();
      assert.ok(
        snap.gameKeys.includes('ctrl+z'),
        'In-game Ctrl+Z after pressing Escape on <canvas> must still be delivered to the game'
      );
      assert.equal(
        snap.domCounts.buttons,
        2,
        'Pressing Escape after clicking <canvas> must not leak subsequent in-game Ctrl+Z to host Undo'
      );
    } finally {
      ws.close();
    }
  } finally {
    chrome.kill('SIGKILL');
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test(
  'Real Live Next.js Production Server (RUN_CHROME_E2E=1): mounted <ProjectRightWorkspace /> multi-screen warm-iframe <canvas> + HUD Direct Edit coexistence across arena.html <-> settings.html',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Expected Chrome/Chromium binary when RUN_CHROME_E2E=1');
    assert.ok(
      fsSync.existsSync(path.join(ROOT, 'apps/web/.next/BUILD_ID')),
      'Expected apps/web/.next/BUILD_ID (run `npm run build` before RUN_CHROME_E2E=1)'
    );

    const arenaHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { margin: 0; background: #101218; color: #fff; font-family: sans-serif; }
    .hud { padding: 16px; display: flex; align-items: center; gap: 16px; background: #1e2230; }
    #hud-title { margin: 0; padding: 6px 10px; font-size: 22px; }
    .hud-btn { padding: 8px 16px; font-size: 14px; }
    #arena { display: block; width: 460px; height: 280px; background: #0a2540; }
  </style>
</head>
<body>
  <div class="hud">
    <h1 id="hud-title">ARENA HUD</h1>
    <button id="hud-pause" class="hud-btn" type="button">PAUSE</button>
  </div>
  <canvas id="arena" tabindex="0" width="460" height="280"></canvas>
  <script>
    const cv = document.getElementById('arena');
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#22c55e';
    ctx.fillRect(24, 24, 80, 80);
    cv.focus();
    window.__ARENA_KEYS__ = [];
    window.addEventListener('keydown', (ev) => {
      if (!ev.defaultPrevented) {
        const mods = [ev.ctrlKey ? 'ctrl' : '', ev.metaKey ? 'meta' : '', ev.shiftKey ? 'shift' : ''].filter(Boolean).join('+');
        window.__ARENA_KEYS__.push((mods ? mods + '+' : '') + ev.key);
        const lower = String(ev.key || '').toLowerCase();
        if (ev.key === 'Delete' || ev.key === 'Backspace' || ((ev.ctrlKey || ev.metaKey) && (lower === 'z' || lower === 'y' || lower === 'd'))) {
          ev.preventDefault();
        }
      }
    }, true);
    function tick() { requestAnimationFrame(tick); }
    tick();
  </script>
</body>
</html>`;

    const settingsHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { margin: 0; padding: 24px; background: #18181b; color: #fafafa; font-family: sans-serif; }
    #settings-title { margin: 0 0 16px; padding: 6px 10px; font-size: 24px; }
    #save-settings { padding: 10px 18px; font-size: 14px; }
  </style>
</head>
<body>
  <main class="settings-panel">
    <h1 id="settings-title">AUDIO SETTINGS</h1>
    <button id="save-settings" type="button">APPLY</button>
  </main>
</body>
</html>`;

    const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-live-next-game-hud-data-'));
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-live-next-game-hud-chrome-'));
    const [nextPort, cdpPort] = await Promise.all([getFreePort(), getFreePort()]);

    const seeded = makeBaseProject({
      id: 'proj-live-multi-screen-game',
      slug: 'starfighter-live-multi-screen',
      name: 'Starfighter Multi-Screen Live E2E',
      activeStage: 'prototype',
      activeScreenFilePath: 'arena.html',
      files: {
        'arena.html': arenaHtml,
        'settings.html': settingsHtml,
      },
      productGraph: {
        brief: '桌面游戏 Arena + Settings 双屏验证',
        activeTensionId: '',
        tensionCards: [],
        genuiSurfaces: [],
        designSystemSlug: 'linear',
        wireframeTemplateSlug: 'wireframe-sketch',
        prototypeTemplateSlug: 'web-prototype',
        tweaks: { densityScale: 1, fontMood: 'design-system', darkMode: true },
        wireframeConfig: { device: 'desktop', layout: 'flow' },
        prototypeConfig: {
          architecture: 'multi-file',
          entryFilePath: 'arena.html',
          allowExternalAssets: true,
        },
        screens: [
          {
            id: 'scr-arena',
            code: '01',
            title: 'Arena',
            route: '/arena',
            filePath: 'arena.html',
            purpose: 'Playable canvas arena',
          },
          {
            id: 'scr-settings',
            code: '02',
            title: 'Settings',
            route: '/settings',
            filePath: 'settings.html',
            purpose: 'Audio settings',
          },
        ],
      },
    });
    await fs.writeFile(
      path.join(tmpDataDir, 'projects.json'),
      JSON.stringify({ projects: [seeded] }, null, 2),
      'utf8'
    );

    const nextProc = spawn(
      process.execPath,
      ['server.mjs', '--prod', '--port', String(nextPort)],
      {
        cwd: path.join(ROOT, 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpDataDir,
          HIDESIGN_AUTH_MODE: 'none',
        },
        stdio: 'ignore',
      }
    );

    let chromeProc: ReturnType<typeof spawn> | null = null;
    try {
      let serverReady = false;
      for (let i = 0; i < 80; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            serverReady = true;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.ok(serverReady, 'Next.js production server failed to become ready');

      chromeProc = spawn(
        chromeBin,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          '--window-size=1440,920',
          ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
          `--remote-debugging-port=${cdpPort}`,
          `--user-data-dir=${profileDir}`,
          `http://127.0.0.1:${nextPort}/p/${encodeURIComponent(seeded.id)}?stage=prototype`,
        ],
        { stdio: 'ignore' }
      );

      let wsUrl = '';
      for (let i = 0; i < 60; i += 1) {
        try {
          const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const page = list.find((it) => it.type === 'page' && it.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(wsUrl, 'Failed to connect to Headless Chrome page target');

      const ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', (e) => reject(e), { once: true });
      });

      let nextId = 1;
      const sendCdp = <T = unknown>(
        method: string,
        params: Record<string, unknown> = {}
      ): Promise<T> => {
        const id = nextId++;
        return new Promise<T>((resolve, reject) => {
          const onMsg = (ev: MessageEvent) => {
            const msg = JSON.parse(String(ev.data)) as {
              id?: number;
              error?: { message?: string };
              result?: T;
            };
            if (msg.id !== id) return;
            ws.removeEventListener('message', onMsg);
            if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else resolve(msg.result as T);
          };
          ws.addEventListener('message', onMsg);
          ws.send(JSON.stringify({ id, method, params }));
        });
      };

      try {
        await sendCdp('Emulation.setDeviceMetricsOverride', {
          width: 1440,
          height: 920,
          deviceScaleFactor: 1,
          mobile: false,
        });

        const evalHost = async <T>(expression: string): Promise<T> => {
          const res = await sendCdp<{ result?: { value?: T }; exceptionDetails?: unknown }>(
            'Runtime.evaluate',
            { expression, returnByValue: true, awaitPromise: true }
          );
          if (res?.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails));
          return res?.result?.value as T;
        };

        const waitForHost = async (label: string, predicateExpr: string) => {
          for (let i = 0; i < 100; i += 1) {
            try {
              const ok = await evalHost<boolean>(`Boolean(${predicateExpr})`);
              if (ok) return;
            } catch {
              // ignore transient navigation
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          throw new Error(`Timed out waiting for host condition: ${label}`);
        };

        const evalInIframeMatching = async <T>(
          predicateExpr: string,
          evalExpr: string,
          label: string
        ): Promise<{ wsUrl: string; value: T }> => {
          for (let attempt = 0; attempt < 60; attempt += 1) {
            const list = (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) =>
              r.json()
            )) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
            const iframes = list.filter(
              (it) => it.type === 'iframe' && it.url === 'about:srcdoc' && it.webSocketDebuggerUrl
            );
            for (const f of [...iframes].reverse()) {
              const iws = new WebSocket(f.webSocketDebuggerUrl!);
              try {
                await new Promise<void>((resolve, reject) => {
                  iws.addEventListener('open', () => resolve(), { once: true });
                  iws.addEventListener('error', (e) => reject(e), { once: true });
                });
                const evalInFrame = <R>(id: number, expr: string) =>
                  new Promise<R>((resolve, reject) => {
                    const onMsg = (ev: MessageEvent) => {
                      const msg = JSON.parse(String(ev.data)) as {
                        id?: number;
                        error?: { message?: string };
                        result?: { result?: { value?: R }; exceptionDetails?: unknown };
                      };
                      if (msg.id !== id) return;
                      iws.removeEventListener('message', onMsg);
                      if (msg.error) reject(new Error(msg.error.message));
                      else if (msg.result?.exceptionDetails) reject(new Error('frame eval err'));
                      else resolve(msg.result?.result?.value as R);
                    };
                    iws.addEventListener('message', onMsg);
                    iws.send(
                      JSON.stringify({
                        id,
                        method: 'Runtime.evaluate',
                        params: { expression: expr, returnByValue: true, awaitPromise: true },
                      })
                    );
                  });
                const matched = await evalInFrame<boolean>(
                  1,
                  `Boolean((document.body?.getBoundingClientRect().width || 0) > 100 && (${predicateExpr}))`
                );
                if (matched) {
                  const value = await evalInFrame<T>(2, evalExpr);
                  return { wsUrl: f.webSocketDebuggerUrl!, value };
                }
              } catch {
                // try next target
              } finally {
                iws.close();
              }
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          throw new Error(`Timed out locating visible OOPIF for: ${label}`);
        };

        const clickFrameTarget = async (frameWsUrl: string, x: number, y: number) => {
          await evalHost(`(() => {
            const frames = [...document.querySelectorAll('iframe')].filter((el) => {
              const r = el.getBoundingClientRect();
              return getComputedStyle(el).display !== 'none' && r.width > 100 && r.height > 100;
            });
            frames[frames.length - 1]?.focus();
          })()`);
          const iws = new WebSocket(frameWsUrl);
          await new Promise<void>((resolve, reject) => {
            iws.addEventListener('open', () => resolve(), { once: true });
            iws.addEventListener('error', (e) => reject(e), { once: true });
          });
          const sendInput = (id: number, params: Record<string, unknown>) =>
            new Promise<void>((resolve, reject) => {
              const onMsg = (ev: MessageEvent) => {
                const msg = JSON.parse(String(ev.data)) as { id?: number; error?: { message?: string } };
                if (msg.id !== id) return;
                iws.removeEventListener('message', onMsg);
                if (msg.error) reject(new Error(msg.error.message));
                else resolve();
              };
              iws.addEventListener('message', onMsg);
              iws.send(JSON.stringify({ id, method: 'Input.dispatchMouseEvent', params }));
            });
          try {
            await sendInput(1, {
              type: 'mousePressed',
              x: Math.round(x),
              y: Math.round(y),
              button: 'left',
              buttons: 1,
              clickCount: 1,
            });
            await sendInput(2, {
              type: 'mouseReleased',
              x: Math.round(x),
              y: Math.round(y),
              button: 'left',
              buttons: 0,
              clickCount: 1,
            });
          } finally {
            iws.close();
          }
          await new Promise((r) => setTimeout(r, 140));
        };

        const pressKey = async (opts: {
          key: string;
          code: string;
          vk: number;
          ctrl?: boolean;
        }) => {
          const modifiers = opts.ctrl ? 2 : 0;
          await sendCdp('Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            key: opts.key,
            code: opts.code,
            windowsVirtualKeyCode: opts.vk,
            nativeVirtualKeyCode: opts.vk,
            modifiers,
          });
          await sendCdp('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: opts.key,
            code: opts.code,
            windowsVirtualKeyCode: opts.vk,
            nativeVirtualKeyCode: opts.vk,
            modifiers,
          });
          await new Promise((r) => setTimeout(r, 180));
        };

        // 1. Wait for hydrated ProjectRightWorkspace Stage 3 toolbar & enable Direct Edit ("直改")
        await waitForHost(
          'Stage 3 Direct Edit button hydrated',
          `Boolean(window.__odEarlyHydrated) && Boolean(document.querySelector('button[title="可视化直改"], button[title="Visual Direct Edit"]'))`
        );
        await waitForHost(
          'Direct Edit enabled',
          `(() => {
            const btn = document.querySelector('button[title="可视化直改"], button[title="Visual Direct Edit"]');
            if (!btn) return false;
            if (btn.getAttribute('aria-pressed') === 'true') return true;
            btn.click();
            return btn.getAttribute('aria-pressed') === 'true';
          })()`
        );

        const queryArena = () =>
          evalInIframeMatching<{
            h1: { x: number; y: number } | null;
            btn: { x: number; y: number } | null;
            canvas: { x: number; y: number } | null;
            counts: { h1: number; buttons: number; canvas: number };
            selectedIds: string[];
            gameKeys: string[];
          }>(
            `Boolean(document.getElementById('arena')) && document.documentElement.hasAttribute('data-od-edit-mode')`,
            `(() => {
              const pt = (el) => {
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
              };
              return {
                h1: pt(document.querySelector('h1')),
                btn: pt(document.querySelector('button.hud-btn')),
                canvas: pt(document.getElementById('arena')),
                counts: {
                  h1: document.querySelectorAll('h1').length,
                  buttons: document.querySelectorAll('button.hud-btn').length,
                  canvas: document.querySelectorAll('canvas#arena').length,
                },
                selectedIds: [...document.querySelectorAll('[data-od-edit-selected]')].map((n) => n.getAttribute('data-od-id') || ''),
                gameKeys: Array.from(window.__ARENA_KEYS__ || []),
              };
            })()`,
            'arena.html in Direct Edit mode'
          );

        // 2. On arena.html: duplicate HUD <button> via Ctrl+D, then click <canvas> and verify Ctrl+Z & Delete stay with game
        let arena = await queryArena();
        await clickFrameTarget(arena.wsUrl, arena.value.btn!.x, arena.value.btn!.y);
        await pressKey({ key: 'd', code: 'KeyD', vk: 68, ctrl: true });
        await waitForHost('ManualEditPanel opened or clone committed', 'true');
        arena = await queryArena();
        assert.equal(arena.value.counts.buttons, 2, 'Live React workspace: Ctrl+D on HUD <button> must clone it');

        await evalInIframeMatching(
          `Boolean(document.getElementById('arena'))`,
          `window.__ARENA_KEYS__.length = 0`,
          'clear arena keys'
        );
        await clickFrameTarget(arena.wsUrl, arena.value.canvas!.x, arena.value.canvas!.y);
        await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
        await pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
        arena = await queryArena();
        assert.equal(arena.value.counts.buttons, 2, 'Live React workspace: Ctrl+Z on <canvas> must NOT undo HUD button clone');
        assert.equal(arena.value.counts.canvas, 1, 'Live React workspace: Delete on <canvas> must NOT remove <canvas>');
        assert.deepEqual(arena.value.gameKeys, ['ctrl+z', 'Delete']);

        // Focus host stage outside iframe while <canvas> is selected -> Delete, Ctrl+D, Ctrl+Z must all be suppressed
        await evalHost(`document.querySelector('[data-prototype-stage="true"]')?.focus()`);
        await pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
        await pressKey({ key: 'd', code: 'KeyD', vk: 68, ctrl: true });
        await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
        arena = await queryArena();
        assert.equal(arena.value.counts.canvas, 1);
        assert.equal(arena.value.counts.buttons, 2);

        // 3. Switch from arena.html (<canvas> selected!) -> settings.html in warm multi-screen pool
        await evalHost(`document.querySelector('button[title*="(settings.html)"]').click()`);
        const querySettings = () =>
          evalInIframeMatching<{
            h1: { x: number; y: number } | null;
            h1Count: number;
            selectedCount: number;
          }>(
            `Boolean(document.querySelector('.settings-panel')) && document.documentElement.hasAttribute('data-od-edit-mode')`,
            `(() => {
              const h1 = document.querySelector('h1');
              const r = h1 ? h1.getBoundingClientRect() : null;
              return {
                h1: r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null,
                h1Count: document.querySelectorAll('h1').length,
                selectedCount: document.querySelectorAll('[data-od-edit-selected]').length,
              };
            })()`,
            'settings.html in Direct Edit mode'
          );
        let settings = await querySettings();
        assert.equal(
          settings.value.selectedCount,
          0,
          'Switching from arena.html (<canvas> selected) to settings.html must NOT cross-select an overlapping data-od-id in settings.html'
        );
        await clickFrameTarget(settings.wsUrl, settings.value.h1!.x, settings.value.h1!.y);
        await pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
        settings = await querySettings();
        assert.equal(settings.value.h1Count, 0, 'Delete on settings.html <h1> must work cleanly');
        await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
        await new Promise((r) => setTimeout(r, 350));
        settings = await querySettings();
        assert.equal(settings.value.h1Count, 1, 'Ctrl+Z on settings.html must restore <h1>');

        // 4. Switch BACK to warm arena.html -> click HUD <h1> -> Delete -> immediate Ctrl+Z Undo!
        await evalHost(`document.querySelector('button[title*="(arena.html)"]').click()`);
        arena = await queryArena();
        assert.equal(
          arena.value.selectedIds.length,
          0,
          'Switching back to warm arena.html must have no leaked selection from settings.html'
        );
        await clickFrameTarget(arena.wsUrl, arena.value.h1!.x, arena.value.h1!.y);
        await pressKey({ key: 'Delete', code: 'Delete', vk: 46 });
        arena = await queryArena();
        assert.equal(arena.value.counts.h1, 0, 'Live React workspace: Delete on arena.html HUD <h1> must remove it');
        await pressKey({ key: 'z', code: 'KeyZ', vk: 90, ctrl: true });
        await new Promise((r) => setTimeout(r, 400));
        arena = await queryArena();
        assert.equal(arena.value.counts.h1, 1, 'Live React workspace: immediate Ctrl+Z after deleting arena.html HUD <h1> must restore it');
      } finally {
        ws.close();
      }
    } finally {
      if (chromeProc) chromeProc.kill('SIGKILL');
      nextProc.kill('SIGKILL');
      await flushPendingProjectStoreWrites(tmpDataDir).catch(() => undefined);
      await fs.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
);
