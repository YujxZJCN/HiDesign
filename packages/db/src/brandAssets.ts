import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import type {
  WorkspaceBrandAssetKind,
  WorkspaceBrandAssetRecord,
} from '@hidesign/shared';
import { getPgDb } from './pgClient';
import * as schema from './schema';
import { resolveDataRoot } from './storage';

const DEFAULT_WORKSPACE_ID = 'ws-demo';
export const MAX_BRAND_ASSET_BYTES = 2 * 1024 * 1024; // 2 MB raw binary limit per brand asset
export const MAX_BRAND_ASSETS_PER_WORKSPACE = 60;

function getMaxBrandAssetsPerWorkspace(): number {
  const raw = Number(process.env.HIDESIGN_MAX_BRAND_ASSETS_PER_WORKSPACE);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : MAX_BRAND_ASSETS_PER_WORKSPACE;
}

const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
]);

const ALLOWED_FONT_MIMES = new Set([
  'font/woff2',
  'application/font-woff2',
  'application/x-font-woff2',
  'font/woff',
  'application/font-woff',
  'application/x-font-woff',
  'font/ttf',
  'font/sfnt',
  'application/x-font-ttf',
  'application/x-font-truetype',
  'font/otf',
  'application/x-font-opentype',
  'application/vnd.ms-opentype',
  'application/octet-stream',
]);

interface BrandAssetLocalStore {
  assets: WorkspaceBrandAssetRecord[];
}

const BRAND_ASSETS_FILE = () => path.join(resolveDataRoot(), 'brand-assets.json');

let brandAssetsLockChain: Promise<unknown> = Promise.resolve();
function withBrandAssetsLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = brandAssetsLockChain.then(fn, fn);
  brandAssetsLockChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function readLocalBrandAssetsStore(): Promise<BrandAssetLocalStore> {
  const filePath = BRAND_ASSETS_FILE();
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<BrandAssetLocalStore>;
    if (Array.isArray(parsed.assets)) {
      return { assets: parsed.assets };
    }
  } catch {
    // file absent or empty
  }
  return { assets: [] };
}

async function writeLocalBrandAssetsStore(store: BrandAssetLocalStore): Promise<void> {
  const dir = resolveDataRoot();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const filePath = BRAND_ASSETS_FILE();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.rename(tmpPath, filePath);
}

function decodeHtmlEntitiesForUriCheck(rawVal: string): string {
  return rawVal
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) =>
      String.fromCodePoint(Math.min(0x10ffff, parseInt(hex, 16) || 0))
    )
    .replace(/&#([0-9]+);?/g, (_m, dec: string) =>
      String.fromCodePoint(Math.min(0x10ffff, parseInt(dec, 10) || 0))
    )
    .replace(/[\0-\x20]+/g, '')
    .toLowerCase();
}

/**
 * Strictly sanitizes uploaded SVG markup so brand logos / illustrations can never carry
 * `<script>`, `<foreignObject>`, inline `on*` event handlers (including zero-whitespace boundaries),
 * entity-encoded `javascript:` / `data:text/html` URIs, or external network beacons.
 */
export function sanitizeBrandSvgMarkup(rawSvg: string): string {
  let clean = String(rawSvg || '')
    .replace(/^\uFEFF/, '')
    .trim();
  if (!/<svg\b/i.test(clean)) {
    throw new Error('上传的 SVG 文件缺少有效的 <svg> 根节点');
  }
  clean = clean
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<\/?script\b[^>]*\/?>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, '')
    .replace(/<\/?foreignObject\b[^>]*\/?>/gi, '')
    .replace(/<iframe\b[\s\S]*?<\/iframe\s*>/gi, '')
    .replace(/<\/?iframe\b[^>]*\/?>/gi, '')
    .replace(/<object\b[\s\S]*?<\/object\s*>/gi, '')
    .replace(/<\/?object\b[^>]*\/?>/gi, '')
    .replace(/<embed\b[^>]*\/?>/gi, '')
    .replace(
      /(\s+|\/|["'])on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|(?:[^\s/>]|\/(?!\s*>))+)/gi,
      (_m, lead: string) => (lead === '"' || lead === "'" ? lead : ' ')
    )
    .replace(
      /(\s+|\/|["'])((?:xlink:)?href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|((?:[^\s/>]|\/(?!\s*>))+))/gi,
      (fullAttr, lead: string, _name: string, dq?: string, sq?: string, uq?: string) => {
        const decoded = decodeHtmlEntitiesForUriCheck(dq ?? sq ?? uq ?? '');
        if (
          decoded.startsWith('javascript:') ||
          decoded.startsWith('vbscript:') ||
          decoded.startsWith('data:text/html') ||
          decoded.startsWith('http:') ||
          decoded.startsWith('https:') ||
          decoded.startsWith('//')
        ) {
          return lead === '"' || lead === "'" ? lead : ' ';
        }
        return fullAttr;
      }
    );
  return clean;
}

function parseAndValidateBrandDataUrl(
  kind: WorkspaceBrandAssetKind,
  rawDataUrl: string
): { normalizedDataUrl: string; mimeType: string; byteSize: number } {
  const trimmed = (rawDataUrl || '').trim();
  const match = /^data:([a-zA-Z0-9.+/-]+)(;charset=[a-zA-Z0-9_-]+)?(;base64)?,([\s\S]+)$/.exec(
    trimmed
  );
  if (!match) {
    throw new Error('品牌资产必须为有效的 Base64 Data URL 格式');
  }
  const rawMime = match[1].toLowerCase();
  const isBase64 = Boolean(match[3]);
  const payload = match[4];

  let decoded: Buffer;
  if (isBase64) {
    decoded = Buffer.from(payload.replace(/\s+/g, ''), 'base64');
  } else {
    try {
      decoded = Buffer.from(decodeURIComponent(payload), 'utf8');
    } catch {
      decoded = Buffer.from(payload, 'utf8');
    }
  }

  if (decoded.length === 0) {
    throw new Error('上传的品牌资产文件内容为空');
  }
  if (decoded.length > MAX_BRAND_ASSET_BYTES) {
    throw new Error('单个品牌资产文件不能超过 2MB');
  }

  if (kind === 'font') {
    if (!ALLOWED_FONT_MIMES.has(rawMime)) {
      throw new Error('自定义品牌字体仅支持 .woff2 / .woff / .ttf / .otf 格式');
    }
    if (decoded.length < 16) {
      throw new Error('无效的字体文件（需包含有效的 wOF2 / wOFF / TTF / OTTO 文件头签名）');
    }
    const b0 = decoded[0];
    const b1 = decoded[1];
    const b2 = decoded[2];
    const b3 = decoded[3];
    let detectedMime: string | null = null;
    if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x32) {
      // 'wOF2'
      detectedMime = 'font/woff2';
    } else if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x46) {
      // 'wOFF'
      detectedMime = 'font/woff';
    } else if (
      (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) ||
      (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65)
    ) {
      // TrueType 0x00010000 or 'true'
      detectedMime = 'font/ttf';
    } else if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) {
      // OpenType CFF 'OTTO'
      detectedMime = 'font/otf';
    }
    if (!detectedMime) {
      throw new Error('无效的字体文件（需包含有效的 wOF2 / wOFF / TTF / OTTO 文件头签名）');
    }
    const normalizedDataUrl = `data:${detectedMime};base64,${decoded.toString('base64')}`;
    return {
      normalizedDataUrl,
      mimeType: detectedMime,
      byteSize: decoded.length,
    };
  }

  if (!ALLOWED_IMAGE_MIMES.has(rawMime)) {
    throw new Error('品牌图片与 Logo 仅支持 PNG、JPG、WebP、GIF 或 SVG 格式');
  }

  if (rawMime === 'image/svg+xml') {
    const svgText = decoded.toString('utf8');
    const sanitizedSvg = sanitizeBrandSvgMarkup(svgText);
    const sanitizedBuf = Buffer.from(sanitizedSvg, 'utf8');
    return {
      normalizedDataUrl: `data:image/svg+xml;base64,${sanitizedBuf.toString('base64')}`,
      mimeType: 'image/svg+xml',
      byteSize: sanitizedBuf.length,
    };
  }

  return {
    normalizedDataUrl: `data:${rawMime};base64,${decoded.toString('base64')}`,
    mimeType: rawMime,
    byteSize: decoded.length,
  };
}

function toSlugBase(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/\.[a-z0-9]{2,6}$/i, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 36) || 'asset'
  );
}

function mapPgRowToBrandAsset(
  row: typeof schema.workspaceBrandAssets.$inferSelect
): WorkspaceBrandAssetRecord {
  const kind: WorkspaceBrandAssetKind =
    row.kind === 'logo' || row.kind === 'font' ? row.kind : 'image';
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    kind,
    name: row.name,
    slug: row.slug,
    mimeType: row.mimeType,
    byteSize: Number(row.byteSize || 0),
    ...(row.fontFamily ? { fontFamily: row.fontFamily } : {}),
    ...(row.fontWeight ? { fontWeight: row.fontWeight } : {}),
    ...(row.fontStyle ? { fontStyle: row.fontStyle } : {}),
    dataUrl: row.dataUrl,
    ...(row.createdByUserId ? { createdByUserId: row.createdByUserId } : {}),
    ...(row.createdByName ? { createdByName: row.createdByName } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listWorkspaceBrandAssets(
  workspaceId?: string
): Promise<WorkspaceBrandAssetRecord[]> {
  if (workspaceId === '__public__') return [];
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;

  const pgDb = getPgDb();
  if (pgDb) {
    const rows = await pgDb
      .select()
      .from(schema.workspaceBrandAssets)
      .where(eq(schema.workspaceBrandAssets.workspaceId, ws))
      .orderBy(desc(schema.workspaceBrandAssets.createdAt));
    return rows.map(mapPgRowToBrandAsset);
  }

  const store = await readLocalBrandAssetsStore();
  return store.assets
    .filter((a) => (a.workspaceId || DEFAULT_WORKSPACE_ID) === ws)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

export interface CreateWorkspaceBrandAssetInput {
  workspaceId?: string;
  kind: WorkspaceBrandAssetKind;
  name: string;
  dataUrl: string;
  fontFamily?: string;
  fontWeight?: string;
  fontStyle?: string;
  createdByUserId?: string;
  createdByName?: string;
}

export async function createWorkspaceBrandAsset(
  input: CreateWorkspaceBrandAssetInput
): Promise<WorkspaceBrandAssetRecord> {
  const ws = (input.workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;
  const kind: WorkspaceBrandAssetKind =
    input.kind === 'logo' || input.kind === 'font' ? input.kind : 'image';
  const cleanName =
    String(input.name || '')
      .replace(/[\0-\x1f\x7f]+/g, ' ')
      .trim()
      .slice(0, 80) || (kind === 'font' ? 'Brand Font' : kind === 'logo' ? 'Brand Logo' : 'Brand Image');

  const { normalizedDataUrl, mimeType, byteSize } = parseAndValidateBrandDataUrl(
    kind,
    input.dataUrl
  );

  const fontFamily =
    kind === 'font'
      ? (String(input.fontFamily || cleanName.replace(/\.(?:woff2?|ttf|otf)$/i, ''))
          .replace(/["'\\;\r\n{}]/g, '')
          .trim()
          .slice(0, 64) || 'Brand Sans')
      : undefined;
  const fontWeight =
    kind === 'font'
      ? (String(input.fontWeight || '400').replace(/[^0-9\s-]/g, '').trim().slice(0, 16) || '400')
      : undefined;
  const fontStyle =
    kind === 'font' ? (input.fontStyle === 'italic' ? 'italic' : 'normal') : undefined;

  const id = `ba-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const slug = `${toSlugBase(cleanName)}-${crypto.randomBytes(2).toString('hex')}`;
  const now = new Date();
  const nowIso = now.toISOString();

  const record: WorkspaceBrandAssetRecord = {
    id,
    workspaceId: ws,
    kind,
    name: cleanName,
    slug,
    mimeType,
    byteSize,
    ...(fontFamily ? { fontFamily } : {}),
    ...(fontWeight ? { fontWeight } : {}),
    ...(fontStyle ? { fontStyle } : {}),
    dataUrl: normalizedDataUrl,
    ...(input.createdByUserId ? { createdByUserId: input.createdByUserId } : {}),
    ...(input.createdByName ? { createdByName: input.createdByName } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const pgDb = getPgDb();
  if (pgDb) {
    const existing = await pgDb
      .select({ id: schema.workspaceBrandAssets.id })
      .from(schema.workspaceBrandAssets)
      .where(eq(schema.workspaceBrandAssets.workspaceId, ws));
    const maxAssets = getMaxBrandAssetsPerWorkspace();
    if (existing.length >= maxAssets) {
      throw new Error(`每个工作空间最多保存 ${maxAssets} 项品牌资产`);
    }
    await pgDb.insert(schema.workspaceBrandAssets).values({
      id: record.id,
      workspaceId: record.workspaceId,
      kind: record.kind,
      name: record.name,
      slug: record.slug,
      mimeType: record.mimeType,
      byteSize: record.byteSize,
      fontFamily: record.fontFamily ?? null,
      fontWeight: record.fontWeight ?? null,
      fontStyle: record.fontStyle ?? null,
      dataUrl: record.dataUrl,
      createdByUserId: record.createdByUserId ?? null,
      createdByName: record.createdByName ?? null,
      createdAt: now,
      updatedAt: now,
    });
    return record;
  }

  await withBrandAssetsLock(async () => {
    const store = await readLocalBrandAssetsStore();
    const wsCount = store.assets.filter(
      (a) => (a.workspaceId || DEFAULT_WORKSPACE_ID) === ws
    ).length;
    const maxAssets = getMaxBrandAssetsPerWorkspace();
    if (wsCount >= maxAssets) {
      throw new Error(`每个工作空间最多保存 ${maxAssets} 项品牌资产`);
    }
    store.assets.unshift(record);
    await writeLocalBrandAssetsStore(store);
  });

  return record;
}

export async function deleteWorkspaceBrandAsset(
  assetId: string,
  workspaceId?: string
): Promise<boolean> {
  const id = (assetId || '').trim();
  if (!id) return false;
  const ws = (workspaceId || '').trim() || DEFAULT_WORKSPACE_ID;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.workspaceBrandAssets)
      .where(
        and(
          eq(schema.workspaceBrandAssets.id, id),
          eq(schema.workspaceBrandAssets.workspaceId, ws)
        )
      )
      .returning({ id: schema.workspaceBrandAssets.id });
    return deleted.length > 0;
  }

  return withBrandAssetsLock(async () => {
    const store = await readLocalBrandAssetsStore();
    const before = store.assets.length;
    store.assets = store.assets.filter(
      (a) => !(a.id === id && (a.workspaceId || DEFAULT_WORKSPACE_ID) === ws)
    );
    if (store.assets.length === before) return false;
    await writeLocalBrandAssetsStore(store);
    return true;
  });
}

export async function deleteBrandAssetsByWorkspace(workspaceId: string): Promise<number> {
  const ws = (workspaceId || '').trim();
  if (!ws) return 0;

  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.workspaceBrandAssets)
      .where(eq(schema.workspaceBrandAssets.workspaceId, ws))
      .returning({ id: schema.workspaceBrandAssets.id });
    return deleted.length;
  }

  return withBrandAssetsLock(async () => {
    const store = await readLocalBrandAssetsStore();
    const before = store.assets.length;
    store.assets = store.assets.filter((a) => (a.workspaceId || DEFAULT_WORKSPACE_ID) !== ws);
    const removed = before - store.assets.length;
    if (removed > 0) {
      await writeLocalBrandAssetsStore(store);
    }
    return removed;
  });
}
