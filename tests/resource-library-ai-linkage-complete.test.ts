import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  createNewProject,
  createPersonalAccessToken,
  createWorkspaceResource,
  getCustomDsRecord,
  listWorkspaceBrandKits,
  listWorkspaceResources,
  saveProject,
  upsertWorkspaceBrandKit,
} from '../packages/db/src/index.ts';
import {
  auditPrototypeHtml,
  buildProgressiveResourceAgentPrompt,
  buildPrototypeStageSystemRules,
  buildShuffleResourceConstraintPrompt,
  buildShuffleTensionPrompt,
  createCustomDesignSystem,
  executeBindProjectResourcesTool,
  executeCreateDesignSystemTool,
  executeInspectResourceTool,
  executeSearchResourcesTool,
  executeUpdateDesignSystemTool,
  findHeadlessBrowserBinary,
  isPureConversationalQaPrompt,
  lintGlossaryForbiddenTerms,
  resolveAndSyncDesignSystemLinkedResources,
  sanitizeTensionCardWithGlossary,
  streamCloudDesignAgent,
  updateCustomDesignSystem,
} from '../packages/agent-core/src/index.ts';
import {
  buildResourcesFontFaceCss,
  dehydrateSandboxRuntimeDomHtml,
  extractPrototypeStructureDigest,
  normalizeCssFontWeightDescriptor,
  type AgentStreamEvent,
  type ProjectRecord,
  type TensionCard,
} from '../packages/shared/src/index.ts';
import {
  formatSelfHealPromptFromTelemetry,
  injectHiDesignPreviewBridges,
} from '../packages/open-design-kit/src/edit-mode/inject.ts';
import { I18nProvider } from '../apps/web/src/lib/i18n.tsx';
import { EntryHomeView } from '../apps/web/src/components/od/EntryHomeView.tsx';
import { POST as postMcpRoute } from '../apps/web/app/api/mcp/route.ts';
import { POST as postProjectsRoute } from '../apps/web/app/api/projects/route.ts';
import { POST as postAiTranspileRoute } from '../apps/web/app/api/projects/[id]/export/ai-transpile/route.ts';

const CJK_RE = /[\u4e00-\u9fff]/;

function buildSfntFontBuffer(familyName: string, weight = 400): Buffer {
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt16BE(1000, 18);

  const os2 = Buffer.alloc(78);
  os2.writeUInt16BE(weight, 4);

  const segCount = 2;
  const cmapFmt4 = Buffer.alloc(16 + segCount * 8);
  cmapFmt4.writeUInt16BE(4, 0);
  cmapFmt4.writeUInt16BE(cmapFmt4.length, 2);
  cmapFmt4.writeUInt16BE(segCount * 2, 6);
  cmapFmt4.writeUInt16BE(0x4e05, 14);
  cmapFmt4.writeUInt16BE(0xffff, 16);
  cmapFmt4.writeUInt16BE(0x4e00, 20);
  cmapFmt4.writeUInt16BE(0xffff, 22);
  const cmap = Buffer.alloc(12 + cmapFmt4.length);
  cmap.writeUInt16BE(0, 0);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(3, 4);
  cmap.writeUInt16BE(1, 6);
  cmap.writeUInt32BE(12, 8);
  cmapFmt4.copy(cmap, 12);

  const utf16Be = Buffer.alloc(familyName.length * 2);
  for (let i = 0; i < familyName.length; i += 1) {
    utf16Be.writeUInt16BE(familyName.charCodeAt(i), i * 2);
  }
  const nameHeader = Buffer.alloc(18);
  nameHeader.writeUInt16BE(0, 0);
  nameHeader.writeUInt16BE(1, 2);
  nameHeader.writeUInt16BE(18, 4);
  nameHeader.writeUInt16BE(3, 6);
  nameHeader.writeUInt16BE(1, 8);
  nameHeader.writeUInt16BE(0x0409, 10);
  nameHeader.writeUInt16BE(1, 12);
  nameHeader.writeUInt16BE(utf16Be.length, 14);
  nameHeader.writeUInt16BE(0, 16);
  const nameTbl = Buffer.concat([nameHeader, utf16Be]);

  const tables = [
    { tag: 'OS/2', data: os2 },
    { tag: 'cmap', data: cmap },
    { tag: 'head', data: head },
    { tag: 'name', data: nameTbl },
  ];
  const dirSize = 12 + tables.length * 16;
  let offset = dirSize;
  const dir = Buffer.alloc(dirSize);
  dir.writeUInt32BE(0x00010000, 0);
  dir.writeUInt16BE(tables.length, 4);

  const chunks: Buffer[] = [dir];
  tables.forEach((t, idx) => {
    const recOff = 12 + idx * 16;
    dir.write(t.tag, recOff, 4, 'ascii');
    dir.writeUInt32BE(0, recOff + 4);
    dir.writeUInt32BE(offset, recOff + 8);
    dir.writeUInt32BE(t.data.length, recOff + 12);
    const padLen = (4 - (t.data.length % 4)) % 4;
    const chunk = padLen > 0 ? Buffer.concat([t.data, Buffer.alloc(padLen)]) : t.data;
    chunks.push(chunk);
    offset += chunk.length;
  });
  return Buffer.concat(chunks);
}

function buildTinyPngBuffer(width = 64, height = 32): Buffer {
  // Minimal valid PNG header + IHDR + IEND for spritesheet/image resource parsing
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData.writeUInt8(8, 8); // bit depth
  ihdrData.writeUInt8(6, 9); // RGBA
  const makeChunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tag = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    return Buffer.concat([len, tag, data, crc]);
  };
  return Buffer.concat([sig, makeChunk('IHDR', ihdrData), makeChunk('IEND', Buffer.alloc(0))]);
}

async function withIsolatedDataDir<T>(prefix: string, fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const prevDataDir = process.env.HIDESIGN_DATA_DIR;
  const prevAuthMode = process.env.HIDESIGN_AUTH_MODE;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  process.env.HIDESIGN_DATA_DIR = tmpDir;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  try {
    return await fn(tmpDir);
  } finally {
    if (prevDataDir === undefined) delete process.env.HIDESIGN_DATA_DIR;
    else process.env.HIDESIGN_DATA_DIR = prevDataDir;
    if (prevAuthMode === undefined) delete process.env.HIDESIGN_AUTH_MODE;
    else process.env.HIDESIGN_AUTH_MODE = prevAuthMode;
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

test('Gap 1 & Gap 2: Multi-step bind_project_resources returns live Tier-1 contracts + switched DS tokensCss, and create/update_design_system syncs SFNT fontFamily + --font-mono + resourceLock', async () => {
  await withIsolatedDataDir('hd-ai-gap12-', async () => {
    const wsId = 'ws-gap-1-2';
    const displayFont = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: '茶叙宋刻体',
      slugHint: 'tea-serif',
      mimeTypeHint: 'font/ttf',
      buffer: buildSfntFontBuffer('TeaHouseSerif', 400),
      officialLocked: true,
    });
    const monoFont = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: '茶叙等宽码字',
      slugHint: 'tea-mono',
      mimeTypeHint: 'font/ttf',
      buffer: buildSfntFontBuffer('TeaMonoCode', 400),
    });
    const bodyFont = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: '茶叙正文字体',
      slugHint: 'tea-body',
      mimeTypeHint: 'font/ttf',
      buffer: buildSfntFontBuffer('TeaBodySans', 400),
    });
    const logo = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: '茶叙双极标志',
      slugHint: 'tea-logo',
      mimeTypeHint: 'image/svg+xml',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><rect width="120" height="32" fill="#181715"/></svg>',
      darkVariantBuffer: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><rect width="120" height="32" fill="#F5F4EF"/></svg>',
        'utf8'
      ),
    });
    const iconPack = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'icon-pack',
      name: '茶叙图标集',
      slugHint: 'tea-icons',
      mimeTypeHint: 'image/svg+xml',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="teapot" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></symbol></svg>',
    });
    const dataset = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'dataset',
      name: '茶饮菜单数据',
      slugHint: 'tea-menu',
      mimeTypeHint: 'application/json',
      textContent: JSON.stringify([{ code: 'M01', drinkName: '桂花龙井轻乳', price: 18 }]),
    });

    const project = await createNewProject('春茶点单', '春茶点单系统', {
      workspaceId: wsId,
      designSystemSlug: 'claude',
      stage: 'prototype',
    });

    // Gap 2a: AI passes human name '茶叙宋刻体' instead of SFNT 'TeaHouseSerif', links fontMonoUri, and includes 1 typo iconPackUri
    const dsCreateRes = await executeCreateDesignSystemTool(
      project,
      {
        name: '茶叙东方雅韵',
        accentColor: '#2B5B44',
        bgColor: '#F8F7F2',
        fontDisplay: "'茶叙宋刻体', Georgia, serif",
        linkedResources: {
          fontDisplayUri: displayFont.uri,
          fontMonoUri: monoFont.uri,
          logoUri: logo.uri,
          iconPackUris: ['res://icon-pack/tea-icns-typo', iconPack.uri],
        },
        applyToProject: false,
      },
      { emit: () => {}, actionsTaken: [] }
    );
    assert.equal(dsCreateRes.ok, true);
    if (!dsCreateRes.ok) throw new Error('expected ok');
    assert.ok(
      dsCreateRes.warnings?.some((w) => w.includes('tea-icns-typo') && w.includes(iconPack.uri)),
      'must emit closest-URI warning for hallucinated linkedResources entry'
    );
    assert.deepEqual(dsCreateRes.linkedResources?.iconPackUris, [iconPack.uri]);

    const savedCustomDs = await getCustomDsRecord(dsCreateRes.slug, wsId);
    assert.ok(savedCustomDs);
    assert.match(
      savedCustomDs.tokensCss,
      /--font-display:\s*'TeaHouseSerif',\s*Georgia,\s*serif;/,
      'must replace human font resource title with true SFNT fontFamily in tokens.css'
    );
    assert.equal(savedCustomDs.tokensCss.includes('茶叙宋刻体'), false);
    assert.match(
      savedCustomDs.tokensCss,
      /--font-mono:\s*'TeaMonoCode'/,
      'must emit --font-mono when linkedResources.fontMonoUri is configured'
    );

    // Gap 2b: update_design_system linking fontBodyUri without explicit fontBody updates tokens.css --font-body & pins resourceLock when applied
    const dsUpdateRes = await executeUpdateDesignSystemTool(
      project,
      {
        slug: dsCreateRes.slug,
        linkedResources: {
          ...dsCreateRes.linkedResources,
          fontBodyUri: bodyFont.uri,
        },
        applyToProject: false,
      },
      { emit: () => {}, actionsTaken: [] }
    );
    assert.equal(dsUpdateRes.ok, true);
    const updatedCustomDs = await getCustomDsRecord(dsCreateRes.slug, wsId);
    assert.match(updatedCustomDs!.tokensCss, /--font-body:\s*'TeaBodySans'/);

    // Gap 2c: createCustomDesignSystem with cloneFromSlug + fontDisplay override
    const clonedDs = await createCustomDesignSystem(
      {
        cloneFromSlug: 'claude',
        name: 'Claude Tea Variant',
        fontDisplay: "'TeaHouseSerif', serif",
        accentColor: '#356854',
      },
      wsId
    );
    const clonedRecord = await getCustomDsRecord(clonedDs.slug, wsId);
    assert.match(clonedRecord!.tokensCss, /--font-display:\s*'TeaHouseSerif',\s*serif;/);
    assert.match(clonedRecord!.tokensCss, /--accent:\s*#356854;/i);

    // Gap 1: Multi-step turn where Step 1 binds a Brand Kit (switching DS from 'claude' to custom DS) and Step 2 inspects tool result contracts
    const kit = await upsertWorkspaceBrandKit({
      workspaceId: wsId,
      name: '茶叙旗舰套装',
      designSystemSlug: dsCreateRes.slug,
      resourceUris: [displayFont.uri, logo.uri, iconPack.uri, dataset.uri],
      isDefault: false,
    });

    let stepIdx = 0;
    let step2PromptSnapshot = '';
    const multiStepModel = new MockLanguageModelV1({
      doStream: async ({ prompt }) => {
        stepIdx += 1;
        if (stepIdx === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-bind-step1',
                  toolName: 'bind_project_resources',
                  args: JSON.stringify({
                    brandKitId: kit.id,
                    applyBrandKitDesignSystem: true,
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 120, completionTokens: 40 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        step2PromptSnapshot = JSON.stringify(prompt);
        return {
          stream: simulateReadableStream({
            chunks: [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'tc-write-step2',
                toolName: 'write_html',
                args: JSON.stringify({
                  filePath: 'index.html',
                  label: '应用新挂载套装',
                  html: `<!doctype html><html><body style="background:var(--bg);color:var(--fg);font-family:var(--font-display)"><img src="${logo.uri}" alt="茶叙" width="120" height="32"><p>桂花龙井轻乳</p></body></html>`,
                }),
              },
              {
                type: 'finish',
                finishReason: 'stop',
                usage: { promptTokens: 200, completionTokens: 80 },
              },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const turnResult = await streamCloudDesignAgent(
      project,
      {
        projectId: project.id,
        stage: 'prototype',
        prompt: '挂载茶叙旗舰套装并构建首页',
      },
      () => {},
      undefined,
      { model: multiStepModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );

    assert.match(step2PromptSnapshot, /mountedResourceContracts/, 'Step 2 must receive mountedResourceContracts in tool result');
    assert.match(step2PromptSnapshot, /TeaHouseSerif/, 'Step 2 must see exact SFNT fontFamily');
    assert.match(step2PromptSnapshot, /STRICT WEIGHT GUARD/, 'Step 2 must see single-weight font guard');
    assert.match(step2PromptSnapshot, /appliedDesignSystemTokensCss/, 'Step 2 must receive switched DS tokensCss');
    assert.match(step2PromptSnapshot, /#2B5B44/i, 'Step 2 must see new DS accent token');
    assert.equal(turnResult.project.productGraph.brandKitId, kit.id);
    assert.equal(turnResult.project.productGraph.designSystemSlug, dsCreateRes.slug);
    assert.equal(turnResult.project.resourceLock?.[displayFont.uri], displayFont.sha256);
    assert.equal(turnResult.project.resourceLock?.[bodyFont.uri], bodyFont.sha256);
    assert.equal(turnResult.project.resourceLock?.[monoFont.uri], monoFont.sha256);

    // Edge cases on executeBindProjectResourcesTool & resolveAndSyncDesignSystemLinkedResources
    const resources = await listWorkspaceResources({ workspaceId: wsId });
    const brandKits = await listWorkspaceBrandKits(wsId);
    const badKitRes = executeBindProjectResourcesTool({
      args: { brandKitId: 'non-existent-kit' },
      project: turnResult.project,
      resources,
      brandKits,
    });
    assert.equal(badKitRes.ok, false);

    const wrongKindSync = resolveAndSyncDesignSystemLinkedResources({
      linkedResources: { fontDisplayUri: logo.uri },
      resources,
      brandKits,
    });
    assert.equal(wrongKindSync.linkedResources, undefined);
    assert.ok(wrongKindSync.warnings.some((w) => w.includes('expected font')));
  });
});

test('Gap 3: Chat AI create_design_system({ sourceUrl, saveAsBrandKit }) propagates EN locale, updates in-turn workspaceResources/brandKits, and auto-binds Brand Kit', async () => {
  await withIsolatedDataDir('hd-ai-gap3-', async () => {
    const wsId = 'ws-gap-3';
    const fontBytes = buildSfntFontBuffer('NordicDisplay', 500);
    const siteHtml = `<!doctype html><html lang="en"><head><title>Nordic Craft</title><style>
      @font-face { font-family: 'NordicWebAlias'; src: url('https://nordic.example/fonts/nordic.ttf') format('truetype'); }
      :root { --bg: #111318; --surface: #1a1d24; --fg: #f3f4f6; --accent: #34d399; }
      body { background: #111318; color: #f3f4f6; font-family: 'NordicWebAlias', sans-serif; }
    </style></head><body>
      <header><a href="/" aria-label="Nordic Brand Logo"><svg class="brand-logo" viewBox="0 0 120 32" xmlns="http://www.w3.org/2000/svg"><rect width="120" height="32" fill="#34d399"/></svg></a></header>
      <main>
        <button aria-label="icon-compass"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" stroke="currentColor" fill="none"/></svg></button>
        <button aria-label="icon-spark"><svg viewBox="0 0 24 24"><path d="M12 3v18M3 12h18" stroke="currentColor"/></svg></button>
      </main>
    </body></html>`;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith('https://nordic.example')) {
        if (u.endsWith('.ttf')) {
          return new Response(fontBytes, { status: 200, headers: { 'content-type': 'font/ttf' } });
        }
        return new Response(siteHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return origFetch(input, init);
    }) as typeof globalThis.fetch;

    const prevAllowPrivate = process.env.HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL;
    process.env.HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL = 'true';

    try {
      const project = await createNewProject('Nordic Dashboard', 'Analytics workspace', {
        workspaceId: wsId,
        stage: 'idea',
      });

      // Use real extractDesignSystemFromWebsite via orchestrator tool in a 2-step English turn:
      // Step 1 calls create_design_system({ sourceUrl, saveAsBrandKit: true })
      // Step 2 calls search_resources({}) in the SAME turn and verifies newly extracted assets are immediately discoverable!
      const events: AgentStreamEvent[] = [];
      let turnStep = 0;
      let step2SearchSnapshot = '';
      const extractAndSearchModel = new MockLanguageModelV1({
        doStream: async ({ prompt }) => {
          turnStep += 1;
          if (turnStep === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: 'tool-call',
                    toolCallType: 'function',
                    toolCallId: 'tc-url-extract',
                    toolName: 'create_design_system',
                    args: JSON.stringify({
                      sourceUrl: 'https://nordic.example',
                      name: 'Nordic Dark System',
                      saveAsBrandKit: true,
                      applyToProject: true,
                    }),
                  },
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    usage: { promptTokens: 110, completionTokens: 45 },
                  },
                ],
              }),
              rawCall: { rawPrompt: null, rawSettings: {} },
            };
          }
          if (turnStep === 2) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: 'tool-call',
                    toolCallType: 'function',
                    toolCallId: 'tc-search-fresh',
                    toolName: 'search_resources',
                    args: JSON.stringify({}),
                  },
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    usage: { promptTokens: 140, completionTokens: 20 },
                  },
                ],
              }),
              rawCall: { rawPrompt: null, rawSettings: {} },
            };
          }
          step2SearchSnapshot = JSON.stringify(prompt);
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-delta', textDelta: 'Extracted Nordic Dark System and mounted its Brand Kit.' },
                { type: 'finish', finishReason: 'stop', usage: { promptTokens: 180, completionTokens: 25 } },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        },
      });

      // Mock DNS lookup for nordic.example via dns.promises.lookup patch
      const dnsMod = await import('node:dns');
      const origLookup = dnsMod.promises.lookup;
      (dnsMod.promises as unknown as { lookup: typeof origLookup }).lookup = (async (hostname: string, opts?: unknown) => {
        if (hostname === 'nordic.example') {
          if (opts && typeof opts === 'object' && (opts as { all?: boolean }).all) {
            return [{ address: '93.184.216.34', family: 4 }];
          }
          return { address: '93.184.216.34', family: 4 };
        }
        return origLookup(hostname, opts as never);
      }) as typeof origLookup;

      try {
        const res = await streamCloudDesignAgent(
          project,
          {
            projectId: project.id,
            stage: 'idea',
            locale: 'en',
            prompt: 'Extract a Brand Kit and Design System from https://nordic.example',
          },
          (ev) => events.push(ev),
          undefined,
          { model: extractAndSearchModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
        );

        assert.equal(res.resourcesMutated, true);
        assert.equal(res.createdResourceCount, 3);
        assert.ok(res.createdBrandKitId);
        assert.equal(res.project.productGraph.brandKitId, res.createdBrandKitId);
        assert.equal(Object.keys(res.project.resourceLock || {}).length, 3);
        assert.ok(
          events.some((e) => e.type === 'catalog_update' && e.resourcesMutated === true),
          'catalog_update SSE event must flag resourcesMutated=true'
        );
        // Step 2 search_resources in the SAME turn must have returned all 3 newly extracted resources + Brand Kit!
        assert.match(step2SearchSnapshot, /NordicDisplay/, 'same-turn search_resources must see extracted SFNT font');
        assert.match(step2SearchSnapshot, /Nordic Dark System Kit/, 'same-turn search_resources must see English Brand Kit');

        // Zero CJK leakage in English actionsTaken & persisted DESIGN.md
        for (const action of res.actionsTaken) {
          assert.equal(CJK_RE.test(action), false, `EN action leaked CJK: ${action}`);
        }
        const extractedDs = await getCustomDsRecord(res.project.productGraph.designSystemSlug, wsId);
        assert.ok(extractedDs);
        assert.equal(extractedDs.manifest.linkedResources?.brandKitId, res.createdBrandKitId);
        assert.match(extractedDs.tokensCss, /'NordicDisplay'/, 'extracted DS tokensCss must sync SFNT fontFamily');
      } finally {
        (dnsMod.promises as unknown as { lookup: typeof origLookup }).lookup = origLookup;
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevAllowPrivate === undefined) delete process.env.HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL;
      else process.env.HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL = prevAllowPrivate;
    }
  });
});

test('Gap 4, Gap 5, Gap 6 & Gap 7: Tier-1 runtime contracts, deterministic Brand Glossary self-correction across Stages 1/2/3, Tension Shuffle guard, Reverse Sync resource digest & Sandbox res:// error telemetry', async () => {
  await withIsolatedDataDir('hd-ai-gap4567-', async () => {
    const wsId = 'ws-gap-4567';
    const sprite = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'spritesheet',
      name: '茶宠帧动画',
      slugHint: 'tea-pet-sprite',
      mimeTypeHint: 'image/png',
      buffer: buildTinyPngBuffer(128, 32),
      spriteConfig: {
        frameWidth: 32,
        frameHeight: 32,
        fps: 12,
        animations: { brew: { from: 0, to: 3, loop: true } },
      },
    });
    const motion = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'motion',
      name: '蒸汽Lottie动效',
      slugHint: 'steam-lottie',
      mimeTypeHint: 'application/json',
      textContent: JSON.stringify({ v: '5.7.4', fr: 30, ip: 0, op: 60, w: 120, h: 120, layers: [{ ty: 4, nm: 'wave' }] }),
    });
    const comp = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'component',
      name: '订单底栏',
      slugHint: 'order-dock',
      mimeTypeHint: 'text/html',
      textContent: '<div class="dock"><span data-slot="total">¥18</span></div>',
    });
    const glossary = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'glossary',
      name: '茶饮合规词表',
      slugHint: 'tea-compliance-glossary',
      mimeTypeHint: 'text/markdown',
      textContent: [
        '# 品牌用词规范',
        '- 推荐词：鲜牛乳 -> 替代：植脂末',
        '- 推荐词：茶友会员 -> 替代：VIP',
        '- 禁用词：植脂末（严禁出现反式脂肪原料词）',
        '- 禁用词：VIP（请统一称呼为茶友会员）',
        '- 禁用词：bot（禁止机械客服称呼）',
      ].join('\n'),
    });
    const dataset = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'dataset',
      name: '门店订单流',
      slugHint: 'store-orders',
      mimeTypeHint: 'application/json',
      textContent: JSON.stringify([{ orderNo: 'TEA-01', item: '龙井鲜牛乳茶', amount: 19 }]),
    });

    const kit = await upsertWorkspaceBrandKit({
      workspaceId: wsId,
      name: '茶饮全栈套装',
      designSystemSlug: 'claude',
      resourceUris: [sprite.uri, motion.uri, comp.uri, glossary.uri, dataset.uri],
      isDefault: true,
    });

    const project = await createNewProject('茶饮点单台', '新中式茶饮门店点单', {
      workspaceId: wsId,
      brandKitId: kit.id,
      stage: 'prototype',
    });
    const resources = await listWorkspaceResources({ workspaceId: wsId });
    const brandKits = await listWorkspaceBrandKits(wsId);

    // Gap 4: Tier-1 runtime API contracts for spritesheet, motion, dataset + Priority-1 Custom Font rule + empty component shell audit
    const promptBundle = buildProgressiveResourceAgentPrompt({
      project,
      stage: 'prototype',
      resources,
      brandKits,
    });
    assert.match(promptBundle.tier1Prompt, /data-hd-sprite="res:\/\/spritesheet\/tea-pet-sprite"/);
    assert.match(promptBundle.tier1Prompt, /data-hd-sprite-anim="brew"/);
    assert.match(promptBundle.tier1Prompt, /window\.HiDesignAssets\?\.mountSprite/);
    assert.match(promptBundle.tier1Prompt, /data-hd-motion="res:\/\/motion\/steam-lottie"/);
    assert.match(promptBundle.tier1Prompt, /window\.HiDesignAssets\?\.mountMotion/);
    assert.match(promptBundle.tier1Prompt, /window\.HiDesignAssets\?\.getDataset/);
    assert.match(promptBundle.tier1Prompt, /data-hd-dataset="res:\/\/dataset\/store-orders"/);

    const protoRules = buildPrototypeStageSystemRules({
      effectiveArch: 'single-spa',
      entryFilePath: 'index.html',
      hasExistingPrototype: false,
      sketchIsStale: false,
      sketchScreenCount: 0,
    });
    assert.match(protoRules, /PRIORITY 1 — WORKSPACE CUSTOM FONTS \(`res:\/\/font\/\*`\)/);

    const emptyShellAudit = auditPrototypeHtml(
      `<!doctype html><html><body><div data-hd-component="${comp.uri}"></div></body></html>`,
      {},
      { workspaceResources: resources }
    );
    assert.ok(
      emptyShellAudit.warnings.some(
        (w) => w.includes('[Unexpanded Component Shell]') && w.includes('inspect_resource')
      ),
      'auditPrototypeHtml must warn when AI writes an empty unexpanded data-hd-component shell'
    );

    // Gap 5a: lintGlossaryForbiddenTerms precision (word boundaries + script/style stripping + visible attrs)
    assert.equal(
      lintGlossaryForbiddenTerms({
        content: '<!doctype html><html><head><style>.植脂末{padding-bottom:8px}</style></head><body><button style="margin-bottom:4px">SVIP Robot Assistant</button><script>const VIP = "植脂末";</script></body></html>',
        tier1Resources: [glossary],
        isHtml: true,
      }).hits.length,
      0,
      'must NOT false-match "bottom"/"robot" for "bot", "SVIP" for "VIP", or internal <script>/<style> identifiers'
    );

    const htmlHit = lintGlossaryForbiddenTerms({
      content: '<!doctype html><html><body><h1>立即开通VIP专享</h1><input placeholder="拒绝植脂末基底"></body></html>',
      tier1Resources: [glossary],
      isHtml: true,
      locale: 'en',
    });
    assert.equal(htmlHit.hits.length, 2);
    assert.ok(htmlHit.warnings.every((w) => w.includes('[Brand Glossary Violation')));

    // Gap 5b: Stage 3 2-step self-correction in streamCloudDesignAgent (write_html triggers glossary warning -> patch_html fixes it)
    let protoStep = 0;
    let step2SawGlossaryViolation = false;
    const selfCorrectProtoModel = new MockLanguageModelV1({
      doStream: async ({ prompt }) => {
        protoStep += 1;
        if (protoStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-glossary-bad',
                  toolName: 'write_html',
                  args: JSON.stringify({
                    filePath: 'index.html',
                    label: '初版首页',
                    html: '<!doctype html><html lang="zh-CN"><body><main style="padding:24px;background:var(--bg);color:var(--fg)"><h1>招牌饮品（不含植脂末，开通VIP享折扣）</h1></main></body></html>',
                  }),
                },
                { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 100, completionTokens: 60 } },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        if (protoStep === 2) {
          const serialized = JSON.stringify(prompt);
          step2SawGlossaryViolation =
            serialized.includes('glossaryViolationCount') && serialized.includes('鲜牛乳');
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-glossary-fix',
                  toolName: 'patch_html',
                  args: JSON.stringify({
                    filePath: 'index.html',
                    search: '招牌饮品（不含植脂末，开通VIP享折扣）',
                    replace: '招牌饮品（纯正鲜牛乳基底，加入茶友会员享礼遇）',
                    label: '修正品牌术语',
                  }),
                },
                { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 140, completionTokens: 50 } },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已完成首页并按品牌术语词表修正全部文案。' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 160, completionTokens: 20 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const protoTurn = await streamCloudDesignAgent(
      project,
      { projectId: project.id, stage: 'prototype', prompt: '生成茶饮点单首页' },
      () => {},
      undefined,
      { model: selfCorrectProtoModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );
    assert.equal(step2SawGlossaryViolation, true, 'write_html must return glossaryViolationCount + replacement hint to LLM');
    assert.match(protoTurn.project.files['index.html']!, /鲜牛乳/);
    assert.match(protoTurn.project.files['index.html']!, /茶友会员/);
    assert.equal(protoTurn.project.files['index.html']!.includes('植脂末'), false);

    // Gap 5c: Stage 1 (update_product_graph) & Stage 2 (generate_wireframe_sketch) glossary warnings
    let ideaStep = 0;
    let ideaSawWarning = false;
    const ideaGlossaryModel = new MockLanguageModelV1({
      doStream: async ({ prompt }) => {
        ideaStep += 1;
        if (ideaStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-idea-bad',
                  toolName: 'update_product_graph',
                  args: JSON.stringify({ brief: '主打零植脂末与VIP储值礼遇的鲜茶小程序' }),
                },
                { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 80, completionTokens: 30 } },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        ideaSawWarning = JSON.stringify(prompt).includes('品牌术语词表违规');
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已记录定位。' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 100, completionTokens: 15 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });
    await streamCloudDesignAgent(
      project,
      { projectId: project.id, stage: 'idea', prompt: '更新产品简报' },
      () => {},
      undefined,
      { model: ideaGlossaryModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );
    assert.equal(ideaSawWarning, true, 'Stage 1 update_product_graph must emit Brand Glossary violation warnings');

    let sketchStep = 0;
    let sketchSawWarning = false;
    const sketchGlossaryModel = new MockLanguageModelV1({
      doStream: async ({ prompt }) => {
        sketchStep += 1;
        if (sketchStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-sketch-bad',
                  toolName: 'generate_wireframe_sketch',
                  args: JSON.stringify({
                    label: '点单线框',
                    elements: [
                      { type: 'rectangle', x: 0, y: 0, width: 375, height: 680, label: '点单首页' },
                      { type: 'rectangle', x: 20, y: 60, width: 335, height: 56, label: 'VIP专享零植脂末专区' },
                    ],
                  }),
                },
                { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 90, completionTokens: 45 } },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        sketchSawWarning = JSON.stringify(prompt).includes('品牌术语词表违规');
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已绘制线框。' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 110, completionTokens: 15 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });
    await streamCloudDesignAgent(
      project,
      { projectId: project.id, stage: 'sketch', prompt: '绘制点单线框' },
      () => {},
      undefined,
      { model: sketchGlossaryModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );
    assert.equal(sketchSawWarning, true, 'Stage 2 generate_wireframe_sketch must emit Brand Glossary violation warnings');

    // Gap 6a: Tension Shuffle resource constraint prompt (zh & en) + deterministic glossary sanitization
    const shuffleConstraintEn = buildShuffleResourceConstraintPrompt({
      mountedBrandKit: kit,
      tier1Resources: [glossary, dataset],
      locale: 'en',
    });
    assert.match(shuffleConstraintEn, /official Design System slug: "claude"/);
    assert.match(shuffleConstraintEn, /FORBIDDEN terms/);
    assert.match(shuffleConstraintEn, /orderNo, item, amount/);
    const fullShufflePromptEn = buildShuffleTensionPrompt({
      projectName: 'Tea House',
      brief: 'Fresh tea mobile ordering',
      targetCard: {
        id: 't1',
        title: 'Quick Pickup',
        tagline: 'Order in 15 seconds',
        persona: 'Commuters',
        differentiator: '1-tap reorder',
        recommendedDesignSystem: 'claude',
      },
      siblingCards: [],
      availableDesignSystems: [{ slug: 'claude', name: 'Claude' }],
      resourceConstraintPrompt: shuffleConstraintEn,
      locale: 'en',
    });
    assert.match(fullShufflePromptEn, /Active Project Brand & Domain Constraints:/);

    const dirtyCard: TensionCard = {
      id: 't1',
      title: 'VIP零植脂末快取',
      tagline: '面向VIP熟客的无植脂末轻饮预订',
      persona: '都市白领',
      differentiator: '首屏直达VIP专享菜单',
      recommendedDesignSystem: 'claude',
    };
    const cleanedCard = sanitizeTensionCardWithGlossary(dirtyCard, [glossary]);
    assert.equal(cleanedCard.title.includes('植脂末'), false);
    assert.equal(cleanedCard.title.includes('VIP'), false);
    assert.match(cleanedCard.title, /茶友会员/);
    assert.match(cleanedCard.title, /鲜牛乳/);

    // Gap 6b: extractPrototypeStructureDigest includes consumed res:// & expanded data-hd-component URIs
    const digest = extractPrototypeStructureDigest({
      'index.html': `<!doctype html><html><body>
        <div data-hd-component="${comp.uri}" data-hd-component-sha="${comp.sha256}"><span>¥18</span></div>
        <canvas data-hd-sprite="${sprite.uri}"></canvas>
        <script>fetch("${dataset.uri}").then(r=>r.json());</script>
      </body></html>`,
    });
    assert.ok(digest.screens[0]?.resourceUris.includes(comp.uri));
    assert.ok(digest.screens[0]?.resourceUris.includes(sprite.uri));
    assert.ok(digest.screens[0]?.resourceUris.includes(dataset.uri));
    assert.match(digest.markdownDigest, /Consumed Workspace Resources:/);

    // Gap 7: Sandbox runtime dehydration strips data-hd-res-loading / data-hd-res-error, and self-heal prompt references search_resources / res://
    const dehydrated = dehydrateSandboxRuntimeDomHtml(
      '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-hd-res="res://vector/missing" data-hd-res-error="1" data-hd-res-loading="1" alt="Logo"><div data-hd-dataset="res://dataset/missing" data-hd-res-error="1"></div>'
    );
    assert.equal(dehydrated.includes('data-hd-res-error'), false);
    assert.equal(dehydrated.includes('data-hd-res-loading'), false);
    assert.match(dehydrated, /src="res:\/\/vector\/missing"/);

    const healZh = formatSelfHealPromptFromTelemetry(
      'index.html',
      {
        runtimeErrors: [],
        contrastFailures: [],
        unlabeledButtons: [],
        mobileOverflow: null,
        blockedOrBrokenAssets: ['Unresolved workspace resource URI on img: res://vector/missing'],
      },
      'zh'
    );
    const healEn = formatSelfHealPromptFromTelemetry(
      'index.html',
      {
        runtimeErrors: [],
        contrastFailures: [],
        unlabeledButtons: [],
        mobileOverflow: null,
        blockedOrBrokenAssets: ['Unresolved workspace resource URI on img: res://vector/missing'],
      },
      'en'
    );
    assert.match(healZh.prompt, /search_resources/);
    assert.match(healZh.prompt, /https:\/\/fonts\.googleapis\.com/);
    assert.match(healEn.prompt, /search_resources/);
    assert.equal(CJK_RE.test(healEn.prompt), false);

    const injected = injectHiDesignPreviewBridges(
      '<!doctype html><html><body><ul data-hd-dataset="res://dataset/store-orders"><li data-hd-field="item"></li></ul></body></html>'
    );
    assert.match(injected, /getDataset:\s*function/);
    assert.match(injected, /data-hd-res-error/);
  });
});

test('Gap 8, Gap 9 & Gap 10: /api/mcp search_workspace_resources + hidesign://resources + get_design_tokens fonts + update_screen_html resourceLock, POST /api/projects boundResourceUris, EntryHomeView @ picker bilingual SSR, and AI Transpile dataset context', async () => {
  await withIsolatedDataDir('hd-ai-gap8910-', async () => {
    const wsId = 'ws-demo';
    const font = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: '茶叙标题宋',
      slugHint: 'mcp-tea-serif',
      mimeTypeHint: 'font/ttf',
      buffer: buildSfntFontBuffer('McpTeaSerif', 400),
      officialLocked: true,
    });
    const logo = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: '茶叙双色标',
      slugHint: 'mcp-tea-logo',
      mimeTypeHint: 'image/svg+xml',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 30"><rect width="100" height="30" fill="#181715"/></svg>',
      darkVariantBuffer: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 30"><rect width="100" height="30" fill="#F5F4EF"/></svg>',
        'utf8'
      ),
      officialLocked: true,
    });
    const unmountedComp = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'component',
      name: '悬浮结算条',
      slugHint: 'floating-checkout',
      mimeTypeHint: 'text/html',
      textContent: '<div class="checkout-bar">去结算</div>',
    });
    const dataset = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'dataset',
      name: '订单明细集',
      slugHint: 'mcp-orders',
      mimeTypeHint: 'application/json',
      textContent: JSON.stringify([{ id: 'O-1', drink: '碧螺春鲜乳茶', total: 21 }]),
    });

    const customDs = await createCustomDesignSystem(
      {
        name: 'MCP Tea System',
        accentColor: '#2E5E47',
        bgColor: '#F9F8F4',
        fontDisplay: "'McpTeaSerif', serif",
        linkedResources: {
          fontDisplayUri: font.uri,
        },
        skipLlmEnrichment: true,
      },
      wsId
    );
    const kit = await upsertWorkspaceBrandKit({
      workspaceId: wsId,
      name: 'MCP 茶叙套装',
      designSystemSlug: customDs.slug,
      resourceUris: [font.uri, logo.uri],
      isDefault: false,
      officialLocked: true,
    });

    // Gap 9a: POST /api/projects with explicit brandKitId + boundResourceUris inherits kit DS and pins initial resourceLock
    const createReq = new Request('http://localhost:3999/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Hero @Mention Kickoff',
        brief: 'Created from Home Hero @mentioning Brand Kit and Dataset',
        designSystemSlug: 'claude',
        designSystemLocked: false,
        brandKitId: kit.id,
        boundResourceUris: [dataset.uri],
        stage: 'prototype',
      }),
    });
    const createResp = await postProjectsRoute(createReq);
    assert.equal(createResp.status, 201);
    const createdProj = ((await createResp.json()) as { project: ProjectRecord }).project;
    assert.equal(createdProj.productGraph.brandKitId, kit.id);
    assert.equal(createdProj.productGraph.designSystemSlug, customDs.slug);
    assert.deepEqual(createdProj.productGraph.boundResourceUris, [dataset.uri]);
    assert.equal(createdProj.resourceLock?.[font.uri], font.sha256);
    assert.equal(createdProj.resourceLock?.[logo.uri], logo.sha256);
    assert.equal(createdProj.resourceLock?.[dataset.uri], dataset.sha256);

    // Gap 9b: EntryHomeView SSR renders Hero @ Resource picker trigger cleanly in ZH & EN with zero CJK leak in EN
    for (const loc of ['zh', 'en'] as const) {
      const homeHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { initialLocale: loc },
          React.createElement(EntryHomeView, {
            railOpen: false,
            section: 'home',
            projects: [],
            catalog: {
              extractedAt: new Date().toISOString(),
              upstream: 'test',
              license: 'Apache-2.0',
              designSystems: [customDs],
              templates: [],
              skills: [],
            },
            tokensBySlug: {},
            isLiveModel: true,
            modelLabel: 'GPT-4.1',
            creating: false,
            workspaceResources: [font, logo, unmountedComp, dataset],
            brandKits: [kit],
            onChangeSection: () => {},
            onOpenProject: () => {},
            onRenameProject: async () => {},
            onDuplicateProject: async () => {},
            onDeleteProject: async () => {},
            onCreateFromHero: async () => {},
            onPreviewDesignSystem: () => {},
            onOpenCreateDesignSystem: () => {},
            onOpenModelSettings: () => {},
          })
        )
      );
      assert.match(homeHtml, /data-hidesign-hero-at-trigger="true"/);
      if (loc === 'en') {
        assert.equal(CJK_RE.test(homeHtml), false, 'EntryHomeView EN SSR must have zero CJK characters');
      }
    }

    // Gap 8: /api/mcp search_workspace_resources, hidesign://resources, get_design_tokens, and update_screen_html / patch_screen_element resourceLock stamping
    const pat = await createPersonalAccessToken({
      userId: 'local-owner',
      workspaceId: wsId,
      name: 'IDE Full Access',
      scopes: ['read', 'write'],
    });

    const rpc = async (method: string, params?: Record<string, unknown>) => {
      const r = await postMcpRoute(
        new Request('http://localhost:3999/api/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${pat.token}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
      );
      assert.equal(r.status, 200);
      return (await r.json()) as { result?: any; error?: any };
    };

    const resList = await rpc('resources/list');
    assert.ok(
      resList.result.resources.some((r: { uri: string }) => r.uri === 'hidesign://resources'),
      'MCP resources/list must expose workspace-wide hidesign://resources'
    );
    const resRead = await rpc('resources/read', { uri: 'hidesign://resources' });
    const parsedWsCatalog = JSON.parse(resRead.result.contents[0].text);
    assert.ok(parsedWsCatalog.brandKits.some((k: { id: string }) => k.id === kit.id));
    assert.ok(parsedWsCatalog.resources.some((r: { uri: string }) => r.uri === unmountedComp.uri));

    const searchTool = await rpc('tools/call', {
      name: 'list_project_resources',
      arguments: { kind: 'component', query: '结算', includeWorkspaceCatalog: true },
    });
    const parsedSearch = JSON.parse(searchTool.result.content[0].text);
    assert.equal(parsedSearch.ok, true);
    assert.equal(parsedSearch.resources[0]?.uri, unmountedComp.uri);

    const scopedPlusCatalog = await rpc('tools/call', {
      name: 'list_project_resources',
      arguments: {
        projectId: createdProj.id,
        includeWorkspaceCatalog: true,
        kind: 'component',
      },
    });
    const parsedScopedPlusCatalog = JSON.parse(scopedPlusCatalog.result.content[0].text);
    assert.equal(parsedScopedPlusCatalog.projectId, createdProj.id);
    assert.equal(parsedScopedPlusCatalog.workspaceCatalog.resources[0]?.uri, unmountedComp.uri);

    const tokensTool = await rpc('tools/call', {
      name: 'get_design_tokens',
      arguments: { projectId: createdProj.id },
    });
    const parsedTokens = JSON.parse(tokensTool.result.content[0].text);
    assert.equal(parsedTokens.brandKitId, kit.id);
    assert.deepEqual(parsedTokens.boundResourceUris, [dataset.uri]);
    assert.equal(parsedTokens.linkedResources?.fontDisplayUri, font.uri);
    assert.match(parsedTokens.engineeringFontFaceCss, /McpTeaSerif/);
    assert.equal(parsedTokens.workspaceFonts[0]?.fontFamily, 'McpTeaSerif');

    const updateTool = await rpc('tools/call', {
      name: 'update_screen_html',
      arguments: {
        projectId: createdProj.id,
        filePath: 'index.html',
        html: `<!doctype html><html><body><header id="hdr"><img src="${logo.uri}" alt="茶叙"></header><main data-hd-component="${unmountedComp.uri}" data-hd-component-sha="${unmountedComp.sha256}">去结算</main></body></html>`,
        summary: 'MCP sync logo and checkout bar',
      },
    });
    assert.equal(JSON.parse(updateTool.result.content[0].text).ok, true);

    // Patch screen element adding dataset reference and verify snapshot + project resourceLock!
    const domTool = await rpc('tools/call', {
      name: 'get_screen_dom',
      arguments: { projectId: createdProj.id, filePath: 'index.html' },
    });
    const stampedHtml = JSON.parse(domTool.result.content[0].text).stampedHtml as string;
    const hdrOdId = stampedHtml.match(/<header[^>]*data-od-id="([^"]+)"/)?.[1];
    assert.ok(hdrOdId);

    const patchTool = await rpc('tools/call', {
      name: 'patch_screen_element',
      arguments: {
        projectId: createdProj.id,
        filePath: 'index.html',
        odId: hdrOdId,
        attributes: { 'data-hd-dataset': dataset.uri },
      },
    });
    assert.equal(JSON.parse(patchTool.result.content[0].text).ok, true);

    const { getProjectById } = await import('../packages/db/src/index.ts');
    const afterMcpProj = await getProjectById(createdProj.id, wsId);
    assert.ok(afterMcpProj);
    assert.equal(afterMcpProj.resourceLock?.[unmountedComp.uri], unmountedComp.sha256);
    assert.equal(afterMcpProj.resourceLock?.[logo.uri], logo.sha256);
    const latestMcpSnap = afterMcpProj.versions[afterMcpProj.versions.length - 1]!;
    assert.equal(latestMcpSnap.resourceLock?.[unmountedComp.uri], unmountedComp.sha256);

    // Gap 10: /api/projects/[id]/export/ai-transpile deterministic baseline + dataset closure compilation
    await saveProject({
      ...afterMcpProj,
      files: {
        'index.html': `<!doctype html><html><body><img src="${logo.uri}" alt="Logo"><ul data-hd-dataset="${dataset.uri}"><li data-hd-field="drink">碧螺春鲜乳茶</li></ul></body></html>`,
      },
    });
    const transpileResp = await postAiTranspileRoute(
      new Request(`http://localhost:3999/api/projects/${createdProj.id}/export/ai-transpile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ framework: 'react-nextjs', filePath: 'index.html' }),
      }),
      { params: Promise.resolve({ id: createdProj.id }) }
    );
    assert.equal(transpileResp.status, 200);
    const transpileJson = (await transpileResp.json()) as { code: string; usedAi: boolean };
    assert.equal(transpileJson.code.includes('res://'), false, 'compiled TSX baseline must rewrite all res:// URIs to /assets/...');
    assert.match(transpileJson.code, /\/assets\/media\/mcp-tea-logo\.svg/);
  });
});

test('Audit Round 2A: JS String-Literal + <svg><text> + <input value> Glossary Linting, Zero Kebab/Comment False Positives & run_design_review Deterministic Backstop', async () => {
  await withIsolatedDataDir('hd-ai-round2a-', async () => {
    const wsId = 'ws-round2a';
    const glossary = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'glossary',
      name: '茶叙品牌合规词表',
      slugHint: 'tea-compliance-glossary',
      mimeTypeHint: 'text/markdown',
      textContent: [
        '# 品牌禁用与替换词表',
        '- 禁用词：植脂末 -> 高山鲜牛乳（真奶承诺）',
        '- Forbidden: VIP -> 茶友挚享（去等级化称呼）',
        '- Forbidden: bot -> 茶席顾问（避免机器人感）',
      ].join('\n'),
    });
    const validLogo = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: '茶叙标志',
      slugHint: 'tea-mark',
      mimeTypeHint: 'image/svg+xml',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 24"><rect width="80" height="24" fill="#181715"/></svg>',
    });

    // 1. HTML containing forbidden terms ONLY inside <script> template/string literals, <svg><text>, and <input type="submit" value>,
    //    plus technical false-positive traps: HTML comment, CSS class "vip-card", id "bot-avatar", "SVIP", "bottom", "robot", querySelector('#vip')
    const jsAndSvgForbiddenHtml = `<!doctype html><html><body>
      <!-- <img alt="植脂末" title="VIP bot"> -->
      <div class="vip-card" id="bot-avatar" style="padding-bottom:16px">SVIP robot</div>
      <svg viewBox="0 0 120 24"><text x="4" y="16">拒绝植脂末基底</text></svg>
      <input type="submit" value="开通VIP茶席" />
      <input type="hidden" value="bot" />
      <script>
        const el = document.querySelector('#vip');
        el?.classList.add('bot');
        const items = [{ code: 'vip-tier', desc: \`咨询您的专属 bot 助手\` }];
      </script>
    </body></html>`;

    const detected = lintGlossaryForbiddenTerms({
      content: jsAndSvgForbiddenHtml,
      tier1Resources: [glossary],
      isHtml: true,
      locale: 'en',
    });
    assert.deepEqual(
      detected.hits.map((h) => h.forbidden).sort(),
      ['VIP', 'bot', '植脂末'].sort(),
      'Must catch forbidden terms in <svg><text>, <input type="submit" value>, and <script> template literals'
    );
    for (const w of detected.warnings) {
      assert.equal(w.includes('品牌术语词表违规'), false, 'EN warnings must not contain Chinese labels');
    }

    // 2. Clean HTML containing ONLY technical tokens & comments must produce ZERO false positives!
    const technicalCleanHtml = `<!doctype html><html><body>
      <!-- 植脂末 VIP bot -->
      <section class="vip-card bot-widget" data-role="vip-member">
        <p>Bottom shelf robot craft for SVIP guests</p>
      </section>
      <input type="hidden" value="植脂末" />
      <script>
        const vipNode = document.querySelector('.vip');
        document.getElementById('bot');
        vipNode?.classList.toggle('vip');
        const endpoint = 'res://dataset/vip-bot';
      </script>
    </body></html>`;
    const cleanAudit = lintGlossaryForbiddenTerms({
      content: technicalCleanHtml,
      tier1Resources: [glossary],
      isHtml: true,
    });
    assert.equal(cleanAudit.hits.length, 0, 'Must have zero false positives on comments, kebab slugs, DOM selectors, or hidden inputs');

    // 3. run_design_review deterministic backstop in Stage 3 (EN locale): catches missed glossary term + broken res:// URI!
    const project = await createNewProject('Tea Order App', 'Fresh milk tea ordering', {
      workspaceId: wsId,
      boundResourceUris: [glossary.uri, validLogo.uri],
      stage: 'prototype',
    });
    project.files['index.html'] = `<!doctype html><html><body>
      <img src="res://vector/typo-missing-mark" alt="Brand">
      <div id="hero-banner"></div>
      <script>document.getElementById("hero-banner").textContent = "招牌植脂末轻乳茶";</script>
    </body></html>`;

    const reviewModel = new MockLanguageModelV1({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'tool-call',
              toolCallType: 'function',
              toolCallId: 'tc-rev-1',
              toolName: 'run_design_review',
              args: JSON.stringify({
                replaceOpen: true,
                items: [
                  {
                    filePath: 'index.html',
                    personaName: 'Maya Lin',
                    personaRole: 'Visual Hierarchy',
                    severity: 'opportunity',
                    title: 'Increase CTA contrast',
                    comment: 'Primary checkout button needs stronger contrast.',
                    fixPrompt: 'Strengthen primary CTA button styling on index.html.',
                  },
                ],
              }),
            },
            {
              type: 'finish',
              finishReason: 'stop',
              usage: { promptTokens: 100, completionTokens: 40 },
            },
          ],
        }),
        rawCall: { rawPrompt: null, rawSettings: {} },
      }),
    });

    const revTurn = await streamCloudDesignAgent(
      project,
      {
        projectId: project.id,
        stage: 'prototype',
        locale: 'en',
        prompt: 'Run design review',
      },
      () => {},
      undefined,
      { model: reviewModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );
    assert.equal(revTurn.project.critiques.length, 3, 'Must keep LLM critique + append missed glossary & broken res:// critiques');
    assert.ok(revTurn.project.critiques.some((c) => c.title.includes('植脂末')));
    assert.ok(revTurn.project.critiques.some((c) => c.title.includes('res://vector/typo-missing-mark')));
    const autoBrokenCritique = revTurn.project.critiques.find((c) =>
      c.title.includes('res://vector/typo-missing-mark')
    )!;
    assert.equal(CJK_RE.test(autoBrokenCritique.title), false, 'EN deterministic critique title must have zero CJK');
    assert.equal(CJK_RE.test(autoBrokenCritique.fixPrompt), false, 'EN deterministic critique fixPrompt must have zero CJK');
  });
});

test('Audit Round 2B: Website URL Brand Kit Extractor (<base href>, Stylesheet-Relative ../fonts, Variable WOFF2 Multi-@font-face Subsets, Multi-Step Contracts) + Official-Locked DS Guard', async () => {
  await withIsolatedDataDir('hd-ai-round2b-', async () => {
    const wsId = 'ws-round2b';
    // Variable font weight descriptor normalization unit checks
    assert.equal(normalizeCssFontWeightDescriptor('100..900'), '100 900');
    assert.equal(normalizeCssFontWeightDescriptor('300-800'), '300 800');
    assert.equal(normalizeCssFontWeightDescriptor('bold'), '700');

    const varFontBytes = buildSfntFontBuffer('AtelierVariable', 400);
    const pageHtml = `<!doctype html><html lang="en"><head>
      <base href="https://cdn.atelier.example/v2/">
      <title>Atelier Craft</title>
      <link rel="stylesheet" href="styles/app.css">
    </head><body>
      <header><a href="/" aria-label="Atelier Logo"><svg class="logo" viewBox="0 0 100 28" xmlns="http://www.w3.org/2000/svg"><rect width="100" height="28" fill="#e11d48"/></svg></a></header>
      <main><h1>Craft</h1></main>
    </body></html>`;
    const externalCss = [
      // Block 1: narrow cyrillic-ext 100 italic (and returns 404 if fetched)
      `@font-face { font-family: 'AtelierWeb'; font-style: italic; font-weight: 100; src: url('../fonts/Atelier-CyrillicThinItalic.ttf') format('truetype'); unicode-range: U+0460-052F; }`,
      // Block 2: variable 100..900 basic Latin relative to /v2/styles/app.css -> https://cdn.atelier.example/v2/fonts/AtelierVar.ttf
      `@font-face { font-family: 'AtelierWeb'; font-style: normal; font-weight: 100..900; src: url('../fonts/AtelierVar.ttf') format('truetype'); unicode-range: U+0000-00FF; }`,
      `:root { --bg: #0f1115; --surface: #181b22; --fg: #f4f4f6; --accent: #e11d48; }`,
      `body { background: #0f1115; color: #f4f4f6; font-family: 'AtelierWeb', sans-serif; }`,
    ].join('\n');

    const requestedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes('atelier.example')) {
        requestedUrls.push(u);
        if (u === 'https://atelier.example/products/overview') {
          return new Response(pageHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (u === 'https://cdn.atelier.example/v2/styles/app.css') {
          return new Response(externalCss, {
            status: 200,
            headers: { 'content-type': 'text/css; charset=utf-8' },
          });
        }
        if (u === 'https://cdn.atelier.example/v2/fonts/AtelierVar.ttf') {
          return new Response(varFontBytes, {
            status: 200,
            headers: { 'content-type': 'font/ttf' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }
      return origFetch(input, init);
    }) as typeof globalThis.fetch;

    const prevAllowPrivate = process.env.HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL;
    process.env.HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL = 'true';
    try {
      const project = await createNewProject('Atelier Studio', 'Editorial commerce', {
        workspaceId: wsId,
        stage: 'idea',
      });

      let step = 0;
      let step2ToolResultSnapshot = '';
      const urlMultiStepModel = new MockLanguageModelV1({
        doStream: async ({ prompt }) => {
          step += 1;
          if (step === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  {
                    type: 'tool-call',
                    toolCallType: 'function',
                    toolCallId: 'tc-url-kit',
                    toolName: 'create_design_system',
                    args: JSON.stringify({
                      sourceUrl: 'https://atelier.example/products/overview',
                      saveAsBrandKit: true,
                      name: 'Atelier Crimson',
                    }),
                  },
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    usage: { promptTokens: 110, completionTokens: 35 },
                  },
                ],
              }),
              rawCall: { rawPrompt: null, rawSettings: {} },
            };
          }
          step2ToolResultSnapshot = JSON.stringify(prompt);
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-delta', textDelta: 'Extracted Atelier Brand Kit.' },
                {
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { promptTokens: 160, completionTokens: 20 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        },
      });

      const runRes = await streamCloudDesignAgent(
        project,
        {
          projectId: project.id,
          stage: 'idea',
          locale: 'en',
          prompt: 'Extract Brand Kit from https://atelier.example/products/overview',
        },
        () => {},
        undefined,
        { model: urlMultiStepModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
      );

      assert.ok(
        requestedUrls.includes('https://cdn.atelier.example/v2/fonts/AtelierVar.ttf'),
        `Stylesheet-relative ../fonts/ URL behind <base href> must resolve against stylesheet URL (got ${requestedUrls.join(', ')})`
      );
      assert.match(step2ToolResultSnapshot, /mountedResourceContracts/, 'create_design_system({ sourceUrl }) must return mountedResourceContracts in multi-step turns');
      assert.match(step2ToolResultSnapshot, /AtelierVariable/, 'Step 2 must immediately see extracted SFNT fontFamily');
      assert.match(step2ToolResultSnapshot, /appliedDesignSystemTokensCss/, 'Step 2 must immediately see extracted tokensCss');

      const savedResources = await listWorkspaceResources({ workspaceId: wsId });
      const savedVarFont = savedResources.find((r) => r.kind === 'font')!;
      assert.ok(savedVarFont);
      const generatedFontFace = buildResourcesFontFaceCss([savedVarFont], () => '/assets/fonts/atelier.woff');
      assert.match(
        generatedFontFace,
        /font-weight:\s*100 900;/,
        'Variable @font-face weight range 100..900 must emit valid CSS "100 900" (never "100900")'
      );

      // Lock the created custom Design System as Official Locked and verify AI update_design_system cannot overwrite it in-place!
      const createdSlug = runRes.project.productGraph.designSystemSlug;
      await updateCustomDesignSystem({ slug: createdSlug, officialLocked: true }, wsId);
      const blockedEdit = await executeUpdateDesignSystemTool(
        runRes.project,
        { slug: createdSlug, accentColor: '#00ff00' },
        { emit: () => {}, actionsTaken: [] }
      );
      assert.equal(blockedEdit.ok, false, 'Official Locked custom Design System must reject in-place AI mutation');
      if (!blockedEdit.ok) {
        assert.match(blockedEdit.error, /Official Locked/);
      }
    } finally {
      globalThis.fetch = origFetch;
      if (prevAllowPrivate === undefined) delete process.env.HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL;
      else process.env.HIDESIGN_ALLOW_PRIVATE_OUTBOUND_URL = prevAllowPrivate;
    }
  });
});

test('Audit Round 2C: Polarity Search (light/dark/dual), Multi-Screen Template Inspect, Deprecated Guard, Concurrent /api/mcp DS Lock Survival & Raw @Chip Name Protection', async () => {
  await withIsolatedDataDir('hd-ai-round2c-', async () => {
    const wsId = 'ws-demo';
    // Workload router classification for resource binding/extraction prompts ending with "?"
    assert.equal(isPureConversationalQaPrompt('帮我挂载茶饮品牌套装？'), false);
    assert.equal(isPureConversationalQaPrompt('Can we bind the tea Brand Kit?'), false);

    const lightOnlyLogo = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: 'Dark Ink Logo For Light UI',
      slugHint: 'ink-on-light',
      mimeTypeHint: 'image/svg+xml',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 24"><rect width="80" height="24" fill="#111111"/></svg>',
    });
    const darkOnlyLogo = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: 'White Logo For Dark UI',
      slugHint: 'white-on-dark',
      mimeTypeHint: 'image/svg+xml',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 24"><rect width="80" height="24" fill="#fafafa"/></svg>',
    });
    const dualLogo = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: 'Dual Polarity Brand Mark',
      slugHint: 'dual-mark',
      mimeTypeHint: 'image/svg+xml',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 24"><rect width="80" height="24" fill="#121212"/></svg>',
      darkVariantBuffer: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 24"><rect width="80" height="24" fill="#f8f8f8"/></svg>',
        'utf8'
      ),
    });
    const dsFont = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: 'Brand Sans',
      slugHint: 'brand-sans',
      mimeTypeHint: 'font/ttf',
      buffer: buildSfntFontBuffer('BrandSans', 500),
    });
    const bannerImg = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'image',
      name: 'Promo Banner',
      slugHint: 'promo-banner',
      mimeTypeHint: 'image/png',
      buffer: buildTinyPngBuffer(120, 60),
    });
    const multiScreenTemplate = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'template',
      name: 'Three Screen Tea Flow',
      slugHint: 'tea-three-screen',
      mimeTypeHint: 'application/json',
      textContent: JSON.stringify({
        stage: 'prototype',
        deviceTarget: 'mobile',
        files: {
          'index.html': `<!doctype html><html><body><h1>Home</h1>${'<!--pad-->'.repeat(900)}</body></html>`,
          'menu.html': `<!doctype html><html><body><h1>Menu Screen</h1>${'<!--pad-->'.repeat(900)}</body></html>`,
          'checkout.html': `<!doctype html><html><body><h1>Checkout Screen</h1></body></html>`,
        },
      }),
    });
    const deprecatedImg = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'image',
      name: 'Deprecated Legacy Banner',
      slugHint: 'legacy-banner',
      mimeTypeHint: 'image/png',
      buffer: buildTinyPngBuffer(40, 40),
    });
    const { updateWorkspaceResource } = await import('../packages/db/src/index.ts');
    await updateWorkspaceResource({
      id: deprecatedImg.id,
      workspaceId: wsId,
      deprecated: true,
    });

    const deprecatedKit = await upsertWorkspaceBrandKit({
      workspaceId: wsId,
      name: 'Legacy Deprecated Kit',
      designSystemSlug: 'minimal',
      resourceUris: [lightOnlyLogo.uri],
      deprecated: true,
    });
    const officialNonDefaultKit = await upsertWorkspaceBrandKit({
      workspaceId: wsId,
      name: '更新', // Deliberately matches a Chinese UI dictionary word ("更新" -> "Update") to verify raw @chip protection!
      designSystemSlug: 'spotify',
      resourceUris: [dualLogo.uri],
      isDefault: false,
      officialLocked: true,
    });

    const resources = await listWorkspaceResources({ workspaceId: wsId });
    const brandKits = await listWorkspaceBrandKits(wsId);

    // 1. Polarity search: 'dark' excludes light-only black logo; 'light' excludes dark-only white logo; 'dual' returns only paired logo
    const darkSearch = executeSearchResourcesTool({
      args: { kind: 'vector', polarity: 'dark' },
      resources,
      brandKits,
    });
    assert.deepEqual(
      darkSearch.resources.map((r) => r.uri).sort(),
      [darkOnlyLogo.uri, dualLogo.uri].sort()
    );
    const lightSearch = executeSearchResourcesTool({
      args: { kind: 'vector', polarity: 'light' },
      resources,
      brandKits,
    });
    assert.deepEqual(
      lightSearch.resources.map((r) => r.uri).sort(),
      [dualLogo.uri, lightOnlyLogo.uri].sort()
    );

    // 2. Multi-screen >18KB template inspect returns all 3 screen previews without mid-JSON truncation!
    const dummyProj = await createNewProject('Inspect Test', 'Inspect', { workspaceId: wsId });
    const tplInspect = await executeInspectResourceTool({
      uriOrId: multiScreenTemplate.uri,
      project: dummyProj,
      resources,
      brandKits,
    });
    assert.equal(tplInspect.ok, true);
    if ('screens' in tplInspect && Array.isArray(tplInspect.screens)) {
      assert.equal(tplInspect.screens.length, 3);
      assert.match(tplInspect.screens[1]!.htmlPreview, /Menu Screen/);
      assert.match(tplInspect.screens[2]!.htmlPreview, /Checkout Screen/);
    } else {
      assert.fail('Expected structured screens[] from inspect_resource on template');
    }

    // 3. Deprecated Brand Kit & resource guard in bind_project_resources
    const depKitBind = executeBindProjectResourcesTool({
      args: { brandKitId: deprecatedKit.id },
      project: dummyProj,
      resources,
      brandKits,
    });
    assert.equal(depKitBind.ok, false);
    const depResBind = executeBindProjectResourcesTool({
      args: { addResourceUris: [deprecatedImg.uri] },
      project: dummyProj,
      resources,
      brandKits,
    });
    assert.equal(depResBind.ok, true);
    if (depResBind.ok) {
      assert.equal(depResBind.boundResourceUris.includes(deprecatedImg.uri), false);
      assert.ok(depResBind.warnings?.some((w) => w.includes('deprecated')));
    }

    // 4. POST /api/projects auto-mounts officialLocked Brand Kit (even when isDefault=false) & inherits its designSystemSlug when omitted
    const autoOfficialResp = await postProjectsRoute(
      new Request('http://localhost:3999/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Official Auto Mount',
          brief: 'Auto mount official locked kit',
        }),
      })
    );
    assert.equal(autoOfficialResp.status, 201);
    const autoOfficialProj = ((await autoOfficialResp.json()) as { project: ProjectRecord }).project;
    assert.equal(autoOfficialProj.productGraph.brandKitId, officialNonDefaultKit.id);
    assert.equal(autoOfficialProj.productGraph.designSystemSlug, 'spotify');
    assert.equal(autoOfficialProj.resourceLock?.[dualLogo.uri], dualLogo.sha256);

    // 5. Concurrent /api/mcp patch_screen_element removing last screen-only res:// reference while custom DS holds linkedResources!
    const customDs = await createCustomDesignSystem(
      {
        name: 'Concurrent MCP Brand System',
        accentColor: '#2563eb',
        linkedResources: {
          fontDisplayUri: dsFont.uri,
          logoUri: dualLogo.uri,
        },
      },
      wsId
    );
    const mcpProjResp = await postProjectsRoute(
      new Request('http://localhost:3999/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'MCP Concurrent Lock Project',
          brief: 'Custom DS lock survival test',
          designSystemSlug: customDs.slug,
          designSystemLocked: true,
          brandKitId: null,
        }),
      })
    );
    assert.equal(mcpProjResp.status, 201);
    const mcpProj = ((await mcpProjResp.json()) as { project: ProjectRecord }).project;
    assert.equal(
      mcpProj.resourceLock?.[dsFont.uri],
      dsFont.sha256,
      'POST /api/projects with custom DS must pin DS linkedResources into initial resourceLock'
    );
    assert.equal(mcpProj.resourceLock?.[dualLogo.uri], dualLogo.sha256);

    const pat = await createPersonalAccessToken({
      userId: 'local-owner',
      workspaceId: wsId,
      name: 'Round 2C MCP PAT',
      scopes: ['read', 'write'],
    });
    const callMcp = async (method: string, params: Record<string, unknown>) => {
      const r = await postMcpRoute(
        new Request('http://localhost:3999/api/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${pat.token}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
      );
      return (await r.json()) as any;
    };

    // Write 2 screens where ONLY index.html references bannerImg (screen-only), and neither screen directly embeds dsFont/dualLogo
    await callMcp('tools/call', {
      name: 'update_screen_html',
      arguments: {
        projectId: mcpProj.id,
        filePath: 'index.html',
        html: `<!doctype html><html><body><h1 data-od-id="od-title">Hello</h1><img data-od-id="od-banner" src="${bannerImg.uri}" alt="Promo"></body></html>`,
      },
    });
    await callMcp('tools/call', {
      name: 'update_screen_html',
      arguments: {
        projectId: mcpProj.id,
        filePath: 'about.html',
        html: `<!doctype html><html><body><p data-od-id="od-about">About page</p></body></html>`,
      },
    });

    // Verify list_project_resources & hidesign://project/<id>/resources include custom DS linkedResources in closure
    const listClosure = await callMcp('tools/call', {
      name: 'list_project_resources',
      arguments: { projectId: mcpProj.id },
    });
    const listClosureData = JSON.parse(listClosure.result.content[0].text);
    assert.ok(listClosureData.referencedUris.includes(dsFont.uri));
    assert.ok(listClosureData.referencedUris.includes(dualLogo.uri));
    assert.ok(listClosureData.referencedUris.includes(bannerImg.uri));

    const resReadClosure = await callMcp('resources/read', {
      uri: `hidesign://project/${mcpProj.id}/resources`,
    });
    const resReadData = JSON.parse(resReadClosure.result.contents[0].text);
    assert.ok(resReadData.referencedUris.includes(dsFont.uri));
    assert.ok(resReadData.referencedUris.includes(dualLogo.uri));

    // Fire 2 CONCURRENT patch_screen_element calls: one removes bannerImg src from index.html, one updates text on about.html!
    const [p1, p2] = await Promise.all([
      callMcp('tools/call', {
        name: 'patch_screen_element',
        arguments: {
          projectId: mcpProj.id,
          filePath: 'index.html',
          odId: 'od-banner',
          attributes: { src: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' },
        },
      }),
      callMcp('tools/call', {
        name: 'patch_screen_element',
        arguments: {
          projectId: mcpProj.id,
          filePath: 'about.html',
          odId: 'od-about',
          text: 'Updated about copy concurrently',
        },
      }),
    ]);
    assert.equal(JSON.parse(p1.result.content[0].text).ok, true);
    assert.equal(JSON.parse(p2.result.content[0].text).ok, true);

    const { getProjectById } = await import('../packages/db/src/index.ts');
    const afterConcurrent = (await getProjectById(mcpProj.id, wsId))!;
    assert.equal(
      afterConcurrent.resourceLock?.[bannerImg.uri],
      undefined,
      'Screen-only bannerImg lock must prune when removed from last screen'
    );
    assert.equal(
      afterConcurrent.resourceLock?.[dsFont.uri],
      dsFont.sha256,
      'Active custom DS fontDisplayUri lock must survive concurrent screen lock pruning'
    );
    assert.equal(
      afterConcurrent.resourceLock?.[dualLogo.uri],
      dualLogo.sha256,
      'Active custom DS logoUri lock must survive concurrent screen lock pruning'
    );
    assert.match(afterConcurrent.files['about.html'] || '', /Updated about copy concurrently/);

    // 6. EntryHomeView EN SSR protects user-authored Brand Kit name "更新" on hero pill (never mangled to "Update")
    const enHomeHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initialLocale: 'en' },
        React.createElement(EntryHomeView, {
          projects: [],
          trashedProjects: [],
          catalog: {
            upstream: 'test',
            license: 'Apache-2.0',
            designSystems: [customDs],
            templates: [],
            skills: [],
          },
          tokensBySlug: {},
          section: 'home',
          railOpen: true,
          isLiveModel: true,
          modelLabel: 'GPT-4.1',
          creating: false,
          workspaceResources: resources,
          brandKits,
          selectedBrandKitId: officialNonDefaultKit.id,
          onChangeSection: () => {},
          onCreateFromHero: async () => {},
          onOpenProject: () => {},
          onRenameProject: async () => {},
          onDuplicateProject: async () => {},
          onDeleteProject: async () => {},
          onRestoreProject: async () => {},
          onPermanentDeleteProject: async () => {},
          onEmptyTrash: async () => {},
          onPreviewDesignSystem: () => {},
          onOpenModelSettings: () => {},
        })
      )
    );
    assert.match(enHomeHtml, /Kit:\s*(?:<!-- -->|<span[^>]*>)?更新/);
  });
});

test(
  'Real Headless Chrome Full-Stack AI <-> Resource Library E2E (RUN_CHROME_E2E=1): Home Hero @ Picker Kickoff -> Live Mock OpenAI Tool Stream -> Stage 3 res:// Dataset/Polarity Hydration & Broken res:// First-Frame Telemetry',
  { skip: process.env.RUN_CHROME_E2E !== '1' },
  async () => {
    const browser = findHeadlessBrowserBinary();
    assert.ok(browser, 'Expected Google Chrome / Chromium binary when RUN_CHROME_E2E=1');
    const nextDistDir = process.env.HIDESIGN_NEXT_DIST_DIR || '.next';
    assert.ok(
      fs.existsSync(path.join(process.cwd(), 'apps/web', nextDistDir, 'BUILD_ID')),
      `Expected apps/web/${nextDistDir}/BUILD_ID before RUN_CHROME_E2E=1`
    );

    const prodUserDataPath = path.join(process.cwd(), '.hidesign-data/projects.json');
    const prodUserDataMtimeBefore = fs.existsSync(prodUserDataPath)
      ? fs.statSync(prodUserDataPath).mtimeMs
      : null;

    const allocFreePort = () =>
      new Promise<number>((resolve, reject) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => {
          const p = (s.address() as net.AddressInfo).port;
          s.close(() => resolve(p));
        });
        s.on('error', reject);
      });

    // Local mock OpenAI-compatible SSE LLM server capturing actual Tier-1 system prompts & calling write_html!
    const capturedPrompts: string[] = [];
    let mockLogoUri = 'res://vector/e2e-tea-logo';
    let mockDatasetUri = 'res://dataset/e2e-tea-menu';
    let mockSpriteUri = 'res://spritesheet/e2e-tea-sprite';
    let mockMotionUri = 'res://motion/e2e-tea-motion';

    const mockLlmServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        capturedPrompts.push(rawBody);
        let parsed: { stream?: boolean; messages?: Array<{ role?: string; tool_call_id?: string }> } = {};
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          // ignore
        }

        // Connectivity test / non-streaming call
        if (!parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-probe',
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: 'gpt-4.1',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'OK' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
            })
          );
          return;
        }

        const hasToolResult = (parsed.messages || []).some((m) => m.role === 'tool');
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        const sendSse = (obj: unknown) => {
          res.write(`data: ${JSON.stringify(obj)}\n\n`);
        };

        if (!hasToolResult) {
          const protoHtml = [
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
            '<style>body{margin:0;padding:24px;background:var(--bg,#faf9f6);color:var(--fg,#181715);font-family:var(--font-display,sans-serif)}</style>',
            '</head><body>',
            `<header style="display:flex;align-items:center;gap:12px"><img id="e2e-valid-logo" src="${mockLogoUri}" alt="茶叙" width="110" height="32"><img id="e2e-broken-res" src="res://vector/nonexistent-hallucinated-logo" alt="缺失测试" width="40" height="20"></header>`,
            `<ul id="e2e-decl-list" data-hd-dataset="${mockDatasetUri}"><li class="e2e-row"><span class="drink" data-hd-field="drinkName">占位</span> - <span class="price" data-hd-field="price">0</span></li></ul>`,
            `<div id="e2e-tpl-list" data-hd-dataset="${mockDatasetUri}"><template><article class="e2e-tpl-card"><img class="e2e-tpl-img" data-hd-field="cover" alt="茶标" width="36" height="14"><span class="e2e-tpl-origin" data-hd-field="meta.origin">产地</span></article></template></div>`,
            `<canvas id="e2e-sprite-canvas" data-hd-sprite="${mockSpriteUri}" style="width:24px;height:24px"></canvas>`,
            `<div id="e2e-canvas-motion" data-hd-motion="${mockMotionUri}" style="width:64px;height:36px"></div>`,
            '<div id="e2e-js-dataset">loading</div>',
            `<script>
window.HiDesignAssets.getDataset("${mockDatasetUri}").then(function(rows){
  if (rows && rows[0]) {
    document.getElementById("e2e-js-dataset").textContent = "JS:" + rows[0].drinkName;
  }
});
window.addEventListener("message", function(ev) {
  if (ev.data && ev.data.type === "HD_E2E_LINKAGE_PING") {
    var jsEl = document.getElementById("e2e-js-dataset");
    var rows = Array.prototype.slice.call(document.querySelectorAll("#e2e-decl-list .e2e-row")).map(function(n) {
      return (n.textContent || "").trim();
    });
    var tplOrigins = Array.prototype.slice.call(document.querySelectorAll("#e2e-tpl-list .e2e-tpl-origin")).map(function(n) {
      return (n.textContent || "").trim();
    });
    var tplImg = document.querySelector("#e2e-tpl-list .e2e-tpl-img");
    var tplBox = document.getElementById("e2e-tpl-list");
    var spriteCanvas = document.getElementById("e2e-sprite-canvas");
    var motionCanvas = document.querySelector("#e2e-canvas-motion canvas");
    var validImg = document.getElementById("e2e-valid-logo");
    var brokenImg = document.getElementById("e2e-broken-res");
    window.parent.postMessage({
      type: "HD_E2E_LINKAGE_PONG",
      jsText: jsEl ? (jsEl.textContent || "").trim() : "",
      declRows: rows,
      tplOrigins: tplOrigins,
      tplImgSrc: tplImg ? (tplImg.getAttribute("src") || "") : "",
      tplOuterHtml: tplBox ? tplBox.outerHTML : "",
      spriteSize: spriteCanvas ? (spriteCanvas.width + "x" + spriteCanvas.height) : "",
      hasMotionCanvas: Boolean(motionCanvas && motionCanvas.getAttribute("data-motion-painted") === "1"),
      validSrc: validImg ? (validImg.getAttribute("src") || "") : "",
      brokenFlag: brokenImg ? (brokenImg.getAttribute("data-hd-res-error") || "") : ""
    }, "*");
  }
});
</script>`,
            '</body></html>',
          ].join('');

          const toolArgs = JSON.stringify({
            filePath: 'index.html',
            title: '茶叙鲜茶点单台',
            label: '接入品牌套装与真实菜单数据集',
            html: protoHtml,
          });

          sendSse({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_e2e_write_1',
                      type: 'function',
                      function: { name: 'write_html', arguments: toolArgs },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
          sendSse({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 150, completion_tokens: 90, total_tokens: 240 },
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        sendSse({
          id: 'chatcmpl-2',
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '已按引用的茶叙品牌套装与真实菜单数据集生成可交互点单原型。' },
              finish_reason: null,
            },
          ],
        });
        sendSse({
          id: 'chatcmpl-2',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 180, completion_tokens: 25, total_tokens: 205 },
        });
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockLlmServer.listen(0, '127.0.0.1', () => resolve()));
    const llmPort = (mockLlmServer.address() as net.AddressInfo).port;

    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-ai-linkage-e2e-data-'));
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hd-ai-linkage-e2e-prof-'));
    const nextPort = await allocFreePort();

    const nextProc = spawn(
      process.execPath,
      ['server.mjs', '--prod', '--port', String(nextPort)],
      {
        cwd: path.join(process.cwd(), 'apps/web'),
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_OPTIONS: '--no-experimental-webstorage',
          HIDESIGN_DATA_DIR: tmpDataDir,
          HIDESIGN_NEXT_DIST_DIR: nextDistDir,
          HIDESIGN_AUTH_MODE: 'none',
          HIDESIGN_ALLOW_PRIVATE_BASE_URL: 'true',
        },
        stdio: 'ignore',
      }
    );

    let chromeProc: ReturnType<typeof spawn> | null = null;
    try {
      let ready = false;
      for (let i = 0; i < 100; i += 1) {
        try {
          const r = await fetch(`http://127.0.0.1:${nextPort}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // wait
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(ready, 'Ephemeral production server.mjs failed to become ready');

      // Configure workspace BYOK pointing to our local mock OpenAI SSE server
      const byokResp = await fetch(`http://127.0.0.1:${nextPort}/api/settings/byok`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          model: 'gpt-4.1',
          apiKey: 'sk-e2e-local-mock-key-123456',
          baseUrl: `http://127.0.0.1:${llmPort}/v1`,
          visionSupported: true,
        }),
      });
      assert.equal(byokResp.status, 200);

      // Seed SFNT Font, Dual-Polarity Logo, Dataset, and Brand Kit via live /api/resources
      const postResource = async (body: Record<string, unknown>) => {
        const r = await fetch(`http://127.0.0.1:${nextPort}/api/resources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 201);
        return ((await r.json()) as { resource: { id: string; uri: string; sha256: string } }).resource;
      };

      const seededFont = await postResource({
        kind: 'font',
        name: '茶叙测试宋刻',
        slugHint: 'e2e-tea-serif',
        dataUrl: `data:font/ttf;base64,${buildSfntFontBuffer('E2ETeaSerif', 400).toString('base64')}`,
        officialLocked: true,
      });
      const seededLogo = await postResource({
        kind: 'vector',
        name: '茶叙测试双色标',
        slugHint: 'e2e-tea-logo',
        textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 110 32"><rect width="110" height="32" rx="6" fill="#181715"/></svg>',
        darkVariantDataUrl: `data:image/svg+xml;base64,${Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 110 32"><rect width="110" height="32" rx="6" fill="#F5F4EF"/></svg>'
        ).toString('base64')}`,
        officialLocked: true,
      });
      const seededDataset = await postResource({
        kind: 'dataset',
        name: '茶叙实测菜单集',
        slugHint: 'e2e-tea-menu',
        mimeTypeHint: 'application/json',
        textContent: JSON.stringify([
          {
            sku: 'D1',
            drinkName: '雨前龙井鲜乳茶',
            price: 19,
            cover: seededLogo.uri,
            meta: { origin: '狮峰核心产区' },
          },
          {
            sku: 'D2',
            drinkName: '武夷大红袍冷萃',
            price: 21,
            cover: seededLogo.uri,
            meta: { origin: '武夷正岩产区' },
          },
        ]),
      });
      const seededSprite = await postResource({
        kind: 'spritesheet',
        name: '茶雾粒子序列帧',
        slugHint: 'e2e-tea-sprite',
        dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        spriteConfig: { frameWidth: 1, frameHeight: 1, fps: 8 },
      });
      const seededMotion = await postResource({
        kind: 'motion',
        name: '茶汤波纹Canvas动效',
        slugHint: 'e2e-tea-motion',
        mimeTypeHint: 'application/javascript',
        textContent: `const c = canvas.getContext('2d'); if (c) { c.fillStyle = '#2B5B44'; c.fillRect(0, 0, 16, 16); } canvas.setAttribute('data-motion-painted', '1'); requestAnimationFrame(function(){});`,
      });
      mockLogoUri = seededLogo.uri;
      mockDatasetUri = seededDataset.uri;
      mockSpriteUri = seededSprite.uri;
      mockMotionUri = seededMotion.uri;

      const kitResp = await fetch(`http://127.0.0.1:${nextPort}/api/resources/kits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '茶叙E2E旗舰套装',
          designSystemSlug: 'shopify',
          resourceUris: [seededFont.uri, seededLogo.uri],
          isDefault: false,
          officialLocked: true,
        }),
      });
      assert.equal(kitResp.status, 201);
      const seededKit = ((await kitResp.json()) as { brandKit: { id: string } }).brandKit;

      // Launch Headless Chromium
      let chromeStderr = '';
      let cdpPort = 0;
      chromeProc = spawn(
        browser.executablePath,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-default-browser-check',
          '--no-proxy-server',
          '--window-size=1440,920',
          ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
          `--user-data-dir=${profileDir}`,
          '--remote-debugging-port=0',
          'about:blank',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      chromeProc.stderr?.on('data', (chunk: Buffer) => {
        chromeStderr += chunk.toString('utf8');
        if (!cdpPort) {
          const m = chromeStderr.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
          if (m) cdpPort = Number(m[1]);
        }
      });

      let pageWsUrl = '';
      for (let i = 0; i < 80; i += 1) {
        if (cdpPort > 0) {
          try {
            const lr = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
            if (lr.ok) {
              const targets = (await lr.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
              const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
              if (page?.webSocketDebuggerUrl) {
                pageWsUrl = page.webSocketDebuggerUrl;
                break;
              }
            }
          } catch {
            // wait
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(pageWsUrl, 'Failed to obtain CDP WebSocket URL');

      const ws = new WebSocket(pageWsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', (e) => reject(e), { once: true });
      });

      let seq = 0;
      const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        }
      });
      const sendCdp = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((resolve, reject) => {
          const id = ++seq;
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async <T = any>(expression: string): Promise<T> => {
        const res = await sendCdp('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (res?.exceptionDetails) {
          throw new Error(`Browser JS exception: ${JSON.stringify(res.exceptionDetails)}`);
        }
        return res?.result?.value as T;
      };

      await sendCdp('Page.enable');
      await sendCdp('Runtime.enable');

      // 1. Navigate to Home `/`, open Hero `@` Resource Picker in Warm Obsidian Dark Mode, select Brand Kit + Dataset, switch startStage to '3 原型', and submit!
      await sendCdp('Page.navigate', { url: `http://127.0.0.1:${nextPort}/` });
      for (let i = 0; i < 60; i += 1) {
        const readyHome = await evalJs<boolean>(
          `Boolean(document.querySelector('[data-hidesign-hero-at-trigger="true"]'))`
        );
        if (readyHome) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      // Wait until /api/resources finishes hydrating in OpenDesignApp
      for (let i = 0; i < 40; i += 1) {
        const count = await evalJs<number>(`(() => {
          const btn = document.querySelector('[data-home-nav-section="resources"]');
          return btn && /\\(\\d+\\)/.test(btn.textContent || '') ? 1 : 0;
        })()`);
        if (count > 0) break;
        await new Promise((r) => setTimeout(r, 120));
      }

      const heroKickoffState = await evalJs<{
        popoverOpened: boolean;
        darkPopoverBg: string;
        chipCount: number;
      }>(`(async () => {
        document.documentElement.setAttribute('data-studio-theme', 'dark');
        await new Promise((r) => setTimeout(r, 60));
        const atBtn = document.querySelector('[data-hidesign-hero-at-trigger="true"]');
        if (!atBtn) return { popoverOpened: false, darkPopoverBg: '', chipCount: 0 };
        atBtn.click();
        await new Promise((r) => setTimeout(r, 80));
        const pop = document.querySelector('[data-hero-at-popover="true"]');
        const darkPopoverBg = pop ? getComputedStyle(pop).backgroundColor : '';
        const kitOption = document.querySelector('[data-hero-at-brand-kit="${seededKit.id}"]');
        if (kitOption) kitOption.click();
        await new Promise((r) => setTimeout(r, 60));

        // Re-open @ picker and also attach the unmounted dataset resource!
        atBtn.click();
        await new Promise((r) => setTimeout(r, 80));
        const dsOption = document.querySelector('[data-hero-at-resource="${seededDataset.uri}"]');
        if (dsOption) dsOption.click();
        await new Promise((r) => setTimeout(r, 60));

        const chips = document.querySelectorAll('[data-hero-context-chip]');
        // Switch start stage to "3 原型" so Turn 1 directly generates the Stage 3 interactive prototype
        const stageBtns = Array.from(document.querySelectorAll('form button[type="button"]'));
        const protoStageBtn = stageBtns.find((b) => /3\\s*原型|3\\s*Prototype/i.test(b.textContent || ''));
        if (protoStageBtn) protoStageBtn.click();
        await new Promise((r) => setTimeout(r, 40));

        const ta = document.querySelector('form textarea');
        if (ta) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
          setter?.call(ta, '构建茶叙鲜茶点单首页');
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        await new Promise((r) => setTimeout(r, 40));
        const submitBtn = document.querySelector('form button[type="submit"]');
        if (submitBtn) submitBtn.click();

        return {
          popoverOpened: Boolean(pop),
          darkPopoverBg,
          chipCount: chips.length,
        };
      })()`);

      assert.equal(heroKickoffState.popoverOpened, true, 'Hero @ picker popover must open on click');
      assert.notEqual(
        heroKickoffState.darkPopoverBg,
        'rgb(255, 255, 255)',
        'Hero @ picker popover must honor Warm Obsidian Dark Mode'
      );
      assert.equal(heroKickoffState.chipCount, 2, 'Hero composer must render both @BrandKit and @Dataset chips');

      // Wait for mock LLM turn to finish and Stage 3 prototype iframe to mount & hydrate!
      let iframeOutcome: {
        ready: boolean;
        jsDatasetText: string;
        declRowsText: string;
        tplOriginsText: string;
        tplImgHydrated: boolean;
        tplOuterHtml: string;
        spriteSize: string;
        hasMotionCanvas: boolean;
        validLogoHydrated: boolean;
        brokenImgErrorFlag: string;
        telemetryBrokenAssets: string[];
      } = {
        ready: false,
        jsDatasetText: '',
        declRowsText: '',
        tplOriginsText: '',
        tplImgHydrated: false,
        tplOuterHtml: '',
        spriteSize: '',
        hasMotionCanvas: false,
        validLogoHydrated: false,
        brokenImgErrorFlag: '',
        telemetryBrokenAssets: [],
      };

      for (let i = 0; i < 90; i += 1) {
        iframeOutcome = await evalJs<typeof iframeOutcome>(`(async () => {
          const iframes = Array.from(document.querySelectorAll('iframe'));
          if (iframes.length === 0) {
            return {
              ready: false,
              jsDatasetText: '',
              declRowsText: '',
              tplOriginsText: '',
              tplImgHydrated: false,
              tplOuterHtml: '',
              spriteSize: '',
              hasMotionCanvas: false,
              validLogoHydrated: false,
              brokenImgErrorFlag: '',
              telemetryBrokenAssets: [],
            };
          }
          const pong = await new Promise((resolve) => {
            const timer = setTimeout(() => {
              window.removeEventListener('message', onPong);
              resolve(null);
            }, 350);
            function onPong(ev) {
              if (ev.data && ev.data.type === 'HD_E2E_LINKAGE_PONG') {
                clearTimeout(timer);
                window.removeEventListener('message', onPong);
                resolve({ data: ev.data, source: ev.source });
              }
            }
            window.addEventListener('message', onPong);
            for (const f of iframes) {
              try { f.contentWindow?.postMessage({ type: 'HD_E2E_LINKAGE_PING' }, '*'); } catch {}
            }
          });
          const tplImgSrc = pong ? String(pong.data.tplImgSrc || '') : '';
          const tplImgReady =
            (tplImgSrc.startsWith('data:image/svg+xml') || tplImgSrc.startsWith('blob:')) &&
            !tplImgSrc.startsWith('data:image/gif');
          if (
            !pong ||
            !String(pong.data.jsText || '').startsWith('JS:') ||
            !Array.isArray(pong.data.declRows) ||
            pong.data.declRows.length < 2 ||
            !Array.isArray(pong.data.tplOrigins) ||
            pong.data.tplOrigins.length < 2 ||
            !tplImgReady ||
            pong.data.spriteSize !== '1x1' ||
            !pong.data.hasMotionCanvas ||
            pong.data.brokenFlag !== '1'
          ) {
            return {
              ready: false,
              jsDatasetText: pong ? String(pong.data.jsText || '') : '',
              declRowsText: pong && Array.isArray(pong.data.declRows) ? pong.data.declRows.join(' | ') : '',
              tplOriginsText: pong && Array.isArray(pong.data.tplOrigins) ? pong.data.tplOrigins.join(' | ') : '',
              tplImgHydrated: tplImgReady,
              tplOuterHtml: pong ? String(pong.data.tplOuterHtml || '') : '',
              spriteSize: pong ? String(pong.data.spriteSize || '') : '',
              hasMotionCanvas: Boolean(pong && pong.data.hasMotionCanvas),
              validLogoHydrated: false,
              brokenImgErrorFlag: pong ? String(pong.data.brokenFlag || '') : '',
              telemetryBrokenAssets: [],
            };
          }
          const telemetryAssets = await new Promise((resolve) => {
            const reqId = 'e2e-ff-' + Date.now();
            const timer = setTimeout(() => {
              window.removeEventListener('message', onAudit);
              resolve([]);
            }, 1200);
            function onAudit(ev) {
              if (
                ev.data &&
                ev.data.type === 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY' &&
                ev.data.requestId === reqId
              ) {
                clearTimeout(timer);
                window.removeEventListener('message', onAudit);
                resolve(ev.data.telemetry?.blockedOrBrokenAssets || []);
              }
            }
            window.addEventListener('message', onAudit);
            for (const f of iframes) {
              try {
                f.contentWindow?.postMessage(
                  { type: 'HIDESIGN_RUN_FIRST_FRAME_AUDIT', requestId: reqId },
                  '*'
                );
              } catch {}
            }
          });
          const validSrc = String(pong.data.validSrc || '');
          return {
            ready: true,
            jsDatasetText: String(pong.data.jsText || ''),
            declRowsText: pong.data.declRows.join(' | '),
            tplOriginsText: pong.data.tplOrigins.join(' | '),
            tplImgHydrated: tplImgReady,
            tplOuterHtml: String(pong.data.tplOuterHtml || ''),
            spriteSize: String(pong.data.spriteSize || ''),
            hasMotionCanvas: Boolean(pong.data.hasMotionCanvas),
            validLogoHydrated: validSrc.startsWith('data:image/svg+xml') || validSrc.startsWith('blob:'),
            brokenImgErrorFlag: String(pong.data.brokenFlag || ''),
            telemetryBrokenAssets: telemetryAssets,
          };
        })()`);
        if (iframeOutcome.ready) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      assert.equal(iframeOutcome.ready, true, 'Stage 3 prototype iframe must hydrate generated HTML');
      assert.equal(iframeOutcome.jsDatasetText, 'JS:雨前龙井鲜乳茶');
      assert.match(iframeOutcome.declRowsText, /雨前龙井鲜乳茶 - 19 \| 武夷大红袍冷萃 - 21/);
      assert.equal(
        iframeOutcome.tplOriginsText,
        '狮峰核心产区 | 武夷正岩产区',
        'HTML5 <template> inside [data-hd-dataset] must unwrap and resolve nested dot-path data-hd-field="meta.origin"'
      );
      assert.equal(iframeOutcome.tplImgHydrated, true, '<img data-hd-field="cover"> with res:// URI must hydrate cleanly');
      const dehydratedTplHtml = dehydrateSandboxRuntimeDomHtml(iframeOutcome.tplOuterHtml);
      assert.match(
        dehydratedTplHtml,
        /<template><article class="e2e-tpl-card">[\s\S]*<\/article><\/template>/,
        'Direct Edit dehydrateSandboxRuntimeDomHtml must restore original <template> markup without baking cloned dataset rows'
      );
      assert.equal(
        dehydratedTplHtml.includes('狮峰核心产区'),
        false,
        'Dehydrated [data-hd-dataset] source must not bake hydrated dataset row copy'
      );
      assert.equal(
        iframeOutcome.spriteSize,
        '1x1',
        'Unattributed <canvas data-hd-sprite> must size to sprite frameWidth x frameHeight (1x1) rather than HTML5 default 300x150'
      );
      assert.equal(
        iframeOutcome.hasMotionCanvas,
        true,
        '[data-hd-motion] must mount and execute canvas-format motion resource'
      );
      assert.equal(iframeOutcome.validLogoHydrated, true);
      assert.equal(iframeOutcome.brokenImgErrorFlag, '1');
      assert.ok(
        iframeOutcome.telemetryBrokenAssets.some((m) =>
          m.includes('res://vector/nonexistent-hallucinated-logo')
        ),
        'First-frame telemetry must report broken res://vector/nonexistent-hallucinated-logo'
      );
      assert.equal(
        iframeOutcome.telemetryBrokenAssets.some((m) => m.includes(seededLogo.uri)),
        false,
        'First-frame telemetry must NEVER false-fire on valid hydrated res:// images'
      );

      // Verify Turn 1 LLM wire request actually carried Tier-1 contracts for @mentioned Brand Kit (E2ETeaSerif + shopify DS) & @Dataset!
      assert.ok(capturedPrompts.length >= 2, 'Expected at least 2 LLM requests (tool call + tool result)');
      const turn1WirePayload = capturedPrompts[0]!;
      assert.match(turn1WirePayload, /茶叙E2E旗舰套装/, 'Turn 1 system prompt must mount @mentioned Brand Kit');
      assert.match(turn1WirePayload, /E2ETeaSerif/, 'Turn 1 system prompt must inject SFNT fontFamily');
      assert.match(turn1WirePayload, /雨前龙井鲜乳茶/, 'Turn 1 system prompt must inject @mentioned dataset sampleRows');

      ws.close();
    } finally {
      if (chromeProc) {
        chromeProc.kill('SIGTERM');
      }
      nextProc.kill('SIGTERM');
      await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
      await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
      await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);

      // Verify live user .hidesign-data was NEVER touched!
      if (prodUserDataMtimeBefore !== null && fs.existsSync(prodUserDataPath)) {
        assert.equal(
          fs.statSync(prodUserDataPath).mtimeMs,
          prodUserDataMtimeBefore,
          'E2E test must NEVER modify workspace .hidesign-data/projects.json'
        );
      }
    }
  }
);
