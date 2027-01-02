import { NextResponse } from 'next/server';
import {
  aiComponentizePrototypeScreen,
  assertSafeByokBaseUrl,
  checkRateLimit,
  formatModelErrorForUser,
  getLocalCliAccessPolicy,
  loadDesignSystemBundle,
  normalizeExplicitCliModel,
  resolveModelRuntime,
  type TranspileTargetFramework,
} from '@hidesign/agent-core';
import {
  getProjectById,
  getWorkspaceByokConfig,
  listWorkspaceBrandAssets,
  recordIncrementalWorkspaceTokens,
  releaseReservedWorkspaceRunQuota,
  reservePersistentWorkspaceRunQuota,
  resolveRequestUser,
} from '@hidesign/db';
import {
  dehydrateBrandAssetDataUrlsForPrompt,
  formatBrandAssetsForAgentPrompt,
  isLocalCliProvider,
  normalizeProjectScreens,
  rehydrateBrandAssetUrisInHtml,
  resolveEntryScreenFilePath,
  resolveRequestUiLocale,
  type ByokProviderConfig,
  type DesignSystemLinkedResources,
} from '@hidesign/shared';
import {
  checkRequestByokPermission,
  checkWorkspacePermission,
  localizeRequestError,
} from '../../../../../../src/lib/authz';
import { formatDesignSystemCompactLabel } from '../../../../../../src/lib/designSystemDisplay';
import {
  buildInteractiveNextJsScreen,
  buildInteractiveVue3Sfc,
} from '../../../../../../src/lib/interactiveCodeExporter';
import {
  buildEngineeringAssetExportPlan,
  loadResolvedProjectResourceClosure,
  rewriteEngineeringResourceUris,
} from '../../../../../../src/lib/resourceExportCompiler';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../../../src/lib/requestBodyLimit';

const INLINE_DATA_URI_BUDGET_RE =
  /data:[a-zA-Z0-9.+/-]+(?:;[a-zA-Z0-9_.+-]+=[^;,]+)*;base64,[A-Za-z0-9+/=]{512,}/g;

function dehydrateLargeInlineDataUris(
  input: string,
  vault: Map<string, string>
): string {
  if (!input || !input.includes(';base64,')) return input;
  return input.replace(INLINE_DATA_URI_BUDGET_RE, (fullDataUri) => {
    for (const [token, existingUri] of vault.entries()) {
      if (existingUri === fullDataUri) return token;
    }
    const token = `data-inline-asset://${vault.size + 1}`;
    vault.set(token, fullDataUri);
    return token;
  });
}

function rehydrateLargeInlineDataUris(
  input: string,
  vault: ReadonlyMap<string, string>
): string {
  if (!input || vault.size === 0 || !input.includes('data-inline-asset://')) return input;
  let out = input;
  const ordered = Array.from(vault.entries()).sort((a, b) => b[0].length - a[0].length);
  for (const [token, fullDataUri] of ordered) {
    if (out.includes(token)) {
      out = out.split(token).join(fullDataUri);
    }
  }
  return out;
}

export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:write', request);
    if (denied) return denied;
    const reqLocale = resolveRequestUiLocale(request.headers);

    const rl = await checkRateLimit(`ai-transpile:${user.id}`, 12, 60_000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: localizeRequestError(request, 'AI 组件化转译请求过于频繁，请稍后再试') },
        { status: 429 }
      );
    }

    const { id } = await context.params;
    const rawProject = await getProjectById(id, user.workspaceId);
    if (!rawProject) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }
    const project = normalizeProjectScreens(rawProject);

    const parsed = await readJsonBodyWithLimit<{
      framework?: string;
      filePath?: string;
      byok?: ByokProviderConfig;
    }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: '无效的 AI 组件化转译请求数据',
    });
    if (!parsed.ok) return parsed.response;

    const body = parsed.data;
    const byokDenied = checkRequestByokPermission(user, body.byok, request);
    if (byokDenied) return byokDenied;

    const framework: TranspileTargetFramework =
      body.framework === 'vue3' ? 'vue3' : 'react-nextjs';
    const targetFile =
      (typeof body.filePath === 'string' && body.filePath.trim()) ||
      resolveEntryScreenFilePath(project);
    const rawHtml = project.files[targetFile] || Object.values(project.files)[0] || '';
    if (!rawHtml.trim()) {
      return NextResponse.json(
        { error: localizeRequestError(request, '当前项目暂无可转译的原型页面') },
        { status: 400 }
      );
    }

    const [dsBundle, allLegacyBrandAssets] = await Promise.all([
      loadDesignSystemBundle(project.productGraph.designSystemSlug, project.workspaceId),
      listWorkspaceBrandAssets(project.workspaceId).catch(() => []),
    ]);
    let dsLabel = formatDesignSystemCompactLabel(project.productGraph.designSystemSlug);
    let dsLinkedResources: DesignSystemLinkedResources | undefined;
    if (dsBundle.isCustom && dsBundle.manifestJson) {
      try {
        const parsedManifest = JSON.parse(dsBundle.manifestJson) as {
          name?: string;
          linkedResources?: DesignSystemLinkedResources;
        };
        if (typeof parsedManifest.name === 'string' && parsedManifest.name.trim()) {
          dsLabel = parsedManifest.name.trim();
        }
        dsLinkedResources = parsedManifest.linkedResources;
      } catch {
        // ignore malformed manifest JSON
      }
    }

    const resolvedClosure = await loadResolvedProjectResourceClosure(project, {
      tokensCss: dsBundle.tokensCss,
      designSystemLinkedResources: dsLinkedResources,
    });
    const engPlan = buildEngineeringAssetExportPlan(project.files, resolvedClosure);
    const engFontCss = engPlan.engineeringFontFaceCss;
    const engTokensCss = [dsBundle.tokensCss, engFontCss].filter(Boolean).join('\n');
    const engProject = {
      ...project,
      files: engPlan.rewrittenFiles,
    };
    const engHtml = engProject.files[targetFile] || Object.values(engProject.files)[0] || rawHtml;

    const fullBaseline =
      framework === 'vue3'
        ? buildInteractiveVue3Sfc({
            project: engProject,
            filePath: targetFile,
            tokensCss: engTokensCss,
            designSystemLabel: dsLabel,
            standaloneStyles: true,
          }).sfcCode
        : buildInteractiveNextJsScreen({
            project: engProject,
            filePath: targetFile,
            tokensCss: engTokensCss,
            designSystemLabel: dsLabel,
          }).pageTsx;

    const effectiveByok =
      body.byok && (isLocalCliProvider(body.byok.provider) || body.byok.apiKey?.trim())
        ? body.byok
        : await getWorkspaceByokConfig(user.workspaceId);

    if (effectiveByok && isLocalCliProvider(effectiveByok.provider)) {
      const cliPolicy = getLocalCliAccessPolicy();
      if (!cliPolicy.allowed) {
        return NextResponse.json(
          {
            error: localizeRequestError(
              request,
              cliPolicy.reason || '当前环境已禁用本地 CLI 接入'
            ),
          },
          { status: 403 }
        );
      }
      try {
        normalizeExplicitCliModel(effectiveByok.model);
      } catch (cliModelErr) {
        return NextResponse.json(
          {
            error: localizeRequestError(
              request,
              cliModelErr instanceof Error ? cliModelErr.message : '无效的本地 CLI 模型名称'
            ),
          },
          { status: 400 }
        );
      }
    }

    if (
      effectiveByok &&
      !isLocalCliProvider(effectiveByok.provider) &&
      effectiveByok.baseUrl?.trim()
    ) {
      try {
        await assertSafeByokBaseUrl(effectiveByok.baseUrl);
      } catch (urlErr) {
        const diag = formatModelErrorForUser(
          urlErr,
          effectiveByok.provider,
          effectiveByok.model
        );
        return NextResponse.json(
          { error: localizeRequestError(request, diag.error) },
          { status: 400 }
        );
      }
    }

    if (!resolveModelRuntime(effectiveByok)) {
      return NextResponse.json({
        framework,
        filePath: targetFile,
        usedAi: false,
        code: fullBaseline,
        childComponents: [],
      });
    }

    const reservation = await reservePersistentWorkspaceRunQuota(user.workspaceId);
    if (!reservation.allowed) {
      return NextResponse.json(
        {
          error: localizeRequestError(
            request,
            `已达到今日额度上限 (${reservation.usage.dailyRunLimit} 次)`
          ),
        },
        { status: 429 }
      );
    }

    // Restrict legacy `brand-asset://` / inline `data:` dehydration strictly to assets actually
    // present in this screen so unreferenced workspace brand assets never leak across projects.
    const referencedLegacyBrandAssets = allLegacyBrandAssets.filter(
      (a) =>
        a.kind !== 'font' &&
        Boolean(
          (a.dataUrl && engHtml.includes(a.dataUrl)) ||
            engHtml.includes(`brand-asset://${a.id}`) ||
            (a.slug && engHtml.includes(`brand-asset://${a.slug}`))
        )
    );

    const inlineDataVault = new Map<string, string>();
    const dehydratedHtml = dehydrateLargeInlineDataUris(
      dehydrateBrandAssetDataUrlsForPrompt(engHtml, referencedLegacyBrandAssets),
      inlineDataVault
    );
    const dehydratedBaseline = dehydrateLargeInlineDataUris(
      dehydrateBrandAssetDataUrlsForPrompt(fullBaseline, referencedLegacyBrandAssets),
      inlineDataVault
    );
    const closureAssetLines = Object.entries(engPlan.uriToPublicPath).map(
      ([uri, pubPath]) => `- ${pubPath} (compiled from ${uri})`
    );
    const datasetSchemaLines = resolvedClosure.closureResources
      .filter((r) => r.kind === 'dataset' && r.metaJson.kind === 'dataset')
      .map((r) => {
        const meta = r.metaJson;
        if (meta.kind !== 'dataset') return '';
        const pubPath = engPlan.uriToPublicPath[r.uri] || `/assets/data/${r.slug}.json`;
        const cols = meta.columns
          .slice(0, 12)
          .map((c) => `${c.name}: ${c.type === 'res-uri' ? 'string' : c.type}`)
          .join('; ');
        const sample = rewriteEngineeringResourceUris(
          JSON.stringify(meta.sampleRows.slice(0, 2)),
          engPlan.uriToPublicPath
        ).slice(0, 420);
        return `- Dataset ${pubPath} (also emitted at src/data/${r.slug}.json, ${meta.rowCount} rows) | TypeScript shape: { ${cols} } | sampleRows: ${sample}`;
      })
      .filter(Boolean);
    const closurePromptSummary =
      closureAssetLines.length > 0 || datasetSchemaLines.length > 0
        ? [
            'Compiled Project Engineering Assets (use these exact /assets/... paths; never emit res:// URIs or window.HiDesignAssets calls):',
            ...closureAssetLines,
            ...datasetSchemaLines,
          ].join('\n')
        : '';
    const legacyBrandPromptSummary =
      referencedLegacyBrandAssets.length > 0
        ? formatBrandAssetsForAgentPrompt(referencedLegacyBrandAssets)
        : '';
    // Place compiled `/assets/...` mapping, minimal-closure `@font-face` rules, and any screen-scoped
    // legacy `brand-asset://` descriptors BEFORE `dsBundle.tokensCss` so `tokensCss` prompt slicing
    // on 8KB-18KB Design Systems never truncates project asset context.
    const promptTokensContext = [
      closurePromptSummary,
      engFontCss,
      legacyBrandPromptSummary,
      dsBundle.tokensCss,
    ]
      .filter(Boolean)
      .join('\n\n');

    let result;
    try {
      result = await aiComponentizePrototypeScreen({
        framework,
        projectName: project.name,
        filePath: targetFile,
        rawHtml: dehydratedHtml,
        tokensCss: promptTokensContext,
        deterministicBaselineCode: dehydratedBaseline,
        byok: effectiveByok,
        locale: reqLocale,
        signal: request.signal,
      });
    } catch (aiErr) {
      await releaseReservedWorkspaceRunQuota(user.workspaceId).catch(() => undefined);
      throw aiErr;
    }

    if (!result.usedAi) {
      await releaseReservedWorkspaceRunQuota(user.workspaceId).catch(() => undefined);
      return NextResponse.json({
        framework,
        filePath: targetFile,
        usedAi: false,
        code: fullBaseline,
        childComponents: [],
      });
    }

    await recordIncrementalWorkspaceTokens(user.workspaceId, result.estimatedTokens).catch(
      () => undefined
    );

    const postProcessComponentCode = (code: string): string => {
      const withEngPaths = rewriteEngineeringResourceUris(code, engPlan.uriToPublicPath);
      const withInlineData = rehydrateLargeInlineDataUris(withEngPaths, inlineDataVault);
      return rehydrateBrandAssetUrisInHtml(withInlineData, referencedLegacyBrandAssets);
    };

    let rehydratedCode = postProcessComponentCode(result.code);
    if (framework === 'vue3' && engFontCss && !rehydratedCode.includes('@font-face')) {
      if (/<style\b[^>]*>/i.test(rehydratedCode)) {
        rehydratedCode = rehydratedCode.replace(
          /<style\b[^>]*>/i,
          (tag) => `${tag}\n${engFontCss}`
        );
      } else {
        rehydratedCode = `${rehydratedCode.trimEnd()}\n\n<style>\n${engFontCss}\n</style>\n`;
      }
    }
    const rehydratedChildren = result.childComponents.map((c) => ({
      ...c,
      code: postProcessComponentCode(c.code),
    }));

    return NextResponse.json({
      framework,
      filePath: targetFile,
      usedAi: true,
      code: rehydratedCode,
      childComponents: rehydratedChildren,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}
