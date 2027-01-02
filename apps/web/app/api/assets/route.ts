import { NextResponse } from 'next/server';
import {
  assertSafeByokBaseUrl,
  checkRateLimit,
  createCustomDesignSystem,
  deleteCustomDesignSystem,
  formatModelErrorForUser,
  loadAssetCatalog,
  loadDesignSystemBundle,
  resolveModelRuntime,
  updateCustomDesignSystem,
} from '@hidesign/agent-core';
import {
  getCasBlobBuffer,
  getPersistentWorkspaceUsage,
  getWorkspaceByokConfig,
  listWorkspaceResources,
  recordPersistentWorkspaceUsage,
  resolveRequestUser,
} from '@hidesign/db';
import {
  buildDesignSystemExportPackage,
  isDailyRunQuotaExceeded,
  isLocalCliProvider,
  resolveRequestUiLocale,
  resolveWorkspaceResourceByUri,
  type CreateCustomDesignSystemRequest,
  type EmbeddedDesignSystemResourceBundle,
  type UpdateCustomDesignSystemRequest,
} from '@hidesign/shared';
import {
  checkRequestByokPermission,
  checkWorkspacePermission,
  localizeRequestError,
} from '../../../src/lib/authz';
import {
  API_BODY_LIMIT_ASSETS_BYTES,
  readJsonBodyWithLimit,
} from '../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

function getAssetsCreateRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_ASSETS_RATE_LIMIT_PER_MIN || 20);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 20;
}

export async function GET(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    const effectiveWorkspaceId = user?.workspaceId || '__public__';
    const url = new URL(request.url);
    const dsSlug = url.searchParams.get('designSystem');
    if (dsSlug) {
      const bundle = await loadDesignSystemBundle(dsSlug, effectiveWorkspaceId);
      const lite = url.searchParams.get('lite') === '1';
      return NextResponse.json({
        designSystem: lite
          ? {
              slug: bundle.slug,
              designMd: bundle.designMd,
              tokensCss: bundle.tokensCss,
              isCustom: bundle.isCustom,
            }
          : bundle,
      });
    }

    const exportSlug = url.searchParams.get('export');
    if (exportSlug) {
      const [bundle, catalog] = await Promise.all([
        loadDesignSystemBundle(exportSlug, effectiveWorkspaceId),
        loadAssetCatalog(effectiveWorkspaceId),
      ]);
      const item = catalog.designSystems.find((d) => d.slug === bundle.slug);
      if (!item && !bundle.tokensCss && !bundle.designMd) {
        return NextResponse.json({ error: 'Design system not found' }, { status: 404 });
      }
      let embeddedResources: EmbeddedDesignSystemResourceBundle[] | undefined;
      if (item?.linkedResources && effectiveWorkspaceId !== '__public__') {
        const wsResources = await listWorkspaceResources(effectiveWorkspaceId).catch(() => []);
        const candidateUris = Array.from(
          new Set(
            [
              item.linkedResources.fontDisplayUri,
              item.linkedResources.fontBodyUri,
              item.linkedResources.fontMonoUri,
              item.linkedResources.logoUri,
              ...(item.linkedResources.iconPackUris || []),
            ].filter((u): u is string => Boolean(u && u.trim()))
          )
        );
        const embedded: EmbeddedDesignSystemResourceBundle[] = [];
        for (const u of candidateUris) {
          const hit = resolveWorkspaceResourceByUri(u, wsResources);
          if (!hit) continue;
          const blob = await getCasBlobBuffer(hit.resource.sha256);
          if (!blob) continue;
          const darkBlob = hit.resource.darkVariantSha256
            ? await getCasBlobBuffer(hit.resource.darkVariantSha256)
            : null;
          embedded.push({
            kind: hit.resource.kind,
            name: hit.resource.name,
            slug: hit.resource.slug,
            uri: hit.resource.uri,
            mimeType: blob.mimeType,
            base64: blob.buffer.toString('base64'),
            ...(darkBlob
              ? {
                  darkVariantBase64: darkBlob.buffer.toString('base64'),
                  darkVariantMimeType: darkBlob.mimeType,
                }
              : {}),
            ...(hit.resource.metaJson.kind === 'font'
              ? {
                  fontFamily: hit.resource.metaJson.fontFamily,
                  fontWeight: hit.resource.metaJson.fontWeight,
                  fontStyle: hit.resource.metaJson.fontStyle,
                }
              : {}),
            licenseType: hit.resource.licenseType,
          });
        }
        if (embedded.length > 0) {
          embeddedResources = embedded;
        }
      }

      const pkg = buildDesignSystemExportPackage({
        item: item || {
          slug: bundle.slug,
          name: bundle.slug,
          category: '品牌定制',
          description: '',
          swatch: { accent: '#181715', bg: '#ffffff', ink: '#181715' },
        },
        tokensCss: bundle.tokensCss,
        designMd: bundle.designMd,
        embeddedResources,
      });
      const safeFile =
        (item?.slug || bundle.slug).replace(/[^a-zA-Z0-9._-]/g, '_') || 'design-system';
      return new Response(JSON.stringify(pkg, null, 2), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${safeFile}.hidesign-ds.json"`,
        },
      });
    }

    // Batch tokens fetcher for Home project thumbnails (`?tokens=vercel,editorial,claude`)
    const tokensParam = url.searchParams.get('tokens');
    if (tokensParam) {
      const slugs = Array.from(
        new Set(
          tokensParam
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 40)
        )
      );
      const tokensMap: Record<string, string> = {};
      await Promise.all(
        slugs.map(async (slug) => {
          try {
            const bundle = await loadDesignSystemBundle(slug, effectiveWorkspaceId);
            tokensMap[slug] = bundle.tokensCss;
          } catch {
            // ignore invalid or forbidden slug in batch map
          }
        })
      );
      return NextResponse.json({ tokens: tokensMap });
    }

    const catalog = await loadAssetCatalog(effectiveWorkspaceId);
    return NextResponse.json({ catalog });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.startsWith('Invalid ') || msg.includes('Path traversal')
        ? 400
        : 500;
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status });
  }
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const rl = await checkRateLimit(
      `assets:create:${user.workspaceId}`,
      getAssetsCreateRateLimitPerMin(),
      60
    );
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '创建设计规范过于频繁，请稍后再试') },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': String(rl.limit),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<CreateCustomDesignSystemRequest>(request, {
      maxBytes: API_BODY_LIMIT_ASSETS_BYTES,
      invalidBodyError: 'Invalid JSON request body',
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;
    const reqLocale = resolveRequestUiLocale(request.headers, body.locale);
    const isClone = Boolean(body.cloneFromSlug?.trim());
    if (!isClone) {
      const byokDenied = checkRequestByokPermission(user, body.byok, request);
      if (byokDenied) return byokDenied;
    }
    if (!isClone && !body.name?.trim()) {
      return NextResponse.json(
        { error: localizeRequestError(request, '请填写品牌设计系统名称') },
        { status: 400 }
      );
    }
    const vaultByok = isClone
      ? undefined
      : body.byok && (isLocalCliProvider(body.byok.provider) || body.byok.apiKey?.trim())
        ? body.byok
        : await getWorkspaceByokConfig(user.workspaceId);

    if (
      !isClone &&
      vaultByok &&
      !isLocalCliProvider(vaultByok.provider) &&
      vaultByok.baseUrl?.trim()
    ) {
      try {
        await assertSafeByokBaseUrl(vaultByok.baseUrl);
      } catch (urlErr) {
        const diag = formatModelErrorForUser(urlErr, vaultByok.provider, vaultByok.model);
        return NextResponse.json(
          {
            error: localizeRequestError(request, diag.error),
            hint: diag.hint ? localizeRequestError(request, diag.hint) : diag.hint,
          },
          { status: 400 }
        );
      }
    }

    const willInvokeLlm =
      !isClone &&
      !body.designMd?.trim() &&
      !body.skipLlmEnrichment &&
      Boolean(resolveModelRuntime(vaultByok));

    if (willInvokeLlm) {
      const currentUsage = await getPersistentWorkspaceUsage(user.workspaceId);
      if (isDailyRunQuotaExceeded(currentUsage)) {
        return NextResponse.json(
          { error: localizeRequestError(request, `已达到今日额度上限 (${currentUsage.dailyRunLimit} 次)`) },
          { status: 429 }
        );
      }
    }

    let llmEnrichmentUsed = false;
    let llmEstimatedTokens = 600;
    const created = await createCustomDesignSystem(
      {
        ...body,
        locale: reqLocale,
        name: body.name?.trim() || undefined,
        description: isClone
          ? body.description !== undefined
            ? body.description.trim()
            : undefined
          : body.description?.trim() ||
            (reqLocale === 'en' ? 'Custom Brand Design System' : '自定义品牌设计规范'),
        byok: vaultByok,
      },
      user.workspaceId,
      {
        onLlmEnrichmentResult: ({ succeeded, estimatedTokens }) => {
          llmEnrichmentUsed = succeeded;
          if (
            typeof estimatedTokens === 'number' &&
            Number.isFinite(estimatedTokens) &&
            estimatedTokens > 0
          ) {
            llmEstimatedTokens = Math.round(estimatedTokens);
          }
        },
      }
    );

    if (llmEnrichmentUsed) {
      await recordPersistentWorkspaceUsage(user.workspaceId, llmEstimatedTokens).catch(() => undefined);
    }

    const catalog = await loadAssetCatalog(user.workspaceId);
    return NextResponse.json({ designSystem: created, catalog }, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : msg.startsWith('Invalid ')
          ? 400
          : 500;
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status });
  }
}

export async function PUT(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;
    const parsedPut = await readJsonBodyWithLimit<UpdateCustomDesignSystemRequest>(request, {
      maxBytes: API_BODY_LIMIT_ASSETS_BYTES,
      invalidBodyError: 'Invalid JSON request body',
    });
    if (!parsedPut.ok) {
      return parsedPut.response;
    }
    const body = parsedPut.data;
    if (!body.slug?.trim()) {
      return NextResponse.json({ error: localizeRequestError(request, '缺少规范 slug') }, { status: 400 });
    }
    const updated = await updateCustomDesignSystem(body, user.workspaceId);
    const [catalog, bundle] = await Promise.all([
      loadAssetCatalog(user.workspaceId),
      loadDesignSystemBundle(updated.slug, user.workspaceId),
    ]);
    return NextResponse.json({ designSystem: updated, catalog, bundle });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : msg.startsWith('Invalid ')
          ? 400
          : 500;
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status });
  }
}

export async function DELETE(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;
    const url = new URL(request.url);
    const slug = url.searchParams.get('slug') || '';
    if (!slug) {
      return NextResponse.json({ error: localizeRequestError(request, '缺少规范 slug') }, { status: 400 });
    }
    const removed = await deleteCustomDesignSystem(slug, user.workspaceId);
    if (!removed) {
      return NextResponse.json({ error: localizeRequestError(request, '未找到自定义设计规范') }, { status: 404 });
    }
    const catalog = await loadAssetCatalog(user.workspaceId);
    return NextResponse.json({ ok: true, slug, catalog });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.startsWith('Forbidden') ? 403 : msg.startsWith('Invalid ') ? 400 : 500;
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status });
  }
}
