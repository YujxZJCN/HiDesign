'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Archive,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileJson,
  FileText,
  Globe,
  KeyRound,
  Layers,
  Loader2,
  Lock,
  MessageSquareWarning,
  Printer,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
  User,
  Wand2,
  X,
} from 'lucide-react';
import {
  buildW3cDtcgTokensJson,
  computeProjectResourceClosure,
  detectLicenseGuardWarnings,
  formatCollaboratorDisplayName,
  formatCommentElementLabel,
  formatModelDisplayLabel,
  formatProviderBadgeLabel,
  formatSavedModelGatewaySuffix,
  formatSavedModelOptionLabel,
  formatSavedModelSummaryLabel,
  getAiProviderLabel,
  getAiProviderShortTag,
  isLocalCliProvider,
  isPrototypeDesignSystemOverridden,
  lintProjectAntiSlop,
  lintPrototypeAntiSlop,
  LOCAL_CLI_DEFAULT_MODEL,
  localizeSystemVersionLabel,
  normalizeProjectScreens,
  resolveEntryScreenFilePath,
  STAGE_META,
  type AiProviderId,
  type AntiSlopFinding,
  type AuthCapabilities,
  type AuthMode,
  type AuthUser,
  type ByokConnectivityTestResult,
  type ByokProviderConfig,
  type ByokVaultStatus,
  type CritiqueItemRecord,
  type DesignSystemCatalogItem,
  type LocalCliProviderId,
  type LocalRuntimesResponse,
  type PersonalAccessTokenSummary,
  type ProjectAntiSlopFinding,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceRecord,
  type ProjectRecord,
  type SavedModelProfile,
  type ScreenSpec,
  type UsageSummaryRecord,
  type WorkspaceSummary,
} from '@hidesign/shared';
import { buildReactTailwindComponent, buildStandaloneInlinedHtml } from '../lib/exporters';
import {
  buildInteractiveNextJsScreen,
  buildInteractiveVue3Sfc,
} from '../lib/interactiveCodeExporter';
import { buildStructuredPrdMarkdown } from '../lib/productSpecExporter';
import { copyTextToClipboard } from '../lib/clipboard';
import {
  formatDesignSystemCompactLabel,
  formatDesignSystemDocLabel,
} from '../lib/designSystemDisplay';
import {
  AccountWorkspacePanel,
  type WorkspaceStateSyncPayload,
} from './od/AccountWorkspacePanel';
import { CommentBodyWithMentions } from './od/MentionTextarea';
import { InfoTip } from './od/InfoTip';
import { HiDesignMark } from './od/HiDesignMark';
import { StudioSelect } from './od/StudioSelect';
import { LanguageSwitcher } from './od/LanguageSwitcher';
import { ThemeSwitcher } from './od/ThemeSwitcher';
import { RawText, useI18n } from '../lib/i18n';

function normalizeUiBaseUrl(baseUrl?: string): string {
  return (baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

function formatLocalCliAuthDetail(detail: string | undefined, isEn: boolean, t: (s: string) => string): string {
  const trimmed = (detail || '').trim();
  if (!trimmed) return isEn ? 'Local auth ready' : '本地授权就绪';
  if (!isEn) {
    if (/^logged in using chatgpt$/i.test(trimmed)) return '已通过 ChatGPT 账号登录';
    if (/^logged in using api key$/i.test(trimmed)) return '已通过 API Key 登录';
  }
  return t(trimmed);
}

function extractUiEndpointHost(baseUrl?: string): string | null {
  const trimmed = (baseUrl || '').trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).host || null;
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').split('/')[0] || null;
  }
}

function inferUiVisionCapable(
  provider: AiProviderId,
  modelId: string,
  explicitOverride: boolean | undefined,
  editingProfile?: SavedModelProfile
): boolean {
  if (typeof explicitOverride === 'boolean') return explicitOverride;
  if (isLocalCliProvider(provider)) return true;
  const trimmed = (modelId || '').trim();
  if (
    editingProfile &&
    editingProfile.provider === provider &&
    (!trimmed || trimmed === editingProfile.model.trim()) &&
    typeof editingProfile.visionSupported === 'boolean'
  ) {
    return editingProfile.visionSupported;
  }
  const m = (trimmed || editingProfile?.model || '').toLowerCase();
  if (
    /(?:^|\/)(deepseek-(chat|reasoner|coder|r1|v3)|o1-mini|gpt-3\.5|text-|qwen-2\.5-coder)(?:$|:|-preview|-0\d)/i.test(
      m
    )
  ) {
    return false;
  }
  if (
    provider === 'anthropic' ||
    provider === 'google' ||
    /claude|gemini|flash|gpt-(?:4o|4\.\d+|[5-9](?:\.\d+)?)|o3|o4|vision|vl|pixtral|glm-4\.?\d*v|doubao|kimi/i.test(
      m
    )
  ) {
    return true;
  }
  return provider !== 'deepseek';
}

function getDialogFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = container.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  );
  return Array.from(nodes).filter((el) => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.closest('[inert], [aria-hidden="true"]')) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0 || el === document.activeElement;
  });
}

export type VaultMutationOutcome = void | boolean | { ok: boolean; error?: string };

export type ModelEditorInitialTarget =
  | { mode: 'add' }
  | { mode: 'edit'; modelId: string }
  | null;

type ActiveEditorModalState =
  | { mode: 'add' }
  | { mode: 'edit'; profileId: string };

export const ModelSettingsModal: React.FC<{
  open: boolean;
  config: ByokProviderConfig;
  vaultStatus: ByokVaultStatus;
  usage: UsageSummaryRecord | null;
  localRuntimes?: LocalRuntimesResponse | null;
  onUsageChange?: (usage: UsageSummaryRecord) => void;
  canManageVault?: boolean;
  userRoleLabel?: string;
  initialEditorTarget?: ModelEditorInitialTarget;
  onSaveVault: (
    cfg: ByokProviderConfig,
    opts?: { editingModelId?: string; setAsDefault?: boolean }
  ) => Promise<void>;
  onSelectSavedModel?: (modelId: string) => Promise<VaultMutationOutcome>;
  onDeleteSavedModel?: (modelId: string) => Promise<VaultMutationOutcome>;
  onUpdateModelRouting?: (patch: {
    fastModelId?: string | null;
    flagshipModelId?: string | null;
    autoFailoverEnabled?: boolean;
  }) => Promise<VaultMutationOutcome>;
  onClearVault: () => Promise<VaultMutationOutcome>;
  onRequireAuth?: () => void;
  onClose: () => void;
}> = ({
  open,
  config,
  vaultStatus,
  usage,
  localRuntimes: initialLocalRuntimes,
  onUsageChange,
  canManageVault = true,
  userRoleLabel,
  initialEditorTarget = null,
  onSaveVault,
  onSelectSavedModel,
  onDeleteSavedModel,
  onUpdateModelRouting,
  onClearVault,
  onRequireAuth,
  onClose,
}) => {
  const { locale, isEn, t, tx, localizeNode } = useI18n();

  const savedModels: SavedModelProfile[] = useMemo(
    () => vaultStatus.savedModels || [],
    [vaultStatus.savedModels]
  );

  const effectiveSavedModels: SavedModelProfile[] = useMemo(() => {
    if (savedModels.length > 0) return savedModels;
    if (vaultStatus.configured && vaultStatus.provider && vaultStatus.model) {
      const trimmedModel = vaultStatus.model.trim();
      return [
        {
          id: vaultStatus.activeModelId || `${vaultStatus.provider}::${trimmedModel}`,
          provider: vaultStatus.provider,
          model: trimmedModel,
          baseUrl: vaultStatus.baseUrl,
          keyPreview: vaultStatus.keyPreview || '',
          visionOverride: vaultStatus.visionOverride,
          visionSupported: vaultStatus.visionSupported,
          updatedAt: vaultStatus.updatedAt || '',
        },
      ];
    }
    return [];
  }, [savedModels, vaultStatus]);

  const resolvedActiveModelId = useMemo(() => {
    if (vaultStatus.activeModelId) return vaultStatus.activeModelId;
    if (vaultStatus.configured && vaultStatus.provider && vaultStatus.model) {
      const exact = effectiveSavedModels.find(
        (m) =>
          m.provider === vaultStatus.provider &&
          m.model.trim() === vaultStatus.model!.trim() &&
          (isLocalCliProvider(m.provider) ||
            normalizeUiBaseUrl(m.baseUrl) === normalizeUiBaseUrl(vaultStatus.baseUrl))
      );
      return exact?.id || `${vaultStatus.provider}::${vaultStatus.model.trim()}`;
    }
    return effectiveSavedModels[0]?.id || '';
  }, [vaultStatus, effectiveSavedModels]);

  const buildOnboardingDraft = (): { tab: 'cloud' | 'local'; nextDraft: ByokProviderConfig } => {
    const effectiveProvider = config.provider || vaultStatus.provider || 'openrouter';
    const isLocal = isLocalCliProvider(effectiveProvider);
    return {
      tab: isLocal ? 'local' : 'cloud',
      nextDraft: {
        provider: effectiveProvider,
        model: isLocal
          ? config.model?.trim() || LOCAL_CLI_DEFAULT_MODEL
          : config.model?.trim() || '',
        baseUrl: isLocal ? '' : config.baseUrl ?? '',
        apiKey: isLocal ? '' : config.apiKey || '',
        visionSupported: config.visionSupported,
      },
    };
  };

  const buildAddModalDraft = (): { tab: 'cloud' | 'local'; nextDraft: ByokProviderConfig } => {
    const activeProfile =
      effectiveSavedModels.find((m) => m.id === resolvedActiveModelId) || effectiveSavedModels[0];
    const cloudProfiles = effectiveSavedModels.filter((m) => !isLocalCliProvider(m.provider));
    const preferredCloud =
      (activeProfile && !isLocalCliProvider(activeProfile.provider) ? activeProfile : undefined) ||
      cloudProfiles[0];
    if (preferredCloud) {
      return {
        tab: 'cloud',
        nextDraft: {
          provider: preferredCloud.provider,
          model: '',
          baseUrl: preferredCloud.baseUrl || '',
          apiKey: '',
          visionSupported: undefined,
        },
      };
    }
    const localProvider: LocalCliProviderId =
      activeProfile && isLocalCliProvider(activeProfile.provider)
        ? activeProfile.provider
        : 'local-codex';
    return {
      tab: 'local',
      nextDraft: {
        provider: localProvider,
        model: LOCAL_CLI_DEFAULT_MODEL,
        baseUrl: '',
        apiKey: '',
        visionSupported: undefined,
      },
    };
  };

  const buildEditModalDraft = (
    profile: SavedModelProfile,
    overrideCfg?: ByokProviderConfig
  ): { tab: 'cloud' | 'local'; nextDraft: ByokProviderConfig } => {
    const isLocal = isLocalCliProvider(profile.provider);
    const matchesOverride = Boolean(
      overrideCfg &&
        overrideCfg.provider === profile.provider &&
        overrideCfg.model.trim() === profile.model.trim() &&
        (isLocal || normalizeUiBaseUrl(overrideCfg.baseUrl) === normalizeUiBaseUrl(profile.baseUrl))
    );
    return {
      tab: isLocal ? 'local' : 'cloud',
      nextDraft: {
        provider: profile.provider,
        model: profile.model,
        baseUrl: isLocal ? '' : profile.baseUrl || '',
        apiKey: isLocal ? '' : matchesOverride ? overrideCfg?.apiKey || '' : '',
        visionSupported:
          matchesOverride && typeof overrideCfg?.visionSupported === 'boolean'
            ? overrideCfg.visionSupported
            : profile.visionOverride,
      },
    };
  };

  const computeInitialEditorSetup = (): {
    modal: ActiveEditorModalState | null;
    tab: 'cloud' | 'local';
    draft: ByokProviderConfig;
    setAsDefault: boolean;
  } => {
    if (initialEditorTarget?.mode === 'edit' && effectiveSavedModels.length > 0) {
      const targetProfile =
        effectiveSavedModels.find((m) => m.id === initialEditorTarget.modelId) ||
        effectiveSavedModels[0];
      const { tab, nextDraft } = buildEditModalDraft(targetProfile, config);
      return {
        modal: { mode: 'edit', profileId: targetProfile.id },
        tab,
        draft: nextDraft,
        setAsDefault: targetProfile.id === resolvedActiveModelId,
      };
    }
    if (initialEditorTarget?.mode === 'add' && effectiveSavedModels.length > 0) {
      const hasExplicitConfigDraft = Boolean(
        config.model.trim() ||
          config.apiKey.trim() ||
          (config.provider &&
            config.provider !== (vaultStatus.provider || effectiveSavedModels[0]?.provider))
      );
      if (hasExplicitConfigDraft) {
        const isLoc = isLocalCliProvider(config.provider);
        return {
          modal: { mode: 'add' },
          tab: isLoc ? 'local' : 'cloud',
          draft: {
            provider: config.provider,
            model: isLoc ? config.model.trim() || LOCAL_CLI_DEFAULT_MODEL : config.model.trim(),
            baseUrl: isLoc ? '' : config.baseUrl || '',
            apiKey: isLoc ? '' : config.apiKey || '',
            visionSupported: config.visionSupported,
          },
          setAsDefault: true,
        };
      }
      const { tab, nextDraft } = buildAddModalDraft();
      return {
        modal: { mode: 'add' },
        tab,
        draft: nextDraft,
        setAsDefault: true,
      };
    }
    const { tab, nextDraft } = buildOnboardingDraft();
    return {
      modal: null,
      tab,
      draft: nextDraft,
      setAsDefault: true,
    };
  };

  const initialSetup = computeInitialEditorSetup();
  const [editorModal, setEditorModal] = useState<ActiveEditorModalState | null>(initialSetup.modal);
  const [draft, setDraft] = useState<ByokProviderConfig>(initialSetup.draft);
  const [authTab, setAuthTab] = useState<'cloud' | 'local'>(initialSetup.tab);
  const [editorSetAsDefault, setEditorSetAsDefault] = useState<boolean>(initialSetup.setAsDefault);
  const [liveUsage, setLiveUsage] = useState<UsageSummaryRecord | null>(usage);
  const onUsageChangeRef = useRef(onUsageChange);
  onUsageChangeRef.current = onUsageChange;
  const onRequireAuthRef = useRef(onRequireAuth);
  onRequireAuthRef.current = onRequireAuth;
  const usageFetchAbortRef = useRef<AbortController | null>(null);
  const usageSeqRef = useRef(0);
  const modelInputRef = useRef<HTMLInputElement | null>(null);
  const wasOpenRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveHint, setSaveHint] = useState<string | null>(null);
  const [hubError, setHubError] = useState<string | null>(null);
  const [optimisticActiveId, setOptimisticActiveId] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [testResult, setTestResult] = useState<ByokConnectivityTestResult | null>(null);
  const [localRuntimes, setLocalRuntimes] = useState<LocalRuntimesResponse | null>(
    initialLocalRuntimes ?? null
  );
  const [detectingLocal, setDetectingLocal] = useState(false);
  const testAbortRef = useRef<AbortController | null>(null);
  const testSeqRef = useRef(0);
  const hubMutationSeqRef = useRef(0);
  const editorModalRef = useRef<ActiveEditorModalState | null>(editorModal);
  editorModalRef.current = editorModal;
  const savingRef = useRef(false);
  savingRef.current = saving;
  const hubDialogRef = useRef<HTMLDivElement | null>(null);
  const editorDialogRef = useRef<HTMLDivElement | null>(null);
  const editorReturnFocusIdRef = useRef<string | null>(null);
  const hubBackdropDirectPressRef = useRef(true);
  const editorBackdropDirectPressRef = useRef(true);

  const dismissOpenInfoTips = () => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('hidesign-infotip-open', { detail: '__model_dialog_transition__' })
    );
  };

  const focusModelInputSoon = () => {
    if (typeof window === 'undefined') return;
    window.requestAnimationFrame(() => {
      const input = modelInputRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      try {
        const len = input.value.length;
        input.setSelectionRange(len, len);
      } catch {
        // non-selectable input state
      }
    });
  };

  const cancelPendingTest = () => {
    testSeqRef.current += 1;
    if (testAbortRef.current) {
      testAbortRef.current.abort();
      testAbortRef.current = null;
    }
    setTesting(false);
  };

  const clearFeedback = (opts?: { keepOkTest?: boolean }) => {
    cancelPendingTest();
    setSaveError(null);
    setSaveHint(null);
    setTestResult((prev) => (opts?.keepOkTest && prev?.ok ? prev : null));
  };

  const closeEditorModal = (opts?: { restoreFocus?: boolean }) => {
    const returnTargetId = editorReturnFocusIdRef.current;
    editorReturnFocusIdRef.current = null;
    dismissOpenInfoTips();
    cancelPendingTest();
    setSaveError(null);
    setSaveHint(null);
    setTestResult(null);
    setEditorModal(null);
    if (opts?.restoreFocus !== false && typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        const hubEl = hubDialogRef.current;
        if (!wasOpenRef.current || !hubEl) return;
        let targetBtn: HTMLElement | null = null;
        if (returnTargetId && returnTargetId !== '__add__') {
          const editBtns = hubEl.querySelectorAll<HTMLElement>('[data-edit-saved-model]');
          for (const btn of editBtns) {
            if (btn.getAttribute('data-edit-saved-model') === returnTargetId) {
              targetBtn = btn;
              break;
            }
          }
        }
        if (!targetBtn) {
          targetBtn = hubEl.querySelector<HTMLElement>('[data-open-add-model="true"]');
        }
        (hubEl as HTMLDivElement & { inert?: boolean }).inert = false;
        targetBtn?.focus({ preventScroll: true });
      });
    }
  };

  const fetchLocalRuntimes = async (forceRefresh = false, signal?: AbortSignal) => {
    setDetectingLocal(true);
    try {
      const res = await fetch(
        forceRefresh ? '/api/settings/local-runtimes?refresh=1' : '/api/settings/local-runtimes',
        { cache: 'no-store', signal }
      );
      if (res.status === 401) {
        onRequireAuth?.();
        return;
      }
      if (res.ok) {
        const json = (await res.json()) as LocalRuntimesResponse;
        setLocalRuntimes(json);
      }
    } catch {
      // ignore aborted or transient detection failures
    } finally {
      if (!signal?.aborted) {
        setDetectingLocal(false);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      dismissOpenInfoTips();
      cancelPendingTest();
      setEditorModal(null);
      setOptimisticActiveId(null);
      setHubError(null);
      setConfirmClear(false);
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      const setup = computeInitialEditorSetup();
      setEditorModal(setup.modal);
      setAuthTab(setup.tab);
      setDraft(setup.draft);
      setEditorSetAsDefault(setup.setAsDefault);
      cancelPendingTest();
      setConfirmClear(false);
      setHubError(null);
      setOptimisticActiveId(null);
      setSaveError(null);
      setSaveHint(null);
      setTestResult(null);
      if (setup.modal !== null) {
        focusModelInputSoon();
      }
    }
  }, [open]);

  // Keep editor modal & optimistic state consistent if vault models change while open
  useEffect(() => {
    if (!open) return;
    if (optimisticActiveId && optimisticActiveId === resolvedActiveModelId) {
      setOptimisticActiveId(null);
    }
    if (effectiveSavedModels.length === 0 && editorModal !== null) {
      const wasAdding = editorModal.mode === 'add';
      editorReturnFocusIdRef.current = null;
      dismissOpenInfoTips();
      setEditorModal(null);
      if (wasAdding) {
        cancelPendingTest();
      } else {
        const { tab, nextDraft } = buildOnboardingDraft();
        setAuthTab(tab);
        setDraft(nextDraft);
        clearFeedback();
      }
    } else if (
      editorModal?.mode === 'edit' &&
      !saving &&
      !effectiveSavedModels.some((m) => m.id === editorModal.profileId)
    ) {
      closeEditorModal({ restoreFocus: true });
      setHubError('该模型已被修改或移除，请重新打开后再试');
    }
  }, [open, effectiveSavedModels, resolvedActiveModelId, optimisticActiveId, editorModal, saving]);

  useEffect(() => {
    return () => {
      testSeqRef.current += 1;
      if (testAbortRef.current) {
        testAbortRef.current.abort();
        testAbortRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setLiveUsage(usage);
  }, [usage]);

  useEffect(() => {
    if (!open) return;
    usageFetchAbortRef.current?.abort();
    const controller = new AbortController();
    usageFetchAbortRef.current = controller;
    const seq = ++usageSeqRef.current;
    fetch('/api/auth/me', { cache: 'no-store', signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { user?: unknown; authRequired?: boolean; usage?: UsageSummaryRecord } | null) => {
        if (controller.signal.aborted || seq !== usageSeqRef.current || !j) return;
        if (j.authRequired && !j.user) {
          setLiveUsage(null);
          onRequireAuthRef.current?.();
          return;
        }
        if (j.usage) {
          setLiveUsage(j.usage);
          onUsageChangeRef.current?.(j.usage);
        }
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
      if (usageFetchAbortRef.current === controller) {
        usageFetchAbortRef.current = null;
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open || !canManageVault) return;
    const controller = new AbortController();
    void fetchLocalRuntimes(false, controller.signal);
    return () => controller.abort();
  }, [open, canManageVault]);

  const childDialogActive = Boolean(
    open && canManageVault && effectiveSavedModels.length > 0 && editorModal !== null
  );

  useEffect(() => {
    const hubEl = hubDialogRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (!hubEl) return;
    hubEl.inert = childDialogActive;
    return () => {
      hubEl.inert = false;
    };
  }, [childDialogActive]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        typeof document !== 'undefined' &&
        document.querySelector('[data-hidesign-auth-mode], [data-hidesign-cmd-palette="true"]')
      ) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
        if (savingRef.current) return;
        if (editorModalRef.current !== null) {
          closeEditorModal({ restoreFocus: true });
          return;
        }
        onClose();
        return;
      }
      if (e.key === 'Tab') {
        const activeContainer =
          editorModalRef.current !== null && editorDialogRef.current
            ? editorDialogRef.current
            : hubDialogRef.current;
        if (!activeContainer) return;
        const focusables = getDialogFocusableElements(activeContainer);
        if (focusables.length === 0) {
          e.preventDefault();
          activeContainer.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const activeEl = document.activeElement as HTMLElement | null;
        const inside = Boolean(activeEl && activeContainer.contains(activeEl));
        if (e.shiftKey) {
          if (!inside || activeEl === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!inside || activeEl === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  // Placeholder hints ONLY — never auto-filled into draft.model so unadded presets never appear as real models.
  const modelPlaceholders: Record<AiProviderId, string> = {
    openrouter: '例如：anthropic/claude-sonnet-4',
    anthropic: '例如：claude-sonnet-4-20250514',
    google: '例如：gemini-2.5-flash',
    openai: '例如：gpt-4o 或自定义模型名称',
    deepseek: '例如：deepseek-chat 或自定义模型名称',
    'local-codex': '留空使用 Codex CLI 默认模型，或输入具体模型名',
    'local-claude': '留空使用 Claude Code 默认模型，或输入 sonnet / opus',
  };

  const baseUrlPlaceholders: Record<string, string> = {
    openrouter: 'https://openrouter.ai/api/v1',
    openai: 'https://api.openai.com/v1',
    anthropic: 'https://api.anthropic.com/v1',
    google: 'https://generativelanguage.googleapis.com/v1beta',
    deepseek: 'https://api.deepseek.com/v1',
  };

  const runAsyncHubAction = (
    action: () => Promise<VaultMutationOutcome>,
    fallbackError: string,
    opts?: { optimisticSelectId?: string }
  ) => {
    const seq = ++hubMutationSeqRef.current;
    setHubError(null);
    if (opts?.optimisticSelectId) {
      setOptimisticActiveId(opts.optimisticSelectId);
    }
    const handleFailure = (errText: string) => {
      if (seq !== hubMutationSeqRef.current || !wasOpenRef.current) return;
      if (opts?.optimisticSelectId) {
        setOptimisticActiveId(null);
      }
      setHubError(errText || fallbackError);
    };
    void Promise.resolve()
      .then(action)
      .then((outcome) => {
        if (outcome === false) {
          handleFailure(fallbackError);
        } else if (typeof outcome === 'object' && outcome !== null && outcome.ok === false) {
          handleFailure(outcome.error || fallbackError);
        } else if (seq === hubMutationSeqRef.current && opts?.optimisticSelectId) {
          setOptimisticActiveId(null);
        }
      })
      .catch((err) => {
        handleFailure(err instanceof Error ? err.message : fallbackError);
      });
  };

  const editingProfile: SavedModelProfile | undefined =
    editorModal?.mode === 'edit'
      ? effectiveSavedModels.find((m) => m.id === editorModal.profileId)
      : undefined;
  const isAddingInPopup = editorModal?.mode === 'add';
  const isOnboardingEmpty = effectiveSavedModels.length === 0;

  const isLocalDraft = isLocalCliProvider(draft.provider);
  const normalizedDraftModel = isLocalDraft
    ? draft.model.trim() || LOCAL_CLI_DEFAULT_MODEL
    : draft.model.trim();
  const normalizedDraftBaseUrl = isLocalDraft ? '' : normalizeUiBaseUrl(draft.baseUrl);
  const localPolicyDisabled = Boolean(isLocalDraft && localRuntimes && !localRuntimes.enabled);
  const selectedLocalRuntime = isLocalDraft
    ? localRuntimes?.runtimes.find((r) => r.provider === draft.provider)
    : undefined;
  const anyLocalAuthenticated = Boolean(
    localRuntimes?.enabled && localRuntimes.runtimes.some((r) => r.authenticated)
  );

  const matchedDraftSavedModel = normalizedDraftModel
    ? effectiveSavedModels.find(
        (m) =>
          m.provider === draft.provider &&
          m.model.trim() === normalizedDraftModel &&
          (isLocalDraft || normalizeUiBaseUrl(m.baseUrl) === normalizedDraftBaseUrl)
      )
    : undefined;

  const cloudSavedModels = effectiveSavedModels.filter((m) => !isLocalCliProvider(m.provider));
  const hasSavedCloudKey = Boolean(
    cloudSavedModels.length > 0 ||
      (vaultStatus.configured &&
        vaultStatus.provider &&
        !isLocalCliProvider(vaultStatus.provider))
  );

  // Mirror vault.ts's exact cloud API key fallback precedence so inline key hints are 100% accurate
  const editableCloudSource =
    !isLocalDraft &&
    editingProfile &&
    !isLocalCliProvider(editingProfile.provider) &&
    (editingProfile.provider === draft.provider || Boolean(normalizedDraftBaseUrl))
      ? editingProfile
      : undefined;
  const sameBaseUrlCloudSaved =
    !isLocalDraft && normalizedDraftBaseUrl
      ? cloudSavedModels.find((m) => normalizeUiBaseUrl(m.baseUrl) === normalizedDraftBaseUrl)
      : undefined;
  const sameProviderCloudSaved = !isLocalDraft
    ? cloudSavedModels.find(
        (m) =>
          m.provider === draft.provider &&
          normalizeUiBaseUrl(m.baseUrl) === normalizedDraftBaseUrl
      ) || cloudSavedModels.find((m) => m.provider === draft.provider)
    : undefined;
  const directReusableKeySource = !isLocalDraft
    ? editableCloudSource ||
      (matchedDraftSavedModel && !isLocalCliProvider(matchedDraftSavedModel.provider)
        ? matchedDraftSavedModel
        : undefined) ||
      sameBaseUrlCloudSaved ||
      sameProviderCloudSaved
    : undefined;
  const canReuseCrossProviderRelayKey = Boolean(
    !isLocalDraft && !directReusableKeySource && normalizedDraftBaseUrl && hasSavedCloudKey
  );
  const canReuseAnySavedKey = Boolean(directReusableKeySource || canReuseCrossProviderRelayKey);

  const findPreferredSavedForProvider = (
    targetProvider: AiProviderId
  ): SavedModelProfile | undefined =>
    effectiveSavedModels.find(
      (m) => m.id === resolvedActiveModelId && m.provider === targetProvider
    ) || effectiveSavedModels.find((m) => m.provider === targetProvider);

  const handleOpenAddModal = () => {
    const { tab, nextDraft } = buildAddModalDraft();
    editorReturnFocusIdRef.current = '__add__';
    dismissOpenInfoTips();
    setHubError(null);
    setConfirmClear(false);
    setAuthTab(tab);
    setDraft(nextDraft);
    setEditorSetAsDefault(true);
    setEditorModal({ mode: 'add' });
    clearFeedback();
    focusModelInputSoon();
  };

  const handleOpenEditModal = (profile: SavedModelProfile) => {
    const { tab, nextDraft } = buildEditModalDraft(profile);
    editorReturnFocusIdRef.current = profile.id;
    dismissOpenInfoTips();
    setHubError(null);
    setConfirmClear(false);
    setAuthTab(tab);
    setDraft(nextDraft);
    setEditorSetAsDefault(profile.id === resolvedActiveModelId);
    setEditorModal({ mode: 'edit', profileId: profile.id });
    clearFeedback();
    focusModelInputSoon();
  };

  const switchToMode = (nextTab: 'cloud' | 'local') => {
    if (nextTab === authTab) return;
    setAuthTab(nextTab);
    clearFeedback();

    if (nextTab === 'local') {
      const savedLocal = effectiveSavedModels.find((m) => isLocalCliProvider(m.provider));
      const authedRuntime = localRuntimes?.runtimes.find((r) => r.authenticated);
      const nextProvider: LocalCliProviderId =
        (editingProfile && isLocalCliProvider(editingProfile.provider)
          ? editingProfile.provider
          : undefined) ||
        (isLocalCliProvider(vaultStatus.provider) ? vaultStatus.provider : undefined) ||
        (savedLocal && isLocalCliProvider(savedLocal.provider) ? savedLocal.provider : undefined) ||
        authedRuntime?.provider ||
        'local-codex';
      const matchingLocal =
        isAddingInPopup || isOnboardingEmpty
          ? undefined
          : editingProfile && editingProfile.provider === nextProvider
            ? editingProfile
            : findPreferredSavedForProvider(nextProvider);
      setDraft({
        provider: nextProvider,
        model: matchingLocal?.model || LOCAL_CLI_DEFAULT_MODEL,
        baseUrl: '',
        apiKey: '',
        visionSupported: matchingLocal?.visionOverride,
      });
    } else {
      const savedCloud = cloudSavedModels[0];
      const nextProvider: AiProviderId =
        (editingProfile && !isLocalCliProvider(editingProfile.provider)
          ? editingProfile.provider
          : undefined) ||
        (vaultStatus.provider && !isLocalCliProvider(vaultStatus.provider)
          ? vaultStatus.provider
          : undefined) ||
        savedCloud?.provider ||
        'openrouter';
      const matchingCloud =
        editingProfile && editingProfile.provider === nextProvider
          ? editingProfile
          : findPreferredSavedForProvider(nextProvider);
      setDraft({
        provider: nextProvider,
        model:
          isAddingInPopup || isOnboardingEmpty
            ? ''
            : editingProfile && editingProfile.provider === nextProvider
              ? editingProfile.model
              : '',
        baseUrl: matchingCloud?.baseUrl || '',
        apiKey: '',
        visionSupported:
          isAddingInPopup || isOnboardingEmpty
            ? undefined
            : editingProfile && editingProfile.provider === nextProvider
              ? editingProfile.visionOverride
              : undefined,
      });
    }
  };

  const handleSave = async () => {
    clearFeedback({ keepOkTest: true });
    if (!canManageVault) {
      setSaveError('仅空间所有者或管理员可修改模型配置');
      return;
    }
    if (localPolicyDisabled) {
      setSaveError(localRuntimes?.disabledReason || '当前环境已禁用本地 CLI 接入');
      return;
    }
    const normalizedModel = isLocalDraft
      ? draft.model.trim() || LOCAL_CLI_DEFAULT_MODEL
      : draft.model.trim();
    if (!normalizedModel) {
      setSaveError('请填写模型名称后再保存');
      return;
    }
    if (!isLocalDraft && !draft.apiKey.trim() && !canReuseAnySavedKey) {
      setSaveError(
        hasSavedCloudKey
          ? '切换至新供应商时请填写对应 API Key，或填写自定义 Base URL 复用中转密钥'
          : '请填写 API Key 后再保存'
      );
      return;
    }
    if (
      editorModal?.mode === 'edit' &&
      editingProfile &&
      matchedDraftSavedModel &&
      matchedDraftSavedModel.id !== editingProfile.id
    ) {
      setSaveError(
        '列表中已存在相同供应商与接口地址的同名模型，请直接编辑该模型或修改名称/接口地址'
      );
      return;
    }
    const isPopupEditor = editorModal !== null && !isOnboardingEmpty;
    const editingId = editorModal?.mode === 'edit' ? editorModal.profileId : undefined;
    const effectiveSetAsDefault = isOnboardingEmpty
      ? true
      : editingProfile && editingProfile.id === resolvedActiveModelId
        ? true
        : editorSetAsDefault;
    setSaving(true);
    try {
      await onSaveVault(
        {
          ...draft,
          model: normalizedModel,
          apiKey: isLocalDraft ? '' : draft.apiKey,
          baseUrl: isLocalDraft ? undefined : draft.baseUrl,
        },
        isPopupEditor
          ? {
              ...(editingId ? { editingModelId: editingId } : {}),
              setAsDefault: effectiveSetAsDefault,
            }
          : undefined
      );
      if (isPopupEditor) {
        closeEditorModal({ restoreFocus: true });
      } else {
        onClose();
      }
    } catch (err) {
      setTestResult((prev) => (prev?.ok ? prev : null));
      setSaveError(err instanceof Error ? err.message : '保存配置失败');
      const hint = (err as { hint?: unknown } | null)?.hint;
      setSaveHint(typeof hint === 'string' && hint.trim() ? hint.trim() : null);
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnectivity = async () => {
    clearFeedback();
    if (!canManageVault) {
      setSaveError('仅空间所有者或管理员可测试模型连接');
      return;
    }
    if (localPolicyDisabled) {
      setSaveError(localRuntimes?.disabledReason || '当前环境已禁用本地 CLI 接入');
      return;
    }
    const normalizedModel = isLocalDraft
      ? draft.model.trim() || LOCAL_CLI_DEFAULT_MODEL
      : draft.model.trim();
    if (!normalizedModel) {
      setSaveError('请先填写模型名称后再测试连接');
      return;
    }
    const editingId = editorModal?.mode === 'edit' ? editorModal.profileId : undefined;
    const controller = new AbortController();
    testAbortRef.current = controller;
    const seq = ++testSeqRef.current;
    setTesting(true);
    try {
      const res = await fetch('/api/settings/byok/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          ...draft,
          model: normalizedModel,
          apiKey: isLocalDraft ? '' : draft.apiKey,
          baseUrl: isLocalDraft ? undefined : draft.baseUrl,
          ...(editingId ? { editingModelId: editingId } : {}),
        }),
      });
      if (seq !== testSeqRef.current || controller.signal.aborted) {
        return;
      }
      if (res.status === 401) {
        onRequireAuth?.();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        result?: ByokConnectivityTestResult;
        usage?: UsageSummaryRecord;
        error?: string;
        hint?: string;
      };
      if (seq !== testSeqRef.current || controller.signal.aborted) {
        return;
      }
      if (json.usage) {
        usageSeqRef.current += 1;
        usageFetchAbortRef.current?.abort();
        usageFetchAbortRef.current = null;
        setLiveUsage(json.usage);
        onUsageChangeRef.current?.(json.usage);
      }
      if (json.result) {
        setTestResult(json.result);
        // Auto-sync real probed multimodal capability so saving persists ground-truth result
        if (json.result.ok && json.result.visionSource === 'probed') {
          setDraft((prev) => ({
            ...prev,
            visionSupported: json.result!.visionSupported,
          }));
        }
      } else if (!res.ok) {
        setTestResult({
          ok: false,
          provider: draft.provider,
          model: normalizedModel,
          visionSupported: false,
          error: json.error || `测试失败 (HTTP ${res.status})`,
          hint: typeof json.hint === 'string' && json.hint.trim() ? json.hint.trim() : undefined,
        });
      }
    } catch (err) {
      if (seq !== testSeqRef.current || controller.signal.aborted) {
        return;
      }
      setTestResult({
        ok: false,
        provider: draft.provider,
        model: normalizedModel,
        visionSupported: false,
        error: err instanceof Error ? err.message : '测试请求失败',
      });
    } finally {
      if (testAbortRef.current === controller) {
        testAbortRef.current = null;
      }
      if (seq === testSeqRef.current) {
        setTesting(false);
      }
    }
  };

  const displayedActiveModelId = optimisticActiveId || resolvedActiveModelId;
  const activeHeaderProfile = effectiveSavedModels.find((m) => m.id === displayedActiveModelId);
  const hubHeaderIsLocal = activeHeaderProfile
    ? isLocalCliProvider(activeHeaderProfile.provider)
    : isOnboardingEmpty
      ? authTab === 'local'
      : isLocalCliProvider(vaultStatus.provider);
  const vaultIsLocal = isLocalCliProvider(vaultStatus.provider);
  const failoverEnabled = vaultStatus.autoFailoverEnabled !== false;

  const renderEditorFormFields = (contextMode: 'onboarding' | 'add' | 'edit') => {
    const showDefaultCheckbox =
      contextMode === 'add' ||
      (contextMode === 'edit' &&
        Boolean(editingProfile && editingProfile.id !== resolvedActiveModelId));

    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if ((e.nativeEvent as KeyboardEvent | undefined)?.isComposing) return;
          if (!saving && !localPolicyDisabled) {
            void handleSave();
          }
        }}
      >
        <div className="grid grid-cols-2 gap-0.5 rounded-[7px] bg-[#f1f0ec] p-[2px] text-[12px]">
          <button
            type="button"
            data-model-mode-tab="cloud"
            onClick={() => switchToMode('cloud')}
            className={`rounded-[5px] py-1.5 transition ${
              authTab === 'cloud'
                ? 'bg-white font-medium text-[#181715] shadow-xs'
                : 'text-[#68665f] hover:text-[#181715]'
            }`}
          >
            云端 API
          </button>
          <button
            type="button"
            data-model-mode-tab="local"
            onClick={() => switchToMode('local')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-[5px] py-1.5 transition ${
              authTab === 'local'
                ? 'bg-white font-medium text-[#181715] shadow-xs'
                : 'text-[#68665f] hover:text-[#181715]'
            }`}
          >
            <span>本地 CLI</span>
            {anyLocalAuthenticated && (
              <span className="h-1.5 w-1.5 rounded-full bg-[#15803d]" aria-hidden="true" />
            )}
          </button>
        </div>

        <div className="mt-3 space-y-3 text-[12px]">
          {authTab === 'local' ? (
            <>
              <div>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <span className="font-medium text-[#181715]">选择本机工具</span>
                    <InfoTip
                      size="xs"
                      align="start"
                      label="本地 CLI 工作机制"
                      content="直接调用本机已登录的 Codex CLI 或 Claude Code，在隔离临时目录中安全运行，无需填写 API Key。"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={detectingLocal}
                    onClick={() => void fetchLocalRuntimes(true)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715] disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${detectingLocal ? 'animate-spin' : ''}`} />
                    <span>{detectingLocal ? '检测中...' : '重新检测'}</span>
                  </button>
                </div>

                {localPolicyDisabled && (
                  <div className="mt-2 flex items-start gap-1.5 rounded-[8px] border border-amber-200 bg-amber-50/75 px-3 py-2 text-[11.5px] leading-relaxed text-amber-900">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                    <span>{t(localRuntimes?.disabledReason || '')}</span>
                  </div>
                )}

                <div className="mt-2 grid grid-cols-2 gap-2">
                  {(['local-codex', 'local-claude'] as const).map((cliProvider) => {
                    const rt = localRuntimes?.runtimes.find((r) => r.provider === cliProvider);
                    const selected = draft.provider === cliProvider;
                    const title = cliProvider === 'local-codex' ? 'Codex CLI' : 'Claude Code';
                    const statusDotClass = !rt
                      ? 'bg-[#b5b3ab]'
                      : rt.authenticated
                        ? 'bg-[#15803d]'
                        : rt.installed
                          ? 'bg-amber-500'
                          : 'bg-[#b5b3ab]';
                    const statusLabel = !rt
                      ? detectingLocal
                        ? '检测中...'
                        : '待检测'
                      : !rt.enabled
                        ? '已禁用'
                        : rt.authenticated
                          ? '已登录'
                          : rt.installed
                            ? '未登录'
                            : '未安装';

                    return (
                      <button
                        key={cliProvider}
                        type="button"
                        data-local-cli-option={cliProvider}
                        onClick={() => {
                          const savedForCli =
                            contextMode === 'edit' && editingProfile?.provider === cliProvider
                              ? editingProfile
                              : undefined;
                          setDraft({
                            provider: cliProvider,
                            model: savedForCli?.model || LOCAL_CLI_DEFAULT_MODEL,
                            baseUrl: '',
                            apiKey: '',
                            visionSupported: savedForCli?.visionOverride,
                          });
                          clearFeedback();
                        }}
                        className={`flex flex-col items-start rounded-[8px] border p-2.5 text-left transition ${
                          selected
                            ? 'border-[#181715] bg-white ring-1 ring-[#181715]'
                            : 'border-black/[0.1] bg-white hover:border-black/[0.25]'
                        }`}
                      >
                        <div className="flex w-full items-center justify-between gap-1">
                          <span className="font-medium text-[#181715]">{title}</span>
                          {rt?.version && (
                            <span className="font-mono text-[10px] text-[#8a8880]">
                              v{rt.version}
                            </span>
                          )}
                        </div>
                        <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-[#57554e]">
                          <span className={`h-1.5 w-1.5 rounded-full ${statusDotClass}`} />
                          <span>{statusLabel}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {selectedLocalRuntime && selectedLocalRuntime.enabled && (
                  <div
                    className={`mt-2 rounded-[7px] border px-2.5 py-2 text-[11px] leading-relaxed ${
                      selectedLocalRuntime.authenticated
                        ? 'border-emerald-200/80 bg-emerald-50/50 text-emerald-950'
                        : 'border-amber-200 bg-amber-50/70 text-amber-950'
                    }`}
                  >
                    {selectedLocalRuntime.authenticated ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate">
                          {formatLocalCliAuthDetail(selectedLocalRuntime.authDetail, isEn, t)}
                        </span>
                        {selectedLocalRuntime.defaultModel && (
                          <span className="shrink-0 font-mono text-[10.5px] opacity-75">
                            {isEn
                              ? `Default ${selectedLocalRuntime.defaultModel}`
                              : `默认 ${selectedLocalRuntime.defaultModel}`}
                          </span>
                        )}
                      </div>
                    ) : (
                      <div>{t(selectedLocalRuntime.loginHint || '')}</div>
                    )}
                  </div>
                )}
              </div>

              <label className="block">
                <span className="font-medium text-[#181715]">模型名称（选填）</span>
                <input
                  ref={modelInputRef}
                  value={draft.model === LOCAL_CLI_DEFAULT_MODEL ? '' : draft.model}
                  onChange={(e) => {
                    setDraft({
                      ...draft,
                      model: e.target.value,
                      visionSupported: undefined,
                    });
                    clearFeedback();
                  }}
                  placeholder={
                    selectedLocalRuntime?.defaultModel
                      ? `留空使用 CLI 默认（${selectedLocalRuntime.defaultModel}）`
                      : modelPlaceholders[draft.provider]
                  }
                  className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-white px-3 py-2 font-mono text-[11.5px] outline-none focus:border-black/[0.3]"
                />
                {contextMode === 'add' && matchedDraftSavedModel && (
                  <p data-model-duplicate-hint="true" className="mt-1 text-[11px] text-amber-800">
                    已存在同配置模型，保存后将更新其参数
                  </p>
                )}
              </label>

              {selectedLocalRuntime?.suggestedModels &&
                selectedLocalRuntime.suggestedModels.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setDraft((prev) => ({
                          ...prev,
                          model: LOCAL_CLI_DEFAULT_MODEL,
                          visionSupported: undefined,
                        }));
                        clearFeedback();
                      }}
                      className={`rounded-[6px] border px-2 py-0.5 text-[10.5px] transition ${
                        !draft.model.trim() || draft.model === LOCAL_CLI_DEFAULT_MODEL
                          ? 'border-[#181715] bg-[#181715] text-white'
                          : 'border-black/[0.1] bg-white text-[#57554e] hover:border-black/[0.25]'
                      }`}
                    >
                      CLI 默认
                    </button>
                    {selectedLocalRuntime.suggestedModels.map((modelOpt) => {
                      const active = draft.model.trim() === modelOpt;
                      return (
                        <button
                          key={modelOpt}
                          type="button"
                          onClick={() => {
                            setDraft((prev) => ({
                              ...prev,
                              model: modelOpt,
                              visionSupported: undefined,
                            }));
                            clearFeedback();
                          }}
                          className={`rounded-[6px] border px-2 py-0.5 font-mono text-[10.5px] transition ${
                            active
                              ? 'border-[#181715] bg-[#181715] text-white'
                              : 'border-black/[0.1] bg-white text-[#57554e] hover:border-black/[0.25]'
                          }`}
                        >
                          {modelOpt}
                        </button>
                      );
                    })}
                  </div>
                )}
            </>
          ) : (
            <>
              <label className="block">
                <span className="font-medium text-[#181715]">供应商</span>
                <StudioSelect
                  size="md"
                  wrapperClassName="mt-1 w-full"
                  value={isLocalDraft ? 'openrouter' : draft.provider}
                  onChange={(e) => {
                    const p = e.target.value as AiProviderId;
                    const savedForProvider =
                      contextMode === 'edit' && editingProfile?.provider === p
                        ? editingProfile
                        : findPreferredSavedForProvider(p);
                    setDraft({
                      ...draft,
                      provider: p,
                      model:
                        contextMode === 'edit' && editingProfile?.provider === p
                          ? editingProfile.model
                          : '',
                      baseUrl: savedForProvider ? savedForProvider.baseUrl || '' : '',
                      visionSupported:
                        contextMode === 'edit' && editingProfile?.provider === p
                          ? editingProfile.visionOverride
                          : undefined,
                    });
                    clearFeedback();
                  }}
                  className="rounded-[7px] border border-black/[0.1] bg-white px-3 py-2 transition focus-within:border-black/[0.3]"
                >
                  <option value="openrouter">OpenRouter</option>
                  <option value="anthropic">Anthropic</option>
                  <option value="google">Google AI Studio</option>
                  <option value="openai">OpenAI</option>
                  <option value="deepseek">DeepSeek</option>
                </StudioSelect>
              </label>

              <label className="block">
                <span className="font-medium text-[#181715]">模型名称</span>
                <input
                  ref={modelInputRef}
                  value={draft.model}
                  onChange={(e) => {
                    setDraft({ ...draft, model: e.target.value, visionSupported: undefined });
                    clearFeedback();
                  }}
                  placeholder={modelPlaceholders[draft.provider]}
                  className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-white px-3 py-2 font-mono text-[11.5px] outline-none focus:border-black/[0.3]"
                />
                {contextMode === 'add' && matchedDraftSavedModel && (
                  <p data-model-duplicate-hint="true" className="mt-1 text-[11px] text-amber-800">
                    已存在同配置模型，保存后将更新其参数
                  </p>
                )}
              </label>

              <div className="block">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                  <label htmlFor="hidesign-byok-apikey" className="font-medium text-[#181715]">
                    API Key
                  </label>
                  {directReusableKeySource?.keyPreview ? (
                    <span className="text-[11px] text-[#68665f]">
                      {tx('已存 ', 'Saved ')}
                      <span className="font-mono text-[#57554e]">
                        <RawText>{directReusableKeySource.keyPreview}</RawText>
                      </span>
                      {tx('，不改可留空', ' — leave blank to keep')}
                    </span>
                  ) : canReuseCrossProviderRelayKey ? (
                    <span className="text-[11px] text-[#68665f]">留空可复用已存中转密钥</span>
                  ) : hasSavedCloudKey ? (
                    <span className="text-[11px] text-[#8a8880]">新供应商需填写密钥</span>
                  ) : null}
                </div>
                <input
                  id="hidesign-byok-apikey"
                  type="password"
                  value={draft.apiKey}
                  onChange={(e) => {
                    setDraft({ ...draft, apiKey: e.target.value });
                    clearFeedback();
                  }}
                  placeholder={
                    canReuseAnySavedKey
                      ? '留空沿用已存密钥，或粘贴新密钥替换'
                      : '粘贴 API Key（如 sk-... / AIza...）'
                  }
                  className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-white px-3 py-2 font-mono text-[11.5px] outline-none focus:border-black/[0.3]"
                />
              </div>

              <label className="block">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                  <span>
                    <span className="font-medium text-[#181715]">接口地址 Base URL</span>
                    <span className="ml-1 text-[11px] text-[#8a8880]">（选填）</span>
                  </span>
                  <span className="text-[11px] text-[#8a8880]">直连官方可留空</span>
                </div>
                <input
                  value={draft.baseUrl || ''}
                  onChange={(e) => {
                    setDraft({ ...draft, baseUrl: e.target.value });
                    clearFeedback();
                  }}
                  placeholder={
                    baseUrlPlaceholders[draft.provider] || 'https://openrouter.ai/api/v1'
                  }
                  className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-white px-3 py-2 font-mono text-[11.5px] outline-none focus:border-black/[0.3]"
                />
              </label>
            </>
          )}

          <div>
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
              <div className="flex items-center gap-1.5">
                <span className="font-medium text-[#181715]">图片输入</span>
                <InfoTip
                  size="xs"
                  align="start"
                  label="图片输入说明"
                  content="默认自动判断；点击「测试连接」会发送测试图实测模型是否支持图片。"
                />
              </div>
              <span className="text-[11px] text-[#8a8880]">能否读取参考图与截图</span>
            </div>
            <div className="mt-1 grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'auto', label: '自动判断', val: undefined },
                  { id: 'yes', label: '支持图片', val: true },
                  { id: 'no', label: '仅文本', val: false },
                ] as const
              ).map((opt) => {
                const active = draft.visionSupported === opt.val;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setDraft({ ...draft, visionSupported: opt.val });
                      clearFeedback({ keepOkTest: true });
                    }}
                    className={`rounded-[7px] border px-2 py-1.5 text-[11.5px] transition ${
                      active
                        ? 'border-[#181715] bg-[#181715] font-medium text-white'
                        : 'border-black/[0.1] bg-white text-[#57554e] hover:border-black/[0.25] hover:text-[#181715]'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {showDefaultCheckbox && (
            <label className="flex cursor-pointer select-none items-center gap-2 rounded-[7px] border border-black/[0.08] bg-[#faf9f6] px-3 py-2 text-[11.5px] text-[#3d3c37]">
              <input
                type="checkbox"
                data-model-editor-set-default="true"
                checked={editorSetAsDefault}
                onChange={(e) => setEditorSetAsDefault(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-black/25 accent-[#181715]"
              />
              <span>
                {contextMode === 'add' ? '保存后设为默认模型' : '同时设为默认模型'}
              </span>
            </label>
          )}
        </div>

        {saveError && (
          <div className="mt-3 rounded-[8px] border border-red-200 bg-red-50/80 px-3 py-2 text-[11.5px] leading-relaxed text-red-900">
            <div className="flex items-start gap-1.5 font-medium">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
              <span>{t(saveError)}</span>
            </div>
            {saveHint && <p className="mt-1 text-[11px] opacity-85">{t(saveHint)}</p>}
          </div>
        )}

        {testResult && (testResult.ok || !saveError) && (
          <div
            className={`mt-3 rounded-[8px] border px-3 py-2 text-[11.5px] leading-relaxed ${
              testResult.ok
                ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                : 'border-red-200 bg-red-50/80 text-red-900'
            }`}
          >
            {testResult.ok ? (
              <div className="flex items-center gap-1.5 font-medium">
                <Check className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
                <span>
                  连接成功 · {testResult.latencyMs}ms ·{' '}
                  {testResult.visionSource === 'probed'
                    ? testResult.visionSupported
                      ? '实测支持图片输入'
                      : '实测仅支持文本（传图自动转为文字上下文）'
                    : testResult.visionSupported
                      ? '支持图片输入'
                      : '仅支持文本（传图自动转为文字上下文）'}
                </span>
              </div>
            ) : (
              <div>
                <div className="flex items-start gap-1.5 font-medium">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
                  <span>{t(testResult.error || '')}</span>
                </div>
                {testResult.hint && (
                  <p className="mt-1 text-[11px] opacity-85">{t(testResult.hint)}</p>
                )}
              </div>
            )}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-black/[0.06] pt-3 sm:flex-nowrap">
          <button
            type="button"
            disabled={
              testing ||
              saving ||
              localPolicyDisabled ||
              (!isLocalDraft && !draft.apiKey.trim() && !canReuseAnySavedKey)
            }
            onClick={() => void handleTestConnectivity()}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-black/[0.12] bg-white px-2.5 py-1.5 text-[12px] text-[#181715] hover:bg-[#f4f3ef] disabled:opacity-40 sm:px-3"
          >
            {testing ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            ) : (
              <Activity className="h-3.5 w-3.5 shrink-0" />
            )}
            <span>{testing ? '测试中...' : '测试连接'}</span>
          </button>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={
                contextMode === 'onboarding'
                  ? onClose
                  : () => closeEditorModal({ restoreFocus: true })
              }
              className="shrink-0 whitespace-nowrap rounded-[7px] border border-black/[0.1] bg-white px-3 py-1.5 text-[12px] text-[#57554e] hover:bg-[#f4f3ef] disabled:opacity-40 sm:px-3.5"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving || localPolicyDisabled}
              className="shrink-0 whitespace-nowrap rounded-[7px] border border-transparent bg-[#181715] px-3 py-1.5 text-[12px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40 sm:px-4"
            >
              {saving ? (
                '保存中...'
              ) : contextMode === 'add' ? (
                '添加模型'
              ) : contextMode === 'edit' ? (
                '保存修改'
              ) : isEn ? (
                <>
                  <span className="sm:hidden">Save</span>
                  <span className="hidden sm:inline">Save Configuration</span>
                </>
              ) : (
                '保存配置'
              )}
            </button>
          </div>
        </div>
      </form>
    );
  };

  const showChildEditorModal = Boolean(
    canManageVault && !isOnboardingEmpty && editorModal !== null
  );

  return localizeNode(
    <>
      <div
        className="od-safe-modal-overlay fixed inset-0 z-50 grid place-items-center bg-black/35 p-4"
        onMouseDown={(e) => {
          hubBackdropDirectPressRef.current = e.target === e.currentTarget;
        }}
        onClick={(e) => {
          const direct = hubBackdropDirectPressRef.current;
          hubBackdropDirectPressRef.current = true;
          if (e.target !== e.currentTarget || !direct || saving || showChildEditorModal) return;
          onClose();
        }}
      >
        <div
          ref={hubDialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal={showChildEditorModal ? undefined : 'true'}
          aria-hidden={showChildEditorModal ? 'true' : undefined}
          aria-label="模型配置"
          data-hidesign-model-hub-dialog="true"
          onClick={(e) => e.stopPropagation()}
          className={`od-modal-max-h thin-scroll max-h-[90vh] w-full max-w-[520px] overflow-y-auto rounded-[10px] border border-black/[0.12] bg-white p-4 shadow-[0_18px_48px_rgba(24,23,21,0.16)] sm:p-5 ${
            showChildEditorModal ? 'invisible pointer-events-none opacity-0 select-none' : ''
          }`}
        >
          <div className="flex items-center justify-between border-b border-black/[0.06] pb-3">
            <div className="flex items-center gap-1.5 text-[13.5px] font-medium text-[#181715]">
              {hubHeaderIsLocal ? (
                <Terminal className="h-4 w-4 text-[#57554e]" />
              ) : (
                <KeyRound className="h-4 w-4 text-[#57554e]" />
              )}
              <span>模型配置</span>
              <InfoTip
                align="start"
                label="密钥与本地模式说明"
                content="API Key 仅加密保存在当前工作区服务端；本地 CLI 直接调用本机已登录的 Codex 或 Claude Code，无需填写密钥。"
              />
            </div>
            <button
              type="button"
              aria-label="关闭"
              onClick={onClose}
              className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {liveUsage && (
            <div className="mt-2.5 flex items-center justify-between px-0.5 text-[11px] text-[#8a8880]">
              <span>
                {liveUsage.dailyRunLimit != null &&
                Number.isFinite(liveUsage.dailyRunLimit) &&
                liveUsage.dailyRunLimit > 0
                  ? `今日运行次数：${liveUsage.agentRuns} / ${liveUsage.dailyRunLimit}`
                  : `今日运行：${liveUsage.agentRuns} 次`}
              </span>
              <span className="font-mono">≈ {liveUsage.estimatedTokens} tokens</span>
            </div>
          )}

          {!canManageVault && (
            <div
              data-vault-readonly-notice="true"
              className="mt-3 flex items-start gap-2 rounded-[8px] border border-amber-200 bg-amber-50/75 px-3 py-2 text-[11.5px] leading-relaxed text-amber-950"
            >
              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
              <span>
                当前角色为「{t(userRoleLabel || '协作成员')}」，仅空间所有者或管理员可新增、切换或清除工作区模型与密钥配置。
              </span>
            </div>
          )}

          {!canManageVault && effectiveSavedModels.length === 0 && (
            <div className="mt-3 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] px-3 py-3 text-[12px] text-[#68665f]">
              当前工作区尚未配置模型，请联系空间所有者或管理员添加。
            </div>
          )}

          {hubError && (
            <div className="mt-3 rounded-[8px] border border-red-200 bg-red-50/80 px-3 py-2 text-[11.5px] leading-relaxed text-red-900">
              <div className="flex items-start gap-1.5 font-medium">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
                <span>{t(hubError)}</span>
              </div>
            </div>
          )}

          {/* 0-Model Direct Onboarding (no model list or routing exists yet) */}
          {canManageVault && isOnboardingEmpty && (
            <div className="mt-3.5 rounded-[9px] border border-black/[0.09] bg-[#fcfbf9] p-3.5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] pb-2.5 text-[11.5px]">
                <span className="font-medium text-[#181715]">添加第一个模型</span>
                <span className="inline-flex items-center gap-1 text-[10.5px] text-[#68665f]">
                  {authTab === 'local' ? (
                    <>
                      <Terminal className="h-3.5 w-3.5 text-[#15803d]" />
                      <span>本机授权</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 text-[#15803d]" />
                      <span>密钥加密保存</span>
                    </>
                  )}
                </span>
              </div>
              {renderEditorFormFields('onboarding')}
            </div>
          )}

          {/* 1+ Models: Clean Management & Routing Hub */}
          {effectiveSavedModels.length > 0 && (
            <>
              <div className="mt-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[12px] font-medium text-[#181715]">
                      {`已配置模型 (${effectiveSavedModels.length})`}
                    </span>
                    {canManageVault && effectiveSavedModels.length > 1 && (
                      <span className="hidden text-[11px] text-[#8a8880] sm:inline">
                        · 点击切换默认
                      </span>
                    )}
                  </div>

                  {canManageVault && (
                    <button
                      type="button"
                      data-open-add-model="true"
                      onClick={handleOpenAddModal}
                      className="inline-flex shrink-0 items-center whitespace-nowrap rounded-[7px] bg-[#181715] px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:bg-[#2e2c29]"
                    >
                      + 新增模型
                    </button>
                  )}
                </div>

                <div className="mt-2.5 space-y-1.5">
                  {effectiveSavedModels.map((m) => {
                    const isActive = m.id === displayedActiveModelId;
                    const mIsLocal = isLocalCliProvider(m.provider);
                    const gatewaySuffix = formatSavedModelGatewaySuffix(
                      m,
                      effectiveSavedModels,
                      locale
                    );
                    const fullOptionLabel = formatSavedModelOptionLabel(
                      m,
                      effectiveSavedModels,
                      locale
                    );
                    const isFastAssigned = !isActive && vaultStatus.fastModelId === m.id;
                    const isFlagshipAssigned = !isActive && vaultStatus.flagshipModelId === m.id;
                    const assignedRoleLabel =
                      isFastAssigned && isFlagshipAssigned
                        ? '问答·生成'
                        : isFastAssigned
                          ? '问答'
                          : isFlagshipAssigned
                            ? '生成'
                            : null;
                    const customEndpointHost =
                      !mIsLocal && !gatewaySuffix ? extractUiEndpointHost(m.baseUrl) : null;
                    const rowSubtitleParts = [
                      formatProviderBadgeLabel(m.provider, locale),
                      m.visionSupported !== false
                        ? tx('支持图片', 'Supports Images')
                        : tx('仅文本', 'Text Only'),
                      mIsLocal
                        ? tx('本机授权', 'Local CLI')
                        : customEndpointHost || m.keyPreview || '',
                    ].filter(Boolean);

                    return (
                      <div
                        key={m.id}
                        data-saved-model-row={m.id}
                        data-saved-model-active={isActive ? 'true' : undefined}
                        className={`flex min-w-0 items-center justify-between gap-2 overflow-hidden rounded-[8px] border px-3 py-2.5 transition ${
                          isActive
                            ? 'border-[#181715]/30 bg-[#faf9f6] shadow-[0_1px_2px_rgba(24,23,21,0.04)]'
                            : 'border-black/[0.08] bg-white hover:border-black/[0.18]'
                        }`}
                      >
                        <button
                          type="button"
                          disabled={!canManageVault}
                          title={
                            !canManageVault || isActive
                              ? fullOptionLabel
                              : isEn
                                ? `Set as default: ${fullOptionLabel}`
                                : `设为默认：${fullOptionLabel}`
                          }
                          onClick={() => {
                            if (!canManageVault || isActive || !onSelectSavedModel) return;
                            const selectFn = onSelectSavedModel;
                            runAsyncHubAction(() => selectFn(m.id), '切换模型失败', {
                              optimisticSelectId: m.id,
                            });
                          }}
                          className="group flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden text-left disabled:cursor-default"
                        >
                          <span
                            aria-hidden="true"
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition ${
                              isActive
                                ? 'border-[#181715] bg-[#181715] text-white'
                                : 'border-black/[0.22] bg-white group-hover:border-[#181715]/60'
                            }`}
                          >
                            {isActive && <Check className="h-2.5 w-2.5 stroke-[2.75]" />}
                          </span>

                          <div className="min-w-0 flex-1 overflow-hidden">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="min-w-0 truncate font-mono text-[12px] font-medium text-[#181715]">
                                {mIsLocal && m.model === LOCAL_CLI_DEFAULT_MODEL ? (
                                  tx('CLI 默认', 'CLI Default')
                                ) : (
                                  <RawText>{`${formatModelDisplayLabel(m.provider, m.model, locale)}${gatewaySuffix}`}</RawText>
                                )}
                              </span>
                              {isActive && (
                                <span className="shrink-0 rounded bg-[#181715] px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-white">
                                  默认
                                </span>
                              )}
                              {assignedRoleLabel && (
                                <span className="shrink-0 rounded bg-black/[0.06] px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-[#57554e]">
                                  {assignedRoleLabel}
                                </span>
                              )}
                            </div>

                            <div className="mt-0.5 min-w-0 truncate text-[11px] text-[#68665f]">
                              <RawText>{rowSubtitleParts.join(' · ')}</RawText>
                            </div>
                          </div>
                        </button>

                        {canManageVault && (
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              data-edit-saved-model={m.id}
                              onClick={() => handleOpenEditModal(m)}
                              title={isEn ? `Edit ${fullOptionLabel}` : `编辑 ${fullOptionLabel}`}
                              className="shrink-0 whitespace-nowrap rounded-[6px] border border-black/[0.1] bg-white px-2 py-1 text-[11px] text-[#3d3c37] transition hover:border-black/[0.22] hover:bg-[#f4f3ef] hover:text-[#181715]"
                            >
                              编辑
                            </button>
                            {onDeleteSavedModel && effectiveSavedModels.length > 1 && (
                              <button
                                type="button"
                                onClick={() => {
                                  const deleteFn = onDeleteSavedModel;
                                  runAsyncHubAction(() => deleteFn(m.id), '移除模型失败');
                                }}
                                className="shrink-0 rounded-[6px] p-1 text-[#8a8880] transition hover:bg-red-50 hover:text-red-600"
                                title={
                                  isEn ? `Remove ${fullOptionLabel}` : `移除 ${fullOptionLabel}`
                                }
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Optional Per-Task Model Assignment (2+ saved models) */}
              {effectiveSavedModels.length >= 2 && canManageVault && onUpdateModelRouting && (
                <div
                  data-hidesign-model-routing="true"
                  className="mt-3.5 rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-3 text-[11px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11.5px] font-medium text-[#181715]">
                        按任务分配模型
                      </span>
                      <span className="rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-[#68665f]">
                        可选
                      </span>
                      <InfoTip
                        size="xs"
                        label="分任务调用说明"
                        content="可为轻量问答选速度更快的模型，为画草图和写原型选主力模型。开启「异常自动切备用」后，遇到限流或报错会自动改用其他已配置模型。"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          const rankOf = (m: SavedModelProfile) => {
                            const lower = m.model.toLowerCase();
                            if (/(?:haiku|mini|nano|flash|lite|small|instant|8b|7b)/i.test(lower))
                              return 0;
                            if (
                              isLocalCliProvider(m.provider) ||
                              /(?:opus|sonnet|pro|reasoner|r1|gpt-5|gpt-4\.1|gpt-4o|o1|o3|o4)/i.test(
                                lower
                              )
                            ) {
                              return 2;
                            }
                            return 1;
                          };
                          const byFast = [...effectiveSavedModels].sort(
                            (a, b) => rankOf(a) - rankOf(b)
                          );
                          const byStrong = [...effectiveSavedModels].sort(
                            (a, b) => rankOf(b) - rankOf(a)
                          );
                          const fastId = byFast[0]?.id || null;
                          const flagId =
                            byStrong[0] && byStrong[0].id !== fastId
                              ? byStrong[0].id
                              : byStrong[1]?.id || byStrong[0]?.id || null;
                          const updateRoutingFn = onUpdateModelRouting;
                          runAsyncHubAction(
                            () =>
                              updateRoutingFn({
                                fastModelId: fastId,
                                flagshipModelId: flagId,
                                autoFailoverEnabled: true,
                              }),
                            '更新任务模型分配失败'
                          );
                        }}
                        className="text-[11px] text-[#57554e] underline decoration-black/20 underline-offset-2 hover:text-[#181715]"
                      >
                        自动分配
                      </button>
                      {(vaultStatus.fastModelId || vaultStatus.flagshipModelId) && (
                        <button
                          type="button"
                          data-reset-task-routing="true"
                          onClick={() => {
                            const updateRoutingFn = onUpdateModelRouting;
                            runAsyncHubAction(
                              () =>
                                updateRoutingFn({
                                  fastModelId: null,
                                  flagshipModelId: null,
                                }),
                              '更新任务模型分配失败'
                            );
                          }}
                          className="text-[11px] text-[#68665f] underline decoration-black/20 underline-offset-2 hover:text-[#181715]"
                        >
                          恢复默认
                        </button>
                      )}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={failoverEnabled}
                        onClick={() => {
                          const updateRoutingFn = onUpdateModelRouting;
                          runAsyncHubAction(
                            () =>
                              updateRoutingFn({
                                autoFailoverEnabled: !failoverEnabled,
                              }),
                            '更新任务模型分配失败'
                          );
                        }}
                        className={`inline-flex items-center gap-1.5 rounded-[6px] border px-2 py-0.5 text-[10.5px] transition ${
                          failoverEnabled
                            ? 'border-[#15803d]/30 bg-emerald-50/80 font-medium text-[#15803d]'
                            : 'border-black/[0.1] bg-white text-[#68665f]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${
                            failoverEnabled ? 'bg-[#15803d]' : 'bg-[#b5b3ab]'
                          }`}
                        />
                        <span>异常自动切备用</span>
                      </button>
                    </div>
                  </div>

                  <p className="mt-1 text-[10.5px] leading-relaxed text-[#68665f]">
                    未单独指定的任务（如「1 想法」生成简报）使用上方的默认模型。
                  </p>

                  <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="flex flex-col gap-1">
                      <span className="text-[10.5px] font-medium text-[#57554e]">
                        日常问答 / 换方向
                      </span>
                      <StudioSelect
                        size="xs"
                        value={vaultStatus.fastModelId || ''}
                        onChange={(e) => {
                          const nextVal = e.target.value || null;
                          const updateRoutingFn = onUpdateModelRouting;
                          runAsyncHubAction(
                            () =>
                              updateRoutingFn({
                                fastModelId: nextVal,
                              }),
                            '更新任务模型分配失败'
                          );
                        }}
                        wrapperClassName="w-full rounded-[6px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[11px] text-[#181715]"
                      >
                        <option value="">{tx('使用默认模型', 'Use default model')}</option>
                        {effectiveSavedModels.map((m) => (
                          <option key={`fast-${m.id}`} value={m.id}>
                            {formatSavedModelOptionLabel(m, effectiveSavedModels, locale)}
                          </option>
                        ))}
                      </StudioSelect>
                    </div>

                    <div className="flex flex-col gap-1">
                      <span className="text-[10.5px] font-medium text-[#57554e]">
                        草图 / 原型生成 / 走查
                      </span>
                      <StudioSelect
                        size="xs"
                        value={vaultStatus.flagshipModelId || ''}
                        onChange={(e) => {
                          const nextVal = e.target.value || null;
                          const updateRoutingFn = onUpdateModelRouting;
                          runAsyncHubAction(
                            () =>
                              updateRoutingFn({
                                flagshipModelId: nextVal,
                              }),
                            '更新任务模型分配失败'
                          );
                        }}
                        wrapperClassName="w-full rounded-[6px] border border-black/[0.1] bg-white px-2.5 py-1.5 text-[11px] text-[#181715]"
                      >
                        <option value="">{tx('使用默认模型', 'Use default model')}</option>
                        {effectiveSavedModels.map((m) => (
                          <option key={`flagship-${m.id}`} value={m.id}>
                            {formatSavedModelOptionLabel(m, effectiveSavedModels, locale)}
                          </option>
                        ))}
                      </StudioSelect>
                    </div>
                  </div>
                </div>
              )}

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-black/[0.06] pt-3">
                {canManageVault ? (
                  !confirmClear ? (
                    <button
                      type="button"
                      onClick={() => setConfirmClear(true)}
                      className="shrink-0 text-[11.5px] text-[#8a8880] transition hover:text-red-600"
                    >
                      {effectiveSavedModels.length > 1
                        ? '清空全部'
                        : vaultIsLocal
                          ? '清除配置'
                          : '清除密钥'}
                    </button>
                  ) : (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="text-red-700">
                        {effectiveSavedModels.length > 1 ? '确认清空全部？' : '确认清除？'}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmClear(false);
                          closeEditorModal({ restoreFocus: false });
                          runAsyncHubAction(() => onClearVault(), '清除模型配置失败');
                        }}
                        className="rounded bg-red-600 px-1.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-red-700"
                      >
                        清除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmClear(false)}
                        className="rounded px-1.5 py-0.5 text-[10.5px] text-[#68665f] hover:bg-black/[0.05]"
                      >
                        取消
                      </button>
                    </div>
                  )
                ) : (
                  <span />
                )}

                <button
                  type="button"
                  onClick={onClose}
                  className="shrink-0 whitespace-nowrap rounded-[7px] border border-black/[0.1] bg-white px-3.5 py-1.5 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                >
                  关闭
                </button>
              </div>
            </>
          )}

          {!canManageVault && effectiveSavedModels.length === 0 && (
            <div className="mt-4 flex items-center justify-end">
              <button
                type="button"
                onClick={onClose}
                className="shrink-0 whitespace-nowrap rounded-[7px] border border-black/[0.1] px-3.5 py-1.5 text-[12px] text-[#57554e] hover:bg-[#f4f3ef]"
              >
                关闭
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Dedicated Secondary Popup Dialog for Adding / Editing a Model */}
      {showChildEditorModal && editorModal && (
        <div
          className="od-safe-modal-overlay fixed inset-0 z-[52] grid place-items-center p-4"
          onMouseDown={(e) => {
            editorBackdropDirectPressRef.current = e.target === e.currentTarget;
          }}
          onClick={(e) => {
            e.stopPropagation();
            const direct = editorBackdropDirectPressRef.current;
            editorBackdropDirectPressRef.current = true;
            if (e.target !== e.currentTarget || !direct || saving) return;
            closeEditorModal({ restoreFocus: true });
          }}
        >
          <div
            ref={editorDialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={editorModal.mode === 'add' ? '新增模型' : '编辑模型'}
            data-hidesign-model-editor-dialog={editorModal.mode}
            onClick={(e) => e.stopPropagation()}
            className="od-modal-max-h thin-scroll max-h-[90vh] w-full max-w-[520px] overflow-y-auto rounded-[10px] border border-black/[0.12] bg-white p-4 shadow-[0_18px_48px_rgba(24,23,21,0.16)] sm:p-5"
          >
            <div className="flex items-center justify-between gap-2 border-b border-black/[0.06] pb-3">
              <div className="flex min-w-0 items-center gap-1.5 text-[13.5px] font-medium text-[#181715]">
                {authTab === 'local' ? (
                  <Terminal className="h-4 w-4 shrink-0 text-[#57554e]" />
                ) : (
                  <KeyRound className="h-4 w-4 shrink-0 text-[#57554e]" />
                )}
                <span>{editorModal.mode === 'add' ? '新增模型' : '编辑模型'}</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {editorModal.mode === 'add' && (
                  <span className="inline-flex items-center gap-1 text-[10.5px] text-[#68665f]">
                    {authTab === 'local' ? (
                      <>
                        <Terminal className="h-3.5 w-3.5 text-[#15803d]" />
                        <span>本机授权</span>
                      </>
                    ) : (
                      <>
                        <ShieldCheck className="h-3.5 w-3.5 text-[#15803d]" />
                        <span>密钥加密保存</span>
                      </>
                    )}
                  </span>
                )}
                <button
                  type="button"
                  aria-label="关闭"
                  disabled={saving}
                  onClick={() => closeEditorModal({ restoreFocus: true })}
                  className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04] disabled:opacity-40"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {editorModal.mode === 'edit' && editingProfile && (
              <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-1.5 overflow-hidden rounded-[8px] border border-black/[0.07] bg-[#faf9f6] px-3 py-2 text-[11px]">
                <div className="flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden">
                  <span
                    title={formatSavedModelSummaryLabel(
                      editingProfile,
                      effectiveSavedModels,
                      locale
                    )}
                    className="min-w-0 truncate font-mono text-[11.5px] font-medium text-[#181715]"
                  >
                    <RawText>
                      {formatSavedModelSummaryLabel(editingProfile, effectiveSavedModels, locale)}
                    </RawText>
                  </span>
                  {editingProfile.id === resolvedActiveModelId && (
                    <span className="shrink-0 rounded bg-[#181715] px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-white">
                      默认
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5 text-[10.5px] text-[#57554e]">
                  {(isLocalDraft || canReuseAnySavedKey) && (
                    <span className="inline-flex items-center gap-1 rounded bg-black/[0.05] px-1.5 py-0.5">
                      {isLocalDraft ? (
                        <>
                          <Terminal className="h-3 w-3 text-[#15803d]" />
                          <span>本机授权</span>
                        </>
                      ) : (
                        <>
                          <ShieldCheck className="h-3 w-3 text-[#15803d]" />
                          <span>密钥已保存</span>
                        </>
                      )}
                    </span>
                  )}
                  <span className="rounded bg-black/[0.05] px-1.5 py-0.5">
                    {inferUiVisionCapable(
                      draft.provider,
                      normalizedDraftModel,
                      draft.visionSupported,
                      editingProfile
                    )
                      ? '支持图片'
                      : '仅文本'}
                  </span>
                </div>
              </div>
            )}

            <div className="mt-3">{renderEditorFormFields(editorModal.mode)}</div>
          </div>
        </div>
      )}
    </>
  );
};

const DEFAULT_AUTH_CAPABILITIES: AuthCapabilities = {
  mode: 'none',
  authRequired: false,
  passwordConfigured: false,
  allowSignup: false,
  inviteRequired: false,
  sharedWorkspace: false,
  proxyHeaderEnabled: false,
};

export const AuthModal: React.FC<{
  open: boolean;
  user: AuthUser | null;
  workspaces?: WorkspaceSummary[];
  membersRefreshSeq?: number;
  authMode?: AuthMode;
  authRequired: boolean;
  authCapabilities?: AuthCapabilities;
  onAuthed: (user: AuthUser) => void;
  onWorkspaceSync?: (payload: WorkspaceStateSyncPayload) => void;
  onProfileUpdated?: (user: AuthUser) => void;
  onLogout: () => Promise<void>;
  onAccountDeleted?: () => Promise<void>;
  onUnauthorized?: () => void;
  initialAccountTab?: 'workspaces' | 'members' | 'account';
  onAccountTabChange?: (tab: 'workspaces' | 'members' | 'account') => void;
  onClose: () => void;
}> = ({
  open,
  user,
  workspaces = [],
  membersRefreshSeq = 0,
  authMode,
  authRequired,
  authCapabilities,
  onAuthed,
  onWorkspaceSync,
  onProfileUpdated,
  onLogout,
  onAccountDeleted,
  onUnauthorized,
  initialAccountTab,
  onAccountTabChange,
  onClose,
}) => {
  const { isEn, t, localizeNode } = useI18n();
  const caps = authCapabilities || {
    ...DEFAULT_AUTH_CAPABILITIES,
    mode: authMode || (authRequired ? 'accounts' : 'none'),
    authRequired,
  };
  const effectiveMode: AuthMode = authMode || caps.mode;
  const canRegister =
    effectiveMode === 'accounts' &&
    (caps.allowSignup ||
      caps.inviteRequired ||
      Boolean(caps.isFirstUserBootstrap) ||
      Boolean(caps.workspaceInviteAvailable));
  const showInviteInput =
    caps.inviteRequired || Boolean(caps.workspaceInviteAvailable);
  const inviteInputRequired =
    caps.inviteRequired ||
    (!caps.allowSignup && !caps.isFirstUserBootstrap && Boolean(caps.workspaceInviteAvailable));

  const [mode, setMode] = useState<'login' | 'register' | 'forgot' | 'reset'>(() =>
    caps.isFirstUserBootstrap && canRegister ? 'register' : 'login'
  );
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [confirmResetPassword, setConfirmResetPassword] = useState('');
  const [infoNotice, setInfoNotice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const authDialogRef = useRef<HTMLDivElement | null>(null);
  const authBackdropDirectPressRef = useRef(true);
  const authWasOpenRef = useRef(false);
  const authReturnFocusElRef = useRef<HTMLElement | null>(null);

  if (
    open &&
    !authWasOpenRef.current &&
    authReturnFocusElRef.current === null &&
    typeof document !== 'undefined' &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
  ) {
    authReturnFocusElRef.current = document.activeElement;
  }

  const isSignedIn = Boolean(user && !user.isGuest);
  const canDismiss = !authRequired || isSignedIn;

  const restoreAuthReturnFocus = () => {
    const prevEl = authReturnFocusElRef.current;
    authReturnFocusElRef.current = null;
    if (!prevEl || typeof window === 'undefined') return;
    window.requestAnimationFrame(() => {
      if (!prevEl.isConnected) return;
      if (prevEl.closest('[inert], [aria-hidden="true"]')) return;
      const active = document.activeElement;
      if (!active || active === document.body || active === document.documentElement) {
        prevEl.focus({ preventScroll: true });
      }
    });
  };

  useEffect(() => {
    if (!open) {
      if (authWasOpenRef.current) {
        authWasOpenRef.current = false;
        restoreAuthReturnFocus();
      }
      return;
    }
    const justOpened = !authWasOpenRef.current;
    authWasOpenRef.current = true;
    if (justOpened && typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('hidesign-infotip-open', { detail: '__auth_modal_open__' })
      );
      window.requestAnimationFrame(() => {
        const container = authDialogRef.current;
        if (!container) return;
        if (document.activeElement && container.contains(document.activeElement)) return;
        const focusables = getDialogFocusableElements(container);
        (focusables[0] || container).focus({ preventScroll: true });
      });
    }
    setErr(null);
    setInfoNotice(null);
    setPassword('');
    setConfirmResetPassword('');
    if (effectiveMode === 'accounts') {
      if (!canRegister) {
        setMode('login');
      } else if (caps.isFirstUserBootstrap && !isSignedIn) {
        setMode('register');
      } else if (!isSignedIn) {
        setMode('login');
      }
    }
  }, [open, effectiveMode, canRegister, caps.isFirstUserBootstrap, isSignedIn]);

  useEffect(() => {
    return () => {
      if (authWasOpenRef.current) {
        authWasOpenRef.current = false;
        restoreAuthReturnFocus();
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
        if (canDismiss) {
          onClose();
        }
        return;
      }
      if (e.key === 'Tab') {
        const container = authDialogRef.current;
        if (!container) return;
        const focusables = getDialogFocusableElements(container);
        if (focusables.length === 0) {
          e.preventDefault();
          container.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const activeEl = document.activeElement as HTMLElement | null;
        const inside = Boolean(activeEl && container.contains(activeEl));
        if (e.shiftKey) {
          if (!inside || activeEl === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!inside || activeEl === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, canDismiss, onClose]);

  if (!open) return null;

  const handleLogoutClick = async () => {
    setErr(null);
    setBusy(true);
    try {
      await onLogout();
      setPassword('');
      setInviteCode('');
      // CRITICAL: Under required auth (`password` or `accounts`), keep modal open so user lands directly on unlock/login!
      if (!authRequired) {
        onClose();
      }
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : '退出失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      if (effectiveMode === 'password') {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
        });
        const json = (await res.json().catch(() => ({}))) as { user?: AuthUser; error?: string };
        if (!res.ok || !json.user) {
          setErr(json.error || '访问密码不正确');
          return;
        }
        onAuthed(json.user);
        setPassword('');
        onClose();
        return;
      }

      if (mode === 'forgot') {
        const res = await fetch('/api/auth/forgot-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          message?: string;
          error?: string;
        };
        if (!res.ok || !json.ok) {
          setErr(json.error || '发送重置邮件失败');
          return;
        }
        setInfoNotice(
          json.message || '如果该邮箱已注册，我们已发送密码重置邮件，请在 30 分钟内查收。'
        );
        return;
      }

      if (mode === 'reset') {
        if (password !== confirmResetPassword) {
          setErr('两次输入的新密码不一致');
          return;
        }
        const res = await fetch('/api/auth/reset-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: resetToken.trim(), newPassword: password }),
        });
        const json = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          message?: string;
          error?: string;
        };
        if (!res.ok || !json.ok) {
          setErr(json.error || '重置密码失败');
          return;
        }
        setResetToken('');
        setPassword('');
        setConfirmResetPassword('');
        setMode('login');
        setInfoNotice(json.message || '密码已成功重置，请使用新密码登录。');
        return;
      }

      const isRegister = mode === 'register' && canRegister;
      const endpoint = isRegister ? '/api/auth/register' : '/api/auth/login';
      const trimmedInvite = inviteCode.trim();
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          isRegister
            ? { name, email, password, ...(trimmedInvite ? { inviteCode: trimmedInvite } : {}) }
            : { email, password }
        ),
      });
      const json = (await res.json().catch(() => ({}))) as { user?: AuthUser; error?: string };
      if (!res.ok || !json.user) {
        setErr(json.error || '认证失败');
        return;
      }
      onAuthed(json.user);
      setPassword('');
      setInviteCode('');
      onClose();
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setBusy(false);
    }
  };

  const modalTitle =
    effectiveMode === 'password'
      ? isSignedIn
        ? '访问密码保护'
        : '解锁 HiDesign'
      : isSignedIn
        ? '账户与空间管理'
        : mode === 'forgot'
          ? '找回登录密码'
          : mode === 'reset'
            ? '设置新密码'
            : mode === 'register' && canRegister
              ? '注册工作区账号'
              : '登录 HiDesign';

  const wideAccountHub = Boolean(
    effectiveMode === 'accounts' && isSignedIn && user && user.authSource !== 'proxy'
  );

  return localizeNode(
    <div
      className="od-safe-modal-overlay fixed inset-0 z-[58] grid place-items-center bg-black/35 p-4"
      onMouseDown={(e) => {
        authBackdropDirectPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const direct = authBackdropDirectPressRef.current;
        authBackdropDirectPressRef.current = true;
        if (e.target !== e.currentTarget || !direct) return;
        if (canDismiss) onClose();
      }}
    >
      <div
        ref={authDialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        data-hidesign-auth-mode={effectiveMode}
        onClick={(e) => e.stopPropagation()}
        className={`od-modal-max-h thin-scroll max-h-[90vh] w-full overflow-y-auto rounded-[10px] border border-black/[0.12] bg-white p-5 shadow-[0_18px_48px_rgba(24,23,21,0.16)] ${
          wideAccountHub ? 'max-w-xl' : 'max-w-sm'
        }`}
      >
        <div className="flex items-center justify-between gap-2 border-b border-black/[0.06] pb-3">
          <div className="flex min-w-0 items-center gap-2 text-[13.5px] font-medium text-[#181715]">
            {!isSignedIn ? (
              <HiDesignMark size={20} />
            ) : effectiveMode === 'password' ? (
              <Lock className="h-4 w-4 shrink-0 text-[#57554e]" />
            ) : (
              <User className="h-4 w-4 shrink-0 text-[#57554e]" />
            )}
            <span className="truncate">{modalTitle}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <ThemeSwitcher variant="surface" />
            <LanguageSwitcher variant="surface" />
            {canDismiss && (
              <button
                type="button"
                onClick={onClose}
                className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04]"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        {effectiveMode === 'password' ? (
          isSignedIn ? (
            <div className="mt-4 space-y-4 text-[12.5px]">
              <div className="rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-3.5">
                <div className="flex items-center gap-1.5 font-medium text-[#181715]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[#15803d]" />
                  <span>工作空间已解锁</span>
                </div>
                <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                  当前实例处于单密码自托管保护模式，锁定后需重新输入访问密码才能访问项目与密钥保险箱。
                </p>
              </div>
              {err && <div className="text-[11.5px] text-red-600">{t(err)}</div>}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleLogoutClick()}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.12] py-2 text-[12px] font-medium text-[#3d3c37] hover:bg-[#f4f3ef] disabled:opacity-40"
              >
                <Lock className="h-3.5 w-3.5" /> {busy ? '锁定中...' : '立即锁定工作空间'}
              </button>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="mt-4 space-y-3 text-[12px]">
              {!caps.passwordConfigured && (
                <div className="rounded-[8px] border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11.5px] leading-relaxed text-amber-900">
                  {isEn ? (
                    <>
                      Password protection is enabled on the server, but{' '}
                      <code className="font-mono">HIDESIGN_ACCESS_PASSWORD</code> is not configured.
                    </>
                  ) : (
                    <>
                      服务端已开启访问密码模式，但尚未配置 <code className="font-mono">HIDESIGN_ACCESS_PASSWORD</code> 环境变量。
                    </>
                  )}
                </div>
              )}
              <label className="block">
                <span className="font-medium text-[#181715]">访问密码</span>
                <input
                  type="password"
                  autoFocus
                  required
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setErr(null);
                  }}
                  placeholder="请输入服务端配置的访问密码"
                  className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
                />
              </label>
              {err && <div className="text-[11.5px] text-red-600">{t(err)}</div>}
              <button
                type="submit"
                disabled={busy || !caps.passwordConfigured}
                className="mt-2 w-full rounded-[7px] bg-[#181715] py-2 text-[12px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
              >
                {busy ? '验证中...' : '解锁进入工作空间'}
              </button>
            </form>
          )
        ) : isSignedIn && user ? (
          <AccountWorkspacePanel
            open={open}
            user={user}
            workspaces={workspaces}
            membersRefreshSeq={membersRefreshSeq}
            initialTab={initialAccountTab}
            onTabChange={onAccountTabChange}
            onWorkspaceSync={(payload) => onWorkspaceSync?.(payload)}
            onProfileUpdated={(nextUser) => onProfileUpdated?.(nextUser)}
            onLogout={handleLogoutClick}
            onAccountDeleted={async () => {
              if (onAccountDeleted) {
                await onAccountDeleted();
              } else {
                await handleLogoutClick();
              }
            }}
            onUnauthorized={onUnauthorized}
          />
        ) : mode === 'forgot' || mode === 'reset' ? (
          <form onSubmit={handleSubmit} className="mt-4 space-y-3 text-[12px]">
            {mode === 'forgot' ? (
              <>
                <div className="rounded-[7px] border border-black/[0.07] bg-[#faf9f6] px-3 py-2 text-[11.5px] leading-relaxed text-[#68665f]">
                  <span>输入注册邮箱后，系统将向该邮箱发送一次性密码重置链接（30 分钟内有效）。</span>
                  {caps.emailConfigured === false && (
                    <span className="mt-1 block text-[#8a8880]">
                      {isEn ? (
                        <>
                          External SMTP/Resend is not configured; reset emails are written to the server&apos;s local outbox (
                          <code className="font-mono">.hidesign-data/mail-outbox.json</code>) for the administrator.
                        </>
                      ) : (
                        <>
                          当前未配置外部 SMTP/Resend，重置邮件将写入服务端本地发件箱文件（<code className="font-mono">.hidesign-data/mail-outbox.json</code>），请由实例管理员在服务端查阅。
                        </>
                      )}
                    </span>
                  )}
                </div>
                <label className="block">
                  <span className="font-medium text-[#181715]">注册邮箱</span>
                  <input
                    type="email"
                    required
                    autoFocus
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setErr(null);
                    }}
                    placeholder="name@company.com"
                    className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
                  />
                </label>
              </>
            ) : (
              <>
                <div className="rounded-[7px] border border-black/[0.07] bg-[#faf9f6] px-3 py-2 text-[11.5px] leading-relaxed text-[#68665f]">
                  粘贴邮件中的重置令牌（或直接点击邮件中的重置链接）并设置新密码。
                </div>
                <label className="block">
                  <span className="font-medium text-[#181715]">重置令牌</span>
                  <input
                    type="text"
                    required
                    autoFocus
                    value={resetToken}
                    onChange={(e) => {
                      setResetToken(e.target.value);
                      setErr(null);
                    }}
                    placeholder="粘贴邮件中的重置令牌"
                    className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 font-mono text-[11.5px] outline-none focus:border-black/[0.3] focus:bg-white"
                  />
                </label>
                <label className="block">
                  <span className="font-medium text-[#181715]">新密码</span>
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      setErr(null);
                    }}
                    placeholder="至少 6 位字符"
                    className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
                  />
                </label>
                <label className="block">
                  <span className="font-medium text-[#181715]">确认新密码</span>
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={confirmResetPassword}
                    onChange={(e) => {
                      setConfirmResetPassword(e.target.value);
                      setErr(null);
                    }}
                    placeholder="再次输入新密码"
                    className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
                  />
                </label>
              </>
            )}

            {infoNotice && (
              <div className="rounded-[7px] border border-emerald-200/80 bg-emerald-50/75 px-3 py-2 text-[11.5px] leading-relaxed text-emerald-900">
                {t(infoNotice)}
              </div>
            )}
            {err && <div className="text-[11.5px] text-red-600">{t(err)}</div>}

            <button
              type="submit"
              disabled={busy}
              className="mt-2 w-full rounded-[7px] bg-[#181715] py-2 text-[12px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
            >
              {busy ? '处理中...' : mode === 'forgot' ? '发送密码重置邮件' : '确认重置密码'}
            </button>

            <div className="flex items-center justify-between pt-1 text-[11.5px] text-[#68665f]">
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setErr(null);
                  setInfoNotice(null);
                }}
                className="hover:text-[#181715] hover:underline"
              >
                返回登录
              </button>
              {mode === 'forgot' ? (
                <button
                  type="button"
                  onClick={() => {
                    setMode('reset');
                    setErr(null);
                    setInfoNotice(null);
                  }}
                  className="hover:text-[#181715] hover:underline"
                >
                  已有重置令牌？直接重置
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setMode('forgot');
                    setErr(null);
                    setInfoNotice(null);
                  }}
                  className="hover:text-[#181715] hover:underline"
                >
                  重新发送邮件
                </button>
              )}
            </div>
          </form>
        ) : (
          <form onSubmit={handleSubmit} className="mt-4 space-y-3 text-[12px]">
            {infoNotice && (
              <div className="rounded-[7px] border border-emerald-200/80 bg-emerald-50/75 px-3 py-2 text-[11.5px] leading-relaxed text-emerald-900">
                {t(infoNotice)}
              </div>
            )}
            {canRegister ? (
              <div className="grid grid-cols-2 gap-0.5 rounded-[7px] bg-[#f4f3ef] p-[2px]">
                <button
                  type="button"
                  onClick={() => {
                    setMode('login');
                    setErr(null);
                  }}
                  className={`rounded-[5px] py-1 text-[12px] transition ${
                    mode === 'login' ? 'bg-white font-medium text-[#181715] shadow-xs' : 'text-[#68665f]'
                  }`}
                >
                  登录
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMode('register');
                    setErr(null);
                  }}
                  className={`rounded-[5px] py-1 text-[12px] transition ${
                    mode === 'register' ? 'bg-white font-medium text-[#181715] shadow-xs' : 'text-[#68665f]'
                  }`}
                >
                  注册账号
                </button>
              </div>
            ) : (
              <div className="rounded-[7px] border border-black/[0.07] bg-[#faf9f6] px-3 py-2 text-[11.5px] text-[#68665f]">
                当前实例已关闭公开注册，请使用已有账号登录或联系管理员。
              </div>
            )}

            {mode === 'register' && canRegister && caps.isFirstUserBootstrap && (
              <div className="rounded-[7px] border border-emerald-200/80 bg-emerald-50/60 px-3 py-2 text-[11.5px] text-emerald-900">
                初始化管理员：首个注册账号将自动获得管理员权限。
              </div>
            )}

            {mode === 'register' && canRegister && (
              <label className="block">
                <span className="font-medium text-[#181715]">姓名 / 昵称</span>
                <input
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setErr(null);
                  }}
                  placeholder="例如：林溪"
                  className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
                />
              </label>
            )}

            <label className="block">
              <span className="font-medium text-[#181715]">邮箱</span>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setErr(null);
                }}
                placeholder="name@company.com"
                className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
              />
            </label>

            <label className="block">
              <div className="flex items-center justify-between">
                <span className="font-medium text-[#181715]">密码</span>
                {mode === 'login' && (
                  <button
                    type="button"
                    data-hidesign-forgot-password-btn="true"
                    onClick={() => {
                      setMode('forgot');
                      setErr(null);
                      setInfoNotice(null);
                    }}
                    className="text-[11px] font-normal text-[#68665f] hover:text-[#181715] hover:underline"
                  >
                    忘记密码？
                  </button>
                )}
              </div>
              <input
                type="password"
                required
                minLength={6}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setErr(null);
                }}
                placeholder="至少 6 位字符"
                className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
              />
            </label>

            {mode === 'register' && canRegister && showInviteInput && (
              <label className="block">
                <span className="font-medium text-[#181715]">
                  {inviteInputRequired ? '团队邀请码' : '团队 / 空间邀请码（选填）'}
                </span>
                <input
                  type={caps.inviteRequired ? 'password' : 'text'}
                  required={inviteInputRequired}
                  value={inviteCode}
                  onChange={(e) => {
                    setInviteCode(e.target.value);
                    setErr(null);
                  }}
                  placeholder={
                    inviteInputRequired
                      ? '请输入管理员提供的邀请码或空间邀请码'
                      : '如有空间邀请码可填入以直接加入目标空间'
                  }
                  className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 font-mono outline-none focus:border-black/[0.3] focus:bg-white"
                />
              </label>
            )}

            {err && <div className="text-[11.5px] text-red-600">{t(err)}</div>}

            <button
              type="submit"
              disabled={busy}
              className="mt-2 w-full rounded-[7px] bg-[#181715] py-2 text-[12px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
            >
              {busy
                ? '处理中...'
                : mode === 'register' && canRegister
                  ? /^ws-/i.test(inviteCode.trim()) ||
                    (!caps.allowSignup &&
                      !caps.isFirstUserBootstrap &&
                      !caps.inviteRequired &&
                      Boolean(caps.workspaceInviteAvailable))
                    ? '注册并加入受邀空间'
                    : caps.sharedWorkspace
                      ? '注册并加入团队空间'
                      : '注册并创建独立空间'
                  : '登录进入空间'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

export const ShareHandoffModal: React.FC<{
  open: boolean;
  project: ProjectRecord;
  hydrating?: boolean;
  designSystem?: DesignSystemCatalogItem | null;
  designMd: string;
  tokensCss: string;
  brandFontCss?: string;
  workspaceResources?: WorkspaceResourceRecord[];
  brandKits?: WorkspaceBrandKitRecord[];
  onOpenResourceLibrary?: () => void;
  agentBusy?: boolean;
  canShareProject?: boolean;
  canManageComments?: boolean;
  currentUserId?: string;
  onClose: () => void;
  onDigestComments: () => void;
  onUpdateShareSettings?: (input: {
    shareEnabled?: boolean;
    rotateSlug?: boolean;
    pinnedVersionId?: string | null;
    passcode?: string | null;
    expiresAt?: string | null;
    allowComments?: boolean;
    exposeInternalComments?: boolean;
  }) => Promise<void>;
  onResolveComment?: (commentId: string, resolved: boolean) => void;
  onDeleteComment?: (commentId: string) => void;
  onSelectScreenFile?: (filePath: string) => void;
  onFocusComment?: (comment: ProjectRecord['comments'][number]) => void;
  initialTab?: 'share' | 'export' | 'prd' | 'react' | 'vue' | 'html' | 'tokens' | 'mcp';
  onTabChange?: (
    tab: 'share' | 'export' | 'prd' | 'react' | 'vue' | 'html' | 'tokens' | 'mcp'
  ) => void;
}> = ({
  open,
  project: rawProject,
  hydrating,
  designSystem,
  designMd,
  tokensCss,
  brandFontCss = '',
  workspaceResources = [],
  brandKits = [],
  onOpenResourceLibrary,
  agentBusy = false,
  canShareProject = true,
  canManageComments = true,
  currentUserId,
  onClose,
  onDigestComments,
  onUpdateShareSettings,
  onResolveComment,
  onDeleteComment,
  onSelectScreenFile,
  onFocusComment,
  initialTab = 'share',
  onTabChange,
}) => {
  const { locale, isEn, t, localizeNode } = useI18n();
  const isHydrating = Boolean(hydrating ?? rawProject.listSummaryOnly);
  const project = useMemo(() => normalizeProjectScreens(rawProject), [rawProject]);
  const [tab, setTab] = useState<'share' | 'export' | 'prd' | 'react' | 'vue' | 'html' | 'tokens' | 'mcp'>(
    initialTab
  );
  const prevInitialTabRef = useRef(initialTab);
  useEffect(() => {
    if (prevInitialTabRef.current === initialTab) return;
    prevInitialTabRef.current = initialTab;
    if (open) setTab(initialTab);
  }, [initialTab, open]);
  useEffect(() => {
    if (!open) return;
    onTabChange?.(tab);
  }, [open, tab, onTabChange]);
  const [reactCodeMode, setReactCodeMode] = useState<'nextjs' | 'standalone'>('nextjs');
  const [aiTranspiling, setAiTranspiling] = useState(false);
  const [aiOverrideByKey, setAiOverrideByKey] = useState<
    Record<
      string,
      {
        code: string;
        usedAi: boolean;
        childComponents: Array<{ path: string; fileName: string; code: string }>;
      }
    >
  >({});
  const [aiError, setAiError] = useState<string | null>(null);
  const [mintedPatToken, setMintedPatToken] = useState<string | null>(null);
  const [mintedPatId, setMintedPatId] = useState<string | null>(null);
  const [patMintBusy, setPatMintBusy] = useState(false);
  const [patMintError, setPatMintError] = useState<string | null>(null);
  const [mcpPats, setMcpPats] = useState<PersonalAccessTokenSummary[]>([]);
  const [mcpPatsLoading, setMcpPatsLoading] = useState(false);
  const [revokingPatId, setRevokingPatId] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [passcodeDraft, setPasscodeDraft] = useState('');
  const [selectedFilePath, setSelectedFilePath] = useState<string>(
    project.activeScreenFilePath || resolveEntryScreenFilePath(project)
  );
  const [htmlCodeMode, setHtmlCodeMode] = useState<'standalone' | 'raw'>('standalone');
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);

  const prevOpenRef = useRef(false);
  const prevProjectIdRef = useRef(project.id);
  const prevHydratingRef = useRef(isHydrating);
  const userPickedFileRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    const projectChanged = open && prevProjectIdRef.current !== project.id;
    const finishedHydrating = open && prevHydratingRef.current && !isHydrating;
    prevOpenRef.current = open;
    prevProjectIdRef.current = project.id;
    prevHydratingRef.current = isHydrating;
    if (justOpened || projectChanged) {
      userPickedFileRef.current = false;
      setTab(initialTab || 'share');
      setConfirmRotate(false);
      setPasscodeDraft('');
      setAiError(null);
      setPatMintError(null);
      if (projectChanged) {
        setMintedPatToken(null);
        setMintedPatId(null);
      }
    }
    if (justOpened || projectChanged || (finishedHydrating && !userPickedFileRef.current)) {
      setSelectedFilePath(
        project.activeScreenFilePath &&
          (project.activeScreenFilePath in project.files ||
            (isHydrating &&
              project.productGraph.screens.some((s) => s.filePath === project.activeScreenFilePath)))
          ? project.activeScreenFilePath
          : resolveEntryScreenFilePath(project)
      );
    }
  }, [open, isHydrating, project.id, project.activeScreenFilePath, project.files, project.productGraph.screens]);

  const effectiveFilePath =
    selectedFilePath in project.files ||
    (isHydrating && project.productGraph.screens.some((s) => s.filePath === selectedFilePath))
      ? selectedFilePath
      : resolveEntryScreenFilePath(project);
  const isHydratingSelectedScreen = Boolean(
    isHydrating &&
      !(effectiveFilePath in project.files) &&
      ((project.screenCount ?? 0) > 0 || project.productGraph.screens.length > 0)
  );

  useEffect(() => {
    if (open && bodyScrollRef.current) {
      bodyScrollRef.current.scrollTop = 0;
    }
  }, [open, tab, effectiveFilePath]);
  const activeHtml = project.files[effectiveFilePath] || '';
  const licenseGuardWarnings = useMemo(() => {
    if (!open || workspaceResources.length === 0) return [];
    const closure = computeProjectResourceClosure(project, workspaceResources, {
      tokensCss,
      designSystemLinkedResources: designSystem?.linkedResources,
      brandKits,
    });
    return detectLicenseGuardWarnings(closure.resources);
  }, [open, project, workspaceResources, tokensCss, designSystem?.linkedResources, brandKits]);
  const hasInternalDemoDesignSystem = designSystem?.licenseType === 'internal-demo';
  const selectedScreenMeta = project.productGraph.screens.find(
    (s) => s.filePath === effectiveFilePath
  );
  const dsCompactLabel = formatDesignSystemCompactLabel(
    project.productGraph.designSystemSlug,
    designSystem ? [designSystem] : [],
    locale
  );
  const runtimeTokensCss = useMemo(
    () => (brandFontCss ? [tokensCss, brandFontCss].filter(Boolean).join('\n') : tokensCss),
    [tokensCss, brandFontCss]
  );
  const handoffDsOverride = isPrototypeDesignSystemOverridden(project);
  const standaloneHtml = useMemo(
    () =>
      open && activeHtml.trim()
        ? buildStandaloneInlinedHtml(activeHtml, runtimeTokensCss, project.productGraph.tweaks, {
            designSystemOverride: handoffDsOverride,
          })
        : '',
    [open, activeHtml, runtimeTokensCss, project.productGraph.tweaks, handoffDsOverride]
  );
  const reactTsx = useMemo(
    () =>
      open
        ? buildReactTailwindComponent({
            componentName: `${project.slug}-${effectiveFilePath.replace(/\.html$/i, '')}`,
            html: activeHtml,
            tokensCss: runtimeTokensCss,
            tweaks: project.productGraph.tweaks,
            designSystemSlug: project.productGraph.designSystemSlug,
            designSystemLabel: dsCompactLabel,
            designSystemOverride: handoffDsOverride,
          })
        : '',
    [
      open,
      project.slug,
      effectiveFilePath,
      activeHtml,
      runtimeTokensCss,
      project.productGraph.tweaks,
      project.productGraph.designSystemSlug,
      dsCompactLabel,
      handoffDsOverride,
    ]
  );
  const nextJsScreen = useMemo(
    () =>
      open && (tab === 'react' || tab === 'export') && activeHtml.trim()
        ? buildInteractiveNextJsScreen({
            project,
            filePath: effectiveFilePath,
            tokensCss: runtimeTokensCss,
            designSystemLabel: dsCompactLabel,
          })
        : null,
    [open, tab, project, effectiveFilePath, activeHtml, runtimeTokensCss, dsCompactLabel]
  );
  const vue3Screen = useMemo(
    () =>
      open && (tab === 'vue' || tab === 'export') && activeHtml.trim()
        ? buildInteractiveVue3Sfc({
            project,
            filePath: effectiveFilePath,
            tokensCss: runtimeTokensCss,
            designSystemLabel: dsCompactLabel,
            standaloneStyles: true,
          })
        : null,
    [open, tab, project, effectiveFilePath, activeHtml, runtimeTokensCss, dsCompactLabel]
  );
  const prdMarkdown = useMemo(
    () =>
      open && !isHydrating && (tab === 'export' || tab === 'prd')
        ? buildStructuredPrdMarkdown(project, {
            tokensCss,
            designMd,
            designSystemLabel: dsCompactLabel,
            locale,
          })
        : '',
    [open, isHydrating, tab, project, tokensCss, designMd, dsCompactLabel, locale]
  );
  const dtcgTokensJson = useMemo(
    () =>
      open && tab === 'tokens'
        ? buildW3cDtcgTokensJson({
            tokensCss,
            designSystemSlug: project.productGraph.designSystemSlug,
            designSystemName: dsCompactLabel,
            tweaks: project.productGraph.tweaks,
          })
        : '',
    [
      open,
      tab,
      tokensCss,
      project.productGraph.designSystemSlug,
      dsCompactLabel,
      project.productGraph.tweaks,
    ]
  );

  useEffect(() => {
    setAiError(null);
  }, [tab, effectiveFilePath]);

  useEffect(() => {
    if (!open || tab !== 'mcp' || typeof fetch !== 'function') return;
    let cancelled = false;
    setMcpPatsLoading(true);
    fetch('/api/settings/pats', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { tokens?: PersonalAccessTokenSummary[] } | null) => {
        if (cancelled) return;
        if (Array.isArray(json?.tokens)) {
          setMcpPats(json.tokens);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setMcpPatsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, tab]);

  const activeHtmlSig = useMemo(() => {
    let h = 5381;
    for (let i = 0; i < activeHtml.length; i += 1) {
      h = ((h << 5) + h) ^ activeHtml.charCodeAt(i);
    }
    return `${activeHtml.length}:${(h >>> 0).toString(16)}`;
  }, [activeHtml]);
  const reactAiCacheKey = `${project.id}::react-nextjs::${effectiveFilePath}::${activeHtmlSig}`;
  const vueAiCacheKey = `${project.id}::vue3::${effectiveFilePath}::${activeHtmlSig}`;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  const sharePath = `/share/${project.shareSlug}`;
  const fullShareUrl =
    typeof window !== 'undefined' ? `${window.location.origin}${sharePath}` : sharePath;
  const openComments = project.comments.filter((c) => c.status === 'open');
  const currentScreenComments = project.comments.filter(
    (c) =>
      c.filePath === project.activeScreenFilePath ||
      (!c.filePath && project.activeScreenFilePath === 'index.html')
  );
  const otherScreenComments = project.comments.filter(
    (c) =>
      c.filePath !== project.activeScreenFilePath &&
      !(!c.filePath && project.activeScreenFilePath === 'index.html')
  );
  const screenCount = project.productGraph.screens.length;
  const zipUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=zip`;
  const bundleUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=interactive-bundle&locale=${encodeURIComponent(locale)}`;
  const singleHtmlUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=single-html&file=${encodeURIComponent(effectiveFilePath)}`;
  const reactUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=react-tailwind&file=${encodeURIComponent(effectiveFilePath)}`;
  const nextJsZipUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=nextjs-zip`;
  const vue3ZipUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=vue3-zip`;
  const specPdfUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=spec-pdf&locale=${encodeURIComponent(locale)}`;
  const prdMarkdownUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=prd-markdown&locale=${encodeURIComponent(locale)}`;
  const projectArchiveUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=hidesign-json`;
  const dtcgTokensUrl = `/api/projects/${encodeURIComponent(project.id)}/export?format=dtcg-tokens`;
  const liveMcpEndpointUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/mcp`
      : 'http://localhost:3000/api/mcp';
  const displayPatForSnippet = mintedPatToken || 'hd_pat_<YOUR_PERSONAL_ACCESS_TOKEN>';
  const cursorMcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        hidesign: {
          type: 'http',
          url: liveMcpEndpointUrl,
          headers: {
            Authorization: `Bearer ${displayPatForSnippet}`,
          },
        },
      },
    },
    null,
    2
  );
  const claudeMcpCliCmd = `claude mcp add --transport http hidesign "${liveMcpEndpointUrl}" --header "Authorization: Bearer ${displayPatForSnippet}"`;

  const handleRunAiTranspile = async (framework: 'react-nextjs' | 'vue3') => {
    if (!canShareProject) return;
    if (framework === 'react-nextjs' && reactCodeMode !== 'nextjs') {
      setReactCodeMode('nextjs');
    }
    setAiError(null);
    setAiTranspiling(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(project.id)}/export/ai-transpile`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ framework, filePath: effectiveFilePath }),
        }
      );
      const json = (await res.json().catch(() => ({}))) as {
        code?: string;
        usedAi?: boolean;
        childComponents?: Array<{ fileName?: string; code?: string }>;
        error?: string;
      };
      if (!res.ok || !json.code) {
        setAiError(json.error || 'AI 组件化转译失败');
        return;
      }
      if (!json.usedAi) {
        setAiError('当前尚未配置在线模型或本地 CLI，已展示确定性 AST 状态机转译结果');
      }
      const ext = framework === 'vue3' ? '.vue' : '.tsx';
      const compDir = framework === 'vue3' ? 'vue/src/components' : 'nextjs/components';
      const seenChildPaths = new Set<string>();
      const normalizedChildren = Array.isArray(json.childComponents)
        ? json.childComponents
            .filter(
              (c): c is { fileName: string; code: string } =>
                Boolean(
                  c &&
                    typeof c.fileName === 'string' &&
                    c.fileName.trim() &&
                    typeof c.code === 'string' &&
                    c.code.trim()
                )
            )
            .map((c, idx) => {
              const base =
                c.fileName
                  .trim()
                  .replace(/^.*[\\/]/, '')
                  .replace(/\.(?:tsx|vue)$/i, '')
                  .replace(/[^a-zA-Z0-9_-]/g, '') || `ChildComponent${idx + 1}`;
              let stem = base;
              let seq = 2;
              while (seenChildPaths.has(`${compDir}/${stem}${ext}`)) {
                stem = `${base}${seq}`;
                seq += 1;
              }
              const fileName = `${stem}${ext}`;
              const fullPath = `${compDir}/${fileName}`;
              seenChildPaths.add(fullPath);
              return {
                path: fullPath,
                fileName,
                code: c.code,
              };
            })
        : [];
      setAiOverrideByKey((prev) => ({
        ...prev,
        [`${project.id}::${framework}::${effectiveFilePath}::${activeHtmlSig}`]: {
          code: json.code!,
          usedAi: Boolean(json.usedAi),
          childComponents: normalizedChildren,
        },
      }));
    } catch {
      setAiError('网络异常，AI 组件化转译失败');
    } finally {
      setAiTranspiling(false);
    }
  };

  const handleMintQuickMcpPat = async () => {
    setPatMintError(null);
    setPatMintBusy(true);
    try {
      const res = await fetch('/api/settings/pats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `MCP Handoff (${project.name.slice(0, 28)})`,
          scopes: canShareProject ? ['read', 'write'] : ['read'],
          expiresInDays: 90,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        token?: string;
        summary?: PersonalAccessTokenSummary;
        error?: string;
      };
      if (!res.ok || !json.token) {
        setPatMintError(json.error || '生成个人访问令牌失败');
        return;
      }
      setMintedPatToken(json.token);
      setMintedPatId(json.summary?.id || null);
      if (json.summary) {
        setMcpPats((prev) => [json.summary!, ...prev.filter((p) => p.id !== json.summary!.id)]);
      }
    } catch {
      setPatMintError('网络异常，生成个人访问令牌失败');
    } finally {
      setPatMintBusy(false);
    }
  };

  const handleRevokeMcpPat = async (patId: string) => {
    setPatMintError(null);
    setRevokingPatId(patId);
    try {
      const res = await fetch(`/api/settings/pats/${encodeURIComponent(patId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        setPatMintError(json.error || '撤销个人访问令牌失败');
        return;
      }
      setMcpPats((prev) =>
        prev.map((p) => (p.id === patId ? { ...p, revokedAt: new Date().toISOString() } : p))
      );
      if (mintedPatId === patId) {
        setMintedPatToken(null);
        setMintedPatId(null);
      }
    } catch {
      setPatMintError('撤销个人访问令牌失败');
    } finally {
      setRevokingPatId(null);
    }
  };

  const mcpPack = JSON.stringify(
    {
      protocol: 'hidesign-handoff/v1',
      derivedFrom: 'nexu-io/open-design (Apache-2.0)',
      project: {
        id: project.id,
        name: project.name,
        slug: project.slug,
        brief: project.productGraph.brief,
      },
      designSystem: project.productGraph.designSystemSlug,
      prototypeConfig: project.productGraph.prototypeConfig,
      entryFilePath: resolveEntryScreenFilePath(project),
      tweaks: project.productGraph.tweaks,
      screens: project.productGraph.screens,
      files: Object.keys(project.files),
    },
    null,
    2
  );

  const copy = (k: string, text: string) => {
    void copyTextToClipboard(text);
    setCopied(k);
    setTimeout(() => setCopied(null), 1600);
  };

  const download = (name: string, content: string, type = 'text/plain;charset=utf-8') => {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  };

  const hasExportableHtml = activeHtml.trim().length > 0;
  const displayedHtml = htmlCodeMode === 'standalone' ? standaloneHtml : activeHtml;

  const openPrintPdfView = () => {
    if (!hasExportableHtml) return;
    const printable = buildStandaloneInlinedHtml(
      activeHtml,
      runtimeTokensCss,
      project.productGraph.tweaks
    );
    const printFidelityStyle =
      '<style id="hidesign-print-fidelity">@media print { *, *::before, *::after { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; } }</style>';
    const autoPrintScript =
      '<script>window.addEventListener("load",function(){setTimeout(function(){window.print();},320);});</script>';
    const withPrintStyle = /<\/head>/i.test(printable)
      ? printable.replace(/<\/head>/i, `${printFidelityStyle}</head>`)
      : `${printFidelityStyle}${printable}`;
    const withPrint = /<\/body>/i.test(withPrintStyle)
      ? withPrintStyle.replace(/<\/body>/i, `${autoPrintScript}</body>`)
      : `${withPrintStyle}${autoPrintScript}`;
    const blob = new Blob([withPrint], { type: 'text/html;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    const win = window.open(blobUrl, '_blank');
    if (!win) {
      // Fallback if popups are blocked: trigger direct standalone HTML download
      download(`${project.slug}-${effectiveFilePath.replace(/\.html$/i, '')}-printable.html`, printable, 'text/html;charset=utf-8');
    }
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  };

  const renderCommentRow = (c: ProjectRecord['comments'][number], showJump: boolean) => {
    const resolved = c.status === 'resolved_by_agent';
    const screenTitle = project.productGraph.screens.find((s) => s.filePath === c.filePath)?.title;
    return (
      <div
        key={c.id}
        className="flex items-start justify-between gap-3 p-3 text-[12px] [contain:layout_style_paint]"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-[#181715]">
              <RawText>{formatCollaboratorDisplayName(c.author, locale)}</RawText>
            </span>
            <span className="truncate font-mono text-[10.5px] text-[#8a8880]">
              <RawText>{screenTitle ? `${screenTitle} (${c.filePath})` : c.filePath}</RawText> · <RawText>{formatCommentElementLabel(c.elementLabel, locale)}</RawText>
            </span>
          </div>
          <p className={`mt-1 ${resolved ? 'text-[#8a8880] line-through' : 'text-[#3d3c37]'}`}>
            <CommentBodyWithMentions body={c.body} mentions={c.mentions} />
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {(onFocusComment || (showJump && onSelectScreenFile && c.filePath in project.files)) && (
            <button
              type="button"
              onClick={() => {
                if (onFocusComment) {
                  onFocusComment(c);
                } else if (onSelectScreenFile) {
                  onSelectScreenFile(c.filePath);
                }
                onClose();
              }}
              className="rounded border border-black/[0.1] bg-white px-1.5 py-0.5 text-[10.5px] text-[#3d3c37] hover:bg-[#f4f3ef] hover:text-[#181715]"
            >
              跳转
            </button>
          )}
          {canManageComments && onResolveComment ? (
            <button
              type="button"
              onClick={() => onResolveComment(c.id, !resolved)}
              className={`rounded border border-transparent px-1.5 py-0.5 text-[10.5px] transition ${
                resolved
                  ? 'bg-[#f4f3ef] text-[#68665f] hover:bg-black/[0.08] hover:text-[#181715]'
                  : 'bg-amber-50 text-amber-800 hover:bg-amber-100'
              }`}
              title={resolved ? '点击重新打开批注' : '点击标记为已解决'}
            >
              {resolved ? '已解决 · 重开' : '待处理 · 标已解'}
            </button>
          ) : (
            <span
              className={`rounded border border-transparent px-1.5 py-0.5 text-[10.5px] ${
                resolved ? 'bg-[#f4f3ef] text-[#68665f]' : 'bg-amber-50 text-amber-800'
              }`}
            >
              {resolved ? '已解决' : '待处理'}
            </span>
          )}
          {onDeleteComment &&
            (canManageComments || Boolean(currentUserId && c.authorUserId === currentUserId)) && (
            <button
              type="button"
              onClick={() => onDeleteComment(c.id)}
              className="rounded p-1 text-[#8a8880] hover:bg-red-50 hover:text-red-600"
              title="删除批注"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>
    );
  };

  return localizeNode(
    <div
      className="od-safe-modal-overlay fixed inset-0 z-50 grid place-items-center bg-black/35 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="分享与交付"
        onClick={(e) => e.stopPropagation()}
        className="od-modal-max-h flex max-h-[84vh] w-full max-w-5xl flex-col overflow-hidden rounded-[10px] border border-black/[0.12] bg-white shadow-[0_18px_48px_rgba(24,23,21,0.16)]"
      >
        <div className="flex items-center justify-between border-b border-black/[0.06] px-4 py-3 sm:px-5 sm:py-3.5">
          <h2 className="text-[14.5px] font-medium text-[#181715]">分享与交付</h2>
          <button onClick={onClose} className="shrink-0 rounded p-1.5 text-[#8a8880] hover:bg-black/[0.04]">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-4 py-2 text-[12px] sm:px-5">
          <div className="no-scrollbar -m-1 flex max-w-full items-center gap-1 overflow-x-auto p-1">
            {(
              [
                { id: 'share', label: isEn ? 'Link & Review' : '公开链接与批注' },
                { id: 'export', label: isEn ? 'Export Bundles' : '多格式打包导出' },
                { id: 'prd', label: isEn ? 'PRD & Spec PDF' : 'PRD & 规格 PDF' },
                { id: 'react', label: 'React / Next.js' },
                { id: 'vue', label: 'Vue 3 SFC' },
                { id: 'html', label: isEn ? 'HTML Source' : 'HTML 源码' },
                { id: 'tokens', label: isEn ? 'DESIGN.md & CSS' : 'DESIGN.md & tokens.css' },
                { id: 'mcp', label: 'MCP 清单' },
              ] as const
            ).map((tItem) => (
              <button
                key={tItem.id}
                onClick={(e) => {
                  setTab(tItem.id);
                  e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                }}
                className={`shrink-0 whitespace-nowrap rounded-[6px] px-2 py-1 text-[11.5px] transition ${
                  tab === tItem.id
                    ? 'bg-[#181715] font-medium text-white'
                    : 'text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
                }`}
              >
                {tItem.label}
              </button>
            ))}
          </div>

          {screenCount > 0 && (tab === 'export' || tab === 'react' || tab === 'vue' || tab === 'html') && (
            <div className="relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[6px] border border-black/[0.1] bg-white px-2.5 py-1 text-[11.5px] text-[#181715] hover:border-black/[0.22]">
              <span className="text-[#8a8880]">{isEn ? 'Screen:' : '目标页面:'}</span>
              <span className="max-w-[148px] truncate font-medium">
                <RawText>{selectedScreenMeta?.title || effectiveFilePath}</RawText>
              </span>
              <ChevronDown className="h-3 w-3 shrink-0 text-[#8a8880]" />
              <select
                aria-label="选择导出或预览的目标页面"
                value={effectiveFilePath}
                onChange={(e) => {
                  userPickedFileRef.current = true;
                  setSelectedFilePath(e.target.value);
                }}
                className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              >
                {project.productGraph.screens.map((scr) => (
                  <option key={scr.filePath} value={scr.filePath} data-i18n-raw="true">
                    {`${scr.title} (${scr.filePath})`}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div ref={bodyScrollRef} className="thin-scroll flex-1 overflow-y-auto p-5">
          {(tab === 'share' || tab === 'export' || tab === 'react' || tab === 'vue') &&
            (licenseGuardWarnings.length > 0 || hasInternalDemoDesignSystem) && (
              <div
                data-hidesign-license-guard="true"
                className="mb-4 flex flex-wrap items-start justify-between gap-3 rounded-[8px] border border-amber-300/70 bg-amber-50/55 px-3.5 py-2.5 text-[11.5px] text-[#3d3c37]"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1.5 font-medium text-[#181715]">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                    <span>商用授权合规提醒（含仅限内部原型演示资源）</span>
                  </div>
                  <div className="text-[11px] leading-relaxed text-[#57554e]">
                    {isEn ? (
                      <>
                        This project currently references assets marked{' '}
                        <span className="font-medium text-[#181715]">Internal Demo Only</span>. Replace them with licensed commercial fonts/graphics before public release or production deployment:
                      </>
                    ) : (
                      <>
                        当前项目引用了标记为「仅限内部原型演示」的参考字体或提炼图形，对外公开或交付生产代码前建议替换为已获商用授权的正式资产：
                      </>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {hasInternalDemoDesignSystem && designSystem && (
                      <span className="inline-flex items-center gap-1 rounded bg-white/80 px-1.5 py-0.5 font-mono text-[10.5px] text-[#181715]">
                        <RawText>{`${designSystem.name} (${designSystem.slug})`}</RawText>
                      </span>
                    )}
                    {licenseGuardWarnings.map((item) => (
                      <span
                        key={item.id}
                        className="inline-flex items-center gap-1 rounded bg-white/80 px-1.5 py-0.5 font-mono text-[10.5px] text-[#181715]"
                      >
                        <RawText>{`${item.name} (${item.uri})`}</RawText>
                      </span>
                    ))}
                  </div>
                </div>
                {onOpenResourceLibrary && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenResourceLibrary();
                    }}
                    className="shrink-0 rounded-[6px] border border-black/[0.12] bg-white px-2.5 py-1 text-[11px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                  >
                    前往资源库替换
                  </button>
                )}
              </div>
            )}
          {tab === 'share' && (
            <div className="space-y-5">
              <div className="rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-[#181715]">
                    <span>公开评审链接</span>
                    <InfoTip
                      size="xs"
                      label="公开评审链接说明"
                      content="默认私密关闭。开启后访客无需登录即可交互体验原型并留评，可随时关闭或重置链接使旧地址立即失效。"
                    />
                    <span
                      data-hidesign-share-status={project.shareEnabled === true ? 'enabled' : 'disabled'}
                      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-normal ${
                        project.shareEnabled === true
                          ? 'bg-emerald-50 text-emerald-800'
                          : 'bg-black/[0.06] text-[#68665f]'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          project.shareEnabled === true ? 'bg-[#15803d]' : 'bg-[#9c9a92]'
                        }`}
                      />
                      {project.shareEnabled === true ? '已开启公开访问' : '未开启（仅工作区可见）'}
                    </span>
                  </div>

                  {canShareProject && onUpdateShareSettings && (
                    <div className="flex items-center gap-1.5">
                      {project.shareEnabled === true && (
                        !confirmRotate ? (
                          <button
                            type="button"
                            disabled={shareBusy}
                            onClick={() => setConfirmRotate(true)}
                            className="inline-flex items-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2.5 py-1 text-[11.5px] text-[#57554e] hover:bg-[#f4f3ef] hover:text-[#181715] disabled:opacity-40"
                            title="生成全新高熵随机地址，旧链接立即失效"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>重置链接</span>
                          </button>
                        ) : (
                          <div className="inline-flex items-center gap-1 rounded-[6px] border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-900">
                            <span>旧链接将立即失效，确认？</span>
                            <button
                              type="button"
                              disabled={shareBusy}
                              onClick={async () => {
                                setShareBusy(true);
                                try {
                                  await onUpdateShareSettings({ rotateSlug: true });
                                  setConfirmRotate(false);
                                } finally {
                                  setShareBusy(false);
                                }
                              }}
                              className="rounded bg-[#181715] px-1.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-[#2e2c29]"
                            >
                              确认重置
                            </button>
                            <button
                              type="button"
                              disabled={shareBusy}
                              onClick={() => setConfirmRotate(false)}
                              className="rounded px-1 py-0.5 text-[10.5px] text-[#68665f] hover:bg-black/[0.05]"
                            >
                              取消
                            </button>
                          </div>
                        )
                      )}

                      <button
                        type="button"
                        disabled={shareBusy}
                        data-hidesign-share-toggle="true"
                        onClick={async () => {
                          setShareBusy(true);
                          setConfirmRotate(false);
                          try {
                            await onUpdateShareSettings({
                              shareEnabled: project.shareEnabled !== true,
                            });
                          } finally {
                            setShareBusy(false);
                          }
                        }}
                        className={`inline-flex items-center gap-1.5 rounded-[6px] px-2.5 py-1 text-[11.5px] font-medium transition disabled:opacity-40 ${
                          project.shareEnabled === true
                            ? 'border border-black/[0.12] bg-white text-[#3d3c37] hover:bg-red-50 hover:border-red-200 hover:text-red-700'
                            : 'bg-[#181715] text-white hover:bg-[#2e2c29]'
                        }`}
                      >
                        <Globe className="h-3 w-3" />
                        <span>
                          {shareBusy
                            ? '更新中...'
                            : project.shareEnabled === true
                              ? '关闭公开链接'
                              : '开启公开链接'}
                        </span>
                      </button>
                    </div>
                  )}
                </div>

                {project.shareEnabled === true ? (
                  <div className="mt-2.5 space-y-3">
                    <div className="flex flex-wrap gap-2">
                      <input
                        readOnly
                        value={fullShareUrl}
                        className="min-w-[240px] flex-1 rounded-[7px] border border-black/[0.1] bg-white px-3 py-1.5 font-mono text-[11.5px] text-[#3d3c37]"
                      />
                      <button
                        type="button"
                        onClick={() => copy('share', fullShareUrl)}
                        className="inline-flex items-center gap-1.5 rounded-[7px] border border-transparent bg-[#181715] px-3 py-1.5 text-[12px] font-medium text-white hover:bg-[#2e2c29]"
                      >
                        {copied === 'share' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                        {copied === 'share' ? '已复制' : '复制'}
                      </button>
                      <a
                        href={sharePath}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white px-3 py-1.5 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                      >
                        打开 <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    </div>

                    {canShareProject && onUpdateShareSettings && (
                      <div
                        data-hidesign-share-controls="true"
                        className="rounded-[8px] border border-black/[0.08] bg-white p-3 text-[11.5px]"
                      >
                        <div className="mb-2.5 text-[11.5px] font-medium text-[#181715]">
                          分享访问与隐私管控
                        </div>
                        <div className="grid gap-2.5 sm:grid-cols-2">
                          <div>
                            <label className="mb-1 block text-[11px] text-[#68665f]">
                              分享版本内容
                            </label>
                            {(() => {
                              const protoVersions = project.versions
                                .filter((v) => v.kind === 'prototype_html')
                                .slice()
                                .reverse();
                              const activePin = project.shareConfig?.pinnedVersionId || '';
                              const pinnedVer = activePin
                                ? protoVersions.find((v) => v.id === activePin)
                                : undefined;
                              return (
                                <div className="relative flex items-center justify-between gap-1.5 rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[11.5px] text-[#181715] hover:border-black/[0.22]">
                                  <span className="truncate">
                                    {pinnedVer ? (
                                      <RawText>{`${localizeSystemVersionLabel(pinnedVer.label, locale) || pinnedVer.id} (${pinnedVer.filePath || 'index.html'})`}</RawText>
                                    ) : (
                                      '跟随实时最新画布（默认）'
                                    )}
                                  </span>
                                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#8a8880]" />
                                  <select
                                    aria-label="分享版本内容"
                                    disabled={shareBusy}
                                    value={activePin}
                                    onChange={async (e) => {
                                      const nextPin = e.target.value || null;
                                      setShareBusy(true);
                                      try {
                                        await onUpdateShareSettings({ pinnedVersionId: nextPin });
                                      } finally {
                                        setShareBusy(false);
                                      }
                                    }}
                                    className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                                  >
                                    <option value="">跟随实时最新画布（默认）</option>
                                    {protoVersions.map((v) => (
                                      <option key={v.id} value={v.id} data-i18n-raw="true">
                                        {`${localizeSystemVersionLabel(v.label, locale) || v.id} (${v.filePath || 'index.html'})`}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              );
                            })()}
                          </div>

                          <div>
                            <label className="mb-1 block text-[11px] text-[#68665f]">
                              链接有效期
                              {project.shareConfig?.expiresAt && (
                                <span className="ml-1.5 font-mono text-[10px] text-[#8a8880]">
                                  <RawText>
                                    {`(${new Date(project.shareConfig.expiresAt).toLocaleDateString(
                                      isEn ? 'en-US' : 'zh-CN'
                                    )})`}
                                  </RawText>
                                </span>
                              )}
                            </label>
                            <div className="relative flex items-center justify-between gap-1.5 rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1.5 text-[11.5px] text-[#181715] hover:border-black/[0.22]">
                              <span className="truncate">
                                {project.shareConfig?.expiresAt ? (
                                  <RawText>
                                    {isEn
                                      ? `Expires ${new Date(project.shareConfig.expiresAt).toLocaleString('en-US')}`
                                      : `到期：${new Date(project.shareConfig.expiresAt).toLocaleString('zh-CN')}`}
                                  </RawText>
                                ) : (
                                  '永久有效'
                                )}
                              </span>
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#8a8880]" />
                              <select
                                aria-label="链接有效期"
                                disabled={shareBusy}
                                value={project.shareConfig?.expiresAt ? 'custom' : 'never'}
                                onChange={async (e) => {
                                  const val = e.target.value;
                                  if (val === 'custom') return;
                                  const hours =
                                    val === '24h' ? 24 : val === '7d' ? 24 * 7 : val === '30d' ? 24 * 30 : 0;
                                  const nextExpires =
                                    hours > 0
                                      ? new Date(Date.now() + hours * 3600 * 1000).toISOString()
                                      : null;
                                  setShareBusy(true);
                                  try {
                                    await onUpdateShareSettings({ expiresAt: nextExpires });
                                  } finally {
                                    setShareBusy(false);
                                  }
                                }}
                                className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                              >
                                <option value="never">永久有效</option>
                                <option value="24h">24 小时后过期</option>
                                <option value="7d">7 天后过期</option>
                                <option value="30d">30 天后过期</option>
                                {project.shareConfig?.expiresAt && (
                                  <option value="custom" data-i18n-raw="true">
                                    {isEn
                                      ? `Expires ${new Date(project.shareConfig.expiresAt).toLocaleString('en-US')}`
                                      : `到期：${new Date(project.shareConfig.expiresAt).toLocaleString('zh-CN')}`}
                                  </option>
                                )}
                              </select>
                            </div>
                          </div>
                        </div>

                        <div className="mt-2.5">
                          <div className="mb-1 flex items-center justify-between text-[11px] text-[#68665f]">
                            <span>访问口令保护</span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] ${
                                project.shareConfig?.hasPasscode
                                  ? 'bg-emerald-50 text-emerald-800'
                                  : 'bg-[#f4f3ef] text-[#68665f]'
                              }`}
                            >
                              {project.shareConfig?.hasPasscode ? '已启用口令' : '未设口令'}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            <input
                              type="password"
                              value={passcodeDraft}
                              onChange={(e) => setPasscodeDraft(e.target.value)}
                              placeholder={
                                project.shareConfig?.hasPasscode
                                  ? '设置新口令以替换现有口令'
                                  : '输入新访问口令'
                              }
                              className="min-w-[180px] flex-1 rounded-[6px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1 text-[11.5px] text-[#181715]"
                            />
                            <button
                              type="button"
                              disabled={shareBusy || !passcodeDraft.trim()}
                              onClick={async () => {
                                const code = passcodeDraft.trim();
                                if (!code) return;
                                setShareBusy(true);
                                try {
                                  await onUpdateShareSettings({ passcode: code });
                                  setPasscodeDraft('');
                                } finally {
                                  setShareBusy(false);
                                }
                              }}
                              className="rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
                            >
                              保存口令
                            </button>
                            {project.shareConfig?.hasPasscode && (
                              <button
                                type="button"
                                disabled={shareBusy}
                                onClick={async () => {
                                  setShareBusy(true);
                                  try {
                                    await onUpdateShareSettings({ passcode: null });
                                    setPasscodeDraft('');
                                  } finally {
                                    setShareBusy(false);
                                  }
                                }}
                                className="rounded-[6px] border border-black/[0.12] bg-white px-2.5 py-1 text-[11px] text-[#57554e] hover:bg-[#f4f3ef] disabled:opacity-40"
                              >
                                清除口令
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-black/[0.06] pt-2.5">
                          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#3d3c37]">
                            <input
                              type="checkbox"
                              disabled={shareBusy}
                              checked={project.shareConfig?.allowComments !== false}
                              onChange={async (e) => {
                                const nextVal = e.target.checked;
                                setShareBusy(true);
                                try {
                                  await onUpdateShareSettings({ allowComments: nextVal });
                                } finally {
                                  setShareBusy(false);
                                }
                              }}
                              className="h-3.5 w-3.5 accent-[#181715]"
                            />
                            <span>允许外部访客留评批注</span>
                          </label>

                          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[#3d3c37]">
                            <input
                              type="checkbox"
                              disabled={shareBusy}
                              checked={project.shareConfig?.exposeInternalComments === true}
                              onChange={async (e) => {
                                const nextVal = e.target.checked;
                                setShareBusy(true);
                                try {
                                  await onUpdateShareSettings({ exposeInternalComments: nextVal });
                                } finally {
                                  setShareBusy(false);
                                }
                              }}
                              className="h-3.5 w-3.5 accent-[#181715]"
                            />
                            <span>在公开分享页展示团队内部批注</span>
                          </label>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="mt-2 text-[11.5px] leading-relaxed text-[#68665f]">
                    {canShareProject
                      ? '当前公开分享处于关闭状态，外部访客无法通过链接访问该项目。点击右上角「开启公开链接」即可生成带高熵随机令牌的公开评审地址。'
                      : '当前公开分享处于关闭状态，外部访客无法通过链接访问该项目（仅编辑者及以上角色可管理分享设置）。'}
                  </p>
                )}
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <h3 className="text-[13px] font-medium text-[#181715]">画布与访客批注</h3>
                    <InfoTip
                      size="xs"
                      label="批注说明"
                      content="在原型工具栏点击「图钉」，或通过公开链接均可针对页面元素留评。"
                    />
                    <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 font-mono text-[10px] font-normal text-[#68665f]">
                      {openComments.length} 待处理
                    </span>
                  </div>
                  {canManageComments && openComments.length > 0 && (
                    <button
                      type="button"
                      disabled={agentBusy}
                      onClick={() => {
                        onDigestComments();
                        onClose();
                      }}
                      className="rounded-[6px] bg-[#181715] px-3 py-1 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
                    >
                      {agentBusy
                        ? '处理中...'
                        : project.activeStage !== 'prototype'
                          ? '切至「3 原型」批量消化批注'
                          : '批量消化批注'}
                    </button>
                  )}
                </div>

                {isHydrating && project.comments.length === 0 ? (
                  <div className="rounded-[8px] border border-dashed border-black/[0.1] p-5 text-center text-[12px] text-[#8a8880]">
                    正在加载批注...
                  </div>
                ) : project.comments.length === 0 ? (
                  <div className="rounded-[8px] border border-dashed border-black/[0.1] p-5 text-center text-[12px] text-[#8a8880]">
                    暂无批注
                  </div>
                ) : screenCount > 1 ? (
                  <div className="space-y-3">
                    {currentScreenComments.length > 0 && (
                      <div>
                        <div className="mb-1.5 text-[11px] font-medium text-[#68665f]">
                          {isEn ? (
                            <>
                              Current screen (
                              <RawText>
                                {project.productGraph.screens.find((s) => s.filePath === project.activeScreenFilePath)?.title || project.activeScreenFilePath}
                              </RawText>{' '}
                              · {currentScreenComments.length})
                            </>
                          ) : (
                            <>
                              当前页（
                              <RawText>
                                {project.productGraph.screens.find((s) => s.filePath === project.activeScreenFilePath)?.title || project.activeScreenFilePath}
                              </RawText>{' '}
                              · {currentScreenComments.length} 条）
                            </>
                          )}
                        </div>
                        <div className="divide-y divide-black/[0.06] rounded-[8px] border border-black/[0.08]">
                          {currentScreenComments.map((c) => renderCommentRow(c, false))}
                        </div>
                      </div>
                    )}
                    {otherScreenComments.length > 0 && (
                      <div>
                        <div className="mb-1.5 text-[11px] font-medium text-[#68665f]">
                          其他页面（{otherScreenComments.length} 条）
                        </div>
                        <div className="divide-y divide-black/[0.06] rounded-[8px] border border-black/[0.08]">
                          {otherScreenComments.map((c) => renderCommentRow(c, true))}
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="divide-y divide-black/[0.06] rounded-[8px] border border-black/[0.08]">
                    {project.comments.map((c) => renderCommentRow(c, false))}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'export' && (
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <Archive className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">完整工程 ZIP</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    {screenCount} 页离线可跳转 HTML、React 组件{screenCount >= 2 ? '（含 AppRouter.tsx）' : ''}、DESIGN.md 与 tokens.css
                  </p>
                </div>
                <a
                  href={zipUrl}
                  download
                  className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] bg-[#181715] py-2 text-[12px] font-medium text-white hover:bg-[#2e2c29]"
                >
                  <Download className="h-3.5 w-3.5" /> 下载 .zip
                </a>
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <Layers className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">
                    {screenCount >= 2 ? '单文件交互多页包' : '单文件交互演示包'}
                  </h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    {screenCount >= 2
                      ? `将全部 ${screenCount} 个页面打包为单个离线 HTML，直接双击即可交互演示与切换视图态`
                      : '打包为带视图态与明暗切换栏的单个离线交互演示 HTML，直接双击打开'}
                  </p>
                </div>
                {screenCount > 0 ? (
                  <a
                    href={bundleUrl}
                    download
                    className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.15] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                  >
                    <Download className="h-3.5 w-3.5" /> {screenCount >= 2 ? '下载多页演示包' : '下载交互演示包'}
                  </a>
                ) : (
                  <span className="mt-4 inline-flex w-full cursor-not-allowed items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.08] bg-[#f4f3ef] py-2 text-[12px] text-[#8e8c84]">
                    暂无页面可导出
                  </span>
                )}
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <Layers className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">Next.js 15 交互工程</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    真实 useState 状态机、拆分子组件、共享 Store 与 App Router 多页路由工程包
                  </p>
                </div>
                {hasExportableHtml ? (
                  <a
                    href={nextJsZipUrl}
                    download
                    data-hidesign-export-nextjs-zip="true"
                    className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.15] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                  >
                    <Download className="h-3.5 w-3.5" /> 下载 Next.js ZIP
                  </a>
                ) : (
                  <span className="mt-4 inline-flex w-full cursor-not-allowed items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.08] bg-[#f4f3ef] py-2 text-[12px] text-[#8e8c84]">
                    暂无页面可导出
                  </span>
                )}
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <Layers className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">Vue 3 交互工程</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    Vue 3 &lt;script setup lang=&quot;ts&quot;&gt; 单文件组件、ref/v-model 状态与 Vue Router 4 工程包
                  </p>
                </div>
                {hasExportableHtml ? (
                  <a
                    href={vue3ZipUrl}
                    download
                    data-hidesign-export-vue3-zip="true"
                    className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.15] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                  >
                    <Download className="h-3.5 w-3.5" /> 下载 Vue 3 ZIP
                  </a>
                ) : (
                  <span className="mt-4 inline-flex w-full cursor-not-allowed items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.08] bg-[#f4f3ef] py-2 text-[12px] text-[#8e8c84]">
                    暂无页面可导出
                  </span>
                )}
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <Code2 className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">React + Tailwind</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    {isEn ? (
                      <>
                        Export &ldquo;<RawText>{selectedScreenMeta?.title || effectiveFilePath}</RawText>&rdquo; as a standalone .tsx component
                      </>
                    ) : (
                      <>
                        导出「<RawText>{selectedScreenMeta?.title || effectiveFilePath}</RawText>」为独立 .tsx 组件
                      </>
                    )}
                  </p>
                </div>
                {hasExportableHtml ? (
                  <a
                    href={reactUrl}
                    download
                    className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.15] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                  >
                    <Download className="h-3.5 w-3.5" /> 下载 .tsx
                  </a>
                ) : (
                  <span className="mt-4 inline-flex w-full cursor-not-allowed items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.08] bg-[#f4f3ef] py-2 text-[12px] text-[#8e8c84]">
                    暂无页面可导出
                  </span>
                )}
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <FileCode2 className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">单页离线 HTML</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    内联 tokens.css 与离线导航脚本（{effectiveFilePath}）
                  </p>
                </div>
                {hasExportableHtml ? (
                  <a
                    href={singleHtmlUrl}
                    download
                    className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.15] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                  >
                    <Download className="h-3.5 w-3.5" /> 下载 HTML
                  </a>
                ) : (
                  <span className="mt-4 inline-flex w-full cursor-not-allowed items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.08] bg-[#f4f3ef] py-2 text-[12px] text-[#8e8c84]">
                    暂无页面可导出
                  </span>
                )}
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <Printer className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">多页产品规格 PDF</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    合并产品简报、线框全图、全部页面明暗双主题视口与批注清单的带书签矢量 PDF
                  </p>
                </div>
                <a
                  href={specPdfUrl}
                  download
                  data-hidesign-export-spec-pdf="true"
                  className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.15] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                >
                  <Download className="h-3.5 w-3.5" /> 下载规格 PDF
                </a>
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <FileText className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">飞书 / Notion PRD</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    结构化 Markdown 需求与交互规格（含页面跳转矩阵与批注待办清单），一键粘贴至飞书文档或 Notion
                  </p>
                </div>
                <div className="mt-4 flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isHydrating || !prdMarkdown}
                    onClick={() => copy('prd-bundle', prdMarkdown)}
                    data-hidesign-copy-prd="true"
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-[7px] border border-black/[0.15] bg-white px-2.5 py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef] disabled:opacity-45"
                  >
                    {copied === 'prd-bundle' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied === 'prd-bundle' ? '已复制' : '复制 PRD'}
                  </button>
                  <a
                    href={prdMarkdownUrl}
                    download
                    className="inline-flex items-center justify-center gap-1 rounded-[7px] border border-black/[0.12] bg-white px-2.5 py-2 text-[12px] text-[#3d3c37] hover:bg-[#f4f3ef]"
                    title="下载 Markdown PRD 文件"
                  >
                    <Download className="h-3.5 w-3.5" /> .md
                  </a>
                </div>
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <FileJson className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">W3C DTCG .tokens.json</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    标准 W3C Design Tokens Community Group 格式（含明暗双主题与别名引用），适配 Figma Tokens Studio 与 Style Dictionary
                  </p>
                </div>
                <a
                  href={dtcgTokensUrl}
                  download
                  data-hidesign-export-dtcg="true"
                  className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.15] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                >
                  <Download className="h-3.5 w-3.5" /> 下载 .tokens.json
                </a>
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <FileJson className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">离线归档 .hidesign.json</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    完整导出三阶段内容、版本树、批注记录与自建设计规范，支持离线备份与跨实例一键导入
                  </p>
                </div>
                <a
                  href={projectArchiveUrl}
                  download
                  data-hidesign-export-archive="true"
                  className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.15] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                >
                  <Download className="h-3.5 w-3.5" /> 导出 .hidesign.json
                </a>
              </div>

              <div className="flex flex-col justify-between rounded-[9px] border border-black/[0.08] bg-[#faf9f6] p-4">
                <div>
                  <Printer className="h-4 w-4 text-[#181715]" />
                  <h3 className="mt-3 text-[13px] font-medium text-[#181715]">单页打印 / PDF</h3>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                    {isEn ? (
                      <>
                        Print &ldquo;<RawText>{selectedScreenMeta?.title || effectiveFilePath}</RawText>&rdquo; or save directly as PDF
                      </>
                    ) : (
                      <>
                        将「<RawText>{selectedScreenMeta?.title || effectiveFilePath}</RawText>」直接打印或存为 PDF
                      </>
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={!hasExportableHtml}
                  onClick={openPrintPdfView}
                  className="mt-4 inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Printer className="h-3.5 w-3.5" /> {hasExportableHtml ? '打印 / PDF' : '暂无页面'}
                </button>
              </div>
            </div>
          )}

          {tab === 'prd' &&
            (isHydrating ? (
              <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-8 text-center text-[12.5px] text-[#68665f]">
                正在组装产品需求与交互规格说明书...
              </div>
            ) : (
              <div className="space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[9px] border border-black/[0.08] bg-[#faf9f6] px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium text-[#181715]">
                      全阶段合并产品规格 PDF 与飞书 / Notion 结构化 PRD
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[#68665f]">
                      自动汇总产品简报、已选方向、线框图概览、页面跳转矩阵、双主题视口与团队批注待办清单
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={specPdfUrl}
                      download
                      className="inline-flex items-center gap-1.5 rounded-[7px] border border-transparent bg-[#181715] px-3 py-1.5 text-[12px] font-medium text-white hover:bg-[#2e2c29]"
                    >
                      <Download className="h-3.5 w-3.5" /> 下载多页规格 PDF
                    </a>
                    <button
                      type="button"
                      onClick={() => copy('prd', prdMarkdown)}
                      className="inline-flex items-center gap-1.5 rounded-[7px] border border-black/[0.14] bg-white px-3 py-1.5 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                    >
                      {copied === 'prd' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copied === 'prd' ? '已复制 Markdown' : '复制飞书 / Notion PRD'}
                    </button>
                  </div>
                </div>
                <CodeBox
                  title={`${project.slug}-prd.md`}
                  code={prdMarkdown}
                  copied={copied === 'prd'}
                  onCopy={() => copy('prd', prdMarkdown)}
                  onDownload={() =>
                    download(`${project.slug}-prd.md`, prdMarkdown, 'text/markdown;charset=utf-8')
                  }
                />
              </div>
            ))}

          {tab === 'react' &&
            (isHydratingSelectedScreen ? (
              <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-8 text-center text-[12.5px] text-[#68665f]">
                正在加载页面源码...
              </div>
            ) : hasExportableHtml ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                  <div className="inline-flex gap-0.5 rounded-[6px] border border-black/[0.08] bg-[#f4f3ef] p-[2px] text-[11px]">
                    <button
                      type="button"
                      onClick={() => setReactCodeMode('nextjs')}
                      className={`rounded-[3px] px-2.5 py-0.5 transition ${
                        reactCodeMode === 'nextjs'
                          ? 'bg-white font-medium text-[#181715] shadow-xs'
                          : 'text-[#68665f] hover:text-[#181715]'
                      }`}
                    >
                      Next.js 15 交互组件
                    </button>
                    <button
                      type="button"
                      onClick={() => setReactCodeMode('standalone')}
                      className={`rounded-[3px] px-2.5 py-0.5 transition ${
                        reactCodeMode === 'standalone'
                          ? 'bg-white font-medium text-[#181715] shadow-xs'
                          : 'text-[#68665f] hover:text-[#181715]'
                      }`}
                    >
                      React 单文件组件
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={aiTranspiling || !canShareProject}
                      onClick={() => void handleRunAiTranspile('react-nextjs')}
                      className="inline-flex items-center gap-1 rounded-[6px] border border-black/[0.14] bg-white px-2.5 py-1 text-[11px] font-medium text-[#181715] hover:bg-[#f4f3ef] disabled:opacity-45"
                    >
                      {aiTranspiling ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Wand2 className="h-3 w-3" />
                      )}
                      <span>{aiTranspiling ? 'AI 组件化中...' : 'AI 深度组件化重构'}</span>
                    </button>
                    <a
                      href={nextJsZipUrl}
                      download
                      className="inline-flex items-center gap-1 rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#2e2c29]"
                    >
                      <Download className="h-3 w-3" /> Next.js ZIP
                    </a>
                  </div>
                </div>
                {aiError && (
                  <div className="rounded-[7px] border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11.5px] text-amber-900">
                    {t(aiError)}
                  </div>
                )}
                {reactCodeMode === 'nextjs' && nextJsScreen ? (
                  <div className="space-y-3">
                    <CodeBox
                      title={nextJsScreen.pagePath}
                      code={
                        aiOverrideByKey[reactAiCacheKey]?.code ||
                        nextJsScreen.pageTsx
                      }
                      copied={copied === 'nextjs-page'}
                      onCopy={() =>
                        copy(
                          'nextjs-page',
                          aiOverrideByKey[reactAiCacheKey]?.code ||
                            nextJsScreen.pageTsx
                        )
                      }
                      onDownload={() =>
                        download(
                          `${project.slug}-${effectiveFilePath.replace(/\.html$/i, '')}-page.tsx`,
                          aiOverrideByKey[reactAiCacheKey]?.code ||
                            nextJsScreen.pageTsx,
                          'text/typescript'
                        )
                      }
                    />
                    {(aiOverrideByKey[reactAiCacheKey]?.usedAi
                      ? aiOverrideByKey[reactAiCacheKey]!.childComponents.map((c) => ({
                          path: c.path,
                          downloadName: c.fileName,
                          code: c.code,
                        }))
                      : nextJsScreen.childComponents.map((c) => ({
                          path: c.path,
                          downloadName: `${c.componentName}.tsx`,
                          code: c.code,
                        }))
                    ).map((child) => (
                      <CodeBox
                        key={child.path}
                        title={child.path}
                        code={child.code}
                        copied={copied === child.path}
                        onCopy={() => copy(child.path, child.code)}
                        onDownload={() =>
                          download(child.downloadName, child.code, 'text/typescript')
                        }
                      />
                    ))}
                  </div>
                ) : (
                  <CodeBox
                    title={`${project.slug}-${effectiveFilePath.replace(/\.html$/i, '')}.tsx`}
                    code={reactTsx}
                    copied={copied === 'react'}
                    onCopy={() => copy('react', reactTsx)}
                    onDownload={() =>
                      download(
                        `${project.slug}-${effectiveFilePath.replace(/\.html$/i, '')}.tsx`,
                        reactTsx,
                        'text/typescript'
                      )
                    }
                  />
                )}
              </div>
            ) : (
              <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-8 text-center text-[12.5px] text-[#68665f]">
                暂无原型页面，请先在「3 原型」生成后再导出。
              </div>
            ))}

          {tab === 'vue' &&
            (isHydratingSelectedScreen ? (
              <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-8 text-center text-[12.5px] text-[#68665f]">
                正在加载页面源码...
              </div>
            ) : hasExportableHtml && vue3Screen ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                  <span className="text-[#68665f]">
                    Vue 3 &lt;script setup lang=&quot;ts&quot;&gt; 交互组件（含真实 ref / v-model / v-if 与子组件拆分）
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={aiTranspiling || !canShareProject}
                      onClick={() => void handleRunAiTranspile('vue3')}
                      className="inline-flex items-center gap-1 rounded-[6px] border border-black/[0.14] bg-white px-2.5 py-1 text-[11px] font-medium text-[#181715] hover:bg-[#f4f3ef] disabled:opacity-45"
                    >
                      {aiTranspiling ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Wand2 className="h-3 w-3" />
                      )}
                      <span>{aiTranspiling ? 'AI 组件化中...' : 'AI 深度组件化重构'}</span>
                    </button>
                    <a
                      href={vue3ZipUrl}
                      download
                      className="inline-flex items-center gap-1 rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#2e2c29]"
                    >
                      <Download className="h-3 w-3" /> Vue 3 ZIP
                    </a>
                  </div>
                </div>
                {aiError && (
                  <div className="rounded-[7px] border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11.5px] text-amber-900">
                    {t(aiError)}
                  </div>
                )}
                <CodeBox
                  title={vue3Screen.viewPath}
                  code={
                    aiOverrideByKey[vueAiCacheKey]?.code ||
                    vue3Screen.sfcCode
                  }
                  copied={copied === 'vue3-sfc'}
                  onCopy={() =>
                    copy(
                      'vue3-sfc',
                      aiOverrideByKey[vueAiCacheKey]?.code ||
                        vue3Screen.sfcCode
                    )
                  }
                  onDownload={() =>
                    download(
                      `${project.slug}-${effectiveFilePath.replace(/\.html$/i, '')}.vue`,
                      aiOverrideByKey[vueAiCacheKey]?.code ||
                        vue3Screen.sfcCode,
                      'text/plain;charset=utf-8'
                    )
                  }
                />
                {(aiOverrideByKey[vueAiCacheKey]?.usedAi
                  ? aiOverrideByKey[vueAiCacheKey]!.childComponents.map((c) => ({
                      path: c.path,
                      downloadName: c.fileName,
                      code: c.code,
                    }))
                  : vue3Screen.childComponents.map((c) => ({
                      path: c.path,
                      downloadName: `${c.componentName}.vue`,
                      code: c.code,
                    }))
                ).map((child) => (
                  <CodeBox
                    key={child.path}
                    title={child.path}
                    code={child.code}
                    copied={copied === child.path}
                    onCopy={() => copy(child.path, child.code)}
                    onDownload={() =>
                      download(child.downloadName, child.code, 'text/plain;charset=utf-8')
                    }
                  />
                ))}
              </div>
            ) : (
              <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-8 text-center text-[12.5px] text-[#68665f]">
                暂无原型页面，请先在「3 原型」生成后再导出。
              </div>
            ))}

          {tab === 'html' &&
            (isHydratingSelectedScreen ? (
              <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-8 text-center text-[12.5px] text-[#68665f]">
                正在加载页面源码...
              </div>
            ) : hasExportableHtml ? (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                  <span className="min-w-0 flex-1 text-[#68665f]">
                    {htmlCodeMode === 'standalone'
                      ? '已内联当前设计规范 tokens.css、主题微调与离线跨页跳转脚本（与下载单页 HTML 一致）'
                      : '当前页面的纯原始 HTML 源码（不含注入样式）'}
                  </span>
                  <div className="inline-flex shrink-0 gap-0.5 rounded-[6px] border border-black/[0.08] bg-[#f4f3ef] p-[2px] text-[11px]">
                    <button
                      type="button"
                      onClick={() => setHtmlCodeMode('standalone')}
                      className={`shrink-0 whitespace-nowrap rounded-[3px] px-2 py-0.5 transition ${
                        htmlCodeMode === 'standalone'
                          ? 'bg-white font-medium text-[#181715] shadow-xs'
                          : 'text-[#68665f] hover:text-[#181715]'
                      }`}
                    >
                      独立可离线
                    </button>
                    <button
                      type="button"
                      onClick={() => setHtmlCodeMode('raw')}
                      className={`shrink-0 whitespace-nowrap rounded-[3px] px-2 py-0.5 transition ${
                        htmlCodeMode === 'raw'
                          ? 'bg-white font-medium text-[#181715] shadow-xs'
                          : 'text-[#68665f] hover:text-[#181715]'
                      }`}
                    >
                      原始源码
                    </button>
                  </div>
                </div>
                <CodeBox
                  title={`${project.slug}-${effectiveFilePath}`}
                  code={displayedHtml}
                  copied={copied === 'html'}
                  onCopy={() => copy('html', displayedHtml)}
                  onDownload={() =>
                    download(`${project.slug}-${effectiveFilePath}`, displayedHtml, 'text/html')
                  }
                />
              </div>
            ) : (
              <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-8 text-center text-[12.5px] text-[#68665f]">
                暂无 HTML 源码，请先在「3 原型」创建页面。
              </div>
            ))}

          {tab === 'tokens' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <CodeBox
                  title={formatDesignSystemDocLabel(
                    project.productGraph.designSystemSlug,
                    designSystem ? [designSystem] : [],
                    'tokens.css',
                    ' · ',
                    locale
                  )}
                  code={tokensCss || '/* No tokens.css */'}
                  copied={copied === 'tokens'}
                  onCopy={() => copy('tokens', tokensCss)}
                  onDownload={() => download('tokens.css', tokensCss, 'text/css')}
                />
                <CodeBox
                  title={formatDesignSystemDocLabel(
                    project.productGraph.designSystemSlug,
                    designSystem ? [designSystem] : [],
                    'DESIGN.md',
                    ' · ',
                    locale
                  )}
                  code={designMd || '# DESIGN.md'}
                  copied={copied === 'md'}
                  onCopy={() => copy('md', designMd)}
                  onDownload={() => download('DESIGN.md', designMd, 'text/markdown')}
                />
              </div>
              <CodeBox
                title={`${project.slug}.tokens.json (W3C DTCG 2025.10)`}
                code={dtcgTokensJson || '{}'}
                copied={copied === 'dtcg'}
                onCopy={() => copy('dtcg', dtcgTokensJson)}
                onDownload={() =>
                  download(
                    `${project.slug}.tokens.json`,
                    dtcgTokensJson,
                    'application/design-tokens+json;charset=utf-8'
                  )
                }
              />
            </div>
          )}

          {tab === 'mcp' &&
            (isHydrating ? (
              <div className="rounded-[9px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-8 text-center text-[12.5px] text-[#68665f]">
                正在加载完整工程清单...
              </div>
            ) : (
              <div className="space-y-4">
                <div className="rounded-[9px] border border-black/[0.09] bg-[#faf9f6] p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-[13px] font-medium text-[#181715]">
                        <Terminal className="h-4 w-4 text-[#181715]" />
                        <span>在线实时 /api/mcp Handoff Server（PAT 鉴权）</span>
                      </div>
                      <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                        支持 Cursor、Claude Code 与 Windsurf 通过 Streamable HTTP MCP 实时拉取最新设计规范 Token、页面带 ID 的 DOM 结构、未解决批注与审查意见，并直接写回原型源码。
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={patMintBusy}
                      data-hidesign-mint-mcp-pat="true"
                      onClick={() => void handleMintQuickMcpPat()}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-[7px] bg-[#181715] px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-45"
                    >
                      {patMintBusy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <KeyRound className="h-3.5 w-3.5" />
                      )}
                      <span>{patMintBusy ? '生成中...' : '一键生成 MCP 令牌 (PAT)'}</span>
                    </button>
                  </div>

                  {patMintError && (
                    <div className="mt-2.5 rounded-[6px] border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11.5px] text-red-700">
                      {t(patMintError)}
                    </div>
                  )}

                  {mintedPatToken && (
                    <div className="mt-3 rounded-[7px] border border-emerald-200 bg-emerald-50/90 p-2.5 text-[11.5px] text-emerald-950">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium">
                          新令牌仅展示一次，已自动填入下方配置（也可在右上角账户安全中随时撤销）：
                        </span>
                        <button
                          type="button"
                          onClick={() => copy('minted-pat', mintedPatToken)}
                          className="inline-flex items-center gap-1 rounded bg-emerald-800 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-emerald-900"
                        >
                          {copied === 'minted-pat' ? (
                            <Check className="h-3 w-3" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          <span>{copied === 'minted-pat' ? '已复制令牌' : '复制令牌'}</span>
                        </button>
                      </div>
                      <code className="mt-1 block break-all font-mono text-[11px] text-emerald-900">
                        <RawText>{mintedPatToken}</RawText>
                      </code>
                    </div>
                  )}

                  {mcpPatsLoading ? (
                    <div className="mt-2.5 text-[11px] text-[#8a8880]">读取令牌列表中...</div>
                  ) : (
                    mcpPats.filter((p) => !p.revokedAt).length > 0 && (
                      <div
                        data-hidesign-mcp-pat-list="true"
                        className="mt-3 space-y-1.5 border-t border-black/[0.06] pt-2.5"
                      >
                        <div className="text-[11px] font-medium text-[#57554e]">
                          {isEn
                            ? `Active MCP Personal Access Tokens (${mcpPats.filter((p) => !p.revokedAt).length})`
                            : `当前有效个人访问令牌 (${mcpPats.filter((p) => !p.revokedAt).length})`}
                        </div>
                        <div className="thin-scroll -mx-1 max-h-[132px] space-y-1 overflow-y-auto p-1">
                          {mcpPats
                            .filter((p) => !p.revokedAt)
                            .map((p) => (
                              <div
                                key={p.id}
                                data-mcp-pat-id={p.id}
                                className="flex items-center justify-between gap-2 rounded-[6px] border border-black/[0.08] bg-white px-2.5 py-1.5 text-[11px]"
                              >
                                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                                  <span
                                    data-i18n-raw="true"
                                    className="truncate font-medium text-[#181715]"
                                  >
                                    <RawText>{p.name}</RawText>
                                  </span>
                                  <code className="font-mono text-[10px] text-[#68665f]">
                                    <RawText>{p.tokenPrefix}</RawText>
                                  </code>
                                  <span className="rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-[#57554e]">
                                    {p.scopes.includes('write') ? '读写' : '只读'}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  data-revoke-mcp-pat={p.id}
                                  disabled={revokingPatId === p.id}
                                  onClick={() => void handleRevokeMcpPat(p.id)}
                                  className="shrink-0 rounded px-2 py-0.5 text-[10.5px] text-red-600 hover:bg-red-50 disabled:opacity-45"
                                >
                                  {isEn ? 'Revoke' : '撤销'}
                                </button>
                              </div>
                            ))}
                        </div>
                      </div>
                    )
                  )}
                </div>

                <CodeBox
                  title=".cursor/mcp.json (Cursor / Windsurf / Claude Desktop)"
                  code={cursorMcpConfigJson}
                  copied={copied === 'cursor-mcp'}
                  onCopy={() => copy('cursor-mcp', cursorMcpConfigJson)}
                  onDownload={() => download('mcp.json', cursorMcpConfigJson, 'application/json')}
                />

                <CodeBox
                  title="Claude Code CLI"
                  code={claudeMcpCliCmd}
                  copied={copied === 'claude-mcp-cli'}
                  onCopy={() => copy('claude-mcp-cli', claudeMcpCliCmd)}
                  onDownload={() => download('connect-hidesign-mcp.txt', `${claudeMcpCliCmd}\n`, 'text/plain;charset=utf-8')}
                />

                <CodeBox
                  title="hidesign-handoff.mcp.json (Offline Snapshot)"
                  code={mcpPack}
                  copied={copied === 'mcp'}
                  onCopy={() => copy('mcp', mcpPack)}
                  onDownload={() => download('hidesign-handoff.mcp.json', mcpPack, 'application/json')}
                />
              </div>
            ))}
        </div>
      </div>
    </div>
  );
};

const CodeBox: React.FC<{
  title: string;
  code: string;
  copied: boolean;
  onCopy: () => void;
  onDownload: () => void;
}> = ({ title, code, copied, onCopy, onDownload }) => {
  const { tx } = useI18n();
  const preRef = useRef<HTMLPreElement | null>(null);
  useEffect(() => {
    if (preRef.current) {
      preRef.current.scrollTop = 0;
      preRef.current.scrollLeft = 0;
    }
  }, [title]);
  return (
    <div
      data-studio-dark-zone="true"
      className="overflow-hidden rounded-[9px] border border-black/[0.1] bg-[#181715] text-[#ebe9e3]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#22211e] px-3.5 py-2 text-xs">
        <span className="min-w-0 truncate font-mono text-[11px] text-[#d6d3cb]" title={title}>
          <RawText>{title}</RawText>
        </span>
        <div className="flex shrink-0 gap-1.5">
          <button
            onClick={onCopy}
            className="inline-flex items-center gap-1 rounded-[5px] bg-white/10 px-2 py-1 text-[11px] whitespace-nowrap hover:bg-white/15"
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copied ? tx('已复制', 'Copied') : tx('复制', 'Copy')}
          </button>
          <button
            onClick={onDownload}
            className="inline-flex items-center gap-1 rounded-[5px] bg-white/10 px-2 py-1 text-[11px] whitespace-nowrap hover:bg-white/15"
          >
            <Download className="h-3 w-3" /> {tx('下载', 'Download')}
          </button>
        </div>
      </div>
      <pre
        ref={preRef}
        className="thin-scroll max-h-[380px] overflow-auto p-4 font-mono text-[11px] leading-relaxed text-[#e7e5df]"
      >
        <code>{code}</code>
      </pre>
    </div>
  );
};

export const CritiqueDrawer: React.FC<{
  open: boolean;
  hydrating?: boolean;
  critiques: CritiqueItemRecord[];
  activeStage?: 'idea' | 'sketch' | 'prototype';
  hasIdeaReady?: boolean;
  hasSketchElements?: boolean;
  hasPrototypeFiles?: boolean;
  activeHtml?: string;
  activeFilePath?: string;
  /** Full map of prototype HTML files for project-wide multi-screen Anti-Slop audit */
  files?: Record<string, string>;
  screens?: ScreenSpec[];
  isLiveModel?: boolean;
  agentBusy?: boolean;
  canWriteProject?: boolean;
  canManageVault?: boolean;
  onRunReview?: () => void;
  onFixAntiSlop?: (findings: AntiSlopFinding[], targetFilePath?: string) => void;
  onSelectScreenFile?: (filePath: string) => void;
  onClose: () => void;
  onFixCritique: (item: CritiqueItemRecord) => void;
  onFixAllCritiques?: (openItems: CritiqueItemRecord[]) => void;
  onToggleResolveCritique?: (id: string, resolved: boolean) => void;
  onClearResolvedCritiques?: () => void;
}> = ({
  open,
  hydrating = false,
  critiques,
  activeStage = 'prototype',
  hasIdeaReady = true,
  hasSketchElements = false,
  hasPrototypeFiles = true,
  activeHtml = '',
  activeFilePath,
  files,
  screens,
  isLiveModel = false,
  agentBusy = false,
  canWriteProject = true,
  canManageVault = true,
  onRunReview,
  onFixAntiSlop,
  onSelectScreenFile,
  onClose,
  onFixCritique,
  onFixAllCritiques,
  onToggleResolveCritique,
  onClearResolvedCritiques,
}) => {
  const { t, isEn, localizeNode } = useI18n();
  const [filterMode, setFilterMode] = useState<'open' | 'all'>('all');

  const antiSlopResult = useMemo(() => {
    if (!open || !hasPrototypeFiles) return null;
    if (activeStage !== 'prototype') return null;
    if (hydrating) return null;
    const fileMap =
      files && Object.keys(files).length > 0
        ? files
        : activeHtml.trim().length > 0
          ? { [activeFilePath || 'index.html']: activeHtml }
          : null;
    if (!fileMap) return null;
    const screenOrder = screens?.map((s) => s.filePath);
    const projectAudit = lintProjectAntiSlop(fileMap, screenOrder);
    const screenCount = Object.keys(fileMap).length;
    const findings: ProjectAntiSlopFinding[] = projectAudit.allFindings;
    return {
      findings,
      byFile: projectAudit.byFile,
      screenCount,
      p0Count: projectAudit.p0Count,
      p1Count: projectAudit.p1Count,
    };
  }, [open, hydrating, activeStage, hasPrototypeFiles, files, screens, activeHtml, activeFilePath]);

  const titleByPath = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of screens || []) {
      map.set(s.filePath, s.title);
    }
    return map;
  }, [screens]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;
  const isStageArtifactReady = (st: 'idea' | 'sketch' | 'prototype') =>
    st === 'idea' ? hasIdeaReady : st === 'sketch' ? hasSketchElements : hasPrototypeFiles;
  const currentStageReady = isStageArtifactReady(activeStage);
  const runReviewButtonLabel =
    activeStage === 'idea'
      ? '开始需求完备性走查'
      : activeStage === 'sketch'
        ? '开始线框流转走查'
        : '开始设计走查';
  const emptyUnreadyHint =
    activeStage === 'idea'
      ? '请先在「1 想法」输入产品构想'
      : activeStage === 'sketch'
        ? '请先在「2 草图」绘制或生成线框'
        : '请先在「3 原型」生成页面';
  const openItems = critiques.filter((c) => !c.resolved);
  const fixableOpenItems = openItems.filter((c) => isStageArtifactReady(c.stage || 'prototype'));
  const activeStageFixableOpenItems = fixableOpenItems.filter(
    (c) => (c.stage || 'prototype') === activeStage
  );
  const batchFixTargets =
    activeStageFixableOpenItems.length > 0 ? activeStageFixableOpenItems : fixableOpenItems;
  const resolvedItems = critiques.filter((c) => c.resolved);
  const visibleCritiques =
    filterMode === 'open' ? openItems : [...openItems, ...resolvedItems];

  return localizeNode(
    <aside
      data-hidesign-drawer="critique"
      className="od-drawer-max-h fixed top-14 right-3 sm:right-4 z-40 flex max-h-[calc(100vh-72px)] w-[348px] max-w-[calc(100vw-24px)] flex-col rounded-[10px] border border-black/[0.1] bg-white p-3.5 shadow-[0_14px_36px_rgba(24,23,21,0.14)]"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-black/[0.06] pb-2.5">
        <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-[#181715]">
          <MessageSquareWarning className="h-3.5 w-3.5 text-[#57554e]" />
          <span>设计审查清单</span>
          <InfoTip
            size="xs"
            align="end"
            label="设计审查说明"
            content="覆盖全三阶段：1 想法（需求与功能边界完备性）、2 草图（交互死胡同与空/错态检查）、3 原型（界面质感、无障碍与设计规范）。"
          />
          <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 font-mono text-[10px] font-normal text-[#68665f]">
            {openItems.length} 待处理
          </span>
        </div>
        <button onClick={onClose} className="rounded p-1 text-[#8a8880] hover:bg-black/[0.04]">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="thin-scroll -mx-1 mt-1.5 min-h-0 flex-1 space-y-2.5 overflow-y-auto p-1">
      {/* Deterministic 0-latency Local Craft & Anti-AI-Slop Audit */}
      {antiSlopResult && (
        <div
          data-hidesign-anti-slop-audit="true"
          className="rounded-[8px] border border-black/[0.08] bg-[#faf9f6] p-2.5 text-[11.5px]"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  antiSlopResult.p0Count > 0
                    ? 'bg-[#b84a27]'
                    : antiSlopResult.p1Count > 0
                      ? 'bg-amber-500'
                      : 'bg-[#15803d]'
                }`}
              />
              <span className="font-medium text-[#181715]">界面质感自检</span>
              <InfoTip
                size="xs"
                label="质感自检说明"
                content="本地实时扫描全部原型页面的常见 AI 模板痕迹与排版问题（P0 阻断项 / P1 优化项）。"
              />
              {antiSlopResult.screenCount > 1 ? (
                <span className="truncate font-mono text-[10px] text-[#8a8880]">
                  全站 {antiSlopResult.screenCount} 页
                </span>
              ) : activeFilePath ? (
                <span className="truncate font-mono text-[10px] text-[#8a8880]">
                  {activeFilePath}
                </span>
              ) : null}
            </div>
            {antiSlopResult.findings.length === 0 ? (
              <span className="shrink-0 text-[10.5px] text-[#15803d]">已通过</span>
            ) : (
              <div className="flex shrink-0 items-center gap-1 font-mono text-[10px]">
                {antiSlopResult.p0Count > 0 && (
                  <span className="rounded bg-[#b84a27]/12 px-1.5 py-0.5 font-medium text-[#b84a27]">
                    P0 ×{antiSlopResult.p0Count}
                  </span>
                )}
                {antiSlopResult.p1Count > 0 && (
                  <span className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[#57554e]">
                    P1 ×{antiSlopResult.p1Count}
                  </span>
                )}
              </div>
            )}
          </div>

          {antiSlopResult.findings.length > 0 && (
            <>
              <ul className="mt-2 space-y-1.5 border-t border-black/[0.06] pt-2">
                {antiSlopResult.findings.slice(0, 6).map((f) => {
                  const isOtherFile =
                    antiSlopResult.screenCount > 1 && f.filePath !== activeFilePath;
                  return (
                    <li
                      key={`${f.filePath}-${f.id}-${f.snippet || ''}`}
                      className="text-[11px] leading-snug"
                    >
                      <div className="flex items-start gap-1.5">
                        <span
                          className={`mt-px shrink-0 rounded px-1 py-px font-mono text-[9.5px] font-medium ${
                            f.severity === 'P0'
                              ? 'bg-[#b84a27]/12 text-[#b84a27]'
                              : 'bg-black/[0.06] text-[#57554e]'
                          }`}
                        >
                          {f.severity}
                        </span>
                        <div className="min-w-0 flex-1">
                          {antiSlopResult.screenCount > 1 && (
                            <button
                              type="button"
                              onClick={() => onSelectScreenFile?.(f.filePath)}
                              className={`mr-1 inline-flex items-center rounded px-1 py-px font-mono text-[9.5px] ${
                                isOtherFile
                                  ? 'bg-[#181715]/[0.07] text-[#3d3c37] hover:bg-[#181715]/[0.14]'
                                  : 'bg-black/[0.04] text-[#68665f]'
                              }`}
                              title={`跳转到 ${f.filePath}`}
                            >
                              <RawText>{titleByPath.get(f.filePath) || f.filePath}</RawText>
                            </button>
                          )}
                          <span className="text-[#3d3c37]" title={t(f.fix)}>
                            {isEn ? `${t(f.title)}: ${t(f.message)}` : `${t(f.title)}：${t(f.message)}`}
                          </span>
                        </div>
                      </div>
                    </li>
                  );
                })}
                {antiSlopResult.findings.length > 6 && (
                  <li className="text-[10.5px] text-[#8a8880]">
                    另有 {antiSlopResult.findings.length - 6} 项细节待优化
                  </li>
                )}
              </ul>
              {canWriteProject && onFixAntiSlop && (isLiveModel || canManageVault ? (
                <button
                  type="button"
                  disabled={agentBusy}
                  onClick={() => {
                    const firstTarget = antiSlopResult.findings[0]?.filePath;
                    if (firstTarget && firstTarget !== activeFilePath) {
                      onSelectScreenFile?.(firstTarget);
                    }
                    onFixAntiSlop(
                      firstTarget && antiSlopResult.byFile[firstTarget]
                        ? antiSlopResult.byFile[firstTarget]
                        : antiSlopResult.findings,
                      firstTarget
                    );
                  }}
                  className={`mt-2 w-full rounded-[6px] py-1.5 text-[11px] font-medium transition disabled:opacity-40 ${
                    isLiveModel
                      ? 'bg-[#181715] text-white hover:bg-[#2e2c29]'
                      : 'border border-black/[0.14] bg-white text-[#181715] hover:bg-[#f4f3ef]'
                  }`}
                >
                  {agentBusy
                    ? '处理中...'
                    : isLiveModel
                      ? antiSlopResult.screenCount > 1 &&
                        antiSlopResult.findings[0]?.filePath !== activeFilePath
                        ? `跳转至「${titleByPath.get(antiSlopResult.findings[0].filePath) || antiSlopResult.findings[0].filePath}」并修正`
                        : '修正以上质感问题'
                      : '配置模型后自动修正'}
                </button>
              ) : (
                <div
                  data-vault-readonly-hint="true"
                  className="mt-2 rounded-[6px] border border-black/[0.08] bg-white px-2.5 py-1.5 text-center text-[11px] text-[#68665f]"
                >
                  请联系空间管理员配置模型后自动修正
                </div>
              ))}
            </>
          )}
        </div>
      )}

      {/* Batch Action & Re-Review Bar when critiques exist */}
      {critiques.length > 0 && (
        <div className="space-y-2 border-b border-black/[0.06] pb-2.5">
          {openItems.length > 0 ? (
            canWriteProject && (
              <div className="flex items-center gap-1.5">
                {onFixAllCritiques && (
                  <button
                    type="button"
                    disabled={batchFixTargets.length === 0 || agentBusy}
                    onClick={() => onFixAllCritiques(batchFixTargets)}
                    className="flex-1 rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1.5 text-[11.5px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-40"
                  >
                    {agentBusy
                      ? '处理中...'
                      : `全部采纳并修改 (${batchFixTargets.length})`}
                  </button>
                )}
                {canWriteProject && onRunReview && currentStageReady && (
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={onRunReview}
                    className="shrink-0 rounded-[6px] border border-black/[0.12] bg-white px-2.5 py-1.5 text-[11.5px] text-[#3d3c37] transition hover:border-black/[0.25] hover:text-[#181715] disabled:opacity-40"
                    title="对当前阶段执行新一轮走查"
                  >
                    重新走查
                  </button>
                )}
              </div>
            )
          ) : (
            <div className="flex items-center justify-between gap-2 rounded-[7px] border border-emerald-200/80 bg-emerald-50/70 px-2.5 py-2 text-[11.5px] text-emerald-900">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <Check className="h-3.5 w-3.5 text-emerald-700" />
                全部 {resolvedItems.length} 条意见已处理
              </span>
              {canWriteProject && onRunReview && currentStageReady && (
                <button
                  type="button"
                  disabled={agentBusy}
                  onClick={onRunReview}
                  className="shrink-0 rounded-[5px] bg-[#181715] px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
                >
                  再次走查
                </button>
              )}
            </div>
          )}

          <div className="flex items-center justify-between text-[10.5px]">
            <div className="inline-flex items-center gap-0.5 rounded-[6px] bg-[#f4f3ef] p-[2px]">
              <button
                type="button"
                onClick={() => setFilterMode('all')}
                className={`rounded-[4px] px-2 py-0.5 transition ${
                  filterMode === 'all'
                    ? 'bg-white font-medium text-[#181715] shadow-xs'
                    : 'text-[#68665f] hover:text-[#181715]'
                }`}
              >
                全部 ({critiques.length})
              </button>
              <button
                type="button"
                onClick={() => setFilterMode('open')}
                className={`rounded-[4px] px-2 py-0.5 transition ${
                  filterMode === 'open'
                    ? 'bg-white font-medium text-[#181715] shadow-xs'
                    : 'text-[#68665f] hover:text-[#181715]'
                }`}
              >
                待处理 ({openItems.length})
              </button>
            </div>

            {canWriteProject && resolvedItems.length > 0 && onClearResolvedCritiques && (
              <button
                type="button"
                onClick={onClearResolvedCritiques}
                className="text-[#8a8880] transition hover:text-[#181715] hover:underline"
              >
                清空已处理 ({resolvedItems.length})
              </button>
            )}
          </div>
        </div>
      )}

      <div className="space-y-2.5">
        {hydrating && critiques.length === 0 ? (
          <div className="rounded-[8px] border border-dashed border-black/[0.1] bg-[#faf9f6] p-4 text-center text-[12px] text-[#68665f]">
            正在加载审查记录...
          </div>
        ) : critiques.length === 0 ? (
          <div className="rounded-[8px] border border-dashed border-black/[0.1] bg-[#faf9f6] p-4 text-center text-[12px]">
            <div className="font-medium text-[#181715]">
              {currentStageReady ? '暂无走查记录' : emptyUnreadyHint}
            </div>
            {canWriteProject && onRunReview && currentStageReady && (isLiveModel || canManageVault ? (
              <button
                type="button"
                disabled={agentBusy}
                onClick={onRunReview}
                className={`mt-3 w-full rounded-[6px] py-1.5 text-[11.5px] font-medium transition disabled:opacity-40 ${
                  antiSlopResult && antiSlopResult.findings.length > 0
                    ? 'border border-black/[0.14] bg-white text-[#181715] hover:bg-[#f4f3ef]'
                    : 'bg-[#181715] text-white hover:bg-[#2e2c29]'
                }`}
              >
                {agentBusy
                  ? '处理中...'
                  : !isLiveModel
                    ? '先配置模型后走查'
                    : runReviewButtonLabel}
              </button>
            ) : (
              <div
                data-vault-readonly-hint="true"
                className="mt-2.5 text-[11px] text-[#8a8880]"
              >
                请联系空间管理员配置模型后执行设计走查
              </div>
            ))}
          </div>
        ) : visibleCritiques.length === 0 ? (
          <div className="rounded-[8px] border border-dashed border-black/[0.1] bg-[#faf9f6] p-4 text-center text-[11.5px] text-[#68665f]">
            暂无待处理项
          </div>
        ) : (
          visibleCritiques.map((c) => (
            <div
              key={c.id}
              className={`rounded-[8px] border p-3 text-[12px] transition-colors [contain:layout_style_paint] ${
                c.resolved
                  ? 'border-black/[0.06] bg-white opacity-75'
                  : 'border-black/[0.08] bg-[#faf9f6]'
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-[11px] text-[#8a8880]">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 rounded bg-black/[0.05] px-1.5 py-0.5 text-[9.5px] font-medium text-[#57554e]">
                    {t(STAGE_META[c.stage || 'prototype']?.shortTitle || '3 原型')}
                  </span>
                  <span className="truncate">
                    <RawText>{c.personaName}</RawText> · <RawText>{t(c.personaRole)}</RawText>
                  </span>
                  {c.filePath ? (
                    <button
                      type="button"
                      onClick={() => onSelectScreenFile?.(c.filePath!)}
                      className="shrink-0 rounded bg-black/[0.05] px-1.5 py-0.5 font-mono text-[9.5px] text-[#57554e] hover:bg-black/[0.1] hover:text-[#181715]"
                      title={`切换到 ${c.filePath}`}
                    >
                      <RawText>{titleByPath.get(c.filePath) || c.filePath}</RawText>
                    </button>
                  ) : c.targetRef ? (
                    <span className="shrink-0 rounded bg-black/[0.05] px-1.5 py-0.5 font-mono text-[9.5px] text-[#57554e]">
                      <RawText>{c.targetRef}</RawText>
                    </span>
                  ) : null}
                </div>
                <span
                  className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[9.5px] font-medium ${
                    c.severity === 'warning'
                      ? 'bg-amber-100/90 text-amber-900'
                      : c.severity === 'opportunity'
                        ? 'bg-black/[0.06] text-[#3d3c37]'
                        : 'bg-[#f4f3ef] text-[#68665f]'
                  }`}
                >
                  {c.severity === 'warning' ? '高优先' : c.severity === 'opportunity' ? '优化项' : '建议'}
                </span>
              </div>
              <div
                className={`mt-1 font-medium ${
                  c.resolved ? 'text-[#68665f] line-through' : 'text-[#181715]'
                }`}
              >
                <RawText>{c.title}</RawText>
              </div>
              <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">
                <RawText>{c.comment}</RawText>
              </p>
              {c.resolved ? (
                <div className="mt-2 flex items-center justify-between text-[11px]">
                  <span className="inline-flex items-center gap-1 font-medium text-[#15803d]">
                    <Check className="h-3 w-3" /> 已处理
                  </span>
                  {canWriteProject && onToggleResolveCritique && (
                    <button
                      type="button"
                      onClick={() => onToggleResolveCritique(c.id, false)}
                      className="text-[#8a8880] hover:text-[#181715] hover:underline"
                    >
                      重新打开
                    </button>
                  )}
                </div>
              ) : canWriteProject ? (
                <div className="mt-2.5 flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onFixCritique(c)}
                    disabled={!isStageArtifactReady(c.stage || 'prototype') || agentBusy}
                    className="flex-1 rounded-[6px] border border-transparent bg-[#181715] py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
                  >
                    {agentBusy
                      ? '处理中...'
                      : (c.stage || 'prototype') !== activeStage
                        ? (c.stage || 'prototype') === 'idea'
                          ? '切至想法采纳修改'
                          : (c.stage || 'prototype') === 'sketch'
                            ? '切至草图采纳修改'
                            : '切至原型采纳修改'
                        : '采纳并修改'}
                  </button>
                  {onToggleResolveCritique && (
                    <button
                      type="button"
                      onClick={() => onToggleResolveCritique(c.id, true)}
                      className="shrink-0 rounded-[6px] border border-black/[0.1] bg-white px-2 py-1.5 text-[11.5px] text-[#68665f] hover:border-black/[0.25] hover:text-[#181715]"
                      title="直接标记为已解决"
                    >
                      标已解
                    </button>
                  )}
                </div>
              ) : null}
            </div>
          ))
        )}
      </div>
      </div>
    </aside>
  );
};

export { Trash2 };
