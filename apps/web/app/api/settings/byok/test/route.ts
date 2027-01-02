import { NextResponse } from 'next/server';
import {
  assertSafeByokBaseUrl,
  checkRateLimit,
  formatModelErrorForUser,
  testModelConnectivity,
} from '@hidesign/agent-core';
import {
  getWorkspaceByokConfig,
  recordPersistentWorkspaceUsage,
  resolveRequestUser,
} from '@hidesign/db';
import {
  isAiProviderId,
  isLocalCliProvider,
  type AiProviderId,
  type ByokProviderConfig,
  type UsageSummaryRecord,
} from '@hidesign/shared';
import { resolveEffectiveByokForTest } from '../../../../../src/lib/byokTestUtils';
import { checkWorkspacePermission, localizeRequestError } from '../../../../../src/lib/authz';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../../src/lib/requestBodyLimit';
import { extractClientIp } from '../../../../../src/lib/requestClientIp';

export const dynamic = 'force-dynamic';

function getByokTestRateLimitPerMin(): number {
  const parsed = Number(process.env.HIDESIGN_BYOK_TEST_RATE_LIMIT_PER_MIN || 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 10;
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'vault:manage', request);
    if (denied) return denied;

    const clientIp = extractClientIp(request);
    const limitPerMin = getByokTestRateLimitPerMin();
    const [wsRl, ipRl] = await Promise.all([
      checkRateLimit(`byok-test:${user.workspaceId}`, limitPerMin, 60),
      checkRateLimit(`byok-test-ip:${clientIp}`, Math.max(limitPerMin * 2, 20), 60),
    ]);
    if (!wsRl.allowed || !ipRl.allowed) {
      const blocked = !wsRl.allowed ? wsRl : ipRl;
      const retryAfter = Math.max(1, blocked.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        {
          error: localizeRequestError(request, '测试连接过于频繁，请稍后再试'),
          result: {
            ok: false,
            provider: 'openrouter',
            model: '',
            visionSupported: false,
            error: localizeRequestError(request, `测试连接过于频繁，请 ${retryAfter} 秒后再试`),
          },
        },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': String(blocked.limit),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    const parsedBody = await readJsonBodyWithLimit<Record<string, unknown>>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: 'Invalid JSON body',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const rawObj = parsedBody.data;
    let validatedProvider: AiProviderId | undefined;
    if (rawObj.provider !== undefined && rawObj.provider !== null && rawObj.provider !== '') {
      if (typeof rawObj.provider !== 'string' || !isAiProviderId(rawObj.provider)) {
        return NextResponse.json({ error: localizeRequestError(request, '不支持的模型供应商') }, { status: 400 });
      }
      validatedProvider = rawObj.provider;
    }
    if (rawObj.model !== undefined && rawObj.model !== null && typeof rawObj.model !== 'string') {
      return NextResponse.json({ error: localizeRequestError(request, '模型名称格式不正确') }, { status: 400 });
    }
    if (rawObj.apiKey !== undefined && rawObj.apiKey !== null && typeof rawObj.apiKey !== 'string') {
      return NextResponse.json({ error: localizeRequestError(request, 'API Key 格式不正确') }, { status: 400 });
    }
    if (rawObj.baseUrl !== undefined && rawObj.baseUrl !== null && typeof rawObj.baseUrl !== 'string') {
      return NextResponse.json(
        {
          error: localizeRequestError(
            request,
            '自定义 Base URL 格式不正确，请填写完整的 http(s):// 地址'
          ),
          hint: localizeRequestError(
            request,
            '请填写完整的 https:// 模型接口地址（如 https://api.openai.com/v1），且不要在 URL 中嵌入账号或密码。'
          ),
        },
        { status: 400 }
      );
    }
    if (
      rawObj.editingModelId !== undefined &&
      rawObj.editingModelId !== null &&
      typeof rawObj.editingModelId !== 'string'
    ) {
      return NextResponse.json({ error: localizeRequestError(request, '目标模型 ID 格式不正确') }, { status: 400 });
    }
    const body: Partial<ByokProviderConfig> = {
      provider: validatedProvider,
      model: typeof rawObj.model === 'string' ? rawObj.model : undefined,
      apiKey: typeof rawObj.apiKey === 'string' ? rawObj.apiKey : undefined,
      baseUrl: typeof rawObj.baseUrl === 'string' ? rawObj.baseUrl : undefined,
      visionSupported:
        typeof rawObj.visionSupported === 'boolean' ? rawObj.visionSupported : undefined,
    };
    const editingModelId =
      typeof rawObj.editingModelId === 'string' && rawObj.editingModelId.trim()
        ? rawObj.editingModelId.trim()
        : undefined;
    const saved = await getWorkspaceByokConfig(user.workspaceId, {
      provider: body.provider,
      model: body.model,
      baseUrl: body.baseUrl,
      ...(editingModelId ? { editingModelId } : {}),
    });
    const effectiveTestProvider = body.provider || 'openrouter';
    if (
      editingModelId &&
      !saved &&
      !isLocalCliProvider(effectiveTestProvider) &&
      !(body.apiKey || '').trim()
    ) {
      const staleErr = localizeRequestError(request, '该模型已被修改或移除，请重新打开后再试');
      return NextResponse.json({
        result: {
          ok: false,
          provider: effectiveTestProvider,
          model: (body.model || '').trim(),
          visionSupported: false,
          error: staleErr,
        },
      });
    }
    const resolved = resolveEffectiveByokForTest(body, saved);

    if (!resolved.ok) {
      return NextResponse.json({
        result: {
          ok: false,
          provider: resolved.provider,
          model: resolved.model,
          visionSupported: false,
          error: localizeRequestError(request, resolved.error),
          hint: localizeRequestError(request, resolved.hint),
        },
      });
    }

    if (!isLocalCliProvider(resolved.config.provider) && resolved.config.baseUrl?.trim()) {
      try {
        await assertSafeByokBaseUrl(resolved.config.baseUrl);
      } catch (urlErr) {
        const diag = formatModelErrorForUser(
          urlErr,
          resolved.config.provider,
          resolved.config.model
        );
        const localizedErr = localizeRequestError(request, diag.error);
        const localizedHint = diag.hint ? localizeRequestError(request, diag.hint) : undefined;
        return NextResponse.json(
          {
            error: localizedErr,
            hint: localizedHint,
            result: {
              ok: false,
              provider: resolved.config.provider,
              model: resolved.config.model,
              visionSupported: false,
              error: localizedErr,
              hint: localizedHint,
            },
          },
          { status: 400 }
        );
      }
    }

    const result = await testModelConnectivity(resolved.config);
    let usage: UsageSummaryRecord | undefined;
    if (result.ok) {
      usage = await recordPersistentWorkspaceUsage(user.workspaceId, 32).catch(() => undefined);
    }
    return NextResponse.json(usage ? { result, usage } : { result });
  } catch (err) {
    return NextResponse.json(
      {
        result: {
          ok: false,
          provider: 'openrouter',
          model: '',
          visionSupported: false,
          error: localizeRequestError(
            request,
            err instanceof Error ? err.message : String(err)
          ),
        },
      },
      { status: 500 }
    );
  }
}
