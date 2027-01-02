import { NextResponse } from 'next/server';
import {
  assertSafeByokBaseUrl,
  checkRateLimit,
  extractDesignSystemFromWebsite,
  formatModelErrorForUser,
  resolveModelRuntime,
} from '@hidesign/agent-core';
import {
  getPersistentWorkspaceUsage,
  getWorkspaceByokConfig,
  recordPersistentWorkspaceUsage,
  resolveRequestUser,
} from '@hidesign/db';
import {
  isDailyRunQuotaExceeded,
  isLocalCliProvider,
  resolveRequestUiLocale,
  type ExtractWebsiteDesignSystemRequest,
} from '@hidesign/shared';
import {
  checkRequestByokPermission,
  checkWorkspacePermission,
  localizeRequestError,
} from '../../../../src/lib/authz';
import { publishWorkspaceResourcesUpdated } from '../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_IMPORT_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

function getExtractRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_ASSETS_EXTRACT_RATE_LIMIT_PER_MIN || 15);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 15;
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'design_system:write', request);
    if (denied) return denied;

    const rl = await checkRateLimit(
      `assets:extract-url:${user.workspaceId}`,
      getExtractRateLimitPerMin(),
      60
    );
    if (!rl.allowed) {
      const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, '网址提炼请求过于频繁，请稍后再试') },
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

    const parsedBody = await readJsonBodyWithLimit<ExtractWebsiteDesignSystemRequest>(request, {
      maxBytes: API_BODY_LIMIT_IMPORT_BYTES,
      invalidBodyError: 'Invalid JSON request body',
    });
    if (!parsedBody.ok) {
      return parsedBody.response;
    }
    const body = parsedBody.data;
    const reqLocale = resolveRequestUiLocale(request.headers, body.locale);

    const byokDenied = checkRequestByokPermission(user, body.byok, request);
    if (byokDenied) return byokDenied;

    if (!body.url?.trim()) {
      return NextResponse.json(
        { error: localizeRequestError(request, '请输入要提炼设计规范的网站网址') },
        { status: 400 }
      );
    }

    const wantAi = body.useAiEnhancement !== false;
    const vaultByok = !wantAi
      ? undefined
      : body.byok && (isLocalCliProvider(body.byok.provider) || body.byok.apiKey?.trim())
        ? body.byok
        : await getWorkspaceByokConfig(user.workspaceId);

    if (
      wantAi &&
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

    let effectiveUseAi = wantAi && Boolean(resolveModelRuntime(vaultByok));
    if (effectiveUseAi) {
      const currentUsage = await getPersistentWorkspaceUsage(user.workspaceId);
      if (isDailyRunQuotaExceeded(currentUsage)) {
        // Gracefully fall back to deterministic CSS extraction when daily LLM quota is reached
        effectiveUseAi = false;
      }
    }

    let llmUsageTokens = 0;
    const result = await extractDesignSystemFromWebsite(
      {
        ...body,
        locale: reqLocale,
        url: body.url.trim(),
        useAiEnhancement: effectiveUseAi,
        byok: effectiveUseAi ? vaultByok : undefined,
      },
      user.workspaceId,
      {
        onLlmUsage: ({ succeeded, estimatedTokens }) => {
          if (succeeded && estimatedTokens > 0) {
            llmUsageTokens = estimatedTokens;
          }
        },
      }
    );

    if (llmUsageTokens > 0) {
      await recordPersistentWorkspaceUsage(user.workspaceId, llmUsageTokens).catch(() => undefined);
    }

    if (
      !body.previewOnly &&
      (result.createdBrandKit || (result.createdResources && result.createdResources.length > 0))
    ) {
      publishWorkspaceResourcesUpdated(user.workspaceId, {
        action: 'url_extract_brand_kit_created',
        ...(result.createdBrandKit ? { brandKitId: result.createdBrandKit.id } : {}),
        senderUserId: user.id,
      });
    }

    return NextResponse.json(result, { status: body.previewOnly ? 200 : 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isClientErr =
      msg.includes('SSRF') ||
      msg.includes('格式不正确') ||
      msg.includes('仅支持') ||
      msg.includes('请输入') ||
      msg.includes('缺少有效主机名') ||
      msg.includes('不允许包含') ||
      msg.includes('不是网页 HTML') ||
      msg.includes('内容为空') ||
      msg.startsWith('Invalid');
    const isUpstreamErr = msg.includes('超时') || msg.includes('HTTP ') || msg.includes('fetch failed');
    const status = isClientErr ? 400 : isUpstreamErr ? 502 : 500;
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status });
  }
}
