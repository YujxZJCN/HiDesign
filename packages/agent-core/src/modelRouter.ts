import { AsyncLocalStorage } from 'node:async_hooks';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import {
  generateText,
  type LanguageModelV1,
  type LanguageModelV1CallOptions,
  type LanguageModelV1StreamPart,
} from 'ai';
import {
  getAiProviderLabel,
  isLocalCliProvider,
  LOCAL_CLI_DEFAULT_MODEL,
  type AgentRunRequest,
  type AiProviderId,
  type ByokConnectivityTestResult,
  type ByokProviderConfig,
  type CloudAiProviderId,
  type LocalCliProviderId,
  type SavedModelProfile,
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
  baseUrl?: string;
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
 * Returns an explicit model-family `maxTokens` target for agent code/prototype streaming so
 * `@ai-sdk/anthropic` (default 4096) and DeepSeek official endpoints (default 4096) never
 * prematurely truncate 20–45 KB Stage 3 HTML tool calls.
 */
export function resolveRecommendedMaxOutputTokens(
  provider: AiProviderId | string,
  modelId: string
): number {
  const m = (modelId || '').trim().toLowerCase();
  const p = (provider || '').trim().toLowerCase();

  // 1. Anthropic Claude family (direct or via OpenRouter / custom gateway)
  if (p === 'anthropic' || m.includes('claude')) {
    // Legacy Claude 3.0 (not 3.5 / 3.7) caps output at 4096
    if (/claude-3-(?:opus|sonnet|haiku)(?!-5|-7)/i.test(m)) {
      return 4096;
    }
    // Claude 3.5 Sonnet / Haiku standard output cap without 128k beta is 8192
    if (/claude-3[.-]5/i.test(m)) {
      return 8192;
    }
    // Claude 3.7 Sonnet
    if (/claude-3[.-]7/i.test(m)) {
      return 16384;
    }
    // Claude 4 / 4.1 / 4.5+ (Opus 4 max output is 32000; Sonnet 4 / Haiku 4.5 max output is 64000 -> 24576–32000 is safe without hitting 32768 > 32000)
    if (/opus-4|4-opus/i.test(m)) {
      return 24576;
    }
    return 32000;
  }

  // 2. DeepSeek family
  if (p === 'deepseek' || m.includes('deepseek')) {
    // deepseek-reasoner / R1 includes CoT tokens inside max_tokens and supports >= 32K output
    if (/reasoner|(?:^|[/-])r1(?:$|[/-]|:)/i.test(m)) {
      return 16384;
    }
    // deepseek-chat / V3 official API valid range is [1, 8192] (default 4096 if omitted)
    return 8192;
  }

  // 3. Google Gemini family
  if (p === 'google' || m.includes('gemini')) {
    if (/gemini-(?:2\.5|[3-9])/i.test(m)) {
      return 32768;
    }
    if (/gemini-(?:1\.5|2\.0)/i.test(m)) {
      return 8192;
    }
    if (/gemini-1\.0|gemini-pro$/i.test(m)) {
      return 4096;
    }
    return 16384;
  }

  // 4. OpenAI family
  if (
    p === 'openai' ||
    m.includes('gpt-') ||
    /(?:^|\/)(?:o1|o3|o4|chatgpt)/i.test(m)
  ) {
    if (/gpt-(?:3\.5|4-turbo|4-\d{4}|4$)/i.test(m)) {
      return 4096;
    }
    if (/gpt-(?:4\.1|[5-9])|(?:^|\/)(?:o1|o3|o4)/i.test(m)) {
      return 32768;
    }
    // gpt-4o / chatgpt-4o / gpt-4.5 support 16384 max output tokens
    return 16384;
  }

  // 5. General OpenRouter / third-party models (automatic HTTP 400 halving handles lower gateway caps)
  return 16384;
}

export function isMaxTokensInvalidError(err: unknown): boolean {
  const ctx = extractModelErrorContext(err);
  if (
    ctx.statusCode !== undefined &&
    ctx.statusCode !== 400 &&
    ctx.statusCode !== 422
  ) {
    return false;
  }
  return /(max_tokens|max_completion_tokens|max_output_tokens|maxoutputtokens|maxtokens|maximum\s+allowed\s+number\s+of\s+output\s+tokens|maximum\s+output\s+tokens|completion\s+tokens.*(?:at\s+most|exceed|maximum|too\s+large|limit)|in\s+the\s+completion\))/i.test(
    ctx.raw
  );
}

export function extractSuggestedMaxTokensCap(
  err: unknown,
  attemptedMaxTokens: number
): number | undefined {
  const ctx = extractModelErrorContext(err);
  const text = ctx.raw;

  // Case 1: Context window budget exceeded: "maximum context length is 32768 tokens. However, you requested ... (15424 in the messages, 24576 in the completion)"
  const ctxMatch = text.match(
    /maximum\s+context\s+length\s+is\s+(\d+)\s+tokens[\s\S]*?\((\d+)\s+in\s+the\s+messages/i
  );
  if (ctxMatch) {
    const ctxLimit = Number(ctxMatch[1]);
    const msgTokens = Number(ctxMatch[2]);
    if (Number.isFinite(ctxLimit) && Number.isFinite(msgTokens) && ctxLimit > msgTokens + 512) {
      const budget = ctxLimit - msgTokens - 256;
      if (budget >= 1024 && budget < attemptedMaxTokens) {
        return budget;
      }
    }
  }

  // Case 2: Explicit output token cap in gateway message:
  // e.g. "valid range of max_tokens is [1, 8192]", "Expected a value <= 8192", "32000 > 16384, which is the maximum", "at most 4096 completion tokens"
  const explicitPatterns = [
    /\[\s*\d+\s*,\s*(\d+)\s*\]/i,
    /(?:<=|at\s+most|maximum(?:\s+value|\s+of)?(?:\s+is)?|less\s+than\s+or\s+equal\s+to)\s+(\d{3,6})\b/i,
    /\b\d{3,6}\s*>\s*(\d{3,6})\b/,
    /supports\s+at\s+most\s+(\d{3,6})\b/i,
  ];
  for (const re of explicitPatterns) {
    const m = text.match(re);
    if (m) {
      const cap = Number(m[1]);
      if (Number.isInteger(cap) && cap >= 512 && cap < attemptedMaxTokens) {
        return cap;
      }
    }
  }
  return undefined;
}

const MAX_TOKENS_WRAPPED_SYM = Symbol.for('hidesign.maxTokensFallbackWrapped');

/**
 * Wraps a `LanguageModelV1` so pre-stream `HTTP 400` / `422` rejections caused by `max_tokens`
 * exceeding a 3rd-party gateway or model ceiling automatically halve (or clamp to the gateway's
 * reported cap) and retry cleanly without failing the user's run.
 */
export function wrapLanguageModelWithMaxTokensFallback(
  baseModel: LanguageModelV1,
  opts: { provider: AiProviderId | string; modelId: string }
): LanguageModelV1 {
  if ((baseModel as unknown as Record<symbol, boolean>)[MAX_TOKENS_WRAPPED_SYM]) {
    return baseModel;
  }
  const isAnthropicProtocol =
    opts.provider === 'anthropic' ||
    String(baseModel.provider || '').toLowerCase().startsWith('anthropic');
  let learnedCap: number | 'omit' | null = null;

  const computeNextFallback = (
    err: unknown,
    attempted: number | undefined
  ): number | 'omit' | null => {
    if (attempted === undefined) return null;
    const ctx = extractModelErrorContext(err);
    const unsupportedParam =
      /unsupported\s+parameter[\s\S]*max_tokens|max_tokens[\s\S]*is\s+not\s+supported/i.test(
        ctx.raw
      );
    if (unsupportedParam && !isAnthropicProtocol) {
      return 'omit';
    }
    const suggested = extractSuggestedMaxTokensCap(err, attempted);
    if (suggested !== undefined && suggested < attempted) {
      return suggested;
    }
    if (attempted > 16384) return 16384;
    if (attempted > 8192) return 8192;
    if (attempted > 4096) return 4096;
    if (attempted > 2048 && /context\s+length|in\s+the\s+completion/i.test(ctx.raw)) {
      return 2048;
    }
    if (!isAnthropicProtocol) {
      return 'omit';
    }
    return null;
  };

  const runWithFallback = async <T>(
    options: LanguageModelV1CallOptions,
    invoke: (callOptions: LanguageModelV1CallOptions) => PromiseLike<T>
  ): Promise<T> => {
    let currentMaxTokens: number | undefined =
      learnedCap === 'omit'
        ? undefined
        : learnedCap !== null
          ? options.maxTokens !== undefined
            ? Math.min(options.maxTokens, learnedCap)
            : learnedCap
          : options.maxTokens;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await invoke({
          ...options,
          maxTokens: currentMaxTokens,
        });
      } catch (err) {
        if (options.abortSignal?.aborted || !isMaxTokensInvalidError(err)) {
          throw err;
        }
        const nextCap = computeNextFallback(err, currentMaxTokens);
        if (nextCap === null) {
          throw err;
        }
        learnedCap = nextCap;
        currentMaxTokens = nextCap === 'omit' ? undefined : nextCap;
      }
    }
    return invoke({ ...options, maxTokens: currentMaxTokens });
  };

  const wrapped: LanguageModelV1 = {
    specificationVersion: baseModel.specificationVersion,
    provider: baseModel.provider,
    modelId: baseModel.modelId,
    ...(baseModel.supportsUrl
      ? { supportsUrl: (url: URL) => baseModel.supportsUrl!(url) }
      : {}),
    get defaultObjectGenerationMode() {
      return baseModel.defaultObjectGenerationMode;
    },
    get supportsImageUrls() {
      return baseModel.supportsImageUrls;
    },
    get supportsStructuredOutputs() {
      return baseModel.supportsStructuredOutputs;
    },
    doGenerate(options: LanguageModelV1CallOptions) {
      return runWithFallback(options, (callOpts) => baseModel.doGenerate(callOpts));
    },
    doStream(options: LanguageModelV1CallOptions) {
      return runWithFallback(options, (callOpts) => baseModel.doStream(callOpts));
    },
  };
  Object.defineProperty(wrapped, MAX_TOKENS_WRAPPED_SYM, {
    value: true,
    enumerable: false,
  });
  return wrapped;
}

export function isOpenRouterOfficialEndpoint(baseUrl?: string): boolean {
  const trimmed = (baseUrl || '').trim();
  if (!trimmed) return true;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
  } catch {
    return false;
  }
}

/**
 * Returns true when the target provider/model supports explicit `cacheControl: { type: 'ephemeral' }`
 * breakpoints on segmented system prompt blocks (direct Anthropic Messages API, or official OpenRouter
 * routing to Anthropic Claude / Google Gemini models).
 */
export function shouldUseExplicitPromptCacheControl(
  provider: AiProviderId | string,
  modelId: string,
  baseUrl?: string
): boolean {
  const p = (provider || '').trim().toLowerCase();
  const m = (modelId || '').trim().toLowerCase();
  if (p === 'anthropic') {
    return true;
  }
  if (p === 'openrouter' && isOpenRouterOfficialEndpoint(baseUrl)) {
    return /(?:^|\/)(?:anthropic|claude|google|gemini)/i.test(m);
  }
  return false;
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
        hint: '请检查本机网络/代理配置，或打开右上角「模型配置」点击「测试连接」排查。',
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
      hint: `请打开右上角「模型配置」检查 ${cliName} 登录状态并点击「测试连接」排查。`,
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
      hint: '请移除参考图，或在右上角「模型配置」中切换支持图片输入的模型。',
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
  if (/工具参数未完整结束|truncated tool|incomplete tool/i.test(lower)) {
    return {
      error: '模型输出的工具参数未完整结束（可能触及输出长度上限或 JSON 被截断）',
      hint: '请精简本轮修改范围后点击「重试」，或在「模型配置」中切换输出上限更高的模型。',
    };
  }
  return {
    error: (bestMessage || (statusCode ? `模型接口请求失败 (HTTP ${statusCode})` : '模型接口调用失败')).slice(0, 220),
    hint: '可点击下方「重试」，或打开「模型配置」点击「测试连接」排查。',
  };
}

export interface ResolveCloudModelOptions {
  /**
   * Optional lightweight liveness callback invoked when upstream HTTP response headers arrive
   * and on every non-empty raw response body byte chunk (including SSE keep-alive comments,
   * reasoning chunks, and streaming tool-call argument chunks).
   */
  onStreamActivity?: () => void;
}

/**
 * Per-step reasoning metadata captured from an OpenAI-compatible SSE/JSON response,
 * keyed by `tool_calls[].id` so multi-step tool loops preserve empty-string `reasoning_content: ""`
 * fields AND opaque OpenRouter `reasoning_details` blocks (e.g. Gemini/Anthropic thought signatures).
 */
export interface OpenAiCapturedStepReasoning {
  sawReasoningField: boolean;
  reasoningText: string;
  reasoningDetails: Record<string, unknown>[];
}

/**
 * Merges streaming OpenRouter-compatible `reasoning_details` delta arrays into consolidated
 * message-level blocks (`reasoning.text`, `reasoning.summary`, `reasoning.encrypted`, etc.)
 * preserving `signature`, `data`, `id`, `format`, and `index` fields verbatim for step echo-back.
 */
export function accumulateOpenAiReasoningDetails(
  target: Record<string, unknown>[],
  incoming: unknown
): void {
  if (!Array.isArray(incoming)) return;
  for (const item of incoming) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const src = item as Record<string, unknown>;
    const srcType = typeof src.type === 'string' ? src.type : undefined;
    const srcIndex = typeof src.index === 'number' ? src.index : undefined;
    const srcId = typeof src.id === 'string' && src.id ? src.id : undefined;

    if (
      srcType === 'reasoning.text' ||
      srcType === 'reasoning.summary' ||
      srcType === 'reasoning.encrypted'
    ) {
      let existing: Record<string, unknown> | undefined;
      for (let i = target.length - 1; i >= 0; i -= 1) {
        const candidate = target[i];
        if (candidate.type !== srcType) continue;
        if (srcIndex !== undefined) {
          if (candidate.index !== srcIndex) continue;
        } else if (i !== target.length - 1) {
          continue;
        }
        if (
          srcId &&
          typeof candidate.id === 'string' &&
          candidate.id &&
          candidate.id !== srcId
        ) {
          continue;
        }
        existing = candidate;
        break;
      }

      if (existing) {
        const valueKey =
          srcType === 'reasoning.text'
            ? 'text'
            : srcType === 'reasoning.summary'
              ? 'summary'
              : 'data';
        if (typeof src[valueKey] === 'string' && (src[valueKey] as string).length > 0) {
          const prev = typeof existing[valueKey] === 'string' ? (existing[valueKey] as string) : '';
          existing[valueKey] = prev + (src[valueKey] as string);
        }
        for (const [k, v] of Object.entries(src)) {
          if (k === valueKey || v === undefined || v === null || v === '') continue;
          existing[k] = v;
        }
        continue;
      }
    }

    target.push({ ...src });
  }
}

/**
 * Returns true when the effective OpenAI base URL targets native `api.openai.com`
 * (or subdomains of `api.openai.com`), whose strict schema validator rejects non-standard fields
 * like `reasoning_content` on input `assistant` messages.
 */
export function isNativeOpenAiEndpoint(baseUrl?: string | null): boolean {
  const trimmed = (baseUrl || '').trim();
  if (!trimmed) return true;
  try {
    const host = new URL(trimmed).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '');
    return host === 'api.openai.com' || host.endsWith('.api.openai.com');
  } catch {
    return false;
  }
}

/**
 * Extracts reasoning/thinking text from an OpenAI-compatible `delta` or `message` object
 * across DeepSeek (`reasoning_content`), OpenRouter (`reasoning` / `reasoning_details`),
 * and third-party OpenAI-compatible gateways (SiliconFlow, vLLM, SGLang, Ark, DashScope, Moonshot, LiteLLM).
 */
export function extractOpenAiReasoningText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const obj = node as Record<string, unknown>;
  if (typeof obj.reasoning_content === 'string' && obj.reasoning_content.length > 0) {
    return obj.reasoning_content;
  }
  if (typeof obj.reasoning === 'string' && obj.reasoning.length > 0) {
    return obj.reasoning;
  }
  if (Array.isArray(obj.reasoning_details)) {
    let acc = '';
    for (const item of obj.reasoning_details) {
      if (item && typeof item === 'object') {
        const detail = item as Record<string, unknown>;
        if (typeof detail.text === 'string') {
          acc += detail.text;
        } else if (typeof detail.summary === 'string') {
          acc += detail.summary;
        }
      }
    }
    return acc;
  }
  return '';
}

function hasExplicitReasoningField(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const obj = node as Record<string, unknown>;
  if (typeof obj.reasoning_content === 'string') return true;
  if (typeof obj.reasoning === 'string') return true;
  if (Array.isArray(obj.reasoning_details) && obj.reasoning_details.length > 0) return true;
  return false;
}

/**
 * Safely echoes `reasoning_content` (and OpenRouter `reasoning` / `reasoning_details` blocks)
 * onto active-turn `assistant` tool-call messages for OpenAI-compatible gateways
 * (e.g. `deepseek-reasoner` / OpenRouter / Kimi / custom compatible gateways)
 * during multi-step tool-calling loops within a single user turn:
 * - Strictly no-ops when targeting native `api.openai.com` so strict OpenAI validation never breaks.
 * - Never pollutes historical turns prior to the latest `user` message.
 * - Preserves both empty-string `reasoning_content: ""` steps and encrypted `reasoning_details`
 *   thought signatures (e.g. Gemini 2.5/3 & Claude Thinking via OpenRouter).
 */
function countActiveTurnPromptAssistants(prompt: LanguageModelV1CallOptions['prompt']): number {
  let lastUserIdx = -1;
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    if (prompt[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  let count = 0;
  for (let i = lastUserIdx + 1; i < prompt.length; i += 1) {
    const msg = prompt[i];
    if (msg && msg.role === 'assistant' && Array.isArray(msg.content)) {
      count += 1;
    }
  }
  return count;
}

function extractSystemPromptCacheControl(
  providerMetadata: Record<string, Record<string, unknown>> | undefined
): Record<string, unknown> | undefined {
  if (!providerMetadata || typeof providerMetadata !== 'object') return undefined;
  const openrouterMeta = providerMetadata.openrouter;
  const anthropicMeta = providerMetadata.anthropic;
  const raw =
    openrouterMeta?.cacheControl ??
    openrouterMeta?.cache_control ??
    anthropicMeta?.cacheControl ??
    anthropicMeta?.cache_control;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return undefined;
}

export function injectOpenAiCompatibleReasoningMessages(
  rawBodyJson: string,
  prompt: LanguageModelV1CallOptions['prompt'],
  opts: {
    provider: CloudAiProviderId;
    modelId: string;
    isNativeOpenAi: boolean;
    isOpenRouterOfficial?: boolean;
    capturedByToolCallId?: ReadonlyMap<string, OpenAiCapturedStepReasoning>;
    capturedByStepOrdinal?: ReadonlyMap<number, OpenAiCapturedStepReasoning>;
  }
): string {
  if (opts.isNativeOpenAi || !rawBodyJson) {
    return rawBodyJson;
  }

  let parsedBody: Record<string, unknown>;
  try {
    const raw = JSON.parse(rawBodyJson) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return rawBodyJson;
    }
    parsedBody = raw as Record<string, unknown>;
  } catch {
    return rawBodyJson;
  }

  const bodyMessages = parsedBody.messages;
  if (!Array.isArray(bodyMessages) || bodyMessages.length === 0) {
    return rawBodyJson;
  }

  let systemCacheModified = false;
  if (opts.provider === 'openrouter' && opts.isOpenRouterOfficial !== false) {
    const leadingPromptSystems: Array<{
      content: string;
      cacheControl?: Record<string, unknown>;
    }> = [];
    for (const pm of prompt) {
      if (pm?.role !== 'system') break;
      leadingPromptSystems.push({
        content: typeof pm.content === 'string' ? pm.content : String(pm.content ?? ''),
        cacheControl: extractSystemPromptCacheControl(
          pm.providerMetadata as Record<string, Record<string, unknown>> | undefined
        ),
      });
    }
    const hasAnyCacheControl = leadingPromptSystems.some((s) => Boolean(s.cacheControl));
    if (hasAnyCacheControl && leadingPromptSystems.length > 0) {
      let leadingBodySystemCount = 0;
      while (
        leadingBodySystemCount < bodyMessages.length &&
        (bodyMessages[leadingBodySystemCount] as { role?: unknown } | undefined)?.role === 'system'
      ) {
        leadingBodySystemCount += 1;
      }
      if (leadingBodySystemCount === leadingPromptSystems.length) {
        const multipartContent = leadingPromptSystems
          .filter((s) => s.content.length > 0)
          .map((s) => ({
            type: 'text',
            text: s.content,
            ...(s.cacheControl ? { cache_control: s.cacheControl } : {}),
          }));
        if (multipartContent.length > 0) {
          bodyMessages.splice(0, leadingBodySystemCount, {
            role: 'system',
            content: multipartContent,
          });
          systemCacheModified = true;
        }
      }
    }
  }

  let lastUserPromptIdx = -1;
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    if (prompt[i]?.role === 'user') {
      lastUserPromptIdx = i;
      break;
    }
  }

  const activeTurnPromptAssistants: Array<{
    hasReasoningPart: boolean;
    reasoningText: string;
    firstToolCallId?: string;
    allToolCallIds: string[];
  }> = [];

  for (let i = lastUserPromptIdx + 1; i < prompt.length; i += 1) {
    const msg = prompt[i];
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    let hasReasoningPart = false;
    let reasoningText = '';
    let firstToolCallId: string | undefined;
    const allToolCallIds: string[] = [];
    for (const part of msg.content) {
      if (part.type === 'reasoning') {
        hasReasoningPart = true;
        reasoningText += part.text;
      } else if (part.type === 'tool-call') {
        if (!firstToolCallId) {
          firstToolCallId = part.toolCallId;
        }
        allToolCallIds.push(part.toolCallId);
      }
    }
    activeTurnPromptAssistants.push({
      hasReasoningPart,
      reasoningText,
      firstToolCallId,
      allToolCallIds,
    });
  }

  if (activeTurnPromptAssistants.length === 0) {
    return systemCacheModified ? JSON.stringify(parsedBody) : rawBodyJson;
  }

  const isExplicitReasonerModel =
    /(?:^|\/)(deepseek-reasoner|deepseek-r1|kimi-k2-thinking)(?:$|:|-)/i.test(opts.modelId || '');
  const hasCapturedStepOrdinalReasoning = opts.capturedByStepOrdinal
    ? Array.from(opts.capturedByStepOrdinal.values()).some((cap) =>
        Boolean(cap.sawReasoningField || cap.reasoningText.length > 0 || cap.reasoningDetails.length > 0)
      )
    : false;
  const hasCapturedTurnReasoning =
    hasCapturedStepOrdinalReasoning ||
    activeTurnPromptAssistants.some((a) =>
      a.allToolCallIds.some((tcId) => {
        const cap = opts.capturedByToolCallId?.get(tcId);
        return Boolean(
          cap && (cap.sawReasoningField || cap.reasoningText.length > 0 || cap.reasoningDetails.length > 0)
        );
      })
    );
  const turnHasAnyReasoning =
    isExplicitReasonerModel ||
    hasCapturedTurnReasoning ||
    activeTurnPromptAssistants.some((a) => a.hasReasoningPart && a.reasoningText.length > 0);

  if (!turnHasAnyReasoning) {
    return systemCacheModified ? JSON.stringify(parsedBody) : rawBodyJson;
  }

  let lastUserBodyIdx = -1;
  for (let i = bodyMessages.length - 1; i >= 0; i -= 1) {
    const m = bodyMessages[i] as { role?: unknown } | undefined;
    if (m && m.role === 'user') {
      lastUserBodyIdx = i;
      break;
    }
  }

  const firstTcIdCounts = new Map<string, number>();
  for (const a of activeTurnPromptAssistants) {
    if (a.firstToolCallId) {
      firstTcIdCounts.set(a.firstToolCallId, (firstTcIdCounts.get(a.firstToolCallId) || 0) + 1);
    }
  }

  let modified = false;
  let activeAssistantCursor = 0;
  for (let i = lastUserBodyIdx + 1; i < bodyMessages.length; i += 1) {
    const m = bodyMessages[i];
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const msgObj = m as Record<string, unknown>;
    if (msgObj.role !== 'assistant') continue;

    const currentOrdinal = activeAssistantCursor;
    activeAssistantCursor += 1;

    const toolCalls = Array.isArray(msgObj.tool_calls) ? msgObj.tool_calls : null;
    if (!toolCalls || toolCalls.length === 0) continue;

    const firstTc = toolCalls[0] as { id?: unknown } | undefined;
    const firstTcId = typeof firstTc?.id === 'string' ? firstTc.id : undefined;
    const hasUniqueFirstTcId = Boolean(firstTcId && firstTcIdCounts.get(firstTcId) === 1);

    const matched =
      (hasUniqueFirstTcId
        ? activeTurnPromptAssistants.find((a) => a.firstToolCallId === firstTcId)
        : undefined) ?? activeTurnPromptAssistants[currentOrdinal];

    let captured: OpenAiCapturedStepReasoning | undefined =
      opts.capturedByStepOrdinal?.get(currentOrdinal);
    if (!captured && opts.capturedByToolCallId && (hasUniqueFirstTcId || !opts.capturedByStepOrdinal)) {
      for (const tc of toolCalls) {
        const tcId = typeof (tc as { id?: unknown })?.id === 'string' ? (tc as { id: string }).id : '';
        if (tcId && opts.capturedByToolCallId.has(tcId)) {
          captured = opts.capturedByToolCallId.get(tcId);
          break;
        }
      }
    }

    if (matched !== undefined || captured !== undefined) {
      const effectiveText = matched?.reasoningText || captured?.reasoningText || '';
      if (msgObj.reasoning_content === undefined) {
        msgObj.reasoning_content = effectiveText;
        modified = true;
      }
      if (captured && captured.reasoningDetails.length > 0 && msgObj.reasoning_details === undefined) {
        msgObj.reasoning_details = captured.reasoningDetails.map((d) => ({ ...d }));
        modified = true;
      }
      if (
        opts.provider === 'openrouter' &&
        effectiveText.length > 0 &&
        msgObj.reasoning === undefined
      ) {
        msgObj.reasoning = effectiveText;
        modified = true;
      }
    }
  }

  return modified || systemCacheModified ? JSON.stringify(parsedBody) : rawBodyJson;
}

export function wrapFetchWithStreamActivity(
  baseFetch: typeof globalThis.fetch,
  onStreamActivity?: () => void
): typeof globalThis.fetch {
  if (!onStreamActivity) return baseFetch;
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const res = await baseFetch(input, init);
    onStreamActivity();
    if (!res.ok || !res.body) {
      return res;
    }
    const instrumentedBody = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (chunk && chunk.byteLength > 0) {
            onStreamActivity();
          }
          controller.enqueue(chunk);
        },
      })
    );
    return new Response(instrumentedBody, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }) as typeof globalThis.fetch;
}

interface OpenAiReasoningCallContext {
  prompt: LanguageModelV1CallOptions['prompt'];
  stepOrdinal: number;
  isStreaming: boolean;
  capturedByToolCallId: Map<string, OpenAiCapturedStepReasoning>;
  capturedByStepOrdinal: Map<number, OpenAiCapturedStepReasoning>;
  emitReasoningDelta: (delta: string) => void;
  emitEarlyToolCallStart?: (toolCallId: string, toolName: string) => void;
  flushSseHook?: () => void;
}

const openAiReasoningCallStorage = new AsyncLocalStorage<OpenAiReasoningCallContext>();

function tapSseResponseForReasoning(
  res: Response,
  callCtx: OpenAiReasoningCallContext
): Response {
  if (!res.ok || !res.body) return res;
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType && !contentType.includes('text/event-stream')) {
    return res;
  }

  const decoder = new TextDecoder('utf-8');
  let carryCr = false;
  let lineBuf = '';
  let dataLines: string[] = [];
  let flushed = false;
  let sawReasoningField = false;
  let reasoningTextAcc = '';
  const reasoningDetailsAcc: Record<string, unknown>[] = [];
  const stepToolCallIds = new Set<string>();
  const announcedEarlyToolIds = new Set<string>();

  const syncCapturedReasoningForStep = () => {
    if (
      stepToolCallIds.size === 0 ||
      (!sawReasoningField && reasoningTextAcc.length === 0 && reasoningDetailsAcc.length === 0)
    ) {
      return;
    }
    const snapshot: OpenAiCapturedStepReasoning = {
      sawReasoningField,
      reasoningText: reasoningTextAcc,
      reasoningDetails: reasoningDetailsAcc.map((d) => ({ ...d })),
    };
    callCtx.capturedByStepOrdinal.set(callCtx.stepOrdinal, snapshot);
    for (const tcId of stepToolCallIds) {
      callCtx.capturedByToolCallId.set(tcId, snapshot);
    }
  };

  const dispatchSseEvent = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n');
    dataLines = [];
    if (!payload || payload === '[DONE]') return;
    try {
      const parsed = JSON.parse(payload) as {
        choices?: Array<{ delta?: unknown }>;
      };
      const delta = parsed?.choices?.[0]?.delta;
      if (delta && typeof delta === 'object') {
        const deltaObj = delta as Record<string, unknown>;
        if (hasExplicitReasoningField(deltaObj)) {
          sawReasoningField = true;
        }
        accumulateOpenAiReasoningDetails(reasoningDetailsAcc, deltaObj.reasoning_details);
        const rText = extractOpenAiReasoningText(deltaObj);
        if (rText) {
          reasoningTextAcc += rText;
          callCtx.emitReasoningDelta(rText);
        }
        if (Array.isArray(deltaObj.tool_calls)) {
          for (const rawTc of deltaObj.tool_calls) {
            if (!rawTc || typeof rawTc !== 'object') continue;
            const tc = rawTc as {
              id?: unknown;
              function?: { name?: unknown; arguments?: unknown } | null;
            };
            const tcId = typeof tc.id === 'string' && tc.id ? tc.id : undefined;
            if (tcId) {
              stepToolCallIds.add(tcId);
              const fnName =
                typeof tc.function?.name === 'string' && tc.function.name
                  ? tc.function.name
                  : undefined;
              const fnArgs =
                typeof tc.function?.arguments === 'string' ? tc.function.arguments : '';
              // @ai-sdk/openai skips emitting `tool-call-delta` on the initial chunk when `arguments` is `""`.
              // Emitting a 0-char `tool-call-delta` here lets AI SDK fire `tool-call-streaming-start` immediately!
              if (fnName && fnArgs.length === 0 && !announcedEarlyToolIds.has(tcId)) {
                announcedEarlyToolIds.add(tcId);
                callCtx.emitEarlyToolCallStart?.(tcId, fnName);
              }
            }
          }
        }
        syncCapturedReasoningForStep();
      }
    } catch {
      // ignore non-JSON frames
    }
  };

  const processLine = (line: string) => {
    if (line === '') {
      dispatchSseEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('data:')) {
      const val = line[5] === ' ' ? line.slice(6) : line.slice(5);
      dataLines.push(val);
    }
  };

  const feedText = (rawText: string, isFinal: boolean) => {
    let text = rawText;
    if (carryCr) {
      carryCr = false;
      if (text.startsWith('\n')) {
        text = text.slice(1);
      }
      processLine(lineBuf);
      lineBuf = '';
    }
    if (!isFinal && text.endsWith('\r')) {
      carryCr = true;
      text = text.slice(0, -1);
    }
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    lineBuf += normalized;
    let nlIdx: number;
    while ((nlIdx = lineBuf.indexOf('\n')) !== -1) {
      const line = lineBuf.slice(0, nlIdx);
      lineBuf = lineBuf.slice(nlIdx + 1);
      processLine(line);
    }
    if (isFinal) {
      if (lineBuf.length > 0) {
        processLine(lineBuf);
        lineBuf = '';
      }
      dispatchSseEvent();
      syncCapturedReasoningForStep();
    }
  };

  const flushRemaining = () => {
    if (flushed) return;
    flushed = true;
    const tail = decoder.decode();
    feedText(tail, true);
  };
  callCtx.flushSseHook = flushRemaining;

  const tappedBody = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (chunk && chunk.byteLength > 0) {
          const decoded = decoder.decode(chunk, { stream: true });
          if (decoded) {
            feedText(decoded, false);
          }
        }
        controller.enqueue(chunk);
      },
      flush() {
        flushRemaining();
      },
    })
  );

  return new Response(tappedBody, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

function createOpenAiCompatibleFetch(
  baseFetch: typeof globalThis.fetch,
  opts: {
    provider: CloudAiProviderId;
    modelId: string;
    isNativeOpenAi: boolean;
    isOpenRouterOfficial?: boolean;
  }
): typeof globalThis.fetch {
  if (opts.isNativeOpenAi) {
    return baseFetch;
  }
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const callCtx = openAiReasoningCallStorage.getStore();
    let effectiveInit = init;
    if (callCtx && typeof init?.body === 'string') {
      const updatedBody = injectOpenAiCompatibleReasoningMessages(init.body, callCtx.prompt, {
        ...opts,
        capturedByToolCallId: callCtx.capturedByToolCallId,
        capturedByStepOrdinal: callCtx.capturedByStepOrdinal,
      });
      if (updatedBody !== init.body) {
        effectiveInit = { ...init, body: updatedBody };
      }
    }
    const res = await baseFetch(input, effectiveInit);
    if (callCtx?.isStreaming) {
      return tapSseResponseForReasoning(res, callCtx);
    }
    return res;
  }) as typeof globalThis.fetch;
}

function wrapOpenAiCompatibleLanguageModel(baseModel: LanguageModelV1): LanguageModelV1 {
  const capturedByToolCallId = new Map<string, OpenAiCapturedStepReasoning>();
  const capturedByStepOrdinal = new Map<number, OpenAiCapturedStepReasoning>();
  return {
    specificationVersion: baseModel.specificationVersion,
    provider: baseModel.provider,
    modelId: baseModel.modelId,
    get defaultObjectGenerationMode() {
      return baseModel.defaultObjectGenerationMode;
    },
    get supportsImageUrls() {
      return baseModel.supportsImageUrls;
    },
    get supportsStructuredOutputs() {
      return baseModel.supportsStructuredOutputs;
    },
    async doGenerate(options: LanguageModelV1CallOptions) {
      const stepOrdinal = countActiveTurnPromptAssistants(options.prompt);
      const callCtx: OpenAiReasoningCallContext = {
        prompt: options.prompt,
        stepOrdinal,
        isStreaming: false,
        capturedByToolCallId,
        capturedByStepOrdinal,
        emitReasoningDelta: () => {},
      };
      const result = await openAiReasoningCallStorage.run(callCtx, () =>
        baseModel.doGenerate(options)
      );
      const rawBody = result.rawResponse?.body as
        | { choices?: Array<{ message?: unknown }> }
        | undefined;
      const rawMsg = rawBody?.choices?.[0]?.message;
      const extracted = extractOpenAiReasoningText(rawMsg);
      if (rawMsg && typeof rawMsg === 'object') {
        const msgObj = rawMsg as Record<string, unknown>;
        const details: Record<string, unknown>[] = [];
        accumulateOpenAiReasoningDetails(details, msgObj.reasoning_details);
        const sawField = hasExplicitReasoningField(msgObj);
        if (Array.isArray(msgObj.tool_calls) && (sawField || extracted || details.length > 0)) {
          const snap: OpenAiCapturedStepReasoning = {
            sawReasoningField: sawField,
            reasoningText: extracted,
            reasoningDetails: details,
          };
          capturedByStepOrdinal.set(stepOrdinal, snap);
          for (const tc of msgObj.tool_calls) {
            const tcId = typeof (tc as { id?: unknown })?.id === 'string' ? (tc as { id: string }).id : '';
            if (tcId) capturedByToolCallId.set(tcId, snap);
          }
        }
      }
      if (!result.reasoning && extracted) {
        return { ...result, reasoning: extracted };
      }
      return result;
    },
    async doStream(options: LanguageModelV1CallOptions) {
      const stepOrdinal = countActiveTurnPromptAssistants(options.prompt);
      const bufferedParts: LanguageModelV1StreamPart[] = [];
      let liveController: ReadableStreamDefaultController<LanguageModelV1StreamPart> | null = null;
      let streamClosed = false;

      const enqueueAuxPart = (part: LanguageModelV1StreamPart) => {
        if (streamClosed) return;
        if (liveController) {
          try {
            liveController.enqueue(part);
          } catch {
            // controller already closed or cancelled
          }
        } else {
          bufferedParts.push(part);
        }
      };

      const callCtx: OpenAiReasoningCallContext = {
        prompt: options.prompt,
        stepOrdinal,
        isStreaming: true,
        capturedByToolCallId,
        capturedByStepOrdinal,
        emitReasoningDelta: (delta: string) => {
          if (!delta) return;
          enqueueAuxPart({ type: 'reasoning', textDelta: delta });
        },
        emitEarlyToolCallStart: (toolCallId: string, toolName: string) => {
          if (!toolCallId || !toolName) return;
          enqueueAuxPart({
            type: 'tool-call-delta',
            toolCallType: 'function',
            toolCallId,
            toolName,
            argsTextDelta: '',
          });
        },
      };

      const baseResult = await openAiReasoningCallStorage.run(callCtx, () =>
        baseModel.doStream(options)
      );

      const reader = baseResult.stream.getReader();
      const mergedStream = new ReadableStream<LanguageModelV1StreamPart>({
        start(controller) {
          liveController = controller;
          while (bufferedParts.length > 0) {
            const part = bufferedParts.shift();
            if (part) {
              controller.enqueue(part);
            }
          }

          void (async () => {
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) {
                  callCtx.flushSseHook?.();
                  streamClosed = true;
                  liveController = null;
                  try {
                    controller.close();
                  } catch {
                    // already closed
                  }
                  break;
                }
                if (value.type === 'finish') {
                  callCtx.flushSseHook?.();
                }
                if (!streamClosed) {
                  controller.enqueue(value);
                }
              }
            } catch (err) {
              streamClosed = true;
              liveController = null;
              try {
                controller.error(err);
              } catch {
                // already closed/cancelled
              }
            }
          })();
        },
        async cancel(reason) {
          streamClosed = true;
          liveController = null;
          await reader.cancel(reason).catch(() => undefined);
        },
      });

      return {
        ...baseResult,
        stream: mergedStream,
      };
    },
  };
}

export function resolveCloudModel(
  byok?: ByokProviderConfig,
  options?: ResolveCloudModelOptions
): ResolvedModel | null {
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
  const baseOutboundFetch = safeBaseUrl ? createSafeByokFetch() : defaultResilientOutboundFetch;
  const modelFetch = wrapFetchWithStreamActivity(baseOutboundFetch, options?.onStreamActivity);

  if (provider === 'anthropic') {
    const anthropic = createAnthropic({
      apiKey,
      ...(safeBaseUrl ? { baseURL: safeBaseUrl } : {}),
      fetch: modelFetch,
    });
    return {
      model: wrapLanguageModelWithMaxTokensFallback(anthropic(modelId), { provider, modelId }),
      provider,
      modelId,
      visionSupported,
      ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
    };
  }

  if (provider === 'google') {
    const google = createGoogleGenerativeAI({
      apiKey,
      ...(safeBaseUrl ? { baseURL: safeBaseUrl } : {}),
      fetch: modelFetch,
    });
    return {
      model: wrapLanguageModelWithMaxTokensFallback(google(modelId), { provider, modelId }),
      provider,
      modelId,
      visionSupported,
      ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
    };
  }

  if (provider === 'openrouter') {
    const effectiveBaseUrl = safeBaseUrl || 'https://openrouter.ai/api/v1';
    const isNativeOpenAi = isNativeOpenAiEndpoint(effectiveBaseUrl);
    const isOpenRouterOfficial = isOpenRouterOfficialEndpoint(effectiveBaseUrl);
    const openrouter = createOpenAI({
      apiKey,
      baseURL: effectiveBaseUrl,
      compatibility: 'compatible',
      fetch: createOpenAiCompatibleFetch(modelFetch, {
        provider,
        modelId,
        isNativeOpenAi,
        isOpenRouterOfficial,
      }),
    });
    const baseModel = openrouter(modelId);
    const compatModel = isNativeOpenAi ? baseModel : wrapOpenAiCompatibleLanguageModel(baseModel);
    return {
      model: wrapLanguageModelWithMaxTokensFallback(compatModel, { provider, modelId }),
      provider,
      modelId,
      visionSupported,
      ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
    };
  }

  if (provider === 'deepseek') {
    const effectiveBaseUrl = safeBaseUrl || 'https://api.deepseek.com/v1';
    const isNativeOpenAi = isNativeOpenAiEndpoint(effectiveBaseUrl);
    const deepseek = createOpenAI({
      apiKey,
      baseURL: effectiveBaseUrl,
      compatibility: 'compatible',
      fetch: createOpenAiCompatibleFetch(modelFetch, { provider, modelId, isNativeOpenAi }),
    });
    const baseModel = deepseek(modelId);
    const compatModel = isNativeOpenAi ? baseModel : wrapOpenAiCompatibleLanguageModel(baseModel);
    return {
      model: wrapLanguageModelWithMaxTokensFallback(compatModel, { provider, modelId }),
      provider,
      modelId,
      visionSupported,
      ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
    };
  }

  const isNativeOpenAi = isNativeOpenAiEndpoint(safeBaseUrl);
  const openai = createOpenAI({
    apiKey,
    ...(safeBaseUrl ? { baseURL: safeBaseUrl } : {}),
    fetch: createOpenAiCompatibleFetch(modelFetch, { provider, modelId, isNativeOpenAi }),
  });
  const baseModel = openai(modelId);
  const compatModel = isNativeOpenAi ? baseModel : wrapOpenAiCompatibleLanguageModel(baseModel);
  return {
    model: wrapLanguageModelWithMaxTokensFallback(compatModel, { provider, modelId }),
    provider,
    modelId,
    visionSupported,
    ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
  };
}

/**
 * Resolves either a configured cloud API model OR an authorized local CLI runtime
 * (`local-codex` / `local-claude`) subject to local-only / non-multitenant security gating.
 */
export function resolveModelRuntime(
  byok?: ByokProviderConfig,
  options?: ResolveCloudModelOptions
): ResolvedModelTarget | null {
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

  const cloud = resolveCloudModel(byok, options);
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
      hint: '请先填写 API Key 后再测试连接。',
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

/**
 * Returns `true` when an upstream LLM call failed due to HTTP 429 rate-limit / quota exhaustion,
 * HTTP 5xx / 529 overloaded gateway failure, or transient network timeout/reset where failing over
 * to another configured workspace vault profile is safe and high-value.
 */
export function isRetryableFailoverModelError(err: unknown): boolean {
  if (!err) return false;
  if (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'AbortError'
  ) {
    return false;
  }
  const ctx = extractModelErrorContext(err);
  if (ctx.ssrfMessage) return false;
  if (/\babort(?:ed|error)?\b|user cancelled/i.test(ctx.raw)) return false;

  if (
    ctx.statusCode === 429 ||
    ctx.statusCode === 402 ||
    ctx.statusCode === 408 ||
    (typeof ctx.statusCode === 'number' && ctx.statusCode >= 500 && ctx.statusCode <= 599)
  ) {
    return true;
  }

  return /\b(?:429|500|502|503|504|520|522|524|529)\b|rate[\s_-]*limit|too many requests|insufficient[_\s-]*quota|quota exceeded|overloaded|capacity|service unavailable|bad gateway|gateway timeout|internal server error|upstream error|econnreset|etimedout|econnrefused|und_err_connect_timeout|socket hang up|fetch failed/i.test(
    ctx.raw
  );
}

export type ModelCapabilityTier = 'fast' | 'balanced' | 'flagship';

/**
 * Classifies a saved model profile into `fast`, `balanced`, or `flagship` capability tiers
 * for multi-model smart routing recommendations (Q&A / shuffle -> fast, Prototype coding -> flagship).
 */
export function classifyModelCapabilityTier(
  provider: AiProviderId | string,
  modelId: string
): ModelCapabilityTier {
  const p = String(provider || '').trim().toLowerCase();
  const m = String(modelId || '').trim().toLowerCase();

  if (/(?:^|[-_/:.])(?:haiku|mini|nano|flash|lite|small|instant|8b|7b)(?:$|[-_/:.\d])/i.test(m)) {
    return 'fast';
  }
  if (p === 'local-claude' || p === 'local-codex') {
    return 'flagship';
  }
  if (
    /(?:^|[-_/:.])(?:opus|sonnet|pro|reasoner|r1|gpt-5|gpt-4\.1|gpt-4o|o1|o3|o4)(?:$|[-_/:.\d])/i.test(
      m
    )
  ) {
    return 'flagship';
  }
  return 'balanced';
}

export function inferRecommendedRoutingRoles(
  profiles: ReadonlyArray<Pick<SavedModelProfile, 'id' | 'provider' | 'model'>>
): { fastModelId?: string; flagshipModelId?: string } {
  if (profiles.length < 2) return {};
  const scored = profiles.map((p, idx) => {
    const tier = classifyModelCapabilityTier(p.provider, p.model);
    const rank = tier === 'fast' ? 0 : tier === 'balanced' ? 1 : 2;
    return { profile: p, tier, rank, idx };
  });

  const fastest = [...scored].sort((a, b) => a.rank - b.rank || a.idx - b.idx)[0];
  const strongest = [...scored].sort((a, b) => b.rank - a.rank || a.idx - b.idx)[0];
  if (!fastest || !strongest || fastest.profile.id === strongest.profile.id) {
    return {};
  }
  return {
    fastModelId: fastest.profile.id,
    flagshipModelId: strongest.profile.id,
  };
}

const PURE_QA_PROMPT_RE =
  /^(?:为什么|为何|怎么理解|解释(?:一下)?|分析(?:一下)?|总结(?:一下)?|介绍(?:一下)?|请问|什么是|有哪些区别|对比一下|what\b|why\b|how\s+does\b|explain\b|summarize\b|tell\s+me\s+about\b)/i;

const MUTATION_INTENT_IN_QA_RE =
  /(?:修改|改成|改为|调整|生成|重写|绘制|添加|新增|删除|移除|修复|优化|同步|走查|审查|规整|替换|挂载|绑定|切换|提炼|导入|沉淀|入库|存入|保存|归档|封装|打包.*套装|打包成|组装|收纳|编写|撰写|起草|制作|录入|write_html|patch_html|patch_sketch|generate_wireframe|run_design_review|bind_project_resources|create_design_system|save_workspace_resource|save_brand_kit|\b(?:change|update|modify|edit|create|generate|build|add|remove|delete|fix|refactor|sync|review|audit|patch|bind|mount|switch|extract|apply|precipitate|save|persist|store|archive|package|assemble|author|write|draft|bundle|publish)\b)/i;

export function isPureConversationalQaPrompt(prompt: string): boolean {
  const trimmed = (prompt || '').trim();
  if (!trimmed || trimmed.length > 360) return false;
  if (MUTATION_INTENT_IN_QA_RE.test(trimmed)) return false;
  if (PURE_QA_PROMPT_RE.test(trimmed)) return true;
  if ((trimmed.endsWith('?') || trimmed.endsWith('？')) && trimmed.length <= 160) {
    return true;
  }
  return false;
}

/**
 * Classifies an incoming Agent turn into `'fast'`, `'flagship'`, or `'default'` routing tier.
 */
export function classifyAgentWorkloadTier(
  request: Pick<
    AgentRunRequest,
    'stage' | 'prompt' | 'syncSource' | 'annotation' | 'isAutoHealPass'
  >
): 'fast' | 'flagship' | 'default' {
  if (request.isAutoHealPass || request.syncSource || request.annotation) {
    return 'flagship';
  }
  if (isPureConversationalQaPrompt(request.prompt)) {
    return 'fast';
  }
  if (request.stage === 'prototype') {
    return 'flagship';
  }
  if (request.stage === 'sketch') {
    return 'flagship';
  }
  return 'default';
}
