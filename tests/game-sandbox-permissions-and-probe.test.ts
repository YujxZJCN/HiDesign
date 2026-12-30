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
