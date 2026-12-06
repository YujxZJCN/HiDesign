import {
  isLocalCliProvider,
  LOCAL_CLI_DEFAULT_MODEL,
  type ByokProviderConfig,
} from '@hidesign/shared';

export type ResolvedByokTestConfig =
  | { ok: true; config: ByokProviderConfig }
  | { ok: false; provider: ByokProviderConfig['provider']; model: string; error: string; hint: string };

/**
 * Resolves the effective BYOK / Local CLI config for `/api/settings/byok/test` without ever leaking
 * one provider's saved baseUrl, apiKey, or visionOverride onto a different provider.
 */
export function resolveEffectiveByokForTest(
  body: Partial<ByokProviderConfig>,
  saved?: ByokProviderConfig
): ResolvedByokTestConfig {
  const effectiveProvider = body.provider || saved?.provider || 'openrouter';
  const sameProviderAsSaved = Boolean(saved && saved.provider === effectiveProvider);

  if (isLocalCliProvider(effectiveProvider)) {
    const effectiveModel =
      body.model?.trim() ||
      (sameProviderAsSaved ? saved?.model?.trim() : '') ||
      LOCAL_CLI_DEFAULT_MODEL;
    const sameModelAsSaved = Boolean(sameProviderAsSaved && saved?.model === effectiveModel);
    return {
      ok: true,
      config: {
        provider: effectiveProvider,
        model: effectiveModel,
        apiKey: '',
        baseUrl: undefined,
        visionSupported:
          typeof body.visionSupported === 'boolean'
            ? body.visionSupported
            : sameModelAsSaved
              ? saved?.visionSupported
              : undefined,
      },
    };
  }

  const effectiveModel =
    body.model?.trim() || (sameProviderAsSaved ? saved?.model?.trim() : '') || '';
  if (!effectiveModel) {
    return {
      ok: false,
      provider: effectiveProvider,
      model: '',
      error: '请先填写要测试的模型名称',
      hint: '输入完整的模型 ID 后再运行连通性测试。',
    };
  }
  const sameModelAsSaved = Boolean(sameProviderAsSaved && saved?.model === effectiveModel);

  // Honor explicit baseUrl (including empty string "") so clearing or switching providers never leaks another provider's endpoint
  const effectiveBaseUrl =
    typeof body.baseUrl === 'string'
      ? body.baseUrl.trim() || undefined
      : sameProviderAsSaved
        ? saved?.baseUrl
        : undefined;

  // Only reuse saved encrypted key when staying on the same provider OR explicitly using a custom proxy baseUrl
  // Never inherit an empty/keyless local CLI entry onto a cloud provider
  const savedHasCloudKey = Boolean(saved && !isLocalCliProvider(saved.provider) && saved.apiKey);
  const bodyApiKey = body.apiKey?.trim() || '';
  const canReuseSavedKey = Boolean(savedHasCloudKey && (sameProviderAsSaved || effectiveBaseUrl));
  const effectiveApiKey = bodyApiKey || (canReuseSavedKey ? saved!.apiKey : '');

  if (!effectiveApiKey && savedHasCloudKey && !sameProviderAsSaved && !effectiveBaseUrl) {
    return {
      ok: false,
      provider: effectiveProvider,
      model: effectiveModel,
      error: '切换至新供应商时，请填写对应供应商的 API Key',
      hint: '如需通过同一聚合中转代理密钥调用，请同时填写自定义 Base URL。',
    };
  }

  return {
    ok: true,
    config: {
      provider: effectiveProvider,
      model: effectiveModel,
      apiKey: effectiveApiKey,
      baseUrl: effectiveBaseUrl,
      visionSupported:
        typeof body.visionSupported === 'boolean'
          ? body.visionSupported
          : sameModelAsSaved
            ? saved?.visionSupported
            : undefined,
    },
  };
}
