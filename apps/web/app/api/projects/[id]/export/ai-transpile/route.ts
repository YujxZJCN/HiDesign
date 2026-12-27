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
  buildBrandAssetsFontFaceCss,
  dehydrateBrandAssetDataUrlsForPrompt,
  formatBrandAssetsForAgentPrompt,
  isLocalCliProvider,
  normalizeProjectScreens,
  rehydrateBrandAssetUrisInHtml,
  resolveEntryScreenFilePath,
  resolveRequestUiLocale,
  type ByokProviderConfig,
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
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../../../src/lib/requestBodyLimit';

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

    const [dsBundle, brandAssets] = await Promise.all([
      loadDesignSystemBundle(project.productGraph.designSystemSlug, project.workspaceId),
      listWorkspaceBrandAssets(project.workspaceId).catch(() => []),
    ]);
    const brandFontCss = buildBrandAssetsFontFaceCss(brandAssets);
    const runtimeTokensCss = [dsBundle.tokensCss, brandFontCss].filter(Boolean).join('\n');
    const dsLabel = formatDesignSystemCompactLabel(project.productGraph.designSystemSlug);

    const fullBaseline =
      framework === 'vue3'
        ? buildInteractiveVue3Sfc({
            project,
            filePath: targetFile,
            tokensCss: runtimeTokensCss,
            designSystemLabel: dsLabel,
            standaloneStyles: true,
          }).sfcCode
        : buildInteractiveNextJsScreen({
            project,
            filePath: targetFile,
            tokensCss: runtimeTokensCss,
            designSystemLabel: dsLabel,
          }).pageTsx;

    // Prompt baseline excludes raw Base64 `.woff2` @font-face rules so the 14 KB prompt budget
    // is never consumed or sliced mid-Base64 by binary font payloads.
    const promptBaseline =
      framework === 'vue3' && brandFontCss
        ? buildInteractiveVue3Sfc({
            project,
            filePath: targetFile,
            tokensCss: dsBundle.tokensCss,
            designSystemLabel: dsLabel,
            standaloneStyles: true,
          }).sfcCode
        : fullBaseline;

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

    const dehydratedHtml = dehydrateBrandAssetDataUrlsForPrompt(rawHtml, brandAssets);
    const dehydratedBaseline = dehydrateBrandAssetDataUrlsForPrompt(promptBaseline, brandAssets);
    const brandPromptSummary = formatBrandAssetsForAgentPrompt(brandAssets);
    const promptTokensContext = [dsBundle.tokensCss, brandPromptSummary]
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

    let rehydratedCode = rehydrateBrandAssetUrisInHtml(result.code, brandAssets);
    if (framework === 'vue3' && brandFontCss && !rehydratedCode.includes('@font-face')) {
      if (/<style\b[^>]*>/i.test(rehydratedCode)) {
        rehydratedCode = rehydratedCode.replace(
          /<style\b[^>]*>/i,
          (tag) => `${tag}\n${brandFontCss}`
        );
      } else {
        rehydratedCode = `${rehydratedCode.trimEnd()}\n\n<style>\n${brandFontCss}\n</style>\n`;
      }
    }
    const rehydratedChildren = result.childComponents.map((c) => ({
      ...c,
      code: rehydrateBrandAssetUrisInHtml(c.code, brandAssets),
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
