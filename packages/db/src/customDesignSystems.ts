import fs from 'node:fs/promises';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import type { DesignSystemCatalogItem } from '@hidesign/shared';
import { getPgDb } from './pgClient';
import * as schema from './schema';
import { resolveDataRoot } from './storage';

export interface StoredCustomDesignSystem {
  slug: string;
  workspaceId: string;
  manifest: DesignSystemCatalogItem;
  designMd: string;
  tokensCss: string;
  componentsHtml: string;
}

const CUSTOM_DS_ROOT = () => path.join(resolveDataRoot(), 'custom-design-systems');

let lastCustomDsUpdatedAt = 0;
function nextCustomDsUpdatedAt(): number {
  const now = Date.now();
  lastCustomDsUpdatedAt = now > lastCustomDsUpdatedAt ? now : lastCustomDsUpdatedAt + 1;
  return lastCustomDsUpdatedAt;
}

let customDsWriteChain: Promise<unknown> = Promise.resolve();
function withCustomDsLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = customDsWriteChain.then(fn, fn);
  customDsWriteChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function readLocalCustomDsOwnerWorkspace(dir: string): Promise<string | null> {
  try {
    await fs.access(path.join(dir, 'manifest.json'));
  } catch {
    return null;
  }
  const metaRaw = await fs.readFile(path.join(dir, 'meta.json'), 'utf8').catch(() => '');
  if (metaRaw) {
    try {
      const meta = JSON.parse(metaRaw) as { workspaceId?: string };
      if (typeof meta.workspaceId === 'string' && meta.workspaceId.trim()) {
        return meta.workspaceId.trim();
      }
    } catch {
      // fall through to default owner workspace
    }
  }
  return 'ws-demo';
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmpPath, filePath);
}

function resolveSafeDsDir(slug: string): string {
  const base = path.resolve(CUSTOM_DS_ROOT());
  const target = path.resolve(base, slug);
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new Error(`Unsafe custom design system slug: ${slug}`);
  }
  return target;
}

/**
 * Dual-backend persistence for Custom Brand Design Systems:
 * PostgreSQL `custom_design_systems` table when `DATABASE_URL` is configured,
 * atomic local folder store `.hidesign-data/custom-design-systems/<slug>` when unset.
 */
export async function listCustomDsRecords(workspaceId?: string): Promise<DesignSystemCatalogItem[]> {
  if (workspaceId === '__public__') {
    return [];
  }
  const pgDb = getPgDb();
  if (pgDb) {
    const rows = workspaceId
      ? await pgDb
          .select({ manifestJson: schema.customDesignSystems.manifestJson })
          .from(schema.customDesignSystems)
          .where(eq(schema.customDesignSystems.workspaceId, workspaceId))
          .orderBy(desc(schema.customDesignSystems.updatedAt))
      : await pgDb
          .select({ manifestJson: schema.customDesignSystems.manifestJson })
          .from(schema.customDesignSystems)
          .orderBy(desc(schema.customDesignSystems.updatedAt));
    return rows.map((r) => ({
      ...(r.manifestJson as DesignSystemCatalogItem),
      isCustom: true,
      hasComponentsHtml: true,
    }));
  }

  const root = CUSTOM_DS_ROOT();
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    const items: Array<{ item: DesignSystemCatalogItem; updatedAtMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        let ownerWs = 'ws-demo';
        let metaUpdatedAt: number | undefined;
        const metaRaw = await fs.readFile(path.join(root, entry.name, 'meta.json'), 'utf8').catch(() => '');
        if (metaRaw) {
          const meta = JSON.parse(metaRaw) as { workspaceId?: string; updatedAt?: number };
          if (typeof meta.workspaceId === 'string' && meta.workspaceId.trim()) {
            ownerWs = meta.workspaceId.trim();
          }
          if (typeof meta.updatedAt === 'number' && Number.isFinite(meta.updatedAt)) {
            metaUpdatedAt = meta.updatedAt;
          }
        }
        if (workspaceId && ownerWs !== workspaceId) continue;
        const manifestPath = path.join(root, entry.name, 'manifest.json');
        const [raw, stat] = await Promise.all([
          fs.readFile(manifestPath, 'utf8'),
          fs.stat(manifestPath),
        ]);
        const parsed = JSON.parse(raw) as DesignSystemCatalogItem;
        items.push({
          item: { ...parsed, isCustom: true, hasComponentsHtml: true },
          updatedAtMs: metaUpdatedAt ?? stat.mtimeMs,
        });
      } catch {
        // skip invalid directory
      }
    }
    items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return items.map((entry) => entry.item);
  } catch {
    return [];
  }
}

export async function getCustomDsRecord(
  slug: string,
  workspaceId?: string
): Promise<StoredCustomDesignSystem | null> {
  const wsFilter = workspaceId?.trim() || undefined;
  if (wsFilter === '__public__') {
    return null;
  }
  const pgDb = getPgDb();
  if (pgDb) {
    const [row] = wsFilter
      ? await pgDb
          .select()
          .from(schema.customDesignSystems)
          .where(
            and(
              eq(schema.customDesignSystems.slug, slug),
              eq(schema.customDesignSystems.workspaceId, wsFilter)
            )
          )
          .limit(1)
      : await pgDb
          .select()
          .from(schema.customDesignSystems)
          .where(eq(schema.customDesignSystems.slug, slug))
          .limit(1);
    if (!row) return null;
    const ownerWs = (row.workspaceId || 'ws-demo').trim() || 'ws-demo';
    if (wsFilter && ownerWs !== wsFilter) return null;
    return {
      slug: row.slug,
      workspaceId: ownerWs,
      manifest: row.manifestJson as DesignSystemCatalogItem,
      designMd: row.designMd,
      tokensCss: row.tokensCss,
      componentsHtml: row.componentsHtml,
    };
  }

  const dir = resolveSafeDsDir(slug);
  try {
    const manifestRaw = await fs.readFile(path.join(dir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as DesignSystemCatalogItem;
    const readSafe = async (f: string) => fs.readFile(path.join(dir, f), 'utf8').catch(() => '');
    const [designMd, tokensCss, componentsHtml, metaRaw] = await Promise.all([
      readSafe('DESIGN.md'),
      readSafe('tokens.css'),
      readSafe('components.html'),
      readSafe('meta.json'),
    ]);
    let ownerWs = 'ws-demo';
    if (metaRaw) {
      try {
        const meta = JSON.parse(metaRaw) as { workspaceId?: string };
        if (typeof meta.workspaceId === 'string' && meta.workspaceId.trim()) {
          ownerWs = meta.workspaceId.trim();
        }
      } catch {
        // fallback to default
      }
    }
    if (wsFilter && ownerWs !== wsFilter) {
      return null;
    }
    return {
      slug,
      workspaceId: ownerWs,
      manifest,
      designMd,
      tokensCss,
      componentsHtml,
    };
  } catch {
    return null;
  }
}

export async function upsertCustomDsRecord(record: StoredCustomDesignSystem): Promise<void> {
  const ws = (record.workspaceId || 'ws-demo').trim() || 'ws-demo';
  const pgDb = getPgDb();
  if (pgDb) {
    const saved = await pgDb
      .insert(schema.customDesignSystems)
      .values({
        slug: record.slug,
        workspaceId: ws,
        manifestJson: record.manifest,
        designMd: record.designMd,
        tokensCss: record.tokensCss,
        componentsHtml: record.componentsHtml,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: schema.customDesignSystems.slug,
        set: {
          manifestJson: record.manifest,
          designMd: record.designMd,
          tokensCss: record.tokensCss,
          componentsHtml: record.componentsHtml,
          updatedAt: new Date(),
        },
        where: eq(schema.customDesignSystems.workspaceId, ws),
      })
      .returning({ slug: schema.customDesignSystems.slug });
    if (saved.length === 0) {
      throw new Error('Forbidden: custom design system belongs to another workspace');
    }
    return;
  }

  return withCustomDsLock(async () => {
    const dir = resolveSafeDsDir(record.slug);
    const existingOwner = await readLocalCustomDsOwnerWorkspace(dir);
    if (existingOwner && existingOwner !== ws) {
      throw new Error('Forbidden: custom design system belongs to another workspace');
    }
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const updatedAt = nextCustomDsUpdatedAt();
    await Promise.all([
      writeFileAtomic(path.join(dir, 'manifest.json'), JSON.stringify(record.manifest, null, 2)),
      writeFileAtomic(
        path.join(dir, 'meta.json'),
        JSON.stringify({ workspaceId: ws, updatedAt }, null, 2)
      ),
      writeFileAtomic(path.join(dir, 'DESIGN.md'), record.designMd),
      writeFileAtomic(path.join(dir, 'tokens.css'), record.tokensCss),
      writeFileAtomic(path.join(dir, 'components.html'), record.componentsHtml),
    ]);
  });
}

export async function deleteCustomDsRecord(
  slug: string,
  workspaceId?: string
): Promise<boolean> {
  const ws = workspaceId?.trim() || undefined;
  const pgDb = getPgDb();
  if (pgDb) {
    if (ws) {
      const [existing] = await pgDb
        .select({ workspaceId: schema.customDesignSystems.workspaceId })
        .from(schema.customDesignSystems)
        .where(eq(schema.customDesignSystems.slug, slug))
        .limit(1);
      if (!existing) return false;
      if (existing.workspaceId && existing.workspaceId !== ws) {
        throw new Error('Forbidden: custom design system belongs to another workspace');
      }
      const deleted = await pgDb
        .delete(schema.customDesignSystems)
        .where(
          and(
            eq(schema.customDesignSystems.slug, slug),
            eq(schema.customDesignSystems.workspaceId, ws)
          )
        )
        .returning({ slug: schema.customDesignSystems.slug });
      return deleted.length > 0;
    }
    const deleted = await pgDb
      .delete(schema.customDesignSystems)
      .where(eq(schema.customDesignSystems.slug, slug))
      .returning({ slug: schema.customDesignSystems.slug });
    return deleted.length > 0;
  }

  return withCustomDsLock(async () => {
    const dir = resolveSafeDsDir(slug);
    const existingOwner = await readLocalCustomDsOwnerWorkspace(dir);
    if (!existingOwner) return false;
    if (ws && existingOwner !== ws) {
      throw new Error('Forbidden: custom design system belongs to another workspace');
    }
    await fs.rm(dir, { recursive: true, force: true });
    return true;
  });
}

export async function deleteCustomDsByWorkspace(workspaceId: string): Promise<number> {
  const ws = (workspaceId || '').trim();
  if (!ws) return 0;
  const pgDb = getPgDb();
  if (pgDb) {
    const deleted = await pgDb
      .delete(schema.customDesignSystems)
      .where(eq(schema.customDesignSystems.workspaceId, ws))
      .returning({ slug: schema.customDesignSystems.slug });
    return deleted.length;
  }

  const root = CUSTOM_DS_ROOT();
  let removed = 0;
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let ownerWs = 'ws-demo';
      const metaRaw = await fs.readFile(path.join(root, entry.name, 'meta.json'), 'utf8').catch(() => '');
      if (metaRaw) {
        try {
          const meta = JSON.parse(metaRaw) as { workspaceId?: string };
          if (typeof meta.workspaceId === 'string' && meta.workspaceId.trim()) {
            ownerWs = meta.workspaceId.trim();
          }
        } catch {
          // keep default ownerWs
        }
      }
      if (ownerWs === ws) {
        await fs.rm(path.join(root, entry.name), { recursive: true, force: true });
        removed += 1;
      }
    }
  } catch {
    return 0;
  }
  return removed;
}
