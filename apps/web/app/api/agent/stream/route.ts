import {
  assertSafeByokBaseUrl,
  checkRateLimit,
  formatModelErrorForUser,
  getLocalCliAccessPolicy,
  MODEL_NOT_CONFIGURED_MESSAGE,
  normalizeExplicitCliModel,
  resolveModelRuntime,
  startAgentRun,
} from '@hidesign/agent-core';
import {
  getAuthMode,
  getPersistentWorkspaceUsage,
  getProjectById,
  getWorkspaceByokConfig,
  recordPersistentWorkspaceUsage,
  resolveRequestUser,
  updateProjectAtomic,
} from '@hidesign/db';
import {
  isDailyRunQuotaExceeded,
  isLocalCliProvider,
  mergeAgentResultIntoLatestProject,
  resolveRequestUiLocale,
  type AgentRunRequest,
} from '@hidesign/shared';
import { createAgentRunSseResponse } from '../../../../src/lib/agentSseResponse';
import { buildServerVersionActor, checkWorkspacePermission } from '../../../../src/lib/authz';
import { publishCollabProjectUpdate } from '../../../../src/lib/collabHub';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const denied = checkWorkspacePermission(user, 'project:write');
  if (denied) return denied;

  const rl = await checkRateLimit(`agent:${user.workspaceId}`);
  if (!rl.allowed) {
    const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
    return new Response(
      JSON.stringify({ error: '请求过于频繁，请稍后再试' }),
      {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(retryAfter),
          'X-RateLimit-Limit': String(rl.limit),
          'X-RateLimit-Remaining': '0',
        },
      }
    );
  }

  const currentUsage = await getPersistentWorkspaceUsage(user.workspaceId);
  if (isDailyRunQuotaExceeded(currentUsage)) {
    return new Response(
      JSON.stringify({ error: `已达到今日额度上限 (${currentUsage.dailyRunLimit} 次)` }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return new Response(JSON.stringify({ error: 'Request body must be a JSON object' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const body = rawBody as AgentRunRequest;
  const project = await getProjectById(body.projectId, user.workspaceId);
  if (!project) {
    return new Response(JSON.stringify({ error: 'Project not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const vaultByok =
    body.byok && (isLocalCliProvider(body.byok.provider) || body.byok.apiKey?.trim())
      ? body.byok
      : await getWorkspaceByokConfig(user.workspaceId);
  const effectiveRequest: AgentRunRequest = {
    ...body,
    byok: vaultByok,
    locale: resolveRequestUiLocale(request.headers, body.locale),
  };

  if (isLocalCliProvider(effectiveRequest.byok?.provider)) {
    const policy = getLocalCliAccessPolicy();
    if (!policy.allowed) {
      return new Response(
        JSON.stringify({
          code: 'MODEL_ERROR',
          error: `${policy.reason || '当前环境已禁用本地 CLI 接入'}｜请打开右上角「模型配置」切换至云端 API。`,
        }),
        {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
    try {
      normalizeExplicitCliModel(effectiveRequest.byok?.model);
    } catch (modelErr) {
      return new Response(
        JSON.stringify({
          code: 'MODEL_ERROR',
          error: modelErr instanceof Error ? modelErr.message : '无效的本地 CLI 模型名称',
        }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
  }

  if (
    effectiveRequest.byok &&
    !isLocalCliProvider(effectiveRequest.byok.provider) &&
    effectiveRequest.byok.baseUrl?.trim()
  ) {
    try {
      await assertSafeByokBaseUrl(effectiveRequest.byok.baseUrl);
    } catch (urlErr) {
      const diag = formatModelErrorForUser(
        urlErr,
        effectiveRequest.byok.provider,
        effectiveRequest.byok.model
      );
      return new Response(
        JSON.stringify({
          code: 'MODEL_ERROR',
          error: diag.hint ? `${diag.error}｜${diag.hint}` : diag.error,
          hint: diag.hint,
        }),
        {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
  }

  // Never fabricate mock AI responses or consume quota when no cloud API Key or enabled local CLI is configured.
  if (!resolveModelRuntime(effectiveRequest.byok)) {
    return new Response(
      JSON.stringify({
        code: 'MODEL_NOT_CONFIGURED',
        error: MODEL_NOT_CONFIGURED_MESSAGE,
      }),
      {
        status: 428,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  const actor = buildServerVersionActor(user, getAuthMode());
  const { run, alreadyRunning } = startAgentRun({
    project,
    request: effectiveRequest,
    workspaceId: user.workspaceId,
    actor,
    persistProject: async (projectBeforeRun, result) => {
      // Atomic stage-scoped diff merge preserves any mid-stream stage switches, renames, comments,
      // or concurrent edits. If the project/workspace was deleted mid-flight, updateProjectAtomic
      // returns null — NEVER resurrect a deleted project via saveProject().
      const merged = await updateProjectAtomic(body.projectId, user.workspaceId, (latestBeforeSave) =>
        mergeAgentResultIntoLatestProject(
          latestBeforeSave,
          result.project,
          effectiveRequest.stage,
          projectBeforeRun,
          { actor, locale: effectiveRequest.locale }
        )
      );
      if (merged) {
        publishCollabProjectUpdate({
          workspaceId: user.workspaceId,
          projectId: merged.id,
          senderUserId: user.id,
          senderUserName: user.name,
          updatedAt: merged.updatedAt,
          changedKeys: [
            'files',
            'sketchSceneJson',
            ...(effectiveRequest.stage === 'sketch' ? ['replaceSketchScene'] : []),
            'productGraph',
            'versions',
            'messages',
          ],
          project: merged,
        });
      }
      return merged || result.project;
    },
    onCompleted: async (result) => {
      const reportedTokens = result.tokenUsage?.totalTokens;
      let meteredTokens: number;
      if (typeof reportedTokens === 'number' && Number.isFinite(reportedTokens) && reportedTokens > 0) {
        meteredTokens = Math.round(reportedTokens);
      } else {
        const artifactChars = Object.values(result.project?.files || {}).reduce(
          (sum, html) => sum + (html?.length || 0),
          0
        );
        const rawChars =
          (effectiveRequest.prompt?.length || 0) +
          (result.reply?.length || 0) +
          (result.thinking?.length || 0) +
          Math.min(artifactChars, 60_000);
        meteredTokens = Math.max(1, Math.ceil(rawChars / 3.5));
      }
      await recordPersistentWorkspaceUsage(user.workspaceId, meteredTokens).catch(() => undefined);
    },
  });

  if (alreadyRunning) {
    return new Response(
      JSON.stringify({
        error: '该项目已有任务正在运行',
        runId: run.runId,
        run,
      }),
      {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  const sse = createAgentRunSseResponse({
    runId: run.runId,
    workspaceId: user.workspaceId,
    requestSignal: request.signal,
    mode: 'start',
    extraHeaders: {
      'X-RateLimit-Limit': String(rl.limit),
      'X-RateLimit-Remaining': String(rl.remaining),
    },
  });

  if (!sse) {
    return new Response(JSON.stringify({ error: 'Failed to attach to agent run' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return sse;
}
