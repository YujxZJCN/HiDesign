'use client';

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Globe,
  ImagePlus,
  Layers,
  Loader2,
  Lock,
  Package,
  PanelLeftClose,
  Pencil,
  Quote,
  RotateCcw,
  Search,
  Square,
  SwatchBook,
  X,
} from 'lucide-react';
import { GenUISurfaceCard } from '@hidesign/open-design-kit/genui';
import { KitLocaleProvider } from '@hidesign/open-design-kit/i18n';
import { ChatMarkdown } from './ChatMarkdown';
import { HiDesignMark } from './HiDesignMark';
import { InfoTip } from './InfoTip';
import { RawText, useI18n } from '../../lib/i18n';
import { compressImageFileToDataUrl } from '../../lib/imageUtils';
import {
  findDesignSystemBySlug,
  formatDesignSystemCompactLabel,
  formatDesignSystemDocLabel,
  formatDesignSystemFullName,
  matchesDesignSystemCatalogSearch,
} from '../../lib/designSystemDisplay';
import {
  countSanitizedSemanticSketchElements,
  formatActiveModelTriggerLabel,
  formatModelDisplayLabel,
  formatModelRoutingTooltipSummary,
  formatProviderBadgeLabel,
  formatSavedModelGatewaySuffix,
  formatSavedModelOptionLabel,
  getAiProviderShortTag,
  getDesignSystemSourceShortBadge,
  getResourceKindLabel,
  isLocalCliProvider,
  LOCAL_CLI_DEFAULT_MODEL,
  normalizeLegacyIdeaTraceLabel,
  sanitizeAssistantReply,
  STAGE_META,
  stripLeakedStagePrefix,
  summarizeResourceTechSpecs,
  type ActiveAgentPendingUser,
  type AgentToolStepRecord,
  type AiProviderId,
  type AssetCatalog,
  type ByokProviderConfig,
  type ContextChipRef,
  type ProjectRecord,
  type ReferenceImageAttachment,
  type SavedModelProfile,
  type StageActionProposal,
  type StageMode,
  type StageSyncSource,
  type StageWorkflowSummary,
  type UiLocale,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';

export interface ErrorTurnPartialProgress {
  thinking?: string;
  toolSteps?: AgentToolStepRecord[];
  agentBadge?: string;
  modelUsed?: string;
}

export function resolveErrorTurnModelIdentity(opts: {
  provider?: AiProviderId | null;
  model?: string | null;
  isConfigured?: boolean;
  errorCode?: 'MODEL_NOT_CONFIGURED' | 'MODEL_ERROR';
  locale?: UiLocale;
}): { agentBadge?: string; modelUsed?: string } {
  if (opts.errorCode === 'MODEL_NOT_CONFIGURED' || opts.isConfigured === false) {
    return {};
  }
  const provider = opts.provider;
  if (!provider) return {};
  const rawModel = (opts.model || '').trim();
  const agentBadge = isLocalCliProvider(provider)
    ? `HiDesign (${getAiProviderShortTag(provider, opts.locale)})`
    : `HiDesign (${provider})`;
  const modelUsed =
    rawModel && rawModel.toLowerCase() !== LOCAL_CLI_DEFAULT_MODEL
      ? rawModel
      : formatModelDisplayLabel(provider, rawModel, opts.locale);
  return {
    agentBadge,
    ...(modelUsed ? { modelUsed } : {}),
  };
}

export function appendErrorTurnToMessages(
  existingMessages: ProjectRecord['messages'],
  opts: {
    runStage: StageMode;
    pending: ActiveAgentPendingUser;
    errMsg: string;
    errCode?: 'MODEL_NOT_CONFIGURED' | 'MODEL_ERROR';
    nowIso?: string;
    userId?: string;
    assistantId?: string;
    partial?: ErrorTurnPartialProgress;
  }
): ProjectRecord['messages'] {
  const now = opts.nowIso || new Date().toISOString();
  const errCode = opts.errCode || 'MODEL_ERROR';
  const last = existingMessages[existingMessages.length - 1];
  const needsUserEcho = !(
    last &&
    last.role === 'user' &&
    last.content === opts.pending.prompt
  );
  const normalizedSteps =
    opts.partial?.toolSteps && opts.partial.toolSteps.length > 0
      ? opts.partial.toolSteps.map((step) =>
          step.status === 'running' ? { ...step, status: 'error' as const } : { ...step }
        )
      : undefined;
  const preservedThinking = opts.partial?.thinking ? opts.partial.thinking : undefined;

  return [
    ...existingMessages,
    ...(needsUserEcho
      ? [
          {
            id: opts.userId || `msg-u-err-${Date.now()}`,
            role: 'user' as const,
            stage: opts.runStage,
            content: opts.pending.prompt,
            ...(opts.pending.displayPrompt ? { displayContent: opts.pending.displayPrompt } : {}),
            ...(opts.pending.attachments && opts.pending.attachments.length > 0
              ? {
                  attachments: opts.pending.attachments.map((a) => ({
                    name: a.name,
                    dataUrl: a.dataUrl,
                  })),
                }
              : {}),
            quotedContext: opts.pending.quotedContext,
            contextRefs: opts.pending.contextRefs,
            createdAt: now,
          },
        ]
      : []),
    {
      id: opts.assistantId || `msg-a-err-${Date.now() + 1}`,
      role: 'assistant' as const,
      stage: opts.runStage,
      ...(opts.partial?.agentBadge ? { agentBadge: opts.partial.agentBadge } : {}),
      content: '',
      ...(preservedThinking ? { thinking: preservedThinking } : {}),
      ...(normalizedSteps ? { toolSteps: normalizedSteps } : {}),
      ...(opts.partial?.modelUsed ? { modelUsed: opts.partial.modelUsed } : {}),
      error: opts.errMsg,
      errorCode: errCode,
      retryPrompt: opts.pending.prompt,
      ...(opts.pending.syncSource ? { retrySyncSource: opts.pending.syncSource } : {}),
      ...(opts.pending.displayPrompt ? { retryDisplayContent: opts.pending.displayPrompt } : {}),
      createdAt: now,
    },
  ];
}

/**
 * Preserves ephemeral client-side error turns (and their paired user prompt) when a
 * `listSummaryOnly` project stub hydrates full `messages` from disk or refreshes in background,
 * preventing async summary hydration from clobbering recovered mid-stream error turns.
 */
export function preserveEphemeralErrorTurnsOnHydrate(
  hydratedMessages: ProjectRecord['messages'],
  localMessages?: ProjectRecord['messages']
): ProjectRecord['messages'] {
  if (!localMessages || localMessages.length === 0) {
    return hydratedMessages;
  }
  const hydratedIds = new Set(hydratedMessages.map((m) => m.id));
  const hasMissingLocalError = localMessages.some(
    (m) => m.role === 'assistant' && Boolean(m.error) && !hydratedIds.has(m.id)
  );
  if (!hasMissingLocalError) {
    return hydratedMessages;
  }
  const merged = [...hydratedMessages];
  for (let i = 0; i < localMessages.length; i += 1) {
    const m = localMessages[i];
    if (m.role !== 'assistant' || !m.error || hydratedIds.has(m.id)) {
      continue;
    }
    const prevLocal = i > 0 ? localMessages[i - 1] : undefined;
    if (prevLocal && prevLocal.role === 'user' && !hydratedIds.has(prevLocal.id)) {
      const lastMerged = merged[merged.length - 1];
      if (!(lastMerged && lastMerged.role === 'user' && lastMerged.content === prevLocal.content)) {
        merged.push(prevLocal);
      }
      hydratedIds.add(prevLocal.id);
    }
    merged.push(m);
    hydratedIds.add(m.id);
  }
  return merged;
}

export interface StreamingTextSnapshot {
  thinking: string;
  text: string;
}

export interface StreamingTextStore {
  getSnapshot: () => StreamingTextSnapshot;
  subscribe: (listener: () => void) => () => void;
  reset: (initial?: Partial<StreamingTextSnapshot>) => void;
  appendThinking: (delta: string) => void;
  appendText: (delta: string) => void;
  flush: () => void;
  dispose: () => void;
}

const EMPTY_STREAMING_TEXT: StreamingTextSnapshot = { thinking: '', text: '' };

export function createStreamingTextStore(): StreamingTextStore {
  let snapshot: StreamingTextSnapshot = EMPTY_STREAMING_TEXT;
  let pendingThinking = '';
  let pendingText = '';
  let rafId = 0;
  const listeners = new Set<() => void>();

  const emit = () => {
    listeners.forEach((listener) => listener());
  };

  const flush = () => {
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
    if (!pendingThinking && !pendingText) return;
    snapshot = {
      thinking: pendingThinking ? snapshot.thinking + pendingThinking : snapshot.thinking,
      text: pendingText ? snapshot.text + pendingText : snapshot.text,
    };
    pendingThinking = '';
    pendingText = '';
    emit();
  };

  const scheduleFlush = () => {
    if (rafId) return;
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(flush);
    } else {
      flush();
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset: (initial) => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      rafId = 0;
      pendingThinking = '';
      pendingText = '';
      const nextThinking = initial?.thinking ?? '';
      const nextText = initial?.text ?? '';
      if (snapshot.thinking === nextThinking && snapshot.text === nextText) return;
      snapshot =
        !nextThinking && !nextText
          ? EMPTY_STREAMING_TEXT
          : { thinking: nextThinking, text: nextText };
      emit();
    },
    appendThinking: (delta) => {
      if (!delta) return;
      pendingThinking += delta;
      scheduleFlush();
    },
    appendText: (delta) => {
      if (!delta) return;
      pendingText += delta;
      scheduleFlush();
    },
    flush,
    dispose: () => {
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
      rafId = 0;
      pendingThinking = '';
      pendingText = '';
      listeners.clear();
    },
  };
}

export interface StreamingChatState {
  active: boolean;
  /** Server-side resumable run identifier */
  runId?: string;
  /** True when this live run was restored/re-attached after a page reload */
  resumed?: boolean;
  /** The project id the currently streaming AI run belongs to */
  projectId?: string;
  /** The stage the currently streaming AI run belongs to (may differ if user peeked at another stage) */
  stage?: StageMode;
  thinking: string;
  toolSteps: AgentToolStepRecord[];
  text: string;
  /** Lightweight phase flags updated once per phase so host chrome/workspace never re-renders on every token */
  hasThinking?: boolean;
  hasText?: boolean;
  startedAt?: number;
  pendingUser?: {
    prompt: string;
    displayPrompt?: string;
    attachments?: ReferenceImageAttachment[];
    contextRefs?: ContextChipRef[];
    quotedContext?: string;
  };
}

export interface QueuedChatItem {
  id: string;
  projectId: string;
  stage: StageMode;
  prompt: string;
  displayContent?: string;
  referenceImages?: ReferenceImageAttachment[];
  contextRefs?: ContextChipRef[];
  quotedContext?: string;
}

interface ProjectChatPaneProps {
  project: ProjectRecord;
  stage: StageMode;
  workflow: StageWorkflowSummary;
  activeFilePath: string;
  catalog: AssetCatalog | null;
  workspaceResources?: WorkspaceResourceRecord[];
  brandKits?: WorkspaceBrandKitRecord[];
  byok: ByokProviderConfig;
  vaultProvider?: AiProviderId;
  savedModels?: SavedModelProfile[];
  activeModelId?: string;
  fastModelId?: string;
  flagshipModelId?: string;
  streaming: StreamingChatState;
  streamingTextStore?: StreamingTextStore;
  globalStreamingActive?: boolean;
  otherProjectBusyName?: string;
  queuedItems: QueuedChatItem[];
  quotedContext: string | null;
  onClearQuote: () => void;
  onSetQuote: (quote: string) => void;
  onCollapse: () => void;
  onSwitchStage?: (stage: StageMode) => void;
  onViewStageOnCanvas?: (stage: StageMode) => void;
  onExecuteStageProposal?: (turnId: string, proposal: StageActionProposal) => void;
  onSelectDesignSystem: (slug: string, accent: string) => void;
  onOpenDesignSystemPreview: (slug: string) => void;
  onOpenDesignSystemEdit?: (slug: string) => void;
  onOpenCreateDesignSystem: () => void;
  onOpenExtractUrlDesignSystem?: () => void;
  onRespondGenUI: (surfaceId: string, selectedIds: string[]) => void;
  onSendMessage: (payload: {
    prompt: string;
    referenceImages?: ReferenceImageAttachment[];
    contextRefs?: ContextChipRef[];
    quotedContext?: string;
  }) => Promise<void>;
  onEnqueueMessage: (item: Omit<QueuedChatItem, 'id' | 'projectId'>) => void;
  onRemoveQueuedItem: (id: string) => void;
  onStopStreaming: () => void;
  onRetryPrompt?: (
    prompt: string,
    turnStage: StageMode,
    syncSource?: StageSyncSource,
    displayContent?: string
  ) => void;
  onSelectSavedModel: (modelId: string) => void;
  onOpenModelSettings: () => void;
  canWriteProject?: boolean;
  canWriteDesignSystem?: boolean;
  canManageVault?: boolean;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export const CHAT_NEAR_BOTTOM_THRESHOLD_PX = 80;
export const CHAT_TAIL_VISIBLE_TURNS = 16;

type ProgrammaticChatScrollState =
  | { kind: 'none'; rafId: number }
  | {
      kind: 'instant-pin';
      rafId: number;
      untilTs: number;
      stableFrames: number;
      lastScrollHeight: number;
    }
  | {
      kind: 'smooth-to-bottom';
      rafId: number;
      startedAt: number;
      lastTargetHeight: number;
      lastScrollTop: number;
      stalledFrames: number;
      settledFrames: number;
    };

function chatScrollNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export const CHAT_PREPAINT_SCROLL_SCRIPT =
  '(()=>{try{var e=document.querySelector(\'[data-hidesign-chat-scroll="true"]\');if(!e)return;e.scrollTop=e.scrollHeight;var n=0,stop=()=>{e.__odPreStop=1};e.addEventListener("wheel",ev=>{if(ev.deltaY<0)stop()},{passive:true,once:true});e.addEventListener("touchstart",stop,{passive:true,once:true});var tick=()=>{if(e.__odPreStop||e.__odReactMounted)return;e.scrollTop=e.scrollHeight;if(++n<3&&typeof requestAnimationFrame==="function")requestAnimationFrame(tick)};if(typeof requestAnimationFrame==="function")requestAnimationFrame(tick);}catch(_){}})();';

function stripMarkdownForQuote(md: string, codePlaceholder = '[代码]'): string {
  return md
    .replace(/```[\s\S]*?```/g, ` ${codePlaceholder} `)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\|/g, ' ')
    .replace(/[*`~_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

const NOOP_SUBSCRIBE = () => () => undefined;
const GET_EMPTY_STREAMING_TEXT = () => EMPTY_STREAMING_TEXT;

const StreamingElapsedTimer: React.FC<{ startedAt?: number }> = React.memo(({ startedAt }) => {
  const [elapsedSec, setElapsedSec] = useState(() =>
    startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0
  );

  useEffect(() => {
    const base = startedAt || Date.now();
    setElapsedSec(Math.max(0, Math.floor((Date.now() - base) / 1000)));
    const timer = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - base) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  return (
    <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[#9b9a94]">
      {elapsedSec}s
    </span>
  );
});
StreamingElapsedTimer.displayName = 'StreamingElapsedTimer';

interface CommittedChatActions {
  onSetQuote: (quote: string) => void;
  onOpenModelSettings: () => void;
  onRetryPrompt?: (
    prompt: string,
    turnStage: StageMode,
    syncSource?: StageSyncSource,
    displayContent?: string
  ) => void;
  onExecuteStageProposal?: (turnId: string, proposal: StageActionProposal) => void;
  onSwitchStage?: (stage: StageMode) => void;
  onViewStageOnCanvas?: (stage: StageMode) => void;
}

const CommittedChatMessages: React.FC<{
  messages: ProjectRecord['messages'];
  stage: StageMode;
  designSystems: NonNullable<AssetCatalog['designSystems']>;
  busy: boolean;
  canWriteProject: boolean;
  canManageVault: boolean;
  actionsRef: React.MutableRefObject<CommittedChatActions>;
}> = React.memo(({ messages, stage, designSystems, busy, canWriteProject, canManageVault, actionsRef }) => {
  const { locale, isEn, t, tx, localizeNode } = useI18n();
  return localizeNode(
  <>
    {messages.map((m, idx) => {
      const prevStage = idx > 0 ? messages[idx - 1]?.stage : null;
      const showStageDivider = Boolean(m.stage && m.stage !== prevStage);
      const turnStageMeta = STAGE_META[m.stage || 'idea'];
      const isTailTurn = idx >= messages.length - CHAT_TAIL_VISIBLE_TURNS;
      return (
        <React.Fragment key={m.id}>
          {showStageDivider && (
            <div className="flex items-center gap-2 py-0.5 select-none">
              <span className="h-px flex-1 bg-black/[0.06]" />
              <span className="rounded-full bg-[#f4f4f2] px-2 py-0.5 text-[10.5px] text-[#7a7973]">
                {t(turnStageMeta.shortTitle)}
              </span>
              <span className="h-px flex-1 bg-black/[0.06]" />
            </div>
          )}
          <div
            className={`chat-turn-cv${isTailTurn ? ' chat-turn-tail' : ''} group flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
          >
            {m.role === 'user' ? (
              <div className="max-w-[90%] space-y-1.5">
                {m.quotedContext && (
                  <div className="border-l-2 border-black/[0.2] pl-2.5 text-[11px] text-[#666560]">
                    <RawText>{m.quotedContext}</RawText>
                  </div>
                )}
                {m.contextRefs && m.contextRefs.length > 0 && (
                  <div className="flex flex-wrap justify-end gap-1">
                    {m.contextRefs.map((ref) => (
                      <span
                        key={ref.id}
                        className="rounded-[5px] bg-[#f4f4f2] px-1.5 py-0.5 font-mono text-[10.5px] text-[#575652]"
                      >
                        @
                        {ref.kind === 'design-system' ? (
                          <RawText>
                            {formatDesignSystemDocLabel(ref.value, designSystems, 'DESIGN.md', '/', locale)}
                          </RawText>
                        ) : ref.kind === 'brand-kit' || ref.kind === 'resource' ? (
                          <RawText>{ref.label}</RawText>
                        ) : (
                          <RawText>{t(ref.label)}</RawText>
                        )}
                      </span>
                    ))}
                  </div>
                )}
                {m.attachments && m.attachments.length > 0 && (
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {m.attachments.map((att, attIdx) => (
                      <div
                        key={attIdx}
                        className="overflow-hidden rounded-[7px] border border-black/[0.08] bg-white p-[2px]"
                      >
                        {att.dataUrl ? (
                          <img
                            src={att.dataUrl}
                            alt={att.name}
                            className="max-h-24 max-w-[160px] h-auto w-auto rounded-[4px] bg-[#fafaf9] object-contain"
                          />
                        ) : (
                          <span className="px-1.5 text-[10.5px] text-[#666560]">
                            <RawText>{att.name}</RawText>
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <div
                  className="rounded-[8px] bg-[#f4f3ef] px-3 py-2 text-[13px] leading-[1.6] text-[#181715]"
                  data-i18n-raw="true"
                >
                  <RawText>{m.displayContent ? t(m.displayContent) : m.content}</RawText>
                </div>
              </div>
            ) : (
              <div className="w-full space-y-2 text-[13px] leading-[1.68] text-[#141413]">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11.5px] text-[#8e8d87]">
                    <HiDesignMark size={15} />
                    <span className="font-medium text-[#141413]">HiDesign</span>
                    {m.modelUsed && m.modelUsed !== 'seed-demo' && (
                      <span className="font-mono text-[10px] text-[#9b9a94]">
                        <RawText>{m.modelUsed}</RawText>
                      </span>
                    )}
                  </div>
                  {canWriteProject && m.content.trim().length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        actionsRef.current.onSetQuote(
                          stripMarkdownForQuote(
                            sanitizeAssistantReply(m.content),
                            isEn ? '[code]' : '[代码]'
                          )
                        )
                      }
                      className="od-hover-reveal inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10.5px] text-[#8e8d87] opacity-0 transition hover:bg-black/[0.04] hover:text-[#141413] group-hover:opacity-100"
                      title="引用继续追问"
                    >
                      <Quote className="h-3 w-3" /> 引用
                    </button>
                  )}
                </div>

                {/* Quiet Collapsible Thinking */}
                {m.thinking && (
                  <details className="group/think text-[11.5px] text-[#8a8880]">
                    <summary className="inline-flex cursor-pointer list-none items-center gap-1 hover:text-[#181715]">
                      <ChevronRight className="h-3 w-3 transition-transform group-open/think:rotate-90" />
                      <span className="group-open/think:hidden">查看思路</span>
                      <span className="hidden group-open/think:inline">收起思路</span>
                    </summary>
                    <pre className="mt-1.5 whitespace-pre-wrap border-l border-black/[0.1] pl-3 font-sans text-[11.5px] leading-relaxed text-[#68665f]">
                      <RawText>{m.thinking}</RawText>
                    </pre>
                  </details>
                )}

                {/* Minimal Left-Rule Execution Trace (auto-collapses > 4 steps to keep transcript scannable) */}
                {m.toolSteps && m.toolSteps.length > 0 ? (
                  m.toolSteps.length > 4 ? (
                    <details className="group/steps border-l border-black/[0.1] pl-3 py-0.5 text-[11.5px] text-[#68665f]">
                      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 hover:text-[#181715]">
                        {m.toolSteps.some((s) => s.status === 'error') ? (
                          <AlertCircle className="h-3 w-3 shrink-0 text-red-600" />
                        ) : (
                          <Check className="h-3 w-3 shrink-0 text-[#57554e]" />
                        )}
                        <span>
                          {isEn
                            ? `Completed ${m.toolSteps.length} ${m.toolSteps.length === 1 ? 'step' : 'steps'}`
                            : `已执行 ${m.toolSteps.length} 项操作`}
                        </span>
                        <span className="font-mono text-[10px] text-[#a2a19b]">
                          {m.toolSteps.reduce((acc, s) => acc + (s.durationMs || 0), 0)}ms ·{' '}
                          <span className="group-open/steps:hidden">展开</span>
                          <span className="hidden group-open/steps:inline">收起</span>
                        </span>
                      </summary>
                      <div className="mt-1.5 space-y-1">
                        {m.toolSteps.map((step) => (
                          <div key={step.id} className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5">
                              {step.status === 'error' ? (
                                <AlertCircle className="h-3 w-3 shrink-0 text-red-600" />
                              ) : (
                                <Check className="h-3 w-3 shrink-0 text-[#575652]" />
                              )}
                              <span className="truncate">
                                <RawText>{t(normalizeLegacyIdeaTraceLabel(step.label))}</RawText>
                              </span>
                            </div>
                            {typeof step.durationMs === 'number' && (
                              <span className="shrink-0 font-mono text-[10px] tabular-nums text-[#a2a19b]">
                                {step.durationMs}ms
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    </details>
                  ) : (
                    <div className="space-y-1 border-l border-black/[0.1] pl-3 py-0.5">
                      {m.toolSteps.map((step) => (
                        <div
                          key={step.id}
                          className="flex items-center justify-between gap-2 text-[11.5px] text-[#666560]"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            {step.status === 'error' ? (
                              <AlertCircle className="h-3 w-3 shrink-0 text-red-600" />
                            ) : (
                              <Check className="h-3 w-3 shrink-0 text-[#575652]" />
                            )}
                            <span className="truncate">
                              <RawText>{t(normalizeLegacyIdeaTraceLabel(step.label))}</RawText>
                            </span>
                          </div>
                          {typeof step.durationMs === 'number' && (
                            <span className="shrink-0 font-mono text-[10px] tabular-nums text-[#a2a19b]">
                              {step.durationMs}ms
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )
                ) : (
                  m.actionsTaken &&
                  m.actionsTaken.length > 0 && (
                    <div className="space-y-1 border-l border-black/[0.1] pl-3 py-0.5">
                      {m.actionsTaken.map((act, actIdx) => (
                        <div
                          key={actIdx}
                          className="flex items-center gap-1.5 text-[11.5px] text-[#666560]"
                        >
                          <Check className="h-3 w-3 shrink-0 text-[#575652]" />
                          <span>
                            <RawText>{t(normalizeLegacyIdeaTraceLabel(act))}</RawText>
                          </span>
                        </div>
                      ))}
                    </div>
                  )
                )}

                {m.error ? (
                  m.errorCode === 'MODEL_NOT_CONFIGURED' ? (
                    <div className="rounded-[9px] border border-amber-300/80 bg-amber-50/60 p-3 text-[12px] text-[#3d3d3a]">
                      <div className="flex items-start gap-2">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="font-medium text-[#141413]">
                            <RawText>{t(m.error.split('｜')[0])}</RawText>
                          </div>
                          {m.error.includes('｜') && (
                            <div className="text-[11.5px] leading-relaxed text-[#575652]">
                              <RawText>{t(m.error.split('｜').slice(1).join('｜'))}</RawText>
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        {canManageVault ? (
                          <button
                            type="button"
                            onClick={() => actionsRef.current.onOpenModelSettings()}
                            className="whitespace-nowrap rounded-[6px] border border-transparent bg-[#141413] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#2b2b28]"
                          >
                            打开模型配置
                          </button>
                        ) : (
                          <span className="text-[11px] text-[#68665f]">
                            请联系空间管理员配置模型密钥
                          </span>
                        )}
                        {canWriteProject && m.retryPrompt && actionsRef.current.onRetryPrompt && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              actionsRef.current.onRetryPrompt?.(
                                m.retryPrompt!,
                                m.stage || stage,
                                m.retrySyncSource,
                                m.retryDisplayContent
                              )
                            }
                            className="inline-flex items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.12] bg-white px-2.5 py-1 text-[11px] font-medium text-[#3d3d3a] hover:border-black/[0.28] hover:text-[#141413] disabled:opacity-40"
                          >
                            <RotateCcw className="h-3 w-3" /> 配置后重试
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-[9px] border border-red-200 bg-red-50/75 p-3 text-[12px] text-red-900">
                      <div className="flex items-start gap-2">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="font-medium">
                            <RawText>{t(m.error.split('｜')[0])}</RawText>
                          </div>
                          {m.error.includes('｜') && (
                            <div className="text-[11.5px] leading-relaxed text-red-800/85">
                              <RawText>{t(m.error.split('｜').slice(1).join('｜'))}</RawText>
                            </div>
                          )}
                        </div>
                      </div>
                      {(canWriteProject || canManageVault) && (
                        <div className="mt-2.5 flex flex-wrap items-center gap-2">
                          {canWriteProject && m.retryPrompt && actionsRef.current.onRetryPrompt && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                actionsRef.current.onRetryPrompt?.(
                                  m.retryPrompt!,
                                  m.stage || stage,
                                  m.retrySyncSource,
                                  m.retryDisplayContent
                                )
                              }
                              className="inline-flex items-center gap-1 whitespace-nowrap rounded-[6px] border border-transparent bg-[#141413] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#2b2b28] disabled:opacity-40"
                            >
                              <RotateCcw className="h-3 w-3" /> 重试上一条
                            </button>
                          )}
                          {canManageVault && (
                            <button
                              type="button"
                              onClick={() => actionsRef.current.onOpenModelSettings()}
                              className="whitespace-nowrap rounded-[6px] border border-red-300 bg-white px-2.5 py-1 text-[11px] font-medium text-red-900 hover:bg-red-50"
                            >
                              检查模型配置
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                ) : (
                  <>
                    <ChatMarkdown content={sanitizeAssistantReply(m.content) || m.content} />
                    {m.stageProposal && (
                      <div
                        data-hidesign-handoff-card={m.stageProposal.targetStage}
                        className="mt-2 rounded-[9px] border border-black/[0.1] bg-[#fafaf9] p-3"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] text-[#666560]">
                          <span className="inline-flex items-center gap-1.5 font-medium text-[#141413]">
                            <span className="h-1.5 w-1.5 rounded-full bg-[#141413]" />
                            <span>
                              {isEn
                                ? `Suggested: switch to "${t(STAGE_META[m.stageProposal.targetStage].shortTitle)}" to execute`
                                : `建议切至「${STAGE_META[m.stageProposal.targetStage].shortTitle}」执行`}
                            </span>
                          </span>
                          {m.stageProposal.executed && (
                            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-[#15803d]/10 px-2 py-0.5 text-[10.5px] font-medium text-[#15803d]">
                              <Check className="h-2.5 w-2.5" /> 已执行
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-[12px] leading-relaxed text-[#575652]">
                          <RawText>{t(m.stageProposal.reason)}</RawText>
                        </p>
                        <div className="mt-2.5 flex flex-wrap items-center gap-2">
                          {canWriteProject && (
                            <button
                              type="button"
                              data-hidesign-stage-proposal-execute="true"
                              disabled={busy || Boolean(m.stageProposal.executed)}
                              onClick={() =>
                                actionsRef.current.onExecuteStageProposal?.(m.id, m.stageProposal!)
                              }
                              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-[7px] px-3 py-1.5 text-[11.5px] font-medium transition ${
                                m.stageProposal.executed
                                  ? 'border border-black/[0.08] bg-white text-[#8e8d87]'
                                  : 'bg-[#141413] text-white hover:bg-[#2b2b28] disabled:opacity-40'
                              }`}
                            >
                              <span>
                                {m.stageProposal.executed ? (
                                  tx('已切换并执行', 'Switched & Executed')
                                ) : (
                                  <RawText>{t(m.stageProposal.buttonLabel)}</RawText>
                                )}
                              </span>
                              {!m.stageProposal.executed && <ArrowRight className="h-3 w-3" />}
                            </button>
                          )}
                          {!m.stageProposal.executed &&
                            (actionsRef.current.onViewStageOnCanvas ||
                              actionsRef.current.onSwitchStage) && (
                              <button
                                type="button"
                                onClick={() =>
                                  (
                                    actionsRef.current.onViewStageOnCanvas ||
                                    actionsRef.current.onSwitchStage
                                  )?.(m.stageProposal!.targetStage)
                                }
                                className="whitespace-nowrap rounded-[6px] px-2 py-1 text-[11px] text-[#666560] transition hover:bg-black/[0.05] hover:text-[#141413]"
                              >
                                仅切换查看
                              </button>
                            )}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </React.Fragment>
      );
    })}
  </>
  );
});
CommittedChatMessages.displayName = 'CommittedChatMessages';

const LiveStreamingTurn: React.FC<{
  streaming: StreamingChatState;
  streamingTextStore?: StreamingTextStore;
  stage: StageMode;
  lastCommittedStage: StageMode | null | undefined;
  designSystems: NonNullable<AssetCatalog['designSystems']>;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  isNearBottomRef: React.MutableRefObject<boolean>;
  programmaticScrollRef: React.MutableRefObject<ProgrammaticChatScrollState>;
  canWriteProject: boolean;
  onStopStreaming: () => void;
}> = React.memo(
  ({
    streaming,
    streamingTextStore,
    stage,
    lastCommittedStage,
    designSystems,
    scrollRef,
    isNearBottomRef,
    programmaticScrollRef,
    canWriteProject,
    onStopStreaming,
  }) => {
    const { locale, t, tx, localizeNode } = useI18n();
    const storeSnap = useSyncExternalStore(
      streamingTextStore ? streamingTextStore.subscribe : NOOP_SUBSCRIBE,
      streamingTextStore ? streamingTextStore.getSnapshot : GET_EMPTY_STREAMING_TEXT,
      GET_EMPTY_STREAMING_TEXT
    );
    const liveThinking = streamingTextStore ? storeSnap.thinking : streaming.thinking;
    const liveText = streamingTextStore ? storeSnap.text : streaming.text;

    useEffect(() => {
      if (!isNearBottomRef.current) return;
      if (programmaticScrollRef.current.kind === 'smooth-to-bottom') return;
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
    }, [liveText, liveThinking, isNearBottomRef, programmaticScrollRef, scrollRef]);

    const streamStage = streaming.stage || stage;
    const showLiveDivider = streamStage !== lastCommittedStage;
    const runningStep = [...streaming.toolSteps]
      .reverse()
      .find((s) => s.status === 'running');
    const statusLabel = runningStep
      ? t(normalizeLegacyIdeaTraceLabel(runningStep.label))
      : liveText || streaming.hasText
        ? tx('输出回复', 'Responding')
        : liveThinking || streaming.hasThinking
          ? tx('整理思路', 'Thinking')
          : tx('连接中', 'Connecting');

    return localizeNode(
      <div
        className="space-y-4"
        data-hidesign-streaming-turn="true"
        data-hidesign-run-id={streaming.runId || ''}
      >
        {showLiveDivider && (
          <div className="flex items-center gap-2 py-0.5 select-none">
            <span className="h-px flex-1 bg-black/[0.06]" />
            <span className="rounded-full bg-[#f4f4f2] px-2 py-0.5 text-[10.5px] text-[#7a7973]">
              {t(STAGE_META[streamStage].shortTitle)}
            </span>
            <span className="h-px flex-1 bg-black/[0.06]" />
          </div>
        )}
        {streaming.pendingUser && (
          <div className="flex flex-col items-end">
            <div className="max-w-[90%] space-y-1.5">
              {streaming.pendingUser.quotedContext && (
                <div className="border-l-2 border-black/[0.2] pl-2.5 text-[11px] text-[#666560]">
                  <RawText>{streaming.pendingUser.quotedContext}</RawText>
                </div>
              )}
              {streaming.pendingUser.contextRefs &&
                streaming.pendingUser.contextRefs.length > 0 && (
                  <div className="flex flex-wrap justify-end gap-1">
                    {streaming.pendingUser.contextRefs.map((ref) => (
                      <span
                        key={ref.id}
                        className="rounded-[5px] bg-[#f4f4f2] px-1.5 py-0.5 font-mono text-[10.5px] text-[#575652]"
                      >
                        @
                        {ref.kind === 'design-system' ? (
                          <RawText>
                            {formatDesignSystemDocLabel(
                              ref.value,
                              designSystems,
                              'DESIGN.md',
                              '/',
                              locale
                            )}
                          </RawText>
                        ) : ref.kind === 'brand-kit' || ref.kind === 'resource' ? (
                          <RawText>{ref.label}</RawText>
                        ) : (
                          <RawText>{t(ref.label)}</RawText>
                        )}
                      </span>
                    ))}
                  </div>
                )}
              {streaming.pendingUser.attachments &&
                streaming.pendingUser.attachments.length > 0 && (
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {streaming.pendingUser.attachments.map((att, idx) => (
                      <div
                        key={idx}
                        className="overflow-hidden rounded-[7px] border border-black/[0.08] bg-white p-[2px]"
                      >
                        <img
                          src={att.dataUrl}
                          alt={att.name}
                          className="max-h-24 max-w-[160px] h-auto w-auto rounded-[4px] bg-[#fafaf9] object-contain"
                        />
                      </div>
                    ))}
                  </div>
                )}
              <div
                className="rounded-[8px] bg-[#f4f3ef] px-3 py-2 text-[13px] leading-[1.6] text-[#181715]"
                data-i18n-raw="true"
              >
                <RawText>
                  {streaming.pendingUser.displayPrompt
                    ? t(streaming.pendingUser.displayPrompt)
                    : streaming.pendingUser.prompt}
                </RawText>
              </div>
            </div>
          </div>
        )}

        <div className="w-full space-y-2 text-[13px]">
          <div className="flex items-center justify-between gap-2 text-[11.5px] text-[#68665f]">
            <div className="flex min-w-0 items-center gap-1.5">
              <HiDesignMark size={15} />
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#181715]" />
              <span className="truncate font-medium text-[#181715]">
                <RawText>{statusLabel}</RawText>
              </span>
              <StreamingElapsedTimer startedAt={streaming.startedAt} />
              {streaming.resumed && (
                <span className="shrink-0 whitespace-nowrap rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-[#666560]">
                  已恢复
                </span>
              )}
            </div>
            {canWriteProject && (
              <button
                type="button"
                data-hidesign-stop-streaming="true"
                onClick={onStopStreaming}
                className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10.5px] text-[#8e8d87] transition hover:bg-black/[0.05] hover:text-[#141413]"
              >
                停止
              </button>
            )}
          </div>

          {liveThinking && (
            <div className="border-l border-black/[0.1] pl-3 text-[11.5px] text-[#666560]">
              <div className="mb-0.5 flex items-center gap-1 text-[10.5px] text-[#8e8d87]">
                <ChevronDown className="h-3 w-3" /> 思路
              </div>
              <pre className="whitespace-pre-wrap font-sans leading-relaxed">
                <RawText>{liveThinking}</RawText>
              </pre>
            </div>
          )}

          {streaming.toolSteps.length > 0 && (
            <div className="space-y-1 border-l border-black/[0.1] pl-3">
              {streaming.toolSteps.map((step) => (
                <div
                  key={step.id}
                  className="flex items-center justify-between gap-2 text-[11.5px] text-[#666560]"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    {step.status === 'running' ? (
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#141413]" />
                    ) : step.status === 'error' ? (
                      <AlertCircle className="h-3 w-3 shrink-0 text-red-600" />
                    ) : (
                      <Check className="h-3 w-3 shrink-0 text-[#575652]" />
                    )}
                    <span className="truncate">
                      <RawText>{t(normalizeLegacyIdeaTraceLabel(step.label))}</RawText>
                    </span>
                  </div>
                  {typeof step.durationMs === 'number' && (
                    <span className="shrink-0 font-mono text-[10px] tabular-nums text-[#a2a19b]">
                      {step.durationMs}ms
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {liveText && <ChatMarkdown content={stripLeakedStagePrefix(liveText)} streaming />}
        </div>
      </div>
    );
  }
);
LiveStreamingTurn.displayName = 'LiveStreamingTurn';

export const ProjectChatPane: React.FC<ProjectChatPaneProps> = React.memo(({
  project,
  stage,
  workflow,
  activeFilePath,
  catalog,
  workspaceResources = [],
  brandKits = [],
  byok,
  vaultProvider,
  savedModels,
  activeModelId,
  fastModelId,
  flagshipModelId,
  streaming,
  streamingTextStore,
  globalStreamingActive = false,
  otherProjectBusyName,
  queuedItems,
  quotedContext,
  onClearQuote,
  onSetQuote,
  onCollapse,
  onSwitchStage,
  onViewStageOnCanvas,
  onExecuteStageProposal,
  onSelectDesignSystem,
  onOpenDesignSystemPreview,
  onOpenDesignSystemEdit,
  onOpenCreateDesignSystem,
  onOpenExtractUrlDesignSystem,
  onRespondGenUI,
  onSendMessage,
  onEnqueueMessage,
  onRemoveQueuedItem,
  onStopStreaming,
  onRetryPrompt,
  onSelectSavedModel,
  onOpenModelSettings,
  canWriteProject = true,
  canWriteDesignSystem,
  canManageVault = true,
}) => {
  const { locale, isEn, t, tx, localizeNode } = useI18n();
  const effectiveCanWriteDs = canWriteDesignSystem ?? canWriteProject;
  const [input, setInput] = useState('');
  const [dsOpen, setDsOpen] = useState(false);
  const [dsSearch, setDsSearch] = useState('');
  const [atOpen, setAtOpen] = useState(false);
  const [atSearch, setAtSearch] = useState('');
  const [atActiveIndex, setAtActiveIndex] = useState(0);
  const inlineAtTriggeredRef = useRef(false);
  const inlineAtRangeRef = useRef<{ start: number; end: number } | null>(null);
  const [modelOpen, setModelOpen] = useState(false);
  const [stageFilter, setStageFilter] = useState<'all' | 'current'>('all');
  const [attachments, setAttachments] = useState<ReferenceImageAttachment[]>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [contextRefs, setContextRefs] = useState<ContextChipRef[]>([]);
  const [showScrollBottom, setShowScrollBottomState] = useState(false);
  const showScrollBottomRef = useRef(false);
  const setShowScrollBottom = useCallback((next: boolean) => {
    if (showScrollBottomRef.current === next) return;
    showScrollBottomRef.current = next;
    setShowScrollBottomState(next);
  }, []);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const lastScrolledProjectIdRef = useRef<string | null>(null);
  const prevProjectIdRef = useRef<string | null>(null);
  const prevStageFilterRef = useRef<'all' | 'current'>(stageFilter);
  const prevStageRef = useRef<StageMode>(stage);
  const prevStreamAutoFollowKeyRef = useRef<string>('');
  const userUpwardScrollUntilRef = useRef<number>(0);
  const scrollbarDragActiveRef = useRef<boolean>(false);
  const lastObservedScrollTopRef = useRef<number>(0);
  const lastObservedScrollHeightRef = useRef<number>(0);
  const streamingActiveRef = useRef<boolean>(streaming.active);
  streamingActiveRef.current = streaming.active;
  const programmaticScrollRef = useRef<ProgrammaticChatScrollState>({
    kind: 'none',
    rafId: 0,
  });
  const composerRef = useRef<HTMLDivElement>(null);
  const atPopoverRef = useRef<HTMLDivElement>(null);
  const atTriggerRef = useRef<HTMLButtonElement>(null);
  const atSearchInputRef = useRef<HTMLInputElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isHydratingSummary = Boolean(project.listSummaryOnly);
  const hasAnyMessages =
    project.messages.length > 0 ||
    Boolean(isHydratingSummary && (project.messageCount ?? 0) > 0);

  const cancelProgrammaticScroll = useCallback(() => {
    const cur = programmaticScrollRef.current;
    if (cur.rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(cur.rafId);
    }
    programmaticScrollRef.current = { kind: 'none', rafId: 0 };
  }, []);

  const pinToBottomInstant = useCallback(() => {
    cancelProgrammaticScroll();
    userUpwardScrollUntilRef.current = 0;
    scrollbarDragActiveRef.current = false;
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastObservedScrollTopRef.current = el.scrollTop;
    lastObservedScrollHeightRef.current = el.scrollHeight;
    if (el.clientHeight === 0 || typeof requestAnimationFrame !== 'function') {
      return;
    }
    const state: Extract<ProgrammaticChatScrollState, { kind: 'instant-pin' }> = {
      kind: 'instant-pin',
      rafId: 0,
      untilTs: chatScrollNowMs() + 900,
      stableFrames: 0,
      lastScrollHeight: el.scrollHeight,
    };
    programmaticScrollRef.current = state;
    const step = () => {
      const cur = programmaticScrollRef.current;
      if (cur !== state) return;
      const node = scrollRef.current;
      if (!node || node.clientHeight === 0) {
        programmaticScrollRef.current = { kind: 'none', rafId: 0 };
        return;
      }
      const shBefore = node.scrollHeight;
      if (shBefore - node.scrollTop - node.clientHeight > 0.5) {
        node.scrollTop = shBefore;
      }
      const shAfter = node.scrollHeight;
      const distAfter = shAfter - node.scrollTop - node.clientHeight;
      lastObservedScrollTopRef.current = node.scrollTop;
      lastObservedScrollHeightRef.current = shAfter;
      if (shAfter === state.lastScrollHeight && distAfter <= 0.5) {
        state.stableFrames += 1;
      } else {
        state.stableFrames = 0;
        state.lastScrollHeight = shAfter;
      }
      if (state.stableFrames >= 4 || chatScrollNowMs() >= state.untilTs) {
        if (node.scrollHeight - node.scrollTop - node.clientHeight > 0.5) {
          node.scrollTop = node.scrollHeight;
        }
        lastObservedScrollTopRef.current = node.scrollTop;
        lastObservedScrollHeightRef.current = node.scrollHeight;
        isNearBottomRef.current = true;
        setShowScrollBottom(false);
        programmaticScrollRef.current = { kind: 'none', rafId: 0 };
        return;
      }
      state.rafId = requestAnimationFrame(step);
    };
    state.rafId = requestAnimationFrame(step);
  }, [cancelProgrammaticScroll]);

  const startSmoothScrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    cancelProgrammaticScroll();
    userUpwardScrollUntilRef.current = 0;
    scrollbarDragActiveRef.current = false;
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    if (el.clientHeight === 0 || typeof requestAnimationFrame !== 'function') {
      el.scrollTop = el.scrollHeight;
      lastObservedScrollTopRef.current = el.scrollTop;
      lastObservedScrollHeightRef.current = el.scrollHeight;
      return;
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= 1) {
      pinToBottomInstant();
      return;
    }
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    const state: Extract<ProgrammaticChatScrollState, { kind: 'smooth-to-bottom' }> = {
      kind: 'smooth-to-bottom',
      rafId: 0,
      startedAt: chatScrollNowMs(),
      lastTargetHeight: el.scrollHeight,
      lastScrollTop: el.scrollTop,
      stalledFrames: 0,
      settledFrames: 0,
    };
    programmaticScrollRef.current = state;
    const step = () => {
      const cur = programmaticScrollRef.current;
      if (cur !== state) return;
      const node = scrollRef.current;
      if (!node || node.clientHeight === 0) {
        programmaticScrollRef.current = { kind: 'none', rafId: 0 };
        return;
      }
      const sh = node.scrollHeight;
      const st = node.scrollTop;
      const dist = sh - st - node.clientHeight;
      const elapsed = chatScrollNowMs() - state.startedAt;

      // Once smooth flight has nearly reached bottom during live token streaming, hand off cleanly
      // to 0-lag instant bottom pinning so high-frequency line wraps never restart ease-in curves.
      if (streamingActiveRef.current && dist <= 20) {
        node.scrollTop = sh;
        lastObservedScrollTopRef.current = node.scrollTop;
        lastObservedScrollHeightRef.current = node.scrollHeight;
        isNearBottomRef.current = true;
        setShowScrollBottom(false);
        programmaticScrollRef.current = { kind: 'none', rafId: 0 };
        return;
      }

      if (sh !== state.lastTargetHeight) {
        state.lastTargetHeight = sh;
        state.stalledFrames = 0;
        state.settledFrames = 0;
        if (elapsed < 1100) {
          node.scrollTo({ top: sh, behavior: 'smooth' });
        } else {
          node.scrollTop = sh;
        }
      } else if (dist <= 0.5) {
        state.settledFrames += 1;
        if (dist > 0) {
          node.scrollTop = sh;
        }
        if (state.settledFrames >= 3) {
          node.scrollTop = node.scrollHeight;
          lastObservedScrollTopRef.current = node.scrollTop;
          lastObservedScrollHeightRef.current = node.scrollHeight;
          isNearBottomRef.current = true;
          setShowScrollBottom(false);
          programmaticScrollRef.current = { kind: 'none', rafId: 0 };
          return;
        }
      } else {
        state.settledFrames = 0;
        if (Math.abs(st - state.lastScrollTop) < 0.5) {
          state.stalledFrames += 1;
        } else {
          state.stalledFrames = 0;
        }
        if (state.stalledFrames >= 6 || elapsed >= 1400) {
          node.scrollTop = sh;
          state.lastTargetHeight = node.scrollHeight;
          state.stalledFrames = 0;
        }
      }
      state.lastScrollTop = node.scrollTop;
      lastObservedScrollTopRef.current = node.scrollTop;
      lastObservedScrollHeightRef.current = node.scrollHeight;
      state.rafId = requestAnimationFrame(step);
    };
    state.rafId = requestAnimationFrame(step);
  }, [cancelProgrammaticScroll, pinToBottomInstant]);

  const wrappedRetryPrompt = useMemo(
    () =>
      onRetryPrompt
        ? (
            prompt: string,
            turnStage: StageMode,
            syncSource?: StageSyncSource,
            displayContent?: string
          ) => {
            isNearBottomRef.current = true;
            setShowScrollBottom(false);
            onRetryPrompt(prompt, turnStage, syncSource, displayContent);
          }
        : undefined,
    [onRetryPrompt]
  );
  const wrappedExecuteStageProposal = useMemo(
    () =>
      onExecuteStageProposal
        ? (turnId: string, proposal: StageActionProposal) => {
            isNearBottomRef.current = true;
            setShowScrollBottom(false);
            onExecuteStageProposal(turnId, proposal);
          }
        : undefined,
    [onExecuteStageProposal]
  );
  const handleRespondGenUIInternal = useCallback(
    (surfaceId: string, selectedIds: string[]) => {
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
      onRespondGenUI(surfaceId, selectedIds);
    },
    [onRespondGenUI]
  );

  const chatActionsRef = useRef<CommittedChatActions>({
    onSetQuote,
    onOpenModelSettings,
    onRetryPrompt: wrappedRetryPrompt,
    onExecuteStageProposal: wrappedExecuteStageProposal,
    onSwitchStage,
    onViewStageOnCanvas,
  });
  chatActionsRef.current = {
    onSetQuote,
    onOpenModelSettings,
    onRetryPrompt: wrappedRetryPrompt,
    onExecuteStageProposal: wrappedExecuteStageProposal,
    onSwitchStage,
    onViewStageOnCanvas,
  };

  // Observe both scroll viewport (display:none -> visible, split-pane resize) and inner content wrapper
  // (.chat-turn-cv intrinsic unlock, MarkdownTableBlock overflow bar mount, async image decode) so
  // sticky-bottom state stays pinned accurately to distFromBottom === 0.
  useEffect(() => {
    const el = scrollRef.current;
    const contentEl = contentRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    (el as HTMLDivElement & { __odReactMounted?: boolean }).__odReactMounted = true;
    let prevHeight = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const node = scrollRef.current;
      if (!node) return;
      const nextHeight = node.clientHeight;
      if (nextHeight === 0) {
        prevHeight = 0;
        return;
      }
      if (prevHeight === 0 && nextHeight > 0) {
        prevHeight = nextHeight;
        if (isNearBottomRef.current) {
          pinToBottomInstant();
        }
        return;
      }
      prevHeight = nextHeight;

      const state = programmaticScrollRef.current;
      if (state.kind === 'instant-pin') {
        if (node.scrollHeight - node.scrollTop - node.clientHeight > 0.5) {
          node.scrollTop = node.scrollHeight;
        }
        lastObservedScrollTopRef.current = node.scrollTop;
        lastObservedScrollHeightRef.current = node.scrollHeight;
        return;
      }
      if (state.kind === 'smooth-to-bottom') {
        if (node.scrollHeight !== state.lastTargetHeight) {
          state.lastTargetHeight = node.scrollHeight;
          state.stalledFrames = 0;
          state.settledFrames = 0;
          if (chatScrollNowMs() - state.startedAt < 1100) {
            node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
          } else {
            node.scrollTop = node.scrollHeight;
            lastObservedScrollTopRef.current = node.scrollTop;
            lastObservedScrollHeightRef.current = node.scrollHeight;
          }
        }
        return;
      }
      if (
        isNearBottomRef.current &&
        !scrollbarDragActiveRef.current &&
        chatScrollNowMs() >= userUpwardScrollUntilRef.current
      ) {
        if (node.scrollHeight - node.scrollTop - node.clientHeight > 0.5) {
          node.scrollTop = node.scrollHeight;
        }
        lastObservedScrollTopRef.current = node.scrollTop;
        lastObservedScrollHeightRef.current = node.scrollHeight;
      }
    });
    ro.observe(el);
    if (contentEl) {
      ro.observe(contentEl);
    }
    return () => {
      ro.disconnect();
      cancelProgrammaticScroll();
    };
  }, [cancelProgrammaticScroll, pinToBottomInstant]);

  // On project switch, initial mount, or summary-to-hydrated completion:
  // clear per-project composer draft state & snap instantaneously to bottom BEFORE paint (never consuming
  // lastScrolledProjectIdRef prematurely on an unhydrated listSummaryOnly shell).
  useIsomorphicLayoutEffect(() => {
    const projectChanged = prevProjectIdRef.current !== project.id;
    if (projectChanged) {
      prevProjectIdRef.current = project.id;
      prevStageFilterRef.current = 'all';
      prevStageRef.current = stage;
      prevStreamAutoFollowKeyRef.current = '';
      setInput('');
      setAttachments([]);
      setContextRefs([]);
      setImageError(null);
      setDsOpen(false);
      setAtOpen(false);
      setModelOpen(false);
      setStageFilter('all');
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
    }
    if (isHydratingSummary) {
      if (lastScrolledProjectIdRef.current === project.id) {
        lastScrolledProjectIdRef.current = null;
      }
      const el = scrollRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      return;
    }
    if (lastScrolledProjectIdRef.current !== project.id) {
      lastScrolledProjectIdRef.current = project.id;
      pinToBottomInstant();
    }
  }, [project.id, isHydratingSummary, pinToBottomInstant]);

  // Keep transcript pinned cleanly across stageFilter ('current' <-> 'all') and stage transitions
  useIsomorphicLayoutEffect(() => {
    const filterChanged = prevStageFilterRef.current !== stageFilter;
    const stageChanged = prevStageRef.current !== stage;
    prevStageFilterRef.current = stageFilter;
    prevStageRef.current = stage;
    if (isHydratingSummary || lastScrolledProjectIdRef.current !== project.id) {
      return;
    }
    if (filterChanged) {
      pinToBottomInstant();
      return;
    }
    if (stageChanged && (stageFilter === 'current' || isNearBottomRef.current)) {
      pinToBottomInstant();
    }
  }, [project.id, stageFilter, stage, isHydratingSummary, pinToBottomInstant]);

  const activeStreamFollowKey =
    streaming.active && streaming.pendingUser
      ? `${project.id}:${streaming.startedAt ?? streaming.runId ?? ''}:${streaming.pendingUser.prompt}`
      : '';

  // Smart scroll: auto-follow newly launched AI runs (including Right Workspace actions) and live turns
  useEffect(() => {
    if (isHydratingSummary) return;
    const el = scrollRef.current;
    if (!el) return;

    if (
      activeStreamFollowKey &&
      prevStreamAutoFollowKeyRef.current !== activeStreamFollowKey
    ) {
      prevStreamAutoFollowKeyRef.current = activeStreamFollowKey;
      isNearBottomRef.current = true;
      setShowScrollBottom(false);
      if (!streaming.resumed && programmaticScrollRef.current.kind !== 'instant-pin') {
        const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (dist > CHAT_NEAR_BOTTOM_THRESHOLD_PX) {
          startSmoothScrollToBottom();
        } else {
          el.scrollTop = el.scrollHeight;
        }
        return;
      }
    } else if (!activeStreamFollowKey) {
      prevStreamAutoFollowKeyRef.current = '';
    }

    if (!isNearBottomRef.current) return;
    if (programmaticScrollRef.current.kind !== 'none') return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 0.5) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    isHydratingSummary,
    project.id,
    project.messages.length,
    activeStreamFollowKey,
    streaming.active,
    streaming.resumed,
    streaming.text,
    streaming.toolSteps.length,
    startSmoothScrollToBottom,
  ]);

  useEffect(() => {
    if (!canWriteProject) {
      setDsOpen(false);
      setAtOpen(false);
      setAttachments([]);
      setContextRefs([]);
      setImageError(null);
    }
  }, [canWriteProject]);

  const closeAtPopover = useCallback(() => {
    inlineAtTriggeredRef.current = false;
    inlineAtRangeRef.current = null;
    setAtSearch('');
    setAtOpen(false);
    setAtActiveIndex(0);
  }, []);

  // When @ popover is opened via the toolbar @ button (not inline typing in textarea), focus its search input immediately so ArrowDown/Enter/Tab/typing work without an extra click
  useEffect(() => {
    if (!atOpen || inlineAtTriggeredRef.current) return;
    if (typeof requestAnimationFrame !== 'function') {
      atSearchInputRef.current?.focus();
      return;
    }
    const rafId = requestAnimationFrame(() => {
      atSearchInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(rafId);
  }, [atOpen]);

  // Dismiss inline popovers on Escape, outside pointer/mouse click, or iframe focus transfer
  useEffect(() => {
    if (!dsOpen && !atOpen && !modelOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDsOpen(false);
        closeAtPopover();
        setModelOpen(false);
      }
    };
    const dismissOutsideTarget = (target: Node | null) => {
      if (!target) return;
      if (dsOpen && headerRef.current && !headerRef.current.contains(target)) {
        setDsOpen(false);
      }
      if (atOpen) {
        const insideAtPopover = Boolean(atPopoverRef.current?.contains(target));
        const insideAtTrigger = Boolean(atTriggerRef.current?.contains(target));
        const insideInlineTextarea = Boolean(
          inlineAtTriggeredRef.current && composerTextareaRef.current?.contains(target)
        );
        if (!insideAtPopover && !insideAtTrigger && !insideInlineTextarea) {
          closeAtPopover();
        }
      }
      if (modelOpen && composerRef.current && !composerRef.current.contains(target)) {
        setModelOpen(false);
      }
    };
    const onPointer = (e: PointerEvent | MouseEvent) => {
      dismissOutsideTarget(e.target as Node | null);
    };
    const onWindowBlur = () => {
      // Clicking inside a cross-document Stage 3 preview <iframe> blurs parent window without bubbling pointerdown
      if (typeof document !== 'undefined' && document.activeElement?.tagName === 'IFRAME') {
        setDsOpen(false);
        closeAtPopover();
        setModelOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [dsOpen, atOpen, modelOpen, closeAtPopover]);

  useEffect(() => {
    if (!dsOpen && dsSearch) {
      setDsSearch('');
    }
  }, [dsOpen, dsSearch]);

  const scrollToBottom = useCallback(() => {
    startSmoothScrollToBottom();
  }, [startSmoothScrollToBottom]);

  const designSystems = useMemo(() => catalog?.designSystems || [], [catalog?.designSystems]);
  const filteredInlineDesignSystems = useMemo(
    () =>
      dsSearch.trim()
        ? designSystems.filter((ds) => matchesDesignSystemCatalogSearch(ds, dsSearch))
        : designSystems,
    [designSystems, dsSearch]
  );
  const activeDsItem = useMemo(
    () => findDesignSystemBySlug(project.productGraph.designSystemSlug, designSystems) || null,
    [project.productGraph.designSystemSlug, designSystems]
  );
  const isLiveModel = Boolean(
    (isLocalCliProvider(byok.provider) && Boolean(byok.model.trim())) || byok.apiKey.trim()
  );
  const configuredModels = useMemo<SavedModelProfile[]>(() => {
    if (savedModels && savedModels.length > 0) return savedModels;
    if (isLiveModel && byok.model.trim()) {
      return [
        {
          id: `${byok.provider}::${byok.model.trim()}`,
          provider: byok.provider,
          model: byok.model.trim(),
          baseUrl: byok.baseUrl,
          keyPreview: '',
          visionSupported: byok.visionSupported,
          updatedAt: '',
        },
      ];
    }
    return [];
  }, [savedModels, isLiveModel, byok.provider, byok.model, byok.baseUrl, byok.visionSupported]);
  const resolvedActiveId = useMemo(
    () =>
      activeModelId ||
      (byok.model.trim() ? `${byok.provider}::${byok.model.trim()}` : ''),
    [activeModelId, byok.provider, byok.model]
  );
  const activeMatchedProfile = useMemo(() => {
    if (!isLiveModel) return null;
    return (
      configuredModels.find((m) => m.id === resolvedActiveId) || {
        id: resolvedActiveId || `${byok.provider}::${byok.model.trim()}`,
        provider: byok.provider,
        model: byok.model,
        baseUrl: byok.baseUrl,
      }
    );
  }, [isLiveModel, configuredModels, resolvedActiveId, byok.provider, byok.model, byok.baseUrl]);
  const activeComposerModelLabel = useMemo(() => {
    if (!activeMatchedProfile) return '';
    return formatActiveModelTriggerLabel(activeMatchedProfile, configuredModels, locale);
  }, [activeMatchedProfile, configuredModels, locale]);
  const hasDistinctTaskRouting = useMemo(
    () =>
      Boolean(
        isLiveModel &&
          ((fastModelId &&
            fastModelId !== resolvedActiveId &&
            configuredModels.some((m) => m.id === fastModelId)) ||
            (flagshipModelId &&
              flagshipModelId !== resolvedActiveId &&
              configuredModels.some((m) => m.id === flagshipModelId)))
      ),
    [isLiveModel, fastModelId, flagshipModelId, resolvedActiveId, configuredModels]
  );
  const activeComposerModelTooltip = useMemo(() => {
    if (!activeMatchedProfile) return '';
    const identityList =
      configuredModels.length > 0 ? configuredModels : [activeMatchedProfile];
    return formatModelRoutingTooltipSummary(
      activeMatchedProfile,
      identityList,
      { fastModelId, flagshipModelId },
      locale
    );
  }, [activeMatchedProfile, configuredModels, fastModelId, flagshipModelId, locale]);
  const stageMeta = STAGE_META[stage];
  const sketchElementCount = useMemo(() => {
    if (!atOpen) return 0;
    const liveCount = countSanitizedSemanticSketchElements(project.sketchSceneJson);
    if (liveCount > 0) return liveCount;
    return isHydratingSummary && typeof project.sketchElementCountSummary === 'number'
      ? project.sketchElementCountSummary
      : 0;
  }, [atOpen, isHydratingSummary, project.sketchElementCountSummary, project.sketchSceneJson]);
  const hasPrototypeFiles =
    Object.keys(project.files || {}).length > 0 ||
    Boolean(isHydratingSummary && (project.screenCount ?? 0) > 0);
  const visibleMessages = useMemo(
    () =>
      stageFilter === 'current'
        ? project.messages.filter((m) => (m.stage || 'idea') === stage)
        : project.messages,
    [project.messages, stageFilter, stage]
  );
  const lastVisibleStage =
    visibleMessages.length > 0
      ? visibleMessages[visibleMessages.length - 1]?.stage || 'idea'
      : null;
  const isCrossStageElementQuote = Boolean(
    quotedContext &&
      stage !== 'prototype' &&
      /^\[(?:选中元素|选中\s*<|评论图钉|画布批注|元素|Selected Element|Selected\s*<|Comment Pin|Canvas Pin|Element)/i.test(
        quotedContext.trim()
      )
  );

  const addImageFiles = (files: FileList | File[]) => {
    setImageError(null);
    const list = Array.from(files);
    if (list.length === 0) return;
    const arr = list.filter((f) => f.type.startsWith('image/')).slice(0, 3);
    if (arr.length === 0) {
      setImageError(tx('仅支持上传图片格式（PNG / JPG / WebP）', 'Only image formats (PNG / JPG / WebP) are supported'));
      return;
    }
    arr.forEach((file) => {
      void compressImageFileToDataUrl(file)
        .then((res) => {
          setAttachments((prev) =>
            prev.length >= 3
              ? prev
              : [
                  ...prev,
                  {
                    id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    name: file.name || 'clipboard-image.png',
                    dataUrl: res.dataUrl,
                    size: res.size,
                  },
                ]
          );
        })
        .catch((err) => {
          setImageError(err instanceof Error ? t(err.message) : tx('图片处理失败', 'Failed to process image'));
        });
    });
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canWriteProject) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      addImageFiles(files);
    }
  };

  const detectInlineAtToken = useCallback(
    (value: string, selectionStart: number | null | undefined) => {
      const caret =
        typeof selectionStart === 'number' &&
        selectionStart >= 0 &&
        selectionStart <= value.length
          ? selectionStart
          : value.length;
      const afterChar = value[caret];
      if (afterChar && !/[\s，。！？、；：）),.;!?]/.test(afterChar)) {
        return null;
      }
      const beforeCaret = value.slice(0, caret);
      const m = beforeCaret.match(/(?:^|[\s，。！？、；：（(])@([^\s@]{0,36})$/);
      if (!m) return null;
      const query = m[1] || '';
      return { query, start: caret - 1 - query.length, end: caret };
    },
    []
  );

  const addContextRef = useCallback((ref: Omit<ContextChipRef, 'id'>) => {
    setContextRefs((prev) => {
      if (prev.some((c) => c.kind === ref.kind && c.value === ref.value)) return prev;
      return [...prev, { ...ref, id: `ctx-${Date.now()}-${Math.random().toString(36).slice(2, 5)}` }];
    });
    let restoreCaret: number | null = null;
    if (inlineAtTriggeredRef.current) {
      const trackedRange = inlineAtRangeRef.current;
      setInput((prev) => {
        if (
          trackedRange &&
          trackedRange.start >= 0 &&
          trackedRange.end >= trackedRange.start &&
          trackedRange.end <= prev.length &&
          prev[trackedRange.start] === '@'
        ) {
          let before = prev.slice(0, trackedRange.start);
          let after = prev.slice(trackedRange.end);
          if ((before === '' || /\s$/.test(before)) && /^\s/.test(after)) {
            after = after.replace(/^\s+/, '');
          } else if (/\s$/.test(before) && /^[，。！？、；：,.;!?]/.test(after)) {
            before = before.replace(/\s+$/, '');
          }
          const combined = `${before}${after}`;
          if (!after) {
            const cleanedEnd = combined.replace(/\s+$/, (m) => (m.length > 0 ? ' ' : ''));
            restoreCaret = cleanedEnd.length;
            return cleanedEnd;
          }
          restoreCaret = before.length;
          return combined;
        }
        const fallback = prev
          .replace(/@([^\s@]{0,36})$/, '')
          .replace(/\s+$/, (m) => (m.length > 0 ? ' ' : ''));
        restoreCaret = fallback.length;
        return fallback;
      });
    }
    inlineAtTriggeredRef.current = false;
    inlineAtRangeRef.current = null;
    setAtSearch('');
    setAtOpen(false);
    setAtActiveIndex(0);
    const ta = composerTextareaRef.current;
    if (ta) {
      ta.focus();
      if (restoreCaret !== null && typeof requestAnimationFrame === 'function') {
        const targetPos = restoreCaret;
        requestAnimationFrame(() => {
          try {
            ta.setSelectionRange(targetPos, targetPos);
          } catch {
            // ignore
          }
        });
      }
    }
  }, []);

  const atPopoverModel = useMemo(() => {
    if (!atOpen) {
      return {
        allScreensLabel: '',
        showAllScreens: false,
        liveScreens: [] as typeof project.productGraph.screens,
        currentDsDocLabel: '',
        showCurrentDs: false,
        extraMatchedDs: [] as typeof designSystems,
        showSketch: false,
        sketchLabel: '',
        matchedKits: [] as typeof brandKits,
        matchedResources: [] as typeof workspaceResources,
        flatOptions: [] as Array<{ key: string; ref: Omit<ContextChipRef, 'id'> }>,
      };
    }
    const q = atSearch.trim().toLowerCase();
    const matchesQ = (haystack: string) => !q || haystack.toLowerCase().includes(q);
    const liveScreens = (
      isHydratingSummary
        ? hasPrototypeFiles
          ? project.productGraph.screens.filter((scr) => Boolean(scr.filePath))
          : []
        : project.productGraph.screens.filter(
            (scr) => scr.filePath in (project.files || {})
          )
    ).filter((scr) => matchesQ(`${scr.title || ''} ${scr.filePath} screen 页面`));
    const allScreensLabel = isEn
      ? `All Screens (${project.productGraph.screens.length})`
      : `全部页面（${project.productGraph.screens.length} 页）`;
    const showAllScreens =
      project.productGraph.screens.length >= 2 &&
      matchesQ(`${allScreensLabel} all screens 全部页面`);
    const currentDsDocLabel = formatDesignSystemDocLabel(
      project.productGraph.designSystemSlug,
      designSystems,
      'DESIGN.md',
      '/',
      locale
    );
    const showCurrentDs = matchesQ(
      `${currentDsDocLabel} ${project.productGraph.designSystemSlug} design.md 当前设计规范`
    );
    const extraMatchedDs = q
      ? designSystems
          .filter(
            (ds) =>
              ds.slug !== project.productGraph.designSystemSlug &&
              !ds.deprecated &&
              matchesDesignSystemCatalogSearch(ds, q)
          )
          .slice(0, 4)
      : [];
    const showSketch =
      (sketchElementCount > 0 || Boolean(isHydratingSummary && project.hasSketchSummary)) &&
      matchesQ('sketch wireframe 草图画布 线框');
    const sketchLabel =
      sketchElementCount > 0
        ? isEn
          ? `Sketch Canvas (${sketchElementCount} ${sketchElementCount === 1 ? 'element' : 'elements'})`
          : `草图画布 (${sketchElementCount} 元素)`
        : isEn
          ? 'Sketch Canvas'
          : '草图画布';
    const matchedKits = brandKits
      .filter(
        (kit) =>
          !kit.deprecated &&
          matchesQ(
            `${kit.name} ${kit.slug} ${kit.description || ''} ${kit.designSystemSlug || ''} brand kit 品牌套装`
          )
      )
      .slice(0, 6);
    const matchedResources = workspaceResources
      .filter(
        (res) =>
          !res.deprecated &&
          (!res.projectId || res.projectId === project.id) &&
          matchesQ(
            `${res.name} ${res.slug} ${res.uri} ${res.kind} ${getResourceKindLabel(res.kind, locale)} ${summarizeResourceTechSpecs(res, locale)}`
          )
      )
      .slice(0, q ? 18 : 10);

    const flatOptions: Array<{ key: string; ref: Omit<ContextChipRef, 'id'> }> = [];
    if (showAllScreens) {
      flatOptions.push({
        key: 'file:*',
        ref: { kind: 'file', label: allScreensLabel, value: '*' },
      });
    }
    for (const scr of liveScreens) {
      flatOptions.push({
        key: `file:${scr.id}`,
        ref: {
          kind: 'file',
          label: scr.title ? `${scr.title} (${scr.filePath})` : scr.filePath,
          value: scr.filePath,
        },
      });
    }
    if (showCurrentDs) {
      flatOptions.push({
        key: `ds-cur:${project.productGraph.designSystemSlug}`,
        ref: {
          kind: 'design-system',
          label: currentDsDocLabel,
          value: project.productGraph.designSystemSlug,
        },
      });
    }
    for (const ds of extraMatchedDs) {
      flatOptions.push({
        key: `ds:${ds.slug}`,
        ref: {
          kind: 'design-system',
          label: formatDesignSystemDocLabel(ds.slug, [ds], 'DESIGN.md', '/', locale),
          value: ds.slug,
        },
      });
    }
    if (showSketch) {
      flatOptions.push({
        key: 'sketch:canvas',
        ref: {
          kind: 'sketch',
          label: sketchLabel,
          value: 'sketch.excalidraw.json',
        },
      });
    }
    for (const kit of matchedKits) {
      flatOptions.push({
        key: `kit:${kit.id}`,
        ref: {
          kind: 'brand-kit',
          label: kit.name,
          value: kit.id,
        },
      });
    }
    for (const res of matchedResources) {
      flatOptions.push({
        key: `res:${res.id}`,
        ref: {
          kind: 'resource',
          label: res.name,
          value: res.uri,
          resourceKind: res.kind,
        },
      });
    }

    return {
      allScreensLabel,
      showAllScreens,
      liveScreens,
      currentDsDocLabel,
      showCurrentDs,
      extraMatchedDs,
      showSketch,
      sketchLabel,
      matchedKits,
      matchedResources,
      flatOptions,
    };
  }, [
    atOpen,
    atSearch,
    brandKits,
    designSystems,
    hasPrototypeFiles,
    isEn,
    isHydratingSummary,
    locale,
    project.files,
    project.hasSketchSummary,
    project.id,
    project.productGraph.designSystemSlug,
    project.productGraph.screens,
    sketchElementCount,
    workspaceResources,
  ]);

  const safeAtActiveIndex =
    atPopoverModel.flatOptions.length === 0
      ? -1
      : Math.min(atActiveIndex, atPopoverModel.flatOptions.length - 1);

  useEffect(() => {
    if (!atOpen || safeAtActiveIndex < 0 || !atPopoverRef.current) return;
    const activeEl = atPopoverRef.current.querySelector<HTMLElement>(
      `[data-at-option-index="${safeAtActiveIndex}"]`
    );
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [atOpen, safeAtActiveIndex]);

  const handleAtPopoverKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>,
    source: 'textarea' | 'search'
  ): boolean => {
    if (!atOpen) return false;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return true;
    const total = atPopoverModel.flatOptions.length;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeAtPopover();
      composerTextareaRef.current?.focus();
      return true;
    }
    if (e.key === 'ArrowDown' && total > 0) {
      e.preventDefault();
      setAtActiveIndex((prev) => ((Math.min(prev, total - 1) + 1) % total));
      return true;
    }
    if (e.key === 'ArrowUp' && total > 0) {
      e.preventDefault();
      setAtActiveIndex((prev) => ((Math.min(prev, total - 1) - 1 + total) % total));
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
      if (total > 0) {
        e.preventDefault();
        const chosen =
          atPopoverModel.flatOptions[safeAtActiveIndex >= 0 ? safeAtActiveIndex : 0];
        if (chosen) {
          addContextRef(chosen.ref);
        }
        return true;
      }
      if (source === 'search') {
        e.preventDefault();
        return true;
      }
      if (e.key === 'Enter') {
        closeAtPopover();
      }
    }
    return false;
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!canWriteProject) return;
    const trimmed = input.trim();
    if (!trimmed && attachments.length === 0 && contextRefs.length === 0) return;

    const hasResourceOrKitRef = contextRefs.some(
      (r) => r.kind === 'brand-kit' || r.kind === 'resource'
    );
    const payload = {
      prompt:
        trimmed ||
        (attachments.length > 0
          ? tx(
              '请参考我上传的图片进行设计与修改',
              'Please design and refine based on my uploaded reference image(s).'
            )
          : hasResourceOrKitRef
            ? tx(
                '请将我引用的品牌套装与设计资源挂载并应用到当前阶段产物中',
                'Please mount and apply my referenced Brand Kit and design resources to the current stage.'
              )
            : tx(
                '请结合我引用的上下文审视并优化当前阶段设计',
                'Please review and refine the current stage design based on my referenced context.'
              )),
      referenceImages: attachments.length > 0 ? [...attachments] : undefined,
      contextRefs: contextRefs.length > 0 ? [...contextRefs] : undefined,
      quotedContext: quotedContext || undefined,
    };

    closeAtPopover();
    setInput('');
    setAttachments([]);
    setContextRefs([]);
    if (quotedContext) onClearQuote();

    if (streaming.active || globalStreamingActive) {
      onEnqueueMessage({ ...payload, stage });
      return;
    }

    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    await onSendMessage(payload);
  };

  return localizeNode(
    <section className="flex h-full min-h-0 flex-col border-r border-black/[0.06] bg-white">
      {/* Quiet Chat Header */}
      <div
        ref={headerRef}
        data-hidesign-top-region="chat-header"
        className="relative flex h-[40px] shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-white px-3.5"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="truncate text-[13px] font-medium text-[#141413]"
            data-i18n-raw="true"
            title={project.name}
          >
            <RawText>{project.name}</RawText>
          </span>
          <button
            onClick={() => {
              if (!canWriteProject) {
                onOpenDesignSystemPreview(project.productGraph.designSystemSlug);
                return;
              }
              setDsOpen((v) => !v);
            }}
            className="inline-flex max-w-[120px] shrink-0 items-center gap-1 rounded-[5px] bg-[#f4f4f2] px-1.5 py-0.5 font-mono text-[10.5px] text-[#666560] transition hover:bg-black/[0.07] hover:text-[#141413]"
            data-i18n-raw="true"
            title={
              canWriteProject
                ? isEn
                  ? `Switch or preview design system (${formatDesignSystemFullName(project.productGraph.designSystemSlug, designSystems, locale)})`
                  : `切换或预览设计规范（${formatDesignSystemFullName(project.productGraph.designSystemSlug, designSystems, locale)}）`
                : isEn
                  ? `Preview design system (${formatDesignSystemFullName(project.productGraph.designSystemSlug, designSystems, locale)})`
                  : `预览设计规范（${formatDesignSystemFullName(project.productGraph.designSystemSlug, designSystems, locale)}）`
            }
          >
            <span className="truncate">
              <RawText>
                {formatDesignSystemCompactLabel(project.productGraph.designSystemSlug, designSystems, locale)}
              </RawText>
            </span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {hasAnyMessages && (
            <div
              className="inline-flex items-center gap-0.5 rounded-[6px] bg-[#f4f4f2] p-[2px] text-[10.5px]"
              title="筛选显示全部阶段或仅当前阶段对话"
            >
              <button
                type="button"
                onClick={() => setStageFilter('all')}
                className={`whitespace-nowrap rounded-[4px] px-1.5 py-0.5 transition ${
                  stageFilter === 'all'
                    ? 'bg-white font-medium text-[#141413] shadow-xs'
                    : 'text-[#7a7973] hover:text-[#141413]'
                }`}
              >
                全部
              </button>
              <button
                type="button"
                onClick={() => setStageFilter('current')}
                className={`whitespace-nowrap rounded-[4px] px-1.5 py-0.5 transition ${
                  stageFilter === 'current'
                    ? 'bg-white font-medium text-[#141413] shadow-xs'
                    : 'text-[#7a7973] hover:text-[#141413]'
                }`}
              >
                本阶段
              </button>
            </div>
          )}
          <button
            onClick={onCollapse}
            className="hidden h-6 w-6 shrink-0 place-items-center rounded-[5px] text-[#8e8d87] hover:bg-black/[0.04] hover:text-[#141413] md:grid"
            title="收起对话栏"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Inline Design System Switcher */}
        {canWriteProject && dsOpen && (
          <div className="thin-scroll absolute top-10 left-3 z-40 max-h-[calc(100dvh-100px-var(--od-safe-top,0px)-var(--od-safe-bottom,0px))] w-[360px] max-w-[calc(100%-24px)] overflow-y-auto rounded-[10px] border border-black/[0.1] bg-white p-2 shadow-[0_12px_32px_rgba(20,20,19,0.12)]">
            <div className="flex flex-wrap items-center justify-between gap-2 px-1.5 py-1">
              <span className="whitespace-nowrap text-[11px] font-medium text-[#8e8d87]">
                {isEn ? `Design Systems (${designSystems.length})` : `切换规范 (${designSystems.length})`}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {effectiveCanWriteDs && activeDsItem?.isCustom && onOpenDesignSystemEdit && (
                  <button
                    type="button"
                    onClick={() => {
                      setDsOpen(false);
                      onOpenDesignSystemEdit(activeDsItem.slug);
                    }}
                    className="inline-flex items-center gap-0.5 whitespace-nowrap text-[11px] font-medium text-[#141413] hover:underline"
                  >
                    <Pencil className="h-2.5 w-2.5" /> 编辑当前
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setDsOpen(false);
                    onOpenDesignSystemPreview(project.productGraph.designSystemSlug);
                  }}
                  className="whitespace-nowrap text-[11px] text-[#575652] hover:text-[#141413] hover:underline"
                >
                  预览当前
                </button>
                {effectiveCanWriteDs && onOpenExtractUrlDesignSystem && (
                  <button
                    type="button"
                    onClick={() => {
                      setDsOpen(false);
                      onOpenExtractUrlDesignSystem();
                    }}
                    className="inline-flex items-center gap-0.5 whitespace-nowrap rounded-[5px] border border-black/[0.12] bg-white px-1.5 py-0.5 text-[10.5px] text-[#3d3d3a] hover:border-black/[0.28] hover:text-[#141413]"
                    title="输入网址提炼设计规范"
                  >
                    <Globe className="h-2.5 w-2.5" /> 网址
                  </button>
                )}
                {effectiveCanWriteDs && (
                  <button
                    type="button"
                    onClick={() => {
                      setDsOpen(false);
                      onOpenCreateDesignSystem();
                    }}
                    className="whitespace-nowrap rounded-[5px] border border-transparent bg-[#141413] px-1.5 py-0.5 text-[10.5px] text-white"
                  >
                    + 新建
                  </button>
                )}
              </div>
            </div>
            <div className="px-1 pt-1 pb-1.5">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[#9b9991]" />
                <input
                  value={dsSearch}
                  onChange={(e) => setDsSearch(e.target.value)}
                  placeholder="搜索规范名、分类、来源..."
                  className="h-7 w-full rounded-[6px] border border-black/[0.1] bg-[#fafaf9] pr-6 pl-6.5 text-[11.5px] text-[#141413] outline-none placeholder:text-[#9b9991] focus:border-[#141413] focus:bg-white"
                />
                {dsSearch && (
                  <button
                    type="button"
                    onClick={() => setDsSearch('')}
                    aria-label="清空规范搜索"
                    className="absolute top-1/2 right-1.5 grid h-4 w-4 -translate-y-1/2 place-items-center rounded text-[#8e8d87] hover:text-[#141413]"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>
            </div>
            <div className="thin-scroll -mx-1 mt-0.5 grid max-h-64 grid-cols-2 gap-0.5 overflow-y-auto p-1">
              {(() => {
                const filteredList = filteredInlineDesignSystems;
                if (filteredList.length === 0) {
                  return (
                    <div className="col-span-2 py-5 text-center text-[11.5px] text-[#8e8d87]">
                      未找到匹配的规范
                    </div>
                  );
                }
                return filteredList.map((ds) => {
                  const active = ds.slug === project.productGraph.designSystemSlug;
                  const shortBadge = getDesignSystemSourceShortBadge(ds);
                  const fullLabel = formatDesignSystemFullName(ds.slug, [ds], locale);
                  if (ds.isCustom) {
                    return (
                      <div
                        key={ds.slug}
                        className={`flex min-w-0 items-center rounded-[6px] text-[12px] transition-colors [contain:layout_style_paint] ${
                          active
                            ? 'bg-[#141413] font-medium text-white'
                            : 'text-[#3d3d3a] hover:bg-[#f4f4f2]'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onSelectDesignSystem(ds.slug, ds.swatch.accent);
                            setDsOpen(false);
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pr-1 pl-2 text-left"
                        >
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
                            style={{ background: ds.swatch.accent }}
                          />
                          <span
                            className="min-w-0 truncate"
                            data-i18n-raw="true"
                            title={fullLabel}
                          >
                            <RawText>{fullLabel}</RawText>
                          </span>
                          {shortBadge && shortBadge !== '自建' && (
                            <span
                              className={`shrink-0 whitespace-nowrap rounded px-1 text-[9px] ${
                                active
                                  ? 'bg-white/15 text-white/85'
                                  : 'bg-black/[0.06] text-[#666560]'
                              }`}
                            >
                              {t(shortBadge)}
                            </span>
                          )}
                        </button>
                        {effectiveCanWriteDs && (
                          <button
                            type="button"
                            onClick={() => {
                              setDsOpen(false);
                              if (onOpenDesignSystemEdit) {
                                onOpenDesignSystemEdit(ds.slug);
                              } else {
                                onOpenDesignSystemPreview(ds.slug);
                              }
                            }}
                            data-i18n-raw="true"
                            title={isEn ? `Edit "${fullLabel}" system` : `编辑「${fullLabel}」规范`}
                            aria-label={isEn ? `Edit "${fullLabel}" system` : `编辑「${fullLabel}」规范`}
                            className={`mr-1 grid h-5 w-5 shrink-0 place-items-center rounded-[4px] transition ${
                              active
                                ? 'text-white/75 hover:bg-white/15 hover:text-white'
                                : 'text-[#8e8d87] hover:bg-black/[0.06] hover:text-[#141413]'
                            }`}
                          >
                            <Pencil className="h-2.5 w-2.5" />
                          </button>
                        )}
                      </div>
                    );
                  }
                  return (
                    <button
                      key={ds.slug}
                      type="button"
                      onClick={() => {
                        onSelectDesignSystem(ds.slug, ds.swatch.accent);
                        setDsOpen(false);
                      }}
                      className={`flex items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-left text-[12px] transition-colors [contain:layout_style_paint] ${
                        active
                          ? 'bg-[#141413] font-medium text-white'
                          : 'text-[#3d3d3a] hover:bg-[#f4f4f2]'
                      }`}
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
                        style={{ background: ds.swatch.accent }}
                      />
                      <span
                        className="min-w-0 truncate"
                        data-i18n-raw="true"
                        title={fullLabel}
                      >
                        <RawText>{fullLabel}</RawText>
                      </span>
                    </button>
                  );
                });
              })()}
            </div>
          </div>
        )}
      </div>

      {/* Editorial Chat Transcript */}
      <div className="relative flex-1 min-h-0">
      <div
        ref={scrollRef}
        data-hidesign-chat-scroll="true"
        onWheel={(e) => {
          if (e.deltaY < 0) {
            userUpwardScrollUntilRef.current = chatScrollNowMs() + 260;
            cancelProgrammaticScroll();
          }
        }}
        onTouchStart={() => {
          cancelProgrammaticScroll();
        }}
        onPointerDown={(e) => {
          const el = scrollRef.current;
          if (!el) return;
          const rect = el.getBoundingClientRect();
          const hitClassicScrollbar = e.clientX >= rect.left + el.clientWidth - 2;
          const hitOverlayScrollbar = e.target === el && e.clientX >= rect.right - 18;
          if (hitClassicScrollbar || hitOverlayScrollbar) {
            scrollbarDragActiveRef.current = true;
            userUpwardScrollUntilRef.current = chatScrollNowMs() + 500;
            cancelProgrammaticScroll();
            if (typeof window !== 'undefined') {
              const clearDrag = () => {
                scrollbarDragActiveRef.current = false;
              };
              window.addEventListener('pointerup', clearDrag, { once: true });
              window.addEventListener('pointercancel', clearDrag, { once: true });
            }
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') {
            userUpwardScrollUntilRef.current = chatScrollNowMs() + 260;
            cancelProgrammaticScroll();
          }
        }}
        onLoadCapture={(e) => {
          const target = e.target as HTMLElement | null;
          if (!target || target.tagName !== 'IMG') return;
          const el = scrollRef.current;
          if (!el || el.clientHeight === 0) return;
          const state = programmaticScrollRef.current;
          if (state.kind === 'smooth-to-bottom') {
            if (el.scrollHeight !== state.lastTargetHeight) {
              state.lastTargetHeight = el.scrollHeight;
              state.stalledFrames = 0;
              state.settledFrames = 0;
              if (chatScrollNowMs() - state.startedAt < 1100) {
                el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
              } else {
                el.scrollTop = el.scrollHeight;
                lastObservedScrollTopRef.current = el.scrollTop;
                lastObservedScrollHeightRef.current = el.scrollHeight;
              }
            }
            return;
          }
          if (
            state.kind === 'instant-pin' ||
            (isNearBottomRef.current &&
              !scrollbarDragActiveRef.current &&
              chatScrollNowMs() >= userUpwardScrollUntilRef.current)
          ) {
            if (el.scrollHeight - el.scrollTop - el.clientHeight > 0.5) {
              el.scrollTop = el.scrollHeight;
            }
            lastObservedScrollTopRef.current = el.scrollTop;
            lastObservedScrollHeightRef.current = el.scrollHeight;
          }
        }}
        onScroll={() => {
          const el = scrollRef.current;
          if (!el || el.clientHeight === 0) return;
          const mode = programmaticScrollRef.current.kind;
          const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          if (mode === 'instant-pin') {
            if (distFromBottom > 0.5) {
              el.scrollTop = el.scrollHeight;
            }
            lastObservedScrollTopRef.current = el.scrollTop;
            lastObservedScrollHeightRef.current = el.scrollHeight;
            isNearBottomRef.current = true;
            setShowScrollBottom(false);
            return;
          }
          if (mode === 'smooth-to-bottom') {
            lastObservedScrollTopRef.current = el.scrollTop;
            lastObservedScrollHeightRef.current = el.scrollHeight;
            isNearBottomRef.current = true;
            setShowScrollBottom(false);
            return;
          }
          const prevTop = lastObservedScrollTopRef.current;
          const prevHeight = lastObservedScrollHeightRef.current;
          const curTop = el.scrollTop;
          const curHeight = el.scrollHeight;
          if (scrollbarDragActiveRef.current && curTop < prevTop - 0.5) {
            userUpwardScrollUntilRef.current = chatScrollNowMs() + 260;
          }
          const userMovingUp =
            curTop < prevTop - 1 ||
            scrollbarDragActiveRef.current ||
            chatScrollNowMs() < userUpwardScrollUntilRef.current;
          if (
            isNearBottomRef.current &&
            !userMovingUp &&
            curHeight > prevHeight + 0.5 &&
            distFromBottom > 0.5
          ) {
            el.scrollTop = curHeight;
            lastObservedScrollTopRef.current = el.scrollTop;
            lastObservedScrollHeightRef.current = el.scrollHeight;
            setShowScrollBottom(false);
            return;
          }
          lastObservedScrollTopRef.current = curTop;
          lastObservedScrollHeightRef.current = curHeight;
          const nearBottom = distFromBottom <= CHAT_NEAR_BOTTOM_THRESHOLD_PX;
          isNearBottomRef.current = nearBottom;
          setShowScrollBottom(!nearBottom);
        }}
        className="thin-scroll h-full overflow-y-auto px-4 py-4"
      >
        <div ref={contentRef} className="space-y-5">
        {!isHydratingSummary && project.messages.length === 0 && !streaming.active && (
          <div className="rounded-[8px] border border-dashed border-black/[0.1] bg-[#faf9f6] p-4 text-[12px] leading-relaxed text-[#68665f]">
            {!canWriteProject ? (
              <div className="text-[#8a8880]">当前空间为只读模式，暂无对话记录。</div>
            ) : isLiveModel ? (
              <div className="text-[#8a8880]">输入想法开始，或在右侧直接编辑。</div>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-medium text-[#181715]">
                  <span>未配置模型</span>
                  <InfoTip
                    size="xs"
                    label="离线编辑说明"
                    content="未配置模型或本地 CLI 时，仍可在右侧手绘草图、新建页面或编辑源码。"
                  />
                </div>
                {canManageVault ? (
                  <button
                    type="button"
                    onClick={onOpenModelSettings}
                    className="shrink-0 rounded-[6px] bg-[#181715] px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:bg-[#2e2c29]"
                  >
                    配置模型
                  </button>
                ) : (
                  <span className="shrink-0 text-[11px] text-[#8a8880]">联系管理员配置</span>
                )}
              </div>
            )}
          </div>
        )}

        {!isHydratingSummary &&
          stageFilter === 'current' &&
          visibleMessages.length === 0 &&
          project.messages.length > 0 &&
          !streaming.active && (
            <div className="rounded-[9px] border border-dashed border-black/[0.1] bg-[#fafaf9] px-3.5 py-3 text-[12px] text-[#666560]">
              <span>
                {isEn
                  ? `No messages in "${t(stageMeta.shortTitle)}" yet.`
                  : `「${stageMeta.shortTitle}」暂无对话记录。`}
              </span>
              <button
                type="button"
                onClick={() => setStageFilter('all')}
                className="ml-1.5 font-medium text-[#141413] underline underline-offset-2 hover:opacity-75"
              >
                查看全部记录
              </button>
            </div>
          )}

        <CommittedChatMessages
          messages={visibleMessages}
          stage={stage}
          designSystems={designSystems}
          busy={streaming.active || globalStreamingActive}
          canWriteProject={canWriteProject}
          canManageVault={canManageVault}
          actionsRef={chatActionsRef}
        />

        {/* Optimistic User Turn + Live SSE Streaming Turn */}
        {streaming.active && (
          <LiveStreamingTurn
            streaming={streaming}
            streamingTextStore={streamingTextStore}
            stage={stage}
            lastCommittedStage={
              project.messages.length > 0 ? project.messages[project.messages.length - 1]?.stage : null
            }
            designSystems={designSystems}
            scrollRef={scrollRef}
            isNearBottomRef={isNearBottomRef}
            programmaticScrollRef={programmaticScrollRef}
            canWriteProject={canWriteProject}
            onStopStreaming={onStopStreaming}
          />
        )}

        {/* Live Stage Transition Indicator when user switched stage after the latest message */}
        {!streaming.active &&
          !isHydratingSummary &&
          stageFilter === 'all' &&
          lastVisibleStage &&
          lastVisibleStage !== stage && (
            <div className="flex items-center gap-2 py-1 select-none">
              <span className="h-px flex-1 bg-black/[0.08]" />
              <span className="inline-flex items-center gap-1 rounded-full border border-black/[0.08] bg-[#fafaf9] px-2.5 py-0.5 text-[10.5px] text-[#575652]">
                <span>
                  {isEn ? `Switched to "${t(stageMeta.shortTitle)}"` : `已切至「${stageMeta.shortTitle}」`}
                </span>
                <InfoTip
                  size="xs"
                  label="阶段作用域说明"
                  content="接下来的对话仅作用于当前阶段，不会自动改动其它阶段。"
                />
              </span>
              <span className="h-px flex-1 bg-black/[0.08]" />
            </div>
          )}

        {/* Stage-Scoped GenUI Decision Surface: Idea stage scope lives cleanly on the Right Spec Sheet; only unresolved Sketch/Prototype inline clarifications render inside Chat */}
        {stage !== 'idea' &&
          !isHydratingSummary &&
          (() => {
            const stageSurfaces = project.productGraph.genuiSurfaces.filter(
              (s) => s.stage === stage && (!s.resolvedValue || s.resolvedValue.length === 0)
            );
            return stageSurfaces.slice(0, 1).map((surface) => (
              <div key={surface.id} className="pt-1">
                <KitLocaleProvider locale={locale}>
                  <GenUISurfaceCard
                    spec={surface}
                    variant="chat"
                    busy={streaming.active}
                    readOnly={!canWriteProject}
                    onRespond={canWriteProject ? handleRespondGenUIInternal : undefined}
                  />
                </KitLocaleProvider>
              </div>
            ));
          })()}
        </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute right-4 bottom-3 z-20 inline-flex items-center gap-1 rounded-full border border-black/[0.1] bg-white/95 px-2.5 py-1 text-[11px] font-medium text-[#141413] shadow-[0_6px_18px_rgba(20,20,19,0.12)] backdrop-blur-sm transition hover:bg-[#f8f8f7]"
        >
          <ArrowDown className="h-3 w-3" /> 回到底部
        </button>
      )}
      </div>

      {/* Bottom Docked Studio Composer */}
      <div
        ref={composerRef}
        data-hidesign-bottom-dock="chat-composer"
        className="od-safe-pb-3 relative shrink-0 border-t border-black/[0.06] bg-[#faf9f6] p-3 space-y-2"
      >
        {/* Cross-project busy notice when another tab is currently running */}
        {!streaming.active && globalStreamingActive && otherProjectBusyName && (
          <div className="flex items-center justify-between gap-2 rounded-[7px] border border-black/[0.08] bg-white px-2.5 py-1.5 text-[11px] text-[#57554e]">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#181715]" />
              <span className="truncate">
                {isEn ? (
                  <>
                    &ldquo;<RawText>{otherProjectBusyName}</RawText>&rdquo; is running
                    {canWriteProject ? ' · New messages will queue' : ''}
                  </>
                ) : (
                  <>
                    「<RawText>{otherProjectBusyName}</RawText>」处理中
                    {canWriteProject ? ' · 发送后将排队' : ''}
                  </>
                )}
              </span>
            </span>
          </div>
        )}

        {/* Background Stream Notice when user peeked at a different stage mid-run */}
        {streaming.active && streaming.stage && streaming.stage !== stage && (
          <div className="flex items-center justify-between gap-2 rounded-[7px] border border-black/[0.08] bg-white px-2.5 py-1.5 text-[11px] text-[#57554e]">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#181715]" />
              <span className="truncate">
                {isEn
                  ? `Updating "${t(STAGE_META[streaming.stage].shortTitle)}" in background...`
                  : `正在后台更新「${STAGE_META[streaming.stage].shortTitle}」...`}
              </span>
            </span>
            {(onViewStageOnCanvas || onSwitchStage) && (
              <button
                type="button"
                onClick={() => (onViewStageOnCanvas || onSwitchStage)?.(streaming.stage!)}
                className="shrink-0 whitespace-nowrap font-medium text-[#141413] underline underline-offset-2 hover:opacity-75"
              >
                切回查看
              </button>
            )}
          </div>
        )}

        {/* QueuedSendStack (scoped to active project, preserving each queued item's target stage) */}
        {(() => {
          const projectQueue = queuedItems.filter((q) => q.projectId === project.id);
          if (projectQueue.length === 0) return null;
          return (
          <div className="rounded-[8px] border border-black/[0.08] bg-white p-2 text-[11.5px]">
            <div className="mb-1 flex items-center gap-1.5 text-[10.5px] text-[#8e8d87]">
              <span>{isEn ? `Queued (${projectQueue.length})` : `队列中 (${projectQueue.length})`}</span>
              <InfoTip
                size="xs"
                side="top"
                label="发送队列说明"
                content="当前任务完成后，将按各条目原阶段依次自动发送。"
              />
            </div>
            <div className="space-y-1">
              {projectQueue.map((q) => (
                <div
                  key={q.id}
                  className="flex items-center justify-between gap-2 rounded-[5px] bg-[#f8f8f7] px-2 py-1 text-[#141413]"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 whitespace-nowrap rounded bg-black/[0.06] px-1 py-0.5 text-[9.5px] font-medium text-[#575652]">
                      {t(STAGE_META[q.stage]?.label || q.stage)}
                    </span>
                    <span className="truncate">
                      <RawText>{q.displayContent ? t(q.displayContent) : q.prompt}</RawText>
                    </span>
                  </div>
                  {canWriteProject && (
                    <button
                      type="button"
                      onClick={() => onRemoveQueuedItem(q.id)}
                      className="shrink-0 text-[#8e8d87] hover:text-[#141413]"
                      title="移除"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
          );
        })()}

        {/* QuoteBar */}
        {quotedContext && (
          <div className="rounded-[8px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[11.5px] text-[#3d3d3a]">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-1.5">
                <Quote className="mt-0.5 h-3 w-3 shrink-0 text-[#8e8d87]" />
                <span className="line-clamp-2">
                  <RawText>{quotedContext}</RawText>
                </span>
              </div>
              <button
                type="button"
                onClick={onClearQuote}
                className="shrink-0 rounded p-0.5 text-[#8e8d87] hover:text-[#141413]"
                title="清除引用"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
            {isCrossStageElementQuote && (
              <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-black/[0.06] pt-1 text-[10.5px] text-[#666560]">
                <span>来自「3 原型」· 当前阶段仅作只读参考</span>
                {onSwitchStage && (
                  <button
                    type="button"
                    onClick={() => onSwitchStage('prototype')}
                    className="shrink-0 whitespace-nowrap font-medium text-[#141413] underline underline-offset-2 hover:opacity-75"
                  >
                    切回 3 原型修改
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* @Context Picker Popover (anchored directly above composer container) */}
        {canWriteProject && atOpen && (
          <div
            ref={atPopoverRef}
            data-chat-at-popover="true"
            role="listbox"
            className="thin-scroll absolute bottom-full left-3 mb-2 z-40 max-h-[min(320px,calc(100dvh-205px-var(--od-safe-top,0px)-var(--od-safe-bottom,0px)))] w-84 max-w-[calc(100%-24px)] overflow-y-auto rounded-[11px] border border-black/[0.1] bg-white p-1.5 text-[12px] shadow-[0_12px_32px_rgba(20,20,19,0.12)]"
          >
            <div className="flex items-center justify-between px-2 py-1 text-[10.5px] font-medium text-[#8e8d87]">
              <span>引用上下文与设计资源</span>
              <span className="font-normal">
                {isEn ? `Scope: ${t(stageMeta.shortTitle)}` : `作用于 ${stageMeta.shortTitle}`}
              </span>
            </div>
            <div className="px-1.5 pb-1.5">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[#9b9991]" />
                <input
                  ref={atSearchInputRef}
                  type="text"
                  data-chat-at-search="true"
                  value={atSearch}
                  onChange={(e) => {
                    setAtSearch(e.target.value);
                    setAtActiveIndex(0);
                  }}
                  onKeyDown={(e) => {
                    handleAtPopoverKeyDown(e, 'search');
                  }}
                  placeholder="搜索页面、套装、字体、图标、数据集、技能..."
                  className="h-7 w-full rounded-[5px] border border-black/[0.1] bg-[#fafaf9] pr-6 pl-6.5 text-[11.5px] text-[#141413] outline-none placeholder:text-[#9b9991] focus:border-[#141413] focus:bg-white"
                />
                {atSearch && (
                  <button
                    type="button"
                    onClick={() => {
                      setAtSearch('');
                      setAtActiveIndex(0);
                    }}
                    aria-label="清空引用搜索"
                    className="absolute top-1/2 right-1.5 grid h-4 w-4 -translate-y-1/2 place-items-center rounded text-[#8e8d87] hover:text-[#141413]"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>
            </div>
            {(() => {
              const {
                allScreensLabel,
                showAllScreens,
                liveScreens,
                currentDsDocLabel,
                showCurrentDs,
                extraMatchedDs,
                showSketch,
                sketchLabel,
                matchedKits,
                matchedResources,
                flatOptions,
              } = atPopoverModel;

              if (flatOptions.length === 0) {
                return (
                  <div className="px-2 py-4 text-center text-[11.5px] text-[#8e8d87]">
                    未找到匹配的页面或设计资源
                  </div>
                );
              }

              let optionCursor = 0;
              const nextIdx = () => optionCursor++;
              const itemClass = (idx: number, extra = '') =>
                `${extra ? `${extra} ` : ''}flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-[#141413] ${
                  idx === safeAtActiveIndex
                    ? 'bg-[#f4f3ef] ring-1 ring-inset ring-black/[0.08]'
                    : 'hover:bg-[#f4f4f2]'
                }`;

              return (
                <>
                  {showAllScreens && (() => {
                    const idx = nextIdx();
                    return (
                      <button
                        type="button"
                        role="option"
                        aria-selected={idx === safeAtActiveIndex}
                        data-at-option-index={idx}
                        data-at-active={idx === safeAtActiveIndex ? 'true' : undefined}
                        onMouseEnter={() => setAtActiveIndex(idx)}
                        onClick={() =>
                          addContextRef({
                            kind: 'file',
                            label: allScreensLabel,
                            value: '*',
                          })
                        }
                        className={itemClass(idx, 'mb-0.5')}
                      >
                        <Layers className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                        <span className="truncate font-medium">{allScreensLabel}</span>
                        <span className="ml-auto shrink-0 whitespace-nowrap rounded bg-[#141413]/[0.07] px-1 py-0.5 text-[9.5px] font-medium text-[#3d3d3a]">
                          {stage === 'prototype' ? '全站上下文' : '只读参考'}
                        </span>
                      </button>
                    );
                  })()}
                  {liveScreens.map((scr) => {
                    const idx = nextIdx();
                    const roleBadge =
                      stage === 'prototype'
                        ? scr.filePath === activeFilePath
                          ? '当前可编辑'
                          : '可读写'
                        : '只读参考';
                    return (
                      <button
                        key={scr.id}
                        type="button"
                        role="option"
                        aria-selected={idx === safeAtActiveIndex}
                        data-at-option-index={idx}
                        data-at-active={idx === safeAtActiveIndex ? 'true' : undefined}
                        data-at-screen={scr.filePath}
                        onMouseEnter={() => setAtActiveIndex(idx)}
                        onClick={() =>
                          addContextRef({
                            kind: 'file',
                            label: scr.title ? `${scr.title} (${scr.filePath})` : scr.filePath,
                            value: scr.filePath,
                          })
                        }
                        className={itemClass(idx)}
                      >
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                        <span className="truncate font-medium text-[11.5px]">
                          <RawText>{scr.title || scr.filePath}</RawText>
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-[#8e8d87]">
                          <RawText>{scr.filePath}</RawText>
                        </span>
                        <span
                          className={`ml-auto shrink-0 whitespace-nowrap rounded px-1 py-0.5 text-[9.5px] ${
                            roleBadge === '只读参考'
                              ? 'bg-black/[0.04] text-[#8e8d87]'
                              : 'bg-[#141413]/[0.07] font-medium text-[#3d3d3a]'
                          }`}
                        >
                          {roleBadge}
                        </span>
                      </button>
                    );
                  })}
                  {showCurrentDs && (() => {
                    const idx = nextIdx();
                    return (
                      <button
                        type="button"
                        role="option"
                        aria-selected={idx === safeAtActiveIndex}
                        data-at-option-index={idx}
                        data-at-active={idx === safeAtActiveIndex ? 'true' : undefined}
                        data-at-ds={project.productGraph.designSystemSlug}
                        onMouseEnter={() => setAtActiveIndex(idx)}
                        onClick={() => {
                          addContextRef({
                            kind: 'design-system',
                            label: currentDsDocLabel,
                            value: project.productGraph.designSystemSlug,
                          });
                        }}
                        className={itemClass(idx)}
                      >
                        <SwatchBook className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                        <span className="truncate">当前设计规范 (DESIGN.md)</span>
                        <span className="ml-auto shrink-0 whitespace-nowrap rounded bg-black/[0.04] px-1 py-0.5 text-[9.5px] text-[#8e8d87]">
                          规范参考
                        </span>
                      </button>
                    );
                  })()}
                  {extraMatchedDs.map((ds) => {
                    const idx = nextIdx();
                    return (
                      <button
                        key={`ds-${ds.slug}`}
                        type="button"
                        role="option"
                        aria-selected={idx === safeAtActiveIndex}
                        data-at-option-index={idx}
                        data-at-active={idx === safeAtActiveIndex ? 'true' : undefined}
                        data-at-ds={ds.slug}
                        onMouseEnter={() => setAtActiveIndex(idx)}
                        onClick={() =>
                          addContextRef({
                            kind: 'design-system',
                            label: formatDesignSystemDocLabel(ds.slug, [ds], 'DESIGN.md', '/', locale),
                            value: ds.slug,
                          })
                        }
                        className={itemClass(idx)}
                      >
                        <SwatchBook className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                        <span className="truncate font-medium text-[11.5px]">
                          <RawText>{formatDesignSystemFullName(ds.slug, [ds], locale)}</RawText>
                        </span>
                        <span className="ml-auto shrink-0 whitespace-nowrap rounded bg-black/[0.04] px-1 py-0.5 text-[9.5px] text-[#8e8d87]">
                          设计规范
                        </span>
                      </button>
                    );
                  })}
                  {showSketch && (() => {
                    const idx = nextIdx();
                    return (
                      <button
                        type="button"
                        role="option"
                        aria-selected={idx === safeAtActiveIndex}
                        data-at-option-index={idx}
                        data-at-active={idx === safeAtActiveIndex ? 'true' : undefined}
                        data-at-sketch="true"
                        onMouseEnter={() => setAtActiveIndex(idx)}
                        onClick={() =>
                          addContextRef({
                            kind: 'sketch',
                            label: sketchLabel,
                            value: 'sketch.excalidraw.json',
                          })
                        }
                        className={itemClass(idx)}
                      >
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                        <span className="truncate">{sketchLabel}</span>
                        <span
                          className={`ml-auto shrink-0 whitespace-nowrap rounded px-1 py-0.5 text-[9.5px] ${
                            stage === 'sketch'
                              ? 'bg-[#141413]/[0.07] font-medium text-[#3d3d3a]'
                              : 'bg-black/[0.04] text-[#8e8d87]'
                          }`}
                        >
                          {stage === 'sketch' ? '当前可编辑' : '只读参考'}
                        </span>
                      </button>
                    );
                  })()}

                  {matchedKits.length > 0 && (
                    <div className="mt-1 border-t border-black/[0.06] pt-1">
                      <div className="px-2 py-0.5 text-[10px] font-medium text-[#8e8d87]">
                        品牌套装
                      </div>
                      {matchedKits.map((kit) => {
                        const idx = nextIdx();
                        return (
                          <button
                            key={kit.id}
                            type="button"
                            role="option"
                            aria-selected={idx === safeAtActiveIndex}
                            data-at-option-index={idx}
                            data-at-active={idx === safeAtActiveIndex ? 'true' : undefined}
                            data-at-brand-kit={kit.id}
                            onMouseEnter={() => setAtActiveIndex(idx)}
                            onClick={() =>
                              addContextRef({
                                kind: 'brand-kit',
                                label: kit.name,
                                value: kit.id,
                              })
                            }
                            className={itemClass(idx)}
                          >
                            <Layers className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                            <span className="truncate font-medium text-[11.5px]">
                              <RawText>{kit.name}</RawText>
                            </span>
                            {kit.officialLocked && (
                              <Lock className="h-2.5 w-2.5 shrink-0 text-[#68665f]" />
                            )}
                            <span className="ml-auto shrink-0 whitespace-nowrap rounded bg-[#141413]/[0.07] px-1 py-0.5 text-[9.5px] font-medium text-[#3d3d3a]">
                              品牌套装
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {matchedResources.length > 0 && (
                    <div className="mt-1 border-t border-black/[0.06] pt-1">
                      <div className="px-2 py-0.5 text-[10px] font-medium text-[#8e8d87]">
                        设计资源
                      </div>
                      {matchedResources.map((res) => {
                        const idx = nextIdx();
                        return (
                          <button
                            key={res.id}
                            type="button"
                            role="option"
                            aria-selected={idx === safeAtActiveIndex}
                            data-at-option-index={idx}
                            data-at-active={idx === safeAtActiveIndex ? 'true' : undefined}
                            data-at-resource={res.uri}
                            onMouseEnter={() => setAtActiveIndex(idx)}
                            onClick={() =>
                              addContextRef({
                                kind: 'resource',
                                label: res.name,
                                value: res.uri,
                                resourceKind: res.kind,
                              })
                            }
                            className={itemClass(idx)}
                          >
                            <Package className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1">
                                <span className="truncate font-medium text-[11.5px]">
                                  <RawText>{res.name}</RawText>
                                </span>
                                {res.officialLocked && (
                                  <Lock className="h-2.5 w-2.5 shrink-0 text-[#68665f]" />
                                )}
                              </div>
                              <div className="truncate font-mono text-[10px] text-[#8e8d87]">
                                <RawText>{res.uri}</RawText>
                              </div>
                            </div>
                            <span className="ml-auto shrink-0 whitespace-nowrap rounded bg-black/[0.05] px-1 py-0.5 text-[9.5px] text-[#575652]">
                              {getResourceKindLabel(res.kind, locale)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        )}

        {/* Compact unconfigured-model notice strip above composer (omitted when empty-chat card already shows it) */}
        {!isLiveModel && (hasAnyMessages || streaming.active) && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-[7px] border border-amber-300/70 bg-amber-50/55 px-2.5 py-1.5 text-[11px] text-[#57554e]">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
              <span className="truncate">未配置模型或本地 CLI</span>
            </span>
            {canManageVault ? (
              <button
                type="button"
                onClick={onOpenModelSettings}
                className="shrink-0 whitespace-nowrap font-medium text-[#181715] underline underline-offset-2 hover:opacity-75"
              >
                去配置
              </button>
            ) : (
              <span className="shrink-0 whitespace-nowrap text-[10.5px] text-[#8a8880]">联系管理员配置</span>
            )}
          </div>
        )}

        {/* Inline Model Switcher Popover (strictly user-configured models, zero phantom presets) */}
        {modelOpen && (
            <div
              data-hidesign-model-popover="true"
              className="thin-scroll absolute bottom-full left-3 mb-2 z-40 max-h-[min(280px,calc(100dvh-205px-var(--od-safe-top,0px)-var(--od-safe-bottom,0px)))] w-68 max-w-[calc(100%-24px)] overflow-y-auto rounded-[11px] border border-black/[0.1] bg-white p-1.5 text-[12px] shadow-[0_14px_36px_rgba(24,23,21,0.14)]"
            >
              <div className="px-2 py-1 text-[10.5px] font-medium text-[#8a8880]">
                {isEn ? 'Configured Models' : '已配置模型'}
              </div>
              {hasDistinctTaskRouting && (
                <div className="mx-1 mb-1 rounded-[5px] bg-[#faf9f6] px-2 py-1 text-[10.5px] leading-snug text-[#68665f]">
                  已开启按任务分配，问答 / 生成按角色调用
                </div>
              )}
              {configuredModels.length === 0 ? (
                <div className="px-2 py-2 text-[11.5px] text-[#8a8880]">
                  暂未添加模型
                </div>
              ) : (
                <div className="space-y-0.5">
                  {configuredModels.map((m) => {
                    const active = m.id === resolvedActiveId;
                    const isFast = !active && fastModelId === m.id;
                    const isFlagship = !active && flagshipModelId === m.id;
                    const roleSuffix = active
                      ? ` · ${tx('默认', 'Default')}`
                      : isFast && isFlagship
                        ? ` · ${tx('问答·生成', 'Q&A · Build')}`
                        : isFast
                          ? ` · ${tx('问答', 'Q&A')}`
                          : isFlagship
                            ? ` · ${tx('生成', 'Build')}`
                            : '';
                    const baseLabel =
                      isLocalCliProvider(m.provider) && m.model === LOCAL_CLI_DEFAULT_MODEL
                        ? tx('CLI 默认', 'CLI Default')
                        : formatModelDisplayLabel(m.provider, m.model, locale);
                    const gatewaySuffix = formatSavedModelGatewaySuffix(
                      m,
                      configuredModels,
                      locale
                    );
                    const itemLabel = `${baseLabel}${gatewaySuffix}`;
                    const fullOptionTitle = formatSavedModelOptionLabel(
                      m,
                      configuredModels,
                      locale
                    );
                    return (
                      <button
                        key={m.id}
                        type="button"
                        disabled={!canManageVault && !active}
                        title={fullOptionTitle}
                        onClick={() => {
                          setModelOpen(false);
                          if (!active && canManageVault) {
                            onSelectSavedModel(m.id);
                          }
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-1.5 text-left transition disabled:cursor-default disabled:opacity-55 ${
                          active
                            ? 'bg-[#181715] font-medium text-white'
                            : 'text-[#181715] hover:bg-[#f4f3ef]'
                        }`}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          <RawText>{itemLabel}</RawText>
                        </span>
                        <span className="shrink-0 font-mono text-[10px] opacity-70">
                          {`${formatProviderBadgeLabel(m.provider, locale)}${roleSuffix}`}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              {!canManageVault && configuredModels.length > 0 && (
                <div className="mt-1 px-2 text-[10.5px] text-[#8a8880]">
                  仅所有者或管理员可切换工作区模型
                </div>
              )}
              <div className="mt-1 border-t border-black/[0.06] pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setModelOpen(false);
                    onOpenModelSettings();
                  }}
                  className="w-full rounded-[5px] px-2 py-1.5 text-left text-[11.5px] text-[#57554e] hover:bg-[#f4f3ef] hover:text-[#181715]"
                >
                  {canManageVault
                    ? hasDistinctTaskRouting
                      ? '管理模型与任务分配...'
                      : '管理或添加模型...'
                    : '查看模型配置...'}
                </button>
              </div>
            </div>
        )}

        <form
          onSubmit={handleSubmit}
          className="rounded-[8px] border border-black/[0.11] bg-white p-2.5 transition focus-within:border-black/[0.28]"
        >
          {/* Clickable Stage Scope Switcher inside Composer (synced with Right Stepper & mobile-accessible) */}
          <div
            data-hidesign-chat-stage-switcher="true"
            className="mb-1.5 flex items-center justify-between gap-2 border-b border-black/[0.05] pb-1.5 text-[10.5px] text-[#8e8d87]"
          >
            <div className="inline-flex min-w-0 items-center gap-1">
              <div className="inline-flex min-w-0 items-center gap-0.5 rounded-[6px] bg-[#f4f4f2] p-[2px]">
                {(['idea', 'sketch', 'prototype'] as const).map((tabId) => {
                  const meta = STAGE_META[tabId];
                  const active = stage === tabId;
                  const status = workflow.stageStatus[tabId];
                  const isStale = status === 'stale';
                  return (
                    <button
                      key={tabId}
                      type="button"
                      onClick={() => onSwitchStage?.(tabId)}
                      title={
                        isStale
                          ? isEn
                            ? `Switch to "${t(meta.shortTitle)}" (upstream changes pending sync · view only)`
                            : `切至「${meta.shortTitle}」（有上游待同步变更 · 仅切换视图）`
                          : isEn
                            ? `Switch to "${t(meta.shortTitle)}"`
                            : `切至「${meta.shortTitle}」`
                      }
                      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] px-2 py-0.5 text-[10.5px] transition ${
                        active
                          ? 'bg-[#141413] font-medium text-white'
                          : 'text-[#666560] hover:bg-black/[0.05] hover:text-[#141413]'
                      }`}
                    >
                      <span>{t(meta.shortTitle)}</span>
                      {isStale && (
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            active ? 'bg-amber-300' : 'bg-amber-500'
                          }`}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
              <InfoTip
                size="xs"
                side="top"
                label="当前阶段作用域说明"
                content={stageMeta.aiBoundaryHint}
              />
            </div>
            {stage === 'prototype' && hasPrototypeFiles && (
              <span
                className="max-w-[120px] truncate rounded bg-[#f4f4f2] px-1.5 py-0.5 font-mono text-[10px] text-[#575652]"
                data-i18n-raw="true"
                title={isEn ? `Active screen: ${activeFilePath}` : `当前编辑页面：${activeFilePath}`}
              >
                <RawText>{activeFilePath}</RawText>
              </span>
            )}
          </div>

          {imageError && (
            <div className="mb-2 flex items-center justify-between rounded-[6px] border border-red-200 bg-red-50 px-2 py-1 text-[11px] text-red-700">
              <span>{t(imageError)}</span>
              <button
                type="button"
                onClick={() => setImageError(null)}
                className="text-red-500 hover:text-red-800"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          {(attachments.length > 0 || contextRefs.length > 0) && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              {attachments.map((att) => (
                <div
                  key={att.id}
                  className="inline-flex items-center gap-1.5 rounded-[6px] border border-black/[0.08] bg-[#f8f8f7] p-[2px] pr-1.5 text-[11px] text-[#141413]"
                >
                  <img
                    src={att.dataUrl}
                    alt={att.name}
                    className="h-5 w-5 rounded-[3px] object-cover"
                  />
                  <span className="max-w-[90px] truncate">
                    <RawText>{att.name}</RawText>
                  </span>
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                    className="text-[#8e8d87] hover:text-[#141413]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {contextRefs.map((ref) => (
                <span
                  key={ref.id}
                  data-chat-context-chip={`${ref.kind}:${ref.value}`}
                  className="inline-flex items-center gap-1 rounded-[5px] bg-[#f1f1ef] px-1.5 py-0.5 font-mono text-[10.5px] text-[#141413]"
                >
                  @
                  {ref.kind === 'design-system' ? (
                    <RawText>
                      {formatDesignSystemDocLabel(ref.value, designSystems, 'DESIGN.md', '/', locale)}
                    </RawText>
                  ) : ref.kind === 'brand-kit' || ref.kind === 'resource' ? (
                    <RawText>{ref.label}</RawText>
                  ) : (
                    <RawText>{t(ref.label)}</RawText>
                  )}
                  <button
                    type="button"
                    onClick={() => setContextRefs((prev) => prev.filter((c) => c.id !== ref.id))}
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {!canWriteProject && (
            <div
              data-chat-readonly-notice="true"
              className="mb-1.5 rounded-[6px] bg-[#faf9f6] px-2 py-1 text-[11px] text-[#68665f]"
            >
              当前为只读权限（查看者），可切换阶段浏览产物并在原型画布添加评审批注。
            </div>
          )}

          <textarea
            ref={composerTextareaRef}
            rows={2}
            disabled={!canWriteProject}
            value={input}
            onChange={(e) => {
              const val = e.target.value;
              const token = detectInlineAtToken(val, e.target.selectionStart);
              setInput(val);
              if (token) {
                inlineAtTriggeredRef.current = true;
                inlineAtRangeRef.current = { start: token.start, end: token.end };
                setModelOpen(false);
                setAtSearch(token.query);
                setAtActiveIndex(0);
                setAtOpen(true);
              } else if (inlineAtTriggeredRef.current) {
                closeAtPopover();
              }
            }}
            onClick={(e) => {
              if (!inlineAtTriggeredRef.current) return;
              const ta = e.currentTarget;
              const token = detectInlineAtToken(ta.value, ta.selectionStart);
              if (token) {
                inlineAtRangeRef.current = { start: token.start, end: token.end };
                setAtSearch(token.query);
              } else {
                closeAtPopover();
              }
            }}
            onKeyUp={(e) => {
              if (!inlineAtTriggeredRef.current) return;
              if (
                e.key === 'ArrowLeft' ||
                e.key === 'ArrowRight' ||
                e.key === 'Home' ||
                e.key === 'End'
              ) {
                const ta = e.currentTarget;
                const token = detectInlineAtToken(ta.value, ta.selectionStart);
                if (token) {
                  inlineAtRangeRef.current = { start: token.start, end: token.end };
                  setAtSearch(token.query);
                } else {
                  closeAtPopover();
                }
              }
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (handleAtPopoverKeyDown(e, 'textarea')) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={
              !canWriteProject
                ? tx('只读角色不可向 AI 发送修改指令', 'Read-only viewers cannot send edit prompts to AI')
                : streaming.active || globalStreamingActive
                  ? isEn
                    ? `Running — type your next prompt (queued under "${t(stageMeta.shortTitle)}")...`
                    : `处理中，可继续输入下一条（按「${stageMeta.shortTitle}」排队）...`
                  : stage === 'idea'
                    ? tx(
                        '补充或调整简报、方向、功能或新建视觉规范...',
                        'Refine brief, directions, features, or create a visual design system...'
                      )
                    : stage === 'sketch'
                      ? tx(
                          '调整线框结构、增删模块或流程...',
                          'Adjust wireframe layout, add/remove modules, or refine flows...'
                        )
                      : tx(
                          '描述页面改动、粘贴截图或用 @ 引用文件...',
                          'Describe screen edits, paste screenshots, or @mention files...'
                        )
            }
            className="w-full resize-none bg-transparent px-0.5 text-[13px] leading-relaxed text-[#141413] placeholder:text-[#a2a19b] outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            disabled={!canWriteProject}
            className="hidden"
            onChange={(e) => {
              if (!canWriteProject) return;
              if (e.target.files) addImageFiles(e.target.files);
              e.target.value = '';
            }}
          />

          <div className="mt-2 flex items-center justify-between gap-1 pt-0.5">
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                disabled={!canWriteProject}
                onClick={() => fileInputRef.current?.click()}
                className="grid h-6 w-6 place-items-center rounded-[5px] text-[#666560] transition hover:bg-black/[0.05] hover:text-[#141413] disabled:cursor-not-allowed disabled:opacity-40"
                title={canWriteProject ? '上传参考图' : '只读角色不可上传修改'}
              >
                <ImagePlus className="h-3.5 w-3.5" />
              </button>
              <button
                ref={atTriggerRef}
                type="button"
                data-hidesign-chat-at-trigger="true"
                disabled={!canWriteProject}
                onClick={() => {
                  setModelOpen(false);
                  inlineAtTriggeredRef.current = false;
                  inlineAtRangeRef.current = null;
                  setAtActiveIndex(0);
                  setAtOpen((v) => {
                    if (v) setAtSearch('');
                    return !v;
                  });
                }}
                className={`grid h-6 w-6 place-items-center rounded-[5px] transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  atOpen
                    ? 'bg-[#141413] text-white'
                    : 'text-[#666560] hover:bg-black/[0.05] hover:text-[#141413]'
                }`}
                title={canWriteProject ? '引用页面、套装或设计资源 (@)' : '只读角色不可引用修改'}
              >
                <AtSign className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                data-hidesign-chat-model-trigger="true"
                onClick={() => {
                  if (!isLiveModel) {
                    onOpenModelSettings();
                    return;
                  }
                  closeAtPopover();
                  setModelOpen((v) => !v);
                }}
                className="inline-flex h-6 min-w-0 items-center gap-1 rounded-[5px] px-1.5 text-[11px] text-[#666560] hover:bg-black/[0.05] hover:text-[#141413]"
                title={
                  isLiveModel
                    ? `当前模型：${activeComposerModelTooltip}`
                    : '尚未配置模型或本地 CLI，点击查看'
                }
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${isLiveModel ? 'bg-[#15803d]' : 'bg-amber-500'}`}
                />
                <span
                  className={`truncate ${
                    hasDistinctTaskRouting ? 'max-w-[96px] sm:max-w-[132px]' : 'max-w-[140px]'
                  }`}
                >
                  {isLiveModel ? (
                    <RawText>{activeComposerModelLabel}</RawText>
                  ) : (
                    tx('未配置模型', 'No Model Configured')
                  )}
                </span>
                {hasDistinctTaskRouting && (
                  <span className="shrink-0 rounded bg-black/[0.06] px-1 py-0.2 text-[9.5px] font-medium text-[#57554e]">
                    按任务
                  </span>
                )}
              </button>
            </div>

            {canWriteProject &&
            streaming.active &&
            !input.trim() &&
            attachments.length === 0 &&
            contextRefs.length === 0 ? (
              <button
                type="button"
                data-hidesign-stop-streaming="true"
                onClick={onStopStreaming}
                className="grid h-7 w-7 shrink-0 place-items-center rounded-[6px] bg-[#141413] text-white transition hover:bg-[#2b2b28]"
                title="停止"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
              </button>
            ) : (
              <button
                type="submit"
                disabled={
                  !canWriteProject ||
                  (!input.trim() && attachments.length === 0 && contextRefs.length === 0)
                }
                className="od-send-btn grid h-7 w-7 shrink-0 place-items-center rounded-[6px]"
                title={!canWriteProject ? '只读角色不可发送' : streaming.active ? '加入队列' : '发送'}
              >
                <ArrowUp className="h-3.5 w-3.5 stroke-[2.2]" />
              </button>
            )}
          </div>
        </form>
      </div>
    </section>
  );
});
ProjectChatPane.displayName = 'ProjectChatPane';
