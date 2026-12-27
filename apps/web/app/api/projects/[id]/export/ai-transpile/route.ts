import { NextResponse } from 'next/server';
import {
  aiComponentizePrototypeScreen,
  assertSafeByokBaseUrl,
  checkRateLimit,
  formatModelErrorForUser,
  loadDesignSystemBundle,
  resolveModelRuntime,
  type TranspileTargetFramework,
} from '@hidesign/agent-core';
import {
  getPersistentWorkspaceUsage,
  getProjectById,
  getWorkspaceByokConfig,
  listWorkspaceBrandAssets,
  recordPersistentWorkspaceUsage,
  resolveRequestUser,
} from '@hidesign/db';
import {
  buildBrandAssetsFontFaceCss,
  dehydrateBrandAssetDataUrlsForPrompt,
  isDailyRunQuotaExceeded,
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

    const baseline =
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

    const effectiveByok =
      body.byok && (isLocalCliProvider(body.byok.provider) || body.byok.apiKey?.trim())
        ? body.byok
        : await getWorkspaceByokConfig(user.workspaceId);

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

    if (resolveModelRuntime(effectiveByok)) {
      const usage = await getPersistentWorkspaceUsage(user.workspaceId);
      if (isDailyRunQuotaExceeded(usage)) {
        return NextResponse.json(
          {
            error: localizeRequestError(
              request,
              `已达到今日额度上限 (${usage.dailyRunLimit} 次)`
            ),
          },
          { status: 429 }
        );
      }
    }

    const dehydratedHtml = dehydrateBrandAssetDataUrlsForPrompt(rawHtml, brandAssets);
    const dehydratedBaseline = dehydrateBrandAssetDataUrlsForPrompt(baseline, brandAssets);
    const result = await aiComponentizePrototypeScreen({
      framework,
      projectName: project.name,
      filePath: targetFile,
      rawHtml: dehydratedHtml,
      tokensCss: dsBundle.tokensCss,
      deterministicBaselineCode: dehydratedBaseline,
      byok: effectiveByok,
      locale: reqLocale,
      signal: request.signal,
    });
    const rehydratedCode = rehydrateBrandAssetUrisInHtml(result.code, brandAssets);
    const rehydratedChildren = result.childComponents.map((c) => ({
      ...c,
      code: rehydrateBrandAssetUrisInHtml(c.code, brandAssets),
    }));

    if (result.usedAi) {
      await recordPersistentWorkspaceUsage(user.workspaceId, result.estimatedTokens);
    }

    return NextResponse.json({
      framework,
      filePath: targetFile,
      usedAi: result.usedAi,
      code: rehydratedCode,
      childComponents: rehydratedChildren,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: localizeRequestError(request, rawMsg) }, { status: 500 });
  }
}
