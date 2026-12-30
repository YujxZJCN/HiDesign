import { NextResponse } from 'next/server';
import {
  assertSafeByokBaseUrl,
  formatModelErrorForUser,
  getLocalCliAccessPolicy,
  isVisionCapableModel,
  normalizeExplicitCliModel,
} from '@hidesign/agent-core';
import {
  activateWorkspaceSavedModel,
  deleteWorkspaceByokSecret,
  deleteWorkspaceSavedModel,
  getWorkspaceByokStatus,
  resolveRequestUser,
  saveWorkspaceByokSecret,
  updateWorkspaceModelRouting,
  type ModelRoutingUpdatePatch,
} from '@hidesign/db';
import {
  isAiProviderId,
  isLocalCliProvider,
  LOCAL_CLI_DEFAULT_MODEL,
  type AiProviderId,
  type ByokVaultStatus,
} from '@hidesign/shared';
import { checkWorkspacePermission, localizeRequestError } from '../../../../src/lib/authz';
import {
  API_BODY_LIMIT_AUTH_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

function enrichVault(v: ByokVaultStatus): ByokVaultStatus {
  if (!v.configured || !v.provider || !v.model) return v;
  return {
    ...v,
    visionSupported: isVisionCapableModel(v.provider, v.model, v.visionOverride),
    savedModels: (v.savedModels || []).map((m) => ({
      ...m,
      visionSupported: isVisionCapableModel(m.provider, m.model, m.visionOverride),
    })),
  };
}

export async function GET(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const vault = await getWorkspaceByokStatus(user.workspaceId);
  return NextResponse.json({ vault: enrichVault(vault) });
}

export async function POST(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'vault:manage', request);
    if (denied) return denied;
    const parsedBody = await readJsonBodyWithLimit<Record<string, unknown>>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: 'Invalid JSON body',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;
    const rawProvider = body.provider;
    let provider: AiProviderId = 'openrouter';
    if (rawProvider !== undefined && rawProvider !== null && rawProvider !== '') {
      if (typeof rawProvider !== 'string' || !isAiProviderId(rawProvider)) {
        return NextResponse.json({ error: localizeRequestError(request, '不支持的模型供应商') }, { status: 400 });
      }
      provider = rawProvider;
    }
    if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
      return NextResponse.json({ error: localizeRequestError(request, '模型名称格式不正确') }, { status: 400 });
    }
    if (body.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== 'string') {
      return NextResponse.json({ error: localizeRequestError(request, 'API Key 格式不正确') }, { status: 400 });
    }
    if (body.baseUrl !== undefined && body.baseUrl !== null && typeof body.baseUrl !== 'string') {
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
      body.editingModelId !== undefined &&
      body.editingModelId !== null &&
      typeof body.editingModelId !== 'string'
    ) {
      return NextResponse.json({ error: localizeRequestError(request, '目标模型 ID 格式不正确') }, { status: 400 });
    }
    if (
      body.setAsDefault !== undefined &&
      body.setAsDefault !== null &&
      typeof body.setAsDefault !== 'boolean'
    ) {
      return NextResponse.json({ error: localizeRequestError(request, '请求格式不正确') }, { status: 400 });
    }

    const isLocal = isLocalCliProvider(provider);

    if (isLocal) {
      const policy = getLocalCliAccessPolicy();
      if (!policy.allowed) {
        return NextResponse.json(
          { error: localizeRequestError(request, policy.reason || '当前环境已禁用本地 CLI 接入') },
          { status: 403 }
        );
      }
    }

    const model = ((body.model as string | undefined) || '').trim() || (isLocal ? LOCAL_CLI_DEFAULT_MODEL : '');
    if (!model) {
      return NextResponse.json({ error: localizeRequestError(request, '请填写模型名称') }, { status: 400 });
    }
    if (isLocal) {
      normalizeExplicitCliModel(model);
    }
    let safeBaseUrl: string | undefined;
    if (!isLocal) {
      try {
        safeBaseUrl = await assertSafeByokBaseUrl(body.baseUrl as string | undefined);
      } catch (urlErr) {
        const diag = formatModelErrorForUser(urlErr, provider, model);
        return NextResponse.json(
          {
            error: localizeRequestError(request, diag.error),
            hint: diag.hint ? localizeRequestError(request, diag.hint) : undefined,
          },
          { status: 400 }
        );
      }
    }
    const editingModelId =
      typeof body.editingModelId === 'string' && body.editingModelId.trim()
        ? body.editingModelId.trim()
        : undefined;
    const setAsDefault =
      typeof body.setAsDefault === 'boolean' ? body.setAsDefault : undefined;
    const vault = await saveWorkspaceByokSecret(
      user.workspaceId,
      {
        provider,
        model,
        apiKey: isLocal ? '' : (body.apiKey as string | undefined) || '',
        baseUrl: safeBaseUrl,
        visionSupported:
          typeof body.visionSupported === 'boolean' ? body.visionSupported : undefined,
      },
      editingModelId !== undefined || setAsDefault !== undefined
        ? {
            ...(editingModelId ? { editingModelId } : {}),
            ...(setAsDefault !== undefined ? { setAsDefault } : {}),
          }
        : undefined
    );
    return NextResponse.json({ vault: enrichVault(vault) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.includes('HIDESIGN_ENCRYPTION_KEY') ? 500 : 400;
    return NextResponse.json({ error: localizeRequestError(request, msg) }, { status });
  }
}

export async function PATCH(request: Request) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'vault:manage', request);
    if (denied) return denied;
    const parsedBody = await readJsonBodyWithLimit<{
      modelId?: unknown;
      routing?: ModelRoutingUpdatePatch;
    }>(request, {
      maxBytes: API_BODY_LIMIT_AUTH_BYTES,
      invalidBodyError: 'Invalid JSON body',
    });
    if (!parsedBody.ok) return parsedBody.response;
    const body = parsedBody.data;

    if (body.routing && typeof body.routing === 'object' && !Array.isArray(body.routing)) {
      const patch: ModelRoutingUpdatePatch = {};
      if ('fastModelId' in body.routing) {
        patch.fastModelId =
          typeof body.routing.fastModelId === 'string' ? body.routing.fastModelId.trim() || null : null;
      }
      if ('flagshipModelId' in body.routing) {
        patch.flagshipModelId =
          typeof body.routing.flagshipModelId === 'string'
            ? body.routing.flagshipModelId.trim() || null
            : null;
      }
      if (typeof body.routing.autoFailoverEnabled === 'boolean') {
        patch.autoFailoverEnabled = body.routing.autoFailoverEnabled;
      }
      const updatedVault = await updateWorkspaceModelRouting(user.workspaceId, patch);
      if (!updatedVault) {
        return NextResponse.json({ error: localizeRequestError(request, '尚未保存任何模型配置') }, { status: 404 });
      }
      return NextResponse.json({ vault: enrichVault(updatedVault) });
    }

    const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    if (!modelId) {
      return NextResponse.json({ error: localizeRequestError(request, '缺少目标模型 ID') }, { status: 400 });
    }
    const targetProvider = modelId.split('::')[0];
    if (isLocalCliProvider(targetProvider)) {
      const policy = getLocalCliAccessPolicy();
      if (!policy.allowed) {
        return NextResponse.json(
          { error: localizeRequestError(request, policy.reason || '当前环境已禁用本地 CLI 接入') },
          { status: 403 }
        );
      }
    }
    const vault = await activateWorkspaceSavedModel(user.workspaceId, modelId);
    if (!vault) {
      return NextResponse.json({ error: localizeRequestError(request, '未找到对应的已保存模型') }, { status: 404 });
    }
    return NextResponse.json({ vault: enrichVault(vault) });
  } catch (err) {
    return NextResponse.json(
      { error: localizeRequestError(request, err instanceof Error ? err.message : String(err)) },
      { status: 400 }
    );
  }
}

export async function DELETE(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const denied = checkWorkspacePermission(user, 'vault:manage', request);
  if (denied) return denied;
  const url = new URL(request.url);
  const modelId = url.searchParams.get('modelId')?.trim();
  if (modelId) {
    const vault = await deleteWorkspaceSavedModel(user.workspaceId, modelId);
    return NextResponse.json({ vault: enrichVault(vault) });
  }
  await deleteWorkspaceByokSecret(user.workspaceId);
  return NextResponse.json({ vault: { configured: false } });
}
