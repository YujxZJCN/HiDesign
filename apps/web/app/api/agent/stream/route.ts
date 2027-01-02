import {
  assertSafeByokBaseUrl,
  checkRateLimit,
  classifyAgentWorkloadTier,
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
  getWorkspaceByokRoutingChain,
  recordIncrementalWorkspaceTokens,
  releaseReservedWorkspaceRunQuota,
  reservePersistentWorkspaceRunQuota,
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
import {
  buildServerVersionActor,
  checkRequestByokPermission,
  checkWorkspacePermission,
  localizeRequestError,
} from '../../../../src/lib/authz';
import {
  publishCollabProjectUpdate,
  publishWorkspaceResourcesUpdated,
} from '../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_MULTIMODAL_BYTES,
  readJsonBodyWithLimit,
} from '../../../../src/lib/requestBodyLimit';
import { estimateIncrementalTurnTokens } from '../../../../src/lib/turnTokenMetering';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const user = await resolveRequestUser(request);
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const denied = checkWorkspacePermission(user, 'project:write', request);
  if (denied) return denied;

  const rl = await checkRateLimit(`agent:${user.workspaceId}`);
  if (!rl.allowed) {
    const retryAfter = Math.max(1, rl.resetAtEpochSec - Math.floor(Date.now() / 1000));
    return new Response(
      JSON.stringify({ error: localizeRequestError(request, '请求过于频繁，请稍后再试') }),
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

  // Fast pre-flight quota read before parsing a potentially large multimodal JSON body;
  // final atomic run reservation occurs below right before launching `startAgentRun`.
  const currentUsage = await getPersistentWorkspaceUsage(user.workspaceId);
  if (isDailyRunQuotaExceeded(currentUsage)) {
    return new Response(
      JSON.stringify({
        error: localizeRequestError(
          request,
          `已达到今日额度上限 (${currentUsage.dailyRunLimit} 次)`
        ),
      }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const parsedBody = await readJsonBodyWithLimit<AgentRunRequest>(request, {
    maxBytes: API_BODY_LIMIT_MULTIMODAL_BYTES,
    invalidBodyError: 'Invalid JSON body',
  });
  if (!parsedBody.ok) {
    return parsedBody.response;
  }
  const body = parsedBody.data;
  const byokDenied = checkRequestByokPermission(user, body.byok, request);
  if (byokDenied) return byokDenied;

  const project = await getProjectById(body.projectId, user.workspaceId);
  if (!project) {
    return new Response(JSON.stringify({ error: 'Project not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const hasExplicitRequestByok = Boolean(
    body.byok && (isLocalCliProvider(body.byok.provider) || body.byok.apiKey?.trim())
  );
  const taskTier = classifyAgentWorkloadTier(body);
  const cliAllowed = getLocalCliAccessPolicy().allowed;
  const routingChain = hasExplicitRequestByok
    ? []
    : await getWorkspaceByokRoutingChain(user.workspaceId, {
        taskTier,
        allowLocalCli: cliAllowed,
      });
  const vaultByok = hasExplicitRequestByok
    ? body.byok
    : routingChain[0] || (await getWorkspaceByokConfig(user.workspaceId));
  const fallbackByokConfigs: NonNullable<AgentRunRequest['byok']>[] = [];
  for (const candidate of routingChain.slice(1)) {
    try {
      if (isLocalCliProvider(candidate.provider)) {
        if (!cliAllowed) continue;
        normalizeExplicitCliModel(candidate.model);
      } else if (candidate.baseUrl?.trim()) {
        await assertSafeByokBaseUrl(candidate.baseUrl);
      }
      fallbackByokConfigs.push(candidate);
    } catch {
      // Drop any failover candidate that fails request-time DNS/SSRF or CLI validation
    }
  }
  const actor = buildServerVersionActor(user, getAuthMode());
  const effectiveRequest: AgentRunRequest = {
    ...body,
    actor,
    byok: vaultByok,
    locale: resolveRequestUiLocale(request.headers, body.locale),
  };

  if (isLocalCliProvider(effectiveRequest.byok?.provider)) {
    const policy = getLocalCliAccessPolicy();
    if (!policy.allowed) {
      return new Response(
        JSON.stringify({
          code: 'MODEL_ERROR',
          error: localizeRequestError(
            request,
            `${policy.reason || '当前环境已禁用本地 CLI 接入'}｜请打开右上角「模型配置」切换至云端 API。`
          ),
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
          error: localizeRequestError(
            request,
            modelErr instanceof Error ? modelErr.message : '无效的本地 CLI 模型名称'
          ),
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
          error: localizeRequestError(
            request,
            diag.hint ? `${diag.error}｜${diag.hint}` : diag.error
          ),
          hint: diag.hint ? localizeRequestError(request, diag.hint) : undefined,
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
        error: localizeRequestError(request, MODEL_NOT_CONFIGURED_MESSAGE),
      }),
      {
        status: 428,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  // Atomically reserve 1 daily run credit BEFORE starting the run so concurrent stream launches
  // cannot bypass `HIDESIGN_DAILY_RUN_LIMIT` and stopped/aborted mid-stream runs are still metered.
  const reservation = await reservePersistentWorkspaceRunQuota(user.workspaceId);
  if (!reservation.allowed) {
    return new Response(
      JSON.stringify({
        error: localizeRequestError(
          request,
          `已达到今日额度上限 (${reservation.usage.dailyRunLimit} 次)`
        ),
      }),
      { status: 429, headers: { 'Content-Type': 'application/json' } }
    );
  }

  let accountedTokensSoFar = 0;
  let tokenFlushChain: Promise<unknown> = Promise.resolve();
  const enqueueTokenDelta = (delta: number): Promise<void> => {
    const clean = Number.isFinite(delta) && delta > 0 ? Math.round(delta) : 0;
    if (clean <= 0) return Promise.resolve();
    accountedTokensSoFar += clean;
    const next = tokenFlushChain.then(() =>
      recordIncrementalWorkspaceTokens(user.workspaceId, clean).catch(() => undefined)
    );
    tokenFlushChain = next.then(
      () => undefined,
      () => undefined
    );
    return next.then(() => undefined);
  };

  const { run, alreadyRunning } = startAgentRun({
    project,
    request: effectiveRequest,
    workspaceId: user.workspaceId,
    fallbackByokConfigs,
    actor,
    onResourcesMutated: (ev) => {
      publishWorkspaceResourcesUpdated(user.workspaceId, {
        action: ev.action,
        ...(ev.resource ? { resourceId: ev.resource.id } : {}),
        ...(ev.brandKit ? { brandKitId: ev.brandKit.id } : {}),
        senderUserId: user.id,
      });
    },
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
            'resourceLock',
            'versions',
            'messages',
          ],
          project: merged,
        });
      }
      if (result.resourcesMutated) {
        publishWorkspaceResourcesUpdated(user.workspaceId, {
          action: 'agent_resource_created',
          ...(result.createdBrandKitId ? { brandKitId: result.createdBrandKitId } : {}),
          senderUserId: user.id,
        });
      }
      return merged || result.project;
    },
    onStepTokenUsage: (stepTokens) => enqueueTokenDelta(stepTokens),
    onSettled: async ({ status, result, thinkingChars, textChars }) => {
      let targetTotalTokens = 0;
      if (result) {
        const reportedTokens = result.tokenUsage?.totalTokens;
        targetTotalTokens =
          typeof reportedTokens === 'number' && Number.isFinite(reportedTokens) && reportedTokens > 0
            ? Math.round(reportedTokens)
            : estimateIncrementalTurnTokens(project, result, effectiveRequest);
      } else if ((status === 'aborted' || status === 'error') && accountedTokensSoFar === 0) {
        // Fallback estimate when a run was aborted mid-step before the provider emitted step usage
        const streamedOutputChars = Math.max(0, thinkingChars + textChars);
        if (streamedOutputChars > 0) {
          const promptApprox = Math.ceil((effectiveRequest.prompt || '').length / 3);
          targetTotalTokens = Math.max(32, promptApprox + Math.ceil(streamedOutputChars / 3));
        }
      }
      const remainder = Math.max(0, targetTotalTokens - accountedTokensSoFar);
      if (remainder > 0) {
        await enqueueTokenDelta(remainder);
      }
      await tokenFlushChain;
    },
  });

  if (alreadyRunning) {
    await releaseReservedWorkspaceRunQuota(user.workspaceId).catch(() => undefined);
    return new Response(
      JSON.stringify({
        error: localizeRequestError(request, '该项目已有任务正在运行'),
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
