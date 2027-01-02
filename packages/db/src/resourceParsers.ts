import zlib from 'node:zlib';
import {
  dehydrateSandboxRuntimeDomHtml,
  extractReferencedResourceUris,
  normalizeCssFontWeightDescriptor,
  type AudioResourceMeta,
  type AudioTriggerTag,
  type ChecklistItemSpec,
  type ChecklistResourceMeta,
  type ComponentResourceMeta,
  type DatasetColumnSchema,
  type DatasetResourceMeta,
  type FontAxisRange,
  type FontResourceMeta,
  type GlossaryForbiddenEntry,
  type GlossaryResourceMeta,
  type GlossaryTermEntry,
  type IconPackResourceMeta,
  type ImageResourceMeta,
  type MotionResourceMeta,
  type SkillResourceMeta,
  type SpriteAnimationRange,
  type SpritesheetResourceMeta,
  type StencilItemSummary,
  type StencilResourceMeta,
  type TemplateResourceMeta,
  type TemplateScreenSummary,
  type VectorResourceMeta,
  type VideoLoopResourceMeta,
  type WorkspaceResourceKind,
  type WorkspaceResourceMeta,
} from '@hidesign/shared';
import { sanitizeBrandSvgMarkup } from './brandAssets';

export const MAX_WORKSPACE_RESOURCE_BYTES = 25 * 1024 * 1024; // 25 MB (supports full CJK commercial fonts & multimedia)

// Official W3C WOFF2 §4.2 63-entry known table tag lookup table
const WOFF2_KNOWN_TAGS: readonly string[] = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post',
  'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT',
  'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea',
  'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH',
  'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar',
  'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar',
  'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop',
  'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
];

const NEEDED_FONT_TABLES = new Set(['name', 'OS/2', 'cmap', 'fvar', 'post', 'head', 'maxp']);

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

export function formatAspectRatio(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return '1:1';
  }
  const d = gcd(width, height);
  const rw = Math.round(width / d);
  const rh = Math.round(height / d);
  if (rw <= 64 && rh <= 64) {
    return `${rw}:${rh}`;
  }
  return `${(width / height).toFixed(2)}:1`;
}

function readWoff2UIntBase128(
  buf: Buffer,
  startOffset: number
): { value: number; nextOffset: number } | null {
  let accum = 0;
  let offset = startOffset;
  for (let i = 0; i < 5; i += 1) {
    if (offset >= buf.length) return null;
    const byte = buf[offset]!;
    offset += 1;
    if (i === 0 && byte === 0x80) return null;
    if (accum & 0xfe000000) return null;
    accum = ((accum << 7) | (byte & 0x7f)) >>> 0;
    if ((byte & 0x80) === 0) {
      return { value: accum, nextOffset: offset };
    }
  }
  return null;
}

function extractSfntTables(buf: Buffer): {
  format: 'woff2' | 'woff' | 'ttf' | 'otf';
  tables: Map<string, Buffer>;
} {
  if (buf.length < 16) {
    throw new Error('无效的字体文件（文件长度不足）');
  }
  const sig = buf.readUInt32BE(0);
  const tables = new Map<string, Buffer>();

  // 1. WOFF2 ('wOF2' = 0x774f4632)
  if (sig === 0x774f4632) {
    if (buf.length < 48) {
      throw new Error('无效的 WOFF2 字体文件头');
    }
    const flavor = buf.readUInt32BE(4);
    const numTables = buf.readUInt16BE(12);
    const totalCompressedSize = buf.readUInt32BE(20);
    let cursor = 48;
    const entries: Array<{ tag: string; byteLen: number }> = [];

    for (let i = 0; i < numTables; i += 1) {
      if (cursor >= buf.length) break;
      const flags = buf[cursor]!;
      cursor += 1;
      const tagIdx = flags & 0x3f;
      let tag = '';
      if (tagIdx === 63) {
        if (cursor + 4 > buf.length) break;
        tag = buf.subarray(cursor, cursor + 4).toString('ascii');
        cursor += 4;
      } else {
        tag = WOFF2_KNOWN_TAGS[tagIdx] || '';
      }
      const xformVersion = (flags >> 6) & 0x03;
      const origParsed = readWoff2UIntBase128(buf, cursor);
      if (!origParsed) break;
      cursor = origParsed.nextOffset;
      let byteLen = origParsed.value;
      const isGlyfOrLoca = tag === 'glyf' || tag === 'loca';
      const hasTransformLen = isGlyfOrLoca ? xformVersion === 0 : xformVersion !== 0;
      if (hasTransformLen) {
        const xformParsed = readWoff2UIntBase128(buf, cursor);
        if (!xformParsed) break;
        cursor = xformParsed.nextOffset;
        byteLen = xformParsed.value;
      }
      entries.push({ tag, byteLen });
    }

    // Skip TTC collection directory if flavor === 'ttcf' (0x74746366)
    if (flavor === 0x74746366 && cursor + 4 <= buf.length) {
      cursor += 4; // version
      const numFonts = readWoff2UIntBase128(buf, cursor);
      if (numFonts) {
        cursor = numFonts.nextOffset;
        for (let f = 0; f < numFonts.value; f += 1) {
          const nTablesFont = readWoff2UIntBase128(buf, cursor);
          if (!nTablesFont) break;
          cursor = nTablesFont.nextOffset + 4; // skip flavor
          for (let ti = 0; ti < nTablesFont.value; ti += 1) {
            const idxParsed = readWoff2UIntBase128(buf, cursor);
            if (!idxParsed) break;
            cursor = idxParsed.nextOffset;
          }
        }
      }
    }

    if (totalCompressedSize > 0 && cursor + totalCompressedSize <= buf.length) {
      try {
        const decompressed = zlib.brotliDecompressSync(
          buf.subarray(cursor, cursor + totalCompressedSize),
          { maxOutputLength: 64 * 1024 * 1024 }
        );
        let streamPos = 0;
        for (const entry of entries) {
          if (streamPos + entry.byteLen > decompressed.length) break;
          if (NEEDED_FONT_TABLES.has(entry.tag)) {
            tables.set(entry.tag, decompressed.subarray(streamPos, streamPos + entry.byteLen));
          }
          streamPos += entry.byteLen;
        }
      } catch {
        // Decompression fallback: font signature is valid wOF2 even if optional table extraction degrades
      }
    }
    return { format: 'woff2', tables };
  }

  // 2. WOFF 1.0 ('wOFF' = 0x774f4646)
  if (sig === 0x774f4646) {
    if (buf.length < 44) {
      throw new Error('无效的 WOFF 字体文件头');
    }
    const numTables = buf.readUInt16BE(12);
    for (let i = 0; i < numTables; i += 1) {
      const dirOffset = 44 + i * 20;
      if (dirOffset + 20 > buf.length) break;
      const tag = buf.subarray(dirOffset, dirOffset + 4).toString('ascii');
      if (!NEEDED_FONT_TABLES.has(tag)) continue;
      const offset = buf.readUInt32BE(dirOffset + 4);
      const compLength = buf.readUInt32BE(dirOffset + 8);
      const origLength = buf.readUInt32BE(dirOffset + 12);
      if (offset + compLength > buf.length || origLength > 32 * 1024 * 1024) continue;
      const slice = buf.subarray(offset, offset + compLength);
      if (compLength < origLength) {
        try {
          tables.set(tag, zlib.inflateSync(slice, { maxOutputLength: origLength + 64 }));
        } catch {
          // skip corrupt table
        }
      } else {
        tables.set(tag, slice);
      }
    }
    return { format: 'woff', tables };
  }

  // 3. Raw TrueType / OpenType SFNT (0x00010000, 'true' = 0x74727565, 'OTTO' = 0x4f54544f)
  const isTtf = sig === 0x00010000 || sig === 0x74727565;
  const isOtf = sig === 0x4f54544f;
  if (!isTtf && !isOtf) {
    throw new Error('无效的字体文件（需包含有效的 wOF2 / wOFF / TTF / OTTO 文件头签名）');
  }

  const numTables = buf.readUInt16BE(4);
  for (let i = 0; i < numTables; i += 1) {
    const dirOffset = 12 + i * 16;
    if (dirOffset + 16 > buf.length) break;
    const tag = buf.subarray(dirOffset, dirOffset + 4).toString('ascii');
    if (!NEEDED_FONT_TABLES.has(tag)) continue;
    const offset = buf.readUInt32BE(dirOffset + 8);
    const length = buf.readUInt32BE(dirOffset + 12);
    if (offset + length <= buf.length) {
      tables.set(tag, buf.subarray(offset, offset + length));
    }
  }
  return { format: isOtf ? 'otf' : 'ttf', tables };
}

function pad4(n: number): number {
  return (n + 3) & ~3;
}

/**
 * Losslessly wraps a raw TrueType/OpenType SFNT buffer into a spec-compliant W3C WOFF 1.0 (`font/woff`)
 * binary using Node's built-in `zlib.deflateSync`, cutting CJK TTF/OTF file size by ~45-55% while
 * passing Chromium/Firefox/Safari OTS table checksum & 4-byte alignment verification.
 */
export function compressSfntToWoff1(sfntBuf: Buffer): Buffer | null {
  if (sfntBuf.length < 16) return null;
  const flavor = sfntBuf.readUInt32BE(0);
  if (flavor !== 0x00010000 && flavor !== 0x74727565 && flavor !== 0x4f54544f) {
    return null;
  }
  const numTables = sfntBuf.readUInt16BE(4);
  if (numTables === 0 || 12 + numTables * 16 > sfntBuf.length) return null;

  const rawEntries: Array<{
    tagBuf: Buffer;
    tag: string;
    checkSum: number;
    origSlice: Buffer;
    compSlice: Buffer;
  }> = [];

  let totalSfntSize = 12 + numTables * 16;
  for (let i = 0; i < numTables; i += 1) {
    const dir = 12 + i * 16;
    const tagBuf = sfntBuf.subarray(dir, dir + 4);
    const tag = tagBuf.toString('ascii');
    const checkSum = sfntBuf.readUInt32BE(dir + 4);
    const offset = sfntBuf.readUInt32BE(dir + 8);
    const length = sfntBuf.readUInt32BE(dir + 12);
    if (offset + length > sfntBuf.length) return null;
    const origSlice = sfntBuf.subarray(offset, offset + length);
    const deflated = zlib.deflateSync(origSlice);
    const compSlice = deflated.length < origSlice.length ? deflated : origSlice;
    totalSfntSize += pad4(length);
    rawEntries.push({ tagBuf, tag, checkSum, origSlice, compSlice });
  }

  // W3C WOFF 1.0 §3: Table directory MUST be sorted in ascending alphabetical tag order
  rawEntries.sort((a, b) => a.tagBuf.compare(b.tagBuf));

  let dataCursor = 44 + numTables * 20;
  const layout = rawEntries.map((entry) => {
    const tableOffset = dataCursor;
    dataCursor += pad4(entry.compSlice.length);
    return { ...entry, tableOffset };
  });

  if (dataCursor >= sfntBuf.length) {
    return null;
  }

  const out = Buffer.alloc(dataCursor, 0);
  out.writeUInt32BE(0x774f4646, 0); // 'wOFF'
  out.writeUInt32BE(flavor, 4);
  out.writeUInt32BE(dataCursor, 8);
  out.writeUInt16BE(numTables, 12);
  out.writeUInt16BE(0, 14);
  out.writeUInt32BE(totalSfntSize, 16);
  out.writeUInt16BE(1, 20);
  out.writeUInt16BE(0, 22);
  // metaOffset..privLength = 0 (bytes 24..43 already zeroed)

  layout.forEach((item, idx) => {
    const dir = 44 + idx * 20;
    item.tagBuf.copy(out, dir);
    out.writeUInt32BE(item.tableOffset, dir + 4);
    out.writeUInt32BE(item.compSlice.length, dir + 8);
    out.writeUInt32BE(item.origSlice.length, dir + 12);
    out.writeUInt32BE(item.checkSum, dir + 16);
    item.compSlice.copy(out, item.tableOffset);
  });

  return out;
}

function decodeUtf16Be(slice: Buffer): string {
  const codeUnits: number[] = [];
  for (let i = 0; i + 1 < slice.length; i += 2) {
    codeUnits.push(slice.readUInt16BE(i));
  }
  return String.fromCharCode(...codeUnits).replace(/\0+/g, '').trim();
}

function parseSfntNameTable(nameBuf: Buffer | undefined): {
  englishFamily?: string;
  localizedFamily?: string;
  subfamily?: string;
} {
  if (!nameBuf || nameBuf.length < 6) return {};
  const count = nameBuf.readUInt16BE(2);
  const stringOffset = nameBuf.readUInt16BE(4);

  let prefEnFamily = '';
  let stdEnFamily = '';
  let prefCjkFamily = '';
  let stdCjkFamily = '';
  let prefSubfamily = '';
  let stdSubfamily = '';

  for (let i = 0; i < count; i += 1) {
    const rec = 6 + i * 12;
    if (rec + 12 > nameBuf.length) break;
    const platformId = nameBuf.readUInt16BE(rec);
    const encodingId = nameBuf.readUInt16BE(rec + 2);
    const languageId = nameBuf.readUInt16BE(rec + 4);
    const nameId = nameBuf.readUInt16BE(rec + 6);
    const length = nameBuf.readUInt16BE(rec + 8);
    const offset = nameBuf.readUInt16BE(rec + 10);
    if (
      nameId !== 1 &&
      nameId !== 2 &&
      nameId !== 16 &&
      nameId !== 17
    ) {
      continue;
    }
    const start = stringOffset + offset;
    if (start + length > nameBuf.length || length === 0) continue;
    const rawBytes = nameBuf.subarray(start, start + length);

    let decoded = '';
    if (platformId === 0 || (platformId === 3 && (encodingId === 1 || encodingId === 10))) {
      decoded = decodeUtf16Be(rawBytes);
    } else if (platformId === 1 && encodingId === 0) {
      decoded = rawBytes.toString('latin1').replace(/\0+/g, '').trim();
    }
    if (!decoded) continue;

    const isCjkLang =
      languageId === 0x0804 ||
      languageId === 0x0404 ||
      languageId === 0x0c04 ||
      /[\u4e00-\u9fff]/.test(decoded);
    const isEnLang =
      languageId === 0x0409 ||
      (platformId === 1 && languageId === 0) ||
      (!isCjkLang && /^[\x20-\x7e]+$/.test(decoded));

    if (nameId === 16) {
      if (isEnLang && !prefEnFamily) prefEnFamily = decoded;
      else if (isCjkLang && !prefCjkFamily) prefCjkFamily = decoded;
    } else if (nameId === 1) {
      if (isEnLang && !stdEnFamily) stdEnFamily = decoded;
      else if (isCjkLang && !stdCjkFamily) stdCjkFamily = decoded;
    } else if (nameId === 17 && isEnLang && !prefSubfamily) {
      prefSubfamily = decoded;
    } else if (nameId === 2 && isEnLang && !stdSubfamily) {
      stdSubfamily = decoded;
    }
  }

  return {
    englishFamily: prefEnFamily || stdEnFamily || prefCjkFamily || stdCjkFamily || undefined,
    localizedFamily: prefCjkFamily || stdCjkFamily || undefined,
    subfamily: prefSubfamily || stdSubfamily || undefined,
  };
}

function countCjkCoverageFromCmap(cmapBuf: Buffer | undefined): number {
  if (!cmapBuf || cmapBuf.length < 4) return 0;
  const numSubtables = cmapBuf.readUInt16BE(2);
  let format12Offset = -1;
  let format4Offset = -1;

  for (let i = 0; i < numSubtables; i += 1) {
    const rec = 4 + i * 8;
    if (rec + 8 > cmapBuf.length) break;
    const subOffset = cmapBuf.readUInt32BE(rec + 4);
    if (subOffset + 2 > cmapBuf.length) continue;
    const fmt = cmapBuf.readUInt16BE(subOffset);
    if (fmt === 12 && format12Offset < 0) format12Offset = subOffset;
    else if (fmt === 4 && format4Offset < 0) format4Offset = subOffset;
  }

  const CJK_MIN = 0x4e00;
  const CJK_MAX = 0x9fff;

  if (format12Offset >= 0 && format12Offset + 16 <= cmapBuf.length) {
    const numGroups = cmapBuf.readUInt32BE(format12Offset + 12);
    let count = 0;
    for (let g = 0; g < numGroups; g += 1) {
      const goff = format12Offset + 16 + g * 12;
      if (goff + 12 > cmapBuf.length) break;
      const startCode = cmapBuf.readUInt32BE(goff);
      const endCode = cmapBuf.readUInt32BE(goff + 4);
      if (endCode < CJK_MIN) continue;
      if (startCode > CJK_MAX) break;
      const lo = Math.max(CJK_MIN, startCode);
      const hi = Math.min(CJK_MAX, endCode);
      if (hi >= lo) count += hi - lo + 1;
    }
    return count;
  }

  if (format4Offset >= 0 && format4Offset + 14 <= cmapBuf.length) {
    const segCountX2 = cmapBuf.readUInt16BE(format4Offset + 6);
    const segCount = segCountX2 >> 1;
    const endCodesStart = format4Offset + 14;
    const startCodesStart = endCodesStart + segCountX2 + 2;
    const idDeltaStart = startCodesStart + segCountX2;
    const idRangeOffsetsStart = idDeltaStart + segCountX2;
    if (idRangeOffsetsStart + segCountX2 > cmapBuf.length) return 0;

    let count = 0;
    for (let s = 0; s < segCount; s += 1) {
      const endCode = cmapBuf.readUInt16BE(endCodesStart + s * 2);
      const startCode = cmapBuf.readUInt16BE(startCodesStart + s * 2);
      if (endCode < CJK_MIN) continue;
      if (startCode > CJK_MAX) break;
      const idDelta = cmapBuf.readInt16BE(idDeltaStart + s * 2);
      const idRangeOffset = cmapBuf.readUInt16BE(idRangeOffsetsStart + s * 2);
      const lo = Math.max(CJK_MIN, startCode);
      const hi = Math.min(CJK_MAX, endCode);
      if (idRangeOffset === 0) {
        for (let cp = lo; cp <= hi; cp += 1) {
          if (((cp + idDelta) & 0xffff) !== 0) count += 1;
        }
      } else {
        for (let cp = lo; cp <= hi; cp += 1) {
          const glyphIndexOffset =
            idRangeOffsetsStart + s * 2 + idRangeOffset + (cp - startCode) * 2;
          if (glyphIndexOffset + 2 <= cmapBuf.length) {
            const gId = cmapBuf.readUInt16BE(glyphIndexOffset);
            if (gId !== 0) count += 1;
          }
        }
      }
    }
    return count;
  }

  return 0;
}

function parseSfntFvarAxes(fvarBuf: Buffer | undefined): FontAxisRange[] {
  if (!fvarBuf || fvarBuf.length < 16) return [];
  const axesArrayOffset = fvarBuf.readUInt16BE(4);
  const axisCount = fvarBuf.readUInt16BE(8);
  const axisSize = fvarBuf.readUInt16BE(10);
  if (axisCount === 0 || axisSize < 20) return [];
  const out: FontAxisRange[] = [];
  for (let i = 0; i < axisCount; i += 1) {
    const off = axesArrayOffset + i * axisSize;
    if (off + 20 > fvarBuf.length) break;
    const tag = fvarBuf.subarray(off, off + 4).toString('ascii');
    const min = Math.round((fvarBuf.readInt32BE(off + 4) / 65536) * 100) / 100;
    const defaultValue = Math.round((fvarBuf.readInt32BE(off + 8) / 65536) * 100) / 100;
    const max = Math.round((fvarBuf.readInt32BE(off + 12) / 65536) * 100) / 100;
    out.push({ tag, min, defaultValue, max });
  }
  return out;
}

export function parseAndNormalizeFontBuffer(
  rawBuf: Buffer,
  opts: {
    fallbackName: string;
    fontFamilyOverride?: string;
    fontWeightOverride?: string;
    fontStyleOverride?: 'normal' | 'italic';
    autoCompressToWoff?: boolean;
  }
): {
  buffer: Buffer;
  mimeType: string;
  meta: FontResourceMeta;
} {
  const { format, tables } = extractSfntTables(rawBuf);
  const nameInfo = parseSfntNameTable(tables.get('name'));
  const axes = parseSfntFvarAxes(tables.get('fvar'));
  const cjkCharCount = countCjkCoverageFromCmap(tables.get('cmap'));

  const os2 = tables.get('OS/2');
  let usWeight = 400;
  let isItalic = false;
  if (os2 && os2.length >= 6) {
    const w = os2.readUInt16BE(4);
    if (w >= 1 && w <= 1000) {
      usWeight = Math.round(w / 100) * 100 || 400;
    }
    if (os2.length >= 64) {
      const fsSel = os2.readUInt16BE(62);
      if ((fsSel & 0x01) !== 0 || (fsSel & 0x200) !== 0) {
        isItalic = true;
      }
    }
  }

  const post = tables.get('post');
  const isMonospace = Boolean(post && post.length >= 16 && post.readUInt32BE(12) !== 0);

  const maxp = tables.get('maxp');
  const totalGlyphs = maxp && maxp.length >= 6 ? maxp.readUInt16BE(4) : undefined;

  const wghtAxis = axes.find((a) => a.tag === 'wght' && a.max > a.min);
  const isVariable = axes.length > 0;
  const detectedWeight = wghtAxis
    ? `${Math.max(1, Math.round(wghtAxis.min))} ${Math.min(1000, Math.round(wghtAxis.max))}`
    : String(usWeight);

  const rawFamily = (
    opts.fontFamilyOverride?.trim() ||
    nameInfo.englishFamily ||
    opts.fallbackName.replace(/\.(?:woff2?|ttf|otf)$/i, '') ||
    'Brand Sans'
  )
    .replace(/["'\\;\r\n{}]/g, '')
    .trim()
    .slice(0, 64);

  const fontFamily = rawFamily || 'Brand Sans';
  const groupFamilyKey = fontFamily
    .toLowerCase()
    .replace(/\b(?:thin|extralight|light|regular|normal|book|medium|semibold|demibold|bold|extrabold|heavy|black|italic|vf|variable)\b/gi, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/(^-|-$)/g, '') || fontFamily.toLowerCase();

  const fontWeight = normalizeCssFontWeightDescriptor(
    opts.fontWeightOverride?.trim() || detectedWeight,
    '400'
  );
  const fontStyle: 'normal' | 'italic' =
    opts.fontStyleOverride || (isItalic || /italic|oblique/i.test(nameInfo.subfamily || '') ? 'italic' : 'normal');

  const lowerAll = `${fontFamily} ${nameInfo.localizedFamily || ''} ${opts.fallbackName}`.toLowerCase();
  const isPixel = /pixel|bit|arcade|press\s*start|fusion|ark|zpix|点阵|像素/.test(lowerAll);
  const recommendedRole: FontResourceMeta['recommendedRole'] = isPixel
    ? 'pixel'
    : isMonospace
      ? 'mono'
      : !isVariable && (cjkCharCount < 1500 && cjkCharCount > 0 || /display|poster|brush|sign|art|callig|标题|艺术|手写|书法/.test(lowerAll))
        ? 'display'
        : 'body';

  const singleWeightNum = Number(fontWeight);
  const preventSyntheticBold =
    !wghtAxis && Number.isFinite(singleWeightNum) && singleWeightNum <= 500;

  let finalBuffer = rawBuf;
  let mimeType =
    format === 'woff2'
      ? 'font/woff2'
      : format === 'woff'
        ? 'font/woff'
        : format === 'otf'
          ? 'font/otf'
          : 'font/ttf';
  let compressedToWoff = false;

  if ((format === 'ttf' || format === 'otf') && opts.autoCompressToWoff !== false) {
    const woff1 = compressSfntToWoff1(rawBuf);
    if (woff1 && woff1.length < rawBuf.length) {
      finalBuffer = woff1;
      mimeType = 'font/woff';
      compressedToWoff = true;
    }
  }

  return {
    buffer: finalBuffer,
    mimeType,
    meta: {
      kind: 'font',
      fontFamily,
      ...(nameInfo.localizedFamily && nameInfo.localizedFamily !== fontFamily
        ? { localizedFamily: nameInfo.localizedFamily }
        : {}),
      ...(nameInfo.subfamily ? { subfamily: nameInfo.subfamily } : {}),
      groupFamilyKey,
      fontWeight,
      fontStyle,
      isVariable,
      ...(axes.length > 0 ? { axes } : {}),
      cjkCharCount,
      ...(totalGlyphs !== undefined ? { totalGlyphs } : {}),
      ...(isMonospace ? { isMonospace: true } : {}),
      preventSyntheticBold,
      recommendedRole,
      originalFormat: format,
      ...(compressedToWoff ? { compressedToWoff: true } : {}),
    },
  };
}

export function parseRasterImageDimensionsAndMeta(buf: Buffer): {
  mimeType: string;
  width: number;
  height: number;
  hasAlpha: boolean;
  animatedFrames?: number;
} {
  if (buf.length < 12) {
    throw new Error('无效的图像文件（文件头过短）');
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf.length >= 26
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const colorType = buf[25]!;
    let hasAlpha = colorType === 4 || colorType === 6;
    if (!hasAlpha) {
      // Check for tRNS chunk in indexed/RGB PNG
      let pos = 8;
      while (pos + 12 <= buf.length) {
        const len = buf.readUInt32BE(pos);
        const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
        if (type === 'tRNS') {
          hasAlpha = true;
          break;
        }
        if (type === 'IDAT' || type === 'IEND') break;
        pos += 12 + len;
      }
    }
    return { mimeType: 'image/png', width, height, hasAlpha };
  }

  // GIF: GIF87a / GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    let frames = 0;
    for (let i = 10; i + 2 < buf.length; i += 1) {
      if (buf[i] === 0x21 && buf[i + 1] === 0xf9) {
        frames += 1;
      }
    }
    return {
      mimeType: 'image/gif',
      width,
      height,
      hasAlpha: true,
      ...(frames > 1 ? { animatedFrames: frames } : {}),
    };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let pos = 2;
    while (pos + 9 <= buf.length) {
      if (buf[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      while (pos < buf.length && buf[pos] === 0xff) pos += 1;
      if (pos >= buf.length) break;
      const marker = buf[pos]!;
      pos += 1;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (pos + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (pos + 7 <= buf.length) {
          const height = buf.readUInt16BE(pos + 3);
          const width = buf.readUInt16BE(pos + 5);
          return { mimeType: 'image/jpeg', width, height, hasAlpha: false };
        }
      }
      pos += segLen;
    }
    return { mimeType: 'image/jpeg', width: 800, height: 600, hasAlpha: false };
  }

  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP' &&
    buf.length >= 30
  ) {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X') {
      const flags = buf[20]!;
      const hasAlpha = (flags & 0x10) !== 0;
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { mimeType: 'image/webp', width, height, hasAlpha };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const b0 = buf[21]!;
      const b1 = buf[22]!;
      const b2 = buf[23]!;
      const b3 = buf[24]!;
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      const hasAlpha = ((b3 & 0x10) !== 0);
      return { mimeType: 'image/webp', width, height, hasAlpha };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { mimeType: 'image/webp', width, height, hasAlpha: false };
    }
  }

  // AVIF / ISOBMFF: ....ftypavif / avis
  if (buf.length >= 16 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const ispeIdx = buf.indexOf(Buffer.from('ispe', 'ascii'));
    if (ispeIdx >= 4 && ispeIdx + 16 <= buf.length) {
      const width = buf.readUInt32BE(ispeIdx + 8);
      const height = buf.readUInt32BE(ispeIdx + 12);
      const hasAlpha = buf.indexOf(Buffer.from('auxC', 'ascii')) >= 0;
      if (width > 0 && height > 0 && width <= 32768 && height <= 32768) {
        return { mimeType: 'image/avif', width, height, hasAlpha };
      }
    }
    return { mimeType: 'image/avif', width: 800, height: 600, hasAlpha: false };
  }

  throw new Error('图像与序列帧仅支持 PNG、JPG、WebP、AVIF、GIF 或 SVG 格式');
}

export function parseVectorSvgResource(rawSvgText: string): {
  sanitizedSvg: string;
  meta: VectorResourceMeta;
} {
  const sanitizedSvg = sanitizeBrandSvgMarkup(rawSvgText);
  const rootMatch = /<svg\b([^>]*)>/i.exec(sanitizedSvg);
  const attrs = rootMatch?.[1] || '';
  const vbMatch = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
  const wMatch = /\bwidth\s*=\s*(?:"([0-9.]+)(?:px)?"|'([0-9.]+)(?:px)?')/i.exec(attrs);
  const hMatch = /\bheight\s*=\s*(?:"([0-9.]+)(?:px)?"|'([0-9.]+)(?:px)?')/i.exec(attrs);

  let width = wMatch ? Number(wMatch[1] || wMatch[2]) : undefined;
  let height = hMatch ? Number(hMatch[1] || hMatch[2]) : undefined;
  let viewBox = (vbMatch?.[1] || vbMatch?.[2] || '').trim();
  if (viewBox) {
    const nums = viewBox.split(/[\s,]+/).map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite)) {
      if (!width) width = Math.max(1, Math.round(nums[2]!));
      if (!height) height = Math.max(1, Math.round(nums[3]!));
    }
  } else {
    const w = width && Number.isFinite(width) ? width : 24;
    const h = height && Number.isFinite(height) ? height : 24;
    viewBox = `0 0 ${w} ${h}`;
  }

  const usesCurrentColor = /\bcurrentColor\b/i.test(sanitizedSvg);
  const colorSet = new Set<string>();
  const hexRe = /#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
  let hm: RegExpExecArray | null;
  while ((hm = hexRe.exec(sanitizedSvg)) !== null) {
    colorSet.add(hm[0].toLowerCase());
    if (colorSet.size >= 6) break;
  }
  const dominantColors = Array.from(colorSet);

  let polarityHint: VectorResourceMeta['polarityHint'] = usesCurrentColor ? 'adaptive' : 'light-bg';
  if (!usesCurrentColor && dominantColors.length > 0) {
    const first = dominantColors[0]!;
    const hex6 =
      first.length === 4
        ? `#${first[1]}${first[1]}${first[2]}${first[2]}${first[3]}${first[3]}`
        : first;
    const r = parseInt(hex6.slice(1, 3), 16);
    const g = parseInt(hex6.slice(3, 5), 16);
    const b = parseInt(hex6.slice(5, 7), 16);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (lum >= 210) polarityHint = 'dark-bg';
    else if (lum <= 55) polarityHint = 'light-bg';
    else polarityHint = 'adaptive';
  }

  return {
    sanitizedSvg,
    meta: {
      kind: 'vector',
      viewBox,
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      usesCurrentColor,
      ...(dominantColors.length > 0 ? { dominantColors } : {}),
      polarityHint,
    },
  };
}

export function parseIconPackResource(rawText: string, fallbackName: string): {
  normalizedPayload: string;
  mimeType: string;
  meta: IconPackResourceMeta;
} {
  const trimmed = rawText.trim();
  const icons: Record<string, string> = {};
  let defaultViewBox = '0 0 24 24';

  const normalizeIconSlug = (raw: string, idx: number): string =>
    raw
      .trim()
      .replace(/^icon[-_]/i, '')
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .toLowerCase() || `icon-${idx + 1}`;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as
      | { icons?: Record<string, string>; viewBox?: string }
      | Array<{ name?: string; svg?: string }>;
    if (Array.isArray(parsed)) {
      parsed.forEach((entry, idx) => {
        if (entry && typeof entry.svg === 'string' && /<svg\b/i.test(entry.svg)) {
          const clean = sanitizeBrandSvgMarkup(entry.svg);
          icons[normalizeIconSlug(entry.name || `icon-${idx + 1}`, idx)] = clean;
        }
      });
    } else if (parsed && typeof parsed === 'object') {
      if (typeof parsed.viewBox === 'string' && parsed.viewBox.trim()) {
        defaultViewBox = parsed.viewBox.trim();
      }
      const map = parsed.icons || (parsed as Record<string, unknown>);
      Object.entries(map).forEach(([k, v], idx) => {
        if (typeof v === 'string' && /<svg\b/i.test(v)) {
          icons[normalizeIconSlug(k, idx)] = sanitizeBrandSvgMarkup(v);
        }
      });
    }
  } else if (/<symbol\b/i.test(trimmed)) {
    const symRe = /<symbol\b([^>]*)>([\s\S]*?)<\/symbol\s*>/gi;
    let sm: RegExpExecArray | null;
    let idx = 0;
    while ((sm = symRe.exec(trimmed)) !== null) {
      const attrs = sm[1] || '';
      const body = sm[2] || '';
      const idM = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
      const vbM = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
      const vb = vbM?.[1] || vbM?.[2] || defaultViewBox;
      defaultViewBox = vb;
      const name = normalizeIconSlug(idM?.[1] || idM?.[2] || `icon-${idx + 1}`, idx);
      const wrapped = sanitizeBrandSvgMarkup(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`
      );
      icons[name] = wrapped;
      idx += 1;
    }
  } else if (/<svg\b/i.test(trimmed)) {
    const svgRe = /<svg\b[\s\S]*?<\/svg\s*>/gi;
    let sm: RegExpExecArray | null;
    let idx = 0;
    while ((sm = svgRe.exec(trimmed)) !== null) {
      const clean = sanitizeBrandSvgMarkup(sm[0]);
      const idM = /\b(?:id|data-icon|aria-label)\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(clean);
      const vbM = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(clean);
      if (vbM?.[1] || vbM?.[2]) defaultViewBox = (vbM[1] || vbM[2])!;
      const name = normalizeIconSlug(
        idM?.[1] || idM?.[2] || (idx === 0 ? fallbackName : `${fallbackName}-${idx + 1}`),
        idx
      );
      icons[name] = clean;
      idx += 1;
    }
  }

  const iconNames = Object.keys(icons);
  if (iconNames.length === 0) {
    throw new Error('SVG 图标集至少需要包含 1 个有效的 <svg> 或 <symbol> 图标');
  }

  const allMarkup = Object.values(icons).join('\n');
  const usesCurrentColor = /\bcurrentColor\b/i.test(allMarkup);
  const swMatch = /\bstroke-width\s*=\s*(?:"([0-9.]+)"|'([0-9.]+)')/i.exec(allMarkup);
  const strokeWidth = swMatch ? Number(swMatch[1] || swMatch[2]) : undefined;

  const normalizedPayload = JSON.stringify({ viewBox: defaultViewBox, icons }, null, 2);
  return {
    normalizedPayload,
    mimeType: 'application/json',
    meta: {
      kind: 'icon-pack',
      iconCount: iconNames.length,
      iconNames,
      viewBox: defaultViewBox,
      usesCurrentColor,
      ...(strokeWidth && Number.isFinite(strokeWidth) ? { strokeWidth } : {}),
      icons,
    },
  };
}

export function inferSpritesheetMeta(
  img: { width: number; height: number; hasAlpha: boolean },
  overrides?: {
    frameWidth?: number;
    frameHeight?: number;
    fps?: number;
    animations?: Record<string, SpriteAnimationRange>;
  }
): SpritesheetResourceMeta {
  let frameWidth = overrides?.frameWidth && overrides.frameWidth > 0 ? Math.round(overrides.frameWidth) : 0;
  let frameHeight = overrides?.frameHeight && overrides.frameHeight > 0 ? Math.round(overrides.frameHeight) : 0;

  if (!frameWidth || !frameHeight) {
    if (img.width > img.height && img.width % img.height === 0) {
      frameWidth = img.height;
      frameHeight = img.height;
    } else {
      const stdSizes = [64, 48, 32, 128, 24, 16];
      const hit = stdSizes.find((s) => img.width % s === 0 && img.height % s === 0 && img.width >= s);
      if (hit) {
        frameWidth = hit;
        frameHeight = hit;
      } else {
        frameWidth = Math.max(1, Math.round(img.width / Math.min(4, img.width)));
        frameHeight = img.height;
      }
    }
  }

  frameWidth = Math.max(1, Math.min(img.width, frameWidth));
  frameHeight = Math.max(1, Math.min(img.height, frameHeight));
  const columns = Math.max(1, Math.floor(img.width / frameWidth));
  const rows = Math.max(1, Math.floor(img.height / frameHeight));
  const frameCount = Math.max(1, columns * rows);
  const fps = overrides?.fps && overrides.fps > 0 ? Math.min(60, Math.round(overrides.fps)) : 10;

  const animations: Record<string, SpriteAnimationRange> =
    overrides?.animations && Object.keys(overrides.animations).length > 0
      ? overrides.animations
      : frameCount >= 8
        ? {
            idle: { from: 0, to: Math.min(3, frameCount - 1), loop: true },
            run: { from: Math.min(4, frameCount - 1), to: frameCount - 1, loop: true },
          }
        : {
            idle: { from: 0, to: frameCount - 1, loop: true },
          };

  return {
    kind: 'spritesheet',
    width: img.width,
    height: img.height,
    frameWidth,
    frameHeight,
    columns,
    rows,
    frameCount,
    fps,
    hasAlpha: img.hasAlpha,
    animations,
  };
}

function computeByteEnergyPeaks(buf: Buffer, start: number, end: number, bars = 32): number[] {
  const len = Math.max(0, end - start);
  if (len === 0) return new Array<number>(bars).fill(0.3);
  const out: number[] = [];
  const step = Math.max(1, Math.floor(len / bars));
  let maxVal = 0.01;
  for (let b = 0; b < bars; b += 1) {
    const s = start + b * step;
    const e = Math.min(end, s + step);
    const stride = Math.max(1, Math.floor((e - s) / 64));
    let sum = 0;
    let cnt = 0;
    for (let i = s; i < e; i += stride) {
      sum += Math.abs(buf[i]! - 128) / 128;
      cnt += 1;
    }
    const v = cnt > 0 ? sum / cnt : 0.25;
    if (v > maxVal) maxVal = v;
    out.push(v);
  }
  return out.map((v) => Math.max(0.08, Math.min(1, Math.round((v / maxVal) * 100) / 100)));
}

export function parseAudioBufferMeta(
  buf: Buffer,
  opts?: {
    fallbackName?: string;
    triggerTags?: AudioTriggerTag[];
    seamlessLoop?: boolean;
  }
): { mimeType: string; meta: AudioResourceMeta } {
  if (buf.length < 16) {
    throw new Error('无效的音频文件');
  }

  const lowerName = (opts?.fallbackName || '').toLowerCase();
  const inferTags = (): AudioTriggerTag[] => {
    if (opts?.triggerTags && opts.triggerTags.length > 0) return opts.triggerTags;
    const tags: AudioTriggerTag[] = [];
    if (/bgm|loop|music|ambient|theme|背景/.test(lowerName)) tags.push('bgm');
    if (/win|coin|score|point|pickup|得分|金币/.test(lowerName)) tags.push('score');
    if (/hit|attack|explosion|jump|hurt|打击|碰撞/.test(lowerName)) tags.push('hit');
    if (/ok|success|done|complete|成功|完成/.test(lowerName)) tags.push('success');
    if (/warn|error|alert|fail|告警|错误/.test(lowerName)) tags.push('warning');
    if (tags.length === 0) tags.push('click');
    return tags;
  };

  // 1. WAV: RIFF....WAVE
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    let channels = 1;
    let sampleRate = 44100;
    let byteRate = 88200;
    let bitsPerSample = 16;
    let dataOffset = 44;
    let dataBytes = Math.max(0, buf.length - 44);

    let pos = 12;
    while (pos + 8 <= buf.length) {
      const chunkId = buf.subarray(pos, pos + 4).toString('ascii');
      const chunkSize = buf.readUInt32LE(pos + 4);
      if (chunkId === 'fmt ' && pos + 24 <= buf.length) {
        channels = Math.max(1, buf.readUInt16LE(pos + 10));
        sampleRate = Math.max(8000, buf.readUInt32LE(pos + 12));
        byteRate = Math.max(1, buf.readUInt32LE(pos + 16));
        bitsPerSample = buf.readUInt16LE(pos + 22) || 16;
      } else if (chunkId === 'data') {
        dataOffset = pos + 8;
        dataBytes = Math.min(chunkSize, buf.length - dataOffset);
        break;
      }
      pos += 8 + chunkSize + (chunkSize % 2);
    }

    const durationSec = Math.max(0.05, Math.round((dataBytes / byteRate) * 100) / 100);
    const peaks: number[] = [];
    const bars = 32;
    if (bitsPerSample === 16 && dataBytes >= 64) {
      const totalSamples = Math.floor(dataBytes / 2);
      const step = Math.max(1, Math.floor(totalSamples / bars));
      let peakMax = 0.01;
      for (let b = 0; b < bars; b += 1) {
        const s = b * step;
        const e = Math.min(totalSamples, s + step);
        const stride = Math.max(1, Math.floor((e - s) / 64));
        let sumSq = 0;
        let cnt = 0;
        for (let idx = s; idx < e; idx += stride) {
          const sample = buf.readInt16LE(dataOffset + idx * 2) / 32768;
          sumSq += sample * sample;
          cnt += 1;
        }
        const rms = cnt > 0 ? Math.sqrt(sumSq / cnt) : 0.15;
        if (rms > peakMax) peakMax = rms;
        peaks.push(rms);
      }
      for (let i = 0; i < peaks.length; i += 1) {
        peaks[i] = Math.max(0.08, Math.min(1, Math.round((peaks[i]! / peakMax) * 100) / 100));
      }
    } else {
      peaks.push(...computeByteEnergyPeaks(buf, dataOffset, dataOffset + dataBytes, bars));
    }

    const tags = inferTags();
    return {
      mimeType: 'audio/wav',
      meta: {
        kind: 'audio',
        durationSec,
        sampleRate,
        channels,
        seamlessLoop: opts?.seamlessLoop ?? tags.includes('bgm'),
        triggerTags: tags,
        waveformPeaks: peaks,
      },
    };
  }

  // 2. OGG: OggS
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') {
    let sampleRate = 48000;
    let channels = 2;
    const vorbisIdx = buf.indexOf(Buffer.from('\x01vorbis', 'binary'));
    if (vorbisIdx >= 0 && vorbisIdx + 16 <= buf.length) {
      channels = buf[vorbisIdx + 11]! || 2;
      sampleRate = buf.readUInt32LE(vorbisIdx + 12) || 44100;
    }
    // Scan last OggS page granule position for exact sample duration
    let maxGranule = 0;
    for (let i = Math.max(0, buf.length - 8192); i + 14 <= buf.length; i += 1) {
      if (
        buf[i] === 0x4f &&
        buf[i + 1] === 0x67 &&
        buf[i + 2] === 0x67 &&
        buf[i + 3] === 0x53
      ) {
        const lo = buf.readUInt32LE(i + 6);
        const hi = buf.readInt32LE(i + 10);
        if (hi >= 0) {
          const gran = hi * 4294967296 + lo;
          if (gran > maxGranule) maxGranule = gran;
        }
      }
    }
    const durationSec =
      maxGranule > 0
        ? Math.max(0.05, Math.round((maxGranule / sampleRate) * 100) / 100)
        : Math.max(0.1, Math.round((buf.length / 16000) * 100) / 100);
    const tags = inferTags();
    return {
      mimeType: 'audio/ogg',
      meta: {
        kind: 'audio',
        durationSec,
        sampleRate,
        channels,
        seamlessLoop: opts?.seamlessLoop ?? tags.includes('bgm'),
        triggerTags: tags,
        waveformPeaks: computeByteEnergyPeaks(buf, Math.min(128, buf.length), buf.length),
      },
    };
  }

  // 3. MP3: ID3v2 or MPEG frame sync (0xFF 0xE0+)
  const isId3 = buf.subarray(0, 3).toString('ascii') === 'ID3';
  const isMpegSync = buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0;
  if (isId3 || isMpegSync) {
    let offset = 0;
    if (isId3 && buf.length >= 10) {
      const id3Size =
        ((buf[6]! & 0x7f) << 21) |
        ((buf[7]! & 0x7f) << 14) |
        ((buf[8]! & 0x7f) << 7) |
        (buf[9]! & 0x7f);
      offset = Math.min(buf.length, 10 + id3Size);
    }
    const bitratesKbps = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
    const sampleRates = [44100, 48000, 32000, 44100];
    let bitrate = 128;
    let sampleRate = 44100;
    let channels = 2;

    for (let i = offset; i + 4 <= Math.min(buf.length, offset + 4096); i += 1) {
      if (buf[i] === 0xff && (buf[i + 1]! & 0xe0) === 0xe0) {
        const b2 = buf[i + 2]!;
        const b3 = buf[i + 3]!;
        const brIdx = (b2 >> 4) & 0x0f;
        const srIdx = (b2 >> 2) & 0x03;
        if (bitratesKbps[brIdx]) bitrate = bitratesKbps[brIdx]!;
        if (sampleRates[srIdx]) sampleRate = sampleRates[srIdx]!;
        channels = ((b3 >> 6) & 0x03) === 3 ? 1 : 2;
        break;
      }
    }

    const audioPayloadBytes = Math.max(1, buf.length - offset);
    const durationSec = Math.max(
      0.05,
      Math.round(((audioPayloadBytes * 8) / (bitrate * 1000)) * 100) / 100
    );
    const tags = inferTags();
    return {
      mimeType: 'audio/mpeg',
      meta: {
        kind: 'audio',
        durationSec,
        sampleRate,
        channels,
        seamlessLoop: opts?.seamlessLoop ?? tags.includes('bgm'),
        triggerTags: tags,
        waveformPeaks: computeByteEnergyPeaks(buf, offset, buf.length),
      },
    };
  }

  throw new Error('音效文件仅支持 MP3、WAV 或 OGG 格式');
}

export function parseVideoLoopBufferMeta(buf: Buffer): {
  mimeType: string;
  meta: VideoLoopResourceMeta;
} {
  if (buf.length < 16) {
    throw new Error('无效的视频文件');
  }

  // 1. MP4 / ISO-BMFF (....ftyp)
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    let durationSec = 4;
    let width = 1280;
    let height = 720;

    const mvhdIdx = buf.indexOf(Buffer.from('mvhd', 'ascii'));
    if (mvhdIdx >= 4 && mvhdIdx + 28 <= buf.length) {
      const version = buf[mvhdIdx + 4]!;
      if (version === 0 && mvhdIdx + 24 <= buf.length) {
        const timescale = buf.readUInt32BE(mvhdIdx + 16);
        const duration = buf.readUInt32BE(mvhdIdx + 20);
        if (timescale > 0 && duration > 0) {
          durationSec = Math.max(0.1, Math.round((duration / timescale) * 100) / 100);
        }
      } else if (version === 1 && mvhdIdx + 36 <= buf.length) {
        const timescale = buf.readUInt32BE(mvhdIdx + 24);
        const durHi = buf.readUInt32BE(mvhdIdx + 28);
        const durLo = buf.readUInt32BE(mvhdIdx + 32);
        const duration = durHi * 4294967296 + durLo;
        if (timescale > 0 && duration > 0) {
          durationSec = Math.max(0.1, Math.round((duration / timescale) * 100) / 100);
        }
      }
    }

    let searchFrom = 0;
    while (searchFrom < buf.length) {
      const tkhdIdx = buf.indexOf(Buffer.from('tkhd', 'ascii'), searchFrom);
      if (tkhdIdx < 0) break;
      const version = buf[tkhdIdx + 4]!;
      const wOff = version === 1 ? tkhdIdx + 92 : tkhdIdx + 80;
      if (wOff + 8 <= buf.length) {
        const wFixed = buf.readUInt32BE(wOff) / 65536;
        const hFixed = buf.readUInt32BE(wOff + 4) / 65536;
        if (wFixed >= 16 && hFixed >= 16 && wFixed <= 8192 && hFixed <= 8192) {
          width = Math.round(wFixed);
          height = Math.round(hFixed);
          break;
        }
      }
      searchFrom = tkhdIdx + 4;
    }

    return {
      mimeType: 'video/mp4',
      meta: {
        kind: 'video-loop',
        durationSec,
        width,
        height,
        seamlessLoop: true,
        muted: true,
      },
    };
  }

  // 2. WebM / EBML (1A 45 DF A3)
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    let width = 1280;
    let height = 720;
    // EBML PixelWidth (0xB0) & PixelHeight (0xBA) 2-byte big-endian markers
    for (let i = 0; i + 8 < Math.min(buf.length, 4096); i += 1) {
      if (buf[i] === 0xb0 && buf[i + 1] === 0x82 && buf[i + 4] === 0xba && buf[i + 5] === 0x82) {
        const pw = buf.readUInt16BE(i + 2);
        const ph = buf.readUInt16BE(i + 6);
        if (pw >= 16 && ph >= 16 && pw <= 8192 && ph <= 8192) {
          width = pw;
          height = ph;
          break;
        }
      }
    }
    return {
      mimeType: 'video/webm',
      meta: {
        kind: 'video-loop',
        durationSec: Math.max(0.5, Math.round((buf.length / 180000) * 10) / 10),
        width,
        height,
        seamlessLoop: true,
        muted: true,
      },
    };
  }

  throw new Error('短循环视频仅支持 MP4 或 WebM 格式');
}

export function parseComponentResource(rawHtml: string): {
  sanitizedHtml: string;
  meta: ComponentResourceMeta;
} {
  const clean = dehydrateSandboxRuntimeDomHtml(
    String(rawHtml || '').replace(/^\uFEFF/, '')
  ).trim();
  if (!clean || !/<[a-zA-Z]/.test(clean)) {
    throw new Error('交互组件需包含有效的 HTML 结构');
  }

  const slots = new Set<string>();
  const slotRe = /\bdata-(?:hd-)?slot\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let sm: RegExpExecArray | null;
  while ((sm = slotRe.exec(clean)) !== null) {
    const s = (sm[1] || sm[2] || '').trim();
    if (s) slots.add(s);
  }
  if (slots.size === 0) {
    if (/<h[1-4]\b/i.test(clean)) slots.add('title');
    if (/<button\b/i.test(clean)) slots.add('action');
    if (/<img\b|<svg\b/i.test(clean)) slots.add('media');
  }

  const tokens = new Set<string>();
  const tokRe = /var\(\s*(--[a-zA-Z0-9_-]+)/g;
  let tm: RegExpExecArray | null;
  while ((tm = tokRe.exec(clean)) !== null) {
    tokens.add(tm[1]!);
    if (tokens.size >= 32) break;
  }

  const hasScript = /<script\b/i.test(clean) || /\bonclick\s*=/i.test(clean);

  return {
    sanitizedHtml: clean,
    meta: {
      kind: 'component',
      slots: Array.from(slots),
      consumedTokens: Array.from(tokens),
      hasScript,
    },
  };
}

export function parseMotionResource(rawText: string): {
  normalizedText: string;
  mimeType: string;
  meta: MotionResourceMeta;
} {
  const trimmed = String(rawText || '').trim();
  if (trimmed.startsWith('{')) {
    const lottie = JSON.parse(trimmed) as {
      v?: string;
      fr?: number;
      ip?: number;
      op?: number;
      w?: number;
      h?: number;
      layers?: unknown[];
    };
    const fps = typeof lottie.fr === 'number' && lottie.fr > 0 ? Math.round(lottie.fr) : 30;
    const ip = typeof lottie.ip === 'number' ? lottie.ip : 0;
    const op = typeof lottie.op === 'number' && lottie.op > ip ? lottie.op : ip + fps * 2;
    const width = typeof lottie.w === 'number' && lottie.w > 0 ? Math.round(lottie.w) : 400;
    const height = typeof lottie.h === 'number' && lottie.h > 0 ? Math.round(lottie.h) : 400;
    const layerCount = Array.isArray(lottie.layers) ? lottie.layers.length : undefined;
    const durationSec = Math.max(0.1, Math.round(((op - ip) / fps) * 100) / 100);
    return {
      normalizedText: trimmed,
      mimeType: 'application/json',
      meta: {
        kind: 'motion',
        motionFormat: 'lottie',
        durationSec,
        fps,
        width,
        height,
        ...(layerCount !== undefined ? { layerCount } : {}),
        seamlessLoop: true,
      },
    };
  }

  if (
    /<canvas\b|requestAnimationFrame|\bctx\s*\.\s*(?:clearRect|fillRect|strokeRect|beginPath|arc|ellipse|rect|moveTo|lineTo|bezierCurveTo|quadraticCurveTo|drawImage|fillText|strokeText|save|restore)\b|getContext\(\s*['"](?:2d|webgl2?)['"]\s*\)/i.test(
      trimmed
    )
  ) {
    return {
      normalizedText: trimmed,
      mimeType: trimmed.startsWith('<') ? 'text/html' : 'application/javascript',
      meta: {
        kind: 'motion',
        motionFormat: 'canvas',
        durationSec: 4,
        fps: 60,
        width: 640,
        height: 360,
        seamlessLoop: true,
      },
    };
  }

  throw new Error('动效资源仅支持 Lottie (.json) 或 Canvas 2D 动效片段');
}

export function parseRfc4180Csv(csvText: string): Record<string, unknown>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const text = csvText.replace(/^\uFEFF/, '');

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell.trim());
      cell = '';
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
      }
      row = [];
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) {
      rows.push(row);
    }
  }

  if (rows.length < 2) return [];
  const headers = rows[0]!.map((h, idx) => h || `col_${idx + 1}`);
  return rows.slice(1).map((vals) => {
    const obj: Record<string, unknown> = {};
    headers.forEach((h, idx) => {
      const rawVal = vals[idx] ?? '';
      if (rawVal === '') {
        obj[h] = null;
      } else if (rawVal === 'true' || rawVal === 'false') {
        obj[h] = rawVal === 'true';
      } else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(rawVal)) {
        obj[h] = Number(rawVal);
      } else {
        obj[h] = rawVal;
      }
    });
    return obj;
  });
}

export function parseDatasetResource(
  rawText: string,
  hintMimeOrExt?: string
): {
  normalizedJson: string;
  mimeType: string;
  meta: DatasetResourceMeta;
} {
  const trimmed = String(rawText || '').replace(/^\uFEFF/, '').trim();
  let sourceFormat: 'json' | 'csv' = 'json';
  let records: Record<string, unknown>[] = [];

  const looksJson = trimmed.startsWith('[') || trimmed.startsWith('{');
  if (looksJson && !/\.csv$/i.test(hintMimeOrExt || '')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      records = parsed.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item))
      );
    } else if (parsed && typeof parsed === 'object') {
      const firstArr = Object.values(parsed as Record<string, unknown>).find(Array.isArray);
      if (Array.isArray(firstArr)) {
        records = firstArr.filter(
          (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item))
        );
      } else {
        records = [parsed as Record<string, unknown>];
      }
    }
  } else {
    sourceFormat = 'csv';
    records = parseRfc4180Csv(trimmed);
  }

  if (records.length === 0) {
    throw new Error('业务数据集至少需要包含 1 条有效记录（支持 JSON 数组或带表头的 CSV）');
  }

  const colNames = Array.from(
    new Set(records.slice(0, 100).flatMap((r) => Object.keys(r)))
  );

  const columns: DatasetColumnSchema[] = colNames.map((name) => {
    const vals = records.slice(0, 200).map((r) => r[name]);
    const nonNull = vals.filter((v) => v !== null && v !== undefined && v !== '');
    const nullable = nonNull.length < vals.length;
    let type: DatasetColumnSchema['type'] = 'string';
    if (nonNull.length > 0) {
      if (nonNull.every((v) => typeof v === 'number')) type = 'number';
      else if (nonNull.every((v) => typeof v === 'boolean')) type = 'boolean';
      else if (nonNull.every((v) => Array.isArray(v))) type = 'array';
      else if (nonNull.every((v) => typeof v === 'object')) type = 'object';
      else if (
        nonNull.some(
          (v) => typeof v === 'string' && (v.startsWith('res://') || v.startsWith('brand-asset://'))
        )
      ) {
        type = 'res-uri';
      }
    }
    let enumValues: string[] | undefined;
    if (type === 'string' && records.length >= 3) {
      const uniq = Array.from(
        new Set(
          nonNull
            .filter((v): v is string => typeof v === 'string' && v.length <= 32)
        )
      );
      if (uniq.length >= 2 && uniq.length <= Math.min(8, Math.ceil(records.length * 0.6))) {
        enumValues = uniq;
      }
    }
    return {
      name,
      type,
      ...(enumValues ? { enumValues } : {}),
      ...(nullable ? { nullable: true } : {}),
    };
  });

  const properties: Record<string, unknown> = {};
  for (const col of columns) {
    properties[col.name] = {
      type: col.type === 'res-uri' ? 'string' : col.type,
      ...(col.enumValues ? { enum: col.enumValues } : {}),
    };
  }
  const jsonSchema = {
    type: 'array',
    items: {
      type: 'object',
      properties,
    },
  };

  const normalizedJson = JSON.stringify(records, null, 2);
  const referencedResourceUris = extractReferencedResourceUris(normalizedJson);

  return {
    normalizedJson,
    mimeType: 'application/json',
    meta: {
      kind: 'dataset',
      sourceFormat,
      rowCount: records.length,
      columns,
      jsonSchema,
      sampleRows: records.slice(0, 2),
      referencedResourceUris,
    },
  };
}

export function parseGlossaryResource(rawText: string): {
  normalizedText: string;
  mimeType: string;
  meta: GlossaryResourceMeta;
} {
  const trimmed = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new Error('术语表内容不能为空');
  }

  const preferredTerms: GlossaryTermEntry[] = [];
  const forbiddenTerms: GlossaryForbiddenEntry[] = [];
  const toneGuidelines: string[] = [];

  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as Partial<GlossaryResourceMeta>;
    if (Array.isArray(parsed.preferredTerms)) preferredTerms.push(...parsed.preferredTerms);
    if (Array.isArray(parsed.forbiddenTerms)) forbiddenTerms.push(...parsed.forbiddenTerms);
    if (Array.isArray(parsed.toneGuidelines)) toneGuidelines.push(...parsed.toneGuidelines);
  } else {
    let section: 'preferred' | 'forbidden' | 'tone' = 'preferred';
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || /^\|[-\s|:]+\|$/.test(line)) continue;
      if (/^#+\s*/.test(line)) {
        if (/禁用|忌用|避免|forbidden|avoid|ban|don'?t/i.test(line)) section = 'forbidden';
        else if (/语气|语调|风格|原则|tone|voice|guideline/i.test(line)) section = 'tone';
        else section = 'preferred';
        continue;
      }
      if (line.startsWith('|') && line.endsWith('|')) {
        const cells = line
          .slice(1, -1)
          .split('|')
          .map((c) => c.trim());
        if (cells.length >= 2 && !/^(?:术语|标准词|禁用词|term|forbidden)$/i.test(cells[0]!)) {
          if (section === 'forbidden' || /禁用|替换/.test(cells[0]!)) {
            forbiddenTerms.push({
              forbidden: cells[0]!,
              ...(cells[1] ? { replacement: cells[1] } : {}),
              ...(cells[2] ? { reason: cells[2] } : {}),
            });
          } else {
            preferredTerms.push({
              term: cells[0]!,
              ...(cells[1] ? { en: cells[1] } : {}),
              ...(cells[2] ? { definition: cells[2] } : {}),
            });
          }
        }
        continue;
      }
      const bullet = line.replace(/^[-*•]\s+|\d+\.\s+/, '').trim();
      if (!bullet) continue;

      const splitTrailingReason = (text: string): { core: string; reason?: string } => {
        const m = /^(.*?)[\s]*(?:（([^（）]+)）|\(([^()]+)\))\s*$/.exec(text);
        if (m && m[1]?.trim()) {
          return { core: m[1].trim(), reason: (m[2] || m[3] || '').trim() || undefined };
        }
        return { core: text.trim() };
      };

      const inferReplacementFromReason = (reason?: string): string | undefined => {
        if (!reason) return undefined;
        const m =
          /(?:统一称呼为|统一使用|替换为|改用|改为|请用|replace\s+with|use)\s*[「"']?([^」"'，。,;；)]+)[」"']?/i.exec(
            reason
          );
        return m?.[1]?.trim() || undefined;
      };

      const upsertForbidden = (entry: GlossaryForbiddenEntry) => {
        const cleanForbidden = (entry.forbidden || '').trim();
        if (!cleanForbidden) return;
        const existingIdx = forbiddenTerms.findIndex(
          (f) => f.forbidden.toLowerCase() === cleanForbidden.toLowerCase()
        );
        if (existingIdx >= 0) {
          const prev = forbiddenTerms[existingIdx]!;
          forbiddenTerms[existingIdx] = {
            forbidden: prev.forbidden,
            ...(entry.replacement || prev.replacement
              ? { replacement: (entry.replacement || prev.replacement)!.trim() }
              : {}),
            ...(entry.reason || prev.reason
              ? { reason: (entry.reason || prev.reason)!.trim() }
              : {}),
          };
        } else {
          forbiddenTerms.push({
            forbidden: cleanForbidden,
            ...(entry.replacement ? { replacement: entry.replacement.trim() } : {}),
            ...(entry.reason ? { reason: entry.reason.trim() } : {}),
          });
        }
      };

      const inlineForbiddenMatch =
        /^(?:❌\s*|(?:禁用词|禁用|忌用词|忌用|避免|禁止|forbidden(?:\s+term)?|avoid|don'?t\s+use)\s*[:：]\s*)(.+)$/i.exec(
          bullet
        );
      if (inlineForbiddenMatch) {
        const { core, reason } = splitTrailingReason(inlineForbiddenMatch[1]!);
        const arrowInForbidden = /^([^→=>]+?)\s*(?:->|→|=>|替换为|改为)\s*(.+)$/.exec(core);
        if (arrowInForbidden) {
          upsertForbidden({
            forbidden: arrowInForbidden[1]!,
            replacement: arrowInForbidden[2]!,
            reason,
          });
        } else {
          upsertForbidden({
            forbidden: core,
            replacement: inferReplacementFromReason(reason),
            reason,
          });
        }
        continue;
      }

      const inlinePreferredMatch =
        /^(?:✅\s*|(?:推荐词|推荐|规范词|标准词|preferred(?:\s+term)?)\s*[:：]\s*)(.+)$/i.exec(
          bullet
        );
      if (inlinePreferredMatch) {
        const prefBody = inlinePreferredMatch[1]!.trim();
        const replacesMatch =
          /^([^→=>]+?)\s*(?:->|→|=>)\s*(?:替代|替换|replaces?)\s*[:：]?\s*(.+)$/i.exec(prefBody);
        if (replacesMatch) {
          const prefTerm = replacesMatch[1]!.trim();
          const { core: oldForbidden, reason } = splitTrailingReason(replacesMatch[2]!);
          if (prefTerm) {
            preferredTerms.push({
              term: prefTerm,
              definition: `替代：${oldForbidden}`,
            });
            if (oldForbidden) {
              upsertForbidden({
                forbidden: oldForbidden,
                replacement: prefTerm,
                reason,
              });
            }
          }
        } else {
          const kv = /^([^:：—-]+)\s*[:：—-]\s*(.+)$/.exec(prefBody);
          if (kv) {
            preferredTerms.push({ term: kv[1]!.trim(), definition: kv[2]!.trim() });
          } else {
            const { core, reason } = splitTrailingReason(prefBody);
            preferredTerms.push({
              term: core,
              ...(reason ? { definition: reason } : {}),
            });
          }
        }
        continue;
      }

      const arrowMatch = /^([^→=>:：]+)\s*(?:->|→|=>|替换为|改为)\s*(.+)$/.exec(bullet);
      if (section === 'forbidden' || arrowMatch) {
        if (arrowMatch) {
          const { core: repCore, reason } = splitTrailingReason(arrowMatch[2]!);
          upsertForbidden({
            forbidden: arrowMatch[1]!,
            replacement: repCore,
            reason,
          });
        } else {
          const { core, reason } = splitTrailingReason(bullet);
          upsertForbidden({
            forbidden: core,
            replacement: inferReplacementFromReason(reason),
            reason,
          });
        }
      } else if (section === 'tone') {
        toneGuidelines.push(bullet);
      } else {
        const kv = /^([^:：—-]+)\s*[:：—-]\s*(.+)$/.exec(bullet);
        if (kv) {
          preferredTerms.push({ term: kv[1]!.trim(), definition: kv[2]!.trim() });
        } else {
          preferredTerms.push({ term: bullet });
        }
      }
    }
  }

  return {
    normalizedText: trimmed,
    mimeType: trimmed.startsWith('{') ? 'application/json' : 'text/markdown',
    meta: {
      kind: 'glossary',
      preferredTerms: preferredTerms.slice(0, 80),
      forbiddenTerms: forbiddenTerms.slice(0, 80),
      toneGuidelines: toneGuidelines.slice(0, 24),
    },
  };
}

export function parseStencilResource(
  rawJson: string,
  fallbackName: string
): {
  normalizedJson: string;
  mimeType: string;
  meta: StencilResourceMeta;
} {
  const parsed = JSON.parse(String(rawJson || '').trim()) as {
    type?: string;
    libraryItems?: Array<{
      id?: string;
      name?: string;
      status?: string;
      elements?: Array<{
        id?: string;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        isDeleted?: boolean;
      }>;
    }>;
    library?: Array<Array<{ x?: number; y?: number; width?: number; height?: number; isDeleted?: boolean }>>;
    elements?: Array<{
      id?: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      isDeleted?: boolean;
    }>;
  };

  type RawEl = { x?: number; y?: number; width?: number; height?: number; isDeleted?: boolean };
  const normalizedItems: Array<{ id: string; name: string; status: 'published'; elements: RawEl[] }> = [];

  if (Array.isArray(parsed.libraryItems)) {
    parsed.libraryItems.forEach((item, idx) => {
      const els = (item.elements || []).filter((e) => e && !e.isDeleted);
      if (els.length > 0) {
        normalizedItems.push({
          id: item.id || `stencil-item-${idx + 1}`,
          name: item.name?.trim() || `${fallbackName} #${idx + 1}`,
          status: 'published',
          elements: els,
        });
      }
    });
  } else if (Array.isArray(parsed.library)) {
    parsed.library.forEach((group, idx) => {
      const els = (Array.isArray(group) ? group : []).filter((e) => e && !e.isDeleted);
      if (els.length > 0) {
        normalizedItems.push({
          id: `stencil-item-${idx + 1}`,
          name: `${fallbackName} #${idx + 1}`,
          status: 'published',
          elements: els,
        });
      }
    });
  } else if (Array.isArray(parsed.elements)) {
    const els = parsed.elements.filter((e) => e && !e.isDeleted);
    if (els.length > 0) {
      normalizedItems.push({
        id: 'stencil-item-1',
        name: fallbackName,
        status: 'published',
        elements: els,
      });
    }
  }

  if (normalizedItems.length === 0) {
    throw new Error('草图线框模具需为包含有效元素的 .excalidrawlib 或 Excalidraw JSON');
  }

  const itemsSummary: StencilItemSummary[] = normalizedItems.map((item) => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const el of item.elements) {
      const x = typeof el.x === 'number' ? el.x : 0;
      const y = typeof el.y === 'number' ? el.y : 0;
      const w = typeof el.width === 'number' ? Math.abs(el.width) : 80;
      const h = typeof el.height === 'number' ? Math.abs(el.height) : 40;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + w > maxX) maxX = x + w;
      if (y + h > maxY) maxY = y + h;
    }
    const width = Number.isFinite(maxX - minX) ? Math.max(1, Math.round(maxX - minX)) : 320;
    const height = Number.isFinite(maxY - minY) ? Math.max(1, Math.round(maxY - minY)) : 200;
    return {
      id: item.id,
      name: item.name,
      width,
      height,
      elementCount: item.elements.length,
    };
  });

  const maxW = Math.max(...itemsSummary.map((s) => s.width));
  const deviceTarget: StencilResourceMeta['deviceTarget'] =
    maxW <= 440 ? 'mobile' : maxW >= 800 ? 'desktop' : 'universal';

  const normalizedDoc = {
    type: 'excalidrawlib',
    version: 2,
    source: 'https://hidesign.local',
    libraryItems: normalizedItems,
  };

  return {
    normalizedJson: JSON.stringify(normalizedDoc, null, 2),
    mimeType: 'application/json',
    meta: {
      kind: 'stencil',
      itemCount: normalizedItems.length,
      itemNames: itemsSummary.map((i) => i.name),
      deviceTarget,
      itemsSummary,
    },
  };
}

export function parseTemplateResource(
  rawText: string,
  fallbackName: string
): {
  normalizedPayload: string;
  mimeType: string;
  meta: TemplateResourceMeta;
} {
  const trimmed = String(rawText || '').trim();
  const extractLinks = (html: string): string[] => {
    const out = new Set<string>();
    const re = /(?:data-nav-target|href)\s*=\s*["']([a-zA-Z0-9._-]+\.html)["']|HiDesignNav\.go\(\s*["']([a-zA-Z0-9._-]+(?:\.html)?)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const t = (m[1] || m[2] || '').trim();
      if (t) out.add(t.endsWith('.html') ? t : `${t}.html`);
    }
    return Array.from(out);
  };

  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as {
      stage?: 'sketch' | 'prototype';
      deviceTarget?: TemplateResourceMeta['deviceTarget'];
      files?: Record<string, string>;
      screens?: Array<{ filePath: string; title?: string; route?: string; html?: string }>;
      sketchSceneJson?: string;
    };
    const stage: 'sketch' | 'prototype' =
      parsed.stage === 'sketch' || (!parsed.files && !parsed.screens && parsed.sketchSceneJson)
        ? 'sketch'
        : 'prototype';
    const screens: TemplateScreenSummary[] = [];
    if (Array.isArray(parsed.screens)) {
      for (const s of parsed.screens) {
        if (!s?.filePath) continue;
        const html = s.html || parsed.files?.[s.filePath] || '';
        screens.push({
          filePath: s.filePath,
          title: s.title || s.filePath.replace(/\.html$/i, ''),
          ...(s.route ? { route: s.route } : {}),
          linksTo: extractLinks(html),
        });
      }
    } else if (parsed.files && typeof parsed.files === 'object') {
      for (const [fp, html] of Object.entries(parsed.files)) {
        screens.push({
          filePath: fp,
          title: fp.replace(/\.html$/i, ''),
          linksTo: extractLinks(String(html || '')),
        });
      }
    }
    return {
      normalizedPayload: trimmed,
      mimeType: 'application/json',
      meta: {
        kind: 'template',
        stage,
        deviceTarget: parsed.deviceTarget || 'desktop',
        screenCount: Math.max(1, screens.length),
        screens,
      },
    };
  }

  if (/<html\b|<!doctype\b|<main\b|<body\b/i.test(trimmed)) {
    const isMini = /胶囊|miniprogram|wx-|小程序|375px|390px/i.test(trimmed);
    const isGame = /<canvas\b.*requestAnimationFrame|game-loop/is.test(trimmed);
    return {
      normalizedPayload: trimmed,
      mimeType: 'text/html',
      meta: {
        kind: 'template',
        stage: 'prototype',
        deviceTarget: isGame ? 'landscape-game' : isMini ? 'miniprogram' : 'desktop',
        screenCount: 1,
        screens: [
          {
            filePath: 'index.html',
            title: fallbackName,
            route: '/',
            linksTo: extractLinks(trimmed),
          },
        ],
      },
    };
  }

  throw new Error('页面模板需为 HTML 原型页面或包含 screens/files 的 JSON 模板包');
}

function parseStagesFromFrontmatterOrText(
  text: string,
  defaultStages: Array<'idea' | 'sketch' | 'prototype' | 'critique'>
): Array<'idea' | 'sketch' | 'prototype' | 'critique'> {
  const stages = new Set<'idea' | 'sketch' | 'prototype' | 'critique'>();
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const scan = fmMatch ? fmMatch[1]! : text.slice(0, 600);
  if (/\bidea\b|想法|简报|阶段\s*1/i.test(scan)) stages.add('idea');
  if (/\bsketch\b|wireframe|草图|线框|阶段\s*2/i.test(scan)) stages.add('sketch');
  if (/\bprototype\b|html|原型|阶段\s*3/i.test(scan)) stages.add('prototype');
  if (/\bcritique\b|review|审查|走查/i.test(scan)) stages.add('critique');
  return stages.size > 0 ? Array.from(stages) : defaultStages;
}

export function parseSkillResource(rawMd: string): {
  normalizedText: string;
  mimeType: string;
  meta: SkillResourceMeta;
} {
  const trimmed = String(rawMd || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new Error('自定义 AI 技能内容不能为空');
  }
  const effectiveStages = parseStagesFromFrontmatterOrText(trimmed, ['prototype']);
  const enforcement: SkillResourceMeta['enforcement'] =
    /\b(?:must|required|mandatory|strict)\b|必须|严禁|强制|红线/i.test(trimmed)
      ? 'required'
      : 'recommended';
  const domainMatch = /(?:domain|适用领域|领域)\s*[:：]\s*([^\r\n]+)/i.exec(trimmed);
  const bodyWithoutFm = trimmed.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const summaryRules = bodyWithoutFm
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[-*•]\s+|\d+\.\s+/.test(l))
    .map((l) => l.replace(/^[-*•]\s+|\d+\.\s+/, '').trim())
    .filter(Boolean)
    .slice(0, 10);

  return {
    normalizedText: trimmed,
    mimeType: 'text/markdown',
    meta: {
      kind: 'skill',
      effectiveStages,
      ...(domainMatch?.[1]?.trim() ? { domain: domainMatch[1].trim().slice(0, 48) } : {}),
      enforcement,
      summaryRules,
    },
  };
}

export function parseChecklistResource(rawMd: string): {
  normalizedText: string;
  mimeType: string;
  meta: ChecklistResourceMeta;
} {
  const trimmed = String(rawMd || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new Error('设计走查清单内容不能为空');
  }
  const effectiveStages = parseStagesFromFrontmatterOrText(trimmed, ['prototype', 'critique']);
  const bodyWithoutFm = trimmed.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const checkItems: ChecklistItemSpec[] = [];
  let currentCategory = '';

  for (const rawLine of bodyWithoutFm.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const hMatch = /^#{1,4}\s+(.+)$/.exec(line);
    if (hMatch) {
      currentCategory = hMatch[1]!.trim();
      continue;
    }
    const itemMatch = /^(?:[-*•]\s*(?:\[[ xX]\])?\s*|\d+\.\s+)(.+)$/.exec(line);
    if (itemMatch) {
      const title = itemMatch[1]!.trim();
      if (!title) continue;
      const severity: ChecklistItemSpec['severity'] =
        /红线|严禁|必须|阻断|critical|must|error|warning|对比度/i.test(title)
          ? 'warning'
          : /建议|优化|提升|opportunity|polish/i.test(title)
            ? 'opportunity'
            : 'insight';
      checkItems.push({
        id: `chk-${checkItems.length + 1}`,
        title,
        severity,
        ...(currentCategory ? { category: currentCategory } : {}),
      });
    }
  }

  if (checkItems.length === 0) {
    checkItems.push({
      id: 'chk-1',
      title: bodyWithoutFm.split(/\r?\n/)[0]?.trim() || '团队规范合规项',
      severity: 'warning',
    });
  }

  return {
    normalizedText: trimmed,
    mimeType: 'text/markdown',
    meta: {
      kind: 'checklist',
      effectiveStages,
      checkItems: checkItems.slice(0, 60),
    },
  };
}

export interface ParseResourcePayloadInput {
  kind: WorkspaceResourceKind;
  name: string;
  buffer: Buffer;
  mimeTypeHint?: string;
  fontFamily?: string;
  fontWeight?: string;
  fontStyle?: 'normal' | 'italic';
  autoCompressFontToWoff?: boolean;
  spriteConfig?: {
    frameWidth?: number;
    frameHeight?: number;
    fps?: number;
    animations?: Record<string, SpriteAnimationRange>;
  };
  audioConfig?: {
    triggerTags?: AudioTriggerTag[];
    seamlessLoop?: boolean;
  };
}

export interface ParsedResourcePayloadResult {
  buffer: Buffer;
  mimeType: string;
  metaJson: WorkspaceResourceMeta;
  inlinePreviewText?: string;
}

export function parseAndValidateResourcePayload(
  input: ParseResourcePayloadInput
): ParsedResourcePayloadResult {
  if (!input.buffer || input.buffer.length === 0) {
    throw new Error('上传的资源文件内容为空');
  }
  if (input.buffer.length > MAX_WORKSPACE_RESOURCE_BYTES) {
    throw new Error('单个设计资源文件不能超过 25MB');
  }

  switch (input.kind) {
    case 'font': {
      const parsed = parseAndNormalizeFontBuffer(input.buffer, {
        fallbackName: input.name,
        fontFamilyOverride: input.fontFamily,
        fontWeightOverride: input.fontWeight,
        fontStyleOverride: input.fontStyle,
        autoCompressToWoff: input.autoCompressFontToWoff,
      });
      return {
        buffer: parsed.buffer,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
      };
    }

    case 'vector': {
      const rawText = input.buffer.toString('utf8');
      if (/<svg\b/i.test(rawText)) {
        const parsed = parseVectorSvgResource(rawText);
        const outBuf = Buffer.from(parsed.sanitizedSvg, 'utf8');
        return {
          buffer: outBuf,
          mimeType: 'image/svg+xml',
          metaJson: parsed.meta,
          ...(outBuf.length <= 24 * 1024 ? { inlinePreviewText: parsed.sanitizedSvg } : {}),
        };
      }
      // Also allow transparent PNG/WebP brand marks uploaded under vector/logo
      const raster = parseRasterImageDimensionsAndMeta(input.buffer);
      return {
        buffer: input.buffer,
        mimeType: raster.mimeType,
        metaJson: {
          kind: 'vector',
          viewBox: `0 0 ${raster.width} ${raster.height}`,
          width: raster.width,
          height: raster.height,
          usesCurrentColor: false,
          polarityHint: 'adaptive',
        },
      };
    }

    case 'icon-pack': {
      const parsed = parseIconPackResource(input.buffer.toString('utf8'), input.name);
      const outBuf = Buffer.from(parsed.normalizedPayload, 'utf8');
      return {
        buffer: outBuf,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
      };
    }

    case 'image': {
      const maybeSvg = input.buffer.subarray(0, 512).toString('utf8');
      if (/<svg\b/i.test(maybeSvg)) {
        const svgParsed = parseVectorSvgResource(input.buffer.toString('utf8'));
        const outBuf = Buffer.from(svgParsed.sanitizedSvg, 'utf8');
        const w = svgParsed.meta.width || 400;
        const h = svgParsed.meta.height || 300;
        const imgMeta: ImageResourceMeta = {
          kind: 'image',
          width: w,
          height: h,
          aspectRatio: formatAspectRatio(w, h),
          hasAlpha: true,
          ...(svgParsed.meta.dominantColors?.[0]
            ? { dominantColor: svgParsed.meta.dominantColors[0] }
            : {}),
        };
        return {
          buffer: outBuf,
          mimeType: 'image/svg+xml',
          metaJson: imgMeta,
          ...(outBuf.length <= 24 * 1024 ? { inlinePreviewText: svgParsed.sanitizedSvg } : {}),
        };
      }
      const raster = parseRasterImageDimensionsAndMeta(input.buffer);
      const imgMeta: ImageResourceMeta = {
        kind: 'image',
        width: raster.width,
        height: raster.height,
        aspectRatio: formatAspectRatio(raster.width, raster.height),
        hasAlpha: raster.hasAlpha,
        ...(raster.animatedFrames ? { animatedFrames: raster.animatedFrames } : {}),
      };
      return {
        buffer: input.buffer,
        mimeType: raster.mimeType,
        metaJson: imgMeta,
      };
    }

    case 'spritesheet': {
      const raster = parseRasterImageDimensionsAndMeta(input.buffer);
      const spriteMeta = inferSpritesheetMeta(raster, input.spriteConfig);
      return {
        buffer: input.buffer,
        mimeType: raster.mimeType,
        metaJson: spriteMeta,
      };
    }

    case 'component': {
      const parsed = parseComponentResource(input.buffer.toString('utf8'));
      const outBuf = Buffer.from(parsed.sanitizedHtml, 'utf8');
      return {
        buffer: outBuf,
        mimeType: 'text/html',
        metaJson: parsed.meta,
        ...(outBuf.length <= 32 * 1024 ? { inlinePreviewText: parsed.sanitizedHtml } : {}),
      };
    }

    case 'motion': {
      const parsed = parseMotionResource(input.buffer.toString('utf8'));
      const outBuf = Buffer.from(parsed.normalizedText, 'utf8');
      return {
        buffer: outBuf,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
        ...(outBuf.length <= 24 * 1024 ? { inlinePreviewText: parsed.normalizedText } : {}),
      };
    }

    case 'audio': {
      const parsed = parseAudioBufferMeta(input.buffer, {
        fallbackName: input.name,
        ...input.audioConfig,
      });
      return {
        buffer: input.buffer,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
      };
    }

    case 'video-loop': {
      const parsed = parseVideoLoopBufferMeta(input.buffer);
      return {
        buffer: input.buffer,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
      };
    }

    case 'dataset': {
      const parsed = parseDatasetResource(
        input.buffer.toString('utf8'),
        input.mimeTypeHint || input.name
      );
      const outBuf = Buffer.from(parsed.normalizedJson, 'utf8');
      return {
        buffer: outBuf,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
      };
    }

    case 'glossary': {
      const parsed = parseGlossaryResource(input.buffer.toString('utf8'));
      const outBuf = Buffer.from(parsed.normalizedText, 'utf8');
      return {
        buffer: outBuf,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
        ...(outBuf.length <= 16 * 1024 ? { inlinePreviewText: parsed.normalizedText } : {}),
      };
    }

    case 'stencil': {
      const parsed = parseStencilResource(input.buffer.toString('utf8'), input.name);
      const outBuf = Buffer.from(parsed.normalizedJson, 'utf8');
      return {
        buffer: outBuf,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
      };
    }

    case 'template': {
      const parsed = parseTemplateResource(input.buffer.toString('utf8'), input.name);
      const outBuf = Buffer.from(parsed.normalizedPayload, 'utf8');
      return {
        buffer: outBuf,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
      };
    }

    case 'skill': {
      const parsed = parseSkillResource(input.buffer.toString('utf8'));
      const outBuf = Buffer.from(parsed.normalizedText, 'utf8');
      return {
        buffer: outBuf,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
        ...(outBuf.length <= 16 * 1024 ? { inlinePreviewText: parsed.normalizedText } : {}),
      };
    }

    case 'checklist': {
      const parsed = parseChecklistResource(input.buffer.toString('utf8'));
      const outBuf = Buffer.from(parsed.normalizedText, 'utf8');
      return {
        buffer: outBuf,
        mimeType: parsed.mimeType,
        metaJson: parsed.meta,
        ...(outBuf.length <= 16 * 1024 ? { inlinePreviewText: parsed.normalizedText } : {}),
      };
    }
  }
}
