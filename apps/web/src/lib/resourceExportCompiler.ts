import crypto from 'node:crypto';
import {
  getCasBlobBuffer,
  getCustomDsRecord,
  listWorkspaceBrandKits,
  listWorkspaceResources,
} from '@hidesign/db';
import {
  buildAssetBomHtmlSection,
  buildAssetBomMarkdownSection,
  buildIconPackSymbolUri,
  buildResourcesFontFaceCss,
  computeProjectResourceClosure,
  extractExpandedComponentStamps,
  extractReferencedResourceUris,
  inferResourceFileExtension,
  resolveWorkspaceResourceByUri,
  summarizeResourceTechSpecs,
  type DesignSystemLinkedResources,
  type HiDesignEmbeddedCasBlob,
  type HiDesignEmbeddedResource,
  type HiDesignEmbeddedResourceBundle,
  type ProjectRecord,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';

export {
  buildAssetBomHtmlSection,
  buildAssetBomMarkdownSection,
  summarizeResourceTechSpecs,
};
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
  const dsSlug = project.productGraph?.designSystemSlug?.trim() || '';
  const [allResources, brandKits, customDs] = await Promise.all([
    listWorkspaceResources({
      workspaceId: project.workspaceId,
      projectId: project.id,
    }).catch(() => []),
    listWorkspaceBrandKits(project.workspaceId).catch(() => []),
    dsSlug
      ? getCustomDsRecord(dsSlug, project.workspaceId).catch(() => null)
      : Promise.resolve(null),
  ]);

  const targetProject = opts?.overrideFiles
    ? { ...project, files: opts.overrideFiles }
    : project;

  const closure = computeProjectResourceClosure(targetProject, allResources, {
    tokensCss: opts?.tokensCss ?? customDs?.tokensCss,
    designSystemLinkedResources:
      opts?.designSystemLinkedResources ?? customDs?.manifest?.linkedResources,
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
    const isText = /^(?:application\/(?:json|javascript)|text\/|image\/svg\+xml)/i.test(
      blob.mimeType
    );

    resourceInlineMap[res.uri] = {
      uri: res.uri,
      mimeType: blob.mimeType,
      sha256: sha,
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
  /** Deterministic `res://...` -> `/assets/...` rewrite map for post-processing AI-transpiled components */
  uriToPublicPath: Record<string, string>;
}

/**
 * Rewrites `res://...` (and `brand-asset://...`) URIs inside HTML/TSX/Vue/JSON source text
 * to their compiled `/assets/...` engineering paths (sorted longest URI first).
 */
export function rewriteEngineeringResourceUris(
  text: string,
  uriToPublicPath: Record<string, string>
): string {
  if (!text) return text;
  const replacements = Object.entries(uriToPublicPath).sort(
    (a, b) => b[0].length - a[0].length
  );
  if (replacements.length === 0) return text;
  let out = text;
  for (const [uri, pubPath] of replacements) {
    if (out.includes(uri)) {
      out = out.split(uri).join(pubPath);
    }
  }
  return out;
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
  const pendingDatasets: Array<{ relPath: string; rawJsonText: string }> = [];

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
      pendingDatasets.push({ relPath, rawJsonText: jsonText });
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

  // Also map any `brand-asset://`, ID-based `res://kind/<id>`, or case-insensitive `res://icon/...` aliases in `referencedUris`
  for (const uri of resolved.referencedUris) {
    if (uriToPublicPath.has(uri)) continue;
    const match = resolveWorkspaceResourceByUri(uri, resolved.closureResources);
    if (!match) continue;
    if (match.iconName && match.iconSvg) {
      const canonicalIconName =
        (match.resource.metaJson.kind === 'icon-pack' && match.resource.metaJson.icons
          ? Object.keys(match.resource.metaJson.icons).find(
              (k) => k.toLowerCase() === match.iconName!.toLowerCase()
            )
          : undefined) || match.iconName;
      const relPath = `/assets/icons/${match.resource.slug}/${canonicalIconName}.svg`;
      if (!assetZipEntries.some((e) => e.name === `public${relPath}`)) {
        assetZipEntries.push({
          name: `public${relPath}`,
          content: match.iconSvg,
        });
      }
      uriToPublicPath.set(uri, relPath);
    } else {
      const targetPath = uriToPublicPath.get(match.resource.uri);
      if (targetPath) {
        uriToPublicPath.set(uri, targetPath);
      }
    }
  }

  const uriToPublicPathRecord = Object.fromEntries(uriToPublicPath.entries());

  // Emit dataset JSON files with any internal `res://...` asset fields rewritten to `/assets/...`
  for (const ds of pendingDatasets) {
    const rewrittenJson = rewriteEngineeringResourceUris(ds.rawJsonText, uriToPublicPathRecord);
    assetZipEntries.push(
      { name: `public${ds.relPath}`, content: rewrittenJson },
      { name: `src/data/${ds.relPath.split('/').pop()!}`, content: rewrittenJson }
    );
  }

  // Rewrite `res://...` across all screen HTML files (sorted longest URI first to prevent prefix collisions)
  const rewrittenFiles: Record<string, string> = {};
  for (const [fp, rawHtml] of Object.entries(files)) {
    rewrittenFiles[fp] = rewriteEngineeringResourceUris(rawHtml, uriToPublicPathRecord);
  }

  return {
    engineeringFontFaceCss,
    rewrittenFiles,
    assetZipEntries,
    uriToPublicPath: uriToPublicPathRecord,
  };
}

/**
 * Loads the complete **Minimal Reference Closure** of resources, deduplicated CAS binary blobs
 * (including dark-polarity variants and historical `resourceLock`-referenced versions), and any
 * mounted `BrandKit` for portable `.hidesign.json` offline archiving and cross-workspace import.
 */
export async function loadProjectArchiveResourceBundle(
  project: ProjectRecord,
  opts?: {
    tokensCss?: string;
    designSystemLinkedResources?: DesignSystemLinkedResources;
  }
): Promise<HiDesignEmbeddedResourceBundle | undefined> {
  const dsSlug = project.productGraph?.designSystemSlug?.trim() || '';
  const [allResources, brandKits, customDs] = await Promise.all([
    listWorkspaceResources({
      workspaceId: project.workspaceId,
      projectId: project.id,
    }).catch(() => []),
    listWorkspaceBrandKits(project.workspaceId).catch(() => []),
    dsSlug
      ? getCustomDsRecord(dsSlug, project.workspaceId).catch(() => null)
      : Promise.resolve(null),
  ]);

  const eligible = allResources.filter(
    (r) => !r.projectId || (project.id && r.projectId === project.id)
  );
  const effectiveTokensCss = opts?.tokensCss ?? customDs?.tokensCss;
  const effectiveDsLinks =
    opts?.designSystemLinkedResources ?? customDs?.manifest?.linkedResources;

  const activeKitId = project.productGraph?.brandKitId || effectiveDsLinks?.brandKitId;
  const matchedKit = activeKitId
    ? brandKits.find((k) => k.id === activeKitId || k.slug === activeKitId)
    : undefined;

  if (eligible.length === 0 && !matchedKit) {
    return undefined;
  }

  const baseClosure = computeProjectResourceClosure(project, eligible, {
    tokensCss: effectiveTokensCss,
    designSystemLinkedResources: effectiveDsLinks,
    brandKits,
  });

  const collectedById = new Map<string, WorkspaceResourceRecord>();
  const addResourceWithTransitive = (res: WorkspaceResourceRecord) => {
    if (collectedById.has(res.id)) return;
    collectedById.set(res.id, res);
    if (res.metaJson.kind === 'dataset') {
      for (const childUri of res.metaJson.referencedResourceUris || []) {
        const hit = resolveWorkspaceResourceByUri(childUri, eligible);
        if (hit) addResourceWithTransitive(hit.resource);
      }
    }
    if (res.inlinePreviewText) {
      for (const childUri of extractReferencedResourceUris(res.inlinePreviewText)) {
        const hit = resolveWorkspaceResourceByUri(childUri, eligible);
        if (hit) addResourceWithTransitive(hit.resource);
      }
    }
  };

  for (const res of baseClosure.resources) {
    addResourceWithTransitive(res);
  }

  const addByUri = (rawUri: string | undefined) => {
    if (!rawUri) return;
    const hit = resolveWorkspaceResourceByUri(rawUri, eligible);
    if (hit) addResourceWithTransitive(hit.resource);
  };

  // Include ALL project-bound resources (skills, checklists, glossaries, stencils, components, audio, etc.)
  for (const boundUri of project.productGraph?.boundResourceUris || []) {
    addByUri(boundUri);
  }
  // Include ALL resources in the mounted Brand Kit
  if (matchedKit) {
    for (const kitUri of matchedKit.resourceUris) {
      addByUri(kitUri);
    }
  }
  // Include Design System linked resources
  if (effectiveDsLinks) {
    addByUri(effectiveDsLinks.fontDisplayUri);
    addByUri(effectiveDsLinks.fontBodyUri);
    addByUri(effectiveDsLinks.fontMonoUri);
    addByUri(effectiveDsLinks.logoUri);
    for (const iconPackUri of effectiveDsLinks.iconPackUris || []) {
      addByUri(iconPackUri);
    }
  }
  // Include Stage 2 Sketch & embedded Custom Design System (`designMd` / `componentsHtml`) references if any
  for (const extraSource of [
    project.sketchSceneJson,
    customDs?.designMd,
    customDs?.componentsHtml,
  ]) {
    if (!extraSource) continue;
    for (const u of extractReferencedResourceUris(extraSource)) {
      addByUri(u);
    }
  }
  // Include live project resourceLock & expanded component stamps
  const referencedLockedShas = new Set<string>();
  for (const [u, sha] of Object.entries(project.resourceLock || {})) {
    addByUri(u);
    if (typeof sha === 'string' && sha) referencedLockedShas.add(sha.toLowerCase());
  }
  for (const html of [
    ...Object.values(project.files || {}),
    ...(customDs?.componentsHtml ? [customDs.componentsHtml] : []),
  ]) {
    for (const st of extractExpandedComponentStamps(html)) {
      addByUri(st.uri);
      referencedLockedShas.add(st.sha256.toLowerCase());
    }
  }
  // Include historical version snapshots (`version.resourceLock` & `version.content`)
  for (const ver of project.versions || []) {
    for (const [u, sha] of Object.entries(ver.resourceLock || {})) {
      addByUri(u);
      if (typeof sha === 'string' && sha) referencedLockedShas.add(sha.toLowerCase());
    }
    if (typeof ver.content === 'string' && ver.content) {
      for (const u of extractReferencedResourceUris(ver.content)) {
        addByUri(u);
      }
      for (const st of extractExpandedComponentStamps(ver.content)) {
        addByUri(st.uri);
        referencedLockedShas.add(st.sha256.toLowerCase());
      }
    }
  }

  if (collectedById.size === 0 && !matchedKit) {
    return undefined;
  }

  // Load CAS blobs and discover any transitive `res://` refs inside >24KB text blobs (`component`/`template`/`dataset`)
  const blobsBySha = new Map<string, { buffer: Buffer; mimeType: string }>();
  const ensureBlobLoaded = async (sha: string | undefined) => {
    if (!sha || blobsBySha.has(sha)) return;
    const hit = await getCasBlobBuffer(sha);
    if (hit) {
      blobsBySha.set(sha, { buffer: hit.buffer, mimeType: hit.mimeType });
    }
  };

  let prevSize = -1;
  while (collectedById.size !== prevSize) {
    prevSize = collectedById.size;
    const currentList = Array.from(collectedById.values());
    await Promise.all(
      currentList.map(async (res) => {
        await ensureBlobLoaded(res.sha256);
        if (res.darkVariantSha256) await ensureBlobLoaded(res.darkVariantSha256);
        for (const h of res.history || []) {
          if (
            referencedLockedShas.has(h.sha256.toLowerCase()) ||
            (h.darkVariantSha256 &&
              referencedLockedShas.has(h.darkVariantSha256.toLowerCase()))
          ) {
            await ensureBlobLoaded(h.sha256);
            if (h.darkVariantSha256) await ensureBlobLoaded(h.darkVariantSha256);
          }
        }
      })
    );
    for (const res of currentList) {
      if (res.kind === 'component' || res.kind === 'template' || res.kind === 'dataset') {
        const blob = blobsBySha.get(res.sha256);
        if (blob) {
          for (const childUri of extractReferencedResourceUris(blob.buffer.toString('utf8'))) {
            addByUri(childUri);
          }
        }
      }
    }
  }

  const embeddedResources: HiDesignEmbeddedResource[] = [];
  for (const res of collectedById.values()) {
    if (!blobsBySha.has(res.sha256)) continue;
    const relevantHistory = (res.history || []).filter(
      (h) =>
        blobsBySha.has(h.sha256) &&
        (referencedLockedShas.has(h.sha256.toLowerCase()) ||
          Boolean(
            h.darkVariantSha256 &&
              referencedLockedShas.has(h.darkVariantSha256.toLowerCase())
          ))
    );
    embeddedResources.push({
      id: res.id,
      ...(res.projectId ? { projectScoped: true } : {}),
      kind: res.kind,
      name: res.name,
      slug: res.slug,
      uri: res.uri,
      mimeType: res.mimeType,
      byteSize: res.byteSize,
      sha256: res.sha256,
      ...(res.darkVariantSha256 && blobsBySha.has(res.darkVariantSha256)
        ? {
            darkVariantSha256: res.darkVariantSha256,
            darkVariantMimeType: res.darkVariantMimeType,
            darkVariantByteSize: res.darkVariantByteSize,
          }
        : {}),
      ...(res.posterDataUrl ? { posterDataUrl: res.posterDataUrl } : {}),
      licenseType: res.licenseType,
      ...(res.licenseNote ? { licenseNote: res.licenseNote } : {}),
      version: res.version,
      ...(relevantHistory.length > 0 ? { history: relevantHistory } : {}),
      metaJson: res.metaJson,
    });
  }

  const embeddedBlobs: HiDesignEmbeddedCasBlob[] = Array.from(blobsBySha.entries()).map(
    ([sha256, blob]) => ({
      sha256,
      mimeType: blob.mimeType,
      byteSize: blob.buffer.length,
      base64: blob.buffer.toString('base64'),
    })
  );

  if (embeddedResources.length === 0 && !matchedKit) {
    return undefined;
  }

  return {
    resources: embeddedResources,
    blobs: embeddedBlobs,
    ...(matchedKit
      ? {
          brandKit: {
            id: matchedKit.id,
            name: matchedKit.name,
            slug: matchedKit.slug,
            description: matchedKit.description,
            ...(matchedKit.designSystemSlug
              ? { designSystemSlug: matchedKit.designSystemSlug }
              : {}),
            resourceUris: [...matchedKit.resourceUris],
            ...(matchedKit.tags && matchedKit.tags.length > 0
              ? { tags: [...matchedKit.tags] }
              : {}),
          },
        }
      : {}),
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
