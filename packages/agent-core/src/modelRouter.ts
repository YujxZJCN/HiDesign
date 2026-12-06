import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { generateText, type LanguageModelV1 } from 'ai';
import {
  getAiProviderLabel,
  isLocalCliProvider,
  LOCAL_CLI_DEFAULT_MODEL,
  type AiProviderId,
  type ByokConnectivityTestResult,
  type ByokProviderConfig,
  type CloudAiProviderId,
  type LocalCliProviderId,
} from '@hidesign/shared';
import { generateLocalCliText, normalizeExplicitCliModel } from './localCliRunner';
import { detectSingleLocalCliRuntime, getLocalCliAccessPolicy } from './localCliRuntime';
import { defaultResilientOutboundFetch, ensureHealthyNodeTlsStore } from './networkTransport';
import { assertSafeByokBaseUrl, createSafeByokFetch, validateByokBaseUrlSync } from './urlGuard';

export interface ResolvedModel {
  model: LanguageModelV1;
  provider: CloudAiProviderId;
  modelId: string;
  visionSupported: boolean;
}

export type ResolvedModelTarget =
  | ({ kind: 'cloud' } & ResolvedModel)
  | {
      kind: 'local-cli';
      provider: LocalCliProviderId;
      modelId: string;
      explicitModel?: string;
      visionSupported: boolean;
    };

// Valid 1x1 transparent PNG (68 bytes) used for real multimodal capability probing during connectivity tests
const VISION_PROBE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

interface ExtractedModelErrorContext {
  raw: string;
  lower: string;
  bestMessage: string;
  statusCode?: number;
  responseBody?: string;
  ssrfMessage?: string;
}

const SSRF_OR_URL_ERROR_RE = /ssrf|受限的|自定义 base url|重定向/i;

function parseBodyErrorSummary(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: unknown; code?: unknown } | string;
        message?: unknown;
        detail?: unknown;
      };
      if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
      if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
        return parsed.error.message.trim();
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
      if (typeof parsed.detail === 'string' && parsed.detail.trim()) return parsed.detail.trim();
    } catch {
      // fall back to truncated raw response body
    }
  }
  return trimmed.slice(0, 240);
}

function extractModelErrorContext(err: unknown): ExtractedModelErrorContext {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let statusCode: number | undefined;
  let responseBody: string | undefined;
  let ssrfMessage: string | undefined;

  const pushMsg = (msg: string) => {
    const trimmed = msg.trim();
    if (!trimmed) return;
    if (!messages.includes(trimmed)) {
      messages.push(trimmed);
    }
    if (!ssrfMessage && SSRF_OR_URL_ERROR_RE.test(trimmed)) {
      ssrfMessage = trimmed;
    }
  };

  const visit = (node: unknown, depth: number) => {
    if (node == null || depth > 6) return;
    if (typeof node === 'string') {
      pushMsg(node);
      return;
    }
    if (typeof node !== 'object') {
      pushMsg(String(node));
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);

    const obj = node as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      statusCode?: unknown;
      status?: unknown;
      responseBody?: unknown;
      cause?: unknown;
      lastError?: unknown;
      errors?: unknown;
    };

    if (typeof obj.statusCode === 'number' && Number.isInteger(obj.statusCode) && obj.statusCode >= 100 && statusCode === undefined) {
      statusCode = obj.statusCode;
    } else if (typeof obj.status === 'number' && Number.isInteger(obj.status) && obj.status >= 100 && statusCode === undefined) {
      statusCode = obj.status;
    }

    if (typeof obj.name === 'string' && /proxytunnelerror/i.test(obj.name)) {
      pushMsg(obj.name);
    }

    if (typeof obj.message === 'string') {
      pushMsg(obj.message);
    }

    if (typeof obj.code === 'string' && obj.code.trim()) {
      pushMsg(obj.code);
    }

    if (typeof obj.responseBody === 'string' && obj.responseBody.trim()) {
      if (responseBody === undefined) {
        responseBody = obj.responseBody.trim();
      }
      const summary = parseBodyErrorSummary(obj.responseBody);
      if (summary) pushMsg(summary);
    }

    if (obj.lastError !== undefined) {
      visit(obj.lastError, depth + 1);
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      visit(obj.errors[obj.errors.length - 1], depth + 1);
    }
    if (obj.cause !== undefined) {
      visit(obj.cause, depth + 1);
    }
  };

  visit(err, 0);

  const raw = messages.join(' | ');
  const bestMessage =
    messages.find((m) => !/^failed after \d+ attempts\.\s*last error:\s*$/i.test(m)) ||
    messages[0] ||
    '';

  return {
    raw,
    lower: raw.toLowerCase(),
    bestMessage,
    statusCode,
    responseBody,
    ssrfMessage,
  };
}

export function isImageUnsupportedError(err: unknown): boolean {
  const ctx = extractModelErrorContext(err);
  return /(image|vision|multimodal|image_url|content.?type|unsupported.*(part|media|content)|does not support.*image|cannot.*(read|process|accept).*image|invalid.*image)/i.test(
    ctx.raw
  );
}

/**
 * Determines whether the configured provider/model pair accepts multimodal image inputs.
 * Honors explicit/probed `explicitOverride` first; falls back to heuristic rules that allow
 * known multimodal families and custom relay aliases (e.g. `deepseek-flash`), while flagging
 * known strictly text-only models (e.g. `deepseek-chat`, `deepseek-reasoner`, `o1-mini`).
 */
export function isVisionCapableModel(
  provider: AiProviderId,
  modelId: string,
  explicitOverride?: boolean
): boolean {
  if (typeof explicitOverride === 'boolean') {
    return explicitOverride;
  }
  if (isLocalCliProvider(provider)) {
    return true;
  }
  const m = (modelId || '').toLowerCase();
  if (/(?:^|\/)(deepseek-(chat|reasoner|coder|r1|v3)|o1-mini|gpt-3\.5|text-|qwen-2\.5-coder)(?:$|:|-preview|-0\d)/i.test(m)) {
    return false;
  }
  if (
    provider === 'anthropic' ||
    provider === 'google' ||
    /claude|gemini|flash|gpt-(?:4o|4\.\d+|[5-9](?:\.\d+)?)|o3|o4|vision|vl|pixtral|glm-4\.?\d*v|doubao|kimi/i.test(m)
  ) {
    return true;
  }
  return provider !== 'deepseek';
}

export function formatModelErrorForUser(
  err: unknown,
  provider?: AiProviderId,
  modelId?: string
): { error: string; hint: string } {
  const ctx = extractModelErrorContext(err);
  const { raw, lower, bestMessage, statusCode, ssrfMessage } = ctx;

  if (isLocalCliProvider(provider)) {
    const cliName = getAiProviderLabel(provider);
    const loginCmd = provider === 'local-codex' ? 'codex login' : 'claude auth login';
    if (/hidesign_enable_local_cli|多租户|禁用宿主机本地/i.test(raw)) {
      return {
        error: (bestMessage || raw).slice(0, 220),
        hint: '本地 CLI 仅限单人本地环境或显式开启 HIDESIGN_ENABLE_LOCAL_CLI=true 后使用。',
      };
    }
    if (/enoent|not found|未找到本地|未在系统 path/i.test(lower)) {
      return {
        error: `未检测到 ${cliName} 可执行文件`,
        hint: `请先在本机安装对应 CLI 并确保在 PATH 中可用，完成后在终端运行 \`${loginCmd}\`。`,
      };
    }
    if (
      /not logged in|authentication_failed|oauth|unauthorized|401|login|session expired|api key/i.test(
        lower
      )
    ) {
      return {
        error: `${cliName} 尚未登录或本地授权已过期`,
        hint: `请在终端运行 \`${loginCmd}\` 重新授权，然后返回重试。`,
      };
    }
    if (/timeout|timed out|超时|econnrefused|enotfound|network/i.test(lower)) {
      return {
        error: `${cliName} 执行超时或网络连接异常`,
        hint: '请检查本机网络/代理配置，或打开右上角「模型配置」点击「测试连通性」排查。',
      };
    }
    if (/mcp|hidesign/i.test(lower) && /failed|error/i.test(lower)) {
      return {
        error: `${cliName} 未能正常连接本地设计工具通道`,
        hint: '请稍后重试；若持续出现，可在右上角「模型配置」中切换至其他模型。',
      };
    }
    return {
      error: (bestMessage || raw || `${cliName} 调用失败`).slice(0, 220),
      hint: `请打开右上角「模型配置」检查 ${cliName} 登录状态并运行连通性测试。`,
    };
  }

  if (ssrfMessage) {
    const cleanErr = ssrfMessage.slice(0, 220);
    const cleanLower = cleanErr.toLowerCase();
    if (/元数据|链路本地|169\.254|fd00:ec2::254/i.test(cleanLower)) {
      return {
        error: cleanErr,
        hint: '云元数据与链路本地地址出于安全策略始终禁止访问，请填写公开可访问的模型 API 地址。',
      };
    }
    if (/重定向次数过多|无效的重定向目标/i.test(cleanLower)) {
      return {
        error: cleanErr,
        hint: '目标接口返回了过多或无效的重定向，请直接填写最终的 https:// API 接口地址。',
      };
    }
    if (/格式不正确|仅支持 http:\/\/|凭据|缺少有效主机名/i.test(cleanLower)) {
      return {
        error: cleanErr,
        hint: '请填写完整的 https:// 模型接口地址（如 https://api.openai.com/v1），且不要在 URL 中嵌入账号或密码。',
      };
    }
    if (
      /本机或透明代理网关保留地址|允许自定义 base url 指向.*(?:fake-ip|198\.18\.0\.0\/15|fc00::\/18|fdfe:dcba:9876::\/48)/i.test(
        cleanLower
      )
    ) {
      return {
        error: cleanErr,
        hint: '请填写公开可访问的 https:// 域名接口地址，不要直接填写透明代理 Fake-IP 地址或代理网关地址。',
      };
    }
    if (/fake-ip|198\.18\.0\.0\/15|fc00::\/18|fdfe:dcba:9876::\/48|透明代理|基准测试保留地址段/i.test(cleanLower)) {
      return {
        error: cleanErr,
        hint: '检测到域名解析为透明代理 Fake-IP 地址段（常见于 Clash / Surge / Mihomo / Sing-box）；若服务端运行在 Docker 或代理网关后，请设置 HIDESIGN_ALLOW_FAKE_IP_PROXY=true，或切换代理为 Redir-Host / 直连模式。',
      };
    }
    return {
      error: cleanErr,
      hint: '请填写公开可访问的 https:// 模型接口地址；若为可信内网部署（如 Ollama），可由管理员设置 HIDESIGN_ALLOW_PRIVATE_BASE_URL=true。',
    };
  }

  if (
    statusCode === 407 ||
    /(?<!:)\b407\b|proxy authentication required|socks5.*authentication/i.test(lower)
  ) {
    return {
      error: '连接模型接口超时或网络不可达',
      hint: '代理服务器要求身份认证 (HTTP 407)：请检查 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY 中的代理账号与密码配置。',
    };
  }
  if (
    statusCode === undefined &&
    /proxytunnelerror|failed to connect to proxy|connecting to proxy|rejected connect to|proxy closed socket|socks5 connect|socks5 proxy/i.test(
      lower
    )
  ) {
    return {
      error: '连接模型接口超时或网络不可达',
      hint: '无法通过当前代理建立隧道连接：请检查本地/企业代理服务状态、代理端口与认证信息，或确认自定义 Base URL 可正常访问。',
    };
  }
  if (
    statusCode === 401 ||
    /(?<!:)\b401\b|unauthorized|unauthenticated|invalid.?api.?key|incorrect.?api.?key|authentication[_\s-]*(?:error|failed|failure)/i.test(
      lower
    )
  ) {
    return {
      error: `API Key 认证失败（${provider || '模型供应商'} 拒绝了当前密钥）`,
      hint: '请打开右上角「模型配置」检查 API Key 是否完整、是否与所选供应商匹配。',
    };
  }
  if (statusCode === 402 || /(?<!:)\b402\b|insufficient|credit|balance|billing|quota/i.test(lower)) {
    return {
      error: `模型账户余额不足或配额耗尽（${provider || 'provider'}）`,
      hint: '请检查该 API Key 对应的账户余额或账单限额。',
    };
  }
  if (statusCode === 403 || /(?<!:)\b403\b|forbidden|access denied|cloudflare|waf/i.test(lower)) {
    return {
      error: `上游接口拒绝访问 (403)`,
      hint: '请检查 API Key 权限、地区限制、网络代理节点或自定义 Base URL 是否被防火墙拦截。',
    };
  }
  if (statusCode === 404 || /(?<!:)\b404\b|model.?not.?found|does not exist/i.test(lower)) {
    return {
      error: `模型「${modelId || ''}」不存在或当前 Key 无权访问`,
      hint: '请确认模型名称拼写及自定义 Base URL 路径（部分中转站需要以 /v1 结尾）是否与所选供应商一致。',
    };
  }
  if (statusCode === 429 || /(?<!:)\b429\b|rate.?limit|too many requests/i.test(lower)) {
    return {
      error: '上游模型触发频率限制 (429)',
      hint: '请稍等几秒后点击「重试」，或切换到其他已配置模型。',
    };
  }
  if (/invalid json response|unexpected token '<'|<!doctype html|<html/i.test(lower)) {
    return {
      error: '自定义 Base URL 返回了非 JSON 响应（可能是网页地址或缺少 API 路径）',
      hint: '请确认自定义 Base URL 填写的是 API 接口根路径（如 https://api.openai.com/v1），而非站点首页。',
    };
  }
  if (
    (statusCode !== undefined && statusCode >= 500 && statusCode < 600) ||
    /(?<!:)\b50[0234]\b|bad gateway|service unavailable|gateway timeout/i.test(lower)
  ) {
    return {
      error: `上游模型服务暂时异常 (${statusCode || '5xx'})`,
      hint: '模型供应商或中转服务暂时不可用，请稍后重试或切换其他已配置模型。',
    };
  }
  if (/image|vision|multimodal|content.?type/i.test(lower)) {
    return {
      error: `当前模型「${modelId || ''}」不支持图片输入`,
      hint: '请移除参考图，或在右上角「模型配置」中切换支持多模态识图的模型。',
    };
  }
  if (
    /timeout|timed out|aborted|econnrefused|econnreset|etimedout|ehostunreach|enetunreach|enotfound|eai_again|eproto|socket hang up|fetch failed|cannot connect to api|cert_|self.?signed|unable to verify|unable to get local issuer|unable_to_get_issuer_cert|err_tls|err_ssl|tls handshake|tls connection|hostname\/ip does not match certificate|certificate has expired|proxytunnelerror|connecting to proxy|proxy connect|socks5/i.test(
      lower
    )
  ) {
    if (
      !/timed?\s*out|timeout/i.test(lower) &&
      /cert_|self.?signed|unable to verify|unable to get local issuer|unable_to_get_issuer_cert|err_tls_cert|hostname\/ip does not match certificate|certificate has expired/i.test(
        lower
      )
    ) {
      return {
        error: '连接模型接口超时或网络不可达',
        hint: '检测到 TLS 证书校验失败：请检查系统/代理根证书配置（可通过 NODE_EXTRA_CA_CERTS 指定自定义 CA），或确认自定义 Base URL 的 HTTPS 证书有效。',
      };
    }
    if (/enotfound|eai_again/i.test(lower)) {
      return {
        error: '连接模型接口超时或网络不可达',
        hint: '无法解析模型接口域名：请检查自定义 Base URL 域名拼写、本机 DNS 或网络代理配置。',
      };
    }
    return {
      error: '连接模型接口超时或网络不可达',
      hint: '请检查网络代理、TLS 证书或自定义 Base URL 是否可正常访问。',
    };
  }
  return {
    error: (bestMessage || (statusCode ? `模型接口请求失败 (HTTP ${statusCode})` : '模型接口调用失败')).slice(0, 220),
    hint: '可点击下方「重试」或打开「模型配置」运行连通性测试排查。',
  };
}

export function resolveCloudModel(byok?: ByokProviderConfig): ResolvedModel | null {
  const rawProvider: AiProviderId =
    byok?.provider ||
    (process.env.AI_DEFAULT_PROVIDER as AiProviderId | undefined) ||
    'openrouter';

  if (isLocalCliProvider(rawProvider)) {
    return null;
  }
  const provider: CloudAiProviderId = rawProvider;

  const apiKey =
    byok?.apiKey?.trim() ||
    (provider === 'openrouter'
      ? process.env.OPENROUTER_API_KEY
      : provider === 'anthropic'
        ? process.env.ANTHROPIC_API_KEY
        : provider === 'google'
          ? process.env.GOOGLE_GENERATIVE_AI_API_KEY
          : provider === 'deepseek'
            ? process.env.DEEPSEEK_API_KEY
            : process.env.OPENAI_API_KEY)?.trim() ||
    '';

  if (!apiKey) return null;

  const baseUrlCheck = validateByokBaseUrlSync(byok?.baseUrl);
  if (!baseUrlCheck.ok) {
    throw new Error(baseUrlCheck.error || '自定义 Base URL 未通过安全校验');
  }
  const safeBaseUrl = baseUrlCheck.normalizedUrl;

  const defaultModels: Record<CloudAiProviderId, string> = {
    openrouter: process.env.AI_DEFAULT_MODEL || 'anthropic/claude-sonnet-4',
    anthropic: 'claude-sonnet-4-20250514',
    google: 'gemini-2.5-flash',
    openai: 'gpt-4o',
    deepseek: 'deepseek-chat',
  };

  ensureHealthyNodeTlsStore();

  const modelId = byok?.model?.trim() || defaultModels[provider];
  const visionSupported = isVisionCapableModel(provider, modelId, byok?.visionSupported);
  const modelFetch = safeBaseUrl ? createSafeByokFetch() : defaultResilientOutboundFetch;

  if (provider === 'anthropic') {
    const anthropic = createAnthropic({
      apiKey,
      ...(safeBaseUrl ? { baseURL: safeBaseUrl } : {}),
      fetch: modelFetch,
    });
    return { model: anthropic(modelId), provider, modelId, visionSupported };
  }

  if (provider === 'google') {
    const google = createGoogleGenerativeAI({
      apiKey,
      ...(safeBaseUrl ? { baseURL: safeBaseUrl } : {}),
      fetch: modelFetch,
    });
    return { model: google(modelId), provider, modelId, visionSupported };
  }

  if (provider === 'openrouter') {
    const openrouter = createOpenAI({
      apiKey,
      baseURL: safeBaseUrl || 'https://openrouter.ai/api/v1',
      compatibility: 'compatible',
      fetch: modelFetch,
    });
    return { model: openrouter(modelId), provider, modelId, visionSupported };
  }

  if (provider === 'deepseek') {
    const deepseek = createOpenAI({
      apiKey,
      baseURL: safeBaseUrl || 'https://api.deepseek.com/v1',
      compatibility: 'compatible',
      fetch: modelFetch,
    });
    return { model: deepseek(modelId), provider, modelId, visionSupported };
  }

  const openai = createOpenAI({
    apiKey,
    ...(safeBaseUrl ? { baseURL: safeBaseUrl } : {}),
    fetch: modelFetch,
  });
  return { model: openai(modelId), provider, modelId, visionSupported };
}

/**
 * Resolves either a configured cloud API model OR an authorized local CLI runtime
 * (`local-codex` / `local-claude`) subject to local-only / non-multitenant security gating.
 */
export function resolveModelRuntime(byok?: ByokProviderConfig): ResolvedModelTarget | null {
  if (byok && isLocalCliProvider(byok.provider)) {
    const policy = getLocalCliAccessPolicy();
    if (!policy.allowed) return null;
    const modelId = (byok.model || '').trim() || LOCAL_CLI_DEFAULT_MODEL;
    const explicitModel =
      modelId.toLowerCase() === LOCAL_CLI_DEFAULT_MODEL ? undefined : modelId;
    return {
      kind: 'local-cli',
      provider: byok.provider,
      modelId,
      explicitModel,
      visionSupported: isVisionCapableModel(byok.provider, modelId, byok.visionSupported),
    };
  }

  const cloud = resolveCloudModel(byok);
  if (!cloud) return null;
  return { kind: 'cloud', ...cloud };
}

/**
 * Verifies API Key / Local CLI runtime availability AND probes real multimodal image support
 * with a tiny 68-byte 1x1 PNG so custom relays, aliases, and local CLIs are classified
 * accurately from live behavior rather than static model-name guessing.
 */
export async function testModelConnectivity(
  byok?: ByokProviderConfig
): Promise<ByokConnectivityTestResult> {
  const provider: AiProviderId = byok?.provider || 'openrouter';

  if (isLocalCliProvider(provider)) {
    const modelId = (byok?.model || '').trim() || LOCAL_CLI_DEFAULT_MODEL;
    const defaultVision = isVisionCapableModel(provider, modelId, byok?.visionSupported);
    const defaultSource: 'manual' | 'heuristic' =
      typeof byok?.visionSupported === 'boolean' ? 'manual' : 'heuristic';

    const policy = getLocalCliAccessPolicy();
    if (!policy.allowed) {
      return {
        ok: false,
        provider,
        model: modelId,
        visionSupported: defaultVision,
        visionSource: defaultSource,
        error: policy.reason || '当前环境已禁用本地 CLI 接入',
        hint: '服务端已通过 HIDESIGN_ENABLE_LOCAL_CLI=false 关闭宿主机 CLI；如需在本地或自托管环境启用，请移除该项或设为 HIDESIGN_ENABLE_LOCAL_CLI=true。',
      };
    }

    try {
      normalizeExplicitCliModel(modelId);
    } catch (modelErr) {
      return {
        ok: false,
        provider,
        model: modelId,
        visionSupported: defaultVision,
        visionSource: defaultSource,
        error: modelErr instanceof Error ? modelErr.message : '无效的模型名称',
        hint: '请留空使用 CLI 默认模型，或填写合法的模型名称（如 sonnet、opus、gpt-5.4）。',
      };
    }

    const runtime = await detectSingleLocalCliRuntime(provider);
    if (!runtime.installed) {
      return {
        ok: false,
        provider,
        model: modelId,
        visionSupported: defaultVision,
        visionSource: defaultSource,
        error: `未检测到 ${runtime.label}（缺少 \`${runtime.binary}\` 命令）`,
        hint: runtime.loginHint,
      };
    }
    if (!runtime.authenticated) {
      return {
        ok: false,
        provider,
        model: modelId,
        visionSupported: defaultVision,
        visionSource: defaultSource,
        error: `${runtime.label} 尚未登录`,
        hint: runtime.loginHint,
      };
    }

    const start = Date.now();
    try {
      // Single multimodal 1x1 PNG probe verifies BOTH live connectivity AND vision support in one CLI spawn (~2x faster).
      // Only falls back to a text-only call if the model explicitly rejects image inputs.
      try {
        const res = await generateLocalCliText({
          provider,
          model: modelId,
          prompt: 'Reply with a single word: OK',
          images: [{ bytes: VISION_PROBE_PNG_BYTES, mimeType: 'image/png' }],
          timeoutMs: 35_000,
        });
        return {
          ok: true,
          provider,
          model: modelId,
          visionSupported: true,
          visionSource: 'probed',
          latencyMs: Date.now() - start,
          replyPreview: res.text.trim().slice(0, 40) || 'OK',
        };
      } catch (firstErr) {
        if (!isImageUnsupportedError(firstErr)) {
          throw firstErr;
        }
        const textRes = await generateLocalCliText({
          provider,
          model: modelId,
          prompt: 'Reply with a single word: OK',
          timeoutMs: 35_000,
        });
        return {
          ok: true,
          provider,
          model: modelId,
          visionSupported: false,
          visionSource: 'probed',
          latencyMs: Date.now() - start,
          replyPreview: textRes.text.trim().slice(0, 40) || 'OK',
        };
      }
    } catch (err) {
      const diag = formatModelErrorForUser(err, provider, modelId);
      return {
        ok: false,
        provider,
        model: modelId,
        visionSupported: defaultVision,
        visionSource: defaultSource,
        latencyMs: Date.now() - start,
        error: diag.error,
        hint: diag.hint,
      };
    }
  }

  if (byok?.baseUrl?.trim()) {
    try {
      await assertSafeByokBaseUrl(byok.baseUrl);
    } catch (urlErr) {
      const diag = formatModelErrorForUser(urlErr, provider, byok?.model);
      return {
        ok: false,
        provider,
        model: byok?.model || '',
        visionSupported: isVisionCapableModel(provider, byok?.model || '', byok?.visionSupported),
        visionSource: typeof byok?.visionSupported === 'boolean' ? 'manual' : 'heuristic',
        error: diag.error,
        hint: diag.hint,
      };
    }
  }

  let resolved: ResolvedModel | null;
  try {
    resolved = resolveCloudModel(byok);
  } catch (urlErr) {
    const diag = formatModelErrorForUser(urlErr, provider, byok?.model);
    return {
      ok: false,
      provider,
      model: byok?.model || '',
      visionSupported: isVisionCapableModel(provider, byok?.model || '', byok?.visionSupported),
      visionSource: typeof byok?.visionSupported === 'boolean' ? 'manual' : 'heuristic',
      error: diag.error,
      hint: diag.hint,
    };
  }
  if (!resolved) {
    return {
      ok: false,
      provider,
      model: byok?.model || '',
      visionSupported: isVisionCapableModel(provider, byok?.model || '', byok?.visionSupported),
      visionSource: typeof byok?.visionSupported === 'boolean' ? 'manual' : 'heuristic',
      error: '未检测到可用的 API Key',
      hint: '请先填入 API Key 或保存至服务端密钥保险箱后再测试。',
    };
  }

  const start = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await generateText({
      model: resolved.model,
      prompt: 'Reply with a single word: OK',
      maxTokens: 12,
      maxRetries: 1,
      abortSignal: controller.signal,
    });
    const textLatencyMs = Date.now() - start;

    // Live 1x1 PNG multimodal probe (68 bytes) to ground-truth vision capability
    let visionSupported = resolved.visionSupported;
    let visionSource: 'probed' | 'manual' | 'heuristic' =
      typeof byok?.visionSupported === 'boolean' ? 'manual' : 'heuristic';

    const probeController = new AbortController();
    const probeTimeout = setTimeout(() => probeController.abort(), 15000);
    try {
      await generateText({
        model: resolved.model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Reply OK' },
              { type: 'image', image: VISION_PROBE_PNG_BYTES, mimeType: 'image/png' },
            ],
          },
        ],
        maxTokens: 8,
        maxRetries: 0,
        abortSignal: probeController.signal,
      });
      visionSupported = true;
      visionSource = 'probed';
    } catch (probeErr) {
      const probeCtx = extractModelErrorContext(probeErr);
      if (
        isImageUnsupportedError(probeErr) ||
        probeCtx.statusCode === 400 ||
        /400|bad request|invalid/i.test(probeCtx.raw)
      ) {
        visionSupported = false;
        visionSource = 'probed';
      }
      // If probe timed out or hit 429 rate-limit, keep existing heuristic/manual fallback
    } finally {
      clearTimeout(probeTimeout);
    }

    return {
      ok: true,
      provider: resolved.provider,
      model: resolved.modelId,
      visionSupported,
      visionSource,
      latencyMs: textLatencyMs,
      replyPreview: res.text.trim().slice(0, 40) || 'OK',
    };
  } catch (err) {
    const diag = formatModelErrorForUser(err, resolved.provider, resolved.modelId);
    return {
      ok: false,
      provider: resolved.provider,
      model: resolved.modelId,
      visionSupported: resolved.visionSupported,
      visionSource: typeof byok?.visionSupported === 'boolean' ? 'manual' : 'heuristic',
      latencyMs: Date.now() - start,
      error: diag.error,
      hint: diag.hint,
    };
  } finally {
    clearTimeout(timeout);
  }
}
