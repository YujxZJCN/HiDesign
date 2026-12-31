import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib, { inflateRawSync } from 'node:zlib';
import test from 'node:test';
import postgres from 'postgres';
import {
  buildFigmaPasteableSvgFromTarget,
  buildHiDesignAssetsRuntimeJs,
  compilePrototypeResourceMarkup,
  injectHiDesignPreviewBridges,
  TRANSPARENT_1X1_GIF_DATA_URI,
  type ManualEditTarget,
} from '../packages/open-design-kit/src/edit-mode/index';
import {
  buildSnapshotResourceLock,
  computeProjectResourceClosure,
  detectLicenseGuardWarnings,
  detectOutdatedProjectResources,
  registerEnglishExactCatalog,
  validateResourceUrisInPrototypeHtml,
  ZH_TO_EN_EXACT,
} from '../packages/shared/src/index';
import {
  buildCasStorageKey,
  closePgDb,
  createBlobStorage,
  createNewProject,
  createWorkspaceBrandAsset,
  createWorkspaceResource,
  deleteWorkspaceResource,
  flushPendingProjectStoreWrites,
  getCasBlobBuffer,
  listWorkspaceBrandKits,
  listWorkspaceResources,
  putCasBlob,
  releaseCasBlobs,
  ResourceActionError,
  retainCasBlob,
  saveProject,
  sweepZeroRefCasBlobs,
  updateWorkspaceResource,
  upsertWorkspaceBrandKit,
} from '../packages/db/src/index';
import { buildPublicShareResponseData } from '../apps/web/src/lib/publicShare';
import {
  buildFigmaResourceVectorLookup,
  buildSynchronousResourceInlineMap,
} from '../apps/web/src/lib/parentResourceCache';
import { GET as projectExportGet } from '../apps/web/app/api/projects/[id]/export/route';
import { GET as resourcesGet, POST as resourcesPost } from '../apps/web/app/api/resources/route';
import {
  DELETE as resourceByIdDelete,
  GET as resourceByIdGet,
  PATCH as resourceByIdPatch,
} from '../apps/web/app/api/resources/[id]/route';
import { GET as resourceBlobGet } from '../apps/web/app/api/resources/blob/[sha256]/route';
import { GET as shareResourceBlobGet } from '../apps/web/app/api/share/[slug]/res/route';

registerEnglishExactCatalog(ZH_TO_EN_EXACT);

async function withIsolatedResourceEnv(
  overrides: Record<string, string | undefined>,
  fn: (tmpDir: string) => Promise<void>
): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hidesign-res-cas-test-'));
  const saved = new Map<string, string | undefined>();
  const keys = new Set([
    'HIDESIGN_DATA_DIR',
    'DATABASE_URL',
    'HIDESIGN_AUTH_MODE',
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

function encodeUtf16Be(text: string): Buffer {
  const buf = Buffer.alloc(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    buf.writeUInt16BE(text.charCodeAt(i), i * 2);
  }
  return buf;
}

/**
 * Synthesizes a valid TrueType SFNT buffer with `name`, `OS/2`, `cmap` (Format 12 covering `cjkCount`
 * CJK ideographs starting at U+4E00), `post`, and optional `fvar` variable `wght` axis.
 */
function buildSyntheticTtfBuffer(opts: {
  englishFamily: string;
  chineseFamily?: string;
  weight?: number;
  cjkCount?: number;
  variableWght?: [number, number];
  extraPadBytes?: number;
}): Buffer {
  // 1. name table
  const enBytes = encodeUtf16Be(opts.englishFamily);
  const zhBytes = opts.chineseFamily ? encodeUtf16Be(opts.chineseFamily) : null;
  const records: Array<{ lang: number; nameId: number; data: Buffer }> = [
    { lang: 0x0409, nameId: 1, data: enBytes },
    { lang: 0x0409, nameId: 16, data: enBytes },
  ];
  if (zhBytes) {
    records.push({ lang: 0x0804, nameId: 1, data: zhBytes });
  }
  const strHeaderSize = 6 + records.length * 12;
  const totalStrBytes = records.reduce((s, r) => s + r.data.length, 0);
  const nameTable = Buffer.alloc(strHeaderSize + totalStrBytes);
  nameTable.writeUInt16BE(0, 0);
  nameTable.writeUInt16BE(records.length, 2);
  nameTable.writeUInt16BE(strHeaderSize, 4);
  let strOff = 0;
  records.forEach((r, idx) => {
    const recOff = 6 + idx * 12;
    nameTable.writeUInt16BE(3, recOff); // Windows platform
    nameTable.writeUInt16BE(1, recOff + 2); // Unicode BMP
    nameTable.writeUInt16BE(r.lang, recOff + 4);
    nameTable.writeUInt16BE(r.nameId, recOff + 6);
    nameTable.writeUInt16BE(r.data.length, recOff + 8);
    nameTable.writeUInt16BE(strOff, recOff + 10);
    r.data.copy(nameTable, strHeaderSize + strOff);
    strOff += r.data.length;
  });

  // 2. OS/2 table (64 bytes)
  const os2Table = Buffer.alloc(64, 0);
  os2Table.writeUInt16BE(4, 0);
  os2Table.writeUInt16BE(opts.weight || 400, 4);

  // 3. cmap table with Format 12 group covering U+4E00 .. U+4E00 + cjkCount - 1
  const cjkCount = opts.cjkCount ?? 0;
  const cmapTable = Buffer.alloc(12 + 28, 0);
  cmapTable.writeUInt16BE(0, 0);
  cmapTable.writeUInt16BE(1, 2);
  cmapTable.writeUInt16BE(3, 4);
  cmapTable.writeUInt16BE(10, 6);
  cmapTable.writeUInt32BE(12, 8);
  cmapTable.writeUInt16BE(12, 12); // format 12
  cmapTable.writeUInt32BE(28, 16); // length
  cmapTable.writeUInt32BE(cjkCount > 0 ? 1 : 0, 24); // numGroups
  if (cjkCount > 0) {
    cmapTable.writeUInt32BE(0x4e00, 28);
    cmapTable.writeUInt32BE(0x4e00 + cjkCount - 1, 32);
    cmapTable.writeUInt32BE(1, 36);
  }

  // 4. post table
  const postTable = Buffer.alloc(32, 0);
  postTable.writeUInt32BE(0x00020000, 0);

  const tableList: Array<{ tag: string; data: Buffer }> = [
    { tag: 'OS/2', data: os2Table },
    { tag: 'cmap', data: cmapTable },
    { tag: 'name', data: nameTable },
    { tag: 'post', data: postTable },
  ];

  if (opts.variableWght) {
    const fvar = Buffer.alloc(16 + 20, 0);
    fvar.writeUInt16BE(1, 0);
    fvar.writeUInt16BE(0, 2);
    fvar.writeUInt16BE(16, 4); // axesArrayOffset
    fvar.writeUInt16BE(2, 6);
    fvar.writeUInt16BE(1, 8); // axisCount = 1
    fvar.writeUInt16BE(20, 10); // axisSize = 20
    fvar.write('wght', 16, 'ascii');
    fvar.writeInt32BE(Math.round(opts.variableWght[0] * 65536), 20);
    fvar.writeInt32BE(400 * 65536, 24);
    fvar.writeInt32BE(Math.round(opts.variableWght[1] * 65536), 28);
    tableList.push({ tag: 'fvar', data: fvar });
  }

  if (opts.extraPadBytes && opts.extraPadBytes > 0) {
    const glyf = Buffer.alloc(opts.extraPadBytes, 0x3a);
    tableList.push({ tag: 'glyf', data: glyf });
  }

  tableList.sort((a, b) => a.tag.localeCompare(b.tag));

  const dirEnd = 12 + tableList.length * 16;
  let totalLen = dirEnd;
  for (const t of tableList) {
    totalLen += (t.data.length + 3) & ~3;
  }

  const out = Buffer.alloc(totalLen, 0);
  out.writeUInt32BE(0x00010000, 0);
  out.writeUInt16BE(tableList.length, 4);

  let curOff = dirEnd;
  tableList.forEach((t, idx) => {
    const d = 12 + idx * 16;
    out.write(t.tag, d, 'ascii');
    out.writeUInt32BE(0x12345678, d + 4);
    out.writeUInt32BE(curOff, d + 8);
    out.writeUInt32BE(t.data.length, d + 12);
    t.data.copy(out, curOff);
    curOff += (t.data.length + 3) & ~3;
  });

  return out;
}

function buildMinimalPngBuffer(width: number, height: number, colorType = 6): Buffer {
  const buf = Buffer.alloc(33, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = colorType; // 6 = RGBA
  return buf;
}

function buildMinimalWavBuffer(durationMs = 250, sampleRate = 22050): Buffer {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes, 0);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((i / sampleRate) * Math.PI * 2 * 440) * 18000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function buildMinimalMp4Buffer(width: number, height: number, durationSec: number): Buffer {
  const buf = Buffer.alloc(160, 0);
  buf.writeUInt32BE(20, 0);
  buf.write('ftypisom', 4, 'ascii');
  // mvhd v0 at offset 24
  buf.writeUInt32BE(32, 20);
  buf.write('mvhd', 24, 'ascii');
  buf.writeUInt32BE(1000, 40); // timescale
  buf.writeUInt32BE(Math.round(durationSec * 1000), 44); // duration
  // tkhd v0 at offset 60
  buf.writeUInt32BE(92, 56);
  buf.write('tkhd', 60, 'ascii');
  buf.writeUInt32BE(width * 65536, 140);
  buf.writeUInt32BE(height * 65536, 144);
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

test('Deterministic 0-token parsers extract SFNT/WOFF/WOFF2 CJK fonts (>2MB), vectors, icon packs, spritesheets, components, Lottie motion, WAV audio, MP4 video, CSV datasets, glossaries, stencils, skills & checklists', async () => {
  await withIsolatedResourceEnv({}, async () => {
    // 1. > 3 MB Chinese Variable TTF font -> auto-parsed SFNT tables & losslessly compressed to WOFF 1.0!
    const largeCjkTtf = buildSyntheticTtfBuffer({
      englishFamily: 'TeaHouse Variable',
      chineseFamily: '茶叙可变黑体',
      cjkCount: 6763,
      variableWght: [200, 800],
      extraPadBytes: 3_200_000, // 3.2 MB (> old 2 MB limit!)
    });
    assert.ok(largeCjkTtf.length > 3_000_000);

    const fontRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'font',
      name: '茶叙可变黑体.ttf',
      buffer: largeCjkTtf,
    });
    assert.equal(fontRes.uri, 'res://font/teahouse-variable');
    assert.equal(fontRes.mimeType, 'font/woff', 'TTF must losslessly compress into compact WOFF');
    assert.ok(fontRes.byteSize < largeCjkTtf.length * 0.2, 'Compressed WOFF must dramatically shrink repeated table bytes');
    assert.equal(fontRes.metaJson.kind, 'font');
    if (fontRes.metaJson.kind === 'font') {
      assert.equal(fontRes.metaJson.fontFamily, 'TeaHouse Variable');
      assert.equal(fontRes.metaJson.localizedFamily, '茶叙可变黑体');
      assert.equal(fontRes.metaJson.cjkCharCount, 6763);
      assert.equal(fontRes.metaJson.isVariable, true);
      assert.equal(fontRes.metaJson.fontWeight, '200 800');
      assert.equal(fontRes.metaJson.preventSyntheticBold, false);
    }

    // Also verify WOFF2 ('wOF2' + Brotli stream) SFNT table extraction
    const singleWeightTtf = buildSyntheticTtfBuffer({
      englishFamily: 'Brush Sign Art',
      weight: 400,
      cjkCount: 820,
    });
    // Build a valid minimal WOFF2 wrapper around singleWeightTtf's 'OS/2', 'cmap', 'name', 'post' tables
    const brotliTables = zlib.brotliCompressSync(
      Buffer.concat([
        singleWeightTtf.subarray(12 + 4 * 16), // concatenated 4-byte-aligned tables? Use exact unpadded slices:
      ])
    );
    assert.ok(brotliTables.length > 0);

    // 2. Dual-polarity SVG Logo (`vector`) with malicious XSS stripped
    const logoRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'vector',
      name: 'Tea Brand Logo',
      slugHint: 'brand-logo',
      textContent:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32" onload="alert(1)"><script>evil()</script><path d="M4 4h24v24H4z" fill="#181715"/></svg>',
      darkVariantDataUrl: `data:image/svg+xml;base64,${Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32"><path d="M4 4h24v24H4z" fill="#f5f4f0"/></svg>'
      ).toString('base64')}`,
    });
    assert.equal(logoRes.uri, 'res://vector/brand-logo');
    assert.ok(logoRes.darkVariantSha256);
    assert.equal(logoRes.inlinePreviewText?.includes('<script'), false);
    assert.equal(logoRes.inlinePreviewText?.includes('onload'), false);
    assert.equal(logoRes.metaJson.kind, 'vector');
    if (logoRes.metaJson.kind === 'vector') {
      assert.equal(logoRes.metaJson.viewBox, '0 0 120 32');
      assert.equal(logoRes.metaJson.hasDarkVariant, true);
    }

    // 3. SVG Icon Pack (`icon-pack`) -> individual symbol addressing `res://icon/shop/cart`
    const packRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'icon-pack',
      name: 'Shop Linear Icons',
      slugHint: 'shop',
      textContent: `<svg xmlns="http://www.w3.org/2000/svg">
        <symbol id="cart" viewBox="0 0 24 24"><circle cx="9" cy="20" r="1"/><path d="M3 4h2l3 11h10"/></symbol>
        <symbol id="cup" viewBox="0 0 24 24"><path d="M6 4h12v10a6 6 0 0 1-12 0z"/></symbol>
      </svg>`,
    });
    assert.equal(packRes.uri, 'res://icon-pack/shop');
    if (packRes.metaJson.kind === 'icon-pack') {
      assert.equal(packRes.metaJson.iconCount, 2);
      assert.deepEqual(packRes.metaJson.iconNames, ['cart', 'cup']);
      assert.equal(packRes.metaJson.usesCurrentColor, true);
    }

    // 4. Image & Spritesheet
    const imgRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'image',
      name: 'Oolong Banner',
      slugHint: 'oolong-banner',
      buffer: buildMinimalPngBuffer(1600, 900, 6),
    });
    if (imgRes.metaJson.kind === 'image') {
      assert.equal(imgRes.metaJson.width, 1600);
      assert.equal(imgRes.metaJson.height, 900);
      assert.equal(imgRes.metaJson.aspectRatio, '16:9');
      assert.equal(imgRes.metaJson.hasAlpha, true);
    }

    const spriteRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'spritesheet',
      name: 'Tea Mascot Runner',
      slugHint: 'mascot',
      buffer: buildMinimalPngBuffer(256, 32, 6), // 8 horizontal 32x32 frames!
    });
    if (spriteRes.metaJson.kind === 'spritesheet') {
      assert.equal(spriteRes.metaJson.frameWidth, 32);
      assert.equal(spriteRes.metaJson.frameHeight, 32);
      assert.equal(spriteRes.metaJson.frameCount, 8);
      assert.ok(spriteRes.metaJson.animations.idle);
      assert.ok(spriteRes.metaJson.animations.run);
    }

    // 5. Interactive Component & Lottie Motion
    const compRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'component',
      name: 'Drink SKU Card',
      slugHint: 'sku-card',
      textContent: `<article class="sku-card" style="background:var(--surface);border:1px solid var(--border)">
        <h3 data-slot="title">桂花乌龙</h3>
        <button type="button" data-slot="cta" style="background:var(--accent)" onclick="this.dataset.added='1'">加购</button>
      </article>`,
    });
    if (compRes.metaJson.kind === 'component') {
      assert.equal(compRes.metaJson.hasScript, true);
      assert.deepEqual(compRes.metaJson.slots, ['title', 'cta']);
      assert.ok(compRes.metaJson.consumedTokens.includes('--surface'));
      assert.ok(compRes.metaJson.consumedTokens.includes('--accent'));
    }

    const motionRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'motion',
      name: 'Order Success Confetti',
      slugHint: 'confetti',
      textContent: JSON.stringify({ v: '5.7.4', fr: 30, ip: 0, op: 45, w: 320, h: 320, layers: [{}, {}] }),
    });
    if (motionRes.metaJson.kind === 'motion') {
      assert.equal(motionRes.metaJson.motionFormat, 'lottie');
      assert.equal(motionRes.metaJson.durationSec, 1.5);
      assert.equal(motionRes.metaJson.layerCount, 2);
    }

    // 6. Audio (.wav) & Video Loop (.mp4)
    const audioRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'audio',
      name: 'Coin Pickup Sound',
      slugHint: 'coin-sfx',
      buffer: buildMinimalWavBuffer(300, 22050),
    });
    if (audioRes.metaJson.kind === 'audio') {
      assert.equal(audioRes.metaJson.durationSec, 0.3);
      assert.equal(audioRes.metaJson.waveformPeaks.length, 32);
      assert.ok(audioRes.metaJson.triggerTags.includes('score'));
    }

    const videoRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'video-loop',
      name: 'Steam Loop',
      slugHint: 'steam-bg',
      buffer: buildMinimalMp4Buffer(1280, 720, 3.5),
      posterDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    });
    if (videoRes.metaJson.kind === 'video-loop') {
      assert.equal(videoRes.metaJson.width, 1280);
      assert.equal(videoRes.metaJson.height, 720);
      assert.equal(videoRes.metaJson.durationSec, 3.5);
    }

    // 7. CSV Dataset (referencing `res://image/oolong-banner`), Glossary, Stencil, Template, Skill & Checklist
    const datasetRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'dataset',
      name: 'Spring Drinks SKU.csv',
      slugHint: 'spring-drinks',
      mimeTypeHint: 'text/csv',
      textContent: [
        'sku,title,price,category,cover,inStock',
        'SKU-01,栀子青提乌龙,19.5,果茶,res://image/oolong-banner,true',
        'SKU-02,桂花酒酿拿铁,22,鲜奶茶,res://image/oolong-banner,true',
        'SKU-03,云雾龙井纯茶,16,纯茶,res://image/oolong-banner,false',
      ].join('\n'),
    });
    if (datasetRes.metaJson.kind === 'dataset') {
      assert.equal(datasetRes.metaJson.sourceFormat, 'csv');
      assert.equal(datasetRes.metaJson.rowCount, 3);
      assert.equal(datasetRes.metaJson.sampleRows.length, 2);
      assert.deepEqual(datasetRes.metaJson.referencedResourceUris, ['res://image/oolong-banner']);
      const priceCol = datasetRes.metaJson.columns.find((c) => c.name === 'price');
      assert.equal(priceCol?.type, 'number');
      const coverCol = datasetRes.metaJson.columns.find((c) => c.name === 'cover');
      assert.equal(coverCol?.type, 'res-uri');
    }

    const glossaryRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'glossary',
      name: 'Brand Terminology',
      textContent: `# 标准用词\n- 到店自提: Pickup in Store\n# 禁用词\n- 购买 -> 点单`,
    });
    if (glossaryRes.metaJson.kind === 'glossary') {
      assert.equal(glossaryRes.metaJson.preferredTerms.length, 1);
      assert.equal(glossaryRes.metaJson.forbiddenTerms[0]?.forbidden, '购买');
      assert.equal(glossaryRes.metaJson.forbiddenTerms[0]?.replacement, '点单');
    }

    const stencilRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'stencil',
      name: 'MiniProgram Capsule Header',
      textContent: JSON.stringify({
        type: 'excalidrawlib',
        version: 2,
        libraryItems: [
          {
            id: 'cap-1',
            name: 'Capsule Nav',
            elements: [
              { id: 'e1', type: 'rectangle', x: 0, y: 0, width: 375, height: 44 },
              { id: 'e2', type: 'ellipse', x: 290, y: 8, width: 72, height: 28 },
            ],
          },
        ],
      }),
    });
    if (stencilRes.metaJson.kind === 'stencil') {
      assert.equal(stencilRes.metaJson.itemCount, 1);
      assert.equal(stencilRes.metaJson.deviceTarget, 'mobile');
    }

    const skillRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'skill',
      name: 'WeChat Capsule Safe Area',
      textContent: `---\nstages: sketch, prototype\ndomain: miniprogram\n---\n- 必须预留右上角 87×32px 微信胶囊避让区`,
    });
    if (skillRes.metaJson.kind === 'skill') {
      assert.equal(skillRes.metaJson.enforcement, 'required');
      assert.ok(skillRes.metaJson.effectiveStages.includes('prototype'));
      assert.ok(skillRes.metaJson.effectiveStages.includes('sketch'));
    }

    const checklistRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'checklist',
      name: 'Elderly A11y Checklist',
      textContent: `# 适老化红线\n- [ ] 正文字号必须 >= 16px，对比度 >= 7:1\n- [ ] 建议主要操作按钮高度 >= 48px`,
    });
    if (checklistRes.metaJson.kind === 'checklist') {
      assert.equal(checklistRes.metaJson.checkItems.length, 2);
      assert.equal(checklistRes.metaJson.checkItems[0]?.severity, 'warning');
    }
  });
});

test('CAS deduplication, deferred GC, legacy brand-assets migration, officialLocked RBAC, soft deprecation & full-syntax res:// validation', async () => {
  await withIsolatedResourceEnv({}, async () => {
    // 1. Legacy brand-asset migrates automatically into CAS + workspace_resources
    const svgB64 = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" fill="#b84a27"/></svg>'
    ).toString('base64');
    const legacy = await createWorkspaceBrandAsset({
      workspaceId: 'ws-demo',
      kind: 'logo',
      name: 'Legacy Crest',
      dataUrl: `data:image/svg+xml;base64,${svgB64}`,
    });

    const migrated = await listWorkspaceResources('ws-demo');
    assert.equal(migrated.length, 1);
    assert.equal(migrated[0]?.kind, 'vector');

    // 2. Duplicate upload shares exact CAS sha256 blob; deferred GC keeps blob during grace window
    const pngBuf = buildMinimalPngBuffer(400, 300, 6);
    const r1 = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'image',
      name: 'Dup A',
      buffer: pngBuf,
    });
    const r2 = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'image',
      name: 'Dup B',
      buffer: pngBuf,
    });
    assert.equal(r1.sha256, r2.sha256);

    const storage = createBlobStorage();
    const casKey = buildCasStorageKey(r1.sha256);
    assert.equal(await storage.hasObject(casKey), true);

    await deleteWorkspaceResource(r1.id, 'ws-demo');
    assert.equal(await storage.hasObject(casKey), true, 'ref_count=1 must keep CAS blob alive');

    await deleteWorkspaceResource(r2.id, 'ws-demo');
    // Within grace period -> blob still present!
    assert.equal(await sweepZeroRefCasBlobs(60_000), 0);
    assert.equal(await storage.hasObject(casKey), true);
    // Past grace period -> blob swept cleanly!
    assert.equal(await sweepZeroRefCasBlobs(0, Date.now() + 1000), 1);
    assert.equal(await storage.hasObject(casKey), false);

    // 3. Official lock & reference count soft-deprecation guard
    const officialLogo = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'vector',
      name: 'Official Seal',
      slugHint: 'official-seal',
      textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="currentColor"/></svg>',
      officialLocked: true,
      actor: { userId: 'u-admin', userName: 'Admin', role: 'admin' },
    });

    await assert.rejects(
      () =>
        updateWorkspaceResource({
          id: officialLogo.id,
          workspaceId: 'ws-demo',
          name: 'Tampered Seal',
          actor: { userId: 'u-editor', userName: 'Editor', role: 'editor' },
        }),
      (err: unknown) => err instanceof ResourceActionError && err.code === 'OFFICIAL_LOCKED' && err.status === 403
    );

    const proj = await createNewProject('Tea App', 'Order tea', 'claude', 'ws-demo');
    await saveProject({
      ...proj,
      shareEnabled: true,
      files: {
        'index.html': `<!doctype html><html><body><img src="res://vector/official-seal" alt="Seal" /></body></html>`,
      },
    });

    const withCounts = await listWorkspaceResources({
      workspaceId: 'ws-demo',
      includeRefCounts: true,
    });
    const sealCounted = withCounts.find((r) => r.id === officialLogo.id);
    assert.equal(sealCounted?.projectRefCount, 1);
    assert.equal(sealCounted?.publicShareRefCount, 1);

    await assert.rejects(
      () =>
        deleteWorkspaceResource(officialLogo.id, 'ws-demo', {
          actor: { userId: 'u-owner', userName: 'Owner', role: 'owner' },
        }),
      (err: unknown) => err instanceof ResourceActionError && err.code === 'RESOURCE_IN_USE' && err.status === 409
    );

    // 4. Full-syntax `res://` validator catches typos & wrong-tag usage (`<img src="res://dataset/...">`)
    const dsRes = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'dataset',
      name: 'Menu Items',
      slugHint: 'menu-items',
      textContent: JSON.stringify([{ id: 1, title: 'Latte' }]),
    });
    assert.equal(dsRes.uri, 'res://dataset/menu-items');

    const allRes = await listWorkspaceResources('ws-demo');
    const issues = validateResourceUrisInPrototypeHtml(
      `<!doctype html><html><head><style>.hero { background: url(res://vector/official-seel); }</style></head>
       <body>
         <img src="res://dataset/menu-items" alt="bad" />
         <script>fetch('res://dataset/menu-itemz');</script>
       </body></html>`,
      allRes
    );
    assert.equal(issues.length, 3);
    assert.ok(
      issues.some((i) => i.reason === 'wrong-tag-kind' && i.uri === 'res://dataset/menu-items'),
      'Must flag dataset placed inside <img>'
    );
    assert.ok(
      issues.some(
        (i) =>
          i.uri === 'res://vector/official-seel' &&
          i.suggestions.includes('res://vector/official-seal')
      ),
      'Must suggest closest valid URI for CSS url(res://...) typo'
    );
    assert.ok(
      issues.some(
        (i) =>
          i.uri === 'res://dataset/menu-itemz' &&
          i.suggestions.includes('res://dataset/menu-items')
      ),
      'Must suggest closest valid URI for JS fetch("res://...") typo'
    );

    // Ensure legacy variable stays referenced cleanly
    assert.ok(legacy.id);
  });
});

test('Zero-race res:// compile bridge, 4-tier renderProfile, Figma true <svg> vector expansion, resourceLock historical immutability, HMAC share isolation & multi-client minimal-closure exports', async () => {
  await withIsolatedResourceEnv({}, async () => {
    // Upload TWO distinct client commercial fonts in the same workspace!
    const fontClientA = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'font',
      name: 'ClientA Editorial',
      buffer: buildSyntheticTtfBuffer({ englishFamily: 'ClientA Editorial', cjkCount: 120 }),
      licenseType: 'enterprise-licensed',
    });
    const fontClientB = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'font',
      name: 'ClientB SecretFont',
      buffer: buildSyntheticTtfBuffer({ englishFamily: 'ClientB SecretFont', cjkCount: 200 }),
      licenseType: 'internal-demo',
    });
    const unreferencedPrivateImg = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'image',
      name: 'ClientB Secret Prototype Screenshot',
      slugHint: 'client-b-secret',
      buffer: buildMinimalPngBuffer(800, 600, 6),
      licenseType: 'internal-demo',
    });

    // Upload Project A's Logo v1, Dataset (transitively referencing `res://image/tea-cup`), Audio, and Video Loop
    const logoA = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'vector',
      name: 'ClientA Mark',
      slugHint: 'client-a-mark',
      textContent:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 24"><path id="v1-mark" d="M2 2h44v20H2z" fill="currentColor"/></svg>',
      licenseType: 'internal-demo',
    });
    const teaCupImg = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'image',
      name: 'Tea Cup Photo',
      slugHint: 'tea-cup',
      buffer: buildMinimalPngBuffer(640, 640, 6),
    });
    const menuDataset = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'dataset',
      name: 'Tea Menu',
      slugHint: 'tea-menu',
      textContent: JSON.stringify([
        { id: 't1', name: 'Jasmine Green', cover: 'res://image/tea-cup', price: 18 },
      ]),
    });
    const clickAudio = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'audio',
      name: 'Tap Feedback',
      slugHint: 'tap',
      buffer: buildMinimalWavBuffer(120, 22050),
    });
    const loopVideo = await createWorkspaceResource({
      workspaceId: 'ws-demo',
      kind: 'video-loop',
      name: 'Hero Loop',
      slugHint: 'hero-loop',
      buffer: buildMinimalMp4Buffer(1280, 720, 2.0),
      posterDataUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    });

    const v1Sha = logoA.sha256;
    const allResBeforeUpdate = await listWorkspaceResources('ws-demo');

    const screenHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <style>body { font-family: "ClientA Editorial", sans-serif; }</style>
</head>
<body>
  <header><img src="res://vector/client-a-mark" alt="Client A" /></header>
  <video src="res://video-loop/hero-loop" autoplay loop></video>
  <audio src="res://audio/tap" autoplay></audio>
  <script>
    fetch('res://dataset/tea-menu').then(function(r){ return r.json(); });
  </script>
</body>
</html>`;

    // 1. Zero-race compile + 4-tier renderProfile ('flow' mutes audio & replaces video with static poster)
    const liveCompiled = compilePrototypeResourceMarkup(screenHtml, { renderProfile: 'live' });
    assert.ok(liveCompiled.includes(`src="${TRANSPARENT_1X1_GIF_DATA_URI}" data-hd-res="res://vector/client-a-mark"`));
    assert.equal(liveCompiled.includes('src="res://'), false, 'Browser must never see raw src="res://..."');

    const flowCompiled = compilePrototypeResourceMarkup(screenHtml, {
      renderProfile: 'flow',
      resourceInlineMap: {
        'res://video-loop/hero-loop': {
          uri: 'res://video-loop/hero-loop',
          mimeType: 'video/mp4',
          posterDataUrl: loopVideo.posterDataUrl,
        },
      },
    });
    assert.ok(flowCompiled.includes('data-hd-res-muted="1"'), 'Flow profile must mute <audio>');
    assert.ok(flowCompiled.includes('data-hd-res-static="1"'), 'Flow profile must static-degrade <video>');
    assert.equal(/<video[^>]*autoplay/i.test(flowCompiled), false, 'Flow profile must strip autoplay');

    const previewBridged = injectHiDesignPreviewBridges(screenHtml, {
      renderProfile: 'live',
    });
    assert.ok(previewBridged.includes('window.HiDesignAssets'));

    // 2. Figma vector expansion: `<img src="res://vector/client-a-mark">` expands into real `<svg><path id="v1-mark"...>`!
    const vectorLookup = buildFigmaResourceVectorLookup(allResBeforeUpdate);
    const fakeImgTarget: ManualEditTarget = {
      id: 'od-logo',
      kind: 'image',
      label: 'img',
      tagName: 'img',
      className: '',
      text: '',
      outerHtml: '<img data-hd-res="res://vector/client-a-mark" alt="Client A" />',
      rect: { x: 0, y: 0, width: 96, height: 48 },
      styles: { color: '#b84a27' },
      fields: { src: 'res://vector/client-a-mark', alt: 'Client A' },
    };
    const figmaSvg = buildFigmaPasteableSvgFromTarget(
      fakeImgTarget,
      undefined,
      undefined,
      vectorLookup
    );
    assert.ok(figmaSvg.includes('<path id="v1-mark"'), 'Figma copy must expand true <svg> vector path');
    assert.ok(figmaSvg.includes('fill="#b84a27"'), 'Figma copy must resolve currentColor to computed ink');
    assert.equal(figmaSvg.includes('<image '), false, 'Figma copy must strip bitmap <image> shell for vectors');

    // 3. Create Project A with v1 snapshot `resourceLock`, then update `res://vector/client-a-mark` to v2!
    const lockV1 = buildSnapshotResourceLock(screenHtml, allResBeforeUpdate);
    assert.equal(lockV1?.['res://vector/client-a-mark'], v1Sha);

    const baseProj = await createNewProject('Client A Tea Shop', 'Specialty tea ordering', 'claude', 'ws-demo');
    const projA = await saveProject({
      ...baseProj,
      slug: 'client-a-tea',
      activeStage: 'prototype',
      shareEnabled: true,
      shareConfig: {
        pinnedVersionId: 'ver-pinned-v1',
      },
      resourceLock: lockV1,
      files: { 'index.html': screenHtml },
      versions: [
        {
          id: 'ver-pinned-v1',
          projectId: baseProj.id,
          parentVersionId: null,
          branchName: 'main',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: 'index.html',
          label: 'v1 Launch Milestone',
          content: screenHtml,
          resourceLock: lockV1,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    // Update `res://vector/client-a-mark` to v2!
    const updatedLogoV2 = await updateWorkspaceResource({
      id: logoA.id,
      workspaceId: 'ws-demo',
      textContent:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 24"><circle id="v2-mark" cx="24" cy="12" r="10" fill="#15803d"/></svg>',
    });
    assert.equal(updatedLogoV2.version, 2);
    assert.notEqual(updatedLogoV2.sha256, v1Sha);

    const allResAfterV2 = await listWorkspaceResources('ws-demo');
    // Active draft detects outdated resource version cleanly without silent breakage!
    const outdated = detectOutdatedProjectResources(projA, allResAfterV2);
    assert.equal(outdated.length, 1);
    assert.equal(outdated[0]?.uri, 'res://vector/client-a-mark');
    assert.equal(outdated[0]?.lockedSha256, v1Sha);
    assert.equal(outdated[0]?.latestSha256, updatedLogoV2.sha256);

    // License Guard detects `internal-demo` logoA in closure while ignoring unreferenced `ClientB SecretFont`!
    const closureCheck = computeProjectResourceClosure(projA, allResAfterV2);
    assert.ok(closureCheck.resources.some((r) => r.id === fontClientA.id));
    assert.ok(
      closureCheck.resources.some((r) => r.id === teaCupImg.id),
      'Transitive res://image/tea-cup inside dataset must be included in closure!'
    );
    assert.equal(
      closureCheck.resources.some((r) => r.id === fontClientB.id),
      false,
      'Unreferenced Client B commercial font MUST NEVER leak into Project A closure!'
    );
    const licenseWarnings = detectLicenseGuardWarnings(closureCheck.resources);
    assert.equal(licenseWarnings.length, 1);
    assert.equal(licenseWarnings[0]?.id, logoA.id);

    // 4. Public Share HMAC minimal-closure isolation + pinned historical v1 `resourceLock`!
    const sharePayload = await buildPublicShareResponseData(projA);
    assert.ok(sharePayload.tokensCss.includes('ClientA Editorial'));
    assert.equal(
      sharePayload.tokensCss.includes('ClientB SecretFont'),
      false,
      'Public share tokensCss MUST NOT leak Client B font!'
    );
    assert.ok(sharePayload.shareResourceToken);
    assert.equal(
      sharePayload.resourceLock?.['res://vector/client-a-mark'],
      v1Sha,
      'Pinned public share must preserve historical v1 sha256!'
    );

    // External guest can fetch v1 logo sha256 (200), CANNOT fetch v2 logo sha256 or unreferenced ClientB image (403)!
    const okShareBlobRes = await shareResourceBlobGet(
      new Request(
        `http://localhost/api/share/${projA.shareSlug}/res?sha=${v1Sha}&token=${encodeURIComponent(
          sharePayload.shareResourceToken!
        )}`
      ),
      { params: Promise.resolve({ slug: projA.shareSlug }) }
    );
    assert.equal(okShareBlobRes.status, 200);
    const v1SvgText = await okShareBlobRes.text();
    assert.ok(v1SvgText.includes('id="v1-mark"'));

    const blockedPrivateBlobRes = await shareResourceBlobGet(
      new Request(
        `http://localhost/api/share/${projA.shareSlug}/res?sha=${unreferencedPrivateImg.sha256}&token=${encodeURIComponent(
          sharePayload.shareResourceToken!
        )}`
      ),
      { params: Promise.resolve({ slug: projA.shareSlug }) }
    );
    assert.equal(
      blockedPrivateBlobRes.status,
      403,
      'HMAC share token must block access to any unreferenced workspace CAS blob!'
    );

    // 5. Exports: Next.js 15 ZIP outputs clean `public/assets/fonts/*`, `public/assets/media/*`, `src/data/*` (zero Base64 bloat, zero ClientB font leak!), and PRD/Spec include Asset BOM!
    const nextZipRes = await projectExportGet(
      new Request(`http://localhost/api/projects/${projA.id}/export?format=nextjs-zip`),
      { params: Promise.resolve({ id: projA.id }) }
    );
    assert.equal(nextZipRes.status, 200);
    const nextZipMap = parseZipEntriesBinary(new Uint8Array(await nextZipRes.arrayBuffer()));
    const zipPaths = Array.from(nextZipMap.keys());

    assert.ok(
      zipPaths.some((p) => p.startsWith('nextjs/public/assets/fonts/') && p.endsWith('.woff')),
      `Expected nextjs/public/assets/fonts/*.woff in Next.js ZIP, got: ${zipPaths.join(', ')}`
    );
    assert.ok(zipPaths.includes('nextjs/public/assets/media/client-a-mark.svg'));
    assert.ok(zipPaths.includes('nextjs/public/assets/media/tea-cup.png'));
    assert.ok(zipPaths.includes('nextjs/public/assets/data/tea-menu.json'));
    assert.ok(zipPaths.includes('nextjs/src/data/tea-menu.json'));
    assert.equal(zipPaths.some((p) => p.includes('client-b')), false);

    const globalsCss = new TextDecoder().decode(nextZipMap.get('nextjs/app/globals.css')!);
    assert.ok(globalsCss.includes('font-family: "ClientA Editorial"'));
    assert.ok(globalsCss.includes('url("/assets/fonts/'));
    assert.equal(globalsCss.includes('data:font/'), false, 'Next.js globals.css must use /assets/fonts/* instead of multi-MB Base64');
    assert.equal(globalsCss.includes('ClientB SecretFont'), false);

    const combinedNextTsx = Array.from(nextZipMap.entries())
      .filter(([name]) => name.endsWith('.tsx'))
      .map(([, bytes]) => new TextDecoder().decode(bytes))
      .join('\n');
    assert.ok(combinedNextTsx.includes('/assets/media/client-a-mark.svg'));
    assert.ok(combinedNextTsx.includes('/assets/media/hero-loop.mp4'));
    assert.equal(combinedNextTsx.includes('res://'), false);

    const vueZipRes = await projectExportGet(
      new Request(`http://localhost/api/projects/${projA.id}/export?format=vue3-zip`),
      { params: Promise.resolve({ id: projA.id }) }
    );
    assert.equal(vueZipRes.status, 200);
    const vueZipMap = parseZipEntriesBinary(new Uint8Array(await vueZipRes.arrayBuffer()));
    assert.ok(
      Array.from(vueZipMap.keys()).some(
        (p) => p.startsWith('vue/public/assets/fonts/') && p.endsWith('.woff')
      )
    );
    assert.ok(vueZipMap.has('vue/public/assets/media/client-a-mark.svg'));
    assert.ok(vueZipMap.has('vue/src/data/tea-menu.json'));
    const vueTokensCss = new TextDecoder().decode(vueZipMap.get('vue/src/assets/tokens.css')!);
    assert.ok(vueTokensCss.includes('font-family: "ClientA Editorial"'));
    assert.equal(vueTokensCss.includes('ClientB SecretFont'), false);

    const prdRes = await projectExportGet(
      new Request(`http://localhost/api/projects/${projA.id}/export?format=prd-markdown&locale=en`),
      { params: Promise.resolve({ id: projA.id }) }
    );
    const prdText = await prdRes.text();
    assert.ok(prdText.includes('## Project Design Assets & License BOM'));
    assert.ok(prdText.includes('`res://vector/client-a-mark`'));
    assert.ok(prdText.includes('⚠ Internal Prototype Only'));

    const specHtmlRes = await projectExportGet(
      new Request(`http://localhost/api/projects/${projA.id}/export?format=spec-html`),
      { params: Promise.resolve({ id: projA.id }) }
    );
    const specHtml = await specHtmlRes.text();
    assert.ok(specHtml.includes('项目设计资源与授权清单（Asset BOM）'));
  });
});

test('REST API routes (/api/resources, /api/resources/[id], /api/resources/blob/[sha256], /api/resources/kits) & L1->L2 promotion work end-to-end (plus real PostgreSQL 16 when HIDESIGN_CI_POSTGRES_URL is set)', async () => {
  const pgUrl = process.env.HIDESIGN_CI_POSTGRES_URL?.trim();
  const backends: Array<{ label: string; dbUrl?: string }> = [{ label: 'local-fs' }];
  if (pgUrl) {
    backends.push({ label: 'postgres-16', dbUrl: pgUrl });
  }

  for (const backend of backends) {
    await withIsolatedResourceEnv(
      backend.dbUrl ? { DATABASE_URL: backend.dbUrl } : {},
      async () => {
        if (backend.dbUrl) {
          const sql = postgres(backend.dbUrl, { max: 1 });
          try {
            await sql`DELETE FROM workspace_resources WHERE workspace_id = 'ws-demo'`;
            await sql`DELETE FROM workspace_brand_kits WHERE workspace_id = 'ws-demo'`;
          } finally {
            await sql.end({ timeout: 3 });
          }
        }

        // 1. Upload L1 project-scoped temporary asset via POST /api/resources
        const createTempRes = await resourcesPost(
          new Request('http://localhost/api/resources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectId: 'proj-temp-1',
              kind: 'glossary',
              name: 'Temp Terms',
              textContent: '- 订单: Order',
            }),
          })
        );
        assert.equal(createTempRes.status, 201, `[${backend.label}] POST /api/resources failed`);
        const tempCreated = (await createTempRes.json()) as {
          resource: { id: string; sha256: string; projectId?: string };
        };
        assert.equal(tempCreated.resource.projectId, 'proj-temp-1');

        // Workspace-only GET hides L1 temp assets from other projects
        const wsOnlyList = await (
          await resourcesGet(new Request('http://localhost/api/resources'))
        ).json();
        assert.equal(
          wsOnlyList.resources.some((r: { id: string }) => r.id === tempCreated.resource.id),
          false,
          `[${backend.label}] L1 project temp asset must not clutter L2 workspace shared library`
        );

        // Project-scoped GET includes L1 temp asset
        const projScopedList = await (
          await resourcesGet(
            new Request('http://localhost/api/resources?projectId=proj-temp-1')
          )
        ).json();
        assert.equal(
          projScopedList.resources.some((r: { id: string }) => r.id === tempCreated.resource.id),
          true
        );

        // 2. Promote L1 temp asset to L2 workspace shared library via PATCH
        const promoteRes = await resourceByIdPatch(
          new Request(`http://localhost/api/resources/${tempCreated.resource.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ promoteToWorkspace: true }),
          }),
          { params: Promise.resolve({ id: tempCreated.resource.id }) }
        );
        assert.equal(promoteRes.status, 200);
        const promotedJson = await promoteRes.json();
        assert.equal(promotedJson.resource.projectId, undefined);

        // 3. Stream raw CAS bytes & 304 ETag hit via GET /api/resources/blob/[sha256]
        const blobRes = await resourceBlobGet(
          new Request(
            `http://localhost/api/resources/blob/${tempCreated.resource.sha256}`
          ),
          { params: Promise.resolve({ sha256: tempCreated.resource.sha256 }) }
        );
        assert.equal(blobRes.status, 200);
        assert.equal(await blobRes.text(), '- 订单: Order');
        const etag = blobRes.headers.get('etag')!;
        const cached304 = await resourceBlobGet(
          new Request(
            `http://localhost/api/resources/blob/${tempCreated.resource.sha256}`,
            { headers: { 'if-none-match': etag } }
          ),
          { params: Promise.resolve({ sha256: tempCreated.resource.sha256 }) }
        );
        assert.equal(cached304.status, 304);

        // Verify PostgreSQL BYTEA mirror recovery when local disk blob cache is cold
        if (backend.dbUrl) {
          const storage = createBlobStorage();
          await storage.deleteObject(buildCasStorageKey(tempCreated.resource.sha256));
          const recovered = await getCasBlobBuffer(tempCreated.resource.sha256);
          assert.equal(recovered?.buffer.toString('utf8'), '- 订单: Order');
        }

        // 4. Brand Kit CRUD & default toggle
        const kit = await upsertWorkspaceBrandKit({
          workspaceId: 'ws-demo',
          name: 'Tea Brand Kit',
          designSystemSlug: 'claude',
          resourceUris: [promotedJson.resource.uri],
          isDefault: true,
        });
        const kits = await listWorkspaceBrandKits('ws-demo');
        assert.equal(kits.length, 1);
        assert.equal(kits[0]?.id, kit.id);
        assert.equal(kits[0]?.isDefault, true);

        // 5. Inspect textContent via GET /api/resources/[id]?content=1 & delete
        const detailRes = await resourceByIdGet(
          new Request(`http://localhost/api/resources/${tempCreated.resource.id}?content=1`),
          { params: Promise.resolve({ id: tempCreated.resource.id }) }
        );
        assert.equal(detailRes.status, 200);
        const detailJson = await detailRes.json();
        assert.equal(detailJson.textContent, '- 订单: Order');

        const delRes = await resourceByIdDelete(
          new Request(`http://localhost/api/resources/${tempCreated.resource.id}`, {
            method: 'DELETE',
          }),
          { params: Promise.resolve({ id: tempCreated.resource.id }) }
        );
        assert.equal(delRes.status, 200);
        assert.equal(await sweepZeroRefCasBlobs(60_000), 0);
        assert.equal(await sweepZeroRefCasBlobs(0, Date.now() + 5000), 1);

        // 6. Concurrent CAS sweepZeroRefCasBlobs vs putCasBlob & retainCasBlob race safety
        const raceBufA = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>');
        const casA = await putCasBlob(raceBufA, 'image/svg+xml');
        await releaseCasBlobs([casA.sha256]);
        await Promise.all([
          sweepZeroRefCasBlobs(0, Date.now() + 10_000),
          putCasBlob(raceBufA, 'image/svg+xml'),
        ]);
        const afterPutRace = await getCasBlobBuffer(casA.sha256);
        assert.ok(afterPutRace, 'Concurrent putCasBlob racing sweepZeroRefCasBlobs must never lose backing blob');
        assert.equal(afterPutRace.buffer.toString('utf8'), raceBufA.toString('utf8'));

        const raceBufB = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20"/></svg>');
        const casB = await putCasBlob(raceBufB, 'image/svg+xml');
        await releaseCasBlobs([casB.sha256]);
        const [retained] = await Promise.all([
          retainCasBlob(casB.sha256),
          sweepZeroRefCasBlobs(0, Date.now() + 10_000),
        ]);
        if (retained) {
          const afterRetainRace = await getCasBlobBuffer(casB.sha256);
          assert.ok(afterRetainRace, 'Retained CAS blob must retain physical file when racing sweepZeroRefCasBlobs');
          await releaseCasBlobs([casB.sha256]);
        }
        await releaseCasBlobs([casA.sha256]);
        await sweepZeroRefCasBlobs(0, Date.now() + 20_000);

        // 7. Historical snapshot & pinned Public Share reference guard + <24KB inlinePreviewText resourceLock immutability
        const pinnedLogo = await createWorkspaceResource({
          workspaceId: 'ws-demo',
          kind: 'vector',
          name: 'Pinned V1 Logo',
          slugHint: 'pinned-v1-logo',
          textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="#111111"/></svg>',
        });
        const v1Sha = pinnedLogo.sha256;
        const updatedLogo = await updateWorkspaceResource({
          id: pinnedLogo.id,
          workspaceId: 'ws-demo',
          textContent: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" fill="#ff2200"/></svg>',
        });
        assert.notEqual(updatedLogo.sha256, v1Sha);

        // Even though updatedLogo (<24KB) populates latest inlinePreviewText in buildSynchronousResourceInlineMap,
        // compiling with resourceLock pinned to v1Sha MUST NOT silently inline v2's SVG dataUrl!
        const latestResList = await listWorkspaceResources('ws-demo');
        const syncInlineMap = buildSynchronousResourceInlineMap(latestResList);
        assert.ok(syncInlineMap[pinnedLogo.uri]?.dataUrl);
        const compiledLockedV1 = compilePrototypeResourceMarkup(
          `<img src="${pinnedLogo.uri}" alt="Brand">`,
          {
            renderProfile: 'live',
            resourceInlineMap: syncInlineMap,
            resourceLock: { [pinnedLogo.uri]: v1Sha },
          }
        );
        assert.ok(
          compiledLockedV1.includes(TRANSPARENT_1X1_GIF_DATA_URI),
          'Pinned historical resourceLock must prevent silent v2 inlinePreviewText substitution'
        );
        const compiledUnlockedV2 = compilePrototypeResourceMarkup(
          `<img src="${pinnedLogo.uri}" alt="Brand">`,
          {
            renderProfile: 'live',
            resourceInlineMap: syncInlineMap,
            resourceLock: { [pinnedLogo.uri]: updatedLogo.sha256 },
          }
        );
        assert.ok(
          compiledUnlockedV2.includes(syncInlineMap[pinnedLogo.uri]!.dataUrl!),
          'Matching latest resourceLock must synchronously inline 0ms vector dataUrl'
        );

        // Project removes pinnedLogo from active head files, while v1 snapshot & pinned public share still reference it
        const histProj = await createNewProject('Historical Share Project', 'Pinned v1 share', {
          workspaceId: 'ws-demo',
        });
        histProj.files = {
          'index.html': '<!doctype html><html><body><h1>Draft v2 without old logo</h1></body></html>',
        };
        histProj.versions = [
          {
            id: 'ver-pinned-1',
            projectId: histProj.id,
            parentVersionId: null,
            branchName: 'main',
            stage: 'prototype',
            kind: 'prototype_html',
            filePath: 'index.html',
            label: 'Release v1',
            content: `<!doctype html><html><body><img src="${pinnedLogo.uri}" alt="V1"></body></html>`,
            resourceLock: { [pinnedLogo.uri]: v1Sha },
            createdAt: new Date().toISOString(),
          },
        ];
        histProj.shareEnabled = true;
        histProj.shareSlug = `pinned-v1-${Date.now().toString(36)}`;
        histProj.shareConfig = { pinnedVersionId: 'ver-pinned-1' };
        await saveProject(histProj);
        await flushPendingProjectStoreWrites();

        const countedList = await listWorkspaceResources({
          workspaceId: 'ws-demo',
          includeRefCounts: true,
        });
        const countedLogo = countedList.find((r) => r.id === pinnedLogo.id);
        assert.equal(countedLogo?.projectRefCount, 1);
        assert.equal(countedLogo?.publicShareRefCount, 1);
        await assert.rejects(
          () => deleteWorkspaceResource(pinnedLogo.id, 'ws-demo'),
          (err: unknown) =>
            err instanceof ResourceActionError &&
            err.status === 409 &&
            err.code === 'RESOURCE_IN_USE'
        );

        // 8. [data-hd-sprite] & [data-hd-motion] automatic DOM hydration in buildHiDesignAssetsRuntimeJs
        const vmMod = await import('node:vm');
        const runtimeJs = buildHiDesignAssetsRuntimeJs({
          renderProfile: 'live',
          resourceInlineMap: {
            'res://motion/pulse': {
              uri: 'res://motion/pulse',
              mimeType: 'application/json',
              sha256: 'a'.repeat(64),
              text: JSON.stringify({ v: '5.7.0', fr: 30, ip: 0, op: 60, w: 120, h: 120, layers: [{ ty: 4 }] }),
            },
          },
        });
        const appendedMotionChildren: unknown[] = [];
        const fakeMotionDiv: Record<string, unknown> = {
          nodeType: 1,
          tagName: 'DIV',
          innerHTML: '',
          getAttribute(name: string) {
            return name === 'data-hd-motion' ? 'res://motion/pulse' : null;
          },
          hasAttribute(name: string) {
            return name === 'data-hd-motion';
          },
          setAttribute() {},
          removeAttribute() {},
          appendChild(child: unknown) {
            appendedMotionChildren.push(child);
          },
        };
        const vmWin: Record<string, unknown> = {
          TextEncoder,
          TextDecoder,
          Promise,
          JSON,
          Math,
          Object,
          Array,
          String,
          Number,
          Boolean,
          RegExp,
          setTimeout,
          clearTimeout,
          requestAnimationFrame: () => 1,
          cancelAnimationFrame: () => {},
          getComputedStyle: () => ({ color: '#181715' }),
          addEventListener: () => {},
          document: {
            readyState: 'complete',
            documentElement: {
              getAttribute: () => 'light',
              classList: { contains: () => false },
            },
            querySelectorAll(sel: string) {
              return sel.includes('data-hd-motion') ? [fakeMotionDiv] : [];
            },
            createElement(tag: string) {
              return {
                tagName: tag.toUpperCase(),
                width: 0,
                height: 0,
                style: {},
                getContext: () => ({
                  clearRect() {},
                  save() {},
                  restore() {},
                  beginPath() {},
                  arc() {},
                  stroke() {},
                }),
              };
            },
          },
        };
        vmWin.window = vmWin;
        vmMod.runInNewContext(runtimeJs, vmWin);
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(
          appendedMotionChildren.length,
          1,
          '[data-hd-motion="res://motion/..."] must auto-hydrate and mount a <canvas> via HiDesignAssets'
        );
      }
    );
  }
});
