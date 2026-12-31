import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import test from 'node:test';
import { MockLanguageModelV1, simulateReadableStream } from 'ai/test';
import {
  applyDesignTweaksPatch,
  applyProjectPatch,
  buildSnapshotResourceLock,
  coalesceProjectPatchPayloads,
  computeProjectPatch,
  deleteScreenFromProject,
  mergeAgentResultIntoLatestProject,
  mergeProductGraphThreeWay,
  mergeRefreshedProjectSummaries,
  registerEnglishExactCatalog,
  stripProjectForListSummary,
  toProjectListSummary,
  toProjectSummaryDescriptor,
  ZH_TO_EN_EXACT,
  type ProjectRecord,
} from '../packages/shared/src/index';
import {
  closePgDb,
  createWorkspaceBrandAsset,
  createWorkspaceResource,
  flushPendingProjectStoreWrites,
  getCasBlobBuffer,
  getCustomDsRecord,
  getPgDb,
  getProjectById,
  listWorkspaceBrandKits,
  listWorkspaceResources,
  registerUser,
  restoreArchivedResourceBundle,
  saveProject,
  SESSION_COOKIE_NAME,
  updateWorkspaceResource,
  upsertCustomDsRecord,
  upsertWorkspaceBrandKit,
} from '../packages/db/src/index';
import { streamCloudDesignAgent } from '../packages/agent-core/src/index';
import { buildStandaloneInlinedHtml } from '../apps/web/src/lib/exporters';
import {
  buildInlineExportResourceBundle,
  loadResolvedProjectResourceClosure,
} from '../apps/web/src/lib/resourceExportCompiler';
import {
  API_BODY_LIMIT_RESOURCES_BYTES,
  resolveApiBodyLimitBytes,
} from '../apps/web/src/lib/requestBodyLimit';
// @ts-expect-error server.mjs is plain ESM JS
import { resolveServerApiBodyLimitBytes } from '../apps/web/server.mjs';
import { GET as projectExportGet } from '../apps/web/app/api/projects/[id]/export/route';
import { POST as aiTranspilePost } from '../apps/web/app/api/projects/[id]/export/ai-transpile/route';
import { PUT as projectPatchPut } from '../apps/web/app/api/projects/[id]/route';
import { POST as projectImportPost } from '../apps/web/app/api/projects/import/route';
import { GET as resourcesListGet } from '../apps/web/app/api/resources/route';
import { GET as resourceBlobGet } from '../apps/web/app/api/resources/blob/[sha256]/route';
import { buildCompactProjectSyncPatch } from '../apps/web/src/lib/collabHub';

registerEnglishExactCatalog(ZH_TO_EN_EXACT);

async function withIsolatedEnv(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<void>
): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-res-closure-fix-'));
  const saved = new Map<string, string | undefined>();
  const keys = new Set([
    'HIDESIGN_DATA_DIR',
    'DATABASE_URL',
    'HIDESIGN_AUTH_MODE',
    'HIDESIGN_ALLOW_SIGNUP',
    'HIDESIGN_ENCRYPTION_KEY',
    ...Object.keys(overrides),
  ]);
  for (const k of keys) saved.set(k, process.env[k]);

  process.env.HIDESIGN_DATA_DIR = tmpDir;
  delete process.env.DATABASE_URL;
  process.env.HIDESIGN_AUTH_MODE = 'none';
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  try {
    await closePgDb();
    await fn(tmpDir);
  } finally {
    await flushPendingProjectStoreWrites(tmpDir).catch(() => undefined);
    await closePgDb();
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function buildMinimalSfntTtf(familyName: string, weight = 400): Buffer {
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

  const utf16 = Buffer.alloc(familyName.length * 2);
  for (let i = 0; i < familyName.length; i += 1) {
    utf16.writeUInt16BE(familyName.charCodeAt(i), i * 2);
  }
  const nameHeader = Buffer.alloc(18);
  nameHeader.writeUInt16BE(0, 0);
  nameHeader.writeUInt16BE(1, 2);
  nameHeader.writeUInt16BE(18, 4);
  nameHeader.writeUInt16BE(3, 6);
  nameHeader.writeUInt16BE(1, 8);
  nameHeader.writeUInt16BE(0x0409, 10);
  nameHeader.writeUInt16BE(1, 12);
  nameHeader.writeUInt16BE(utf16.length, 14);
  nameHeader.writeUInt16BE(0, 16);
  const nameTbl = Buffer.concat([nameHeader, utf16]);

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
    const pad = (4 - (t.data.length % 4)) % 4;
    const chunk = pad > 0 ? Buffer.concat([t.data, Buffer.alloc(pad)]) : t.data;
    chunks.push(chunk);
    offset += chunk.length;
  });
  return Buffer.concat(chunks);
}

function buildMinimalPngBuffer(width: number, height: number, seedByte = 0x5a): Buffer {
  const buf = Buffer.alloc(48, seedByte);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function buildMinimalWavBuffer(durationMs = 200, sampleRate = 22050): Buffer {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes, 0);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((i / sampleRate) * Math.PI * 2 * 520) * 16000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function parseZipEntriesBinary(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const out = new Map<string, Uint8Array>();
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const method = view.getUint16(offset + 8, true);
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    const payload = bytes.subarray(dataStart, dataStart + compSize);
    const raw =
      method === 8 ? new Uint8Array(inflateRawSync(Buffer.from(payload))) : payload;
    out.set(name, raw);
    offset = dataStart + compSize;
  }
  return out;
}

function makeBaseProject(id: string, workspaceId: string): ProjectRecord {
  return {
    id,
    workspaceId,
    name: 'Aurora Tea Commerce',
    slug: 'aurora-tea-commerce',
    activeStage: 'idea',
    activeScreenFilePath: 'index.html',
    shareSlug: `share-${id}`,
    sketchSceneJson: JSON.stringify({ elements: [], appState: null, files: {} }),
    productGraph: {
      brief: '新中式茶饮品牌旗舰点单体验',
      activeTensionId: 'dir-1',
      tensionCards: [
        {
          id: 'dir-1',
          title: '东方雅集旗舰',
          tagline: '高对比视觉与15秒快取下单',
          persona: '都市精品消费者',
          differentiator: '品牌字体与双极性标志贯穿全链路',
          accentHint: '#0f766e',
          recommendedDesignSystem: 'claude',
        },
      ],
      genuiSurfaces: [],
      designSystemSlug: 'claude',
      wireframeTemplateSlug: 'wireframe-sketch',
      prototypeTemplateSlug: 'web-prototype',
      tweaks: {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
        themePolarity: 'auto',
      },
      screens: [
        {
          id: 'scr-home',
          code: '01',
          title: '首页',
          route: '/',
          filePath: 'index.html',
          purpose: '品牌主页与快取点单',
        },
      ],
    },
    files: {},
    versions: [],
    comments: [],
    critiques: [],
    messages: [],
    updatedAt: '2026-12-31T01:00:00.000Z',
  };
}

test('Defect (1): 3-Stage AI bind_project_resources + write_html/delete/rename preserve brandKitId, boundResourceUris, DS switch & resourceLock across mergeAgentResultIntoLatestProject', async () => {
  await withIsolatedEnv({}, async () => {
    const wsId = 'ws-merge-3stage';

    const logoRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: 'Aurora Mark',
      slugHint: 'aurora-mark',
      textContent:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><path d="M8 6h24v20H8z" fill="#0f766e"/></svg>',
      darkVariantDataUrl: `data:image/svg+xml;base64,${Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><path d="M8 6h24v20H8z" fill="#5eead4"/></svg>',
        'utf8'
      ).toString('base64')}`,
      licenseType: 'enterprise-licensed',
    });
    const fontRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: 'AuroraDisplay',
      slugHint: 'aurora-display',
      buffer: buildMinimalSfntTtf('AuroraDisplay', 600),
      fontFamily: 'AuroraDisplay',
      fontWeight: '600',
    });
    const skillRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'skill',
      name: 'Tea Copywriting Skill',
      slugHint: 'tea-copy-skill',
      textContent: '# Tea Copywriting\n- Keep headlines crisp and sensory.',
    });
    const glossaryRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'glossary',
      name: 'Tea Glossary',
      slugHint: 'tea-glossary',
      textContent: JSON.stringify({ entries: [{ term: '芝士茗茶', translation: 'Cheese Tea' }] }),
      mimeTypeHint: 'application/json',
    });
    const stencilRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'stencil',
      name: 'Order Bar Stencil',
      slugHint: 'order-bar-stencil',
      textContent: JSON.stringify({
        type: 'excalidraw',
        version: 2,
        elements: [{ id: 'st-1', type: 'rectangle', x: 0, y: 0, width: 320, height: 64 }],
      }),
      mimeTypeHint: 'application/json',
    });
    const datasetRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'dataset',
      name: 'Seasonal Drinks',
      slugHint: 'seasonal-drinks',
      textContent: JSON.stringify([
        { id: 'd1', name: '竹露龙井', badge: logoRes.uri },
      ]),
      mimeTypeHint: 'application/json',
    });
    const legacyBannerRes = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'image',
      name: 'Legacy Banner',
      slugHint: 'legacy-banner',
      buffer: buildMinimalPngBuffer(240, 120, 0x31),
    });

    const brandKit = await upsertWorkspaceBrandKit({
      workspaceId: wsId,
      name: 'Aurora Official Kit',
      slugHint: 'aurora-official',
      designSystemSlug: 'stripe',
      resourceUris: [logoRes.uri, fontRes.uri],
    });

    // 1. Stage 1 (Idea): AI calls bind_project_resources while user concurrently bound glossaryRes on server
    const ideaBase = makeBaseProject('proj-s1', wsId);
    let ideaStep = 0;
    const ideaModel = new MockLanguageModelV1({
      doStream: async () => {
        ideaStep += 1;
        if (ideaStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-idea-bind',
                  toolName: 'bind_project_resources',
                  args: JSON.stringify({
                    brandKitId: brandKit.id,
                    addResourceUris: [skillRes.uri],
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 120, completionTokens: 60 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已在想法阶段挂载 Aurora 品牌套装与文案技能。' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 140, completionTokens: 25 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const ideaRun = await streamCloudDesignAgent(
      structuredClone(ideaBase),
      { projectId: ideaBase.id, stage: 'idea', prompt: '挂载 Aurora 品牌套装与文案技能' },
      () => {},
      undefined,
      { model: ideaModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );

    const ideaLatestConcurrent = structuredClone(ideaBase);
    ideaLatestConcurrent.productGraph.boundResourceUris = [glossaryRes.uri];
    ideaLatestConcurrent.resourceLock = { [glossaryRes.uri]: glossaryRes.sha256 };

    const mergedIdea = mergeAgentResultIntoLatestProject(
      ideaLatestConcurrent,
      ideaRun.project,
      'idea',
      ideaBase
    );
    assert.equal(mergedIdea.productGraph.brandKitId, brandKit.id);
    assert.equal(mergedIdea.productGraph.designSystemSlug, 'stripe');
    assert.equal(mergedIdea.productGraph.designSystemLocked, true);
    assert.deepEqual(
      new Set(mergedIdea.productGraph.boundResourceUris),
      new Set([glossaryRes.uri, skillRes.uri]),
      'Idea 3-way merge must compose concurrent user & AI boundResourceUris'
    );
    assert.equal(mergedIdea.resourceLock?.[logoRes.uri], logoRes.sha256);
    assert.equal(mergedIdea.resourceLock?.[fontRes.uri], fontRes.sha256);
    assert.equal(mergedIdea.resourceLock?.[skillRes.uri], skillRes.sha256);
    assert.equal(mergedIdea.resourceLock?.[glossaryRes.uri], glossaryRes.sha256);

    // 2. Stage 2 (Sketch): AI calls bind_project_resources (switching DS via Brand Kit) — test WITH and WITHOUT baseBeforeRun!
    const sketchBase = makeBaseProject('proj-s2', wsId);
    sketchBase.activeStage = 'sketch';
    sketchBase.productGraph.tweaks.accentColor = '#ff0055';
    let sketchStep = 0;
    const sketchModel = new MockLanguageModelV1({
      doStream: async () => {
        sketchStep += 1;
        if (sketchStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-sketch-bind',
                  toolName: 'bind_project_resources',
                  args: JSON.stringify({
                    brandKitId: brandKit.id,
                    addResourceUris: [stencilRes.uri],
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 120, completionTokens: 60 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '草图阶段已挂载品牌套装与组件模具。' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 140, completionTokens: 20 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const sketchRun = await streamCloudDesignAgent(
      structuredClone(sketchBase),
      { projectId: sketchBase.id, stage: 'sketch', prompt: '在草图阶段绑定 Aurora 品牌套装' },
      () => {},
      undefined,
      { model: sketchModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );

    const mergedSketchWithBase = mergeAgentResultIntoLatestProject(
      structuredClone(sketchBase),
      sketchRun.project,
      'sketch',
      sketchBase
    );
    assert.equal(mergedSketchWithBase.productGraph.brandKitId, brandKit.id);
    assert.equal(mergedSketchWithBase.productGraph.designSystemSlug, 'stripe');
    assert.equal(mergedSketchWithBase.productGraph.designSystemLocked, true);
    assert.equal(mergedSketchWithBase.productGraph.tweaks.accentColor, undefined);
    assert.deepEqual(mergedSketchWithBase.productGraph.boundResourceUris, [stencilRes.uri]);
    assert.equal(mergedSketchWithBase.resourceLock?.[stencilRes.uri], stencilRes.sha256);

    const mergedSketchWithoutBase = mergeAgentResultIntoLatestProject(
      structuredClone(sketchBase),
      sketchRun.project,
      'sketch'
    );
    assert.equal(mergedSketchWithoutBase.productGraph.brandKitId, brandKit.id);
    assert.equal(mergedSketchWithoutBase.productGraph.designSystemSlug, 'stripe');
    assert.equal(mergedSketchWithoutBase.productGraph.designSystemLocked, true);
    assert.deepEqual(mergedSketchWithoutBase.productGraph.boundResourceUris, [stencilRes.uri]);
    assert.equal(mergedSketchWithoutBase.resourceLock?.[logoRes.uri], logoRes.sha256);

    // 3. Stage 3 (Prototype): AI calls bind_project_resources + write_html + delete_html, preserving snapshot resourceLock & pruning deleted screen's orphan lock!
    const protoBase = makeBaseProject('proj-s3', wsId);
    protoBase.activeStage = 'prototype';
    protoBase.files = {
      'index.html': '<!doctype html><html><body>Old Home</body></html>',
      'legacy.html': `<!doctype html><html><body><img src="${legacyBannerRes.uri}" alt="Legacy"></body></html>`,
    };
    protoBase.productGraph.screens = [
      { id: 'scr-home', code: '01', title: '首页', route: '/', filePath: 'index.html', purpose: '主页' },
      { id: 'scr-leg', code: '02', title: '旧活动', route: '/legacy', filePath: 'legacy.html', purpose: '旧活动页' },
    ];
    protoBase.resourceLock = {
      [legacyBannerRes.uri]: legacyBannerRes.sha256,
    };

    let protoStep = 0;
    const protoModel = new MockLanguageModelV1({
      doStream: async () => {
        protoStep += 1;
        if (protoStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-proto-bind',
                  toolName: 'bind_project_resources',
                  args: JSON.stringify({
                    brandKitId: brandKit.id,
                    addResourceUris: [datasetRes.uri],
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-proto-write',
                  toolName: 'write_html',
                  args: JSON.stringify({
                    filePath: 'index.html',
                    title: 'Aurora 旗舰店',
                    label: '接入 Aurora 品牌套装重写旗舰店首页',
                    html: `<!doctype html><html lang="zh-CN"><head><style>body{background:var(--bg);color:var(--fg);font-family:"AuroraDisplay",sans-serif;line-height:1.6}</style></head><body><header style="display:flex;align-items:center;gap:12px"><img src="${logoRes.uri}" alt="Aurora" width="120" height="32"></header><main id="drinks"></main><script>fetch("${datasetRes.uri}").then(r=>r.json()).then(d=>{document.getElementById("drinks").textContent=d[0].name;});</script></body></html>`,
                  }),
                },
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-proto-del',
                  toolName: 'delete_html',
                  args: JSON.stringify({
                    filePath: 'legacy.html',
                    reason: '清理过期活动页',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 240, completionTokens: 180 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: '已完成 Aurora 旗舰店首页构建并清理旧活动页。' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 260, completionTokens: 30 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });

    const protoRun = await streamCloudDesignAgent(
      structuredClone(protoBase),
      { projectId: protoBase.id, stage: 'prototype', prompt: '绑定 Aurora 套装重写首页并删除旧活动页' },
      () => {},
      undefined,
      { model: protoModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );

    const mergedProto = mergeAgentResultIntoLatestProject(
      structuredClone(protoBase),
      protoRun.project,
      'prototype',
      protoBase
    );
    assert.equal(mergedProto.productGraph.brandKitId, brandKit.id);
    assert.equal(mergedProto.productGraph.designSystemSlug, 'stripe');
    assert.equal(mergedProto.productGraph.designSystemLocked, true);
    assert.deepEqual(mergedProto.productGraph.boundResourceUris, [datasetRes.uri]);
    assert.equal(mergedProto.resourceLock?.[logoRes.uri], logoRes.sha256);
    assert.equal(mergedProto.resourceLock?.[datasetRes.uri], datasetRes.sha256);
    assert.equal(
      mergedProto.resourceLock?.[legacyBannerRes.uri],
      undefined,
      'Deleting legacy.html must prune unreferenced legacy-banner from active project.resourceLock'
    );

    // Crucially verify ArtifactVersionRecord snapshots retained their resourceLock through mergeVersionsDedup!
    const homeVer = [...mergedProto.versions]
      .reverse()
      .find((v) => v.kind === 'prototype_html' && v.filePath === 'index.html');
    assert.ok(homeVer, 'Expected newly created index.html snapshot');
    assert.equal(
      homeVer?.resourceLock?.[logoRes.uri],
      logoRes.sha256,
      'sanitizeNewVersionRecord inside mergeVersionsDedup must preserve snapshot resourceLock'
    );
    const legacyBackupVer = mergedProto.versions.find(
      (v) => v.kind === 'prototype_html' && v.filePath === 'legacy.html'
    );
    assert.equal(
      legacyBackupVer?.resourceLock?.[legacyBannerRes.uri],
      legacyBannerRes.sha256,
      'Historical backup snapshot of deleted legacy.html must retain its pinned legacy-banner resourceLock'
    );

    // Also verify pure screen rename preserves surviving resourceLock entries
    const renameBase = structuredClone(mergedProto);
    const renameRun = structuredClone(mergedProto);
    renameRun.files = { 'storefront.html': renameBase.files['index.html']! };
    renameRun.activeScreenFilePath = 'storefront.html';
    renameRun.productGraph.screens = [
      { ...renameBase.productGraph.screens[0]!, filePath: 'storefront.html', route: '/storefront' },
    ];
    const mergedAfterRename = mergeAgentResultIntoLatestProject(
      renameBase,
      renameRun,
      'prototype',
      renameBase
    );
    assert.equal(mergedAfterRename.resourceLock?.[logoRes.uri], logoRes.sha256);
    assert.equal(mergedAfterRename.resourceLock?.[datasetRes.uri], datasetRes.sha256);
  });
});

test('Defect (2): Unbinding brandKitId, clearing customFontDisplay/Body, clearing boundResourceUris & clearing resourceLock never resurrect across applyProjectPatch, coalesceProjectPatchPayloads, mergeProductGraphThreeWay & mergeRefreshedProjectSummaries', () => {
  const serverInitial = makeBaseProject('proj-clear-1', 'ws-clear');
  serverInitial.productGraph.brandKitId = 'kit-aurora-1';
  serverInitial.productGraph.boundResourceUris = ['res://skill/copy', 'res://vector/mark'];
  serverInitial.productGraph.tweaks = applyDesignTweaksPatch(serverInitial.productGraph.tweaks, {
    customFontDisplay: 'AuroraDisplay',
    customFontDisplayUri: 'res://font/aurora-display',
    customFontBody: 'AuroraSans',
    customFontBodyUri: 'res://font/aurora-sans',
  });
  serverInitial.resourceLock = {
    'res://vector/mark': 'a'.repeat(64),
    'res://font/aurora-display': 'b'.repeat(64),
  };

  // 1. Client unbinds brandKitId, clears boundResourceUris, clears custom fonts, and clears resourceLock
  const clientNext: ProjectRecord = {
    ...structuredClone(serverInitial),
    resourceLock: undefined,
    productGraph: {
      ...structuredClone(serverInitial.productGraph),
      brandKitId: undefined,
      boundResourceUris: [],
      tweaks: applyDesignTweaksPatch(serverInitial.productGraph.tweaks, {
        customFontDisplay: null,
        customFontDisplayUri: null,
        customFontBody: '',
        customFontBodyUri: '',
      }),
    },
  };

  // Simulate real JSON wire serialization (drops undefined keys!) + concurrent teammate brief edit on server
  const rawPatch = computeProjectPatch(serverInitial, clientNext);
  assert.ok(
    rawPatch.clearedProjectKeys?.includes('resourceLock'),
    'computeProjectPatch must emit resourceLock in clearedProjectKeys when cleared'
  );
  const wirePatch = JSON.parse(JSON.stringify(rawPatch));

  const concurrentServer = structuredClone(serverInitial);
  concurrentServer.productGraph.brief = '并发同事更新后的简报';

  const applied = applyProjectPatch(concurrentServer, wirePatch);
  assert.equal(applied.productGraph.brief, '并发同事更新后的简报');
  assert.equal('brandKitId' in applied.productGraph, false, 'Unbound brandKitId must not resurrect');
  assert.equal(
    'boundResourceUris' in applied.productGraph,
    false,
    'Cleared boundResourceUris must not resurrect'
  );
  assert.equal('customFontDisplay' in applied.productGraph.tweaks, false);
  assert.equal('customFontDisplayUri' in applied.productGraph.tweaks, false);
  assert.equal('customFontBody' in applied.productGraph.tweaks, false);
  assert.equal('customFontBodyUri' in applied.productGraph.tweaks, false);
  assert.equal('resourceLock' in applied, false, 'Cleared resourceLock must not resurrect');

  // 2. Direct partial PUT with null / '' tombstones (without baseProductGraph)
  const nullTombstoneApplied = applyProjectPatch(serverInitial, {
    resourceLock: null as unknown as undefined,
    productGraph: {
      brandKitId: null as unknown as undefined,
      boundResourceUris: null as unknown as undefined,
    } as unknown as ProjectRecord['productGraph'],
  });
  assert.equal('brandKitId' in nullTombstoneApplied.productGraph, false);
  assert.equal('boundResourceUris' in nullTombstoneApplied.productGraph, false);
  assert.equal('resourceLock' in nullTombstoneApplied, false);

  // 3. Coalescing patches: set lock -> clear lock -> stays cleared; clear lock -> re-set lock -> keeps new lock
  const patchSet = computeProjectPatch(makeBaseProject('proj-clear-1', 'ws-clear'), serverInitial);
  const patchClear = computeProjectPatch(serverInitial, clientNext);
  const coalescedClear = coalesceProjectPatchPayloads([patchSet, patchClear]);
  assert.ok(coalescedClear.clearedProjectKeys?.includes('resourceLock'));
  assert.equal('resourceLock' in coalescedClear, false);
  const afterCoalescedClear = applyProjectPatch(serverInitial, JSON.parse(JSON.stringify(coalescedClear)));
  assert.equal('resourceLock' in afterCoalescedClear, false);

  const patchRelock = computeProjectPatch(clientNext, {
    ...clientNext,
    resourceLock: { 'res://vector/new': 'c'.repeat(64) },
  });
  const coalescedRelock = coalesceProjectPatchPayloads([patchClear, patchRelock]);
  assert.equal(coalescedRelock.clearedProjectKeys?.includes('resourceLock') ?? false, false);
  assert.equal(coalescedRelock.resourceLock?.['res://vector/new'], 'c'.repeat(64));

  // 4. Coherent pair merge in mergeProductGraphThreeWay prevents torn (customFontDisplay, customFontDisplayUri) state
  const baseNoUri = structuredClone(serverInitial.productGraph);
  baseNoUri.tweaks = {
    ...baseNoUri.tweaks,
    customFontDisplay: 'LegacyFontNameOnly',
    customFontDisplayUri: undefined,
  };
  delete baseNoUri.tweaks.customFontDisplayUri;

  const curWithUri = structuredClone(baseNoUri);
  curWithUri.tweaks.customFontDisplay = 'ServerFont';
  curWithUri.tweaks.customFontDisplayUri = 'res://font/server-font';
  curWithUri.boundResourceUris = ['res://skill/copy', 'res://vector/mark', 'res://audio/chime'];

  const incClearedDisplayAndRemovedMark = structuredClone(baseNoUri);
  delete incClearedDisplayAndRemovedMark.tweaks.customFontDisplay;
  delete incClearedDisplayAndRemovedMark.tweaks.customFontDisplayUri;
  incClearedDisplayAndRemovedMark.boundResourceUris = ['res://skill/copy'];

  const threeWayGraph = mergeProductGraphThreeWay(
    baseNoUri,
    curWithUri,
    incClearedDisplayAndRemovedMark
  );
  assert.equal('customFontDisplay' in threeWayGraph.tweaks, false);
  assert.equal(
    'customFontDisplayUri' in threeWayGraph.tweaks,
    false,
    'Clearing display font must never leave an orphan customFontDisplayUri from currentGraph'
  );
  assert.deepEqual(threeWayGraph.boundResourceUris, ['res://skill/copy', 'res://audio/chime']);

  // 5. Summary projection + mergeRefreshedProjectSummaries syncs unbound brandKitId, boundResourceUris & cleared resourceLock
  const summaryWithLock = toProjectListSummary(serverInitial);
  assert.deepEqual(summaryWithLock.resourceLock, serverInitial.resourceLock);
  const descriptor = toProjectSummaryDescriptor(summaryWithLock);
  assert.equal('resourceLock' in (descriptor as Record<string, unknown>), false);
  const cardStub = stripProjectForListSummary(summaryWithLock);
  assert.deepEqual(cardStub.resourceLock, serverInitial.resourceLock);

  const serverClearedNewer: ProjectRecord = {
    ...structuredClone(applied),
    updatedAt: '2026-12-31T03:00:00.000Z',
  };
  const serverSummaryShell = stripProjectForListSummary(toProjectListSummary(serverClearedNewer));
  const refreshed = mergeRefreshedProjectSummaries([serverInitial], [serverSummaryShell], {
    openProjectIds: [serverInitial.id],
  });
  const openMerged = refreshed.projects[0]!;
  assert.equal('brandKitId' in openMerged.productGraph, false);
  assert.equal('boundResourceUris' in openMerged.productGraph, false);
  assert.equal('resourceLock' in openMerged, false);
  assert.ok(refreshed.staleOpenIdsToRefresh.includes(serverInitial.id));
});

test('Defect (3): POST /api/projects/[id]/export/ai-transpile compiles minimal-closure res:// assets to /assets/* for Next.js 15 & Vue 3 without cross-project font leaks or Base64 prompt bloat', async () => {
  await withIsolatedEnv({}, async () => {
    const wsId = 'ws-demo';

    // Client A resources (referenced by project)
    const clientAFont = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: 'ClientADisplay',
      slugHint: 'client-a-display',
      buffer: buildMinimalSfntTtf('ClientADisplay', 700),
      fontFamily: 'ClientADisplay',
      fontWeight: '700',
    });
    const clientALogo = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'vector',
      name: 'Client A Logo',
      slugHint: 'client-a-logo',
      textContent:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 28"><rect width="100" height="28" rx="6" fill="#0f766e"/></svg>',
    });
    const clientAHeroImg = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'image',
      name: 'Client A Hero',
      slugHint: 'client-a-hero',
      buffer: buildMinimalPngBuffer(640, 360, 0x42),
    });
    const clientAIconPack = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'icon-pack',
      name: 'Client A Icons',
      slugHint: 'client-a-icons',
      textContent: JSON.stringify({
        icons: {
          sparkles:
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4z"/></svg>',
        },
      }),
      mimeTypeHint: 'application/json',
    });
    const clientADataset = await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'dataset',
      name: 'Client A Products',
      slugHint: 'client-a-products',
      textContent: JSON.stringify([
        { id: 'sku-1', title: 'Cloud Matcha', cover: clientAHeroImg.uri },
      ]),
      mimeTypeHint: 'application/json',
    });

    // Legacy brand asset (inline data: URI compatibility) + unreferenced Client B font & legacy brand asset
    const legacyInlineSvgDataUrl = `data:image/svg+xml;base64,${Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><circle cx="40" cy="40" r="36" fill="#f59e0b"/><desc>${'L'.repeat(700)}</desc></svg>`,
      'utf8'
    ).toString('base64')}`;
    const legacyUsedAsset = await createWorkspaceBrandAsset({
      workspaceId: wsId,
      name: 'Legacy Gold Seal',
      kind: 'logo',
      mimeType: 'image/svg+xml',
      dataUrl: legacyInlineSvgDataUrl,
    });
    await createWorkspaceBrandAsset({
      workspaceId: wsId,
      name: 'ClientB Legacy Secret',
      kind: 'logo',
      mimeType: 'image/svg+xml',
      dataUrl: `data:image/svg+xml;base64,${Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#ef4444"/><desc>${'B'.repeat(700)}</desc></svg>`,
        'utf8'
      ).toString('base64')}`,
    });
    await createWorkspaceResource({
      workspaceId: wsId,
      kind: 'font',
      name: 'ClientBSecretFont',
      slugHint: 'client-b-secret-font',
      buffer: buildMinimalSfntTtf('ClientBSecretFont', 400),
      fontFamily: 'ClientBSecretFont',
      fontWeight: '400',
    });

    const rawInlinePngDataUrl = `data:image/png;base64,${Buffer.alloc(900, 0x6b).toString('base64')}`;

    const proj = makeBaseProject('proj-transpile-a', wsId);
    proj.activeStage = 'prototype';
    proj.productGraph.tweaks.customFontDisplay = 'ClientADisplay';
    proj.productGraph.tweaks.customFontDisplayUri = clientAFont.uri;
    proj.files = {
      'index.html': `<!doctype html><html><head><style>h1{font-family:"ClientADisplay",sans-serif}</style></head><body>
        <img src="${clientALogo.uri}" alt="Logo">
        <img src="${clientAHeroImg.uri}" alt="Hero">
        <img src="res://icon/${clientAIconPack.slug}/sparkles" alt="Sparkles">
        <section data-dataset-url="${clientADataset.uri}"></section>
        <img src="${legacyUsedAsset.dataUrl}" alt="Legacy Seal">
        <img src="${rawInlinePngDataUrl}" alt="Inline Capture">
        <script>fetch("${clientADataset.uri}").then(r=>r.json()).then(console.log);</script>
      </body></html>`,
    };
    await saveProject(proj, wsId);

    // A) Deterministic baseline fallback (no BYOK key configured)
    const fallbackNextRes = await aiTranspilePost(
      new Request(`http://localhost:3000/api/projects/${proj.id}/export/ai-transpile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ framework: 'react-nextjs', filePath: 'index.html' }),
      }),
      { params: Promise.resolve({ id: proj.id }) }
    );
    assert.equal(fallbackNextRes.status, 200);
    const fallbackNextJson = (await fallbackNextRes.json()) as {
      usedAi: boolean;
      code: string;
    };
    assert.equal(fallbackNextJson.usedAi, false);
    assert.equal(fallbackNextJson.code.includes('res://'), false);
    assert.ok(fallbackNextJson.code.includes('/assets/media/client-a-logo.svg'));
    assert.ok(fallbackNextJson.code.includes('/assets/media/client-a-hero.png'));
    assert.ok(fallbackNextJson.code.includes(`/assets/icons/${clientAIconPack.slug}/sparkles.svg`));
    assert.ok(fallbackNextJson.code.includes('/assets/data/client-a-products.json'));
    assert.equal(fallbackNextJson.code.includes('ClientBSecretFont'), false);

    // B) Full AI componentization path (Next.js 15 & Vue 3) with intercepted OpenAI API call
    const origFetch = globalThis.fetch;
    const capturedPrompts: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('api.openai.com')) {
        const bodyText =
          typeof init?.body === 'string'
            ? init.body
            : init?.body
              ? await new Response(init.body as BodyInit).text()
              : '';
        capturedPrompts.push(bodyText);
        const isVue = bodyText.includes('Target Framework: vue3');
        const aiPayload = isVue
          ? {
              code: `<script setup lang="ts">\nimport HeroSeal from './HeroSeal.vue';\nconst apiUrl = '/assets/data/client-a-products.json';\n</script>\n<template>\n  <main>\n    <img src="/assets/media/client-a-logo.svg" alt="Logo" />\n    <img src="/assets/icons/${clientAIconPack.slug}/sparkles.svg" alt="Sparkles" />\n    <HeroSeal />\n  </main>\n</template>\n<style scoped>\nh1 { font-family: "ClientADisplay", sans-serif; }\n</style>`,
              childComponents: [
                {
                  fileName: 'HeroSeal.vue',
                  // Deliberately test defense-in-depth post-pass: LLM echoes raw res:// + dehydrated brand-asset:// & data-inline-asset://1
                  code: `<template><div><img src="${clientAHeroImg.uri}" /><img src="brand-asset://${legacyUsedAsset.id}" /><img src="data-inline-asset://1" /></div></template>`,
                },
              ],
            }
          : {
              code: `"use client";\nimport React from "react";\nimport { HeroSeal } from "./HeroSeal";\nexport default function Page() {\n  return <main><img src="/assets/media/client-a-logo.svg" alt="Logo" /><HeroSeal /></main>;\n}`,
              childComponents: [
                {
                  fileName: 'HeroSeal.tsx',
                  code: `export function HeroSeal() { return <div><img src="${clientALogo.uri}" /><img src="brand-asset://${legacyUsedAsset.id}" /><img src="data-inline-asset://1" /></div>; }`,
                },
              ],
            };
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'gpt-4.1',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: JSON.stringify(aiPayload) },
                finishReason: 'stop',
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 400, completion_tokens: 220, total_tokens: 620 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return origFetch(input, init);
    }) as typeof globalThis.fetch;

    try {
      for (const fw of ['react-nextjs', 'vue3'] as const) {
        const aiRes = await aiTranspilePost(
          new Request(`http://localhost:3000/api/projects/${proj.id}/export/ai-transpile`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              framework: fw,
              filePath: 'index.html',
              byok: { provider: 'openai', model: 'gpt-4.1', apiKey: 'sk-unit-test-key' },
            }),
          }),
          { params: Promise.resolve({ id: proj.id }) }
        );
        assert.equal(aiRes.status, 200);
        const aiJson = (await aiRes.json()) as {
          usedAi: boolean;
          code: string;
          childComponents: Array<{ fileName: string; code: string }>;
        };
        assert.equal(aiJson.usedAi, true);
        assert.equal(aiJson.code.includes('res://'), false, `[${fw}] main code must contain zero res:// URIs`);
        assert.equal(
          aiJson.childComponents[0]!.code.includes('res://'),
          false,
          `[${fw}] child component must have echoed res:// rewritten to /assets/...`
        );
        assert.ok(
          aiJson.childComponents[0]!.code.includes(legacyInlineSvgDataUrl),
          `[${fw}] legacy brand-asset:// placeholder must rehydrate back to exact data: URL`
        );
        assert.ok(
          aiJson.childComponents[0]!.code.includes(rawInlinePngDataUrl),
          `[${fw}] large inline data-inline-asset://1 placeholder must rehydrate back to exact data: URL`
        );
        assert.equal(aiJson.code.includes('ClientBSecretFont'), false);

        if (fw === 'vue3') {
          assert.ok(aiJson.code.includes('@font-face'), 'Vue 3 SFC must inject closure @font-face rule');
          assert.ok(aiJson.code.includes('url("/assets/fonts/'));
          assert.equal(
            aiJson.code.includes('data:font/'),
            false,
            'Vue 3 SFC @font-face must reference /assets/fonts/* instead of Base64 font bytes'
          );
        }
      }

      assert.equal(capturedPrompts.length, 2);
      for (const promptPayload of capturedPrompts) {
        assert.equal(
          promptPayload.includes('ClientBSecretFont'),
          false,
          'LLM prompt must never leak unreferenced fonts from other workspace projects'
        );
        assert.equal(
          promptPayload.includes('ClientB Legacy Secret'),
          false,
          'LLM prompt must never leak unreferenced legacy brand assets'
        );
        assert.equal(
          promptPayload.includes(rawInlinePngDataUrl),
          false,
          'Large inline Base64 data: URLs must be dehydrated before entering the 14KB/22KB prompt budget'
        );
        assert.ok(promptPayload.includes('/assets/media/client-a-logo.svg'));
        assert.ok(
          promptPayload.includes('Compiled Project Engineering Assets'),
          '8KB+ Design System tokensCss must never slice off Compiled Project Engineering Assets summary'
        );
        assert.ok(
          promptPayload.includes('@font-face'),
          '8KB+ Design System tokensCss must never slice off minimal-closure @font-face rules'
        );
        assert.ok(
          promptPayload.includes('Legacy Gold Seal'),
          '8KB+ Design System tokensCss must never slice off screen-referenced legacy brand-asset summary'
        );
      }

      // C) 11+ large inline Base64 data: URIs (including arbitrary MIME params `;name=...`) must never suffer
      //    `data-inline-asset://1` vs `data-inline-asset://10` / `11` prefix corruption on rehydration!
      const manyInlineUris = Array.from({ length: 11 }, (_, idx) => {
        const fillByte = 0x21 + idx;
        return `data:image/png;name=shot-${idx + 1}.png;base64,${Buffer.alloc(700, fillByte).toString('base64')}`;
      });
      const multiInlineProj = makeBaseProject('proj-transpile-11-inline', wsId);
      multiInlineProj.activeStage = 'prototype';
      multiInlineProj.files = {
        'index.html': `<!doctype html><html><body>${manyInlineUris
          .map((u, idx) => `<img src="${u}" alt="Shot ${idx + 1}">`)
          .join('')}</body></html>`,
      };
      await saveProject(multiInlineProj, wsId);

      let multiInlinePrompt = '';
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('api.openai.com')) {
          multiInlinePrompt =
            typeof init?.body === 'string'
              ? init.body
              : init?.body
                ? await new Response(init.body as BodyInit).text()
                : '';
          const echoed = `"use client";\nexport default function Gallery() {\n  return <div><img src="data-inline-asset://1" /><img src="data-inline-asset://10" /><img src="data-inline-asset://11" /></div>;\n}`;
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-multi-inline',
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: 'gpt-4.1',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: JSON.stringify({ code: echoed, childComponents: [] }) },
                  finishReason: 'stop',
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return origFetch(input, init);
      }) as typeof globalThis.fetch;

      const multiInlineRes = await aiTranspilePost(
        new Request(`http://localhost:3000/api/projects/${multiInlineProj.id}/export/ai-transpile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            framework: 'react-nextjs',
            filePath: 'index.html',
            byok: { provider: 'openai', model: 'gpt-4.1', apiKey: 'sk-unit-test-key' },
          }),
        }),
        { params: Promise.resolve({ id: multiInlineProj.id }) }
      );
      assert.equal(multiInlineRes.status, 200);
      const multiInlineJson = (await multiInlineRes.json()) as { code: string };
      assert.equal(
        multiInlinePrompt.includes(';name=shot-11.png;base64,'),
        false,
        'Inline data: URIs with extra MIME parameters must also be dehydrated before prompt serialization'
      );
      assert.ok(multiInlineJson.code.includes(`"${manyInlineUris[0]!}"`));
      assert.ok(
        multiInlineJson.code.includes(`"${manyInlineUris[9]!}"`),
        'data-inline-asset://10 must rehydrate cleanly without data-inline-asset://1 prefix collision'
      );
      assert.ok(
        multiInlineJson.code.includes(`"${manyInlineUris[10]!}"`),
        'data-inline-asset://11 must rehydrate cleanly without data-inline-asset://1 prefix collision'
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('Defect (4): Cross-workspace .hidesign.json & format=zip archive export -> import restores fonts, dual-polarity Logo, icon-pack, dataset, audio, skill, Brand Kit & historical locks with SHA-256 dedup, conflict URI rewriting, RBAC project-scope downgrade & 36MB body limit', async () => {
  // Verify 36 MB body limit parity on /api/projects/import first
  assert.equal(
    resolveApiBodyLimitBytes('/api/projects/import', 'POST'),
    API_BODY_LIMIT_RESOURCES_BYTES
  );
  assert.equal(
    resolveServerApiBodyLimitBytes('/api/projects/import', 'POST'),
    API_BODY_LIMIT_RESOURCES_BYTES
  );

  const pgUrl = process.env.HIDESIGN_CI_POSTGRES_URL?.trim();
  const backends: Array<{ label: string; dbUrl?: string }> = [{ label: 'local-fs' }];

  const findPostgresBinaries = (): { initdb: string; pgCtl: string } | null => {
    const candidateDirs = [
      process.env.PG_BIN_DIR,
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/opt/homebrew/opt/postgresql@17/bin',
      '/opt/homebrew/opt/postgresql@16/bin',
      '/opt/homebrew/opt/postgresql@15/bin',
    ].filter(Boolean) as string[];
    try {
      if (fsSync.existsSync('/usr/lib/postgresql')) {
        for (const v of fsSync.readdirSync('/usr/lib/postgresql').sort().reverse()) {
          candidateDirs.push(path.join('/usr/lib/postgresql', v, 'bin'));
        }
      }
    } catch {
      // ignore
    }
    for (const dir of candidateDirs) {
      const initdb = path.join(dir, 'initdb');
      const pgCtl = path.join(dir, 'pg_ctl');
      if (fsSync.existsSync(initdb) && fsSync.existsSync(pgCtl)) {
        return { initdb, pgCtl };
      }
    }
    return null;
  };

  const getFreePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
      srv.on('error', reject);
    });

  let ephemeralPg: { pgCtl: string; pgDataDir: string; pgRoot: string } | null = null;
  if (pgUrl) {
    backends.push({ label: 'postgres-ci', dbUrl: pgUrl });
  } else if (process.env.SKIP_PG_E2E !== '1') {
    const pgBins = findPostgresBinaries();
    if (pgBins) {
      const pgRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hd-pg-res-arch-'));
      const pgDataDir = path.join(pgRoot, 'data');
      const pgSockDir = path.join(pgRoot, 'sock');
      const pgLogFile = path.join(pgRoot, 'postgres.log');
      await fs.mkdir(pgSockDir, { recursive: true });
      const pgPort = await getFreePort();
      execFileSync(
        pgBins.initdb,
        ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--no-locale', '--encoding=UTF8'],
        { stdio: 'pipe' }
      );
      execFileSync(
        pgBins.pgCtl,
        [
          '-D',
          pgDataDir,
          '-l',
          pgLogFile,
          '-o',
          `-F -p ${pgPort} -k ${pgSockDir} -h 127.0.0.1`,
          '-w',
          'start',
        ],
        { stdio: 'pipe' }
      );
      ephemeralPg = { pgCtl: pgBins.pgCtl, pgDataDir, pgRoot };
      const ephemeralDbUrl = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;
      execFileSync(process.execPath, [path.join(process.cwd(), 'scripts/db-migrate.mjs')], {
        env: { ...process.env, DATABASE_URL: ephemeralDbUrl },
        stdio: 'pipe',
      });
      backends.push({ label: 'ephemeral-postgres', dbUrl: ephemeralDbUrl });
    }
  }

  try {
  for (const backend of backends) {
    await withIsolatedEnv(
      {
        DATABASE_URL: backend.dbUrl,
        HIDESIGN_AUTH_MODE: 'accounts',
        HIDESIGN_ALLOW_SIGNUP: 'true',
        HIDESIGN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      async () => {
        if (backend.dbUrl) {
          assert.ok(getPgDb(), `[${backend.label}] Expected active PostgreSQL connection`);
        }
        // Create 3 isolated tenant workspaces: Source (wsA), Clean Target (wsB), Conflict Target (wsC)
        const suffix = `${backend.label}-${Date.now().toString(36)}`;
        const userA = await registerUser({
          email: `owner-a-${suffix}@example.com`,
          password: 'Password123!',
          name: 'Owner A',
        });
        const cookieA = `${SESSION_COOKIE_NAME}=${userA.token}`;

        const userB = await registerUser({
          email: `owner-b-${suffix}@example.com`,
          password: 'Password123!',
          name: 'Owner B',
        });
        const cookieB = `${SESSION_COOKIE_NAME}=${userB.token}`;

        const userC = await registerUser({
          email: `owner-c-${suffix}@example.com`,
          password: 'Password123!',
          name: 'Owner C',
        });
        const cookieC = `${SESSION_COOKIE_NAME}=${userC.token}`;

        const wsA = userA.user.workspaceId;
        const wsB = userB.user.workspaceId;
        const wsC = userC.user.workspaceId;

        // Seed Source Workspace A with full closure + historical v1->v2 logo + unreferenced secret font
        const cjkFont = await createWorkspaceResource({
          workspaceId: wsA,
          kind: 'font',
          name: '茶叙宋刻体',
          slugHint: 'chaxu-song',
          buffer: buildMinimalSfntTtf('ChaXuSong', 500),
          fontFamily: 'ChaXuSong',
          fontWeight: '500',
        });

        const dualLogoV1 = await createWorkspaceResource({
          workspaceId: wsA,
          kind: 'vector',
          name: 'ChaXu Crest',
          slugHint: 'chaxu-crest',
          textContent:
            '<svg xmlns="http://www.w3.org/2000/svg" id="crest-v1-light" viewBox="0 0 120 36"><path d="M10 6h28v24H10z" fill="#181715"/></svg>',
          darkVariantDataUrl: `data:image/svg+xml;base64,${Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" id="crest-v1-dark" viewBox="0 0 120 36"><path d="M10 6h28v24H10z" fill="#faf9f6"/></svg>',
            'utf8'
          ).toString('base64')}`,
        });
        const v1LightSha = dualLogoV1.sha256;

        // Update logo to v2 so v1 moves into history (testing historical snapshot resourceLock restoration!)
        const dualLogoV2 = await updateWorkspaceResource({
          id: dualLogoV1.id,
          workspaceId: wsA,
          textContent:
            '<svg xmlns="http://www.w3.org/2000/svg" id="crest-v2-light" viewBox="0 0 120 36"><circle cx="24" cy="18" r="14" fill="#0f766e"/></svg>',
          darkVariantDataUrl: `data:image/svg+xml;base64,${Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" id="crest-v2-dark" viewBox="0 0 120 36"><circle cx="24" cy="18" r="14" fill="#5eead4"/></svg>',
            'utf8'
          ).toString('base64')}`,
        });
        assert.notEqual(dualLogoV2.sha256, v1LightSha);
        assert.ok(dualLogoV2.darkVariantSha256);

        const iconPack = await createWorkspaceResource({
          workspaceId: wsA,
          kind: 'icon-pack',
          name: 'ChaXu Icons',
          slugHint: 'chaxu-icons',
          textContent: JSON.stringify({
            icons: {
              leaf: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 20C4 10 12 4 20 4c0 8-6 16-16 16z"/></svg>',
            },
          }),
          mimeTypeHint: 'application/json',
        });

        const dataset = await createWorkspaceResource({
          workspaceId: wsA,
          kind: 'dataset',
          name: 'Tea Menu SKU',
          slugHint: 'tea-menu-sku',
          textContent: JSON.stringify([
            { id: 't1', name: '桂花乌龙', emblem: dualLogoV2.uri, icon: `res://icon/${iconPack.slug}/leaf` },
          ]),
          mimeTypeHint: 'application/json',
        });

        const chimeAudio = await createWorkspaceResource({
          workspaceId: wsA,
          kind: 'audio',
          name: 'Order Chime',
          slugHint: 'order-chime',
          buffer: buildMinimalWavBuffer(180),
          audioConfig: { triggerTags: ['success', 'click'], seamlessLoop: false },
        });

        const brandSkill = await createWorkspaceResource({
          workspaceId: wsA,
          kind: 'skill',
          name: 'ChaXu Tone Guide',
          slugHint: 'chaxu-tone',
          textContent: '# ChaXu Tone\nUse poetic seasonal tea descriptions.',
        });

        const unreferencedFont = await createWorkspaceResource({
          workspaceId: wsA,
          kind: 'font',
          name: 'OtherClientPrivateFont',
          slugHint: 'other-client-private',
          buffer: buildMinimalSfntTtf('OtherClientPrivateFont', 400),
          fontFamily: 'OtherClientPrivateFont',
          fontWeight: '400',
        });

        const customDsSlug = `chaxu-ds-${Date.now().toString(36).slice(-4)}`;
        const sourceKit = await upsertWorkspaceBrandKit({
          workspaceId: wsA,
          name: '茶叙官方品牌套装',
          slugHint: 'chaxu-official-kit',
          description: '含双极性徽标、茶叙宋刻体、图标包与下单音效',
          designSystemSlug: customDsSlug,
          resourceUris: [cjkFont.uri, dualLogoV2.uri, iconPack.uri, chimeAudio.uri],
          tags: ['tea', 'flagship'],
        });

        await upsertCustomDsRecord({
          slug: customDsSlug,
          workspaceId: wsA,
          manifest: {
            id: customDsSlug,
            slug: customDsSlug,
            name: 'ChaXu Oriental System',
            category: '品牌规范',
            description: '茶叙品牌视觉规范',
            swatch: { accent: '#0f766e', bg: '#faf9f6', ink: '#181715' },
            files: ['DESIGN.md', 'tokens.css'],
            isCustom: true,
            linkedResources: {
              fontDisplayUri: cjkFont.uri,
              logoUri: dualLogoV2.uri,
              iconPackUris: [iconPack.uri],
              brandKitId: sourceKit.id,
            },
          },
          designMd: `# ChaXu System\nLogo: ${dualLogoV2.uri}`,
          tokensCss: `:root { --bg: #faf9f6; --fg: #181715; --accent: #0f766e; --font-display: "ChaXuSong", serif; }`,
          componentsHtml: `<div><img src="${dualLogoV2.uri}" alt="ChaXu"></div>`,
        });

        const srcProj = makeBaseProject(`proj-arch-${Date.now().toString(36)}`, wsA);
        srcProj.activeStage = 'prototype';
        srcProj.productGraph.designSystemSlug = customDsSlug;
        srcProj.productGraph.designSystemLocked = true;
        srcProj.productGraph.brandKitId = sourceKit.id;
        srcProj.productGraph.boundResourceUris = [brandSkill.uri];
        srcProj.productGraph.tweaks.customFontDisplay = 'ChaXuSong';
        srcProj.productGraph.tweaks.customFontDisplayUri = cjkFont.uri;
        srcProj.files = {
          'index.html': `<!doctype html><html><head><style>body{font-family:"ChaXuSong",serif}</style></head><body>
            <img src="${dualLogoV2.uri}" alt="Crest">
            <img src="res://icon/${iconPack.slug}/leaf" alt="Leaf">
            <audio src="${chimeAudio.uri}" preload="auto"></audio>
            <script>fetch("${dataset.uri}").then(r=>r.json()).then(console.log);</script>
          </body></html>`,
        };
        srcProj.resourceLock = {
          [dualLogoV2.uri]: dualLogoV2.sha256,
          [dataset.uri]: dataset.sha256,
          [chimeAudio.uri]: chimeAudio.sha256,
          [cjkFont.uri]: cjkFont.sha256,
        };
        srcProj.versions = [
          {
            id: 'ver-hist-v1',
            projectId: srcProj.id,
            parentVersionId: null,
            branchName: 'main',
            stage: 'prototype',
            kind: 'prototype_html',
            filePath: 'index.html',
            label: 'V1 初始徽标快照',
            content: `<!doctype html><html><body><img src="${dualLogoV2.uri}" alt="V1"></body></html>`,
            resourceLock: { [dualLogoV2.uri]: v1LightSha },
            createdAt: '2026-12-31T01:10:00.000Z',
          },
        ];
        await saveProject(srcProj, wsA);

        // 1. Export .hidesign.json AND format=zip from Workspace A
        const authHeaderA = { Cookie: cookieA };
        const archiveExportRes = await projectExportGet(
          new Request(`http://localhost:3000/api/projects/${srcProj.id}/export?format=hidesign-json`, {
            headers: authHeaderA,
          }),
          { params: Promise.resolve({ id: srcProj.id }) }
        );
        assert.equal(archiveExportRes.status, 200);
        const archiveJsonText = await archiveExportRes.text();
        const archiveObj = JSON.parse(archiveJsonText);

        assert.ok(archiveObj.resourceBundle, '.hidesign.json must embed minimal-closure resourceBundle');
        const bundledUris = new Set(
          (archiveObj.resourceBundle.resources as Array<{ uri: string }>).map((r) => r.uri)
        );
        assert.ok(bundledUris.has(cjkFont.uri));
        assert.ok(bundledUris.has(dualLogoV2.uri));
        assert.ok(bundledUris.has(iconPack.uri));
        assert.ok(bundledUris.has(dataset.uri));
        assert.ok(bundledUris.has(chimeAudio.uri));
        assert.ok(bundledUris.has(brandSkill.uri));
        assert.equal(
          bundledUris.has(unreferencedFont.uri),
          false,
          '.hidesign.json must strictly exclude unreferenced workspace resources'
        );
        assert.equal(archiveObj.resourceBundle.brandKit?.slug, sourceKit.slug);

        const bundledBlobShas = new Set(
          (archiveObj.resourceBundle.blobs as Array<{ sha256: string }>).map((b) => b.sha256)
        );
        assert.ok(bundledBlobShas.has(dualLogoV2.sha256), 'Must include light logo CAS blob');
        assert.ok(
          bundledBlobShas.has(dualLogoV2.darkVariantSha256!),
          'Must include dark-polarity logo CAS blob'
        );
        assert.ok(
          bundledBlobShas.has(v1LightSha),
          'Must include historical v1 CAS blob pinned by versions[0].resourceLock'
        );

        // Verify format=zip embeds identical project.hidesign.json archive
        const zipExportRes = await projectExportGet(
          new Request(`http://localhost:3000/api/projects/${srcProj.id}/export?format=zip`, {
            headers: authHeaderA,
          }),
          { params: Promise.resolve({ id: srcProj.id }) }
        );
        assert.equal(zipExportRes.status, 200);
        const zipEntries = parseZipEntriesBinary(new Uint8Array(await zipExportRes.arrayBuffer()));
        assert.ok(zipEntries.has('project.hidesign.json'), 'format=zip must embed project.hidesign.json');
        const zipEmbeddedArchive = JSON.parse(
          new TextDecoder().decode(zipEntries.get('project.hidesign.json')!)
        );
        assert.equal(
          zipEmbeddedArchive.resourceBundle.resources.length,
          archiveObj.resourceBundle.resources.length
        );

        // 2. Import into Clean Workspace B -> 100% lossless restoration of all resources, dual-polarity logo, Brand Kit, custom DS & historical locks!
        const authHeaderB = {
          Cookie: cookieB,
          'Content-Type': 'application/json',
        };
        const importResB1 = await projectImportPost(
          new Request('http://localhost:3000/api/projects/import', {
            method: 'POST',
            headers: authHeaderB,
            body: JSON.stringify({ archive: archiveJsonText }),
          })
        );
        assert.equal(importResB1.status, 201);
        const importJsonB1 = (await importResB1.json()) as {
          project: ProjectRecord;
          importedCustomDesignSystem?: string;
          restoredResourceCount: number;
          reusedResourceCount: number;
          restoredBrandKitId?: string;
        };
        assert.equal(importJsonB1.restoredResourceCount, 6);
        assert.equal(importJsonB1.reusedResourceCount, 0);
        assert.ok(importJsonB1.restoredBrandKitId);
        assert.equal(importJsonB1.project.productGraph.brandKitId, importJsonB1.restoredBrandKitId);
        assert.deepEqual(importJsonB1.project.productGraph.boundResourceUris, [brandSkill.uri]);
        assert.equal(importJsonB1.project.productGraph.tweaks.customFontDisplay, 'ChaXuSong');
        assert.equal(importJsonB1.project.productGraph.tweaks.customFontDisplayUri, cjkFont.uri);
        assert.equal(importJsonB1.project.versions[0]?.resourceLock?.[dualLogoV2.uri], v1LightSha);

        // Verify light, dark, and historical v1 CAS blobs all stream 200 OK in Workspace B!
        for (const sha of [dualLogoV2.sha256, dualLogoV2.darkVariantSha256!, v1LightSha]) {
          const blobRes = await resourceBlobGet(
            new Request(`http://localhost:3000/api/resources/blob/${sha}`, {
              headers: { Cookie: cookieB },
            }),
            { params: Promise.resolve({ sha256: sha }) }
          );
          assert.equal(blobRes.status, 200, `[${backend.label}] Expected 200 OK for restored blob ${sha}`);
        }

        // Verify standalone HTML compilation in Workspace B renders @font-face, dual-polarity logo (light + darkDataUrl), icon SVG, dataset & audio with zero broken links!
        const hydratedB1 = (await getProjectById(importJsonB1.project.id, wsB))!;
        const closureB1 = await loadResolvedProjectResourceClosure(hydratedB1);
        assert.equal(closureB1.closureFonts.length, 1);
        const inlineB1 = buildInlineExportResourceBundle(closureB1);
        assert.ok(inlineB1.closureFontFaceCss.includes('font-family: "ChaXuSong"'));
        assert.ok(inlineB1.resourceInlineMap[dualLogoV2.uri]?.darkDataUrl, 'Dual-polarity darkDataUrl must survive cross-workspace import');
        assert.ok(inlineB1.resourceInlineMap[`res://icon/${iconPack.slug}/leaf`]?.text?.includes('<svg'));
        assert.ok(inlineB1.resourceInlineMap[dataset.uri]?.text?.includes('桂花乌龙'));
        assert.ok(inlineB1.resourceInlineMap[chimeAudio.uri]?.dataUrl.startsWith('data:audio/'));
        const standaloneB1 = buildStandaloneInlinedHtml(
          hydratedB1.files['index.html']!,
          inlineB1.closureFontFaceCss,
          hydratedB1.productGraph.tweaks,
          { resourceInlineMap: inlineB1.resourceInlineMap, resourceLock: closureB1.effectiveLock }
        );
        assert.ok(standaloneB1.includes('ChaXuSong'));

        // 3. Re-import exact same archive into Workspace B -> 100% SHA-256 deduplication (0 new resource rows, 0 duplicate Brand Kits!)
        const kitsBeforeReimport = await listWorkspaceBrandKits(wsB);
        const importResB2 = await projectImportPost(
          new Request('http://localhost:3000/api/projects/import', {
            method: 'POST',
            headers: authHeaderB,
            body: JSON.stringify({ archive: archiveJsonText, nameOverride: 'Reimported Copy' }),
          })
        );
        assert.equal(importResB2.status, 201);
        const importJsonB2 = (await importResB2.json()) as {
          restoredResourceCount: number;
          reusedResourceCount: number;
          restoredBrandKitId?: string;
        };
        assert.equal(importJsonB2.restoredResourceCount, 0, 'Re-import must deduplicate 100% of resources by SHA-256');
        assert.equal(importJsonB2.reusedResourceCount, 6);
        assert.equal(importJsonB2.restoredBrandKitId, importJsonB1.restoredBrandKitId);
        const kitsAfterReimport = await listWorkspaceBrandKits(wsB);
        assert.equal(kitsAfterReimport.length, kitsBeforeReimport.length);

        // 4. Import into Conflicting Workspace C (where officialLocked same kind+slug resources already exist with DIFFERENT content!)
        const existingConflictLogo = await createWorkspaceResource({
          workspaceId: wsC,
          kind: 'vector',
          name: 'Workspace C Different Crest',
          slugHint: 'chaxu-crest',
          officialLocked: true,
          textContent:
            '<svg xmlns="http://www.w3.org/2000/svg" id="ws-c-native" viewBox="0 0 64 64"><rect width="64" height="64" fill="#ef4444"/></svg>',
        });
        const existingConflictIcons = await createWorkspaceResource({
          workspaceId: wsC,
          kind: 'icon-pack',
          name: 'Workspace C Different Icons',
          slugHint: 'chaxu-icons',
          officialLocked: true,
          textContent: JSON.stringify({
            icons: {
              bell: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>',
            },
          }),
          mimeTypeHint: 'application/json',
        });
        assert.equal(existingConflictLogo.uri, dualLogoV2.uri);
        assert.equal(existingConflictIcons.uri, iconPack.uri);

        const importResC = await projectImportPost(
          new Request('http://localhost:3000/api/projects/import', {
            method: 'POST',
            headers: {
              Cookie: cookieC,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ archive: archiveJsonText }),
          })
        );
        assert.equal(importResC.status, 201);
        const importJsonC = (await importResC.json()) as {
          project: ProjectRecord;
          importedCustomDesignSystem?: string;
          restoredBrandKitId?: string;
        };

        const wsCResources = await listWorkspaceResources({ workspaceId: wsC });
        const nativeLogoStillIntact = wsCResources.find((r) => r.id === existingConflictLogo.id)!;
        assert.equal(nativeLogoStillIntact.sha256, existingConflictLogo.sha256);
        assert.equal(nativeLogoStillIntact.officialLocked, true);

        const disambiguatedLogo = wsCResources.find(
          (r) => r.kind === 'vector' && r.sha256 === dualLogoV2.sha256
        )!;
        assert.ok(disambiguatedLogo, 'Colliding imported logo must be saved under a disambiguated slug');
        assert.notEqual(disambiguatedLogo.uri, dualLogoV2.uri);

        const disambiguatedIconPack = wsCResources.find(
          (r) => r.kind === 'icon-pack' && r.id !== existingConflictIcons.id
        )!;
        assert.ok(disambiguatedIconPack);
        assert.notEqual(disambiguatedIconPack.slug, iconPack.slug);

        // Verify HTML, resourceLock, historical versions, BrandKit, customDesignSystem.linkedResources, AND transitive dataset JSON were ALL rewritten to disambiguated URIs!
        const htmlC = importJsonC.project.files['index.html']!;
        assert.ok(htmlC.includes(disambiguatedLogo.uri));
        assert.equal(htmlC.includes(`"${dualLogoV2.uri}"`), false);
        assert.ok(htmlC.includes(`res://icon/${disambiguatedIconPack.slug}/leaf`));
        assert.equal(htmlC.includes(`res://icon/${iconPack.slug}/leaf`), false);
        assert.equal(importJsonC.project.resourceLock?.[disambiguatedLogo.uri], dualLogoV2.sha256);
        assert.equal(
          importJsonC.project.versions[0]?.resourceLock?.[disambiguatedLogo.uri],
          v1LightSha
        );

        const restoredDsC = await getCustomDsRecord(importJsonC.importedCustomDesignSystem!, wsC);
        assert.equal(restoredDsC?.manifest.linkedResources?.logoUri, disambiguatedLogo.uri);
        assert.deepEqual(restoredDsC?.manifest.linkedResources?.iconPackUris, [
          disambiguatedIconPack.uri,
        ]);

        const closureC = await loadResolvedProjectResourceClosure(importJsonC.project);
        const inlineC = buildInlineExportResourceBundle(closureC);
        assert.ok(
          inlineC.resourceInlineMap[dataset.uri]?.text?.includes(disambiguatedLogo.uri),
          'Transitive res:// reference inside imported dataset JSON must also rewrite to disambiguated logo URI'
        );
        assert.ok(
          inlineC.resourceInlineMap[dataset.uri]?.text?.includes(
            `res://icon/${disambiguatedIconPack.slug}/leaf`
          ),
          'Transitive res://icon/<pack>/... inside imported dataset JSON must also rewrite to disambiguated icon-pack slug'
        );

        // 5. Restricted permission fallback (`canWriteDesignSystem: false`): downgrades resources to project-private `projectId` scope & serves L1 blobs via /api/resources/blob/[sha256] while blocking cross-workspace access!
        const wsRestricted = userA.user.workspaceId;
        const freshL1ProjectId = `proj-l1-only-${Date.now().toString(36)}`;
        // Use a fresh workspace userD with zero L2 resources to prove L1 project-scoped fallback
        const userD = await registerUser({
          email: `owner-d-${suffix}@example.com`,
          password: 'Password123!',
          name: 'Restricted Importer D',
        });
        const cookieD = `${SESSION_COOKIE_NAME}=${userD.token}`;
        const wsD = userD.user.workspaceId;

        const downgradedRes = await restoreArchivedResourceBundle({
          workspaceId: wsD,
          targetProjectId: freshL1ProjectId,
          bundle: archiveObj.resourceBundle,
          canWriteDesignSystem: false,
          actor: { userId: userD.user.id, userName: userD.user.name, role: 'editor' },
        });
        assert.equal(downgradedRes.restoredResourceCount, 6);
        assert.equal(downgradedRes.restoredBrandKitId, undefined);
        assert.ok((downgradedRes.downgradedBrandKitUris?.length || 0) >= 4);

        const wsDSharedOnly = await listWorkspaceResources({ workspaceId: wsD });
        assert.equal(
          wsDSharedOnly.length,
          0,
          'canWriteDesignSystem=false must not pollute L2 workspace-shared resource library'
        );
        const wsDProjectScoped = await listWorkspaceResources({
          workspaceId: wsD,
          onlyProjectTemp: true,
          projectId: freshL1ProjectId,
        });
        assert.equal(
          wsDProjectScoped.length,
          6,
          'canWriteDesignSystem=false must store all imported resources under projectId scope'
        );
        assert.equal((await listWorkspaceBrandKits(wsD)).length, 0);

        // Verify /api/resources/blob/[sha256] (without ?projectId=..., matching parentResourceCache) returns 200 OK inside wsD and 404 from another workspace without that blob!
        const l1FontSha = wsDProjectScoped.find((r) => r.kind === 'font')!.sha256;
        const l1BlobOk = await resourceBlobGet(
          new Request(`http://localhost:3000/api/resources/blob/${l1FontSha}`, {
            headers: { Cookie: cookieD },
          }),
          { params: Promise.resolve({ sha256: l1FontSha }) }
        );
        assert.equal(
          l1BlobOk.status,
          200,
          'L1 project-scoped resource blob must stream 200 OK to members of the owning workspace even without ?projectId= query param'
        );

        const uniqueL1OnlyRes = await createWorkspaceResource({
          workspaceId: wsD,
          projectId: freshL1ProjectId,
          kind: 'vector',
          name: 'D Private Vector',
          textContent:
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 33 33"><circle cx="16" cy="16" r="15" fill="#123456"/></svg>',
        });
        const crossTenantBlocked = await resourceBlobGet(
          new Request(`http://localhost:3000/api/resources/blob/${uniqueL1OnlyRes.sha256}`, {
            headers: { Cookie: cookieA },
          }),
          { params: Promise.resolve({ sha256: uniqueL1OnlyRes.sha256 }) }
        );
        assert.equal(
          crossTenantBlocked.status,
          404,
          `Cross-workspace access from ${wsRestricted} to wsD private L1 CAS blob must remain 404`
        );

        // 6. Tampered blob SHA-256 integrity check: forged bytes mismatching claimed sha256 must be rejected!
        const tamperedRes = await restoreArchivedResourceBundle({
          workspaceId: wsD,
          targetProjectId: `${freshL1ProjectId}-tamper`,
          canWriteDesignSystem: false,
          bundle: {
            resources: [
              {
                id: 'res-forged',
                kind: 'vector',
                name: 'Forged Vector',
                slug: 'forged-vector',
                uri: 'res://vector/forged-vector',
                mimeType: 'image/svg+xml',
                byteSize: 42,
                sha256: 'f'.repeat(64),
                licenseType: 'internal-demo',
                metaJson: { kind: 'vector', viewBox: '0 0 10 10', usesCurrentColor: false },
              },
            ],
            blobs: [
              {
                sha256: 'f'.repeat(64),
                mimeType: 'image/svg+xml',
                byteSize: 42,
                base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8').toString('base64'),
              },
            ],
          },
        });
        assert.equal(
          tamperedRes.restoredResourceCount,
          0,
          'Tampered blob whose bytes do not match claimed SHA-256 must be rejected'
        );
      }
    );
  }
  } finally {
    if (ephemeralPg) {
      await closePgDb().catch(() => undefined);
      try {
        execFileSync(
          ephemeralPg.pgCtl,
          ['-D', ephemeralPg.pgDataDir, '-m', 'immediate', '-w', 'stop'],
          { stdio: 'pipe' }
        );
      } catch {
        // ignore shutdown error
      }
      await fs.rm(ephemeralPg.pgRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

test('Audit Hardening: locked-DS Brand Kit switch without baseBeforeRun, concurrent tweaks 3-way merge, icon-pack/Sketch/BrandKit lock safety, collab resourceLock clear sync, and composite DAG + cycle + RBAC history archive import', async () => {
  await withIsolatedEnv(
    {
      HIDESIGN_AUTH_MODE: 'accounts',
      HIDESIGN_ALLOW_SIGNUP: 'true',
      HIDESIGN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    },
    async () => {
      const userSrc = await registerUser({
        email: 'src-hardening@example.com',
        password: 'Password123!',
        name: 'Source Owner',
      });
      const userTarget = await registerUser({
        email: 'dst-hardening@example.com',
        password: 'Password123!',
        name: 'Target Owner',
      });
      const cookieSrc = `${SESSION_COOKIE_NAME}=${userSrc.token}`;
      const cookieTarget = `${SESSION_COOKIE_NAME}=${userTarget.token}`;
      const wsA = userSrc.user.workspaceId;
      const wsTarget = userTarget.user.workspaceId;

    const logoV1 = await createWorkspaceResource({
      workspaceId: wsA,
      kind: 'vector',
      name: 'Hardening Mark',
      slugHint: 'hardening-mark',
      textContent:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#111"/></svg>',
    });
    const logoV2 = await updateWorkspaceResource({
      id: logoV1.id,
      workspaceId: wsA,
      textContent:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" fill="#0f766e"/></svg>',
    });
    const dsBadge = await createWorkspaceResource({
      workspaceId: wsA,
      kind: 'vector',
      name: 'DS Specimen Only Badge',
      slugHint: 'ds-specimen-badge',
      textContent:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2L22 20H2z" fill="#0ea5e9"/></svg>',
    });
    const packRes = await createWorkspaceResource({
      workspaceId: wsA,
      kind: 'icon-pack',
      name: 'Hardening Icons',
      slugHint: 'hardening-icons',
      textContent: JSON.stringify({
        icons: {
          star: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3 7h7l-5.5 4.5L18 21l-6-4-6 4 1.5-7.5L2 9h7z"/></svg>',
          heart: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg>',
        },
      }),
      mimeTypeHint: 'application/json',
    });
    const kitFont = await createWorkspaceResource({
      workspaceId: wsA,
      kind: 'font',
      name: 'HardeningSerif',
      slugHint: 'hardening-serif',
      buffer: buildMinimalSfntTtf('HardeningSerif', 600),
      fontFamily: 'HardeningSerif',
      fontWeight: '600',
    });
    const brandKit = await upsertWorkspaceBrandKit({
      workspaceId: wsA,
      name: 'Hardening Brand Kit',
      slugHint: 'hardening-kit',
      designSystemSlug: 'apple',
      resourceUris: [logoV2.uri, kitFont.uri],
    });

    // 1. Locked-DS project (`designSystemLocked: true`) mounting a Brand Kit in Sketch & Prototype WITHOUT `baseBeforeRun`
    for (const stage of ['sketch', 'prototype'] as const) {
      const lockedLatest = makeBaseProject(`proj-locked-${stage}`, wsA);
      lockedLatest.activeStage = stage;
      lockedLatest.productGraph.designSystemSlug = 'claude';
      lockedLatest.productGraph.designSystemLocked = true;
      lockedLatest.productGraph.tweaks.accentColor = '#dc2626';
      lockedLatest.productGraph.tweaks.customFontDisplay = 'OldStaleFont';
      lockedLatest.productGraph.tweaks.customFontDisplayUri = 'res://font/old-stale';

      const runResult = structuredClone(lockedLatest);
      runResult.productGraph.brandKitId = brandKit.id;
      runResult.productGraph.designSystemSlug = 'apple';
      runResult.productGraph.designSystemLocked = true;
      runResult.productGraph.tweaks = {
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
        themePolarity: 'auto',
      };
      runResult.resourceLock = {
        [logoV2.uri]: logoV2.sha256,
        [kitFont.uri]: kitFont.sha256,
      };

      const mergedNoBase = mergeAgentResultIntoLatestProject(lockedLatest, runResult, stage);
      assert.equal(
        mergedNoBase.productGraph.designSystemSlug,
        'apple',
        `[${stage}] Mounting Brand Kit without baseBeforeRun must still switch designSystemSlug even when designSystemLocked was already true`
      );
      assert.equal(mergedNoBase.productGraph.tweaks.accentColor, undefined);
      assert.equal(mergedNoBase.productGraph.tweaks.customFontDisplay, undefined);
    }

    // 2. Concurrent user tweaks (`darkMode: true`) + AI tweaks (`customFontDisplay`) compose via 3-way merge
    const twBase = makeBaseProject('proj-tw-3way', wsA);
    const twLatest = structuredClone(twBase);
    twLatest.productGraph.tweaks = applyDesignTweaksPatch(twLatest.productGraph.tweaks, {
      darkMode: true,
      themePolarity: 'dark',
    });
    const twAgent = structuredClone(twBase);
    twAgent.productGraph.tweaks = applyDesignTweaksPatch(twAgent.productGraph.tweaks, {
      customFontDisplay: 'HardeningSerif',
      customFontDisplayUri: kitFont.uri,
    });
    const twMerged = mergeAgentResultIntoLatestProject(twLatest, twAgent, 'prototype', twBase);
    assert.equal(twMerged.productGraph.tweaks.darkMode, true);
    assert.equal(twMerged.productGraph.tweaks.themePolarity, 'dark');
    assert.equal(twMerged.productGraph.tweaks.customFontDisplay, 'HardeningSerif');
    assert.equal(twMerged.productGraph.tweaks.customFontDisplayUri, kitFont.uri);

    // Direct mergeProductGraphThreeWay with empty-string / null font fields deletes keys cleanly
    // on BOTH fast path (base === current) AND concurrent 3-way path (base !== current)
    for (const concurrentBrief of [twMerged.productGraph.brief, '并发同事修改简报']) {
      const clearedTwGraph = mergeProductGraphThreeWay(
        twMerged.productGraph,
        { ...twMerged.productGraph, brief: concurrentBrief },
        {
          ...twMerged.productGraph,
          brandKitId: '' as unknown as undefined,
          boundResourceUris: [],
          tweaks: {
            ...twMerged.productGraph.tweaks,
            customFontDisplay: '' as unknown as undefined,
            customFontDisplayUri: null as unknown as undefined,
          },
        }
      );
      assert.equal(clearedTwGraph.brief, concurrentBrief);
      assert.equal('brandKitId' in clearedTwGraph, false);
      assert.equal('boundResourceUris' in clearedTwGraph, false);
      assert.equal('customFontDisplay' in clearedTwGraph.tweaks, false);
      assert.equal('customFontDisplayUri' in clearedTwGraph.tweaks, false);
    }

    // 3. Icon-pack parent lock (`res://icon-pack/<pack>`) + Sketch lock + BrandKit lock preservation & pruning
    const allWsAResources = await listWorkspaceResources({ workspaceId: wsA });
    const iconStarUri = `res://icon/${packRes.slug}/star`;
    const iconHeartUri = `res://icon/${packRes.slug}/heart`;
    const protoLockProj = makeBaseProject('proj-icon-lock', wsA);
    protoLockProj.activeStage = 'prototype';
    protoLockProj.productGraph.brandKitId = brandKit.id;
    protoLockProj.productGraph.screens = [
      { id: 's1', code: '01', title: 'Home', route: '/', filePath: 'index.html', purpose: 'Home' },
      { id: 's2', code: '02', title: 'Fav', route: '/fav', filePath: 'fav.html', purpose: 'Fav' },
    ];
    protoLockProj.files = {
      'index.html': `<!doctype html><html><body><img src="${logoV2.uri}"><img src="${iconStarUri}"></body></html>`,
      'fav.html': `<!doctype html><html><body><img src="${iconHeartUri}"></body></html>`,
    };
    protoLockProj.resourceLock = {
      ...(buildSnapshotResourceLock(protoLockProj.files['index.html']!, allWsAResources) || {}),
      ...(buildSnapshotResourceLock(protoLockProj.files['fav.html']!, allWsAResources) || {}),
      [kitFont.uri]: kitFont.sha256,
    };
    assert.equal(protoLockProj.resourceLock[packRes.uri], packRes.sha256);

    // Deleting `fav.html` captures `res://icon-pack/<pack>` on auto-backup snapshot AND keeps `res://icon-pack/<pack>` active because `index.html` still uses `star`
    const delFav = deleteScreenFromProject(protoLockProj, 'fav.html');
    assert.equal(delFav.deleted, true);
    const favBackup = delFav.project.versions[delFav.project.versions.length - 1]!;
    assert.equal(
      favBackup.resourceLock?.[packRes.uri],
      packRes.sha256,
      'deleteScreenFromProject backup snapshot must retain canonical res://icon-pack/<pack> lock'
    );

    // Overwriting `index.html` via orchestrator to remove BOTH `logoV2` and `iconStarUri` after deleting `fav.html`:
    // - `packRes.uri` & `iconStarUri` & `iconHeartUri` are pruned (even without baseBeforeRun!)
    // - `logoV2.uri` & `kitFont.uri` STAY locked because `brandKit` is still mounted!
    const singleScreenBase = delFav.project;
    let overwriteStep = 0;
    const overwriteModel = new MockLanguageModelV1({
      doStream: async () => {
        overwriteStep += 1;
        if (overwriteStep === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                {
                  type: 'tool-call',
                  toolCallType: 'function',
                  toolCallId: 'tc-overwrite-clean',
                  toolName: 'write_html',
                  args: JSON.stringify({
                    filePath: 'index.html',
                    title: 'Minimal Text Home',
                    label: 'Pure typography rewrite',
                    html: '<!doctype html><html lang="en"><head><style>body{background:var(--bg);color:var(--fg);font-family:var(--font-sans,sans-serif);line-height:1.6}</style></head><body><main style="padding:32px"><h1>Pure Typography</h1><p>Editorial layout without icon-pack symbols.</p></main></body></html>',
                  }),
                },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { promptTokens: 80, completionTokens: 60 },
                },
              ],
            }),
            rawCall: { rawPrompt: null, rawSettings: {} },
          };
        }
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-delta', textDelta: 'Done.' },
              { type: 'finish', finishReason: 'stop', usage: { promptTokens: 90, completionTokens: 10 } },
            ],
          }),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    });
    const overwriteRun = await streamCloudDesignAgent(
      structuredClone(singleScreenBase),
      { projectId: singleScreenBase.id, stage: 'prototype', prompt: 'Rewrite index to pure text' },
      () => {},
      undefined,
      { model: overwriteModel, provider: 'openai', modelId: 'gpt-4.1', visionSupported: true }
    );
    for (const withBase of [true, false]) {
      const mergedAfterOverwrite = mergeAgentResultIntoLatestProject(
        structuredClone(singleScreenBase),
        overwriteRun.project,
        'prototype',
        withBase ? singleScreenBase : undefined
      );
      assert.equal(
        mergedAfterOverwrite.resourceLock?.[packRes.uri],
        undefined,
        `[withBase=${withBase}] Unused canonical res://icon-pack/<pack> lock must be pruned when last symbol is removed`
      );
      assert.equal(mergedAfterOverwrite.resourceLock?.[iconStarUri], undefined);
      assert.equal(
        mergedAfterOverwrite.resourceLock?.[logoV2.uri],
        logoV2.sha256,
        `[withBase=${withBase}] Mounted Brand Kit resource lock must never be pruned when a screen stops referencing it`
      );
      assert.equal(mergedAfterOverwrite.resourceLock?.[kitFont.uri], kitFont.sha256);
    }

    // 4. PUT /api/projects/[id] + buildCompactProjectSyncPatch propagates `resourceLock` clear to collaborators
    await saveProject(protoLockProj, wsA);
    const unlockedClientProj: ProjectRecord = {
      ...structuredClone(protoLockProj),
      resourceLock: undefined,
    };
    delete unlockedClientProj.resourceLock;
    const clearLockWirePatch = JSON.parse(
      JSON.stringify(computeProjectPatch(protoLockProj, unlockedClientProj))
    );
    const putClearRes = await projectPatchPut(
      new Request(`http://localhost:3000/api/projects/${protoLockProj.id}`, {
        method: 'PUT',
        headers: { Cookie: cookieSrc, 'Content-Type': 'application/json' },
        body: JSON.stringify(clearLockWirePatch),
      }),
      { params: Promise.resolve({ id: protoLockProj.id }) }
    );
    assert.equal(putClearRes.status, 200);
    const savedAfterClear = (await getProjectById(protoLockProj.id, wsA))!;
    assert.equal('resourceLock' in savedAfterClear, false);
    const compactClearSync = buildCompactProjectSyncPatch(savedAfterClear, [
      'productGraph',
      'resourceLock',
    ]);
    assert.ok(compactClearSync, 'productGraph + resourceLock must remain eligible for compact sync');
    assert.equal(
      'resourceLock' in compactClearSync!,
      false,
      'Cleared resourceLock must be omitted from compact sync patch while resourceLock is in changedKeys'
    );

    // 5. Multi-hop BFS parent-before-child composite collision (`template -> component -> dataset`) +
    //    mutual composite cycle (`cycle-a <-> cycle-b`) + custom DS `componentsHtml`-only asset +
    //    RBAC L2 officialLocked history immutability
    const compDataset = await createWorkspaceResource({
      workspaceId: wsA,
      kind: 'dataset',
      name: 'Nested Menu Data',
      slugHint: 'nested-menu',
      textContent: JSON.stringify([{ id: 'm1', logo: logoV2.uri }]),
      mimeTypeHint: 'application/json',
    });
    const childCardComp = await createWorkspaceResource({
      workspaceId: wsA,
      kind: 'component',
      name: 'Child Menu Card',
      slugHint: 'child-menu-card',
      textContent: `<article data-src="${compDataset.uri}"><img src="${logoV2.uri}" alt="Card"></article>`,
      mimeTypeHint: 'text/html',
    });
    const parentShellTpl = await createWorkspaceResource({
      workspaceId: wsA,
      kind: 'template',
      name: 'Parent Flagship Shell',
      slugHint: 'parent-flagship-shell',
      textContent: `<!doctype html><html><body><div data-embed="${childCardComp.uri}"></div></body></html>`,
      mimeTypeHint: 'text/html',
    });
    // Mutual cycle: cycle-a references cycle-b AND cycle-b references cycle-a
    const cycleA = await createWorkspaceResource({
      workspaceId: wsA,
      kind: 'component',
      name: 'Cycle Component A',
      slugHint: 'cycle-comp-a',
      textContent: `<div data-peer="res://component/cycle-comp-b">A</div>`,
      mimeTypeHint: 'text/html',
    });
    const cycleB = await createWorkspaceResource({
      workspaceId: wsA,
      kind: 'component',
      name: 'Cycle Component B',
      slugHint: 'cycle-comp-b',
      textContent: `<div data-peer="${cycleA.uri}">B</div>`,
      mimeTypeHint: 'text/html',
    });

    const dsOnlySlug = 'hardening-custom-ds';
    await upsertCustomDsRecord({
      slug: dsOnlySlug,
      workspaceId: wsA,
      manifest: {
        id: dsOnlySlug,
        slug: dsOnlySlug,
        name: 'Hardening DS',
        category: '品牌规范',
        description: 'Specimen badge test',
        swatch: { accent: '#0f766e', bg: '#ffffff', ink: '#111111' },
        files: ['DESIGN.md', 'tokens.css'],
        isCustom: true,
      },
      designMd: '# Hardening DS',
      tokensCss: ':root { --bg: #fff; --fg: #111; --accent: #0f766e; }',
      componentsHtml: `<header><img src="${dsBadge.uri}" alt="Specimen Badge"></header>`,
    });

    const compositeProj = makeBaseProject('proj-composite-dag', wsA);
    compositeProj.activeStage = 'prototype';
    compositeProj.productGraph.designSystemSlug = dsOnlySlug;
    compositeProj.productGraph.boundResourceUris = [cycleA.uri];
    // Screen only directly references `parentShellTpl.uri`, so BFS discovers `parentShellTpl` BEFORE `childCardComp` BEFORE `compDataset`!
    compositeProj.files = {
      'index.html': `<!doctype html><html><body><section data-tpl="${parentShellTpl.uri}"></section><img src="${logoV2.uri}"></body></html>`,
    };
    compositeProj.versions = [
      {
        id: 'ver-logo-v1',
        projectId: compositeProj.id,
        parentVersionId: null,
        branchName: 'main',
        stage: 'prototype',
        kind: 'prototype_html',
        filePath: 'index.html',
        label: 'Logo V1 Snapshot',
        content: `<!doctype html><html><body><img src="${logoV2.uri}"></body></html>`,
        resourceLock: { [logoV2.uri]: logoV1.sha256 },
        createdAt: '2026-12-31T02:00:00.000Z',
      },
    ];
    await saveProject(compositeProj, wsA);

    const exportCompRes = await projectExportGet(
      new Request(`http://localhost:3000/api/projects/${compositeProj.id}/export?format=hidesign-json`, {
        headers: { Cookie: cookieSrc },
      }),
      { params: Promise.resolve({ id: compositeProj.id }) }
    );
    assert.equal(exportCompRes.status, 200);
    const compArchive = JSON.parse(await exportCompRes.text());
    const exportedResList = compArchive.resourceBundle.resources as Array<{ uri: string }>;
    assert.ok(
      exportedResList.some((r) => r.uri === dsBadge.uri),
      'Resources referenced exclusively in customDesignSystem.componentsHtml must be bundled into resourceBundle'
    );
    // Confirm BFS exported parentShellTpl BEFORE childCardComp BEFORE compDataset
    const tplIdx = exportedResList.findIndex((r) => r.uri === parentShellTpl.uri);
    const cardIdx = exportedResList.findIndex((r) => r.uri === childCardComp.uri);
    const dsIdx = exportedResList.findIndex((r) => r.uri === compDataset.uri);
    assert.ok(tplIdx >= 0 && cardIdx > tplIdx && dsIdx > cardIdx);

    // Seed target workspace with colliding `officialLocked: true` composites AND an `officialLocked: true` logoV2 WITHOUT v1 history!
    await createWorkspaceResource({
      workspaceId: wsTarget,
      kind: 'dataset',
      name: 'Target Existing Nested Menu',
      slugHint: 'nested-menu',
      officialLocked: true,
      textContent: JSON.stringify([{ id: 'other' }]),
      mimeTypeHint: 'application/json',
    });
    await createWorkspaceResource({
      workspaceId: wsTarget,
      kind: 'component',
      name: 'Target Existing Child Card',
      slugHint: 'child-menu-card',
      officialLocked: true,
      textContent: '<div>Different Card</div>',
      mimeTypeHint: 'text/html',
    });
    await createWorkspaceResource({
      workspaceId: wsTarget,
      kind: 'template',
      name: 'Target Existing Shell',
      slugHint: 'parent-flagship-shell',
      officialLocked: true,
      textContent: '<!doctype html><html><body>Different Shell</body></html>',
      mimeTypeHint: 'text/html',
    });
    await createWorkspaceResource({
      workspaceId: wsTarget,
      kind: 'component',
      name: 'Target Existing Cycle A',
      slugHint: 'cycle-comp-a',
      officialLocked: true,
      textContent: '<div>Native Cycle A</div>',
      mimeTypeHint: 'text/html',
    });
    await createWorkspaceResource({
      workspaceId: wsTarget,
      kind: 'component',
      name: 'Target Existing Cycle B',
      slugHint: 'cycle-comp-b',
      officialLocked: true,
      textContent: '<div>Native Cycle B</div>',
      mimeTypeHint: 'text/html',
    });
    const lockedSharedLogoNoHistory = await createWorkspaceResource({
      workspaceId: wsTarget,
      kind: 'vector',
      name: 'Official Locked Same V2 Logo',
      slugHint: 'hardening-mark',
      officialLocked: true,
      textContent:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" fill="#0f766e"/></svg>',
    });
    assert.equal(lockedSharedLogoNoHistory.sha256, logoV2.sha256);

    // Import with `canWriteDesignSystem: false` (editor RBAC):
    // - Must NOT mutate `lockedSharedLogoNoHistory.history` on L2!
    // - Must rewrite multi-hop `parent-flagship-shell -> child-menu-card -> nested-menu` bottom-up!
    // - Must rewrite mutual cycle `cycle-comp-a <-> cycle-comp-b` simultaneously!
    const targetPid = 'proj-target-l1-dag';
    const dagRestore = await restoreArchivedResourceBundle({
      workspaceId: wsTarget,
      targetProjectId: targetPid,
      bundle: compArchive.resourceBundle,
      canWriteDesignSystem: false,
      actor: { userId: 'u-editor', userName: 'Editor', role: 'editor' },
    });

    const targetSharedAfter = await listWorkspaceResources({ workspaceId: wsTarget });
    const sharedLogoAfter = targetSharedAfter.find((r) => r.id === lockedSharedLogoNoHistory.id)!;
    assert.equal(
      (sharedLogoAfter.history || []).length,
      0,
      'canWriteDesignSystem=false must never mutate officialLocked/shared L2 resource history'
    );

    const targetL1List = await listWorkspaceResources({
      workspaceId: wsTarget,
      onlyProjectTemp: true,
      projectId: targetPid,
    });
    const l1LogoWithHist = targetL1List.find((r) => r.kind === 'vector' && (r.history || []).length > 0);
    assert.ok(
      l1LogoWithHist && l1LogoWithHist.history?.some((h) => h.sha256 === logoV1.sha256),
      'L1 project-scoped fallback must preserve historical v1 lock blob without mutating L2'
    );

    const newDsUri = dagRestore.uriRewriteMap[compDataset.uri]!;
    const newCardUri = dagRestore.uriRewriteMap[childCardComp.uri]!;
    const newTplUri = dagRestore.uriRewriteMap[parentShellTpl.uri]!;
    assert.ok(newDsUri && newDsUri !== compDataset.uri);
    assert.ok(newCardUri && newCardUri !== childCardComp.uri);
    assert.ok(newTplUri && newTplUri !== parentShellTpl.uri);

    const restoredCard = targetL1List.find((r) => r.uri === newCardUri)!;
    const restoredTpl = targetL1List.find((r) => r.uri === newTplUri)!;
    const restoredCardBlob = (await getCasBlobBuffer(restoredCard.sha256))!;
    const restoredTplBlob = (await getCasBlobBuffer(restoredTpl.sha256))!;
    assert.ok(
      restoredCardBlob.buffer.toString('utf8').includes(newDsUri),
      'Child component CAS blob must rewrite nested dataset URI'
    );
    assert.ok(
      restoredTplBlob.buffer.toString('utf8').includes(newCardUri),
      'Parent template exported BEFORE child component must still rewrite child component URI via topological sort'
    );

    const newCycleAUri = dagRestore.uriRewriteMap[cycleA.uri]!;
    const newCycleBUri = dagRestore.uriRewriteMap[cycleB.uri]!;
    assert.ok(newCycleAUri && newCycleAUri !== cycleA.uri);
    assert.ok(newCycleBUri && newCycleBUri !== cycleB.uri);
    const restoredCycleA = targetL1List.find((r) => r.uri === newCycleAUri)!;
    const restoredCycleB = targetL1List.find((r) => r.uri === newCycleBUri)!;
    const cycleABlob = (await getCasBlobBuffer(restoredCycleA.sha256))!;
    const cycleBBlob = (await getCasBlobBuffer(restoredCycleB.sha256))!;
    assert.ok(
      cycleABlob.buffer.toString('utf8').includes(newCycleBUri) &&
        cycleBBlob.buffer.toString('utf8').includes(newCycleAUri),
      'Mutual composite cycle (A <-> B) must rewrite both disambiguated URIs simultaneously'
    );

    // Verify GET /api/resources?includeProjectScoped=1 returns both L2 and L1 resources (L2 first)
    const allScopedResp = await resourcesListGet(
      new Request('http://localhost:3000/api/resources?includeProjectScoped=1', {
        headers: { Cookie: cookieTarget },
      })
    );
    assert.equal(allScopedResp.status, 200);
    const allScopedJson = (await allScopedResp.json()) as {
      resources: Array<{ id: string; projectId?: string }>;
    };
    assert.ok(allScopedJson.resources.some((r) => !r.projectId));
    assert.ok(allScopedJson.resources.some((r) => r.projectId === targetPid));
    const firstL1Pos = allScopedJson.resources.findIndex((r) => Boolean(r.projectId));
    const lastL2Pos = allScopedJson.resources.map((r) => !r.projectId).lastIndexOf(true);
    assert.ok(lastL2Pos < firstL1Pos, 'includeProjectScoped=1 must prioritize L2 shared resources ahead of L1');
    }
  );
});
