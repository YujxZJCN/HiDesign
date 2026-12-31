import crypto from 'node:crypto';
import { getCasBlobBuffer, listWorkspaceBrandKits, listWorkspaceResources } from '@hidesign/db';
import {
  buildIconPackSymbolUri,
  buildResourcesFontFaceCss,
  computeProjectResourceClosure,
  getResourceKindLabel,
  getResourceLicenseLabel,
  inferResourceFileExtension,
  resolveWorkspaceResourceByUri,
  type DesignSystemLinkedResources,
  type ProjectRecord,
  type UiLocale,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import type { PreInlinedResourceEntry } from '@hidesign/open-design-kit/preview-runtime';

export interface ResolvedProjectResourceClosure {
  closureResources: WorkspaceResourceRecord[];
  closureFonts: WorkspaceResourceRecord[];
  referencedUris: string[];
  effectiveLock: Record<string, string>;
  brandKits: WorkspaceBrandKitRecord[];
  blobsBySha: Map<string, { buffer: Buffer; mimeType: string }>;
}

/**
 * Loads and resolves the **Minimal Reference Closure** of binary/text CAS blobs for a project
 * (or a pinned historical version snapshot via `versionResourceLock`), guaranteeing zero cross-project
 * font or asset leakage across multi-client workspaces.
 */
export async function loadResolvedProjectResourceClosure(
  project: ProjectRecord,
  opts?: {
    tokensCss?: string;
    designSystemLinkedResources?: DesignSystemLinkedResources;
    versionResourceLock?: Record<string, string>;
    overrideFiles?: Record<string, string>;
  }
): Promise<ResolvedProjectResourceClosure> {
  const [allResources, brandKits] = await Promise.all([
    listWorkspaceResources({
      workspaceId: project.workspaceId,
      projectId: project.id,
    }).catch(() => []),
    listWorkspaceBrandKits(project.workspaceId).catch(() => []),
  ]);

  const targetProject = opts?.overrideFiles
    ? { ...project, files: opts.overrideFiles }
    : project;

  const closure = computeProjectResourceClosure(targetProject, allResources, {
    tokensCss: opts?.tokensCss,
    designSystemLinkedResources: opts?.designSystemLinkedResources,
    brandKits,
    versionResourceLock: opts?.versionResourceLock,
  });

  const neededShas = new Set<string>();
  for (const res of closure.resources) {
    const lockedSha = closure.effectiveLock[res.uri] || res.sha256;
    neededShas.add(lockedSha);
    const histHit =
      lockedSha !== res.sha256
        ? (res.history || []).find((h) => h.sha256 === lockedSha)
        : undefined;
    const darkSha = histHit ? histHit.darkVariantSha256 : res.darkVariantSha256;
    if (darkSha) neededShas.add(darkSha);
  }

  const blobsBySha = new Map<string, { buffer: Buffer; mimeType: string }>();
  await Promise.all(
    Array.from(neededShas).map(async (sha) => {
      const hit = await getCasBlobBuffer(sha);
      if (hit) {
        blobsBySha.set(sha, { buffer: hit.buffer, mimeType: hit.mimeType });
      }
    })
  );

  return {
    closureResources: closure.resources,
    closureFonts: closure.fonts,
    referencedUris: closure.referencedUris,
    effectiveLock: closure.effectiveLock,
    brandKits,
    blobsBySha,
  };
}

/**
 * Builds self-contained inline `@font-face` CSS + `resourceInlineMap` ONLY for the project's
 * minimal reference closure (used by `single-html`, `interactive-bundle`, `spec-html`, and `spec-pdf`).
 */
export function buildInlineExportResourceBundle(
  resolved: ResolvedProjectResourceClosure
): {
  closureFontFaceCss: string;
  resourceInlineMap: Record<string, PreInlinedResourceEntry>;
} {
  const closureFontFaceCss = buildResourcesFontFaceCss(resolved.closureFonts, (font) => {
    const sha = resolved.effectiveLock[font.uri] || font.sha256;
    const blob = resolved.blobsBySha.get(sha);
    if (!blob) return null;
    return `data:${blob.mimeType};base64,${blob.buffer.toString('base64')}`;
  });

  const resourceInlineMap: Record<string, PreInlinedResourceEntry> = {};

  for (const res of resolved.closureResources) {
    if (res.kind === 'font') continue;

    if (res.kind === 'icon-pack' && res.metaJson.kind === 'icon-pack' && res.metaJson.icons) {
      for (const [iconName, svg] of Object.entries(res.metaJson.icons)) {
        const iconUri = buildIconPackSymbolUri(res.slug, iconName);
        resourceInlineMap[iconUri] = {
          uri: iconUri,
          mimeType: 'image/svg+xml',
          dataUrl: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`,
          text: svg,
        };
      }
      continue;
    }

    const sha = resolved.effectiveLock[res.uri] || res.sha256;
    const histHit =
      sha !== res.sha256 ? (res.history || []).find((h) => h.sha256 === sha) : undefined;
    const darkSha = histHit ? histHit.darkVariantSha256 : res.darkVariantSha256;
    const blob = resolved.blobsBySha.get(sha);
    const darkBlob = darkSha ? resolved.blobsBySha.get(darkSha) : undefined;

    if (!blob) continue;
    const isText = /^(?:application\/json|text\/|image\/svg\+xml)/i.test(blob.mimeType);

    resourceInlineMap[res.uri] = {
      uri: res.uri,
      mimeType: blob.mimeType,
      dataUrl: `data:${blob.mimeType};base64,${blob.buffer.toString('base64')}`,
      ...(isText ? { text: blob.buffer.toString('utf8') } : {}),
      ...(darkBlob
        ? {
            darkDataUrl: `data:${darkBlob.mimeType};base64,${darkBlob.buffer.toString('base64')}`,
            darkMimeType: darkBlob.mimeType,
          }
        : {}),
      ...(res.posterDataUrl ? { posterDataUrl: res.posterDataUrl } : {}),
      meta: res.metaJson as unknown as Record<string, unknown>,
    };
  }

  // Also map any `brand-asset://` or `res://icon/...` aliases present in `referencedUris`
  for (const uri of resolved.referencedUris) {
    if (resourceInlineMap[uri]) continue;
    const match = resolveWorkspaceResourceByUri(uri, resolved.closureResources);
    if (!match) continue;
    if (match.iconSvg) {
      resourceInlineMap[uri] = {
        uri,
        mimeType: 'image/svg+xml',
        dataUrl: `data:image/svg+xml;base64,${Buffer.from(match.iconSvg, 'utf8').toString('base64')}`,
        text: match.iconSvg,
      };
    } else if (resourceInlineMap[match.resource.uri]) {
      resourceInlineMap[uri] = {
        ...resourceInlineMap[match.resource.uri]!,
        uri,
      };
    }
  }

  return {
    closureFontFaceCss,
    resourceInlineMap,
  };
}

export interface EngineeringAssetExportPlan {
  /** Clean `@font-face` rules pointing to `/assets/fonts/<slug>.<ext>` (zero Base64 in `.css`/`.tsx`/`.vue`!) */
  engineeringFontFaceCss: string;
  /** Rewritten `project.files` where every `res://...` URI is replaced by `/assets/...` */
  rewrittenFiles: Record<string, string>;
  /** Binary & JSON file entries (`public/assets/fonts/*`, `public/assets/media/*`, `public/assets/data/*`, `src/data/*`) */
  assetZipEntries: Array<{ name: string; content: string | Uint8Array }>;
}

/**
 * Compiles a project's Minimal Reference Closure into clean production engineering directories:
 * - `public/assets/fonts/<slug>.<ext>`
 * - `public/assets/media/<slug>.<ext>` (and `public/assets/icons/<pack>/<icon>.svg`)
 * - `public/assets/data/<slug>.json` + `src/data/<slug>.json`
 * and rewrites `res://...` in HTML/CSS/JS to `/assets/...` before TSX/Vue compilation.
 */
export function buildEngineeringAssetExportPlan(
  files: Record<string, string>,
  resolved: ResolvedProjectResourceClosure
): EngineeringAssetExportPlan {
  const assetZipEntries: Array<{ name: string; content: string | Uint8Array }> = [];
  const uriToPublicPath = new Map<string, string>();

  const engineeringFontFaceCss = buildResourcesFontFaceCss(resolved.closureFonts, (font) => {
    const sha = resolved.effectiveLock[font.uri] || font.sha256;
    const blob = resolved.blobsBySha.get(sha);
    if (!blob) return null;
    const ext = inferResourceFileExtension(blob.mimeType, 'font');
    const relPath = `/assets/fonts/${font.slug}${ext}`;
    assetZipEntries.push({
      name: `public${relPath}`,
      content: new Uint8Array(blob.buffer),
    });
    uriToPublicPath.set(font.uri, relPath);
    return relPath;
  });

  for (const res of resolved.closureResources) {
    if (res.kind === 'font') continue;

    if (res.kind === 'icon-pack' && res.metaJson.kind === 'icon-pack' && res.metaJson.icons) {
      for (const [iconName, svg] of Object.entries(res.metaJson.icons)) {
        const iconUri = buildIconPackSymbolUri(res.slug, iconName);
        if (
          resolved.referencedUris.includes(iconUri) ||
          resolved.referencedUris.includes(res.uri)
        ) {
          const relPath = `/assets/icons/${res.slug}/${iconName}.svg`;
          assetZipEntries.push({
            name: `public${relPath}`,
            content: svg,
          });
          uriToPublicPath.set(iconUri, relPath);
        }
      }
      continue;
    }

    const sha = resolved.effectiveLock[res.uri] || res.sha256;
    const blob = resolved.blobsBySha.get(sha);
    if (!blob) continue;

    if (res.kind === 'dataset') {
      const jsonText = blob.buffer.toString('utf8');
      const relPath = `/assets/data/${res.slug}.json`;
      assetZipEntries.push(
        { name: `public${relPath}`, content: jsonText },
        { name: `src/data/${res.slug}.json`, content: jsonText }
      );
      uriToPublicPath.set(res.uri, relPath);
      continue;
    }

    const ext = inferResourceFileExtension(blob.mimeType, res.kind);
    const relPath = `/assets/media/${res.slug}${ext}`;
    assetZipEntries.push({
      name: `public${relPath}`,
      content: new Uint8Array(blob.buffer),
    });
    uriToPublicPath.set(res.uri, relPath);

    const histHit =
      sha !== res.sha256 ? (res.history || []).find((h) => h.sha256 === sha) : undefined;
    const darkSha = histHit ? histHit.darkVariantSha256 : res.darkVariantSha256;
    const darkBlob = darkSha ? resolved.blobsBySha.get(darkSha) : undefined;
    if (darkBlob) {
      const darkExt = inferResourceFileExtension(darkBlob.mimeType, res.kind);
      assetZipEntries.push({
        name: `public/assets/media/${res.slug}-dark${darkExt}`,
        content: new Uint8Array(darkBlob.buffer),
      });
    }
  }

  // Rewrite `res://...` across all screen HTML files (sorted longest URI first to prevent prefix collisions)
  const replacements = Array.from(uriToPublicPath.entries()).sort(
    (a, b) => b[0].length - a[0].length
  );
  const rewrittenFiles: Record<string, string> = {};
  for (const [fp, rawHtml] of Object.entries(files)) {
    let out = rawHtml;
    for (const [uri, pubPath] of replacements) {
      if (out.includes(uri)) {
        out = out.split(uri).join(pubPath);
      }
    }
    rewrittenFiles[fp] = out;
  }

  return {
    engineeringFontFaceCss,
    rewrittenFiles,
    assetZipEntries,
  };
}

export function prefixEngineeringAssetZipEntries(
  entries: ReadonlyArray<{ name: string; content: string | Uint8Array }>,
  rootPrefix: string
): Array<{ name: string; content: string | Uint8Array }> {
  const cleanPrefix = rootPrefix.replace(/^\/+|\/+$/g, '');
  if (!cleanPrefix) return [...entries];
  return entries.map((e) => ({
    name: `${cleanPrefix}/${e.name.replace(/^\/+/, '')}`,
    content: e.content,
  }));
}

function summarizeResourceTechSpecs(res: WorkspaceResourceRecord, locale: UiLocale): string {
  const en = locale === 'en';
  const m = res.metaJson;
  switch (m.kind) {
    case 'font':
      return `${m.fontFamily} · ${m.fontWeight}${m.cjkCharCount > 0 ? (en ? ` · ${m.cjkCharCount} CJK` : ` · 覆盖 ${m.cjkCharCount} 汉字`) : ''}`;
    case 'vector':
      return `viewBox ${m.viewBox}${res.darkVariantSha256 ? (en ? ' · Light/Dark Paired' : ' · 亮/暗双版配对') : ''}`;
    case 'icon-pack':
      return en ? `${m.iconCount} SVG icons` : `${m.iconCount} 枚 SVG 图标`;
    case 'image':
      return `${m.width}×${m.height} (${m.aspectRatio})`;
    case 'spritesheet':
      return `${m.frameWidth}×${m.frameHeight} · ${m.frameCount}f @ ${m.fps}fps`;
    case 'audio':
      return `${m.durationSec}s · ${m.triggerTags.join('/')}`;
    case 'video-loop':
      return `${m.width}×${m.height} · ${m.durationSec}s`;
    case 'dataset':
      return en
        ? `${m.rowCount} rows · ${m.columns.length} fields`
        : `${m.rowCount} 条记录 · ${m.columns.length} 字段`;
    case 'component':
      return en
        ? `${m.consumedTokens.length} tokens${m.hasScript ? ' · Interactive JS' : ''}`
        : `${m.consumedTokens.length} 个规范变量${m.hasScript ? ' · 含交互脚本' : ''}`;
    case 'motion':
      return `${m.motionFormat.toUpperCase()} · ${m.width}×${m.height} · ${m.durationSec}s`;
    default:
      return `${Math.max(1, Math.round(res.byteSize / 1024))} KB`;
  }
}

export function buildAssetBomMarkdownSection(
  closureResources: readonly WorkspaceResourceRecord[],
  effectiveLock: Record<string, string>,
  locale: UiLocale = 'zh'
): string {
  if (closureResources.length === 0) return '';
  const en = locale === 'en';
  const lines: string[] = [
    '',
    en
      ? '## Project Design Assets & License BOM'
      : '## 项目设计资源与授权清单（Asset BOM）',
    '',
    en
      ? '| Asset Name | Category | Canonical URI | Technical Specs | Version SHA | Commercial License |'
      : '| 资源名称 | 资源类别 | 引用路径 (URI) | 技术规格 | 版本指纹 | 商用授权状态 |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const res of closureResources) {
    const sha = (effectiveLock[res.uri] || res.sha256).slice(0, 10);
    const licLabel = getResourceLicenseLabel(res.licenseType, locale);
    const licCell =
      res.licenseType === 'internal-demo'
        ? `⚠ ${licLabel}`
        : licLabel;
    lines.push(
      `| ${res.name.replace(/\|/g, '\\|')} | ${getResourceKindLabel(res.kind, locale)} | \`${res.uri}\` | ${summarizeResourceTechSpecs(res, locale).replace(/\|/g, '\\|')} | \`${sha}\` | ${licCell} |`
    );
  }
  return lines.join('\n');
}

export function buildAssetBomHtmlSection(
  closureResources: readonly WorkspaceResourceRecord[],
  effectiveLock: Record<string, string>,
  locale: UiLocale = 'zh'
): { html: string; fallbackLines: string[]; title: string } {
  const en = locale === 'en';
  const title = en
    ? 'Project Design Assets & License BOM'
    : '项目设计资源与授权清单（Asset BOM）';
  if (closureResources.length === 0) {
    return { html: '', fallbackLines: [], title };
  }

  const esc = (s: string) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const rowsHtml: string[] = [];
  const fallbackLines: string[] = [];

  for (const res of closureResources) {
    const sha = (effectiveLock[res.uri] || res.sha256).slice(0, 10);
    const kindLabel = getResourceKindLabel(res.kind, locale);
    const specs = summarizeResourceTechSpecs(res, locale);
    const licLabel = getResourceLicenseLabel(res.licenseType, locale);
    const isDemoOnly = res.licenseType === 'internal-demo';
    fallbackLines.push(
      `${res.name} [${kindLabel}] ${res.uri} (${specs}) sha:${sha} - ${licLabel}`
    );
    rowsHtml.push(`
      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;font-weight:500;">${esc(res.name)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${esc(kindLabel)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;font-family:monospace;font-size:11.5px;">${esc(res.uri)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${esc(specs)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;font-family:monospace;font-size:11.5px;">${esc(sha)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #e6e4de;${isDemoOnly ? 'color:#b45309;font-weight:600;' : ''}">${isDemoOnly ? '⚠ ' : ''}${esc(licLabel)}</td>
      </tr>`);
  }

  const html = `
    <section id="spec-asset-bom" style="margin-top:32px;page-break-inside:avoid;">
      <h2 style="font-size:18px;font-weight:600;margin:0 0 12px 0;color:#181715;">${esc(title)}</h2>
      <table style="width:100%;border-collapse:collapse;font-size:12.5px;background:#ffffff;border:1px solid #e6e4de;border-radius:8px;overflow:hidden;">
        <thead>
          <tr style="background:#f4f3ef;text-align:left;color:#575652;">
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${en ? 'Asset' : '资源名称'}</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${en ? 'Category' : '类别'}</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">URI</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${en ? 'Specs' : '技术规格'}</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">SHA-256</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e6e4de;">${en ? 'License' : '商用授权'}</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml.join('')}
        </tbody>
      </table>
    </section>`;

  return { html, fallbackLines, title };
}

// ============================================================================
// Public Share Minimal-Closure HMAC Scoped Read-Only Resource Token
// ============================================================================

function getShareResourceHmacSecret(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.HIDESIGN_ENCRYPTION_KEY?.trim() ||
    env.HIDESIGN_AUTH_SECRET?.trim() ||
    env.__HIDESIGN_INTERNAL_SOCKET_SECRET?.trim() ||
    'hidesign-share-resource-hmac-fallback-secret'
  );
}

/**
 * Mints a time-bounded HMAC read-only token scoped strictly to `(shareSlug, allowedSha256List, exp)`.
 * External guests on `/share/[slug]` can ONLY load the exact CAS blobs referenced by that shared
 * project — zero enumeration or access to any other workspace asset.
 */
export function createPublicShareResourceAccessToken(
  shareSlug: string,
  allowedSha256s: readonly string[],
  ttlSeconds = 60 * 60 * 12,
  env: NodeJS.ProcessEnv = process.env
): string {
  const uniq = Array.from(
    new Set(
      allowedSha256s
        .map((s) => (typeof s === 'string' ? s.trim().toLowerCase() : ''))
        .filter((s) => /^[a-f0-9]{64}$/.test(s))
    )
  ).sort();
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const bodyJson = JSON.stringify({ s: shareSlug, h: uniq, e: exp });
  const encoded = Buffer.from(bodyJson, 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getShareResourceHmacSecret(env))
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyPublicShareResourceAccessToken(
  token: string | null | undefined,
  expectedShareSlug: string,
  requestedSha256: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!token || typeof token !== 'string') return false;
  const cleanSha = (requestedSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanSha)) return false;

  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  const expectedSig = crypto
    .createHmac('sha256', getShareResourceHmacSecret(env))
    .update(encoded)
    .digest('base64url');

  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      s?: string;
      h?: string[];
      e?: number;
    };
    if (!parsed || parsed.s !== expectedShareSlug) return false;
    if (typeof parsed.e !== 'number' || parsed.e < Math.floor(Date.now() / 1000)) return false;
    if (!Array.isArray(parsed.h)) return false;
    return parsed.h.includes(cleanSha);
  } catch {
    return false;
  }
}
