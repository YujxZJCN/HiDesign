import { NextResponse } from 'next/server';
import { loadAssetCatalog } from '@hidesign/agent-core';
import {
  getCustomDsRecord,
  importProjectFromArchive,
  listWorkspaceBrandKits,
  resolveRequestUser,
  restoreArchivedResourceBundle,
  upsertCustomDsRecord,
} from '@hidesign/db';
import {
  hasWorkspacePermission,
  stripHistoricalVersionContent,
} from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../../src/lib/authz';
import {
  publishCollabProjectUpdate,
  publishWorkspaceResourcesUpdated,
} from '../../../../src/lib/collabHub';
import {
  applyArchiveResourceRewrites,
  parseHiDesignProjectArchive,
} from '../../../../src/lib/productSpecExporter';
import { sanitizeWorkspaceProjectShareSecrets } from '../../../../src/lib/publicShare';
import {
  API_BODY_LIMIT_RESOURCES_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:write', request);
    if (denied) return denied;

    const parsedBody = await readJsonBodyWithLimit<Record<string, unknown>>(request, {
      maxBytes: API_BODY_LIMIT_RESOURCES_BYTES,
      invalidBodyError: '导入文件不是合法的 .hidesign.json JSON 格式',
    });
    if (!parsedBody.ok) return parsedBody.response;

    const body = parsedBody.data;
    const rawArchivePayload = body.archive !== undefined ? body.archive : body;
    const nameOverride =
      typeof body.nameOverride === 'string' && body.nameOverride.trim()
        ? body.nameOverride.trim()
        : undefined;

    let parsedArchive;
    try {
      parsedArchive = parseHiDesignProjectArchive(rawArchivePayload);
    } catch (parseErr) {
      const rawMsg =
        parseErr instanceof Error ? parseErr.message : '导入文件不是合法的 .hidesign.json JSON 格式';
      return NextResponse.json(
        { error: localizeRequestError(request, rawMsg) },
        { status: 400 }
      );
    }

    const targetProjectId = `proj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const canWriteDs = hasWorkspacePermission(user.role, 'design_system:write', {
      isWorkspaceOwner: user.isWorkspaceOwner,
    });
    const actor = {
      userId: user.id,
      userName: user.name,
      role: user.role,
      isWorkspaceOwner: user.isWorkspaceOwner,
    };

    let designSystemSlugOverride: string | undefined = undefined;
    let designSystemOverrideIsFallback = false;
    let importedCustomDesignSystem: string | undefined = undefined;
    let plannedNewCustomDsBaseSlug: string | undefined = undefined;
    let plannedNewCustomDsCandidateSlug: string | undefined = undefined;
    let builtinSlugs = new Set<string>();
    let projectUsesEmbeddedDs = false;
    const archivedDsSlugBeforeOverride =
      parsedArchive.customDesignSystem?.slug ||
      (parsedArchive.project.productGraph?.designSystemSlug || '').trim();

    if (parsedArchive.customDesignSystem) {
      const ds = parsedArchive.customDesignSystem;
      const catalog = await loadAssetCatalog(user.workspaceId);
      builtinSlugs = new Set(
        catalog.designSystems.filter((d) => !d.isCustom).map((d) => d.slug.toLowerCase())
      );
      const normDsSlug = ds.slug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64)
        .replace(/-+$/g, '');
      const safeBaseSlug = !normDsSlug
        ? `custom-imported-${Date.now().toString(36).slice(-4)}`
        : builtinSlugs.has(normDsSlug)
          ? `custom-${normDsSlug}`.slice(0, 64).replace(/-+$/g, '')
          : normDsSlug;
      projectUsesEmbeddedDs =
        parsedArchive.project.productGraph.designSystemSlug === ds.slug ||
        parsedArchive.project.productGraph.designSystemSlug === normDsSlug ||
        parsedArchive.project.productGraph.designSystemSlug === safeBaseSlug;
      let existingInWorkspace = await getCustomDsRecord(safeBaseSlug, user.workspaceId);
      if (!existingInWorkspace) {
        const disambiguatedPrefix = `${safeBaseSlug.slice(0, 52).replace(/-+$/g, '')}-`;
        const candidatesInWs = catalog.designSystems.filter(
          (d) => d.isCustom && d.slug.startsWith(disambiguatedPrefix)
        );
        for (const cand of candidatesInWs) {
          const fullCand = await getCustomDsRecord(cand.slug, user.workspaceId);
          if (
            fullCand &&
            fullCand.tokensCss.trim() === ds.tokensCss.trim() &&
            fullCand.designMd.trim() === ds.designMd.trim()
          ) {
            existingInWorkspace = fullCand;
            break;
          }
        }
      }
      if (existingInWorkspace) {
        if (
          projectUsesEmbeddedDs &&
          parsedArchive.project.productGraph.designSystemSlug !== existingInWorkspace.slug
        ) {
          designSystemSlugOverride = existingInWorkspace.slug;
        }
      } else if (canWriteDs) {
        plannedNewCustomDsBaseSlug = safeBaseSlug;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const suffix =
            attempt === 0
              ? ''
              : `-${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
          const candidateSlug = suffix
            ? `${safeBaseSlug
                .slice(0, Math.max(8, 64 - suffix.length))
                .replace(/-+$/g, '')}${suffix}`
            : safeBaseSlug;
          const globalOwnerCheck =
            builtinSlugs.has(candidateSlug) || Boolean(await getCustomDsRecord(candidateSlug));
          if (!globalOwnerCheck) {
            plannedNewCustomDsCandidateSlug = candidateSlug;
            break;
          }
        }
      } else if (projectUsesEmbeddedDs) {
        designSystemSlugOverride = 'claude';
        designSystemOverrideIsFallback = true;
      }
    } else {
      const archivedDsSlug = (parsedArchive.project.productGraph?.designSystemSlug || '').trim();
      if (archivedDsSlug) {
        const catalog = await loadAssetCatalog(user.workspaceId);
        const knownSlugs = new Set(catalog.designSystems.map((d) => d.slug.toLowerCase()));
        if (!knownSlugs.has(archivedDsSlug.toLowerCase())) {
          designSystemSlugOverride = 'claude';
          designSystemOverrideIsFallback = true;
        }
      }
    }

    // Restore embedded resource closure (CAS blobs, 15-kind resources, and Brand Kit) before persisting custom DS & project
    const plannedTargetDsSlug =
      plannedNewCustomDsCandidateSlug ||
      designSystemSlugOverride ||
      parsedArchive.project.productGraph.designSystemSlug;
    const restoreRes = parsedArchive.resourceBundle
      ? await restoreArchivedResourceBundle({
          workspaceId: user.workspaceId,
          targetProjectId,
          bundle: parsedArchive.resourceBundle,
          canWriteDesignSystem: canWriteDs,
          targetDesignSystemSlug: plannedTargetDsSlug,
          archivedDesignSystemSlug: archivedDsSlugBeforeOverride,
          actor,
        })
      : undefined;

    let clearUnresolvedBrandKitId = false;
    if (
      !restoreRes?.restoredBrandKitId &&
      parsedArchive.project.productGraph.brandKitId
    ) {
      const wsKits = await listWorkspaceBrandKits(user.workspaceId).catch(() => []);
      const wantedKit = parsedArchive.project.productGraph.brandKitId;
      const existsInWs = wsKits.some((k) => k.id === wantedKit || k.slug === wantedKit);
      if (!existsInWs) {
        clearUnresolvedBrandKitId = true;
      }
    }

    // If user lacked `design_system:write` and had an embedded custom DS with linkedResources, retain its rewritten URIs on the project
    const extraFallbackBoundUris: string[] = [];
    if (!canWriteDs && parsedArchive.customDesignSystem?.manifest.linkedResources) {
      const lr = parsedArchive.customDesignSystem.manifest.linkedResources;
      for (const u of [
        lr.fontDisplayUri,
        lr.fontBodyUri,
        lr.fontMonoUri,
        lr.logoUri,
        ...(lr.iconPackUris || []),
      ]) {
        if (u) {
          const mapped = restoreRes?.uriRewriteMap[u] || u;
          extraFallbackBoundUris.push(mapped);
        }
      }
    }
    const mergedDowngradedUris =
      (restoreRes?.downgradedBrandKitUris?.length || 0) > 0 || extraFallbackBoundUris.length > 0
        ? Array.from(
            new Set([
              ...(restoreRes?.downgradedBrandKitUris || []),
              ...extraFallbackBoundUris,
            ])
          )
        : undefined;

    if (
      restoreRes ||
      clearUnresolvedBrandKitId ||
      (mergedDowngradedUris && mergedDowngradedUris.length > 0)
    ) {
      parsedArchive = applyArchiveResourceRewrites(parsedArchive, {
        uriRewriteMap: restoreRes?.uriRewriteMap || {},
        iconPackSlugRewriteMap: restoreRes?.iconPackSlugRewriteMap || {},
        shaRewriteMap: restoreRes?.shaRewriteMap || {},
        restoredBrandKitId: restoreRes?.restoredBrandKitId,
        downgradedBrandKitUris: mergedDowngradedUris,
        clearUnresolvedBrandKitId,
      });
    }

    if (plannedNewCustomDsBaseSlug && parsedArchive.customDesignSystem && canWriteDs) {
      const ds = parsedArchive.customDesignSystem;
      let persistedSlug: string | undefined = undefined;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidateSlug =
          attempt === 0 && plannedNewCustomDsCandidateSlug
            ? plannedNewCustomDsCandidateSlug
            : (() => {
                const suffix = `-${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
                return `${plannedNewCustomDsBaseSlug!
                  .slice(0, Math.max(8, 64 - suffix.length))
                  .replace(/-+$/g, '')}${suffix}`;
              })();
        const globalOwnerCheck =
          builtinSlugs.has(candidateSlug) || Boolean(await getCustomDsRecord(candidateSlug));
        if (globalOwnerCheck) continue;
        try {
          await upsertCustomDsRecord({
            slug: candidateSlug,
            workspaceId: user.workspaceId,
            manifest: {
              ...ds.manifest,
              id: candidateSlug,
              slug: candidateSlug,
              isCustom: true,
            },
            designMd: ds.designMd,
            tokensCss: ds.tokensCss,
            componentsHtml: ds.componentsHtml,
          });
          persistedSlug = candidateSlug;
          break;
        } catch (dsErr) {
          if (!/belongs to another workspace/i.test(String(dsErr)) || attempt === 7) {
            throw dsErr;
          }
        }
      }
      if (persistedSlug) {
        importedCustomDesignSystem = persistedSlug;
        if (
          projectUsesEmbeddedDs &&
          persistedSlug !== parsedArchive.project.productGraph.designSystemSlug
        ) {
          designSystemSlugOverride = persistedSlug;
        }
      } else if (projectUsesEmbeddedDs) {
        designSystemSlugOverride = 'claude';
        designSystemOverrideIsFallback = true;
      }
    }

    const imported = await importProjectFromArchive(parsedArchive.project, {
      workspaceId: user.workspaceId,
      projectIdOverride: targetProjectId,
      nameOverride,
      designSystemSlugOverride,
      designSystemOverrideIsFallback,
    });
    const cleanProject = sanitizeWorkspaceProjectShareSecrets(imported);

    if ((restoreRes?.restoredResourceCount || 0) > 0 || Boolean(restoreRes?.restoredBrandKitId)) {
      publishWorkspaceResourcesUpdated(user.workspaceId, {
        action: 'project-import',
        ...(restoreRes?.restoredBrandKitId ? { brandKitId: restoreRes.restoredBrandKitId } : {}),
        senderUserId: user.id,
      });
    }
    publishCollabProjectUpdate({
      workspaceId: user.workspaceId,
      projectId: cleanProject.id,
      senderUserId: user.id,
      senderUserName: user.name,
      updatedAt: cleanProject.updatedAt,
      changedKeys: ['imported'],
      project: cleanProject,
    });

    const lite = new URL(request.url).searchParams.get('lite') === '1';
    return NextResponse.json(
      {
        project: lite ? stripHistoricalVersionContent(cleanProject) : cleanProject,
        ...(importedCustomDesignSystem ? { importedCustomDesignSystem } : {}),
        ...(restoreRes
          ? {
              restoredResourceCount: restoreRes.restoredResourceCount,
              reusedResourceCount: restoreRes.reusedResourceCount,
              ...(restoreRes.restoredBrandKitId
                ? { restoredBrandKitId: restoreRes.restoredBrandKitId }
                : {}),
            }
          : {}),
      },
      { status: 201 }
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: localizeRequestError(request, rawMsg) },
      { status: 500 }
    );
  }
}
