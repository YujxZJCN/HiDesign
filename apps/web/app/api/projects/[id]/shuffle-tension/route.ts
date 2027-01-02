import { NextResponse } from 'next/server';
import {
  acknowledgeTensionShuffleJob,
  assertSafeByokBaseUrl,
  checkRateLimit,
  formatModelErrorForUser,
  getLocalCliAccessPolicy,
  getTensionShuffleJob,
  listActiveTensionShuffleJobs,
  MODEL_NOT_CONFIGURED_MESSAGE,
  normalizeExplicitCliModel,
  resolveCloudModel,
  resolveModelRuntime,
  startTensionShuffleJob,
  waitForTensionShuffleJob,
} from '@hidesign/agent-core';
import {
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
  applyTensionCardUpdate,
  hasWorkspacePermission,
  isDailyRunQuotaExceeded,
  isLocalCliProvider,
  LOCAL_CLI_DEFAULT_MODEL,
  resolveRequestUiLocale,
  stripHistoricalVersionContent,
  type ByokProviderConfig,
} from '@hidesign/shared';
import {
  checkRequestByokPermission,
  checkWorkspacePermission,
  localizeRequestError,
} from '../../../../../src/lib/authz';
import { publishCollabProjectUpdate } from '../../../../../src/lib/collabHub';
import {
  API_BODY_LIMIT_PROFILE_BYTES,
  readJsonBodyWithLimit,
} from '../../../../../src/lib/requestBodyLimit';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { id } = await context.params;
  const url = new URL(request.url);
  const jobId = url.searchParams.get('jobId')?.trim() || '';
  const wait = url.searchParams.get('wait') === '1';

  if (jobId) {
    const existing = getTensionShuffleJob(jobId, user.workspaceId);
    if (!existing || existing.job.projectId !== id) {
      return NextResponse.json({ error: 'Shuffle job not found' }, { status: 404 });
    }
    const lite = url.searchParams.get('lite') === '1';
    if (!wait) {
      return NextResponse.json(
        {
          job: existing.job,
          card: existing.job.card,
          project:
            lite && existing.project
              ? stripHistoricalVersionContent(existing.project)
              : existing.project,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const waited = await waitForTensionShuffleJob(jobId, user.workspaceId, {
      signal: request.signal,
    });
    if (!waited.found) {
      return NextResponse.json({ error: 'Shuffle job not found' }, { status: 404 });
    }
    if (waited.aborted) {
      return NextResponse.json(
        { job: waited.job, background: true },
        { status: 202, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (
      hasWorkspacePermission(user.role, 'project:write', {
        isWorkspaceOwner: user.isWorkspaceOwner,
      })
    ) {
      acknowledgeTensionShuffleJob(jobId, user.workspaceId);
    }
    if (waited.job.status === 'error') {
      return NextResponse.json(
        {
          error: localizeRequestError(request, waited.job.error || '重新生成方向失败'),
          job: waited.job,
        },
        { status: 500, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    return NextResponse.json(
      {
        job: waited.job,
        card: waited.job.card,
        project:
          lite && waited.project ? stripHistoricalVersionContent(waited.project) : waited.project,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const jobs = listActiveTensionShuffleJobs(user.workspaceId, { projectId: id });
  return NextResponse.json({ jobs }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const user = await resolveRequestUser(request);
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const denied = checkWorkspacePermission(user, 'project:write', request);
    if (denied) return denied;

    const { id } = await context.params;
    const lite = new URL(request.url).searchParams.get('lite') === '1';
    const parsedBody = await readJsonBodyWithLimit<{
      tensionId?: string;
      previousTitles?: string[];
      byok?: Partial<ByokProviderConfig>;
      collabClientId?: string;
      locale?: unknown;
    }>(request, {
      maxBytes: API_BODY_LIMIT_PROFILE_BYTES,
    });
    if (!parsedBody.ok && parsedBody.status === 413) {
      return parsedBody.response;
    }
    const body = parsedBody.ok ? parsedBody.data : {};
    const byokDenied = checkRequestByokPermission(user, body.byok, request);
    if (byokDenied) return byokDenied;
    const senderClientId =
      typeof body.collabClientId === 'string'
        ? body.collabClientId.trim().slice(0, 80) || undefined
        : undefined;

    const tensionId = typeof body.tensionId === 'string' ? body.tensionId.trim() : '';
    if (!tensionId) {
      return NextResponse.json({ error: 'Missing tensionId' }, { status: 400 });
    }

    const project = await getProjectById(id, user.workspaceId);
    if (!project) {
      return NextResponse.json({ error: 'Project not found' }, { status: 404 });
    }

    if (!project.productGraph.tensionCards.some((c) => c.id === tensionId)) {
      return NextResponse.json({ error: 'Direction card not found' }, { status: 404 });
    }

    // If a shuffle is already running on this project, let client attach instead of double-charging rate limit
    const activeJobs = listActiveTensionShuffleJobs(user.workspaceId, { projectId: id }).filter(
      (j) => j.status === 'running'
    );
    if (activeJobs.length > 0) {
      const runningJob = activeJobs[0];
      if (runningJob.tensionId !== tensionId) {
        return NextResponse.json(
          {
            error: localizeRequestError(request, '当前项目已有方向正在重新生成中'),
            job: runningJob,
          },
          { status: 409, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const joined = await waitForTensionShuffleJob(runningJob.jobId, user.workspaceId, {
        signal: request.signal,
      });
      if (!joined.found) {
        return NextResponse.json({ error: 'Shuffle job not found' }, { status: 404 });
      }
      if (joined.aborted) {
        return NextResponse.json(
          { job: joined.job, background: true },
          { status: 202, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      acknowledgeTensionShuffleJob(runningJob.jobId, user.workspaceId);
      if (joined.job.status === 'error') {
        return NextResponse.json(
          {
            error: localizeRequestError(request, joined.job.error || '重新生成方向失败'),
            job: joined.job,
          },
          { status: 500, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      return NextResponse.json(
        {
          job: joined.job,
          card: joined.job.card,
          project:
            lite && joined.project
              ? stripHistoricalVersionContent(joined.project)
              : joined.project,
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const rate = await checkRateLimit(`shuffle-tension:${user.workspaceId}`);
    if (!rate.allowed) {
      const retryAfter = Math.max(1, rate.resetAtEpochSec - Math.floor(Date.now() / 1000));
      return NextResponse.json(
        { error: localizeRequestError(request, `请求过于频繁，请 ${retryAfter} 秒后再试`) },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': String(rate.limit),
            'X-RateLimit-Remaining': '0',
          },
        }
      );
    }

    const currentUsage = await getPersistentWorkspaceUsage(user.workspaceId);
    if (isDailyRunQuotaExceeded(currentUsage)) {
      return NextResponse.json(
        {
          error: localizeRequestError(
            request,
            `已达到今日额度上限 (${currentUsage.dailyRunLimit} 次)`
          ),
        },
        { status: 429 }
      );
    }

    const cliAllowed = getLocalCliAccessPolicy().allowed;
    const routingChain = await getWorkspaceByokRoutingChain(user.workspaceId, {
      taskTier: 'fast',
      allowLocalCli: cliAllowed,
    });
    const savedByok = routingChain[0] || (await getWorkspaceByokConfig(user.workspaceId));
    const rawFallbackConfigs =
      body.byok && (isLocalCliProvider(body.byok.provider) || body.byok.apiKey?.trim())
        ? []
        : routingChain.slice(1);
    const fallbackByokConfigs: ByokProviderConfig[] = [];
    for (const candidate of rawFallbackConfigs) {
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
    const savedCloudByok =
      savedByok && !isLocalCliProvider(savedByok.provider) ? savedByok : undefined;
    const effectiveByok: ByokProviderConfig | undefined =
      body.byok && isLocalCliProvider(body.byok.provider)
        ? {
            provider: body.byok.provider,
            model: body.byok.model?.trim() || LOCAL_CLI_DEFAULT_MODEL,
            apiKey: '',
            visionSupported: body.byok.visionSupported,
          }
        : body.byok?.apiKey?.trim()
          ? {
              provider: body.byok.provider || savedCloudByok?.provider || 'openrouter',
              model: body.byok.model || savedCloudByok?.model || '',
              apiKey: body.byok.apiKey.trim(),
              baseUrl: body.byok.baseUrl ?? savedCloudByok?.baseUrl,
              visionSupported: body.byok.visionSupported ?? savedCloudByok?.visionSupported,
            }
          : savedByok || undefined;

    if (effectiveByok && !isLocalCliProvider(effectiveByok.provider) && effectiveByok.baseUrl?.trim()) {
      try {
        await assertSafeByokBaseUrl(effectiveByok.baseUrl);
      } catch (urlErr) {
        const diag = formatModelErrorForUser(urlErr, effectiveByok.provider, effectiveByok.model);
        return NextResponse.json(
          {
            code: 'MODEL_ERROR',
            error: localizeRequestError(
              request,
              diag.hint ? `${diag.error}｜${diag.hint}` : diag.error
            ),
            hint: diag.hint ? localizeRequestError(request, diag.hint) : undefined,
          },
          { status: 400 }
        );
      }
    }

    if (isLocalCliProvider(effectiveByok?.provider)) {
      const policy = getLocalCliAccessPolicy();
      if (!policy.allowed) {
        return NextResponse.json(
          {
            code: 'MODEL_ERROR',
            error: localizeRequestError(
              request,
              policy.reason || '当前环境已禁用本地 CLI 接入'
            ),
          },
          { status: 403 }
        );
      }
      try {
        normalizeExplicitCliModel(effectiveByok?.model);
      } catch (modelErr) {
        return NextResponse.json(
          {
            code: 'MODEL_ERROR',
            error: localizeRequestError(
              request,
              modelErr instanceof Error ? modelErr.message : '无效的本地 CLI 模型名称'
            ),
          },
          { status: 400 }
        );
      }
    }

    const hasResolvedModel = isLocalCliProvider(effectiveByok?.provider)
      ? Boolean(resolveModelRuntime(effectiveByok))
      : Boolean(resolveCloudModel(effectiveByok));
    if (!hasResolvedModel) {
      return NextResponse.json(
        {
          code: 'MODEL_NOT_CONFIGURED',
          error: localizeRequestError(request, MODEL_NOT_CONFIGURED_MESSAGE),
        },
        { status: 428 }
      );
    }

    const quotaReservation = await reservePersistentWorkspaceRunQuota(user.workspaceId);
    if (!quotaReservation.allowed) {
      return NextResponse.json(
        {
          error: localizeRequestError(
            request,
            `已达到今日额度上限 (${quotaReservation.usage.dailyRunLimit} 次)`
          ),
        },
        { status: 429 }
      );
    }

    const { job, alreadyRunning } = startTensionShuffleJob({
      project,
      tensionId,
      byok: effectiveByok,
      fallbackByokConfigs,
      locale: resolveRequestUiLocale(request.headers, body.locale),
      previousTitles: Array.isArray(body.previousTitles)
        ? body.previousTitles.filter((t): t is string => typeof t === 'string').slice(0, 8)
        : undefined,
      persistResult: async (nextCard) => {
        const saved = await updateProjectAtomic(id, user.workspaceId, (latest) =>
          applyTensionCardUpdate(latest, tensionId, nextCard)
        );
        if (saved) {
          publishCollabProjectUpdate({
            workspaceId: user.workspaceId,
            projectId: saved.id,
            senderClientId,
            senderUserId: user.id,
            senderUserName: user.name,
            updatedAt: saved.updatedAt,
            changedKeys: ['productGraph'],
            project: saved,
          });
          await recordIncrementalWorkspaceTokens(user.workspaceId, 350).catch(() => undefined);
        }
        return saved;
      },
    });

    if (alreadyRunning) {
      await releaseReservedWorkspaceRunQuota(user.workspaceId).catch(() => undefined);
      if (job.tensionId !== tensionId) {
        return NextResponse.json(
          { error: localizeRequestError(request, '当前项目已有方向正在重新生成中'), job },
          { status: 409, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }

    const waited = await waitForTensionShuffleJob(job.jobId, user.workspaceId, {
      signal: request.signal,
    });
    if (!waited.found) {
      return NextResponse.json({ error: 'Shuffle job not found' }, { status: 404 });
    }
    if (waited.aborted) {
      // Client refreshed or disconnected mid-flight; background job stays alive & saves atomically
      return NextResponse.json(
        { job: waited.job, background: true },
        { status: 202, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    acknowledgeTensionShuffleJob(job.jobId, user.workspaceId);
    if (waited.job.status === 'error') {
      return NextResponse.json(
        {
          error: localizeRequestError(request, waited.job.error || '重新生成方向失败'),
          job: waited.job,
        },
        { status: 500, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    return NextResponse.json(
      {
        job: waited.job,
        card: waited.job.card,
        project:
          lite && waited.project ? stripHistoricalVersionContent(waited.project) : waited.project,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: localizeRequestError(request, message || '重新生成方向失败') },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const user = await resolveRequestUser(request);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const denied = checkWorkspacePermission(user, 'project:write', request);
  if (denied) return denied;

  const { id } = await context.params;
  const url = new URL(request.url);
  const jobId = url.searchParams.get('jobId')?.trim() || '';
  if (!jobId) {
    return NextResponse.json({ error: 'Missing jobId' }, { status: 400 });
  }
  const existing = getTensionShuffleJob(jobId, user.workspaceId);
  if (existing && existing.job.projectId === id) {
    acknowledgeTensionShuffleJob(jobId, user.workspaceId);
  }
  return NextResponse.json({ ok: true });
}
