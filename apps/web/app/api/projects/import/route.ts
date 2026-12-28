import { NextResponse } from 'next/server';
import { loadAssetCatalog } from '@hidesign/agent-core';
import {
  getCustomDsRecord,
  importProjectFromArchive,
  resolveRequestUser,
  upsertCustomDsRecord,
} from '@hidesign/db';
import {
  hasWorkspacePermission,
  stripHistoricalVersionContent,
} from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../../src/lib/authz';
import { publishCollabProjectUpdate } from '../../../../src/lib/collabHub';
import { parseHiDesignProjectArchive } from '../../../../src/lib/productSpecExporter';
import { sanitizeWorkspaceProjectShareSecrets } from '../../../../src/lib/publicShare';
import {
  API_BODY_LIMIT_MULTIMODAL_BYTES,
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
      maxBytes: API_BODY_LIMIT_MULTIMODAL_BYTES,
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

    let designSystemSlugOverride: string | undefined = undefined;
    let designSystemOverrideIsFallback = false;
    let importedCustomDesignSystem: string | undefined = undefined;

    if (parsedArchive.customDesignSystem) {
      const ds = parsedArchive.customDesignSystem;
      const catalog = await loadAssetCatalog(user.workspaceId);
      const builtinSlugs = new Set(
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
      const projectUsesEmbeddedDs =
        parsedArchive.project.productGraph.designSystemSlug === ds.slug ||
        parsedArchive.project.productGraph.designSystemSlug === normDsSlug ||
        parsedArchive.project.productGraph.designSystemSlug === safeBaseSlug;
      const existingInWorkspace = await getCustomDsRecord(safeBaseSlug, user.workspaceId);
      if (existingInWorkspace) {
        if (
          projectUsesEmbeddedDs &&
          parsedArchive.project.productGraph.designSystemSlug !== safeBaseSlug
        ) {
          designSystemSlugOverride = safeBaseSlug;
        }
      } else {
        const canWriteDs = hasWorkspacePermission(user.role, 'design_system:write', {
          isWorkspaceOwner: user.isWorkspaceOwner,
        });
        if (canWriteDs) {
          let persistedSlug: string | undefined = undefined;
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
        } else if (projectUsesEmbeddedDs) {
          designSystemSlugOverride = 'claude';
          designSystemOverrideIsFallback = true;
        }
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

    const imported = await importProjectFromArchive(parsedArchive.project, {
      workspaceId: user.workspaceId,
      nameOverride,
      designSystemSlugOverride,
      designSystemOverrideIsFallback,
    });
    const cleanProject = sanitizeWorkspaceProjectShareSecrets(imported);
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
