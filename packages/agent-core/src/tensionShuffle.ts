import { generateText } from 'ai';
import {
  listWorkspaceBrandKits,
  listWorkspaceResources,
} from '@hidesign/db';
import {
  translateUiText,
  type ByokProviderConfig,
  type ProjectRecord,
  type TensionCard,
  type TensionShuffleJobSnapshot,
  type UiLocale,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import {
  formatAvailableDesignSystemsForPrompt,
  loadAssetCatalog,
  type DesignSystemPromptCandidate,
} from './assetsLoader';
import { generateLocalCliText } from './localCliRunner';
import {
  formatModelErrorForUser,
  isRetryableFailoverModelError,
  resolveModelRuntime,
} from './modelRouter';
import { resolveActiveProjectResourceBundle } from './resourceAgentContext';

export interface ShuffleTensionPromptInput {
  projectName: string;
  brief: string;
  targetCard: TensionCard;
  siblingCards: TensionCard[];
  previousTitles?: string[];
  availableDesignSystems: DesignSystemPromptCandidate[];
  resourceConstraintPrompt?: string;
  locale?: UiLocale;
}

export function buildShuffleResourceConstraintPrompt(opts: {
  mountedBrandKit: WorkspaceBrandKitRecord | null;
  tier1Resources: readonly WorkspaceResourceRecord[];
  locale?: UiLocale;
}): string {
  const { mountedBrandKit, tier1Resources, locale = 'zh' } = opts;
  const isEn = locale === 'en';
  const lines: string[] = [];

  if (mountedBrandKit) {
    if (isEn) {
      lines.push(
        `Mounted Brand Kit: "${mountedBrandKit.name}"${
          mountedBrandKit.designSystemSlug
            ? ` (official Design System slug: "${mountedBrandKit.designSystemSlug}" — prioritize "${mountedBrandKit.designSystemSlug}" when the direction aligns with the brand identity)`
            : ''
        }`
      );
    } else {
      lines.push(
        `当前项目已挂载品牌套装：「${mountedBrandKit.name}」${
          mountedBrandKit.designSystemSlug
            ? `（官方关联设计规范 slug：「${mountedBrandKit.designSystemSlug}」——当新方向契合品牌主调时请优先选用该 slug）`
            : ''
        }`
      );
    }
  }

  for (const res of tier1Resources) {
    if (res.metaJson.kind === 'glossary') {
      const pref = res.metaJson.preferredTerms
        .slice(0, 10)
        .map((t) => `"${t.term}"`)
        .join(', ');
      const forbidden = res.metaJson.forbiddenTerms
        .slice(0, 12)
        .map((f) =>
          f.replacement ? `"${f.forbidden}" -> "${f.replacement}"` : `"${f.forbidden}"`
        )
        .join(', ');
      if (pref || forbidden) {
        lines.push(
          isEn
            ? `Brand Glossary "${res.name}":${pref ? ` preferred terms=[${pref}];` : ''}${
                forbidden ? ` FORBIDDEN terms (NEVER output)=[${forbidden}]` : ''
              }`
            : `品牌术语词表「${res.name}」：${pref ? `推荐规范词=[${pref}]；` : ''}${
                forbidden ? `严禁出现禁用词=[${forbidden}]` : ''
              }`
        );
      }
    } else if (res.metaJson.kind === 'dataset') {
      const cols = res.metaJson.columns
        .slice(0, 10)
        .map((c) => c.name)
        .join(', ');
      if (cols) {
        lines.push(
          isEn
            ? `Domain Dataset "${res.name}" (${res.uri}): real fields=[${cols}]`
            : `业务数据集「${res.name}」(${res.uri})：真实字段=[${cols}]`
        );
      }
    }
  }

  return lines.join('\n');
}

export function sanitizeTensionCardWithGlossary(
  card: TensionCard,
  tier1Resources: readonly WorkspaceResourceRecord[]
): TensionCard {
  const glossaries = tier1Resources.filter(
    (r) => r.metaJson.kind === 'glossary' && r.metaJson.forbiddenTerms.length > 0
  );
  if (glossaries.length === 0) return card;

  const replaceInField = (raw: string): string => {
    let out = raw;
    for (const res of glossaries) {
      if (res.metaJson.kind !== 'glossary') continue;
      for (const entry of res.metaJson.forbiddenTerms) {
        const forbidden = (entry.forbidden || '').trim();
        const replacement = (entry.replacement || '').trim();
        if (!forbidden || !replacement) continue;
        const escaped = forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = /^[A-Za-z0-9][A-Za-z0-9 _-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/.test(forbidden)
          ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi')
          : new RegExp(escaped, 'gi');
        out = out.replace(re, replacement);
      }
    }
    return out;
  };

  return {
    ...card,
    title: replaceInField(card.title),
    tagline: replaceInField(card.tagline),
    persona: replaceInField(card.persona),
    differentiator: replaceInField(card.differentiator),
  };
}

/**
 * Builds a concise, focused prompt to regenerate a SINGLE product direction card
 * without duplicating sibling cards or repeating previously rejected titles.
 */
export function buildShuffleTensionPrompt(input: ShuffleTensionPromptInput): string {
  const siblingsText =
    input.siblingCards.length > 0
      ? input.siblingCards
          .map(
            (c, i) =>
              `${i + 1}. 「${c.title}」：${c.tagline}（人群：${c.persona}；差异：${c.differentiator}${
                c.recommendedDesignSystem ? `；推荐规范：${c.recommendedDesignSystem}` : ''
              }）`
          )
          .join('\n')
      : '（暂无其它对比方向）';

  const avoidTitles = Array.from(
    new Set(
      [input.targetCard.title, ...(input.previousTitles || [])]
        .map((t) => t.trim())
        .filter(Boolean)
    )
  ).slice(0, 8);

  const dsCatalogPrompt = formatAvailableDesignSystemsForPrompt(input.availableDesignSystems, {
    language: input.locale === 'en' ? 'en' : 'zh',
    compactParens: true,
    maxBuiltins: 48,
    maxCustom: 12,
  });

  if (input.locale === 'en') {
    const enSiblings =
      input.siblingCards.length > 0
        ? input.siblingCards
            .map(
              (c, i) =>
                `${i + 1}. "${c.title}": ${c.tagline} (Persona: ${c.persona}; Focus: ${c.differentiator}${
                  c.recommendedDesignSystem ? `; System: ${c.recommendedDesignSystem}` : ''
                })`
            )
            .join('\n')
        : '(No sibling directions)';
    return [
      `Project Name: ${input.projectName}`,
      `Product Brief: ${input.brief}`,
      '',
      'Existing sibling product directions (your new direction MUST establish a distinct positioning & trade-off):',
      enSiblings,
      '',
      `Direction to replace: "${input.targetCard.title}" — ${input.targetCard.tagline}`,
      avoidTitles.length > 1
        ? `Do NOT repeat these previously seen direction titles: ${avoidTitles.join(', ')}`
        : 'Propose a clearly distinct positioning angle from the replaced direction.',
      input.resourceConstraintPrompt ? `\nActive Project Brand & Domain Constraints:\n${input.resourceConstraintPrompt}` : '',
      '',
      dsCatalogPrompt,
      '',
      'Output strictly a single JSON object (no prose or extra text outside JSON) with these fields:',
      '{',
      '  "title": "Concise vivid English direction title (2-5 words, concrete, zero buzzwords)",',
      '  "tagline": "One-sentence core scenario and experience priority (8-22 words)",',
      '  "persona": "Specific target user and usage moment (10-28 words)",',
      '  "differentiator": "Clear primary screen focus and intentional feature trade-off (12-32 words)",',
      '  "recommendedDesignSystem": "Pick 1 best-matching slug from Available Design Systems above",',
      '  "accentHint": "#hex accent color matching the recommended design system (optional)"',
      '}',
    ].join('\n');
  }

  return [
    `项目名称：${input.projectName}`,
    `产品简报：${input.brief}`,
    '',
    '当前保留的其它产品方向（新方案必须与它们形成清晰的定位取舍，不可雷同）：',
    siblingsText,
    '',
    `本次需要替换掉的原方向：「${input.targetCard.title}」—— ${input.targetCard.tagline}`,
    avoidTitles.length > 1
      ? `请避免重复以下已看过的方向标题：${avoidTitles.join('、')}`
      : '请给出一个与原方向明显不同的新切入角度。',
    input.resourceConstraintPrompt ? `\n项目当前挂载的品牌与业务资源约束：\n${input.resourceConstraintPrompt}` : '',
    '',
    dsCatalogPrompt,
    '',
    '请仅输出一个严格的 JSON 对象（不要任何解释、前后缀或 Markdown 以外的多余文字），字段如下：',
    '{',
    '  "title": "简短鲜明的中文方向标题（4-10字，直白有画面感，避免空泛套话）",',
    '  "tagline": "一句话说明核心使用场景与体验重心（15-36字）",',
    '  "persona": "明确的目标使用人群与使用时机（18-48字）",',
    '  "differentiator": "明确的首屏重心与主动舍弃的功能取舍（20-52字）",',
    '  "recommendedDesignSystem": "从上方可选 slug 中按该方向的产品气质与明暗极性挑选 1 个最契合的 slug",',
    '  "accentHint": "#与所选设计规范呼应的十六进制主色（可选）"',
    '}',
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = (raw || '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    return fenced[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

/**
 * Parses and normalizes a single regenerated `TensionCard` from model output while
 * strictly preserving the target card's `id` and validating `recommendedDesignSystem`.
 */
export function parseShuffledTensionCardJson(
  rawText: string,
  fallbackCard: TensionCard,
  validDesignSystemSlugs: ReadonlySet<string>,
  swatchAccentBySlug?: ReadonlyMap<string, string>
): TensionCard {
  const jsonText = stripJsonCodeFence(rawText);
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(jsonText);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('Model did not return a JSON object');
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    throw new Error('模型返回格式异常，未能解析新的方向卡片，请重试');
  }

  const cleanStr = (val: unknown, maxLen: number): string =>
    typeof val === 'string' ? val.replace(/\s+/g, ' ').trim().slice(0, maxLen) : '';

  const title = cleanStr(parsed.title, 48);
  const tagline = cleanStr(parsed.tagline, 140);
  const persona = cleanStr(parsed.persona, 180);
  const differentiator = cleanStr(parsed.differentiator, 200);

  if (!title || !tagline || !differentiator) {
    throw new Error('生成的新方向缺少必要字段，请重试');
  }

  const rawDs = cleanStr(parsed.recommendedDesignSystem, 64).toLowerCase();
  const hasValidNewDs = Boolean(rawDs && validDesignSystemSlugs.has(rawDs));
  const recommendedDesignSystem = hasValidNewDs
    ? rawDs
    : fallbackCard.recommendedDesignSystem;
  const dsChanged =
    hasValidNewDs &&
    recommendedDesignSystem.toLowerCase() !==
      (fallbackCard.recommendedDesignSystem || '').trim().toLowerCase();

  const rawAccent = cleanStr(parsed.accentHint, 24);
  const matchedSwatchAccent = swatchAccentBySlug?.get(recommendedDesignSystem.toLowerCase()) || '';
  const accentHint = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(rawAccent)
    ? rawAccent
    : dsChanged
      ? matchedSwatchAccent
      : fallbackCard.accentHint || matchedSwatchAccent || '';

  return {
    id: fallbackCard.id,
    title,
    tagline,
    persona: persona || fallbackCard.persona,
    differentiator,
    accentHint,
    recommendedDesignSystem,
  };
}

export interface ShuffleSingleTensionCardOptions {
  project: ProjectRecord;
  tensionId: string;
  byok?: ByokProviderConfig;
  /** Optional ordered failover BYOK profiles for automatic 429/5xx recovery */
  fallbackByokConfigs?: ByokProviderConfig[];
  previousTitles?: string[];
  locale?: UiLocale;
  signal?: AbortSignal;
}

export async function shuffleSingleTensionCard(
  opts: ShuffleSingleTensionCardOptions
): Promise<TensionCard> {
  const targetCard = opts.project.productGraph.tensionCards.find(
    (c) => c.id === opts.tensionId
  );
  if (!targetCard) {
    throw new Error('未找到对应的产品方向卡片');
  }

  const candidateConfigs: Array<ByokProviderConfig | undefined> = [
    opts.byok,
    ...(opts.fallbackByokConfigs || []),
  ];
  const resolvedCandidates = candidateConfigs
    .map((cfg) => resolveModelRuntime(cfg))
    .filter((r): r is NonNullable<ReturnType<typeof resolveModelRuntime>> => Boolean(r));
  // Deduplicate by (provider, modelId)
  const uniqueResolved: typeof resolvedCandidates = [];
  const seenModelKeys = new Set<string>();
  for (const item of resolvedCandidates) {
    const key = `${item.provider}::${item.modelId}::${item.kind === 'cloud' ? item.baseUrl || '' : ''}`;
    if (!seenModelKeys.has(key)) {
      seenModelKeys.add(key);
      uniqueResolved.push(item);
    }
  }

  if (uniqueResolved.length === 0) {
    throw new Error('请先配置模型 API Key 或启用本地 CLI 后再重新生成方向');
  }

  const [catalog, workspaceResources, workspaceBrandKits] = await Promise.all([
    loadAssetCatalog(opts.project.workspaceId).catch(() => null),
    listWorkspaceResources({
      workspaceId: opts.project.workspaceId || 'ws-demo',
      projectId: opts.project.id,
    }).catch(() => [] as WorkspaceResourceRecord[]),
    listWorkspaceBrandKits(opts.project.workspaceId || 'ws-demo').catch(
      () => [] as WorkspaceBrandKitRecord[]
    ),
  ]);
  const activeDsItem =
    catalog?.designSystems.find(
      (d) => d.slug === opts.project.productGraph.designSystemSlug
    ) || null;
  const resourceBundle = resolveActiveProjectResourceBundle({
    project: opts.project,
    resources: workspaceResources,
    brandKits: workspaceBrandKits,
    activeDesignSystem: activeDsItem,
  });
  const resourceConstraintPrompt = buildShuffleResourceConstraintPrompt({
    mountedBrandKit: resourceBundle.mountedBrandKit,
    tier1Resources: resourceBundle.tier1Resources,
    locale: opts.locale,
  });

  const availableDesignSystems: DesignSystemPromptCandidate[] = (catalog?.designSystems || []).map(
    (d) => ({
      slug: d.slug,
      name: d.name,
      category: d.category,
      swatch: d.swatch,
      isCustom: d.isCustom,
    })
  );
  const validSlugs = new Set(availableDesignSystems.map((d) => d.slug.toLowerCase()));
  const swatchAccentBySlug = new Map<string, string>();
  for (const d of availableDesignSystems) {
    const acc = (d.swatch?.accent || '').trim();
    if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(acc)) {
      swatchAccentBySlug.set(d.slug.toLowerCase(), acc);
    }
  }

  const siblingCards = opts.project.productGraph.tensionCards.filter(
    (c) => c.id !== opts.tensionId
  );

  const prompt = buildShuffleTensionPrompt({
    projectName: opts.project.name,
    brief: opts.project.productGraph.brief,
    targetCard,
    siblingCards,
    previousTitles: opts.previousTitles,
    availableDesignSystems,
    resourceConstraintPrompt: resourceConstraintPrompt || undefined,
    locale: opts.locale,
  });

  const systemPrompt =
    opts.locale === 'en'
      ? 'You are a principal product strategy designer. Propose a distinct, concrete product direction in restrained, natural English with zero marketing buzzwords. Output strictly a single JSON object.'
      : '你是资深产品策略设计师。请用克制、自然、具体的中文提出差异化产品定位方向，杜绝空泛宣传语和 AI 套话，严格按要求输出单个 JSON 对象。';

  let lastErr: unknown;
  let lastResolved = uniqueResolved[0];
  for (let idx = 0; idx < uniqueResolved.length; idx += 1) {
    const resolved = uniqueResolved[idx];
    lastResolved = resolved;
    const controller = new AbortController();
    const timeoutMs = resolved.kind === 'local-cli' ? 60_000 : 35_000;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const rawText =
        resolved.kind === 'local-cli'
          ? (
              await generateLocalCliText({
                provider: resolved.provider,
                model: resolved.explicitModel,
                systemPrompt,
                prompt,
                signal: controller.signal,
                timeoutMs,
              })
            ).text
          : (
              await generateText({
                model: resolved.model,
                system: systemPrompt,
                prompt,
                temperature: 0.9,
                maxTokens: 600,
                abortSignal: controller.signal,
              })
            ).text;
      const parsedCard = parseShuffledTensionCardJson(
        rawText,
        targetCard,
        validSlugs,
        swatchAccentBySlug
      );
      return sanitizeTensionCardWithGlossary(parsedCard, resourceBundle.tier1Resources);
    } catch (err) {
      lastErr = err;
      const canFailover =
        idx + 1 < uniqueResolved.length &&
        !opts.signal?.aborted &&
        isRetryableFailoverModelError(err);
      if (!canFailover) {
        const formatted = formatModelErrorForUser(err, resolved.provider, resolved.modelId);
        throw new Error(
          opts.locale === 'en' ? translateUiText(formatted.error, 'en') : formatted.error
        );
      }
    } finally {
      clearTimeout(timeout);
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  const formatted = formatModelErrorForUser(lastErr, lastResolved.provider, lastResolved.modelId);
  throw new Error(opts.locale === 'en' ? translateUiText(formatted.error, 'en') : formatted.error);
}

const SHUFFLE_JOB_RETENTION_MS = 2 * 60 * 1000;

interface InternalTensionShuffleJob {
  jobId: string;
  projectId: string;
  workspaceId: string;
  tensionId: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  card?: TensionCard;
  savedProject?: ProjectRecord;
  error?: string;
  unacknowledged: boolean;
  abortController: AbortController;
  promise: Promise<void>;
}

interface GlobalTensionShuffleStore {
  jobs: Map<string, InternalTensionShuffleJob>;
}

declare global {
  // eslint-disable-next-line no-var
  var __hidesignTensionShuffleManager: GlobalTensionShuffleStore | undefined;
}

function getShuffleStore(): GlobalTensionShuffleStore {
  if (!globalThis.__hidesignTensionShuffleManager) {
    globalThis.__hidesignTensionShuffleManager = { jobs: new Map() };
  }
  return globalThis.__hidesignTensionShuffleManager;
}

function pruneExpiredShuffleJobs(): void {
  const store = getShuffleStore();
  const now = Date.now();
  for (const [id, job] of store.jobs) {
    if (job.status !== 'running' && job.completedAt && now - job.completedAt > SHUFFLE_JOB_RETENTION_MS) {
      store.jobs.delete(id);
    }
  }
}

function toShuffleSnapshot(job: InternalTensionShuffleJob): TensionShuffleJobSnapshot {
  return {
    jobId: job.jobId,
    projectId: job.projectId,
    workspaceId: job.workspaceId,
    tensionId: job.tensionId,
    status: job.status,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    ...(job.card ? { card: job.card } : {}),
    ...(job.error ? { error: job.error } : {}),
  };
}

export interface StartTensionShuffleJobOptions {
  project: ProjectRecord;
  tensionId: string;
  byok?: ByokProviderConfig;
  fallbackByokConfigs?: ByokProviderConfig[];
  previousTitles?: string[];
  locale?: UiLocale;
  persistResult: (card: TensionCard) => Promise<ProjectRecord | null>;
  /** Optional runner override for deterministic unit testing */
  runner?: () => Promise<TensionCard>;
}

/**
 * Starts (or returns an already running) server-side background tension shuffle job.
 * Execution is intentionally detached from the initiating HTTP request's AbortSignal so
 * refreshing the browser mid-shuffle never cancels the LLM call or loses the persisted card.
 */
export function startTensionShuffleJob(opts: StartTensionShuffleJobOptions): {
  job: TensionShuffleJobSnapshot;
  alreadyRunning: boolean;
} {
  pruneExpiredShuffleJobs();
  const store = getShuffleStore();

  for (const existing of store.jobs.values()) {
    if (
      existing.workspaceId === opts.project.workspaceId &&
      existing.projectId === opts.project.id &&
      existing.status === 'running'
    ) {
      return { job: toShuffleSnapshot(existing), alreadyRunning: true };
    }
  }

  const now = Date.now();
  const jobId = `shuf-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  const abortController = new AbortController();
  const internal: InternalTensionShuffleJob = {
    jobId,
    projectId: opts.project.id,
    workspaceId: opts.project.workspaceId,
    tensionId: opts.tensionId,
    status: 'running',
    startedAt: now,
    updatedAt: now,
    unacknowledged: true,
    abortController,
    promise: Promise.resolve(),
  };

  internal.promise = (async () => {
    try {
      const nextCard = opts.runner
        ? await opts.runner()
        : await shuffleSingleTensionCard({
            project: opts.project,
            tensionId: opts.tensionId,
            byok: opts.byok,
            fallbackByokConfigs: opts.fallbackByokConfigs,
            previousTitles: opts.previousTitles,
            locale: opts.locale,
            signal: abortController.signal,
          });
      if (abortController.signal.aborted) {
        internal.status = 'error';
        internal.error = '任务已取消';
        internal.updatedAt = Date.now();
        internal.completedAt = internal.updatedAt;
        return;
      }
      const saved = await opts.persistResult(nextCard);
      internal.card = nextCard;
      internal.savedProject = saved || undefined;
      internal.status = 'done';
      internal.updatedAt = Date.now();
      internal.completedAt = internal.updatedAt;
    } catch (err) {
      internal.status = 'error';
      internal.error = err instanceof Error ? err.message : String(err) || '重新生成方向失败';
      internal.updatedAt = Date.now();
      internal.completedAt = internal.updatedAt;
    }
  })();

  store.jobs.set(jobId, internal);
  return { job: toShuffleSnapshot(internal), alreadyRunning: false };
}

export async function waitForTensionShuffleJob(
  jobId: string,
  workspaceId: string,
  opts?: { signal?: AbortSignal }
): Promise<
  | { found: false }
  | { found: true; aborted: true; job: TensionShuffleJobSnapshot }
  | { found: true; aborted: false; job: TensionShuffleJobSnapshot; project?: ProjectRecord }
> {
  pruneExpiredShuffleJobs();
  const job = getShuffleStore().jobs.get(jobId);
  if (!job || job.workspaceId !== workspaceId) {
    return { found: false };
  }

  if (job.status !== 'running') {
    return {
      found: true,
      aborted: false,
      job: toShuffleSnapshot(job),
      project: job.savedProject,
    };
  }

  if (opts?.signal?.aborted) {
    return { found: true, aborted: true, job: toShuffleSnapshot(job) };
  }

  let aborted = false;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      aborted = true;
      resolve();
    };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
    void job.promise.finally(() => {
      opts?.signal?.removeEventListener('abort', onAbort);
      resolve();
    });
  });

  if (aborted && job.status === 'running') {
    return { found: true, aborted: true, job: toShuffleSnapshot(job) };
  }

  return {
    found: true,
    aborted: false,
    job: toShuffleSnapshot(job),
    project: job.savedProject,
  };
}

export function listActiveTensionShuffleJobs(
  workspaceId: string,
  opts?: { projectId?: string }
): TensionShuffleJobSnapshot[] {
  pruneExpiredShuffleJobs();
  const out: TensionShuffleJobSnapshot[] = [];
  for (const job of getShuffleStore().jobs.values()) {
    if (job.workspaceId !== workspaceId) continue;
    if (opts?.projectId && job.projectId !== opts.projectId) continue;
    if (job.status === 'running' || (job.status === 'error' && job.unacknowledged)) {
      out.push(toShuffleSnapshot(job));
    }
  }
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

export function getTensionShuffleJob(
  jobId: string,
  workspaceId: string
): { job: TensionShuffleJobSnapshot; project?: ProjectRecord } | null {
  pruneExpiredShuffleJobs();
  const job = getShuffleStore().jobs.get(jobId);
  if (!job || job.workspaceId !== workspaceId) return null;
  return { job: toShuffleSnapshot(job), project: job.savedProject };
}

export function acknowledgeTensionShuffleJob(jobId: string, workspaceId: string): boolean {
  const job = getShuffleStore().jobs.get(jobId);
  if (!job || job.workspaceId !== workspaceId) return false;
  job.unacknowledged = false;
  return true;
}

export function cancelProjectTensionShuffleJobs(projectId: string, workspaceId: string): number {
  const store = getShuffleStore();
  let removed = 0;
  for (const [jobId, job] of Array.from(store.jobs.entries())) {
    if (job.workspaceId === workspaceId && job.projectId === projectId) {
      try {
        job.abortController.abort();
      } catch {
        // ignore
      }
      store.jobs.delete(jobId);
      removed += 1;
    }
  }
  return removed;
}

export function cancelWorkspaceTensionShuffleJobs(workspaceId: string): number {
  const store = getShuffleStore();
  let removed = 0;
  for (const [jobId, job] of Array.from(store.jobs.entries())) {
    if (job.workspaceId === workspaceId) {
      try {
        job.abortController.abort();
      } catch {
        // ignore
      }
      store.jobs.delete(jobId);
      removed += 1;
    }
  }
  return removed;
}

export function clearTensionShuffleJobsForTests(): void {
  getShuffleStore().jobs.clear();
}
