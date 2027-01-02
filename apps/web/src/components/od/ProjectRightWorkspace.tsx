'use client';

import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import '@excalidraw/excalidraw/index.css';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  Eye,
  FileCode2,
  FileText,
  FolderTree,
  GitBranch,
  Globe,
  GripVertical,
  Home,
  Inbox,
  LayoutGrid,
  Link2Off,
  Loader2,
  Maximize2,
  MessageCircle,
  MessageSquareWarning,
  Monitor,
  Moon,
  MousePointerClick,
  Package,
  PanelLeftOpen,
  Pencil,
  PenTool,
  Plus,
  Redo2,
  Save,
  Search,
  Send,
  Share2,
  Shuffle,
  SlidersHorizontal,
  Smartphone,
  Sun,
  SunMoon,
  Tablet,
  Trash2,
  Undo2,
  Upload,
  Workflow,
  X,
} from 'lucide-react';
import {
  applyManualEditPatch,
  buildStreamingPreviewShellHtml,
  extractDirectEditRuntimeOps,
  injectHiDesignPreviewBridges,
  prepareStreamingPreviewHtml,
  stampSourceIds,
  type ManualEditBridgeMessage,
  type ManualEditDropResourceMessage,
  type ManualEditPatch,
  type ManualEditPatchTargetMeta,
  type ManualEditStyles,
  type ManualEditTarget,
  type PrototypeFirstFrameTelemetry,
} from '@hidesign/open-design-kit/edit-mode';
import type { PreInlinedResourceEntry } from '@hidesign/open-design-kit/preview-runtime';
import {
  computeFramedStageHorizontalClearance,
  computePendingPinAnchor,
  FloatingStagePopover,
  PreviewDrawOverlay,
  useOverlayDrawerInsets,
  useStageFrameMetrics,
  type DrawAnnotationSubmission,
  type DrawOverlayMark,
  type InspectedRegionElement,
  type NormalizedBounds,
  type RegionInspectionResult,
} from '@hidesign/open-design-kit/draw-overlay';
import {
  resolveCommentAnchor,
  type PreviewCommentSnapshot,
} from '@hidesign/open-design-kit/comments';
import {
  parseSketchWorkspaceDocument,
  type ExcalidrawSketchScene,
} from '@hidesign/open-design-kit/sketch-model';
import type {
  HiDesignSketchCanvasHandle,
  SketchCollaboratorInput,
} from '@hidesign/open-design-kit/sketch-canvas';
import { GenUISurfaceCard } from '@hidesign/open-design-kit/genui';
import { KitLocaleProvider } from '@hidesign/open-design-kit/i18n';
import {
  applyDesignTweaksPatch,
  buildExcalidrawLibFromSelectedElements,
  buildExplicitTweaksCss,
  buildExplicitTweaksVars,
  buildPrototypeDesignSystemCompatCss,
  cloneAndPlaceStencilElements,
  computeSketchContentRev,
  countLiveFreedrawElements,
  countSketchScreenFrames,
  DEFAULT_DESIGN_TWEAKS,
  detectHtmlDeclarativeViewStates,
  detectOutdatedProjectResources,
  detectPrototypeNaturalViewport,
  detectSketchConfigMismatch,
  evaluateStageWorkflow,
  expandComponentResourceForCanvas,
  formatCollaboratorDisplayName,
  formatCommentElementLabel,
  generateSafeScreenFilePath,
  getActiveCustomBranchName,
  getBranchColor,
  getBranchDisplayLabel,
  getDesignSystemSourceShortBadge,
  getTweaksThemePolarity,
  getWorkspaceRoleLabel,
  isEditTargetCanvasOrHotkeyCapture,
  isFullscreenOrCanvasGamePrototypeHtml,
  isLegacyMobileFlowSlug,
  lintProjectAntiSlop,
  normalizeProjectScreens,
  normalizePrototypeArchitecture,
  normalizePrototypeViewState,
  normalizeScreenFilePath,
  reconcileScreenNavHistory,
  resolveEffectivePrototypeArchitecture,
  resolveEffectiveThemePolarity,
  resolveEntryScreenFilePath,
  resolveInitialPrototypeViewport,
  resolveWireframeConfig,
  sanitizeIdeaSurfaceForDisplay,
  scanPrototypeScreenLinks,
  shouldRunMobile390FirstFrameProbe,
  shouldSuppressHostPrototypeHistoryHotkey,
  STAGE_META,
  threeWayMergeText,
  WIREFRAME_DEVICE_OPTIONS,
  WIREFRAME_LAYOUT_OPTIONS,
  type AssetCatalog,
  type CollabCursorState,
  type CollabPresencePeer,
  type DesignSystemCatalogItem,
  type StreamingHtmlPreviewFrame,
  type DesignTweaks,
  type ProjectCommentRecord,
  type ProjectRecord,
  type PrototypeArchitecture,
  buildBrandAssetsFontFaceCss,
  type PrototypeConfig,
  type PrototypeViewState,
  type SketchCrdtDeltaPayload,
  type StageMode,
  type StageWorkflowSummary,
  type TensionCard,
  type ThemePolarity,
  type WireframeLayoutConfig,
  type WorkspaceBrandAssetRecord,
  type WorkspaceBrandKitRecord,
  type WorkspaceMemberInfo,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import { CommentBodyWithMentions, MentionTextarea } from './MentionTextarea';
import { InfoTip } from './InfoTip';
import type { DesignSystemModalTab } from './DesignSystemModals';
import { StudioSelect } from './StudioSelect';
import { WireframeStyleSelector } from './WireframeStyleSelector';
import { SketchCanvasHost } from './SketchCanvasHost';
import type { CollabCursorStore } from '../../lib/collabCursorStore';
import { buildBranchTintBackground, resolveBranchUiColor } from '../../lib/studioTheme';
import { WIREFRAME_STYLE_IDS, WIREFRAME_STYLE_SPECS } from '../../lib/wireframeStyleMeta';
import {
  buildVisibleIdeaDesignSystems,
  computeDesignSystemCategoryFacets,
  findDesignSystemBySlug,
  formatDesignSystemCompactLabel,
  formatDesignSystemDocLabel,
  formatDesignSystemFullName,
  formatDesignSystemSelectOptionLabel,
  groupDesignSystemsForSelect,
  matchesDesignSystemFilters,
} from '../../lib/designSystemDisplay';
import { RawText, translateUiText, useI18n } from '../../lib/i18n';
import { isParentFontCacheHydrating } from '../../lib/parentFontCache';
import { isDarkHtmlSrcDoc } from '../../lib/thumbnailScale';
import type {
  ProjectRightWorkspaceUrlSnapshot,
  ProjectRouteQuery,
} from '../../lib/studioRouting';

import {
  PrototypeFlowCanvas,
  schedulePrototypeFlowCanvasPrewarm,
} from './PrototypeFlowCanvas';
import { ProjectResourceDrawer } from './ProjectResourceDrawer';
import type { CreateOrUpdateResourcePayload } from './ResourceLibraryView';

const useIsomorphicWorkspaceLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const LazyManualEditPanel = React.lazy(() =>
  import('./ManualEditPanel').then((mod) => ({ default: mod.ManualEditPanel }))
);
const LazyCodeMirrorHtmlEditor = React.lazy(() => import('./LazyCodeMirrorHtmlEditor'));

interface PendingPinDraft {
  elementId: string;
  elementLabel: string;
  selector: string;
  htmlHint: string;
  xPct: number;
  yPct: number;
  clickOffset?: { rx: number; ry: number };
  anchorRect?: { x: number; y: number; width: number; height: number };
}

export interface ProjectRightWorkspaceProps {
  project: ProjectRecord;
  stage: StageMode;
  workflow?: StageWorkflowSummary;
  chatCollapsed: boolean;
  catalog: AssetCatalog | null;
  designMd: string;
  tokensCss: string;
  tokensPending?: boolean;
  componentsHtml?: string;
  brandAssets?: WorkspaceBrandAssetRecord[];
  workspaceResources?: WorkspaceResourceRecord[];
  brandKits?: WorkspaceBrandKitRecord[];
  resourceFontCss?: string;
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  canManageOfficialLock?: boolean;
  resourceDrawerOpen?: boolean;
  onToggleResourceDrawer?: () => void;
  onChangeMountedBrandKit?: (brandKitId: string | undefined) => void;
  onToggleBindResource?: (uri: string) => void;
  onCreateResource?: (payload: CreateOrUpdateResourcePayload) => Promise<WorkspaceResourceRecord>;
  onPromoteResource?: (resourceId: string) => Promise<void>;
  onDeleteResource?: (resourceId: string) => Promise<void>;
  onOpenFullResourceLibrary?: () => void;
  onSyncProjectResources?: () => Promise<void> | void;
  onOpenBrandAssetsModal?: (opts?: {
    activeTargetTag?: string;
    onApplyAsset?: (asset: WorkspaceBrandAssetRecord) => void;
  }) => void;
  onNotify?: (msg: string) => void;
  saving: boolean;
  agentBusy: boolean;
  agentStage?: StageMode;
  agentStatusLabel?: string;
  onStopAgent?: () => void;
  isLiveModel?: boolean;
  openCritiqueCount: number;
  onOpenModelSettings?: () => void;
  onExpandChat: () => void;
  onChangeStage: (stage: StageMode) => void;
  onSelectTension: (tensionId: string) => void;
  onUpdateTension?: (tensionId: string, patch: Partial<Omit<TensionCard, 'id'>>) => void;
  onShuffleTension?: (tensionId: string) => Promise<void> | void;
  shufflingTensionId?: string | null;
  onSelectDesignSystem: (slug: string, accent: string) => void;
  onPreviewDesignSystem: (item: DesignSystemCatalogItem) => void;
  onEditDesignSystem?: (item: DesignSystemCatalogItem, tab?: DesignSystemModalTab) => void;
  onDuplicateDesignSystem?: (item: DesignSystemCatalogItem) => void;
  onOpenCreateDesignSystem: () => void;
  onOpenExtractUrlDesignSystem?: () => void;
  onOpenImportDesignSystem?: () => void;
  onSelectWireframeTemplate: (slug: string) => void;
  onChangeWireframeConfig?: (patch: Partial<WireframeLayoutConfig>) => void;
  onUpdateBrief?: (nextBrief: string, baseBrief?: string) => void;
  onGenerateIdeaSpec?: () => Promise<void>;
  onUpdateIdeaScope?: (surfaceId: string, selectedIds: string[]) => void;
  onUpdateIdeaScopeOption?: (
    surfaceId: string,
    optionId: string,
    patch: { label?: string; description?: string; tag?: string }
  ) => void;
  onAddIdeaScopeOption?: (
    surfaceId: string | null,
    input: { label: string; description?: string; tag?: string }
  ) => void;
  onDeleteIdeaScopeOption?: (surfaceId: string, optionId: string) => void;
  onRefineIdeaScope?: (surfaceId: string, selectedIds: string[]) => void;
  onSyncSketchFromIdea: () => Promise<void>;
  onSyncPrototypeFromIdea: () => Promise<void>;
  onSyncPrototypeFromSketch: (payload?: {
    pngBase64?: string;
    elementCount?: number;
    scene?: ExcalidrawSketchScene;
  }) => Promise<void>;
  onDismissSketchDrift: () => void;
  onDismissPrototypeDrift: () => void;
  onDismissPrototypeDesignSystemDrift?: () => void;
  onReverseSyncFromPrototype?: (target: 'idea' | 'sketch' | 'both') => Promise<void> | void;
  onDismissReverseDrift?: () => void;
  onGenerateWireframeSketch: () => Promise<void>;
  onFixRuntimeError?: (filePath: string, errorMessage: string) => Promise<void>;
  /** Progressive script-suspended live write_html streaming preview frame */
  streamingHtmlPreview?: StreamingHtmlPreviewFrame | null;
  /** Post-generation automatic first-frame telemetry probe trigger */
  autoAuditRequest?: { requestId: string; filePath: string } | null;
  onFirstFrameTelemetry?: (
    filePath: string,
    telemetry: PrototypeFirstFrameTelemetry,
    requestId: string
  ) => void;
  /** Active Stage 2 Excalidraw selected element IDs */
  selectedSketchElementIds?: string[];
  onSelectedSketchElementsChange?: (selectedIds: string[]) => void;
  onRegisterSketchSelectionReader?: (reader: (() => string[]) | null) => void;
  onTidyFreedrawSketch?: (selectedIds: string[]) => Promise<void> | void;
  onSketchSceneChange: (scene: ExcalidrawSketchScene, meta?: { isInitialSync?: boolean }) => void;
  onSaveSketch: (
    scene: ExcalidrawSketchScene,
    opts?: { auto?: boolean; keepalive?: boolean; replaceAll?: boolean }
  ) => Promise<void>;
  onSelectScreenFile: (filePath: string) => void;
  onAddScreenFile: (
    title: string,
    filePath: string,
    opts?: { generateWithAi?: boolean }
  ) => void;
  onRenameScreenFile: (oldFilePath: string, nextTitle: string, nextFilePath?: string) => void;
  onDeleteScreenFile: (filePath: string) => void;
  onReorderScreens?: (orderedFilePaths: string[]) => void;
  onDuplicateScreenFile?: (filePath: string) => void;
  onSetEntryScreen?: (filePath: string) => void;
  onUpdatePrototypeConfig?: (patch: Partial<PrototypeConfig>) => void;
  onSplitToMultiPage?: () => void;
  onMergeToSinglePage?: () => void;
  onCollapseToSinglePage?: (keepFilePath?: string) => void;
  onFillMissingStatesWithAi?: (missingStates: PrototypeViewState[]) => void;
  onCreateBrokenLinkScreen?: (targetFilePath: string, fromFilePath: string, withAi: boolean) => void;
  onConvertBrokenLinksToInPage?: (fromFilePath: string, missingTargets: string[]) => void;
  /** Optional initial open state for the Pages & Links explorer sidebar (defaults to false) */
  defaultShowFiles?: boolean;
  /** Optional initial open state for the HTML Code Editor view (defaults to false) */
  defaultShowCode?: boolean;
  /** Optional SSR/URL-hydrated workspace view state & change notifier */
  initialWorkspaceQuery?: ProjectRouteQuery;
  workspaceQuerySyncRev?: number;
  externalOverlayOpen?: boolean;
  onWorkspaceViewChange?: (snapshot: ProjectRightWorkspaceUrlSnapshot) => void;
  /** Optional controlled/synced view state from parent (for Command Palette & Agent previewContext) */
  viewState?: PrototypeViewState;
  onViewStateChange?: (mode: PrototypeViewState) => void;
  onViewportChange?: (viewport: 'desktop' | 'tablet' | 'mobile') => void;
  onUpdateTweaks: (patch: Partial<DesignTweaks>, projectId?: string) => void;
  onCommitManualEdit: (
    filePath: string,
    nextHtml: string,
    summary: string,
    baseHtml?: string,
    opts?: { silent?: boolean; projectId?: string; keepalive?: boolean }
  ) => void;
  onSubmitDrawAnnotation: (submission: DrawAnnotationSubmission) => Promise<void>;
  onCreateCanvasComment: (input: {
    filePath: string;
    elementId: string;
    elementLabel: string;
    selector?: string;
    htmlHint?: string;
    xPct: number;
    yPct: number;
    anchorRect?: { x: number; y: number; width: number; height: number };
    body: string;
    mentionedUserIds?: string[];
  }) => Promise<void>;
  onResolveComment: (commentId: string, resolved: boolean) => Promise<void>;
  onDeleteComment: (commentId: string) => Promise<void>;
  onQuoteToChat: (quote: string, autoSendPrompt?: string) => void;
  onDigestAllComments: () => void;
  onToggleCritique: () => void;
  onToggleVersions: () => void;
  onOpenShare: () => void;
  onRegisterSketchFlush?: (fn: (() => Promise<void>) | null) => void;
  onRegisterSketchRemoteApplier?: (
    fn:
      | ((delta: SketchCrdtDeltaPayload & { batchFrame?: boolean }) => ExcalidrawSketchScene | null)
      | null
  ) => void;
  onRegisterTweaksFlush?: (fn: (() => void) | null) => void;
  onRegisterManualEditFlush?: (fn: (() => void) | null) => void;
  onRegisterCodeLeaveGuard?: (
    guard: {
      hasUnsavedEdits: () => boolean;
      promptLeave: (onConfirm: () => void) => void;
    } | null
  ) => void;
  canWriteProject?: boolean;
  canWriteDesignSystem?: boolean;
  canManageComments?: boolean;
  canManageVault?: boolean;
  currentUserId?: string;
  /** Workspace members available for `@成员` autocomplete inside comments */
  workspaceMembers?: WorkspaceMemberInfo[];
  /** Live multi-user presence & real-time collaboration callbacks */
  collabPeers?: CollabPresencePeer[];
  collabCursorStore?: CollabCursorStore;
  collabTransport?: 'ws' | 'sse' | 'connecting' | 'offline';
  onSendCollabCursor?: (
    cursor: CollabCursorState | null,
    selectedElementIds?: Record<string, true>
  ) => void;
  onSendSketchOps?: (delta: SketchCrdtDeltaPayload) => boolean | void;
  onRemoteSketchApplied?: (
    scene: ExcalidrawSketchScene,
    opts?: { replaceAll?: boolean }
  ) => void;
  /** Exact `sketchSceneJson` last emitted by the mounted SketchCanvasHost so local edits skip reverse JSON.parse & prop churn */
  canvasSyncedSketchJson?: string | null;
  /** Optional comment ID to auto-highlight when jumping from a notification */
  focusCommentId?: string | null;
  onFocusCommentConsumed?: () => void;
}

const VIEW_STATES: ReadonlyArray<{
  id: PrototypeViewState;
  label: string;
  description: string;
}> = [
  { id: 'populated', label: '正常态', description: '完整业务数据视图' },
  { id: 'empty', label: '空态', description: '冷启动或无数据时展示' },
  { id: 'loading', label: '加载态', description: '数据请求骨架占位' },
  { id: 'error', label: '报错态', description: '网络异常与恢复引导' },
];

const THEME_POLARITY_OPTIONS: ReadonlyArray<{
  id: ThemePolarity;
  label: string;
  shortLabel: string;
}> = [
  { id: 'auto', label: '跟随规范', shortLabel: '自动' },
  { id: 'light', label: '浅色模式', shortLabel: '浅色' },
  { id: 'dark', label: '深色模式', shortLabel: '深色' },
];

const PROTOTYPE_ARCH_OPTIONS: ReadonlyArray<{
  id: PrototypeArchitecture;
  label: string;
  hint: string;
}> = [
  { id: 'auto', label: '自动', hint: '联动阶段 2 草图页数自动决策' },
  { id: 'single-spa', label: '单文件 SPA', hint: '集中在 index.html 内切换视图' },
  { id: 'multi-page', label: '多页面流程', hint: '拆分为多个独立 .html 页面互跳' },
];

function renderViewStateIcon(mode: PrototypeViewState, cls = 'h-3.5 w-3.5') {
  if (mode === 'empty') return <Inbox className={cls} />;
  if (mode === 'loading') return <Loader2 className={cls} />;
  if (mode === 'error') return <AlertCircle className={cls} />;
  return <CheckCircle2 className={cls} />;
}

interface ScreenStateCapabilities {
  nativeStates: Record<PrototypeViewState, boolean>;
  hasHook: boolean;
}

function quickContentHash(str: string): string {
  let h = 5381;
  for (let i = 0; i < str.length; i += 1) {
    h = ((h << 5) + h) ^ str.charCodeAt(i);
  }
  return `${str.length}:${(h >>> 0).toString(16)}`;
}

interface TweaksInspectorDrawerProps {
  projectId: string;
  tweaks: DesignTweaks;
  themePolarity: ThemePolarity;
  dsIsNativeDark: boolean;
  designSystems?: readonly DesignSystemCatalogItem[];
  workspaceFonts?: readonly WorkspaceResourceRecord[];
  activeDesignSystemSlug?: string;
  onSelectDesignSystem?: (slug: string, accent: string) => void;
  prototypeDesignSystemChanged?: boolean;
  isLiveModel?: boolean;
  agentBusy?: boolean;
  onRestylePrototypeWithDesignSystem?: () => void;
  onPreviewTweaks: (preview: DesignTweaks) => void;
  onCommitTweaks: (patch: Partial<DesignTweaks>, targetProjectId?: string) => void;
  onChangeThemePolarity: (polarity: ThemePolarity) => void;
  onResetTweaks: () => void;
  allowExternalAssets?: boolean;
  onToggleAllowExternalAssets?: (next: boolean) => void;
  onClose: () => void;
  bottomSplitBelowLg?: boolean;
  onRegisterFlush?: (fn: (() => void) | null) => void;
}

function buildTargetPatchMeta(t: ManualEditTarget | null | undefined): ManualEditPatchTargetMeta | undefined {
  if (!t) return undefined;
  const initTxt = t.initialText ?? (t.fields?.text ?? t.text ?? undefined);
  return {
    tagName: t.tagName,
    ...(t.className?.trim() ? { className: t.className.trim() } : {}),
    ...(initTxt ? { beforeText: initTxt } : {}),
    ...(t.initialTextSegments && Object.keys(t.initialTextSegments).length > 0
      ? { beforeSegments: t.initialTextSegments }
      : {}),
    ...(t.initialInlineStyles && Object.keys(t.initialInlineStyles).length > 0
      ? { beforeStyles: t.initialInlineStyles }
      : {}),
    ...(t.initialAttributes && Object.keys(t.initialAttributes).length > 0
      ? { beforeAttrs: t.initialAttributes }
      : {}),
    ...(t.itemKey ? { itemKey: t.itemKey } : {}),
  };
}

const TweaksInspectorDrawer: React.FC<TweaksInspectorDrawerProps> = React.memo(
  ({
    projectId,
    tweaks,
    themePolarity,
    dsIsNativeDark,
    designSystems = [],
    workspaceFonts = [],
    activeDesignSystemSlug = '',
    onSelectDesignSystem,
    prototypeDesignSystemChanged = false,
    isLiveModel = false,
    agentBusy = false,
    onRestylePrototypeWithDesignSystem,
    onPreviewTweaks,
    onCommitTweaks,
    onChangeThemePolarity,
    onResetTweaks,
    allowExternalAssets = false,
    onToggleAllowExternalAssets,
    onClose,
    bottomSplitBelowLg = false,
    onRegisterFlush,
  }) => {
    const { isEn, locale, localizeNode } = useI18n();
    const groupedDsForTweaks = useMemo(
      () => (designSystems.length > 0 ? groupDesignSystemsForSelect([...designSystems], locale) : []),
      [designSystems, locale]
    );
    const resolvedActiveDs = useMemo(
      () => findDesignSystemBySlug(activeDesignSystemSlug, [...designSystems]),
      [activeDesignSystemSlug, designSystems]
    );
    const [draft, setDraft] = useState<Partial<DesignTweaks> | null>(null);
    const draftRef = useRef<Partial<DesignTweaks> | null>(null);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const sliderPointerActiveRef = useRef(false);
    const sliderWindowCleanupRef = useRef<(() => void) | null>(null);
    const tweaksRef = useRef(tweaks);
    tweaksRef.current = tweaks;
    const onCommitRef = useRef(onCommitTweaks);
    onCommitRef.current = onCommitTweaks;
    const onPreviewRef = useRef(onPreviewTweaks);
    onPreviewRef.current = onPreviewTweaks;

    const effectiveTweaks: DesignTweaks = draft
      ? applyDesignTweaksPatch(tweaks, draft)
      : tweaks;

    const flushDraft = useCallback(() => {
      sliderWindowCleanupRef.current?.();
      sliderWindowCleanupRef.current = null;
      sliderPointerActiveRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const pending = draftRef.current;
      if (!pending) return;
      draftRef.current = null;
      setDraft(null);
      onCommitRef.current(pending, projectId);
    }, [projectId]);

    const beginSliderGesture = useCallback(() => {
      sliderPointerActiveRef.current = true;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (typeof window === 'undefined' || sliderWindowCleanupRef.current) return;
      const detach = () => {
        window.removeEventListener('pointerup', finish, true);
        window.removeEventListener('pointercancel', finish, true);
        window.removeEventListener('mouseup', finish, true);
        window.removeEventListener('touchend', finish, true);
        window.removeEventListener('blur', finish);
        sliderWindowCleanupRef.current = null;
      };
      const finish = () => {
        detach();
        flushDraft();
      };
      sliderWindowCleanupRef.current = detach;
      window.addEventListener('pointerup', finish, true);
      window.addEventListener('pointercancel', finish, true);
      window.addEventListener('mouseup', finish, true);
      window.addEventListener('touchend', finish, true);
      window.addEventListener('blur', finish);
    }, [flushDraft]);

    const cancelDraft = useCallback(() => {
      sliderWindowCleanupRef.current?.();
      sliderWindowCleanupRef.current = null;
      sliderPointerActiveRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      draftRef.current = null;
      setDraft(null);
    }, []);

    useEffect(() => {
      onRegisterFlush?.(flushDraft);
      return () => onRegisterFlush?.(null);
    }, [onRegisterFlush, flushDraft]);

    useEffect(() => {
      const commitForProject = onCommitTweaks;
      const targetProjectId = projectId;
      return () => {
        sliderWindowCleanupRef.current?.();
        sliderWindowCleanupRef.current = null;
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        if (draftRef.current) {
          const pending = draftRef.current;
          draftRef.current = null;
          commitForProject(pending, targetProjectId);
        }
      };
      // Keyed strictly by projectId so slider ticks never prematurely flush or commit to the wrong project
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId]);

    useEffect(() => {
      setDraft(null);
    }, [projectId]);

    const handleSliderChange = useCallback((patch: Partial<DesignTweaks>) => {
      const merged = { ...(draftRef.current || {}), ...patch };
      draftRef.current = merged;
      setDraft(merged);
      onPreviewRef.current(applyDesignTweaksPatch(tweaksRef.current, merged));
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (sliderPointerActiveRef.current) return;
      const targetProjectId = projectId;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (sliderPointerActiveRef.current) return;
        const pending = draftRef.current;
        if (!pending) return;
        draftRef.current = null;
        setDraft(null);
        onCommitRef.current(pending, targetProjectId);
      }, 240);
    }, [projectId]);

    const commitWithPendingDraft = useCallback((patch: Partial<DesignTweaks>) => {
      sliderWindowCleanupRef.current?.();
      sliderWindowCleanupRef.current = null;
      sliderPointerActiveRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const pending = draftRef.current;
      draftRef.current = null;
      const mergedPatch = pending ? { ...pending, ...patch } : patch;
      if (pending) {
        setDraft(null);
      }
      onPreviewRef.current(applyDesignTweaksPatch(tweaksRef.current, mergedPatch));
      onCommitRef.current(mergedPatch, projectId);
    }, [projectId]);

    return localizeNode(
      <aside
        data-workspace-drawer="right"
        data-tweaks-drawer="true"
        className={`od-landscape-side-inspector thin-scroll absolute inset-y-2 right-2 z-30 min-h-0 w-[244px] max-w-[calc(100%-16px)] shrink-0 overflow-y-auto rounded-[8px] border border-black/[0.08] bg-white p-3.5 text-[12px] shadow-xl max-sm:static max-sm:inset-auto max-sm:z-auto max-sm:max-h-[44%] max-sm:min-h-0 max-sm:w-full max-sm:max-w-none max-sm:shadow-none ${
          bottomSplitBelowLg
            ? 'md:max-lg:static md:max-lg:inset-auto md:max-lg:z-auto md:max-lg:max-h-[40%] md:max-lg:min-h-0 md:max-lg:w-full md:max-lg:max-w-none md:max-lg:shadow-none '
            : ''
        }xl:static xl:inset-auto xl:z-auto xl:shadow-none`}
      >
        <div className="flex items-center justify-between border-b border-black/[0.06] pb-2.5">
          <span className="font-medium text-[#141413]">外观微调</span>
          <button
            onClick={() => {
              flushDraft();
              onClose();
            }}
            className="rounded p-0.5 text-[#8e8d87] hover:bg-black/[0.04]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="mt-3.5 space-y-4">
          {designSystems.length > 0 && onSelectDesignSystem && (
            <div>
              <div className="mb-1.5 flex items-center justify-between text-[11px] text-[#666560]">
                <span className="inline-flex items-center gap-1.5">
                  {resolvedActiveDs && (
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full border border-black/15"
                      style={{ background: resolvedActiveDs.swatch.accent }}
                    />
                  )}
                  <span>视觉设计规范</span>
                </span>
                {prototypeDesignSystemChanged && (
                  <span className="text-[10px] font-medium text-[#15803d]">
                    {isEn ? 'Live tokens' : '实时变量'}
                  </span>
                )}
              </div>
              <StudioSelect
                size="sm"
                aria-label="切换项目视觉设计规范"
                data-hidesign-tweaks-ds-select="true"
                value={resolvedActiveDs?.slug ?? activeDesignSystemSlug}
                onChange={(e) => {
                  const nextSlug = e.target.value;
                  if (!nextSlug) return;
                  flushDraft();
                  const matched = findDesignSystemBySlug(nextSlug, [...designSystems]);
                  onSelectDesignSystem(matched?.slug ?? nextSlug, matched?.swatch.accent ?? '#141413');
                }}
                className="rounded-[6px] border border-black/[0.1] bg-[#fafaf9] px-2.5 py-1.5 text-[11.5px] text-[#141413] transition focus-within:border-[#141413] focus-within:bg-white"
              >
                {!resolvedActiveDs && activeDesignSystemSlug && (
                  <option value={activeDesignSystemSlug}>
                    <RawText>
                      {formatDesignSystemCompactLabel(
                        activeDesignSystemSlug,
                        [...designSystems],
                        locale
                      )}
                    </RawText>
                  </option>
                )}
                {groupedDsForTweaks.map((group) => (
                  <optgroup key={group.id} label={group.label}>
                    {group.items.map((ds) => (
                      <option key={ds.slug} value={ds.slug}>
                        <RawText>
                          {isEn
                            ? formatDesignSystemSelectOptionLabel(ds, locale)
                            : formatDesignSystemSelectOptionLabel(ds)}
                        </RawText>
                      </option>
                    ))}
                  </optgroup>
                ))}
              </StudioSelect>
            </div>
          )}

          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-[#666560]">
              <span>原型字体</span>
              <InfoTip
                size="xs"
                label="原型字体说明"
                content="仅作用于当前原型预览与导出，独立于平台界面字体。"
              />
            </div>
            <div className="grid grid-cols-2 gap-1">
              {(
                [
                  { id: 'design-system', label: '跟随规范' },
                  { id: 'sans', label: '现代无衬线' },
                  { id: 'editorial', label: '编辑衬线' },
                  { id: 'rounded', label: '圆润亲和' },
                  { id: 'artistic', label: '艺术手写' },
                  { id: 'mono', label: '等宽工程' },
                ] as const
              ).map((fm) => (
                <button
                  key={fm.id}
                  type="button"
                  onClick={() => commitWithPendingDraft({ fontMood: fm.id })}
                  className={`rounded-[6px] border px-2 py-1 text-[11px] transition ${
                    (effectiveTweaks.fontMood || 'design-system') === fm.id
                      ? 'border-[#141413] bg-[#141413] font-medium text-white'
                      : 'border-black/[0.08] bg-[#fafaf9] text-[#575652] hover:border-black/[0.22]'
                  }`}
                >
                  {fm.label}
                </button>
              ))}
            </div>
          </div>

          {workspaceFonts.length > 0 && (
            <div className="space-y-2 rounded-[6px] border border-black/[0.08] bg-[#faf9f6] p-2.5">
              <div className="text-[11px] font-medium text-[#141413]">空间资源库自定义字体</div>
              <div className="grid grid-cols-1 gap-2">
                <label className="block space-y-1">
                  <span className="text-[10.5px] text-[#666560]">标题字体</span>
                  <StudioSelect
                    size="sm"
                    value={effectiveTweaks.customFontDisplayUri || ''}
                    onChange={(e) => {
                      const uri = e.target.value;
                      const hit = workspaceFonts.find((f) => f.uri === uri);
                      const fam =
                        hit?.metaJson.kind === 'font' ? hit.metaJson.fontFamily : hit?.name;
                      commitWithPendingDraft({
                        customFontDisplayUri: uri || undefined,
                        customFontDisplay: fam || undefined,
                      });
                    }}
                    className="h-7 rounded-[5px] border border-black/[0.1] bg-white px-2 text-[11px]"
                  >
                    <option value="">跟随规范 / 气质</option>
                    {workspaceFonts.map((f) => (
                      <option key={f.id} value={f.uri}>
                        {f.name}
                      </option>
                    ))}
                  </StudioSelect>
                </label>
                <label className="block space-y-1">
                  <span className="text-[10.5px] text-[#666560]">正文字体</span>
                  <StudioSelect
                    size="sm"
                    value={effectiveTweaks.customFontBodyUri || ''}
                    onChange={(e) => {
                      const uri = e.target.value;
                      const hit = workspaceFonts.find((f) => f.uri === uri);
                      const fam =
                        hit?.metaJson.kind === 'font' ? hit.metaJson.fontFamily : hit?.name;
                      commitWithPendingDraft({
                        customFontBodyUri: uri || undefined,
                        customFontBody: fam || undefined,
                      });
                    }}
                    className="h-7 rounded-[5px] border border-black/[0.1] bg-white px-2 text-[11px]"
                  >
                    <option value="">跟随规范 / 气质</option>
                    {workspaceFonts.map((f) => (
                      <option key={f.id} value={f.uri}>
                        {f.name}
                      </option>
                    ))}
                  </StudioSelect>
                </label>
              </div>
            </div>
          )}

          <div>
            <div className="mb-1.5 flex items-center justify-between text-[11px] text-[#666560]">
              <span>主强调色</span>
              {effectiveTweaks.accentColor ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="font-mono text-[#8e8d87]">
                    <RawText>{effectiveTweaks.accentColor}</RawText>
                  </span>
                  <button
                    type="button"
                    data-reset-tweak="accentColor"
                    onClick={() => commitWithPendingDraft({ accentColor: undefined })}
                    className="rounded px-1 py-0.5 text-[10.5px] text-[#666560] underline decoration-black/20 underline-offset-2 transition hover:bg-black/[0.04] hover:text-[#141413]"
                  >
                    跟随规范
                  </button>
                </span>
              ) : (
                <span className="font-mono text-[#8e8d87]">跟随规范</span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {['#141413', '#1d4ed8', '#15803d', '#b45309', '#be123c', '#0f766e'].map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() =>
                    commitWithPendingDraft({
                      accentColor: effectiveTweaks.accentColor === c ? undefined : c,
                    })
                  }
                  className={`grid h-5 w-5 place-items-center rounded-full border ${
                    effectiveTweaks.accentColor === c
                      ? 'border-[#141413] ring-2 ring-black/15'
                      : 'border-black/10'
                  }`}
                  style={{ background: c }}
                >
                  {effectiveTweaks.accentColor === c && <Check className="h-3 w-3 text-white" />}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between text-[11px] text-[#666560]">
              <span>圆角半径</span>
              {typeof effectiveTweaks.radiusPx === 'number' ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="font-mono tabular-nums">
                    <RawText>{`${effectiveTweaks.radiusPx}px`}</RawText>
                  </span>
                  <button
                    type="button"
                    data-reset-tweak="radiusPx"
                    onClick={() => commitWithPendingDraft({ radiusPx: undefined })}
                    className="rounded px-1 py-0.5 text-[10.5px] text-[#666560] underline decoration-black/20 underline-offset-2 transition hover:bg-black/[0.04] hover:text-[#141413]"
                  >
                    跟随规范
                  </button>
                </span>
              ) : (
                <span className="font-mono tabular-nums text-[#8e8d87]">跟随规范</span>
              )}
            </div>
            <input
              type="range"
              min={0}
              max={18}
              value={typeof effectiveTweaks.radiusPx === 'number' ? effectiveTweaks.radiusPx : 6}
              onPointerDown={beginSliderGesture}
              onMouseDown={beginSliderGesture}
              onTouchStart={beginSliderGesture}
              onChange={(e) => handleSliderChange({ radiusPx: Number(e.target.value) })}
              onPointerUp={flushDraft}
              onPointerCancel={flushDraft}
              onBlur={flushDraft}
              className="w-full accent-[#141413]"
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between text-[11px] text-[#666560]">
              <span>留白密度</span>
              {Math.round(effectiveTweaks.densityScale * 100) !== 100 ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="font-mono tabular-nums">
                    <RawText>{`${Math.round(effectiveTweaks.densityScale * 100)}%`}</RawText>
                  </span>
                  <button
                    type="button"
                    data-reset-tweak="densityScale"
                    onClick={() => commitWithPendingDraft({ densityScale: 1 })}
                    className="rounded px-1 py-0.5 font-mono text-[10.5px] text-[#666560] underline decoration-black/20 underline-offset-2 transition hover:bg-black/[0.04] hover:text-[#141413]"
                  >
                    <RawText>100%</RawText>
                  </button>
                </span>
              ) : (
                <span className="font-mono tabular-nums">
                  <RawText>{`${Math.round(effectiveTweaks.densityScale * 100)}%`}</RawText>
                </span>
              )}
            </div>
            <input
              type="range"
              min={0.85}
              max={1.25}
              step={0.01}
              value={effectiveTweaks.densityScale}
              onPointerDown={beginSliderGesture}
              onMouseDown={beginSliderGesture}
              onTouchStart={beginSliderGesture}
              onChange={(e) => handleSliderChange({ densityScale: Number(e.target.value) })}
              onPointerUp={flushDraft}
              onPointerCancel={flushDraft}
              onBlur={flushDraft}
              className="w-full accent-[#141413]"
            />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between text-[11px] text-[#666560]">
              <span>主题明暗极性</span>
              <span className="font-mono text-[10px] text-[#8e8d87]">
                {isEn
                  ? `Default: ${dsIsNativeDark ? 'Dark' : 'Light'}`
                  : `规范默认${dsIsNativeDark ? '深色' : '浅色'}`}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-1">
              {THEME_POLARITY_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    flushDraft();
                    onChangeThemePolarity(opt.id);
                  }}
                  className={`inline-flex items-center justify-center gap-1 rounded-[6px] border px-2 py-1.5 text-[11px] transition ${
                    themePolarity === opt.id
                      ? 'border-[#141413] bg-[#141413] font-medium text-white'
                      : 'border-black/[0.08] bg-[#fafaf9] text-[#575652] hover:border-black/[0.22]'
                  }`}
                >
                  {opt.id === 'auto' ? (
                    <SunMoon className="h-3 w-3" />
                  ) : opt.id === 'light' ? (
                    <Sun className="h-3 w-3" />
                  ) : (
                    <Moon className="h-3 w-3" />
                  )}
                  <span>{opt.shortLabel}</span>
                </button>
              ))}
            </div>
          </div>

          {onToggleAllowExternalAssets && (
            <div className="rounded-[6px] border border-black/[0.08] bg-[#fafaf9] px-2.5 py-2">
              <label className="flex cursor-pointer items-start justify-between gap-2">
                <span className="min-w-0 flex-1">
                  <span className="block text-[11px] font-medium text-[#141413]">
                    {isEn ? 'Allow External CDN & Image Assets' : '允许外部 CDN 与图片资源'}
                  </span>
                  <span className="mt-0.5 block text-[10px] leading-snug text-[#8e8d87]">
                    {isEn
                      ? 'Off by default (strict 4-CDN font sandbox). Enable only if this prototype loads external HTTPS images or scripts.'
                      : '默认关闭（严格沙箱仅放行 4 大字体源）；若原型引用外部 HTTPS 图片或脚本可按需开启。'}
                  </span>
                </span>
                <input
                  type="checkbox"
                  data-hidesign-allow-external-assets="true"
                  checked={allowExternalAssets}
                  onChange={(e) => {
                    flushDraft();
                    onToggleAllowExternalAssets(e.target.checked);
                  }}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-[#141413]"
                />
              </label>
            </div>
          )}

          <button
            type="button"
            data-reset-all-tweaks="true"
            onClick={() => {
              cancelDraft();
              onResetTweaks();
            }}
            className="w-full rounded-[6px] border border-black/[0.08] py-1.5 text-[11px] text-[#666560] transition hover:border-black/[0.22] hover:text-[#141413]"
          >
            恢复设计规范默认样式
          </button>

          {prototypeDesignSystemChanged && isLiveModel && onRestylePrototypeWithDesignSystem && (
            <button
              type="button"
              disabled={agentBusy}
              data-hidesign-tweaks-restyle-ds="true"
              onClick={() => {
                flushDraft();
                onRestylePrototypeWithDesignSystem();
              }}
              className="w-full rounded-[6px] bg-[#141413] py-1.5 text-[11px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
            >
              {agentBusy ? '重绘中...' : '按新规范重绘原型'}
            </button>
          )}
        </div>
      </aside>
    );
  }
);
TweaksInspectorDrawer.displayName = 'TweaksInspectorDrawer';

interface IdeaDesignSystemPillProps {
  ds: DesignSystemCatalogItem;
  active: boolean;
  isRecommended: boolean;
  canWriteProject: boolean;
  effectiveCanWriteDs: boolean;
  onSelectDesignSystem: (slug: string, accent: string) => void;
  onPreviewDesignSystem: (item: DesignSystemCatalogItem) => void;
  onEditDesignSystem?: (item: DesignSystemCatalogItem, tab?: DesignSystemModalTab) => void;
}

const IdeaDesignSystemPill: React.FC<IdeaDesignSystemPillProps> = React.memo(({
  ds,
  active,
  isRecommended,
  canWriteProject,
  effectiveCanWriteDs,
  onSelectDesignSystem,
  onPreviewDesignSystem,
  onEditDesignSystem,
}) => {
  const { locale, isEn, tx, localizeNode } = useI18n();
  const customShortBadge =
    getDesignSystemSourceShortBadge(ds, locale) || tx('自建', 'Custom');

  if (ds.isCustom) {
    return localizeNode(
      <div
        className={`group flex min-w-0 items-center rounded-[7px] border text-[11.5px] transition-colors [contain:layout_style_paint] ${
          active
            ? 'border-[#141413] bg-[#141413] font-medium text-white'
            : canWriteProject
              ? 'border-black/[0.08] bg-white text-[#3d3d3a] hover:border-black/[0.22]'
              : 'border-black/[0.08] bg-white/80 text-[#3d3d3a]'
        }`}
      >
        <button
          type="button"
          disabled={!canWriteProject}
          onClick={() => {
            if (canWriteProject) onSelectDesignSystem(ds.slug, ds.swatch.accent);
          }}
          onDoubleClick={() =>
            effectiveCanWriteDs && onEditDesignSystem
              ? onEditDesignSystem(ds, 'edit')
              : onPreviewDesignSystem(ds)
          }
          title={
            canWriteProject
              ? isEn
                ? `${ds.name} (${customShortBadge})${ds.description ? ` — ${ds.description}` : ''} · Click to apply`
                : `${ds.name}（${customShortBadge}）${ds.description ? ` — ${ds.description}` : ''} · 单击选用`
              : isEn
                ? `${ds.name} (${customShortBadge} · Read-only)`
                : `${ds.name}（${customShortBadge} · 只读模式）`
          }
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pr-1 pl-2.5 text-left disabled:cursor-not-allowed disabled:opacity-75"
        >
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
            style={{ background: ds.swatch.accent }}
          />
          <span className="min-w-0 truncate">
            <RawText>{ds.name}</RawText>
          </span>
          {isRecommended && !active ? (
            <span className="ml-auto shrink-0 rounded bg-black/[0.06] px-1 text-[9.5px] text-[#575652]">
              推荐
            </span>
          ) : (
            <span
              className={`ml-auto shrink-0 rounded px-1 text-[9.5px] ${
                active
                  ? 'bg-white/15 text-white/85'
                  : 'bg-black/[0.06] text-[#575652]'
              }`}
            >
              {customShortBadge}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => onPreviewDesignSystem(ds)}
          title="预览规范组件"
          aria-label="预览规范组件"
          className={`od-hover-reveal grid h-5 w-5 shrink-0 place-items-center rounded-[5px] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 ${
            effectiveCanWriteDs ? 'mr-0.5' : 'mr-1'
          } ${
            active
              ? 'text-white/75 hover:bg-white/15 hover:text-white'
              : 'text-[#8e8d87] hover:bg-black/[0.06] hover:text-[#141413]'
          }`}
        >
          <Eye className="h-2.5 w-2.5" />
        </button>
        {effectiveCanWriteDs && (
          <button
            type="button"
            onClick={() =>
              onEditDesignSystem
                ? onEditDesignSystem(ds, 'edit')
                : onPreviewDesignSystem(ds)
            }
            title={`编辑「${ds.name}」规范`}
            aria-label={`编辑「${ds.name}」规范`}
            className={`mr-1 grid h-5 w-5 shrink-0 place-items-center rounded-[5px] transition-colors ${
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

  return localizeNode(
    <div
      className={`group flex items-center rounded-[7px] border text-[11.5px] transition-colors [contain:layout_style_paint] ${
        active
          ? 'border-[#141413] bg-[#141413] font-medium text-white'
          : canWriteProject
            ? 'border-black/[0.08] bg-white text-[#3d3d3a] hover:border-black/[0.22]'
            : 'border-black/[0.08] bg-white/80 text-[#3d3d3a]'
      }`}
    >
      <button
        type="button"
        disabled={!canWriteProject}
        onClick={() => {
          if (canWriteProject) onSelectDesignSystem(ds.slug, ds.swatch.accent);
        }}
        onDoubleClick={() => onPreviewDesignSystem(ds)}
        title={
          canWriteProject
            ? isEn
              ? `${ds.name} · ${
                  isRecommended
                    ? 'Recommended for active direction · Click to apply · Double-click to preview'
                    : 'Click to apply · Double-click to preview'
                }`
              : `${ds.name}${ds.description ? ` — ${ds.description}` : ''} · ${
                  isRecommended
                    ? '当前方向推荐规范 · 单击选用 · 双击预览组件'
                    : '单击选用 · 双击预览组件'
                }`
            : isEn
              ? `${ds.name} (Read-only)`
              : `${ds.name}（只读模式）`
        }
        className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pr-1 pl-2.5 text-left disabled:cursor-not-allowed disabled:opacity-75"
      >
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
          style={{ background: ds.swatch.accent }}
        />
        <span className="min-w-0 truncate">
          <RawText>{ds.name}</RawText>
        </span>
        {isRecommended && !active ? (
          <span className="ml-auto shrink-0 rounded bg-black/[0.06] px-1 text-[9.5px] text-[#575652]">
            推荐
          </span>
        ) : null}
      </button>
      <button
        type="button"
        onClick={() => onPreviewDesignSystem(ds)}
        title="预览规范组件"
        aria-label="预览规范组件"
        className={`od-hover-reveal mr-1 grid h-5 w-5 shrink-0 place-items-center rounded-[5px] opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 ${
          active
            ? 'text-white/75 hover:bg-white/15 hover:text-white'
            : 'text-[#8e8d87] hover:bg-black/[0.06] hover:text-[#141413]'
        }`}
      >
        <Eye className="h-2.5 w-2.5" />
      </button>
    </div>
  );
});
IdeaDesignSystemPill.displayName = 'IdeaDesignSystemPill';

const EMPTY_SKETCH_COLLABORATORS: SketchCollaboratorInput[] = [];
const EMPTY_SKETCH_SCENE: ExcalidrawSketchScene = { elements: [], appState: null, files: {} };
const EMPTY_COLLAB_PEERS: CollabPresencePeer[] = [];
const EMPTY_WORKSPACE_MEMBERS: WorkspaceMemberInfo[] = [];

const SVG_NS = 'http://www.w3.org/2000/svg';

interface PrototypeCursorDomNode {
  root: HTMLDivElement;
  path: SVGPathElement;
  badge: HTMLSpanElement;
  userId: string;
  userName: string;
  strokeColor: string;
  lastTransform: string;
}

function createPrototypeCursorDomNode(
  userId: string,
  userName: string,
  strokeColor: string
): PrototypeCursorDomNode {
  const root = document.createElement('div');
  root.setAttribute('data-collab-cursor-peer', userId);
  root.style.position = 'absolute';
  root.style.left = '0';
  root.style.top = '0';
  root.style.pointerEvents = 'none';
  root.style.willChange = 'transform';
  root.style.transition = 'transform 75ms linear';
  root.style.transform = 'translate3d(-9999px, -9999px, 0)';

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.style.display = 'block';
  svg.style.filter = 'drop-shadow(0 1px 1px rgba(0,0,0,0.16))';

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M1.5 1.5L6.2 14L8.3 8.8L13.5 6.8L1.5 1.5Z');
  path.setAttribute('fill', strokeColor);
  path.setAttribute('stroke', '#ffffff');
  path.setAttribute('stroke-width', '1.2');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);

  const badge = document.createElement('span');
  badge.textContent = userName;
  badge.style.backgroundColor = strokeColor;
  badge.style.marginLeft = '12px';
  badge.style.marginTop = '-4px';
  badge.style.display = 'inline-block';
  badge.style.whiteSpace = 'nowrap';
  badge.style.borderRadius = '4px';
  badge.style.padding = '2px 6px';
  badge.style.fontSize = '10px';
  badge.style.fontWeight = '500';
  badge.style.lineHeight = '1.2';
  badge.style.color = '#ffffff';
  badge.style.boxShadow = '0 1px 2px rgba(0,0,0,0.12)';

  root.appendChild(svg);
  root.appendChild(badge);
  return {
    root,
    path,
    badge,
    userId,
    userName,
    strokeColor,
    lastTransform: '',
  };
}

/**
 * GPU-composited Stage 3 prototype collaborator cursor overlay.
 * - Live browser mode (`cursorStore` provided): mounts a single isolated `contain: layout style`
 *   layer and updates cursor positions via `transform: translate3d(...)` inside `requestAnimationFrame`
 *   using cached `ResizeObserver` dimensions — 0 React re-renders, 0 browser Layouts, and O(1)
 *   short-circuiting on Stage 2 sketch cursors or other screens.
 * - Static / SSR fallback (`!cursorStore`): renders directly from `peers` prop.
 */
const PrototypeRemoteCursorsOverlay: React.FC<{
  peers: CollabPresencePeer[];
  cursorStore?: CollabCursorStore;
  activeFilePath: string;
}> = React.memo(({ peers, cursorStore, activeFilePath }) => {
  const { locale } = useI18n();
  const overlayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!cursorStore) return;
    const overlay = overlayRef.current;
    if (!overlay) return;

    const nodes = new Map<string, PrototypeCursorDomNode>();
    let overlayW = overlay.clientWidth;
    let overlayH = overlay.clientHeight;
    let rafId: number | null = null;

    const paint = () => {
      rafId = null;
      if (overlayW <= 0 || overlayH <= 0) {
        overlayW = overlay.clientWidth;
        overlayH = overlay.clientHeight;
      }
      const snapshot = cursorStore.getSnapshot();
      const activeIds = new Set<string>();

      for (const entry of snapshot.values()) {
        if (
          entry.stage !== 'prototype' ||
          !entry.cursor ||
          entry.cursor.kind !== 'prototype' ||
          entry.cursor.screenFilePath !== activeFilePath
        ) {
          continue;
        }
        activeIds.add(entry.clientId);
        let node = nodes.get(entry.clientId);
        const strokeColor = entry.color.stroke;
        const displayName = formatCollaboratorDisplayName(entry.userName, locale);
        if (!node) {
          node = createPrototypeCursorDomNode(entry.userId, displayName, strokeColor);
          nodes.set(entry.clientId, node);
          overlay.appendChild(node.root);
        } else {
          if (node.userId !== entry.userId) {
            node.userId = entry.userId;
            node.root.setAttribute('data-collab-cursor-peer', entry.userId);
          }
          if (node.userName !== displayName) {
            node.userName = displayName;
            node.badge.textContent = displayName;
          }
          if (node.strokeColor !== strokeColor) {
            node.strokeColor = strokeColor;
            node.path.setAttribute('fill', strokeColor);
            node.badge.style.backgroundColor = strokeColor;
          }
        }
        const xPx = Math.round(((entry.cursor.xPct / 100) * overlayW - 2) * 10) / 10;
        const yPx = Math.round(((entry.cursor.yPct / 100) * overlayH - 2) * 10) / 10;
        const transform = `translate3d(${xPx}px, ${yPx}px, 0)`;
        if (node.lastTransform !== transform) {
          node.lastTransform = transform;
          node.root.style.transform = transform;
        }
      }

      for (const [cid, node] of Array.from(nodes.entries())) {
        if (!activeIds.has(cid)) {
          node.root.remove();
          nodes.delete(cid);
        }
      }
    };

    const schedulePaint = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(paint);
      } else {
        paint();
      }
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (rect) {
          overlayW = rect.width;
          overlayH = rect.height;
          if (nodes.size > 0) schedulePaint();
        }
      });
      ro.observe(overlay);
    }

    const unsubscribe = cursorStore.subscribe((changedClientId) => {
      if (changedClientId) {
        const entry = cursorStore.getSnapshot().get(changedClientId);
        const matchesThisScreen = Boolean(
          entry &&
            entry.stage === 'prototype' &&
            entry.cursor &&
            entry.cursor.kind === 'prototype' &&
            entry.cursor.screenFilePath === activeFilePath
        );
        // Ignore Stage 2 sketch cursor moves and other prototype screens in O(1)
        if (!matchesThisScreen && !nodes.has(changedClientId)) {
          return;
        }
      }
      schedulePaint();
    });

    paint();

    return () => {
      unsubscribe();
      ro?.disconnect();
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      for (const node of nodes.values()) {
        node.root.remove();
      }
      nodes.clear();
    };
  }, [cursorStore, activeFilePath, locale]);

  if (cursorStore) {
    return (
      <div
        ref={overlayRef}
        aria-hidden="true"
        data-hidesign-prototype-cursors="true"
        style={{ contain: 'layout style' }}
        className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
      />
    );
  }

  // Static SSR fallback when rendered without a live client cursorStore
  const visibleCursors: Array<{
    clientId: string;
    userId: string;
    userName: string;
    strokeColor: string;
    xPct: number;
    yPct: number;
  }> = [];
  for (let i = 0; i < peers.length; i += 1) {
    const p = peers[i];
    if (
      p.stage === 'prototype' &&
      p.cursor &&
      p.cursor.kind === 'prototype' &&
      p.cursor.screenFilePath === activeFilePath
    ) {
      visibleCursors.push({
        clientId: p.clientId,
        userId: p.userId,
        userName: p.userName,
        strokeColor: p.color.stroke,
        xPct: p.cursor.xPct,
        yPct: p.cursor.yPct,
      });
    }
  }

  if (visibleCursors.length === 0) return null;

  return (
    <div
      aria-hidden="true"
      data-hidesign-prototype-cursors="true"
      style={{ contain: 'layout style' }}
      className="pointer-events-none absolute inset-0 z-30 overflow-hidden"
    >
      {visibleCursors.map((peer) => (
        <div
          key={peer.clientId}
          data-collab-cursor-peer={peer.userId}
          style={{
            left: `${peer.xPct}%`,
            top: `${peer.yPct}%`,
          }}
          className="absolute -translate-x-0.5 -translate-y-0.5"
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            className="drop-shadow-sm"
          >
            <path
              d="M1.5 1.5L6.2 14L8.3 8.8L13.5 6.8L1.5 1.5Z"
              fill={peer.strokeColor}
              stroke="#ffffff"
              strokeWidth="1.2"
              strokeLinejoin="round"
            />
          </svg>
          <span
            style={{ backgroundColor: peer.strokeColor }}
            className="ml-3 -mt-1 inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium text-white shadow-sm"
          >
            <RawText>{formatCollaboratorDisplayName(peer.userName, locale)}</RawText>
          </span>
        </div>
      ))}
    </div>
  );
});
PrototypeRemoteCursorsOverlay.displayName = 'PrototypeRemoteCursorsOverlay';

export const ProjectRightWorkspace: React.FC<ProjectRightWorkspaceProps> = React.memo(({
  project: rawProjectProp,
  stage,
  workflow: workflowProp,
  chatCollapsed,
  catalog,
  designMd,
  tokensCss: rawTokensCssProp,
  tokensPending = false,
  componentsHtml = '',
  brandAssets = [],
  workspaceResources = [],
  brandKits = [],
  resourceFontCss = '',
  resourceInlineMap,
  canManageOfficialLock = false,
  resourceDrawerOpen: controlledDrawerOpen,
  onToggleResourceDrawer,
  onChangeMountedBrandKit,
  onToggleBindResource,
  onCreateResource,
  onPromoteResource,
  onDeleteResource,
  onOpenFullResourceLibrary,
  onSyncProjectResources,
  onOpenBrandAssetsModal,
  onNotify,
  saving,
  agentBusy,
  agentStage,
  agentStatusLabel,
  onStopAgent,
  isLiveModel = false,
  openCritiqueCount,
  onOpenModelSettings,
  onExpandChat,
  onChangeStage,
  onSelectTension,
  onUpdateTension,
  onShuffleTension,
  shufflingTensionId = null,
  onSelectDesignSystem,
  onPreviewDesignSystem,
  onEditDesignSystem,
  onDuplicateDesignSystem,
  onOpenCreateDesignSystem,
  onOpenExtractUrlDesignSystem,
  onOpenImportDesignSystem,
  onSelectWireframeTemplate,
  onChangeWireframeConfig,
  onUpdateBrief,
  onGenerateIdeaSpec,
  onUpdateIdeaScope,
  onUpdateIdeaScopeOption,
  onAddIdeaScopeOption,
  onDeleteIdeaScopeOption,
  onRefineIdeaScope,
  onSyncSketchFromIdea,
  onSyncPrototypeFromIdea,
  onSyncPrototypeFromSketch,
  onDismissSketchDrift,
  onDismissPrototypeDrift,
  onDismissPrototypeDesignSystemDrift,
  onReverseSyncFromPrototype,
  onDismissReverseDrift,
  onGenerateWireframeSketch,
  onFixRuntimeError,
  streamingHtmlPreview = null,
  autoAuditRequest = null,
  onFirstFrameTelemetry,
  selectedSketchElementIds = [],
  onSelectedSketchElementsChange,
  onRegisterSketchSelectionReader,
  onTidyFreedrawSketch,
  onSketchSceneChange,
  onSaveSketch,
  onSelectScreenFile,
  onAddScreenFile,
  onRenameScreenFile,
  onDeleteScreenFile,
  onReorderScreens,
  onDuplicateScreenFile,
  onSetEntryScreen,
  onUpdatePrototypeConfig,
  onSplitToMultiPage,
  onMergeToSinglePage,
  onCollapseToSinglePage,
  onFillMissingStatesWithAi,
  onCreateBrokenLinkScreen,
  onConvertBrokenLinksToInPage,
  defaultShowFiles = false,
  defaultShowCode = false,
  initialWorkspaceQuery,
  workspaceQuerySyncRev = 0,
  externalOverlayOpen = false,
  onWorkspaceViewChange,
  viewState: viewStateProp,
  onViewStateChange,
  onViewportChange,
  onUpdateTweaks,
  onCommitManualEdit,
  onSubmitDrawAnnotation,
  onCreateCanvasComment,
  onResolveComment,
  onDeleteComment,
  onQuoteToChat,
  onDigestAllComments,
  onToggleCritique,
  onToggleVersions,
  onOpenShare,
  onRegisterSketchFlush,
  onRegisterSketchRemoteApplier,
  onRegisterTweaksFlush,
  onRegisterManualEditFlush,
  onRegisterCodeLeaveGuard,
  canWriteProject = true,
  canWriteDesignSystem,
  canManageComments = true,
  canManageVault = true,
  currentUserId,
  workspaceMembers = EMPTY_WORKSPACE_MEMBERS,
  collabPeers = EMPTY_COLLAB_PEERS,
  collabCursorStore,
  collabTransport = 'offline',
  onSendCollabCursor,
  onSendSketchOps,
  onRemoteSketchApplied,
  canvasSyncedSketchJson = null,
  focusCommentId,
  onFocusCommentConsumed,
}) => {
  const { locale, isEn, t, tx, localizeNode } = useI18n();
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const brandFontCss = useMemo(() => {
    const legacy = buildBrandAssetsFontFaceCss(brandAssets);
    return [legacy, resourceFontCss].filter(Boolean).join('\n');
  }, [brandAssets, resourceFontCss]);
  const tokensCss = useMemo(
    () => (brandFontCss ? `${rawTokensCssProp}\n${brandFontCss}` : rawTokensCssProp),
    [rawTokensCssProp, brandFontCss]
  );
  const [localResourceDrawerOpen, setLocalResourceDrawerOpen] = useState(false);
  const resourceDrawerOpen =
    controlledDrawerOpen !== undefined ? controlledDrawerOpen : localResourceDrawerOpen;
  const toggleResourceDrawer = useCallback(() => {
    if (onToggleResourceDrawer) onToggleResourceDrawer();
    else setLocalResourceDrawerOpen((prev) => !prev);
  }, [onToggleResourceDrawer]);
  const [pendingDroppedFont, setPendingDroppedFont] = useState<{
    targetId: string;
    uri: string;
    fontFamily: string;
    name: string;
  } | null>(null);
  const [savingStencil, setSavingStencil] = useState(false);
  const [syncingProjectResources, setSyncingProjectResources] = useState(false);
  const handleDropResourceRef = useRef<((msg: ManualEditDropResourceMessage) => void) | null>(null);
  const effectiveCanWriteDs = canWriteDesignSystem ?? canWriteProject;
  const project = useMemo(() => normalizeProjectScreens(rawProjectProp), [rawProjectProp]);
  const screens = project.productGraph.screens;
  const [lazyComponentsBySlug, setLazyComponentsBySlug] = useState<Record<string, string>>({});
  const inFlightComponentsSlugsRef = useRef<Set<string>>(new Set());
  const projectDsSlug = (project.productGraph.designSystemSlug || '').trim();
  const resolvedComponentsHtml =
    componentsHtml || (projectDsSlug ? lazyComponentsBySlug[projectDsSlug] || '' : '');
  const isHydratingSummary = Boolean(project.listSummaryOnly);
  const entryFilePath = resolveEntryScreenFilePath(project);
  const activeFilePath = project.activeScreenFilePath || entryFilePath || 'index.html';
  const fileKeys = Object.keys(project.files || {});
  const fileKeysSignature = fileKeys.join('|');
  const hasPrototypeFiles =
    fileKeys.length > 0 || Boolean(isHydratingSummary && (project.screenCount ?? 0) > 0);
  const isHydratingTargetScreen = Boolean(
    isHydratingSummary && hasPrototypeFiles && !(activeFilePath in project.files)
  );
  const rawHtml = isHydratingTargetScreen
    ? ''
    : project.files[activeFilePath] || (fileKeys[0] ? project.files[fileKeys[0]] : '') || '';
  const tweaks = project.productGraph.tweaks;
  const themePolarity = getTweaksThemePolarity(tweaks);
  const themeInfo = useMemo(
    () => resolveEffectiveThemePolarity(tweaks, tokensCss, themePolarity),
    [tweaks, tokensCss, themePolarity]
  );
  const liveTweaksPreviewRef = useRef<DesignTweaks>(tweaks);
  liveTweaksPreviewRef.current = tweaks;
  const tweaksPreviewRafRef = useRef(0);
  const pendingTweaksPreviewRef = useRef<DesignTweaks | null>(null);
  const onUpdateTweaksRef = useRef(onUpdateTweaks);
  onUpdateTweaksRef.current = onUpdateTweaks;

  useEffect(() => {
    return () => {
      if (tweaksPreviewRafRef.current) {
        cancelAnimationFrame(tweaksPreviewRafRef.current);
        tweaksPreviewRafRef.current = 0;
      }
    };
  }, []);

  const resolvedWireframeDevice = resolveWireframeConfig(
    project.productGraph.wireframeTemplateSlug,
    project.productGraph.wireframeConfig
  ).effectiveDevice;
  const entryScreenFpForNaturalVp = resolveEntryScreenFilePath(project);
  const entryHtmlForNaturalVp = project.files[entryScreenFpForNaturalVp] || '';
  const defaultProjectViewport = useMemo(
    () =>
      resolveInitialPrototypeViewport(
        project.productGraph.wireframeTemplateSlug,
        project.productGraph.wireframeConfig,
        project
      ),
    [
      project.productGraph.wireframeTemplateSlug,
      project.productGraph.wireframeConfig,
      project.productGraph.prototypeTemplateSlug,
      project.productGraph.prototypeConfig?.entryFilePath,
      screens,
      project.activeScreenFilePath,
      project.listSummaryOnly,
      project.files,
      entryScreenFpForNaturalVp,
      entryHtmlForNaturalVp,
    ]
  );
  const prevWireframeDeviceRef = useRef(resolvedWireframeDevice);
  const prevDefaultProjectViewportRef = useRef(defaultProjectViewport);
  const [viewport, setViewport] = useState<'desktop' | 'tablet' | 'mobile'>(
    () => initialWorkspaceQuery?.viewport ?? defaultProjectViewport
  );
  const [explicitViewportSelected, setExplicitViewportSelected] = useState<boolean>(() =>
    Boolean(initialWorkspaceQuery?.viewport)
  );
  useEffect(() => {
    if (agentBusy) return;
    if (prevDefaultProjectViewportRef.current === defaultProjectViewport) return;
    prevDefaultProjectViewportRef.current = defaultProjectViewport;
    if (!explicitViewportSelected) {
      setViewport(defaultProjectViewport);
    }
  }, [defaultProjectViewport, explicitViewportSelected, agentBusy]);
  useEffect(() => {
    onViewportChange?.(viewport);
  }, [viewport, onViewportChange]);

  const [internalViewState, setInternalViewState] = useState<PrototypeViewState>('populated');
  const viewState: PrototypeViewState = viewStateProp ?? internalViewState;
  const setViewState = useCallback(
    (next: PrototypeViewState) => {
      const normalized = normalizePrototypeViewState(next);
      setInternalViewState(normalized);
      onViewStateChange?.(normalized);
    },
    [onViewStateChange]
  );

  const [stateMenuOpen, setStateMenuOpen] = useState(false);
  const [deckStateMenuOpen, setDeckStateMenuOpen] = useState(false);
  const stateMenuRef = useRef<HTMLDivElement | null>(null);
  const stateMenuPanelRef = useRef<HTMLDivElement | null>(null);
  const [stateMenuShiftX, setStateMenuShiftX] = useState(0);
  const deckStateMenuRef = useRef<HTMLDivElement | null>(null);
  const deckTabsRef = useRef<HTMLDivElement | null>(null);
  const screenTabsRef = useRef<HTMLDivElement | null>(null);
  const filesDrawerRef = useRef<HTMLElement | null>(null);
  const ideaScrollRef = useRef<HTMLDivElement | null>(null);
  const inspectMetaPreRef = useRef<HTMLPreElement | null>(null);
  const codeTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingAnchorScrollRef = useRef<{
    filePath: string;
    elementId: string;
    selector?: string;
    yPct?: number;
    expiresAt: number;
  } | null>(null);
  const touchScreenDragRef = useRef<{
    pointerId: number;
    sourceFp: string;
    overFp: string | null;
    fromLongPress?: boolean;
  } | null>(null);
  const touchCardLongPressRef = useRef<{
    pointerId: number;
    fp: string;
    startX: number;
    startY: number;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const suppressCardClickUntilRef = useRef<number>(0);
  const [stateCapsByFile, setStateCapsByFile] = useState<Record<string, ScreenStateCapabilities>>({});
  const [navHistoryState, setNavHistoryState] = useState<{
    entries: Array<{ filePath: string; query: string; hash: string }>;
    index: number;
  }>({ entries: [], index: -1 });
  const navHistory = navHistoryState.entries;
  const navIndex = navHistoryState.index;
  const sharedStoreRef = useRef<Record<string, unknown>>({});
  const navParamsRef = useRef<{ query: string; hash: string }>({ query: '', hash: '' });
  const [navEnvRev, setNavEnvRev] = useState(0);
  const navHistoryActionRef = useRef(false);
  const [draggingScreenFp, setDraggingScreenFp] = useState<string | null>(null);
  const [dragOverScreenFp, setDragOverScreenFp] = useState<string | null>(null);
  const [pendingCodeLeave, setPendingCodeLeave] = useState<
    | { kind: 'switch-screen'; filePath: string; query?: string; hash?: string }
    | { kind: 'history'; direction: 'back' | 'forward' }
    | { kind: 'switch-stage'; stage: StageMode }
    | { kind: 'close-code' }
    | { kind: 'external-nav'; onConfirm: () => void }
    | null
  >(null);
  const [editMode, setEditMode] = useState(false);
  const [selectedEditTarget, setSelectedEditTarget] = useState<ManualEditTarget | null>(null);
  const [selectedEditIds, setSelectedEditIds] = useState<string[]>([]);
  const selectedEditTargetFileKeyRef = useRef<string | null>(null);
  const iframeCanvasFocusedByFileRef = useRef<Record<string, boolean | undefined>>({});
  const [flowReorderMode, setFlowReorderMode] = useState(false);
  const [flowCanvasMode, setFlowCanvasMode] = useState(() =>
    Boolean(hasPrototypeFiles && initialWorkspaceQuery?.view === 'flow')
  );

  useEffect(() => {
    if (
      stage !== 'prototype' ||
      !editMode ||
      Boolean(componentsHtml) ||
      !projectDsSlug ||
      Object.prototype.hasOwnProperty.call(lazyComponentsBySlug, projectDsSlug) ||
      inFlightComponentsSlugsRef.current.has(projectDsSlug) ||
      typeof fetch !== 'function'
    ) {
      return;
    }
    inFlightComponentsSlugsRef.current.add(projectDsSlug);
    const controller = new AbortController();
    fetch(`/api/assets?designSystem=${encodeURIComponent(projectDsSlug)}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { designSystem?: { componentsHtml?: string } } | null) => {
        inFlightComponentsSlugsRef.current.delete(projectDsSlug);
        const nextHtml = json?.designSystem?.componentsHtml || '';
        setLazyComponentsBySlug((prev) =>
          prev[projectDsSlug] === nextHtml ? prev : { ...prev, [projectDsSlug]: nextHtml }
        );
      })
      .catch(() => {
        inFlightComponentsSlugsRef.current.delete(projectDsSlug);
      });
    return () => {
      controller.abort();
      inFlightComponentsSlugsRef.current.delete(projectDsSlug);
    };
  }, [stage, editMode, componentsHtml, projectDsSlug, lazyComponentsBySlug]);
  const [drawOverlayOpen, setDrawOverlayOpen] = useState(false);
  const [commentMode, setCommentMode] = useState(false);
  const [showPins, setShowPins] = useState(true);
  const [pendingPin, setPendingPin] = useState<PendingPinDraft | null>(null);
  const [pinDraftBody, setPinDraftBody] = useState('');
  const [pinMentionedUserIds, setPinMentionedUserIds] = useState<string[]>([]);
  const [activePinId, setActivePinId] = useState<string | null>(null);
  const [presenceMenuOpen, setPresenceMenuOpen] = useState(false);
  const presenceMenuRef = useRef<HTMLDivElement | null>(null);
  const [anchorSnapshots, setAnchorSnapshots] = useState<Map<string, PreviewCommentSnapshot>>(
    () => new Map()
  );
  const [frameViewport, setFrameViewport] = useState<{ width: number; height: number }>({
    width: 1000,
    height: 700,
  });

  const [showTweaks, setShowTweaks] = useState(() =>
    Boolean(canWriteProject && initialWorkspaceQuery?.panel === 'tweaks')
  );
  const [showFiles, setShowFiles] = useState(
    () => initialWorkspaceQuery?.files ?? defaultShowFiles
  );
  const [inspectMetaFile, setInspectMetaFile] = useState<
    'DESIGN.md' | 'tokens.css' | 'sketch.json' | null
  >(() => initialWorkspaceQuery?.file ?? null);
  const [showCode, setShowCode] = useState(() =>
    initialWorkspaceQuery?.view === 'code' ? true : defaultShowCode
  );
  const [codeSplitMode, setCodeSplitMode] = useState(() =>
    initialWorkspaceQuery?.split !== undefined ? initialWorkspaceQuery.split : true
  );
  const [cmClientMounted, setCmClientMounted] = useState(false);
  const [codeFocusOdRequest, setCodeFocusOdRequest] = useState<{
    odId: string;
    seq: number;
  } | null>(null);
  const [codeSearchSeq, setCodeSearchSeq] = useState(0);
  const [codeCursorElement, setCodeCursorElement] = useState<{
    odId: string;
    tagName: string;
    line: number;
  } | null>(null);
  const [codeDraft, setCodeDraft] = useState(rawHtml);

  useEffect(() => {
    setCmClientMounted(true);
  }, []);
  const [deckMode, setDeckMode] = useState(() =>
    Boolean(hasPrototypeFiles && initialWorkspaceQuery?.view === 'deck')
  );

  useEffect(() => {
    if (externalOverlayOpen && showTweaks) {
      setShowTweaks(false);
    }
  }, [externalOverlayOpen, showTweaks]);

  const prevWorkspaceQuerySyncRevRef = useRef(workspaceQuerySyncRev);
  useEffect(() => {
    if (prevWorkspaceQuerySyncRevRef.current === workspaceQuerySyncRev) return;
    prevWorkspaceQuerySyncRevRef.current = workspaceQuerySyncRev;
    setViewport(initialWorkspaceQuery?.viewport ?? defaultProjectViewport);
    setExplicitViewportSelected(Boolean(initialWorkspaceQuery?.viewport));
    setShowTweaks(Boolean(canWriteProject && initialWorkspaceQuery?.panel === 'tweaks'));
    setShowFiles(initialWorkspaceQuery?.files ?? defaultShowFiles);
    setInspectMetaFile(initialWorkspaceQuery?.file ?? null);
    setShowCode(initialWorkspaceQuery?.view === 'code' ? true : defaultShowCode);
    setCodeSplitMode(
      initialWorkspaceQuery?.split !== undefined ? initialWorkspaceQuery.split : true
    );
    setFlowCanvasMode(Boolean(hasPrototypeFiles && initialWorkspaceQuery?.view === 'flow'));
    setDeckMode(Boolean(hasPrototypeFiles && initialWorkspaceQuery?.view === 'deck'));
  }, [
    workspaceQuerySyncRev,
    initialWorkspaceQuery,
    defaultProjectViewport,
    canWriteProject,
    defaultShowFiles,
    defaultShowCode,
    hasPrototypeFiles,
  ]);

  useEffect(() => {
    onWorkspaceViewChange?.({
      viewport,
      defaultViewport: defaultProjectViewport,
      showTweaks,
      showFiles,
      inspectMetaFile,
      showCode,
      codeSplitMode,
      flowCanvasMode,
      deckMode,
    });
  }, [
    onWorkspaceViewChange,
    viewport,
    defaultProjectViewport,
    showTweaks,
    showFiles,
    inspectMetaFile,
    showCode,
    codeSplitMode,
    flowCanvasMode,
    deckMode,
  ]);
  const [addingScreen, setAddingScreen] = useState(false);
  const [newScreenTitle, setNewScreenTitle] = useState('');
  const [newScreenFilePathDraft, setNewScreenFilePathDraft] = useState('');
  const [newScreenFilePathEdited, setNewScreenFilePathEdited] = useState(false);
  const [newScreenGenerateAi, setNewScreenGenerateAi] = useState(isLiveModel);
  const [renamingScreenFp, setRenamingScreenFp] = useState<string | null>(null);
  const [renameScreenDraft, setRenameScreenDraft] = useState('');
  const [renameScreenFileDraft, setRenameScreenFileDraft] = useState('');
  const [confirmDeleteScreenFp, setConfirmDeleteScreenFp] = useState<string | null>(null);
  const [confirmCollapseSingle, setConfirmCollapseSingle] = useState(false);
  const [showAllIdeaDs, setShowAllIdeaDs] = useState(false);
  const [ideaDesignMdOpen, setIdeaDesignMdOpen] = useState(false);
  const ideaDesignMdButtonId = useId();
  const ideaDesignMdPanelId = useId();
  const [ideaDsSearch, setIdeaDsSearch] = useState('');
  const [ideaDsCategory, setIdeaDsCategory] = useState('all');
  const [editingBrief, setEditingBrief] = useState(false);
  const [briefDraft, setBriefDraft] = useState(project.productGraph.brief);
  const [editingTensionId, setEditingTensionId] = useState<string | null>(null);
  const [tensionDraft, setTensionDraft] = useState<{
    title: string;
    tagline: string;
    persona: string;
    differentiator: string;
    recommendedDesignSystem: string;
  }>({
    title: '',
    tagline: '',
    persona: '',
    differentiator: '',
    recommendedDesignSystem: '',
  });
  const [addingEmptyScopeOption, setAddingEmptyScopeOption] = useState(false);
  const [emptyScopeDraft, setEmptyScopeDraft] = useState({ label: '', description: '' });
  const [runtimeError, setRuntimeError] = useState<{ filePath: string; message: string } | null>(null);
  const [reverseSyncMenuOpen, setReverseSyncMenuOpen] = useState(false);
  const reverseSyncMenuRef = useRef<HTMLDivElement | null>(null);
  const streamingIframeRef = useRef<HTMLIFrameElement | null>(null);
  const streamingShellByToolIdRef = useRef<{ toolCallId: string; srcDoc: string } | null>(null);
  const mobileProbeIframeRef = useRef<HTMLIFrameElement | null>(null);
  const [activeMobileProbe, setActiveMobileProbe] = useState<{
    requestId: string;
    filePath: string;
    srcDoc: string;
  } | null>(null);
  const handleIncomingFirstFrameTelemetryRef = useRef<
    ((reqId: string, filePath: string, telemetry: PrototypeFirstFrameTelemetry) => void) | null
  >(null);
  const [editNotice, setEditNotice] = useState<string | null>(null);
  const [exportingSketchPng, setExportingSketchPng] = useState(false);
  const sketchExporterRef = useRef<HiDesignSketchCanvasHandle | null>(null);

  const workflow = useMemo(
    () => workflowProp ?? evaluateStageWorkflow(project),
    [workflowProp, project]
  );
  const activeSketchScreenCount = useMemo(
    () =>
      stage === 'prototype' && workflow.hasSketch && !workflow.showSketchSyncBanner
        ? countSketchScreenFrames(project.sketchSceneJson)
        : 0,
    [stage, workflow.hasSketch, workflow.showSketchSyncBanner, project.sketchSceneJson]
  );
  const activeCustomBranch = useMemo(
    () => getActiveCustomBranchName(project, stage, activeFilePath),
    [project, stage, activeFilePath]
  );
  const activeBranchColor = activeCustomBranch ? getBranchColor(activeCustomBranch) : null;
  const projectAntiSlopAudit = useMemo(
    () =>
      hasPrototypeFiles && !isHydratingSummary
        ? lintProjectAntiSlop(
            project.files,
            screens.map((s) => s.filePath)
          )
        : null,
    [hasPrototypeFiles, isHydratingSummary, project.files, screens]
  );
  const localAntiSlopP0Count = projectAntiSlopAudit?.p0Count || 0;
  const linkScan = useMemo(
    () =>
      stage === 'prototype' && hasPrototypeFiles && !isHydratingSummary
        ? scanPrototypeScreenLinks(project.files)
        : null,
    [stage, hasPrototypeFiles, isHydratingSummary, project.files]
  );
  const staticActiveScreenCaps = useMemo<ScreenStateCapabilities | null>(() => {
    if (stage !== 'prototype' || !hasPrototypeFiles || isHydratingSummary) return null;
    const detected = detectHtmlDeclarativeViewStates(project.files[activeFilePath] || '');
    return {
      nativeStates: detected.nativeStates,
      hasHook: detected.hasJsHook,
    };
  }, [stage, hasPrototypeFiles, isHydratingSummary, project.files, activeFilePath]);
  const activeScreenCaps = stateCapsByFile[activeFilePath] || staticActiveScreenCaps;
  const isCurrentViewStateNative =
    viewState === 'populated' || Boolean(activeScreenCaps?.nativeStates[viewState]);

  const sketchFreedrawCounts = useMemo(() => {
    if (stage !== 'sketch' || isHydratingSummary) {
      return { total: 0, selected: 0 };
    }
    const total = countLiveFreedrawElements(project.sketchSceneJson);
    if (total === 0) return { total: 0, selected: 0 };
    const selected =
      selectedSketchElementIds.length > 0
        ? countLiveFreedrawElements(project.sketchSceneJson, selectedSketchElementIds)
        : 0;
    return { total, selected };
  }, [stage, isHydratingSummary, project.sketchSceneJson, selectedSketchElementIds]);

  useEffect(() => {
    if (!reverseSyncMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        reverseSyncMenuRef.current &&
        e.target instanceof Node &&
        !reverseSyncMenuRef.current.contains(e.target)
      ) {
        setReverseSyncMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setReverseSyncMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [reverseSyncMenuOpen]);

  const handleReadySketchExporter = useCallback(
    (handle: HiDesignSketchCanvasHandle | null) => {
      sketchExporterRef.current = handle;
      onRegisterSketchFlush?.(handle ? () => handle.flushAutoSave() : null);
      onRegisterSketchRemoteApplier?.(
        handle ? (delta) => handle.applyRemoteSketchOps(delta) : null
      );
    },
    [onRegisterSketchFlush, onRegisterSketchRemoteApplier]
  );

  useEffect(() => {
    return () => {
      onRegisterSketchFlush?.(null);
      onRegisterSketchRemoteApplier?.(null);
    };
  }, [onRegisterSketchFlush, onRegisterSketchRemoteApplier]);

  // Dismiss presence dropdown on outside pointer press
  useEffect(() => {
    if (!presenceMenuOpen) return;
    const onOutside = (e: PointerEvent) => {
      if (presenceMenuRef.current && !presenceMenuRef.current.contains(e.target as Node)) {
        setPresenceMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    return () => document.removeEventListener('pointerdown', onOutside);
  }, [presenceMenuOpen]);

  const hasCollabPeers = collabPeers.length > 0;
  const hasSamePrototypeScreenPeers = useMemo(
    () =>
      collabPeers.some(
        (p) =>
          p.stage === 'prototype' &&
          (!p.screenFilePath || p.screenFilePath === activeFilePath)
      ),
    [collabPeers, activeFilePath]
  );

  // Map live remote peers onto Excalidraw collaborator cursor descriptors
  const sketchCollaborators = useMemo<SketchCollaboratorInput[]>(() => {
    if (collabPeers.length === 0) return EMPTY_SKETCH_COLLABORATORS;
    const filtered = collabPeers.filter((p) => p.stage === 'sketch');
    if (filtered.length === 0) return EMPTY_SKETCH_COLLABORATORS;
    return filtered.map((p) => ({
      clientId: p.clientId,
      userId: p.userId,
      userName: formatCollaboratorDisplayName(p.userName, locale),
      avatarUrl: p.avatarUrl,
        color: p.color,
        ...(p.cursor && p.cursor.kind === 'sketch'
          ? {
              pointer: { x: p.cursor.x, y: p.cursor.y, tool: p.cursor.tool },
              button: p.cursor.button,
            }
          : {}),
        ...(p.selectedElementIds ? { selectedElementIds: p.selectedElementIds } : {}),
      }));
  }, [collabPeers]);

  const handleSketchPointerUpdate = useCallback(
    (
      payload: {
        pointer: { x: number; y: number; tool: 'pointer' | 'laser' };
        button: 'down' | 'up';
        selectedElementIds?: Record<string, true>;
      } | null
    ) => {
      if (!payload) {
        onSendCollabCursor?.(null);
        return;
      }
      onSendCollabCursor?.(
        {
          kind: 'sketch',
          x: payload.pointer.x,
          y: payload.pointer.y,
          tool: payload.pointer.tool,
          button: payload.button,
        },
        payload.selectedElementIds
      );
    },
    [onSendCollabCursor]
  );

  const handleSketchLiveDelta = useCallback(
    (delta: { elements: unknown[]; replaceAll?: boolean }): boolean | void => {
      if (!canWriteProject) return;
      return onSendSketchOps?.({
        elements: delta.elements as SketchCrdtDeltaPayload['elements'],
        ...(delta.replaceAll ? { replaceAll: true } : {}),
      });
    },
    [canWriteProject, onSendSketchOps]
  );

  const triggerSketchToPrototype = useCallback(async () => {
    if (!canWriteProject || agentBusy || exportingSketchPng) return;
    if (!isLiveModel) {
      if (canManageVault) onOpenModelSettings?.();
      return;
    }
    setExportingSketchPng(true);
    try {
      const exported = (await sketchExporterRef.current?.exportSketchPng()) || undefined;
      const latestScene = sketchExporterRef.current?.getLatestScene();
      // Mark clean BEFORE stage switch unmounts Excalidraw so we don't fire a duplicate unmount PUT
      sketchExporterRef.current?.markClean();
      setExportingSketchPng(false);
      await onSyncPrototypeFromSketch({
        ...exported,
        scene: latestScene,
      });
    } finally {
      setExportingSketchPng(false);
    }
  }, [canWriteProject, canManageVault, agentBusy, exportingSketchPng, isLiveModel, onOpenModelSettings, onSyncPrototypeFromSketch]);

  // Per-file Undo/Redo stacks for prototype HTML edits (with base/after snapshots for 3-way collab-safe undo)
  interface PrototypeHistoryEntry {
    beforeHtml: string;
    afterHtml: string;
    summary: string;
  }
  const [undoStacks, setUndoStacks] = useState<Record<string, PrototypeHistoryEntry[]>>({});
  const [redoStacks, setRedoStacks] = useState<Record<string, PrototypeHistoryEntry[]>>({});
  const [manualEditHistoryRev, setManualEditHistoryRev] = useState(0);
  const undoStacksRef = useRef<Record<string, PrototypeHistoryEntry[]>>({});
  const redoStacksRef = useRef<Record<string, PrototypeHistoryEntry[]>>({});
  const prevPropHtmlByFileRef = useRef<Record<string, string>>({});
  const latestHtmlByFileRef = useRef<Record<string, string>>({});
  for (const [fp, content] of Object.entries(project.files)) {
    const k = `${project.id}:${fp}`;
    if (prevPropHtmlByFileRef.current[k] !== content) {
      prevPropHtmlByFileRef.current[k] = content;
      latestHtmlByFileRef.current[k] = content;
    }
  }

  interface InlineCanvasTextSession {
    projectId: string;
    filePath: string;
    id: string;
    segmentIndex?: number;
    meta?: ManualEditPatchTargetMeta;
    originalValue?: string;
    latestValue?: string;
    hasUnflushedInput: boolean;
    committedDuringSession: boolean;
  }
  const inlineTextSessionRef = useRef<InlineCanvasTextSession | null>(null);
  const inlineSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushInlineTextDraftRef = useRef<() => void>(() => {});

  const localManualEditFlushRef = useRef<(() => void) | null>(null);
  const handleRegisterManualEditFlush = useCallback((fn: (() => void) | null) => {
    localManualEditFlushRef.current = fn;
  }, []);
  const flushPendingManualEdit = useCallback(() => {
    flushInlineTextDraftRef.current();
    localManualEditFlushRef.current?.();
  }, []);
  useEffect(() => {
    onRegisterManualEditFlush?.(() => {
      flushInlineTextDraftRef.current();
      localManualEditFlushRef.current?.();
    });
    return () => {
      flushInlineTextDraftRef.current();
      localManualEditFlushRef.current?.();
      onRegisterManualEditFlush?.(null);
    };
  }, [onRegisterManualEditFlush]);

  const primaryIdeaSurface = useMemo(
    () =>
      project.productGraph.genuiSurfaces.find((s) => (s.stage || 'idea') === 'idea') || null,
    [project.productGraph.genuiSurfaces]
  );
  const displayIdeaSurface = useMemo(
    () => sanitizeIdeaSurfaceForDisplay(primaryIdeaSurface),
    [primaryIdeaSurface]
  );

  // In-place warm screen pool (up to 5 screens kept mounted inside ONE stable parent without DOM reparenting!)
  const [warmFilePaths, setWarmFilePaths] = useState<string[]>(() =>
    project.files[activeFilePath] ? [activeFilePath] : []
  );
  // Forces clean about:srcdoc iframe mount after Chromium browser Back/Forward (popstate) joint history settles
  const [popstateEpoch, setPopstateEpoch] = useState(0);
  useEffect(() => {
    let rafId = 0;
    const onPop = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => setPopstateEpoch((n) => n + 1));
    };
    window.addEventListener('popstate', onPop);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('popstate', onPop);
    };
  }, []);
  const iframeMapRef = useRef<Map<string, HTMLIFrameElement>>(new Map());
  const iframeRefCallbacksRef = useRef<Map<string, (el: HTMLIFrameElement | null) => void>>(
    new Map()
  );
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const getIframeRefCallback = useCallback((fp: string) => {
    let cb = iframeRefCallbacksRef.current.get(fp);
    if (!cb) {
      cb = (el: HTMLIFrameElement | null) => {
        if (el) {
          iframeMapRef.current.set(fp, el);
          if (syncStateRef.current.activeFilePath === fp) {
            iframeRef.current = el;
          }
        } else {
          const cur = iframeMapRef.current.get(fp);
          if (!cur || !cur.isConnected) {
            iframeMapRef.current.delete(fp);
            if (syncStateRef.current.activeFilePath === fp && iframeRef.current === cur) {
              iframeRef.current = null;
            }
          }
        }
      };
      iframeRefCallbacksRef.current.set(fp, cb);
    }
    return cb;
  }, []);
  const deckIframeRef = useRef<HTMLIFrameElement | null>(null);
  const previewWorkspaceRef = useRef<HTMLDivElement | null>(null);
  const previewStageRef = useRef<HTMLDivElement | null>(null);
  const previewFrameRef = useRef<HTMLDivElement | null>(null);
  const prototypeCursorActiveRef = useRef(false);
  const previewStyleVerRef = useRef(0);
  const regionInspectResolversRef = useRef<
    Map<string, (result: RegionInspectionResult) => void>
  >(new Map());

  const screenComments = useMemo(
    () =>
      project.comments.filter(
        (c) => c.filePath === activeFilePath || (!c.filePath && activeFilePath === 'index.html')
      ),
    [project.comments, activeFilePath]
  );
  const needsAnchorTracking =
    commentMode || Boolean(pendingPin) || (showPins && screenComments.length > 0);
  const needsAnchorTrackingRef = useRef(needsAnchorTracking);
  needsAnchorTrackingRef.current = needsAnchorTracking;

  const isIframeDirectEditWritable = Boolean(canWriteProject && editMode);
  const effectiveIframeInspectMode =
    isIframeDirectEditWritable || Boolean(showCode && codeSplitMode && hasPrototypeFiles);
  const isIframeInspectOnly = effectiveIframeInspectMode && !isIframeDirectEditWritable;

  // Keep latest state in refs for iframe onLoad sync & cache-miss initialization without recreating srcdoc
  const syncStateRef = useRef({
    projectId: project.id,
    locale,
    tokensCss,
    tweaks: liveTweaksPreviewRef.current,
    viewState,
    themePolarity,
    effectivePolarity: themeInfo.effectivePolarity,
    designSystemOverride: workflow.prototypeDesignSystemChanged,
    editMode: effectiveIframeInspectMode,
    inspectOnly: isIframeInspectOnly,
    selectedEditTargetId: canWriteProject && editMode ? (selectedEditTarget?.id ?? null) : null,
    commentMode,
    activeFilePath,
    needsAnchorTracking,
    hasCollabPeers,
    hasSamePrototypeScreenPeers,
  });
  syncStateRef.current = {
    projectId: project.id,
    locale,
    tokensCss,
    tweaks: liveTweaksPreviewRef.current,
    viewState,
    themePolarity,
    effectivePolarity: themeInfo.effectivePolarity,
    designSystemOverride: workflow.prototypeDesignSystemChanged,
    editMode: effectiveIframeInspectMode,
    inspectOnly: isIframeInspectOnly,
    selectedEditTargetId: canWriteProject && editMode ? (selectedEditTarget?.id ?? null) : null,
    commentMode,
    activeFilePath,
    needsAnchorTracking,
    hasCollabPeers,
    hasSamePrototypeScreenPeers,
  };

  useEffect(() => {
    if (!canWriteProject) {
      setEditMode(false);
      selectedEditTargetFileKeyRef.current = null;
      setSelectedEditTarget(null);
      setSelectedEditIds([]);
      setDrawOverlayOpen(false);
      setShowTweaks(false);
      setAddingScreen(false);
      setRenamingScreenFp(null);
      setConfirmDeleteScreenFp(null);
      setConfirmCollapseSingle(false);
      setEditingBrief(false);
      setEditingTensionId(null);
      setAddingEmptyScopeOption(false);
      setPendingCodeLeave(null);
    }
  }, [canWriteProject]);

  useEffect(() => {
    setNewScreenGenerateAi(isLiveModel);
  }, [isLiveModel]);

  // Reliably clear live Stage 3 prototype collaborator cursor when pointer leaves the sandboxed
  // srcDoc iframe onto the parent UI (Chrome does not reliably fire mouseleave inside opaque-origin
  // srcDoc iframes when moving directly onto parent chrome) or when leaving preview mode.
  useEffect(() => {
    const canShareProtoCursor =
      stage === 'prototype' &&
      hasSamePrototypeScreenPeers &&
      Boolean(onSendCollabCursor) &&
      !showCode &&
      !inspectMetaFile &&
      hasPrototypeFiles;
    if (!canShareProtoCursor) {
      if (prototypeCursorActiveRef.current) {
        prototypeCursorActiveRef.current = false;
        onSendCollabCursor?.(null);
      }
      return;
    }
    const clearProtoCursor = () => {
      if (!prototypeCursorActiveRef.current) return;
      prototypeCursorActiveRef.current = false;
      onSendCollabCursor?.(null);
    };
    const onParentPointerMove = (e: PointerEvent) => {
      if (!prototypeCursorActiveRef.current) return;
      const frame = previewFrameRef.current;
      if (!frame || !frame.contains(e.target as Node | null)) {
        clearProtoCursor();
      }
    };
    const onWindowBlur = () => {
      // Clicking inside the prototype iframe blurs parent window while activeElement becomes the iframe
      if (document.activeElement?.tagName === 'IFRAME') return;
      clearProtoCursor();
    };
    document.addEventListener('pointermove', onParentPointerMove, { passive: true });
    document.documentElement.addEventListener('mouseleave', clearProtoCursor);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      document.removeEventListener('pointermove', onParentPointerMove);
      document.documentElement.removeEventListener('mouseleave', clearProtoCursor);
      window.removeEventListener('blur', onWindowBlur);
      clearProtoCursor();
    };
  }, [stage, hasSamePrototypeScreenPeers, onSendCollabCursor, showCode, inspectMetaFile, hasPrototypeFiles]);

  const codeDraftRef = useRef(codeDraft);
  codeDraftRef.current = codeDraft;
  const codeSyncRef = useRef({
    fileKey: `${project.id}:${activeFilePath}`,
    prevRawHtml: rawHtml,
    baseHtml: rawHtml,
  });

  useEffect(() => {
    if (inspectMetaFile && inspectMetaPreRef.current) {
      inspectMetaPreRef.current.scrollTop = 0;
      inspectMetaPreRef.current.scrollLeft = 0;
    }
  }, [project.id, inspectMetaFile]);

  useEffect(() => {
    const nextFileKey = `${project.id}:${activeFilePath}`;
    const prevSync = codeSyncRef.current;
    setRuntimeError(null);
    if (prevSync.fileKey !== nextFileKey) {
      codeSyncRef.current = {
        fileKey: nextFileKey,
        prevRawHtml: rawHtml,
        baseHtml: rawHtml,
      };
      setCodeDraft(rawHtml);
      if (codeTextareaRef.current) {
        codeTextareaRef.current.scrollTop = 0;
        codeTextareaRef.current.scrollLeft = 0;
      }
      return;
    }
    const oldPrevRaw = prevSync.prevRawHtml;
    prevSync.prevRawHtml = rawHtml;
    const currentDraft = codeDraftRef.current;
    if (currentDraft === oldPrevRaw || currentDraft === rawHtml) {
      prevSync.baseHtml = rawHtml;
      setCodeDraft(rawHtml);
      return;
    }
    // User has unsaved local edits in Code Editor while a teammate saved this file remotely:
    // perform live 3-way merge without ever wiping unsaved typing!
    const merged = threeWayMergeText(prevSync.baseHtml, rawHtml, currentDraft);
    if (!merged.hasConflict) {
      prevSync.baseHtml = rawHtml;
      setCodeDraft(merged.merged);
      setEditNotice(
        localeRef.current === 'en'
          ? "Merged collaborator's page edits in real time"
          : '已实时合并同伴的页面改动'
      );
      setTimeout(() => setEditNotice(null), 2600);
    } else {
      // Preserve true common ancestor (`prevSync.baseHtml`) so Save triggers server conflict backup
      setEditNotice(
        localeRef.current === 'en'
          ? 'Collaborator edited the same section — saving will preserve a backup branch'
          : '同伴刚修改了此页同区域，保存时将保留并发备份'
      );
      setTimeout(() => setEditNotice(null), 3200);
    }
  }, [rawHtml, activeFilePath, project.id]);

  // Dismiss View State popover on outside click or iframe focus blur
  useEffect(() => {
    if (!stateMenuOpen) {
      setStateMenuShiftX(0);
    }
    if (!stateMenuOpen && !deckStateMenuOpen) return;
    const onOutside = (e: PointerEvent) => {
      if (stateMenuOpen && stateMenuRef.current && !stateMenuRef.current.contains(e.target as Node)) {
        setStateMenuOpen(false);
      }
      if (
        deckStateMenuOpen &&
        deckStateMenuRef.current &&
        !deckStateMenuRef.current.contains(e.target as Node)
      ) {
        setDeckStateMenuOpen(false);
      }
    };
    const onWindowBlur = () => {
      if (stateMenuOpen) setStateMenuOpen(false);
      if (deckStateMenuOpen) setDeckStateMenuOpen(false);
    };
    document.addEventListener('pointerdown', onOutside);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [stateMenuOpen, deckStateMenuOpen]);

  // Clamp View State menu horizontally inside viewport on iPad / narrow phones so it never clips left or right
  const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
  useIsoLayoutEffect(() => {
    if (!stateMenuOpen || typeof window === 'undefined') return;
    const clamp = () => {
      const el = stateMenuPanelRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const baseLeft = rect.left - stateMenuShiftX;
      const baseRight = rect.right - stateMenuShiftX;
      const vw = window.innerWidth;
      const rootCs = window.getComputedStyle(document.documentElement);
      const safeLeft = parseFloat(rootCs.getPropertyValue('--od-safe-left')) || 0;
      const safeRight = parseFloat(rootCs.getPropertyValue('--od-safe-right')) || 0;
      const minLeft = Math.max(12, Math.round(safeLeft + 8));
      const maxRight = vw - Math.max(12, Math.round(safeRight + 8));
      let nextShift = 0;
      if (baseRight > maxRight) {
        nextShift = Math.round(maxRight - baseRight);
      }
      if (baseLeft + nextShift < minLeft) {
        nextShift = Math.round(minLeft - baseLeft);
      }
      if (nextShift !== stateMenuShiftX) {
        setStateMenuShiftX(nextShift);
      }
    };
    clamp();
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, [stateMenuOpen, stateMenuShiftX]);

  // Keep Deck transient state clean on exit & keep active Deck tab scrolled into view
  useEffect(() => {
    if (!deckMode) {
      setDeckStateMenuOpen(false);
      return;
    }
    const activeTab = deckTabsRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    activeTab?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [deckMode, activeFilePath]);

  // Keep active prototype toolbar screen tab scrolled cleanly into view when switching screens
  useEffect(() => {
    if (stage !== 'prototype' || inspectMetaFile) return;
    const activeTab = screenTabsRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    activeTab?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  }, [stage, activeFilePath, inspectMetaFile]);

  // Track in-prototype screen navigation history stack cleanly (atomic single state — zero nested setState)
  useEffect(() => {
    if (!hasPrototypeFiles || !(activeFilePath in project.files)) {
      navParamsRef.current = { query: '', hash: '' };
      setNavHistoryState((prev) =>
        prev.entries.length === 0 && prev.index === -1 ? prev : { entries: [], index: -1 }
      );
      return;
    }
    if (Object.keys(project.files).length <= 1) {
      navParamsRef.current = { query: '', hash: '' };
    }
    if (navHistoryActionRef.current) {
      navHistoryActionRef.current = false;
      return;
    }
    setNavHistoryState((prev) =>
      reconcileScreenNavHistory(prev, project.files, activeFilePath, navParamsRef.current)
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFilePath, project.id, hasPrototypeFiles, fileKeysSignature]);

  const editingBriefRef = useRef(editingBrief);
  editingBriefRef.current = editingBrief;
  const briefDraftRef = useRef(briefDraft);
  briefDraftRef.current = briefDraft;
  const briefSyncRef = useRef({
    projectId: project.id,
    wasSummary: isHydratingSummary,
    prevBrief: project.productGraph.brief,
    baseBrief: project.productGraph.brief,
  });

  useEffect(() => {
    const nextBrief = project.productGraph.brief;
    const prevSync = briefSyncRef.current;
    if (prevSync.projectId !== project.id) {
      briefSyncRef.current = {
        projectId: project.id,
        wasSummary: isHydratingSummary,
        prevBrief: nextBrief,
        baseBrief: nextBrief,
      };
      setBriefDraft(nextBrief);
      setEditingBrief(false);
      return;
    }
    if (prevSync.wasSummary && !isHydratingSummary) {
      prevSync.wasSummary = false;
      prevSync.prevBrief = nextBrief;
      prevSync.baseBrief = nextBrief;
      setBriefDraft(nextBrief);
      return;
    }
    prevSync.wasSummary = isHydratingSummary;
    const oldPrevBrief = prevSync.prevBrief;
    prevSync.prevBrief = nextBrief;
    if (!editingBriefRef.current) {
      prevSync.baseBrief = nextBrief;
      setBriefDraft(nextBrief);
      return;
    }
    const currentDraft = briefDraftRef.current;
    if (currentDraft === oldPrevBrief || currentDraft === nextBrief) {
      prevSync.baseBrief = nextBrief;
      setBriefDraft(nextBrief);
      return;
    }
    // Live 3-way merge for concurrent Stage 1 Brief edits without closing the user's editor
    const merged = threeWayMergeText(prevSync.baseBrief, nextBrief, currentDraft);
    if (!merged.hasConflict) {
      prevSync.baseBrief = nextBrief;
      setBriefDraft(merged.merged);
    }
  }, [project.id, isHydratingSummary, project.productGraph.brief]);

  // Parse sketch scene + revision signature ONLY on mount, project switch, or external Agent/restore updates.
  // When `project.sketchSceneJson === canvasSyncedSketchJson`, the mounted Excalidraw canvas already holds
  // this exact scene imperatively — reusing cached references eliminates ~130KB+ reverse `JSON.parse` and
  // keeps `SketchCanvasHost`'s `React.memo` props 100% stable across local strokes & auto-saves.
  const externalSketchPropsCacheRef = useRef<{
    projectId: string;
    lastJson: string;
    scene: ExcalidrawSketchScene;
    revision: string;
    previewRevision: string;
  } | null>(null);

  const { sketchScene, sketchRevision, sketchPreviewRevision } = useMemo(() => {
    if (stage !== 'sketch') {
      externalSketchPropsCacheRef.current = null;
      return {
        sketchScene: EMPTY_SKETCH_SCENE,
        sketchRevision: '',
        sketchPreviewRevision: '',
      };
    }
    const rawJson = project.sketchSceneJson || '';
    const cached = externalSketchPropsCacheRef.current;
    if (
      cached &&
      cached.projectId === project.id &&
      (rawJson === cached.lastJson ||
        (typeof canvasSyncedSketchJson === 'string' &&
          canvasSyncedSketchJson.length > 0 &&
          rawJson === canvasSyncedSketchJson))
    ) {
      cached.lastJson = rawJson;
      return {
        sketchScene: cached.scene,
        sketchRevision: cached.revision,
        sketchPreviewRevision: cached.previewRevision,
      };
    }
    const parsedScene = parseSketchWorkspaceDocument(rawJson).scene;
    const nextRevision = `${project.id}:${quickContentHash(rawJson)}`;
    const contentRev = computeSketchContentRev(rawJson) || 'empty';
    const rawApp = parsedScene.appState || {};
    const bg =
      typeof rawApp.viewBackgroundColor === 'string' && rawApp.viewBackgroundColor.trim()
        ? rawApp.viewBackgroundColor.trim()
        : '#ffffff';
    const grid = rawApp.gridModeEnabled ? '1' : '0';
    const nextPreviewRevision = `${project.id}:${contentRev}:${bg}:${grid}`;
    externalSketchPropsCacheRef.current = {
      projectId: project.id,
      lastJson: rawJson,
      scene: parsedScene,
      revision: nextRevision,
      previewRevision: nextPreviewRevision,
    };
    return {
      sketchScene: parsedScene,
      sketchRevision: nextRevision,
      sketchPreviewRevision: nextPreviewRevision,
    };
  }, [stage, project.id, project.sketchSceneJson, canvasSyncedSketchJson]);

  // Deterministically stamped HTML guarantees 100% ID parity between live iframe & applyManualEditPatch
  const stampedHtml = useMemo(
    () => (stage === 'prototype' && rawHtml ? stampSourceIds(rawHtml) : ''),
    [stage, rawHtml]
  );

  // Deck srcDoc initializes from live syncStateRef without reloading on state/theme/tokens switches (0ms postMessage sync)
  const allowExternalPrototypeAssets = Boolean(
    project.productGraph.prototypeConfig?.allowExternalAssets
  );
  const deckSrcDoc = useMemo(() => {
    if (!deckMode || tokensPending) return '';
    const s = syncStateRef.current;
    const initPolarity = getTweaksThemePolarity(s.tweaks);
    const parentOrigin =
      typeof window !== 'undefined' &&
      window.location?.origin &&
      window.location.origin !== 'null'
        ? window.location.origin
        : '*';
    return injectHiDesignPreviewBridges(stampedHtml, {
      editModeEnabled: false,
      stateMode: s.viewState,
      themePolarity: initPolarity,
      effectiveTheme: s.effectivePolarity,
      designTokensCss: s.tokensCss,
      explicitTweaksCss: buildExplicitTweaksCss(s.tweaks, s.tokensCss, initPolarity, {
        designSystemOverride: s.designSystemOverride,
      }),
      filePath: activeFilePath,
      initialQuery: navParamsRef.current.query,
      initialHash: navParamsRef.current.hash,
      initialStore: sharedStoreRef.current,
      parentOrigin,
      alreadyStamped: true,
      collabPointerTracking: s.hasSamePrototypeScreenPeers,
      locale: s.locale,
      allowExternalAssets: allowExternalPrototypeAssets,
      designSystemOverride: s.designSystemOverride,
      resourceInlineMap,
      resourceLock: project.resourceLock,
    });
  }, [deckMode, tokensPending, stampedHtml, activeFilePath, navEnvRev, allowExternalPrototypeAssets, resourceInlineMap, project.resourceLock]);

  const broadcastToPreviewFrames = useCallback((payload: unknown) => {
    iframeMapRef.current.forEach((el) => {
      el.contentWindow?.postMessage(payload, '*');
    });
    deckIframeRef.current?.contentWindow?.postMessage(payload, '*');
  }, []);

  const syncIframeRuntime = useCallback((win: Window | null | undefined, filePathOverride?: string) => {
    if (!win) return;
    const s = syncStateRef.current;
    const polarity = getTweaksThemePolarity(s.tweaks);
    const info = resolveEffectiveThemePolarity(s.tweaks, s.tokensCss, polarity);
    const vars = buildExplicitTweaksVars(s.tweaks, s.tokensCss, polarity, {
      designSystemOverride: s.designSystemOverride,
    });
    const targetFp = filePathOverride || s.activeFilePath;
    const targetFileKey = `${s.projectId}:${targetFp}`;
    const trackedCanvasFocused = iframeCanvasFocusedByFileRef.current[targetFileKey];
    win.postMessage({ type: 'HIDESIGN_SET_LOCALE', locale: s.locale }, '*');
    win.postMessage({ type: 'HIDESIGN_UPDATE_DESIGN_TOKENS', css: s.tokensCss }, '*');
    win.postMessage(
      {
        type: 'HIDESIGN_SET_THEME',
        polarity,
        effectivePolarity: info.effectivePolarity,
        designSystemOverride: s.designSystemOverride,
      },
      '*'
    );
    win.postMessage({ type: 'HIDESIGN_UPDATE_TOKENS', cssVars: vars }, '*');
    win.postMessage({ type: 'HIDESIGN_STORE_SYNC', store: sharedStoreRef.current }, '*');
    if (targetFp === s.activeFilePath) {
      win.postMessage(
        {
          type: 'HIDESIGN_NAV_PARAMS',
          query: navParamsRef.current.query,
          hash: navParamsRef.current.hash,
        },
        '*'
      );
    }
    win.postMessage({ type: 'HIDESIGN_SET_STATE', mode: s.viewState }, '*');
    win.postMessage(
      {
        type: 'od-edit-mode',
        enabled: s.editMode,
        inspectOnly: s.inspectOnly,
        ...(typeof trackedCanvasFocused === 'boolean'
          ? { canvasFocused: trackedCanvasFocused }
          : {}),
      },
      '*'
    );
    const activeTargetIdForScreen =
      s.editMode &&
      s.selectedEditTargetId &&
      selectedEditTargetFileKeyRef.current === targetFileKey
        ? s.selectedEditTargetId
        : null;
    if (activeTargetIdForScreen) {
      win.postMessage(
        { type: 'od-edit-selected-target', id: activeTargetIdForScreen, emitSelect: true },
        '*'
      );
    } else if (s.editMode) {
      win.postMessage({ type: 'od-edit-selected-target', id: null }, '*');
    }
    win.postMessage({ type: 'HIDESIGN_COMMENT_MODE', enabled: s.commentMode }, '*');
    win.postMessage({ type: 'HIDESIGN_ANCHOR_TRACKING', enabled: s.needsAnchorTracking }, '*');
    win.postMessage(
      { type: 'HIDESIGN_COLLAB_POINTER_TRACKING', enabled: s.hasSamePrototypeScreenPeers },
      '*'
    );
    if (s.needsAnchorTracking) {
      win.postMessage({ type: 'HIDESIGN_SYNC_ANCHORS', filePath: targetFp }, '*');
    }
    const queuedScroll = pendingAnchorScrollRef.current;
    if (queuedScroll && queuedScroll.filePath === targetFp) {
      pendingAnchorScrollRef.current = null;
      if (Date.now() <= queuedScroll.expiresAt) {
        win.postMessage(
          {
            type: 'HIDESIGN_SCROLL_TO_ANCHOR',
            filePath: targetFp,
            elementId: queuedScroll.elementId,
            selector: queuedScroll.selector,
            yPct: queuedScroll.yPct,
            behavior: 'instant',
          },
          '*'
        );
      }
    }
  }, []);

  const requestScrollToCommentAnchor = useCallback(
    (cmt: ProjectCommentRecord, behavior: 'instant' | 'smooth' = 'smooth') => {
      const targetFp = cmt.filePath || 'index.html';
      const payload = {
        type: 'HIDESIGN_SCROLL_TO_ANCHOR' as const,
        filePath: targetFp,
        elementId: cmt.elementId,
        selector: cmt.selector,
        yPct: cmt.yPct,
        behavior,
      };
      // Always retain queued anchor scroll until <iframe onLoad> (or expiry) so cold pre-onLoad
      // about:blank iframes never swallow the request, while ALSO posting immediately for warm
      // or SSR-preloaded iframes whose load event already fired before React hydration.
      pendingAnchorScrollRef.current = {
        filePath: targetFp,
        elementId: cmt.elementId,
        selector: cmt.selector,
        yPct: cmt.yPct,
        expiresAt: Date.now() + 2500,
      };
      const targetIframe =
        iframeMapRef.current.get(targetFp) ||
        (targetFp === syncStateRef.current.activeFilePath ? iframeRef.current : null);
      if (
        targetFp === syncStateRef.current.activeFilePath &&
        targetIframe?.contentWindow &&
        !targetIframe.classList.contains('hidden')
      ) {
        targetIframe.contentWindow.postMessage(payload, '*');
        if (typeof window !== 'undefined') {
          window.requestAnimationFrame(() => {
            targetIframe.contentWindow?.postMessage(payload, '*');
          });
        }
      }
    },
    []
  );

  // Reset warm screen pool & transient per-project states when switching projects (never wipe initial SSR/URL-hydrated view states on mount)
  const mountedProjectIdRef = useRef(project.id);
  useEffect(() => {
    if (mountedProjectIdRef.current === project.id) {
      return;
    }
    mountedProjectIdRef.current = project.id;
    flushPendingManualEdit();
    pendingAnchorScrollRef.current = null;
    if (ideaScrollRef.current) {
      ideaScrollRef.current.scrollTop = 0;
    }
    if (tweaksPreviewRafRef.current) {
      cancelAnimationFrame(tweaksPreviewRafRef.current);
      tweaksPreviewRafRef.current = 0;
    }
    pendingTweaksPreviewRef.current = null;
    liveTweaksPreviewRef.current = project.productGraph.tweaks;
    prevWireframeDeviceRef.current = resolvedWireframeDevice;
    const nextDefaultViewport = resolveInitialPrototypeViewport(
      project.productGraph.wireframeTemplateSlug,
      project.productGraph.wireframeConfig,
      project
    );
    prevDefaultProjectViewportRef.current = nextDefaultViewport;
    setViewport(initialWorkspaceQuery?.viewport ?? nextDefaultViewport);
    setExplicitViewportSelected(Boolean(initialWorkspaceQuery?.viewport));
    setWarmFilePaths(project.files[activeFilePath] ? [activeFilePath] : []);
    setViewState(initialWorkspaceQuery?.state ?? 'populated');
    setStateCapsByFile({});
    setNavHistoryState({
      entries: project.files[activeFilePath] ? [{ filePath: activeFilePath, query: '', hash: '' }] : [],
      index: project.files[activeFilePath] ? 0 : -1,
    });
    sharedStoreRef.current = {};
    sharedStoreRevRef.current = 0;
    navParamsRef.current = { query: '', hash: '' };
    setNavEnvRev(0);
    setEditMode(false);
    selectedEditTargetFileKeyRef.current = null;
    setSelectedEditTarget(null);
    setSelectedEditIds([]);
    iframeCanvasFocusedByFileRef.current = {};
    setDrawOverlayOpen(false);
    setCommentMode(false);
    setPendingPin(null);
    setActivePinId(null);
    setShowTweaks(Boolean(canWriteProject && initialWorkspaceQuery?.panel === 'tweaks'));
    setShowFiles(initialWorkspaceQuery?.files ?? defaultShowFiles);
    setFlowCanvasMode(Boolean(hasPrototypeFiles && initialWorkspaceQuery?.view === 'flow'));
    setShowCode(initialWorkspaceQuery?.view === 'code' ? true : defaultShowCode);
    setCodeSplitMode(
      initialWorkspaceQuery?.split !== undefined ? initialWorkspaceQuery.split : true
    );
    setDeckMode(Boolean(hasPrototypeFiles && initialWorkspaceQuery?.view === 'deck'));
    setDeckStateMenuOpen(false);
    setStateMenuOpen(false);
    setPendingCodeLeave(null);
    setInspectMetaFile(initialWorkspaceQuery?.file ?? null);
    setAddingScreen(false);
    setConfirmDeleteScreenFp(null);
    setConfirmCollapseSingle(false);
    setEditingTensionId(null);
    setAddingEmptyScopeOption(false);
    setEmptyScopeDraft({ label: '', description: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  // Dismiss inline collapse confirmation automatically once project is already single-page
  useEffect(() => {
    if (screens.length <= 1 && confirmCollapseSingle) {
      setConfirmCollapseSingle(false);
    }
  }, [screens.length, confirmCollapseSingle]);

  // Keep prototype viewport aligned when the user explicitly changes Stage 2 target device
  useEffect(() => {
    const prevDevice = prevWireframeDeviceRef.current;
    if (prevDevice === resolvedWireframeDevice) return;
    prevWireframeDeviceRef.current = resolvedWireframeDevice;
    prevDefaultProjectViewportRef.current = defaultProjectViewport;
    if (resolvedWireframeDevice === 'mobile') {
      setViewport('mobile');
      setExplicitViewportSelected(true);
    } else if (resolvedWireframeDevice === 'desktop') {
      setViewport('desktop');
      setExplicitViewportSelected(true);
    } else {
      setViewport(defaultProjectViewport);
      setExplicitViewportSelected(false);
    }
  }, [resolvedWireframeDevice, defaultProjectViewport]);

  // Consistent Escape dismissal for inline panels, popovers & tool modes inside Workspace
  useEffect(() => {
    if (
      !editingTensionId &&
      !addingScreen &&
      !pendingDroppedFont &&
      !resourceDrawerOpen &&
      !showTweaks &&
      !stateMenuOpen &&
      !deckStateMenuOpen &&
      !pendingPin &&
      !activePinId &&
      !confirmDeleteScreenFp &&
      !confirmCollapseSingle &&
      !editMode &&
      !commentMode
    ) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (
        document.querySelector(
          '[data-hidesign-notifications-popover="true"], [role="dialog"]'
        )
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const inEditableField =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      let consumed = true;
      if (editingTensionId) setEditingTensionId(null);
      else if (stateMenuOpen) setStateMenuOpen(false);
      else if (deckStateMenuOpen) setDeckStateMenuOpen(false);
      else if (addingScreen) setAddingScreen(false);
      else if (pendingDroppedFont) setPendingDroppedFont(null);
      else if (pendingPin) setPendingPin(null);
      else if (activePinId) setActivePinId(null);
      else if (confirmDeleteScreenFp) setConfirmDeleteScreenFp(null);
      else if (confirmCollapseSingle) setConfirmCollapseSingle(false);
      else if (resourceDrawerOpen) toggleResourceDrawer();
      else if (showTweaks) setShowTweaks(false);
      else if (!inEditableField && editMode) {
        if (selectedEditTarget) {
          flushPendingManualEdit();
          selectedEditTargetFileKeyRef.current = null;
          setSelectedEditTarget(null);
          setSelectedEditIds([]);
          iframeRef.current?.contentWindow?.postMessage(
            { type: 'od-edit-selected-target', id: null },
            '*'
          );
        } else {
          flushPendingManualEdit();
          setEditMode(false);
        }
      } else if (!inEditableField && commentMode) {
        setCommentMode(false);
      } else {
        consumed = false;
      }
      if (consumed) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [
    editingTensionId,
    addingScreen,
    pendingDroppedFont,
    resourceDrawerOpen,
    toggleResourceDrawer,
    showTweaks,
    stateMenuOpen,
    deckStateMenuOpen,
    pendingPin,
    activePinId,
    confirmDeleteScreenFp,
    confirmCollapseSingle,
    editMode,
    selectedEditTarget,
    commentMode,
  ]);

  // Keep up to 5 recently visited screens warm in-place (never reparented across DOM containers).
  // Converge warmFilePaths to ONLY the active screen whenever Stage 3 preview is inactive/overlaid
  // (non-prototype stage, code editor, meta file inspector, fullscreen deck, AI streaming run, or browser popstate)
  // so hidden background iframes never cold-start at 0x0 viewport or execute scripts concurrently during AI streaming/Deck.
  const prevPopstateEpochRef = useRef(popstateEpoch);
  useEffect(() => {
    const popstateChanged = prevPopstateEpochRef.current !== popstateEpoch;
    prevPopstateEpochRef.current = popstateEpoch;
    if (!project.files[activeFilePath]) {
      setWarmFilePaths((prev) => {
        const valid = prev.filter((fp) => Boolean(project.files[fp]));
        return valid.length === prev.length ? prev : valid;
      });
      return;
    }
    if (deckMode) {
      // Prune hidden background screens immediately on entering Deck, and never mount new Stage 3
      // screens while Deck is open (preserving stale storeRev so Stage 3 refreshes cleanly on Deck exit).
      setWarmFilePaths((prev) => {
        const keep =
          prev.includes(activeFilePath) &&
          (warmSrcDocCacheRef.current.has(activeFilePath) ||
            inPlaceSyncedByFileRef.current.has(activeFilePath))
            ? [activeFilePath]
            : [];
        return prev.length === keep.length && prev[0] === keep[0] ? prev : keep;
      });
      return;
    }
    if (
      stage !== 'prototype' ||
      showCode ||
      Boolean(inspectMetaFile) ||
      agentBusy ||
      popstateChanged
    ) {
      setWarmFilePaths((prev) =>
        prev.length === 1 && prev[0] === activeFilePath ? prev : [activeFilePath]
      );
      return;
    }
    setWarmFilePaths((prev) => {
      const valid = prev.filter((fp) => Boolean(project.files[fp]));
      if (valid.includes(activeFilePath)) {
        return valid.length === prev.length ? prev : valid;
      }
      return [...valid.slice(-4), activeFilePath];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeFilePath,
    fileKeysSignature,
    stage,
    showCode,
    inspectMetaFile,
    deckMode,
    agentBusy,
    popstateEpoch,
  ]);

  // Precompute deterministic stamped srcDoc for every warm screen in-place (incrementally cached per file).
  // Initializes from syncStateRef.current on cache miss for zero initial flash without adding tokensCss/viewState to deps,
  // and exposes reloadRev so any invalidated OOPIF mounts a fresh <iframe key> (preventing Chromium 0x0 display:none->block layout deadlock).
  const sharedStoreRevRef = useRef(0);
  const warmSrcDocCacheRef = useRef<
    Map<
      string,
      {
        rawHtml: string;
        srcDoc: string;
        hash: string;
        reloadRev: number;
        storeRev: number;
        query: string;
        hashFrag: string;
      }
    >
  >(new Map());
  const inPlaceSyncedByFileRef = useRef<
    Map<
      string,
      {
        html: string;
        srcDoc: string;
        hash: string;
        reloadRev: number;
        storeRev: number;
        query: string;
        hashFrag: string;
      }
    >
  >(new Map());
  const isPreviewCanvasUnmounted = (showCode && !codeSplitMode) || Boolean(inspectMetaFile);
  const isPreviewCanvasHidden = isPreviewCanvasUnmounted || flowCanvasMode;
  const normalPreviewProjectIdRef = useRef<string>(project.id);
  const hasActivatedNormalPreviewRef = useRef<boolean>(false);
  if (
    normalPreviewProjectIdRef.current !== project.id ||
    isPreviewCanvasUnmounted ||
    !hasPrototypeFiles
  ) {
    normalPreviewProjectIdRef.current = project.id;
    hasActivatedNormalPreviewRef.current = false;
  }
  if (
    stage === 'prototype' &&
    hasPrototypeFiles &&
    !isPreviewCanvasHidden &&
    !isHydratingTargetScreen
  ) {
    hasActivatedNormalPreviewRef.current = true;
  }
  const keepWarmPreviewPoolMounted =
    stage === 'prototype' &&
    hasPrototypeFiles &&
    !isPreviewCanvasUnmounted &&
    (!flowCanvasMode || hasActivatedNormalPreviewRef.current);
  const FLOW_WARM_RETENTION_MAX_SCREENS = 10;
  const flowWarmProjectIdRef = useRef<string>(project.id);
  const hasActivatedFlowCanvasRef = useRef<boolean>(false);
  if (
    flowWarmProjectIdRef.current !== project.id ||
    isPreviewCanvasUnmounted ||
    !hasPrototypeFiles ||
    deckMode ||
    agentBusy ||
    screens.length > FLOW_WARM_RETENTION_MAX_SCREENS
  ) {
    flowWarmProjectIdRef.current = project.id;
    hasActivatedFlowCanvasRef.current = false;
  }
  if (stage === 'prototype' && hasPrototypeFiles && flowCanvasMode && !inspectMetaFile) {
    hasActivatedFlowCanvasRef.current = true;
  }
  const keepWarmFlowCanvasMounted =
    stage === 'prototype' &&
    hasPrototypeFiles &&
    !isPreviewCanvasUnmounted &&
    (flowCanvasMode ||
      (hasActivatedFlowCanvasRef.current &&
        !deckMode &&
        !agentBusy &&
        screens.length <= FLOW_WARM_RETENTION_MAX_SCREENS));
  const iframeReloadRevByFileRef = useRef<Map<string, number>>(new Map());
  const warmSrcDocProjectIdRef = useRef<string>(project.id);
  const warmSrcDocPopstateRef = useRef<number>(popstateEpoch);
  const warmSrcDocAllowExtRef = useRef<boolean>(allowExternalPrototypeAssets);
  useEffect(() => {
    if (!keepWarmPreviewPoolMounted) {
      inPlaceSyncedByFileRef.current.clear();
    }
  }, [keepWarmPreviewPoolMounted]);
  const warmSrcDocs = useMemo(() => {
    const out: Record<string, { srcDoc: string; hash: string; reloadRev: number }> = {};
    const cache = warmSrcDocCacheRef.current;
    const inPlaceMap = inPlaceSyncedByFileRef.current;
    if (warmSrcDocProjectIdRef.current !== project.id) {
      cache.clear();
      inPlaceMap.clear();
      iframeReloadRevByFileRef.current.clear();
      warmSrcDocProjectIdRef.current = project.id;
      warmSrcDocAllowExtRef.current = allowExternalPrototypeAssets;
    }
    if (warmSrcDocAllowExtRef.current !== allowExternalPrototypeAssets) {
      warmSrcDocAllowExtRef.current = allowExternalPrototypeAssets;
      const keysToBump = new Set<string>([
        ...cache.keys(),
        ...inPlaceMap.keys(),
        ...Object.keys(project.files || {}),
      ]);
      for (const fpKey of keysToBump) {
        iframeReloadRevByFileRef.current.set(
          fpKey,
          (iframeReloadRevByFileRef.current.get(fpKey) || 0) + 1
        );
      }
      cache.clear();
      inPlaceMap.clear();
    }
    const popstateAdvanced = warmSrcDocPopstateRef.current !== popstateEpoch;
    if (popstateAdvanced) {
      warmSrcDocPopstateRef.current = popstateEpoch;
      cache.clear();
      inPlaceMap.clear();
    }
    if (!keepWarmPreviewPoolMounted) {
      cache.clear();
      inPlaceMap.clear();
      return out;
    }
    const activeFiles = deckMode
      ? warmFilePaths.filter((fp) => fp === activeFilePath && (cache.has(fp) || inPlaceMap.has(fp)))
      : agentBusy || popstateAdvanced
        ? project.files[activeFilePath]
          ? [activeFilePath]
          : []
        : warmFilePaths.includes(activeFilePath)
          ? warmFilePaths
          : project.files[activeFilePath]
            ? [...warmFilePaths, activeFilePath]
            : warmFilePaths;
    const activeSet = new Set(activeFiles);
    for (const key of cache.keys()) {
      if (!activeSet.has(key)) {
        cache.delete(key);
        inPlaceMap.delete(key);
      }
    }
    for (const key of inPlaceMap.keys()) {
      if (!activeSet.has(key)) {
        inPlaceMap.delete(key);
      }
    }

    const s = syncStateRef.current;
    const initPolarity = getTweaksThemePolarity(s.tweaks);
    const initExplicitTweaksCss = buildExplicitTweaksCss(s.tweaks, s.tokensCss, initPolarity, {
      designSystemOverride: s.designSystemOverride,
    });
    const curStoreRev = sharedStoreRevRef.current;
    const curQuery = navParamsRef.current.query;
    const curHash = navParamsRef.current.hash;

    for (const fp of activeFiles) {
      const html = project.files[fp];
      if (!html) continue;
      const isCurrentActive = fp === activeFilePath && !deckMode;
      const isEnvFresh = (entry: { storeRev: number; query: string; hashFrag: string }) =>
        !isCurrentActive ||
        (entry.storeRev === curStoreRev && entry.query === curQuery && entry.hashFrag === curHash);

      const inPlace = keepWarmPreviewPoolMounted ? inPlaceMap.get(fp) : undefined;
      if (inPlace) {
        if (inPlace.html === html && iframeMapRef.current.has(fp) && isEnvFresh(inPlace)) {
          out[fp] = { srcDoc: inPlace.srcDoc, hash: inPlace.hash, reloadRev: inPlace.reloadRev };
          continue;
        }
        inPlaceMap.delete(fp);
        cache.delete(fp);
        iframeReloadRevByFileRef.current.set(
          fp,
          (iframeReloadRevByFileRef.current.get(fp) || 0) + 1
        );
      }
      const hit = cache.get(fp);
      if (hit) {
        if (hit.rawHtml === html && isEnvFresh(hit)) {
          out[fp] = { srcDoc: hit.srcDoc, hash: hit.hash, reloadRev: hit.reloadRev };
          continue;
        }
        cache.delete(fp);
        iframeReloadRevByFileRef.current.set(
          fp,
          (iframeReloadRevByFileRef.current.get(fp) || 0) + 1
        );
      }
      if (deckMode) {
        // Never mark a new Stage 3 cache entry as fresh while Deck is open
        continue;
      }
      if (tokensPending) {
        // Wait cleanly for initial Design System tokens.css (~20-50ms on uncached open) so cold
        // iframes mount once with both tokens and Design System web fonts in <head>.
        continue;
      }
      const stamped = fp === activeFilePath && html === rawHtml ? stampedHtml : stampSourceIds(html);
      const reloadRev = iframeReloadRevByFileRef.current.get(fp) || 0;
      const entryQuery = fp === activeFilePath ? curQuery : '';
      const entryHash = fp === activeFilePath ? curHash : '';
      const parentOrigin =
        typeof window !== 'undefined' &&
        window.location?.origin &&
        window.location.origin !== 'null'
          ? window.location.origin
          : '*';
      const baseDoc = injectHiDesignPreviewBridges(stamped, {
        editModeEnabled: false,
        stateMode: s.viewState,
        themePolarity: initPolarity,
        effectiveTheme: s.effectivePolarity,
        designTokensCss: s.tokensCss,
        explicitTweaksCss: initExplicitTweaksCss,
        filePath: fp,
        initialQuery: entryQuery,
        initialHash: entryHash,
        initialStore: sharedStoreRef.current,
        parentOrigin,
        alreadyStamped: true,
        collabPointerTracking: s.hasSamePrototypeScreenPeers,
        locale: s.locale,
        allowExternalAssets: allowExternalPrototypeAssets,
        designSystemOverride: s.designSystemOverride,
        resourceInlineMap,
        resourceLock: project.resourceLock,
      });
      const doc = reloadRev > 0 ? `${baseDoc}\n<!-- od-sync-rev:${reloadRev} -->` : baseDoc;
      const entry = { srcDoc: doc, hash: quickContentHash(doc), reloadRev };
      if (!isParentFontCacheHydrating()) {
        cache.set(fp, {
          rawHtml: html,
          ...entry,
          storeRev: curStoreRev,
          query: entryQuery,
          hashFrag: entryHash,
        });
      }
      out[fp] = entry;
    }
    return out;
  }, [
    stage,
    project.id,
    warmFilePaths,
    activeFilePath,
    project.files,
    rawHtml,
    stampedHtml,
    keepWarmPreviewPoolMounted,
    deckMode,
    tokensPending,
    agentBusy,
    popstateEpoch,
    navEnvRev,
    allowExternalPrototypeAssets,
  ]);

  const isDarkPreviewSurface =
    themeInfo.effectivePolarity === 'dark' ||
    (!workflow.prototypeDesignSystemChanged &&
      themePolarity !== 'light' &&
      isDarkHtmlSrcDoc(rawHtml));
  const previewSurfaceBgClass = isDarkPreviewSurface
    ? 'od-proto-surface-dark'
    : 'od-proto-surface-light';
  const [readyIframeKeys, setReadyIframeKeys] = useState<Record<string, true>>({});
  const lastReadyScreenRef = useRef<{ projectId: string; filePath: string } | null>(null);
  const markWarmIframeKeyReady = useCallback((iframeKey: string) => {
    if (!iframeKey) return;
    setReadyIframeKeys((prev) => (prev[iframeKey] ? prev : { ...prev, [iframeKey]: true }));
  }, []);
  const warmSrcDocsRef = useRef(warmSrcDocs);
  warmSrcDocsRef.current = warmSrcDocs;
  const popstateEpochRefForReady = useRef(popstateEpoch);
  popstateEpochRefForReady.current = popstateEpoch;
  useEffect(() => {
    setReadyIframeKeys({});
    lastReadyScreenRef.current = null;
  }, [project.id]);
  const activeWarmEntry = warmSrcDocs[activeFilePath];
  const activeWarmIframeKey = activeWarmEntry
    ? `${project.id}::${activeFilePath}::${popstateEpoch}::${activeWarmEntry.reloadRev}`
    : '';
  const isActiveWarmReady = Boolean(activeWarmIframeKey && readyIframeKeys[activeWarmIframeKey]);
  if (isActiveWarmReady) {
    lastReadyScreenRef.current = { projectId: project.id, filePath: activeFilePath };
  }
  const transitionUnderlayFp =
    !isActiveWarmReady &&
    lastReadyScreenRef.current?.projectId === project.id &&
    lastReadyScreenRef.current.filePath !== activeFilePath &&
    Boolean(warmSrcDocs[lastReadyScreenRef.current.filePath])
      ? lastReadyScreenRef.current.filePath
      : null;
  useEffect(() => {
    if (!activeWarmIframeKey || isActiveWarmReady) return;
    const timer = setTimeout(() => {
      markWarmIframeKeyReady(activeWarmIframeKey);
    }, 3600);
    return () => clearTimeout(timer);
  }, [activeWarmIframeKey, isActiveWarmReady, markWarmIframeKeyReady]);

  // Whenever active screen switches among already-warm iframes, update iframeRef & sync runtime in 0ms
  useEffect(() => {
    if (stage !== 'prototype' || isPreviewCanvasHidden || !hasPrototypeFiles) return;
    const el = iframeMapRef.current.get(activeFilePath) || null;
    iframeRef.current = el;
    if (el?.contentWindow) {
      syncIframeRuntime(el.contentWindow, activeFilePath);
    }
  }, [stage, isPreviewCanvasHidden, hasPrototypeFiles, activeFilePath, syncIframeRuntime]);

  // Broadcast live design system tokens, tweaks, theme polarity, view state, and UI locale to ALL warm iframes + Deck
  useEffect(() => {
    broadcastToPreviewFrames({ type: 'HIDESIGN_UPDATE_DESIGN_TOKENS', css: tokensCss });
  }, [tokensCss, broadcastToPreviewFrames]);

  useEffect(() => {
    broadcastToPreviewFrames({ type: 'HIDESIGN_SET_LOCALE', locale });
  }, [locale, broadcastToPreviewFrames]);

  // Progressive script-suspended write_html live preview shell (zero-flicker postMessage morph)
  const activeStreamingShellSrcDoc = useMemo(() => {
    if (stage !== 'prototype' || !streamingHtmlPreview || !streamingHtmlPreview.html) {
      streamingShellByToolIdRef.current = null;
      return null;
    }
    if (
      streamingShellByToolIdRef.current &&
      streamingShellByToolIdRef.current.toolCallId === streamingHtmlPreview.toolCallId
    ) {
      return streamingShellByToolIdRef.current.srcDoc;
    }
    const parentOrigin =
      typeof window !== 'undefined' &&
      window.location?.origin &&
      window.location.origin !== 'null'
        ? window.location.origin
        : '*';
    const streamPolarity = getTweaksThemePolarity(project.productGraph.tweaks);
    const srcDoc = buildStreamingPreviewShellHtml(streamingHtmlPreview.html, {
      filePath: streamingHtmlPreview.filePath,
      designTokensCss: tokensCss,
      explicitTweaksCss: buildExplicitTweaksCss(
        project.productGraph.tweaks,
        tokensCss,
        streamPolarity,
        { designSystemOverride: workflow.prototypeDesignSystemChanged }
      ),
      themePolarity: streamPolarity,
      effectiveTheme: syncStateRef.current.effectivePolarity,
      parentOrigin,
      allowExternalAssets: Boolean(project.productGraph.prototypeConfig?.allowExternalAssets),
      designSystemOverride: workflow.prototypeDesignSystemChanged,
    });
    streamingShellByToolIdRef.current = {
      toolCallId: streamingHtmlPreview.toolCallId,
      srcDoc,
    };
    return srcDoc;
  }, [
    stage,
    streamingHtmlPreview,
    tokensCss,
    workflow.prototypeDesignSystemChanged,
    project.productGraph.tweaks,
    project.productGraph.prototypeConfig?.allowExternalAssets,
  ]);

  const pushLatestStreamingHtmlToIframe = useCallback(() => {
    if (!streamingHtmlPreview?.html) return;
    const win = streamingIframeRef.current?.contentWindow;
    if (!win) return;
    try {
      const preparedStreamHtml = prepareStreamingPreviewHtml(streamingHtmlPreview.html);
      win.postMessage(
        {
          type: 'HIDESIGN_STREAM_HTML_UPDATE',
          filePath: streamingHtmlPreview.filePath,
          html: preparedStreamHtml,
          ...(workflow.prototypeDesignSystemChanged
            ? { compatCss: buildPrototypeDesignSystemCompatCss(preparedStreamHtml) }
            : {}),
        },
        '*'
      );
    } catch {
      // ignore cross-frame teardown race
    }
  }, [streamingHtmlPreview, workflow.prototypeDesignSystemChanged]);

  useEffect(() => {
    pushLatestStreamingHtmlToIframe();
  }, [pushLatestStreamingHtmlToIframe]);

  // First-frame post-generation sandbox telemetry coordinator (live frame + conditional hidden 390px mobile media-query frame)
  const onFirstFrameTelemetryRef = useRef(onFirstFrameTelemetry);
  onFirstFrameTelemetryRef.current = onFirstFrameTelemetry;
  const auditProjectRef = useRef(project);
  auditProjectRef.current = project;
  const auditViewportRef = useRef(viewport);
  auditViewportRef.current = viewport;
  const pendingAuditSessionRef = useRef<{
    baseRequestId: string;
    filePath: string;
    skipMobile390?: boolean;
    primary?: PrototypeFirstFrameTelemetry;
    mobile390?: PrototypeFirstFrameTelemetry;
    settled: boolean;
    kickTimers: Array<ReturnType<typeof setTimeout>>;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);

  const cancelPendingAuditSession = useCallback(() => {
    const sess = pendingAuditSessionRef.current;
    if (!sess) return;
    sess.settled = true;
    for (const kt of sess.kickTimers) {
      clearTimeout(kt);
    }
    sess.kickTimers = [];
    if (sess.timer) {
      clearTimeout(sess.timer);
      sess.timer = null;
    }
    pendingAuditSessionRef.current = null;
    setActiveMobileProbe(null);
  }, []);

  const finalizePendingAuditSession = useCallback(() => {
    const sess = pendingAuditSessionRef.current;
    if (!sess || sess.settled) return;
    sess.settled = true;
    for (const kt of sess.kickTimers) {
      clearTimeout(kt);
    }
    sess.kickTimers = [];
    if (sess.timer) {
      clearTimeout(sess.timer);
      sess.timer = null;
    }
    pendingAuditSessionRef.current = null;
    setActiveMobileProbe(null);
    const p = sess.primary;
    const m = sess.mobile390;
    const merged: PrototypeFirstFrameTelemetry = {
      runtimeErrors: Array.from(
        new Set([...(p?.runtimeErrors || []), ...(m?.runtimeErrors || [])])
      ).slice(0, 4),
      contrastFailures: (p?.contrastFailures || m?.contrastFailures || []).slice(0, 6),
      unlabeledButtons: (p?.unlabeledButtons || m?.unlabeledButtons || []).slice(0, 6),
      mobileOverflow: sess.skipMobile390 ? null : m?.mobileOverflow || p?.mobileOverflow || null,
      blockedOrBrokenAssets: Array.from(
        new Set([...(p?.blockedOrBrokenAssets || []), ...(m?.blockedOrBrokenAssets || [])])
      ).slice(0, 6),
    };
    onFirstFrameTelemetryRef.current?.(sess.filePath, merged, sess.baseRequestId);
  }, []);

  handleIncomingFirstFrameTelemetryRef.current = (reqId, _fp, telemetry) => {
    const sess = pendingAuditSessionRef.current;
    if (!sess || sess.settled) return;
    if (reqId === sess.baseRequestId) {
      if (!sess.primary) sess.primary = telemetry;
    } else if (reqId === `${sess.baseRequestId}:mobile390`) {
      if (!sess.mobile390) sess.mobile390 = telemetry;
    } else {
      return;
    }
    if (sess.primary && (sess.skipMobile390 || sess.mobile390)) {
      finalizePendingAuditSession();
    }
  };

  useEffect(() => {
    if (!autoAuditRequest || stage !== 'prototype' || !hasPrototypeFiles) {
      cancelPendingAuditSession();
      return;
    }
    const targetFp = autoAuditRequest.filePath || activeFilePath;
    if (activeFilePath && targetFp !== activeFilePath) {
      // User navigated away to a different screen during the post-generation settle window
      cancelPendingAuditSession();
      return;
    }
    const targetWarm = warmSrcDocs[targetFp];
    if (!targetWarm) return;

    const reqId = autoAuditRequest.requestId;
    if (pendingAuditSessionRef.current?.baseRequestId === reqId) return;
    cancelPendingAuditSession();

    const runMobileProbe = shouldRunMobile390FirstFrameProbe(
      auditProjectRef.current,
      targetFp,
      { activeViewport: auditViewportRef.current }
    );

    const session: NonNullable<typeof pendingAuditSessionRef.current> = {
      baseRequestId: reqId,
      filePath: targetFp,
      skipMobile390: !runMobileProbe,
      settled: false,
      kickTimers: [],
      timer: null,
    };
    pendingAuditSessionRef.current = session;

    // Mount offscreen 390x844 real-viewport mobile overflow probe only when mobile narrow-screen adaptation applies
    if (runMobileProbe) {
      setActiveMobileProbe({
        requestId: `${reqId}:mobile390`,
        filePath: targetFp,
        srcDoc: targetWarm.srcDoc,
      });
    } else {
      setActiveMobileProbe(null);
    }

    const postPrimaryAuditRequest = () => {
      if (session.settled || session.primary) return;
      const targetWin =
        iframeMapRef.current.get(targetFp)?.contentWindow || iframeRef.current?.contentWindow;
      if (targetWin) {
        try {
          targetWin.postMessage(
            {
              type: 'HIDESIGN_RUN_FIRST_FRAME_AUDIT',
              requestId: reqId,
              checkDualTheme: true,
              checkOverflow: false,
            },
            '*'
          );
        } catch {
          // fallback handled by session timeout
        }
      }
    };

    const postMobileProbeAuditRequest = () => {
      if (session.settled || session.skipMobile390 || session.mobile390) return;
      const probeWin = mobileProbeIframeRef.current?.contentWindow;
      if (probeWin) {
        try {
          probeWin.postMessage(
            {
              type: 'HIDESIGN_RUN_FIRST_FRAME_AUDIT',
              requestId: `${reqId}:mobile390`,
              checkDualTheme: false,
              checkOverflow: true,
            },
            '*'
          );
        } catch {
          // fallback handled by session timeout
        }
      }
    };

    // Kick live active iframe & offscreen 390px mobile probe at ~200-240ms (initial settle) and retry at ~680-720ms
    // so slow/unreachable external Google Fonts <link> stylesheets blocking iframe.onLoad never stall mobile overflow self-healing
    session.kickTimers.push(
      setTimeout(postPrimaryAuditRequest, 200),
      setTimeout(postPrimaryAuditRequest, 680),
      ...(runMobileProbe
        ? [
            setTimeout(postMobileProbeAuditRequest, 240),
            setTimeout(postMobileProbeAuditRequest, 720),
          ]
        : [])
    );

    session.timer = setTimeout(() => {
      finalizePendingAuditSession();
    }, 1800);
  }, [
    autoAuditRequest,
    stage,
    hasPrototypeFiles,
    activeFilePath,
    warmSrcDocs,
    cancelPendingAuditSession,
    finalizePendingAuditSession,
  ]);

  useEffect(() => {
    return () => {
      cancelPendingAuditSession();
    };
  }, [cancelPendingAuditSession]);

  const postTweaksPreviewImmediate = useCallback(
    (nextTweaks: DesignTweaks) => {
      liveTweaksPreviewRef.current = nextTweaks;
      syncStateRef.current.tweaks = nextTweaks;
      const polarity = getTweaksThemePolarity(nextTweaks);
      const dsOverride = syncStateRef.current.designSystemOverride;
      const info = resolveEffectiveThemePolarity(nextTweaks, syncStateRef.current.tokensCss, polarity);
      const vars = buildExplicitTweaksVars(nextTweaks, syncStateRef.current.tokensCss, polarity, {
        designSystemOverride: dsOverride,
      });
      broadcastToPreviewFrames({
        type: 'HIDESIGN_SET_THEME',
        polarity,
        effectivePolarity: info.effectivePolarity,
        designSystemOverride: dsOverride,
      });
      broadcastToPreviewFrames({ type: 'HIDESIGN_UPDATE_TOKENS', cssVars: vars });
    },
    [broadcastToPreviewFrames]
  );

  const handlePreviewTweaks = useCallback(
    (nextTweaks: DesignTweaks) => {
      liveTweaksPreviewRef.current = nextTweaks;
      syncStateRef.current.tweaks = nextTweaks;
      pendingTweaksPreviewRef.current = nextTweaks;
      if (tweaksPreviewRafRef.current) return;
      tweaksPreviewRafRef.current = requestAnimationFrame(() => {
        tweaksPreviewRafRef.current = 0;
        const pending = pendingTweaksPreviewRef.current;
        pendingTweaksPreviewRef.current = null;
        if (!pending) return;
        postTweaksPreviewImmediate(pending);
      });
    },
    [postTweaksPreviewImmediate]
  );

  const handleChangeThemePolarity = useCallback(
    (nextPolarity: ThemePolarity) => {
      if (!canWriteProject) return;
      onUpdateTweaksRef.current(
        {
          themePolarity: nextPolarity,
          darkMode: nextPolarity === 'dark',
        },
        project.id
      );
    },
    [canWriteProject, project.id]
  );

  const handleResetTweaks = useCallback(() => {
    if (!canWriteProject) return;
    if (tweaksPreviewRafRef.current) {
      cancelAnimationFrame(tweaksPreviewRafRef.current);
      tweaksPreviewRafRef.current = 0;
    }
    pendingTweaksPreviewRef.current = null;
    postTweaksPreviewImmediate({ ...DEFAULT_DESIGN_TWEAKS });
    onUpdateTweaksRef.current(
      {
        accentColor: undefined,
        radiusPx: undefined,
        densityScale: 1,
        fontMood: 'design-system',
        darkMode: false,
        themePolarity: 'auto',
      },
      project.id
    );
  }, [canWriteProject, postTweaksPreviewImmediate, project.id]);

  const handleCloseTweaks = useCallback(() => setShowTweaks(false), []);

  useEffect(() => {
    if (tokensPending && workflow.prototypeDesignSystemChanged && !tokensCss) {
      // Avoid transient 0-token flash while an uncached switched Design System's tokens.css is in flight
      return;
    }
    postTweaksPreviewImmediate(tweaks);
  }, [
    tweaks,
    tokensCss,
    tokensPending,
    workflow.prototypeDesignSystemChanged,
    postTweaksPreviewImmediate,
  ]);

  useEffect(() => {
    broadcastToPreviewFrames({ type: 'HIDESIGN_SET_STATE', mode: viewState });
  }, [viewState, broadcastToPreviewFrames]);

  useEffect(() => {
    iframeMapRef.current.forEach((el, fp) => {
      const tracked = iframeCanvasFocusedByFileRef.current[`${project.id}:${fp}`];
      el.contentWindow?.postMessage(
        {
          type: 'od-edit-mode',
          enabled: effectiveIframeInspectMode,
          inspectOnly: isIframeInspectOnly,
          ...(typeof tracked === 'boolean' ? { canvasFocused: tracked } : {}),
        },
        '*'
      );
    });
    deckIframeRef.current?.contentWindow?.postMessage(
      {
        type: 'od-edit-mode',
        enabled: effectiveIframeInspectMode,
        inspectOnly: isIframeInspectOnly,
      },
      '*'
    );
    if (!(canWriteProject && editMode)) {
      selectedEditTargetFileKeyRef.current = null;
      setSelectedEditTarget(null);
      setSelectedEditIds([]);
      iframeCanvasFocusedByFileRef.current = {};
    }
  }, [
    project.id,
    canWriteProject,
    editMode,
    effectiveIframeInspectMode,
    isIframeInspectOnly,
  ]);

  useEffect(() => {
    broadcastToPreviewFrames({ type: 'HIDESIGN_COMMENT_MODE', enabled: commentMode });
    if (!commentMode) setPendingPin(null);
  }, [commentMode, broadcastToPreviewFrames]);

  // Toggle live iframe anchor tracking strictly when comment pins or comment mode are active
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ type: 'HIDESIGN_ANCHOR_TRACKING', enabled: needsAnchorTracking }, '*');
    if (needsAnchorTracking) {
      win.postMessage({ type: 'HIDESIGN_SYNC_ANCHORS', filePath: activeFilePath }, '*');
    }
  }, [needsAnchorTracking, activeFilePath]);

  // Toggle iframe collaborator cursor forwarding strictly when teammates are on the same prototype screen
  useEffect(() => {
    broadcastToPreviewFrames({
      type: 'HIDESIGN_COLLAB_POINTER_TRACKING',
      enabled: hasSamePrototypeScreenPeers,
    });
  }, [hasSamePrototypeScreenPeers, broadcastToPreviewFrames]);

  // Re-sync DOM comment anchors when switching responsive viewport width
  useEffect(() => {
    if (!needsAnchorTracking) return;
    const sync = () => {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'HIDESIGN_SYNC_ANCHORS', filePath: activeFilePath },
        '*'
      );
    };
    const rafId = window.requestAnimationFrame(sync);
    const timer = window.setTimeout(sync, 200);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
    };
  }, [viewport, activeFilePath, needsAnchorTracking]);

  // Flush queued comment anchor scroll when switching to an already-warm or SSR-hydrated screen iframe
  // (display:none -> block), while keeping pendingAnchorScrollRef alive until onLoad/expiry for cold iframes!
  useEffect(() => {
    if (stage !== 'prototype' || isPreviewCanvasHidden) return;
    const queued = pendingAnchorScrollRef.current;
    if (!queued || queued.filePath !== activeFilePath) return;
    if (Date.now() > queued.expiresAt) {
      pendingAnchorScrollRef.current = null;
      return;
    }
    const targetIframe = iframeMapRef.current.get(activeFilePath) || iframeRef.current;
    if (!targetIframe?.contentWindow) return;
    const sendScroll = () => {
      targetIframe.contentWindow?.postMessage(
        {
          type: 'HIDESIGN_SCROLL_TO_ANCHOR',
          filePath: activeFilePath,
          elementId: queued.elementId,
          selector: queued.selector,
          yPct: queued.yPct,
          behavior: 'instant',
        },
        '*'
      );
    };
    const rafId = window.requestAnimationFrame(sendScroll);
    const timerId = window.setTimeout(sendScroll, 90);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timerId);
    };
  }, [stage, activeFilePath, isPreviewCanvasHidden]);

  // Undo / Redo helpers (ref-synced + 3-way collab merge safe)
  const fileKey = `${project.id}:${activeFilePath}`;
  useEffect(() => {
    if (
      selectedEditTargetFileKeyRef.current &&
      selectedEditTargetFileKeyRef.current !== fileKey
    ) {
      selectedEditTargetFileKeyRef.current = null;
      setSelectedEditTarget(null);
      setSelectedEditIds([]);
    }
  }, [fileKey]);
  const canUndo = (undoStacks[fileKey]?.length || 0) > 0;
  const canRedo = (redoStacks[fileKey]?.length || 0) > 0;

  const commitWithHistory = useCallback(
    (
      nextHtml: string,
      summary: string,
      explicitBaseHtml?: string,
      opts?: { silent?: boolean; projectId?: string; filePath?: string }
    ) => {
      if (!canWriteProject) return;
      const targetProjectId = opts?.projectId || project.id;
      const targetFp = opts?.filePath || activeFilePath;
      const targetFileKey = `${targetProjectId}:${targetFp}`;
      const fallbackHtml =
        targetProjectId === project.id ? (project.files[targetFp] ?? rawHtml) : '';
      const prevHtml = latestHtmlByFileRef.current[targetFileKey] ?? fallbackHtml;
      if (!prevHtml && nextHtml === prevHtml) return;
      if (nextHtml === prevHtml) return;
      latestHtmlByFileRef.current[targetFileKey] = nextHtml;
      const nextUndo: PrototypeHistoryEntry[] = [
        ...(undoStacksRef.current[targetFileKey] || []).slice(-29),
        { beforeHtml: prevHtml, afterHtml: nextHtml, summary },
      ];
      undoStacksRef.current = { ...undoStacksRef.current, [targetFileKey]: nextUndo };
      redoStacksRef.current = { ...redoStacksRef.current, [targetFileKey]: [] };
      setUndoStacks(undoStacksRef.current);
      setRedoStacks(redoStacksRef.current);
      if (targetFileKey === fileKey) {
        codeSyncRef.current.baseHtml = nextHtml;
      }
      onCommitManualEdit(targetFp, nextHtml, summary, explicitBaseHtml ?? prevHtml, {
        silent: opts?.silent,
        projectId: targetProjectId,
      });
    },
    [canWriteProject, project.id, project.files, fileKey, rawHtml, activeFilePath, onCommitManualEdit]
  );

  const handleUndo = useCallback(() => {
    if (!canWriteProject) return;
    flushPendingManualEdit();
    const stack = undoStacksRef.current[fileKey] || [];
    if (stack.length === 0) return;
    const entry = stack[stack.length - 1];
    const currentHtml = latestHtmlByFileRef.current[fileKey] ?? rawHtml;
    const undoneHtml =
      currentHtml === entry.afterHtml
        ? entry.beforeHtml
        : threeWayMergeText(entry.afterHtml, currentHtml, entry.beforeHtml).merged;
    latestHtmlByFileRef.current[fileKey] = undoneHtml;
    undoStacksRef.current = { ...undoStacksRef.current, [fileKey]: stack.slice(0, -1) };
    redoStacksRef.current = {
      ...redoStacksRef.current,
      [fileKey]: [
        ...(redoStacksRef.current[fileKey] || []).slice(-29),
        { beforeHtml: undoneHtml, afterHtml: currentHtml, summary: entry.summary },
      ],
    };
    setUndoStacks(undoStacksRef.current);
    setRedoStacks(redoStacksRef.current);
    setManualEditHistoryRev((n) => n + 1);
    codeSyncRef.current.baseHtml = undoneHtml;
    if (
      typeof document !== 'undefined' &&
      iframeRef.current &&
      document.activeElement === iframeRef.current
    ) {
      previewStageRef.current?.focus({ preventScroll: true });
    }
    onCommitManualEdit(
      activeFilePath,
      undoneHtml,
      localeRef.current === 'en' ? 'Undo last edit' : '撤销上一步修改',
      currentHtml,
      {
        projectId: project.id,
      }
    );
    setEditNotice(localeRef.current === 'en' ? 'Undid last edit' : '已撤销上一步修改');
    setTimeout(() => setEditNotice(null), 1800);
  }, [canWriteProject, flushPendingManualEdit, fileKey, rawHtml, activeFilePath, project.id, onCommitManualEdit]);

  const handleRedo = useCallback(() => {
    if (!canWriteProject) return;
    flushPendingManualEdit();
    const stack = redoStacksRef.current[fileKey] || [];
    if (stack.length === 0) return;
    const entry = stack[stack.length - 1];
    const currentHtml = latestHtmlByFileRef.current[fileKey] ?? rawHtml;
    const redoneHtml =
      currentHtml === entry.beforeHtml
        ? entry.afterHtml
        : threeWayMergeText(entry.beforeHtml, currentHtml, entry.afterHtml).merged;
    latestHtmlByFileRef.current[fileKey] = redoneHtml;
    redoStacksRef.current = { ...redoStacksRef.current, [fileKey]: stack.slice(0, -1) };
    undoStacksRef.current = {
      ...undoStacksRef.current,
      [fileKey]: [
        ...(undoStacksRef.current[fileKey] || []).slice(-29),
        { beforeHtml: currentHtml, afterHtml: redoneHtml, summary: entry.summary },
      ],
    };
    setUndoStacks(undoStacksRef.current);
    setRedoStacks(redoStacksRef.current);
    setManualEditHistoryRev((n) => n + 1);
    codeSyncRef.current.baseHtml = redoneHtml;
    if (
      typeof document !== 'undefined' &&
      iframeRef.current &&
      document.activeElement === iframeRef.current
    ) {
      previewStageRef.current?.focus({ preventScroll: true });
    }
    onCommitManualEdit(
      activeFilePath,
      redoneHtml,
      localeRef.current === 'en' ? 'Redo edit' : '重做修改',
      currentHtml,
      {
        projectId: project.id,
      }
    );
    setEditNotice(localeRef.current === 'en' ? 'Redid edit' : '已重做修改');
    setTimeout(() => setEditNotice(null), 1800);
  }, [canWriteProject, flushPendingManualEdit, fileKey, rawHtml, activeFilePath, project.id, onCommitManualEdit]);

  // Keyboard shortcuts: Cmd+Z / Cmd+Shift+Z / Ctrl+Y (Undo/Redo), Delete (Remove element), Cmd+S (Save HTML code editor)
  const lastHostLockOrFsExitAtRef = useRef<number>(0);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const docWithWebkitFs = document as Document & { webkitFullscreenElement?: Element | null };
    const onHostLockOrFsChange = () => {
      if (
        !docWithWebkitFs.pointerLockElement &&
        !docWithWebkitFs.fullscreenElement &&
        !docWithWebkitFs.webkitFullscreenElement
      ) {
        lastHostLockOrFsExitAtRef.current = Date.now();
      }
    };
    document.addEventListener('pointerlockchange', onHostLockOrFsChange, true);
    document.addEventListener('fullscreenchange', onHostLockOrFsChange, true);
    document.addEventListener('webkitfullscreenchange', onHostLockOrFsChange, true);
    return () => {
      document.removeEventListener('pointerlockchange', onHostLockOrFsChange, true);
      document.removeEventListener('fullscreenchange', onHostLockOrFsChange, true);
      document.removeEventListener('webkitfullscreenchange', onHostLockOrFsChange, true);
    };
  }, []);

  const hasActiveOrJustExitedHostLockOrFs = useCallback((): boolean => {
    if (typeof document === 'undefined') return false;
    const docWithWebkitFs = document as Document & { webkitFullscreenElement?: Element | null };
    if (
      docWithWebkitFs.pointerLockElement ||
      docWithWebkitFs.fullscreenElement ||
      docWithWebkitFs.webkitFullscreenElement
    ) {
      return true;
    }
    return (
      lastHostLockOrFsExitAtRef.current > 0 &&
      Date.now() - lastHostLockOrFsExitAtRef.current < 180
    );
  }, []);

  useEffect(() => {
    if (stage !== 'prototype' || !canWriteProject) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement | null;
      const inEditableField = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.isContentEditable)
      );
      const inManualEditPanel = Boolean(target?.closest?.('[data-manual-edit-panel="true"]'));
      const isNonTextInput = Boolean(
        target?.tagName === 'INPUT' &&
          ['range', 'color', 'checkbox', 'radio', 'button'].includes(
            ((target as HTMLInputElement).type || '').toLowerCase()
          )
      );

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && showCode) {
        e.preventDefault();
        if (codeDraft !== rawHtml) {
          commitWithHistory(
            codeDraft,
            localeRef.current === 'en'
              ? `Manual HTML edit (${activeFilePath})`
              : `手写源码更新 (${activeFilePath})`,
            codeSyncRef.current.baseHtml
          );
          setEditNotice(
            localeRef.current === 'en'
              ? `Saved HTML (${activeFilePath})`
              : `已保存源码 (${activeFilePath})`
          );
          setTimeout(() => setEditNotice(null), 2000);
        }
        return;
      }

      const activeEl =
        typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
      const activeSelectedEditTarget =
        selectedEditTargetFileKeyRef.current === fileKey ? selectedEditTarget : null;
      const buildHostHotkeyGuardInput = () => ({
        defaultPrevented: e.defaultPrevented,
        editMode,
        deckMode,
        flowCanvasMode,
        drawOverlayOpen,
        hasOpenModalDialog:
          typeof document !== 'undefined' &&
          Boolean(document.querySelector('[role="dialog"][aria-modal="true"]')),
        hasPointerLockOrFullscreen: hasActiveOrJustExitedHostLockOrFs(),
        inManualEditPanel,
        inEditableField,
        isNonTextInput,
        targetTagName: target?.tagName || null,
        activeElementTagName: activeEl?.tagName || null,
        targetInsideCanvas: Boolean(
          target?.closest?.('canvas,[data-hidesign-hotkey-capture="true"]')
        ),
        activeElementInsideCanvas: Boolean(
          activeEl?.closest?.('canvas,[data-hidesign-hotkey-capture="true"]')
        ),
        isCanvasGameHtml: isFullscreenOrCanvasGamePrototypeHtml(rawHtml),
        selectedEditTarget: activeSelectedEditTarget,
        iframeCanvasFocused: iframeCanvasFocusedByFileRef.current[fileKey],
      });

      const keyLower = e.key.toLowerCase();
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        (keyLower === 'z' || (!e.shiftKey && keyLower === 'y'))
      ) {
        if (shouldSuppressHostPrototypeHistoryHotkey(buildHostHotkeyGuardInput())) {
          return;
        }
        const isRedo = keyLower === 'y' || e.shiftKey;
        if (inManualEditPanel) {
          // Always suppress browser-native per-input undo/redo inside ManualEditPanel so hitting
          // the bottom/top of workspace history never fires a stale synthetic input event!
          e.preventDefault();
        }
        flushPendingManualEdit();
        if (isRedo) {
          if ((redoStacksRef.current[fileKey]?.length || 0) > 0) {
            e.preventDefault();
            handleRedo();
          }
        } else if ((undoStacksRef.current[fileKey]?.length || 0) > 0) {
          e.preventDefault();
          handleUndo();
        }
        return;
      }

      if (inEditableField) return;

      if (
        editMode &&
        activeSelectedEditTarget &&
        selectedEditTarget &&
        !isEditTargetCanvasOrHotkeyCapture(selectedEditTarget) &&
        !showCode &&
        !inspectMetaFile &&
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        keyLower === 'd' &&
        !activeSelectedEditTarget.id.startsWith('od-dyn:')
      ) {
        if (shouldSuppressHostPrototypeHistoryHotkey(buildHostHotkeyGuardInput())) return;
        e.preventDefault();
        flushPendingManualEdit();
        applyEditPatchToSource(
          { id: activeSelectedEditTarget.id, kind: 'duplicate-element' },
          localeRef.current === 'en'
            ? `Duplicate <${activeSelectedEditTarget.tagName}>`
            : `克隆元素 <${activeSelectedEditTarget.tagName}>`
        );
        return;
      }

      if (
        editMode &&
        activeSelectedEditTarget &&
        selectedEditTarget &&
        !isEditTargetCanvasOrHotkeyCapture(selectedEditTarget) &&
        !showCode &&
        !inspectMetaFile &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        (e.key === 'Delete' || e.key === 'Backspace') &&
        !target?.closest?.('[role="dialog"], button, select, a')
      ) {
        if (shouldSuppressHostPrototypeHistoryHotkey(buildHostHotkeyGuardInput())) return;
        e.preventDefault();
        applyEditPatchToSource(
          {
            id: activeSelectedEditTarget.id,
            kind: 'remove-element',
            meta: buildTargetPatchMeta(activeSelectedEditTarget),
          },
          localeRef.current === 'en'
            ? `Remove element <${activeSelectedEditTarget.tagName}>`
            : `移除元素 <${activeSelectedEditTarget.tagName}>`
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    stage,
    canWriteProject,
    showCode,
    inspectMetaFile,
    editMode,
    deckMode,
    flowCanvasMode,
    drawOverlayOpen,
    selectedEditTarget,
    codeDraft,
    rawHtml,
    activeFilePath,
    fileKey,
    canUndo,
    canRedo,
    flushPendingManualEdit,
    handleUndo,
    handleRedo,
    commitWithHistory,
    hasActiveOrJustExitedHostLockOrFs,
  ]);

  const selectDeckScreenFile = useCallback(
    (targetFilePath: string) => {
      navParamsRef.current = { query: '', hash: '' };
      setInspectMetaFile(null);
      if (targetFilePath === activeFilePath) {
        deckIframeRef.current?.contentWindow?.postMessage(
          { type: 'HIDESIGN_NAV_PARAMS', query: '', hash: '' },
          '*'
        );
        return;
      }
      onSelectScreenFile(targetFilePath);
    },
    [activeFilePath, onSelectScreenFile]
  );

  // Deck keyboard nav
  useEffect(() => {
    if (!deckMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (hasActiveOrJustExitedHostLockOrFs()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setDeckStateMenuOpen(false);
        setDeckMode(false);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        typeof document !== 'undefined' &&
        document.activeElement === deckIframeRef.current &&
        isFullscreenOrCanvasGamePrototypeHtml(rawHtml)
      ) {
        return;
      }
      const idx = screens.findIndex((s) => s.filePath === activeFilePath);
      if (e.key === 'ArrowRight' && idx >= 0 && idx < screens.length - 1) {
        e.preventDefault();
        selectDeckScreenFile(screens[idx + 1].filePath);
      } else if (e.key === 'ArrowLeft' && idx > 0) {
        e.preventDefault();
        selectDeckScreenFile(screens[idx - 1].filePath);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    deckMode,
    activeFilePath,
    screens,
    rawHtml,
    selectDeckScreenFile,
    hasActiveOrJustExitedHostLockOrFs,
  ]);

  const applyEditPatchesToSource = useCallback(
    (
      patches: ManualEditPatch[],
      summary: string,
      contextKeyOverride?: string,
      patchOpts?: { fromInlineSession?: boolean }
    ) => {
      if (!canWriteProject || patches.length === 0) return;
      const sepIdx = contextKeyOverride ? contextKeyOverride.indexOf(':') : -1;
      const targetProjectId =
        sepIdx > 0 ? contextKeyOverride!.slice(0, sepIdx) : project.id;
      const targetFp =
        sepIdx > 0 ? contextKeyOverride!.slice(sepIdx + 1) : activeFilePath;
      const targetFileKey = `${targetProjectId}:${targetFp}`;
      const fallbackHtml =
        targetProjectId === project.id ? (project.files[targetFp] ?? rawHtml) : undefined;
      const baseRaw = latestHtmlByFileRef.current[targetFileKey] ?? fallbackHtml;
      if (typeof baseRaw !== 'string') return;

      let currentSource = stampSourceIds(baseRaw);
      let removedSelected = false;
      let hasStructuralPatch = false;
      const removedIds: string[] = [];
      for (const patch of patches) {
        const res = applyManualEditPatch(currentSource, patch);
        if (!res.ok) {
          if (targetProjectId === project.id) {
            setEditNotice(
              localeRef.current === 'en'
                ? `Failed to write edit: ${res.error ? translateUiText(res.error, 'en') : 'Target element not found'}`
                : `未能写入：${res.error || '未找到对应节点'}`
            );
            setTimeout(() => setEditNotice(null), 2400);
          }
          return;
        }
        currentSource = res.source;
        if (patch.kind === 'remove-element') {
          removedSelected = true;
          removedIds.push(patch.id);
        } else if (
          patch.kind === 'reorder-sibling' ||
          patch.kind === 'duplicate-element' ||
          patch.kind === 'insert-html'
        ) {
          hasStructuralPatch = true;
        }
      }
      if (currentSource === baseRaw) return;

      const isCurrentActiveFrame =
        targetProjectId === project.id &&
        targetFp === activeFilePath &&
        stage === 'prototype' &&
        (!showCode || codeSplitMode) &&
        !flowCanvasMode &&
        !inspectMetaFile &&
        iframeMapRef.current.has(targetFp);

      if (isCurrentActiveFrame) {
        const win =
          iframeRef.current?.contentWindow ||
          iframeMapRef.current.get(targetFp)?.contentWindow;
        for (const rmId of removedIds) {
          win?.postMessage({ type: 'od-edit-remove-element', id: rmId }, '*');
        }
        if (hasStructuralPatch && win) {
          win.postMessage(
            { type: 'od-edit-sync-structural-html', html: currentSource },
            '*'
          );
        } else if (!patchOpts?.fromInlineSession && win) {
          for (const patch of patches) {
            if (patch.kind === 'set-style') {
              previewStyleVerRef.current += 1;
              win.postMessage(
                {
                  type: 'od-edit-preview-style',
                  id: patch.id,
                  styles: patch.styles,
                  version: previewStyleVerRef.current,
                },
                '*'
              );
            } else if (patch.kind === 'set-text') {
              win.postMessage(
                { type: 'od-edit-preview-text', id: patch.id, value: patch.value },
                '*'
              );
            } else if (patch.kind === 'set-text-segment') {
              win.postMessage(
                {
                  type: 'od-edit-preview-text-segment',
                  id: patch.id,
                  segmentIndex: patch.segmentIndex,
                  value: patch.value,
                },
                '*'
              );
            } else if (patch.kind === 'set-link') {
              win.postMessage(
                { type: 'od-edit-preview-text', id: patch.id, value: patch.text },
                '*'
              );
              win.postMessage(
                {
                  type: 'od-edit-preview-attributes',
                  id: patch.id,
                  attributes: { href: patch.href },
                },
                '*'
              );
            } else if (patch.kind === 'set-image') {
              win.postMessage(
                {
                  type: 'od-edit-preview-image',
                  id: patch.id,
                  src: patch.src,
                  alt: patch.alt,
                },
                '*'
              );
            } else if (patch.kind === 'set-attributes') {
              win.postMessage(
                {
                  type: 'od-edit-preview-attributes',
                  id: patch.id,
                  attributes: patch.attributes,
                },
                '*'
              );
            }
          }
          if (!removedSelected) {
            win.postMessage({ type: 'od-edit-refresh-selected' }, '*');
          }
        }
        win?.postMessage(
          { type: 'od-direct-edits-sync', ops: extractDirectEditRuntimeOps(currentSource) },
          '*'
        );
        const currentRendered =
          inPlaceSyncedByFileRef.current.get(targetFp) ||
          warmSrcDocCacheRef.current.get(targetFp);
        if (currentRendered) {
          inPlaceSyncedByFileRef.current.set(targetFp, {
            html: currentSource,
            srcDoc: currentRendered.srcDoc,
            hash: currentRendered.hash,
            reloadRev: currentRendered.reloadRev,
            storeRev: currentRendered.storeRev,
            query: currentRendered.query,
            hashFrag: currentRendered.hashFrag,
          });
        }
      }

      commitWithHistory(currentSource, summary, baseRaw, {
        silent: !removedSelected,
        projectId: targetProjectId,
        filePath: targetFp,
      });
      if (targetProjectId === project.id) {
        setEditNotice(
          localeRef.current === 'en' ? `Auto-saved: ${t(summary)}` : `已自动保存：${summary}`
        );
        setTimeout(() => setEditNotice(null), 1800);
        if (removedSelected) {
          selectedEditTargetFileKeyRef.current = null;
          setSelectedEditTarget(null);
          setSelectedEditIds([]);
        }
      }
    },
    [
      canWriteProject,
      project.id,
      project.files,
      rawHtml,
      stage,
      showCode,
      flowCanvasMode,
      inspectMetaFile,
      activeFilePath,
      commitWithHistory,
    ]
  );

  const applyEditPatchToSource = useCallback(
    (patch: ManualEditPatch, summary: string, contextKeyOverride?: string) => {
      applyEditPatchesToSource([patch], summary, contextKeyOverride);
    },
    [applyEditPatchesToSource]
  );

  flushInlineTextDraftRef.current = () => {
    if (inlineSaveTimerRef.current) {
      clearTimeout(inlineSaveTimerRef.current);
      inlineSaveTimerRef.current = null;
    }
    const session = inlineTextSessionRef.current;
    if (!session || !session.hasUnflushedInput || session.latestValue === undefined) return;
    session.hasUnflushedInput = false;
    const commitVal = session.latestValue.replace(/^[\n\s]+|[\n\s]+$/g, '');
    if (session.originalValue !== undefined && commitVal === session.originalValue.trim() && !session.committedDuringSession) {
      return;
    }
    session.committedDuringSession = true;
    const inlinePatch: ManualEditPatch =
      typeof session.segmentIndex === 'number'
        ? {
            kind: 'set-text-segment',
            id: session.id,
            segmentIndex: session.segmentIndex,
            value: commitVal,
            meta: session.meta,
          }
        : { kind: 'set-text', id: session.id, value: commitVal, meta: session.meta };
    applyEditPatchesToSource(
      [inlinePatch],
      localeRef.current === 'en' ? `Edit text (${session.id})` : `修改文案 (${session.id})`,
      `${session.projectId}:${session.filePath}`,
      { fromInlineSession: true }
    );
  };

  // Inspect DOM elements + capture real pixel screenshot under DrawOverlay via iframe postMessage
  const handleInspectRegion = useCallback(
    (payload: {
      bounds: NormalizedBounds | null;
      marks: DrawOverlayMark[];
    }): Promise<RegionInspectionResult> => {
      const win = iframeRef.current?.contentWindow;
      if (!win) return Promise.resolve({ elements: [] });
      const requestId = `reg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      return new Promise<RegionInspectionResult>((resolve) => {
        const timeout = setTimeout(() => {
          regionInspectResolversRef.current.delete(requestId);
          resolve({ elements: [] });
        }, 1800);
        regionInspectResolversRef.current.set(requestId, (result) => {
          clearTimeout(timeout);
          resolve(result);
        });
        win.postMessage(
          {
            type: 'HIDESIGN_INSPECT_REGION',
            requestId,
            bounds: payload.bounds,
            marks: payload.marks,
          },
          '*'
        );
      });
    },
    []
  );

  // Stable ManualEditPanel callbacks so React.memo(ManualEditPanel) skips redundant re-renders
  const onQuoteToChatRef = useRef(onQuoteToChat);
  onQuoteToChatRef.current = onQuoteToChat;
  const handlePreviewManualStyles = useCallback(
    (id: string, styles: Partial<ManualEditStyles>) => {
      previewStyleVerRef.current += 1;
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: 'od-edit-preview-style',
          id,
          styles,
          version: previewStyleVerRef.current,
        },
        '*'
      );
    },
    []
  );
  const handlePreviewManualText = useCallback((id: string, value: string) => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'od-edit-preview-text', id, value },
      '*'
    );
  }, []);
  const handlePreviewManualTextSegment = useCallback(
    (id: string, segmentIndex: number, value: string) => {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'od-edit-preview-text-segment', id, segmentIndex, value },
        '*'
      );
    },
    []
  );
  const handlePreviewManualImage = useCallback((id: string, src: string, alt: string) => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'od-edit-preview-image', id, src, alt },
      '*'
    );
  }, []);
  const handlePreviewManualAttributes = useCallback(
    (id: string, attributes: Record<string, string>) => {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'od-edit-preview-attributes', id, attributes },
        '*'
      );
    },
    []
  );
  const handleSelectManualTargetById = useCallback((id: string) => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'od-edit-selected-target', id, emitSelect: true, scrollIntoView: true },
      '*'
    );
  }, []);
  const handleHoverManualTargetById = useCallback((id: string | null) => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'od-edit-hover-target', id },
      '*'
    );
  }, []);
  const handleToggleFlowReorderMode = useCallback(
    (nextEnabled: boolean) => {
      setFlowReorderMode(nextEnabled);
      broadcastToPreviewFrames({ type: 'od-edit-set-flow-reorder', enabled: nextEnabled });
    },
    [broadcastToPreviewFrames]
  );
  const handleOpenBrandAssetsFromEdit = useCallback(() => {
    if (!onOpenBrandAssetsModal) return;
    const curTarget = selectedEditTarget;
    const curSelectedIds = selectedEditIds;
    onOpenBrandAssetsModal({
      activeTargetTag: curTarget?.tagName?.toLowerCase(),
      onApplyAsset: (asset) => {
        if (asset.kind === 'font') {
          const familyExpr = `"${asset.fontFamily || asset.name}", sans-serif`;
          const targetIds =
            curTarget && curSelectedIds.length > 1 && curSelectedIds.includes(curTarget.id)
              ? curSelectedIds
              : curTarget
                ? [curTarget.id]
                : ['__body__'];
          applyEditPatchesToSource(
            targetIds.map((id) => ({
              id,
              kind: 'set-style' as const,
              styles: { fontFamily: familyExpr },
            })),
            localeRef.current === 'en'
              ? `Apply brand font (${asset.fontFamily || asset.name})`
              : `应用品牌字体 (${asset.fontFamily || asset.name})`
          );
        } else if (curTarget && curTarget.tagName.toLowerCase() === 'img') {
          applyEditPatchToSource(
            { id: curTarget.id, kind: 'set-image', src: asset.dataUrl, alt: asset.name },
            localeRef.current === 'en'
              ? `Replace brand image (${asset.name})`
              : `替换品牌图片 (${asset.name})`
          );
        } else {
          const safeAlt = asset.name.replace(/"/g, '&quot;');
          const imgHtml = `<img src="${asset.dataUrl}" alt="${safeAlt}" style="max-width: ${
            asset.kind === 'logo' ? '140px' : '100%'
          }; height: auto; display: block;" />`;
          applyEditPatchToSource(
            {
              id: curTarget ? curTarget.id : '__body__',
              kind: 'insert-html',
              position: !curTarget || curTarget.isLayoutContainer ? 'inside' : 'after',
              html: imgHtml,
            },
            localeRef.current === 'en'
              ? `Insert brand asset (${asset.name})`
              : `插入品牌资产 (${asset.name})`
          );
        }
      },
    });
  }, [
    onOpenBrandAssetsModal,
    selectedEditTarget,
    selectedEditIds,
    applyEditPatchToSource,
    applyEditPatchesToSource,
  ]);
  const handleQuoteManualTarget = useCallback((target: ManualEditTarget) => {
    const snippet = (target.text || target.label).slice(0, 60);
    onQuoteToChatRef.current(
      localeRef.current === 'en'
        ? `[Selected <${target.tagName}> #${target.id}] "${snippet}"`
        : `[选中元素 <${target.tagName}> #${target.id}] "${snippet}"`
    );
  }, []);
  const handleCloseEditMode = useCallback(() => {
    flushPendingManualEdit();
    setEditMode(false);
  }, [flushPendingManualEdit]);

  const hasUnsavedCodeEdits = canWriteProject && showCode && codeDraft !== rawHtml;
  const hasUnsavedCodeEditsRef = useRef(hasUnsavedCodeEdits);
  hasUnsavedCodeEditsRef.current = hasUnsavedCodeEdits;
  useEffect(() => {
    if (!onRegisterCodeLeaveGuard) return;
    onRegisterCodeLeaveGuard({
      hasUnsavedEdits: () => hasUnsavedCodeEditsRef.current,
      promptLeave: (onConfirm) => setPendingCodeLeave({ kind: 'external-nav', onConfirm }),
    });
    return () => {
      onRegisterCodeLeaveGuard(null);
    };
  }, [onRegisterCodeLeaveGuard]);

  const requestSwitchScreenFile = useCallback(
    (targetFilePath: string, query = '', hash = '', opts?: { reload?: boolean }) => {
      if (targetFilePath === activeFilePath && !inspectMetaFile) {
        const prevQuery = navParamsRef.current.query;
        const prevHash = navParamsRef.current.hash;
        navParamsRef.current = { query, hash };
        if (opts?.reload) {
          inPlaceSyncedByFileRef.current.delete(activeFilePath);
          warmSrcDocCacheRef.current.delete(activeFilePath);
          iframeReloadRevByFileRef.current.set(
            activeFilePath,
            (iframeReloadRevByFileRef.current.get(activeFilePath) || 0) + 1
          );
          setNavEnvRev((r) => r + 1);
          return;
        }
        const navPayload = { type: 'HIDESIGN_NAV_PARAMS', query, hash };
        iframeRef.current?.contentWindow?.postMessage(navPayload, '*');
        deckIframeRef.current?.contentWindow?.postMessage(navPayload, '*');
        if (query !== prevQuery || hash !== prevHash) {
          setNavHistoryState((prev) =>
            reconcileScreenNavHistory(prev, project.files, activeFilePath, { query, hash })
          );
        }
        if (query !== prevQuery) {
          setNavEnvRev((r) => r + 1);
        } else if (!deckMode && iframeRef.current?.contentWindow) {
          const cached = warmSrcDocCacheRef.current.get(activeFilePath);
          if (cached) cached.hashFrag = hash;
          const inPl = inPlaceSyncedByFileRef.current.get(activeFilePath);
          if (inPl) inPl.hashFrag = hash;
        }
        return;
      }
      if (hasUnsavedCodeEdits) {
        setPendingCodeLeave({ kind: 'switch-screen', filePath: targetFilePath, query, hash });
        return;
      }
      flushPendingManualEdit();
      navParamsRef.current = { query, hash };
      setInspectMetaFile(null);
      onSelectScreenFile(targetFilePath);
    },
    [
      activeFilePath,
      inspectMetaFile,
      deckMode,
      project.files,
      hasUnsavedCodeEdits,
      flushPendingManualEdit,
      onSelectScreenFile,
    ]
  );

  const requestCloseCodeEditor = useCallback(() => {
    if (hasUnsavedCodeEdits) {
      setPendingCodeLeave({ kind: 'close-code' });
      return;
    }
    setShowCode(false);
  }, [hasUnsavedCodeEdits]);

  const requestChangeStage = useCallback(
    (nextStage: StageMode) => {
      if (nextStage === stage) return;
      if (hasUnsavedCodeEdits) {
        setPendingCodeLeave({ kind: 'switch-stage', stage: nextStage });
        return;
      }
      flushPendingManualEdit();
      onChangeStage(nextStage);
    },
    [stage, hasUnsavedCodeEdits, flushPendingManualEdit, onChangeStage]
  );

  const applyHistoryNavigation = useCallback(
    (direction: 'back' | 'forward') => {
      const nextIdx = direction === 'back' ? navHistoryState.index - 1 : navHistoryState.index + 1;
      if (nextIdx < 0 || nextIdx >= navHistoryState.entries.length) return;
      const entry = navHistoryState.entries[nextIdx];
      if (!entry || !(entry.filePath in project.files)) return;
      const prevQuery = navParamsRef.current.query;
      setNavHistoryState((prev) => ({ ...prev, index: nextIdx }));
      navParamsRef.current = { query: entry.query, hash: entry.hash };
      setInspectMetaFile(null);
      if (entry.filePath === activeFilePath) {
        const navPayload = { type: 'HIDESIGN_NAV_PARAMS', query: entry.query, hash: entry.hash };
        iframeRef.current?.contentWindow?.postMessage(navPayload, '*');
        deckIframeRef.current?.contentWindow?.postMessage(navPayload, '*');
        if (entry.query !== prevQuery) {
          setNavEnvRev((r) => r + 1);
        }
        return;
      }
      navHistoryActionRef.current = true;
      onSelectScreenFile(entry.filePath);
    },
    [navHistoryState, project.files, activeFilePath, onSelectScreenFile]
  );

  const navigateHistory = useCallback(
    (direction: 'back' | 'forward') => {
      const nextIdx = direction === 'back' ? navHistoryState.index - 1 : navHistoryState.index + 1;
      if (nextIdx < 0 || nextIdx >= navHistoryState.entries.length) return;
      if (hasUnsavedCodeEdits) {
        setPendingCodeLeave({ kind: 'history', direction });
        return;
      }
      applyHistoryNavigation(direction);
    },
    [navHistoryState, hasUnsavedCodeEdits, applyHistoryNavigation]
  );

  const executePendingCodeLeave = useCallback(
    (
      pending: NonNullable<typeof pendingCodeLeave>
    ) => {
      if (pending.kind === 'switch-screen') {
        navParamsRef.current = { query: pending.query || '', hash: pending.hash || '' };
        setInspectMetaFile(null);
        onSelectScreenFile(pending.filePath);
      } else if (pending.kind === 'history') {
        applyHistoryNavigation(pending.direction);
      } else if (pending.kind === 'switch-stage') {
        setShowCode(false);
        onChangeStage(pending.stage);
      } else if (pending.kind === 'external-nav') {
        setShowCode(false);
        pending.onConfirm();
      } else {
        setShowCode(false);
      }
    },
    [onSelectScreenFile, applyHistoryNavigation, onChangeStage]
  );

  // Strict source-verified postMessage bridge (single stable listener reading live state via ref)
  const messageHandlerStateRef = useRef({
    canWriteProject,
    projectId: project.id,
    projectFiles: project.files,
    prototypeArchitecture: normalizePrototypeArchitecture(
      project.productGraph.prototypeConfig?.architecture
    ),
    onSelectScreenFile,
    requestSwitchScreenFile,
    navigateHistory,
    broadcastToPreviewFrames,
    setViewState,
    applyEditPatchToSource,
    flushPendingManualEdit,
    handleUndo,
    handleRedo,
    deckMode,
    deckStateMenuOpen,
    flowCanvasMode,
    drawOverlayOpen,
    rawHtml,
    pendingPin,
    activePinId,
    editMode,
    flowReorderMode,
    selectedEditTarget,
    commentMode,
    onSendCollabCursor,
    activeFilePath,
    hasPrototypeFiles,
    showCode,
    inspectMetaFile,
  });
  messageHandlerStateRef.current = {
    canWriteProject,
    projectId: project.id,
    projectFiles: project.files,
    prototypeArchitecture: normalizePrototypeArchitecture(
      project.productGraph.prototypeConfig?.architecture
    ),
    onSelectScreenFile,
    requestSwitchScreenFile,
    navigateHistory,
    broadcastToPreviewFrames,
    setViewState,
    applyEditPatchToSource,
    flushPendingManualEdit,
    handleUndo,
    handleRedo,
    deckMode,
    deckStateMenuOpen,
    flowCanvasMode,
    drawOverlayOpen,
    rawHtml,
    pendingPin,
    activePinId,
    editMode,
    flowReorderMode,
    selectedEditTarget,
    commentMode,
    onSendCollabCursor,
    activeFilePath,
    hasPrototypeFiles,
    showCode,
    inspectMetaFile,
  };

  useEffect(() => {
    const latestTargetsById = new Map<string, ManualEditTarget>();
    const lookupTargetForId = (
      targetFileKey: string,
      id: string | null | undefined,
      currentSelected: ManualEditTarget | null
    ): ManualEditTarget | null => {
      if (!id) return null;
      if (
        currentSelected?.id === id &&
        selectedEditTargetFileKeyRef.current === targetFileKey
      ) {
        return currentSelected;
      }
      return latestTargetsById.get(`${targetFileKey}::${id}`) ?? null;
    };

    const onMessage = (event: MessageEvent) => {
      const isMobileProbeWin =
        Boolean(mobileProbeIframeRef.current?.contentWindow) &&
        event.source === mobileProbeIframeRef.current?.contentWindow;
      const deckWin = deckIframeRef.current?.contentWindow;
      let isKnownWarmWin =
        isMobileProbeWin ||
        event.source === iframeRef.current?.contentWindow ||
        event.source === deckWin;
      if (!isKnownWarmWin) {
        iframeMapRef.current.forEach((el) => {
          if (el.contentWindow === event.source) isKnownWarmWin = true;
        });
      }
      if (!isKnownWarmWin) {
        return;
      }

      const msg = event.data as
        | ManualEditBridgeMessage
        | {
            type: 'HIDESIGN_NAVIGATE';
            targetScreen?: string;
            query?: string;
            hash?: string;
            reload?: boolean;
          }
        | { type: 'HIDESIGN_HISTORY_NAV'; direction?: 'back' | 'forward' }
        | { type: 'HIDESIGN_STORE_SET'; key?: string; value?: unknown }
        | { type: 'HIDESIGN_STORE_CLEAR' }
        | { type: 'HIDESIGN_STATE_RECOVERED'; mode?: PrototypeViewState }
        | {
            type: 'HIDESIGN_STATE_CAPABILITIES';
            filePath?: string;
            nativeStates?: Record<PrototypeViewState, boolean>;
            hasHook?: boolean;
          }
        | { type: 'HIDESIGN_IFRAME_ESCAPE' }
        | { type: 'HIDESIGN_PREVIEW_RUNTIME_ERROR'; filePath?: string; message?: string; line?: number }
        | {
            type: 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY';
            requestId?: string;
            filePath?: string;
            telemetry?: PrototypeFirstFrameTelemetry;
          }
        | ({ type: 'HIDESIGN_COMMENT_TARGET_PICKED' } & PendingPinDraft)
        | {
            type: 'HIDESIGN_ANCHOR_SNAPSHOTS';
            filePath?: string;
            viewport?: { width: number; height: number };
            snapshots?: PreviewCommentSnapshot[];
          }
        | {
            type: 'HIDESIGN_REGION_INSPECTED';
            requestId?: string;
            elements?: InspectedRegionElement[];
            viewportScreenshotBase64?: string;
            screenshotBase64?: string;
          }
        | {
            type: 'HIDESIGN_COLLAB_POINTER' | 'hidesign:collab-cursor';
            active?: boolean;
            xPct?: number;
            yPct?: number;
          }
        | { type: 'HIDESIGN_FONTS_READY'; filePath?: string }
        | null;
      if (!msg || typeof msg !== 'object') return;
      if (isMobileProbeWin && msg.type !== 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY') {
        return;
      }
      const state = messageHandlerStateRef.current;

      if (msg.type === 'HIDESIGN_FONTS_READY') {
        for (const [fp, el] of iframeMapRef.current.entries()) {
          if (el?.contentWindow && event.source === el.contentWindow) {
            const entry = warmSrcDocsRef.current[fp];
            if (entry) {
              markWarmIframeKeyReady(
                `${state.projectId}::${fp}::${popstateEpochRefForReady.current}::${entry.reloadRev}`
              );
            }
            break;
          }
        }
        return;
      }

      if (msg.type === 'HIDESIGN_COLLAB_POINTER' || msg.type === 'hidesign:collab-cursor') {
        if (
          !state.onSendCollabCursor ||
          state.showCode ||
          state.inspectMetaFile ||
          !state.hasPrototypeFiles
        ) {
          return;
        }
        const activeIframeWin =
          iframeRef.current?.contentWindow ||
          iframeMapRef.current.get(state.activeFilePath)?.contentWindow;
        if (!activeIframeWin || event.source !== activeIframeWin) return;
        if (
          msg.active &&
          typeof msg.xPct === 'number' &&
          Number.isFinite(msg.xPct) &&
          typeof msg.yPct === 'number' &&
          Number.isFinite(msg.yPct)
        ) {
          prototypeCursorActiveRef.current = true;
          state.onSendCollabCursor({
            kind: 'prototype',
            screenFilePath: state.activeFilePath,
            xPct: Math.max(0, Math.min(100, msg.xPct)),
            yPct: Math.max(0, Math.min(100, msg.yPct)),
          });
        } else {
          prototypeCursorActiveRef.current = false;
          state.onSendCollabCursor(null);
        }
        return;
      }

      if (msg.type === 'HIDESIGN_STATE_CAPABILITIES' && msg.nativeStates) {
        const fp = msg.filePath || syncStateRef.current.activeFilePath;
        setStateCapsByFile((prev) => ({
          ...prev,
          [fp]: {
            nativeStates: msg.nativeStates!,
            hasHook: Boolean(msg.hasHook),
          },
        }));
        return;
      }

      if (msg.type === 'HIDESIGN_STORE_SET' && msg.key) {
        const nextStore = { ...sharedStoreRef.current };
        if (msg.value === undefined) {
          delete nextStore[msg.key];
        } else {
          nextStore[msg.key] = msg.value;
        }
        sharedStoreRef.current = nextStore;
        sharedStoreRevRef.current += 1;
        const rev = sharedStoreRevRef.current;
        iframeMapRef.current.forEach((el, fp) => {
          if (el.contentWindow === event.source) {
            const cached = warmSrcDocCacheRef.current.get(fp);
            if (cached) cached.storeRev = rev;
            const inPl = inPlaceSyncedByFileRef.current.get(fp);
            if (inPl) inPl.storeRev = rev;
          }
        });
        state.broadcastToPreviewFrames({ type: 'HIDESIGN_STORE_SYNC', store: sharedStoreRef.current });
        return;
      }
      if (msg.type === 'HIDESIGN_STORE_CLEAR') {
        const nextStore: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(sharedStoreRef.current)) {
          if (k.startsWith('__hd_ls__:') || k.startsWith('__hd_ss__:')) {
            nextStore[k] = v;
          }
        }
        sharedStoreRef.current = nextStore;
        sharedStoreRevRef.current += 1;
        const rev = sharedStoreRevRef.current;
        iframeMapRef.current.forEach((el, fp) => {
          if (el.contentWindow === event.source) {
            const cached = warmSrcDocCacheRef.current.get(fp);
            if (cached) cached.storeRev = rev;
            const inPl = inPlaceSyncedByFileRef.current.get(fp);
            if (inPl) inPl.storeRev = rev;
          }
        });
        state.broadcastToPreviewFrames({ type: 'HIDESIGN_STORE_SYNC', store: sharedStoreRef.current });
        return;
      }
      if (msg.type === 'HIDESIGN_HISTORY_NAV' && msg.direction) {
        state.navigateHistory(msg.direction);
        return;
      }

      if (msg.type === 'HIDESIGN_REGION_INSPECTED' && msg.requestId) {
        const resolver = regionInspectResolversRef.current.get(msg.requestId);
        if (resolver) {
          regionInspectResolversRef.current.delete(msg.requestId);
          resolver({
            elements: Array.isArray(msg.elements) ? msg.elements : [],
            viewportScreenshotBase64:
              typeof msg.viewportScreenshotBase64 === 'string' &&
              msg.viewportScreenshotBase64.startsWith('data:image/')
                ? msg.viewportScreenshotBase64
                : undefined,
            screenshotBase64:
              typeof msg.screenshotBase64 === 'string' && msg.screenshotBase64.startsWith('data:image/')
                ? msg.screenshotBase64
                : undefined,
          });
        }
        return;
      }

      if (msg.type === 'HIDESIGN_ANCHOR_SNAPSHOTS' && Array.isArray(msg.snapshots)) {
        if (!needsAnchorTrackingRef.current) return;
        const nextMap = new Map<string, PreviewCommentSnapshot>();
        for (const snap of msg.snapshots) {
          nextMap.set(snap.elementId, snap);
        }
        setAnchorSnapshots(nextMap);
        if (msg.viewport) {
          const vp = msg.viewport;
          setFrameViewport((prev) =>
            prev.width === vp.width && prev.height === vp.height ? prev : vp
          );
        }
        return;
      }

      if (msg.type === 'HIDESIGN_IFRAME_ESCAPE' && hasActiveOrJustExitedHostLockOrFs()) {
        return;
      }
      if (msg.type === 'HIDESIGN_IFRAME_ESCAPE') {
        if (state.deckMode) {
          if (state.deckStateMenuOpen) setDeckStateMenuOpen(false);
          else setDeckMode(false);
        } else if (document.querySelector('[data-hidesign-notifications-popover="true"]')) {
          window.dispatchEvent(new Event('hidesign:dismiss-notifications'));
          return;
        } else if (state.pendingPin) setPendingPin(null);
        else if (state.activePinId) setActivePinId(null);
        else if (state.editMode) {
          state.flushPendingManualEdit();
          if (state.selectedEditTarget) {
            selectedEditTargetFileKeyRef.current = null;
            setSelectedEditTarget(null);
            setSelectedEditIds([]);
            iframeRef.current?.contentWindow?.postMessage(
              { type: 'od-edit-selected-target', id: null },
              '*'
            );
          } else {
            setEditMode(false);
          }
        } else if (state.commentMode) {
          setCommentMode(false);
        }
        return;
      }

      if (msg.type === 'HIDESIGN_PREVIEW_RUNTIME_ERROR' && msg.message) {
        setRuntimeError({
          filePath: msg.filePath || syncStateRef.current.activeFilePath,
          message: msg.line
            ? syncStateRef.current.locale === 'en'
              ? `${msg.message} (line ${msg.line})`
              : `${msg.message} (第 ${msg.line} 行)`
            : msg.message,
        });
        return;
      }

      if (
        msg.type === 'HIDESIGN_PREVIEW_FIRST_FRAME_TELEMETRY' &&
        typeof msg.requestId === 'string' &&
        msg.requestId &&
        msg.telemetry
      ) {
        handleIncomingFirstFrameTelemetryRef.current?.(
          msg.requestId,
          msg.filePath || syncStateRef.current.activeFilePath,
          msg.telemetry
        );
        return;
      }

      if (msg.type === 'HIDESIGN_NAVIGATE' && msg.targetScreen) {
        const normTarget = normalizeScreenFilePath(msg.targetScreen) || msg.targetScreen;
        if (state.projectFiles[normTarget]) {
          state.requestSwitchScreenFile(normTarget, msg.query || '', msg.hash || '', {
            reload: Boolean(msg.reload),
          });
        } else {
          const isEnNow = syncStateRef.current.locale === 'en';
          setEditNotice(
            !state.canWriteProject
              ? isEnNow
                ? `Target page "${normTarget}" has not been created yet`
                : `目标页面「${normTarget}」尚未创建`
              : state.prototypeArchitecture === 'single-spa'
                ? isEnNow
                  ? `Target page "${normTarget}" does not exist (Single-Page mode — convert to in-page state or create the page in Pages & Links)`
                  : `目标页面「${normTarget}」不存在（当前为单页模式，可在左侧「页面与链接」改为页内交互或补建页面）`
                : isEnNow
                  ? `Target page "${normTarget}" has not been created — create it in one click under Pages & Links`
                  : `目标页面「${normTarget}」尚未创建，可在左侧「页面与链接」一键补建`
          );
          setTimeout(() => setEditNotice(null), 3200);
        }
        return;
      }
      if (msg.type === 'HIDESIGN_STATE_RECOVERED' && msg.mode) {
        state.setViewState(normalizePrototypeViewState(msg.mode));
        return;
      }
      if (msg.type === 'HIDESIGN_COMMENT_TARGET_PICKED') {
        setActivePinId(null);
        setPinDraftBody('');
        setPendingPin({
          elementId: msg.elementId,
          elementLabel: msg.elementLabel,
          selector: msg.selector,
          htmlHint: msg.htmlHint,
          xPct: msg.xPct,
          yPct: msg.yPct,
          clickOffset: msg.clickOffset,
          anchorRect: msg.anchorRect,
        });
        return;
      }
      let sourceFilePath = state.activeFilePath;
      for (const [fp, el] of iframeMapRef.current.entries()) {
        if (el?.contentWindow && event.source === el.contentWindow) {
          sourceFilePath = fp;
          break;
        }
      }
      const sourceFileKey = `${state.projectId}:${sourceFilePath}`;
      const activeScreenSelected =
        selectedEditTargetFileKeyRef.current === sourceFileKey ? state.selectedEditTarget : null;

      if (msg.type === 'od-edit-targets' && Array.isArray(msg.targets)) {
        for (const t of msg.targets) {
          if (t && typeof t.id === 'string') {
            latestTargetsById.set(`${sourceFileKey}::${t.id}`, t);
          }
        }
        if (state.flowReorderMode && event.source && 'postMessage' in event.source) {
          try {
            (event.source as Window).postMessage(
              { type: 'od-edit-set-flow-reorder', enabled: true },
              '*'
            );
          } catch {
            // ignore detached frame
          }
        }
        return;
      }

      if (msg.type === 'od-edit-canvas-focus') {
        iframeCanvasFocusedByFileRef.current[sourceFileKey] = Boolean(msg.focused);
        return;
      }
      if (msg.type === 'od-edit-hover' && msg.target) {
        if (typeof msg.target.id === 'string') {
          latestTargetsById.set(`${sourceFileKey}::${msg.target.id}`, msg.target);
        }
        return;
      }
      if (msg.type === 'od-edit-select' && msg.target) {
        if (typeof msg.target.id === 'string') {
          latestTargetsById.set(`${sourceFileKey}::${msg.target.id}`, msg.target);
        }
        iframeCanvasFocusedByFileRef.current[sourceFileKey] =
          isEditTargetCanvasOrHotkeyCapture(msg.target);
        if (sourceFilePath !== state.activeFilePath) return;
        if (state.showCode && typeof msg.target.id === 'string') {
          setCodeFocusOdRequest((prev) => ({
            odId: msg.target.id,
            seq: (prev?.seq || 0) + 1,
          }));
        }
        if (!state.canWriteProject || !state.editMode) return;
        selectedEditTargetFileKeyRef.current = sourceFileKey;
        setSelectedEditTarget(msg.target);
        setSelectedEditIds(
          Array.isArray(msg.selectedIds) && msg.selectedIds.length > 0
            ? msg.selectedIds
            : [msg.target.id]
        );
        return;
      }
      if (msg.type === 'od-edit-background') {
        if (sourceFilePath !== state.activeFilePath) return;
        selectedEditTargetFileKeyRef.current = null;
        setSelectedEditTarget(null);
        setSelectedEditIds([]);
        return;
      }
      if (msg.type === 'od-edit-text-session') {
        if (!state.canWriteProject || !state.editMode) return;
        if (msg.active) {
          if (inlineSaveTimerRef.current) {
            clearTimeout(inlineSaveTimerRef.current);
            inlineSaveTimerRef.current = null;
          }
          const matchedTarget = lookupTargetForId(sourceFileKey, msg.id, activeScreenSelected);
          const origVal =
            matchedTarget
              ? typeof msg.segmentIndex === 'number'
                ? matchedTarget.fields?.textSegments?.find((s) => s.slot === msg.segmentIndex)?.text
                : (matchedTarget.fields?.text ?? matchedTarget.text ?? '')
              : undefined;
          inlineTextSessionRef.current = {
            projectId: state.projectId,
            filePath: sourceFilePath,
            id: msg.id,
            segmentIndex: msg.segmentIndex,
            meta: buildTargetPatchMeta(matchedTarget),
            originalValue: origVal,
            latestValue: origVal,
            hasUnflushedInput: false,
            committedDuringSession: false,
          };
        } else {
          if (inlineSaveTimerRef.current) {
            clearTimeout(inlineSaveTimerRef.current);
            inlineSaveTimerRef.current = null;
          }
          const prevSession = inlineTextSessionRef.current;
          inlineTextSessionRef.current = null;
          if (
            msg.committed === false &&
            prevSession &&
            prevSession.id === msg.id &&
            prevSession.committedDuringSession &&
            typeof prevSession.originalValue === 'string'
          ) {
            const revertPatch: ManualEditPatch =
              typeof prevSession.segmentIndex === 'number'
                ? {
                    kind: 'set-text-segment',
                    id: msg.id,
                    segmentIndex: prevSession.segmentIndex,
                    value: prevSession.originalValue,
                    meta: prevSession.meta,
                  }
                : {
                    kind: 'set-text',
                    id: msg.id,
                    value: prevSession.originalValue,
                    meta: prevSession.meta,
                  };
            state.applyEditPatchToSource(
              revertPatch,
              syncStateRef.current.locale === 'en'
                ? `Revert text (${msg.id})`
                : `还原文案 (${msg.id})`,
              `${prevSession.projectId}:${prevSession.filePath}`
            );
          }
        }
        return;
      }
      if (msg.type === 'od-edit-text-input') {
        if (!state.canWriteProject || !state.editMode) return;
        const curSession = inlineTextSessionRef.current;
        if (!curSession || curSession.id !== msg.id || curSession.segmentIndex !== msg.segmentIndex) {
          const matchedTarget = lookupTargetForId(sourceFileKey, msg.id, activeScreenSelected);
          const origVal =
            matchedTarget
              ? typeof msg.segmentIndex === 'number'
                ? matchedTarget.fields?.textSegments?.find((s) => s.slot === msg.segmentIndex)?.text
                : (matchedTarget.fields?.text ?? matchedTarget.text ?? '')
              : undefined;
          inlineTextSessionRef.current = {
            projectId: state.projectId,
            filePath: sourceFilePath,
            id: msg.id,
            segmentIndex: msg.segmentIndex,
            meta: buildTargetPatchMeta(matchedTarget),
            originalValue: origVal,
            latestValue: msg.value,
            hasUnflushedInput: true,
            committedDuringSession: false,
          };
        } else {
          curSession.latestValue = msg.value;
          curSession.hasUnflushedInput = true;
        }
        setSelectedEditTarget((prev) => {
          if (!prev || prev.id !== msg.id) return prev;
          if (typeof msg.segmentIndex === 'number' && prev.fields?.textSegments) {
            return {
              ...prev,
              fields: {
                ...prev.fields,
                textSegments: prev.fields.textSegments.map((s) =>
                  s.slot === msg.segmentIndex ? { ...s, text: msg.value } : s
                ),
              },
            };
          }
          return {
            ...prev,
            text: msg.value,
            fields: { ...prev.fields, text: msg.value },
          };
        });
        if (inlineSaveTimerRef.current) {
          clearTimeout(inlineSaveTimerRef.current);
        }
        inlineSaveTimerRef.current = setTimeout(() => {
          inlineSaveTimerRef.current = null;
          flushInlineTextDraftRef.current();
        }, 420);
        return;
      }
      if (msg.type === 'od-edit-text-commit') {
        if (!state.canWriteProject) return;
        if (!state.editMode) return;
        if (inlineSaveTimerRef.current) {
          clearTimeout(inlineSaveTimerRef.current);
          inlineSaveTimerRef.current = null;
        }
        const prevSession = inlineTextSessionRef.current;
        if (prevSession && prevSession.id === msg.id) {
          prevSession.hasUnflushedInput = false;
          prevSession.latestValue = msg.value;
        }
        const matchedTarget = lookupTargetForId(sourceFileKey, msg.id, activeScreenSelected);
        const meta = prevSession?.meta ?? buildTargetPatchMeta(matchedTarget);
        const segIdx =
          typeof msg.segmentIndex === 'number' ? msg.segmentIndex : prevSession?.segmentIndex;
        const commitPatch: ManualEditPatch =
          typeof segIdx === 'number'
            ? {
                kind: 'set-text-segment',
                id: msg.id,
                segmentIndex: segIdx,
                value: msg.value,
                meta,
              }
            : { kind: 'set-text', id: msg.id, value: msg.value, meta };
        state.applyEditPatchToSource(
          commitPatch,
          syncStateRef.current.locale === 'en'
            ? `Edit text (${msg.id})`
            : `修改文案 (${msg.id})`,
          prevSession && prevSession.id === msg.id
            ? `${prevSession.projectId}:${prevSession.filePath}`
            : sourceFileKey
        );
        return;
      }
      if (msg.type === 'od-edit-drag-commit') {
        if (!state.canWriteProject) return;
        if (!state.editMode) return;
        const matchedTarget = lookupTargetForId(sourceFileKey, msg.id, activeScreenSelected);
        state.applyEditPatchToSource(
          {
            kind: 'set-style',
            id: msg.id,
            styles: {
              transform: msg.transform,
              ...(msg.display ? { display: msg.display } : {}),
            },
            meta: buildTargetPatchMeta(matchedTarget),
          },
          syncStateRef.current.locale === 'en'
            ? `Adjust position (${msg.id})`
            : `调整位移 (${msg.id})`,
          sourceFileKey
        );
        return;
      }
      const isIframeEditHotkeySuppressed = (targetOverride?: ManualEditTarget | null) => {
        if (sourceFilePath !== state.activeFilePath) return true;
        const effectiveTarget =
          targetOverride !== undefined ? targetOverride : activeScreenSelected;
        const trackedCanvasFocus = iframeCanvasFocusedByFileRef.current[sourceFileKey];
        return shouldSuppressHostPrototypeHistoryHotkey({
          editMode: state.editMode,
          deckMode: state.deckMode,
          flowCanvasMode: state.flowCanvasMode,
          drawOverlayOpen: state.drawOverlayOpen,
          hasOpenModalDialog:
            typeof document !== 'undefined' &&
            Boolean(document.querySelector('[role="dialog"][aria-modal="true"]')),
          hasPointerLockOrFullscreen: hasActiveOrJustExitedHostLockOrFs(),
          activeElementTagName: 'IFRAME',
          isCanvasGameHtml: isFullscreenOrCanvasGamePrototypeHtml(state.rawHtml),
          selectedEditTarget: effectiveTarget,
          iframeCanvasFocused: trackedCanvasFocus === true ? true : false,
        });
      };
      if (msg.type === 'od-edit-history-hotkey') {
        if (!state.canWriteProject || !state.editMode) return;
        if (isIframeEditHotkeySuppressed()) return;
        if (msg.action === 'redo') state.handleRedo();
        else state.handleUndo();
        return;
      }
      if (msg.type === 'od-edit-delete-hotkey') {
        if (!state.canWriteProject || !state.editMode) return;
        const delId = msg.id || activeScreenSelected?.id;
        const matchedTarget = lookupTargetForId(sourceFileKey, delId, activeScreenSelected);
        if (
          isEditTargetCanvasOrHotkeyCapture(matchedTarget) ||
          isIframeEditHotkeySuppressed(matchedTarget)
        ) {
          return;
        }
        if (delId) {
          const tagLabel = matchedTarget ? matchedTarget.tagName : delId;
          state.applyEditPatchToSource(
            { id: delId, kind: 'remove-element', meta: buildTargetPatchMeta(matchedTarget) },
            syncStateRef.current.locale === 'en'
              ? `Remove element <${tagLabel}>`
              : `移除元素 <${tagLabel}>`
          );
        }
        return;
      }
      if (msg.type === 'od-edit-duplicate-hotkey') {
        if (!state.canWriteProject || !state.editMode) return;
        const dupId = msg.id || activeScreenSelected?.id;
        const matchedTarget = lookupTargetForId(sourceFileKey, dupId, activeScreenSelected);
        if (
          isEditTargetCanvasOrHotkeyCapture(matchedTarget) ||
          isIframeEditHotkeySuppressed(matchedTarget)
        ) {
          return;
        }
        if (dupId && !dupId.startsWith('od-dyn:')) {
          const tagLabel = matchedTarget ? matchedTarget.tagName : dupId;
          state.applyEditPatchToSource(
            { id: dupId, kind: 'duplicate-element' },
            syncStateRef.current.locale === 'en'
              ? `Duplicate <${tagLabel}>`
              : `克隆元素 <${tagLabel}>`
          );
        }
        return;
      }
      if (msg.type === 'od-edit-reorder-commit') {
        if (!state.canWriteProject || !state.editMode) return;
        if (msg.id && !msg.id.startsWith('od-dyn:')) {
          state.applyEditPatchToSource(
            {
              id: msg.id,
              kind: 'reorder-sibling',
              direction: msg.direction,
              steps: msg.steps,
            },
            syncStateRef.current.locale === 'en'
              ? `Reorder flow sibling (${msg.id})`
              : `流式同级换序 (${msg.id})`
          );
        }
        return;
      }
      if (msg.type === 'od-edit-drop-insert') {
        if (!state.canWriteProject || !state.editMode) return;
        if (msg.id && msg.html) {
          state.applyEditPatchToSource(
            {
              id: msg.id,
              kind: 'insert-html',
              position: msg.position,
              html: msg.html,
            },
            syncStateRef.current.locale === 'en'
              ? `Drop component${msg.label ? ` (${msg.label})` : ''}`
              : `拖入规范组件${msg.label ? ` (${msg.label})` : ''}`
          );
        }
        return;
      }
      if (msg.type === 'od-edit-drop-resource') {
        if (!state.canWriteProject || !state.editMode) return;
        handleDropResourceRef.current?.(msg);
        return;
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const wireframeTemplates = useMemo(() => {
    const catalogWireframeTemplates = (catalog?.templates || []).filter(
      (t) => t.stage === 'sketch' && !isLegacyMobileFlowSlug(t.id)
    );
    return catalogWireframeTemplates.length > 0
      ? catalogWireframeTemplates
      : WIREFRAME_STYLE_IDS.map((id) => ({
          id,
          name: WIREFRAME_STYLE_SPECS[id].label,
        }));
  }, [catalog?.templates]);
  const designSystems = useMemo(
    () => catalog?.designSystems || [],
    [catalog?.designSystems]
  );
  const ideaDsCategoryFacets = useMemo(
    () => computeDesignSystemCategoryFacets(designSystems, locale),
    [designSystems, locale]
  );
  const groupedDesignSystemsForSelect = useMemo(
    () => groupDesignSystemsForSelect(designSystems, locale),
    [designSystems, locale]
  );
  const activeDsItem =
    findDesignSystemBySlug(project.productGraph.designSystemSlug, designSystems) || null;
  const openComments = useMemo(
    () => project.comments.filter((c) => c.status === 'open'),
    [project.comments]
  );

  // Clear stale floating pin popovers when switching screen files or leaving Prototype stage
  const prevPinNavRef = useRef({ activeFilePath, stage });
  useEffect(() => {
    const prev = prevPinNavRef.current;
    prevPinNavRef.current = { activeFilePath, stage };
    if (prev.activeFilePath === activeFilePath && prev.stage === stage) return;
    setPendingPin(null);
    if (!focusCommentId) {
      setActivePinId(null);
    }
  }, [activeFilePath, stage, focusCommentId]);

  // Auto-open target comment pin when arriving from an in-app @mention notification
  // (Placed AFTER the screen/stage reset effect so fresh mounts & cross-screen jumps never clear activePinId;
  //  waits via ResizeObserver if the right pane is temporarily display:none on <768px mobile so focusCommentId is never swallowed)
  useEffect(() => {
    if (!focusCommentId || stage !== 'prototype') return;
    if (isHydratingSummary && !project.comments.some((c) => c.id === focusCommentId)) {
      return;
    }
    const matched = project.comments.find((c) => c.id === focusCommentId);
    if (!matched) {
      // Clear dangling focusCommentId (e.g. comment was deleted) so pin auto-dismiss never wedges
      onFocusCommentConsumed?.();
      return;
    }
    if (
      matched.filePath &&
      matched.filePath !== activeFilePath &&
      (matched.filePath in project.files || screens.some((s) => s.filePath === matched.filePath))
    ) {
      onSelectScreenFile(matched.filePath);
      return;
    }
    if (isHydratingTargetScreen) {
      return;
    }
    const applyFocus = () => {
      if (editMode) {
        flushPendingManualEdit();
        setEditMode(false);
        selectedEditTargetFileKeyRef.current = null;
        setSelectedEditTarget(null);
        setSelectedEditIds([]);
      }
      setDrawOverlayOpen(false);
      setDeckMode(false);
      setShowCode(false);
      setInspectMetaFile(null);
      setShowPins(true);
      setActivePinId(matched.id);
      requestScrollToCommentAnchor(matched, 'instant');
      onFocusCommentConsumed?.();
    };
    const hostEl = previewWorkspaceRef.current;
    if (hostEl && hostEl.clientWidth === 0 && hostEl.clientHeight === 0) {
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(() => {
        if (hostEl.clientWidth > 0 || hostEl.clientHeight > 0) {
          ro.disconnect();
          applyFocus();
        }
      });
      ro.observe(hostEl);
      return () => ro.disconnect();
    }
    applyFocus();
  }, [
    focusCommentId,
    stage,
    activeFilePath,
    isHydratingSummary,
    isHydratingTargetScreen,
    editMode,
    flushPendingManualEdit,
    project.comments,
    project.files,
    screens,
    onSelectScreenFile,
    onFocusCommentConsumed,
    requestScrollToCommentAnchor,
  ]);

  const frameWidthClass =
    viewport === 'mobile'
      ? 'max-w-[390px]'
      : viewport === 'tablet'
        ? 'max-w-[768px]'
        : 'max-w-full';
  const isDeviceFramedView = !showCode && !inspectMetaFile && !flowCanvasMode && hasPrototypeFiles;
  const wasDeviceFramedViewRef = useRef(isDeviceFramedView);
  const allowFrameWidthTransition = isDeviceFramedView && wasDeviceFramedViewRef.current;
  useIsomorphicWorkspaceLayoutEffect(() => {
    wasDeviceFramedViewRef.current = isDeviceFramedView;
  }, [isDeviceFramedView]);
  const effectiveFrameWidthClass = isDeviceFramedView ? frameWidthClass : 'max-w-full';
  const naturalFlowDevice = useMemo(
    () => (flowCanvasMode ? detectPrototypeNaturalViewport(project).device : 'desktop'),
    [flowCanvasMode, project]
  );
  const flowViewportPreset: 'auto' | 'desktop' | 'tablet' | 'mobile' = explicitViewportSelected
    ? viewport
    : 'auto';
  const flowInitialStore = useMemo(
    () =>
      flowCanvasMode || keepWarmFlowCanvasMounted ? { ...sharedStoreRef.current } : undefined,
    [flowCanvasMode, keepWarmFlowCanvasMounted, project.id, navEnvRev]
  );
  useEffect(() => {
    if (
      stage !== 'prototype' ||
      !hasPrototypeFiles ||
      flowCanvasMode ||
      agentBusy ||
      tokensPending ||
      screens.length < 1
    ) {
      return;
    }
    return schedulePrototypeFlowCanvasPrewarm({
      project,
      tokensCss: rawTokensCssProp,
      brandFontCss,
      brandAssets,
      resourceInlineMap,
      tweaks,
      themePolarity,
      viewState,
      viewportPreset: flowViewportPreset,
      initialStore: sharedStoreRef.current,
      locale: isEn ? 'en' : 'zh',
    });
  }, [
    stage,
    hasPrototypeFiles,
    flowCanvasMode,
    agentBusy,
    tokensPending,
    screens.length,
    project,
    rawTokensCssProp,
    brandFontCss,
    brandAssets,
    resourceInlineMap,
    tweaks,
    themePolarity,
    viewState,
    flowViewportPreset,
    isEn,
  ]);
  const hasAnySideDrawerOpen = showFiles || (canWriteProject && (showTweaks || editMode));
  const drawerLayoutKey = `${stage}:${showFiles ? 1 : 0}:${showTweaks ? 1 : 0}:${editMode ? 1 : 0}:${selectedEditTarget ? 1 : 0}:${showCode ? 1 : 0}:${inspectMetaFile ? 1 : 0}`;
  const overlayDrawerInsets = useOverlayDrawerInsets(
    previewWorkspaceRef,
    previewStageRef,
    stage === 'prototype' && hasAnySideDrawerOpen,
    drawerLayoutKey
  );
  const needsStageFrameMetrics =
    stage === 'prototype' &&
    isDeviceFramedView &&
    (viewport !== 'desktop' ||
      Boolean(pendingPin) ||
      (showPins && !drawOverlayOpen && !editMode && screenComments.length > 0));
  const prototypeLayoutKey = `${stage}:${viewport}:${drawOverlayOpen ? 1 : 0}:${showFiles ? 1 : 0}:${showTweaks ? 1 : 0}:${editMode ? 1 : 0}:${isDeviceFramedView ? 1 : 0}:${overlayDrawerInsets.left}:${overlayDrawerInsets.right}`;
  const prototypeStageMetrics = useStageFrameMetrics(
    previewStageRef,
    previewFrameRef,
    needsStageFrameMetrics,
    prototypeLayoutKey
  );
  const framedHorizontalClearance =
    isDeviceFramedView && viewport !== 'desktop' && prototypeStageMetrics.measured
      ? computeFramedStageHorizontalClearance(
          prototypeStageMetrics.stageSize.width,
          viewport === 'mobile' ? 390 : 768,
          overlayDrawerInsets
        )
      : { paddingLeft: 0, paddingRight: 0 };

  const resolvedScreenPins = useMemo(() => {
    if (stage !== 'prototype' || (!showPins && !activePinId) || screenComments.length === 0) {
      return [];
    }
    return screenComments.map((cmt: ProjectCommentRecord, index: number) => {
      const resolved = resolveCommentAnchor(
        {
          id: cmt.id,
          filePath: cmt.filePath,
          elementId: cmt.elementId,
          selector: cmt.selector || '',
          label: cmt.elementLabel,
          text: cmt.body,
          htmlHint: cmt.htmlHint,
          position: cmt.anchorRect || { x: 0, y: 0, width: 0, height: 0 },
          lastGoodPosition: cmt.anchorRect,
          anchoredVersion: cmt.anchoredVersion,
        },
        anchorSnapshots,
        project.versions.length
      );

      const frameW = Math.max(1, prototypeStageMetrics.frameOffset.width);
      const frameH = Math.max(1, prototypeStageMetrics.frameOffset.height);
      const effectiveFrameW = prototypeStageMetrics.measured ? frameW : frameViewport.width;
      const effectiveFrameH = prototypeStageMetrics.measured ? frameH : frameViewport.height;
      const fallbackXPct = typeof cmt.xPct === 'number' ? cmt.xPct : 82 - (index % 3) * 14;
      const fallbackYPct = typeof cmt.yPct === 'number' ? cmt.yPct : 14 + index * 10;
      let pinX = (fallbackXPct / 100) * frameW;
      let pinY = (fallbackYPct / 100) * frameH;
      let leftStyle = `${fallbackXPct}%`;
      let topStyle = `${fallbackYPct}%`;
      let offscreen = false;

      if (resolved.snapshot && resolved.state !== 'lost') {
        const pos = resolved.snapshot.position;
        const px = pos.x + Math.min(pos.width * 0.96, pos.width);
        const py = pos.y + Math.min(10, Math.max(4, pos.height * 0.25));
        offscreen = py < -12 || py > effectiveFrameH + 12;
        const maxX = Math.max(16, effectiveFrameW - 16);
        const maxY = Math.max(16, effectiveFrameH - 16);
        const clampedX = Math.max(16, Math.min(maxX, px));
        const clampedY = Math.max(16, Math.min(maxY, py));
        pinX = clampedX;
        pinY = clampedY;
        leftStyle = `${clampedX}px`;
        topStyle = `${clampedY}px`;
      }

      return { cmt, index, resolved, pinX, pinY, leftStyle, topStyle, offscreen };
    });
  }, [
    stage,
    showPins,
    activePinId,
    screenComments,
    anchorSnapshots,
    project.versions.length,
    prototypeStageMetrics.measured,
    prototypeStageMetrics.frameOffset.width,
    prototypeStageMetrics.frameOffset.height,
    frameViewport.width,
    frameViewport.height,
  ]);
  const activePinEntry = activePinId
    ? resolvedScreenPins.find((entry) => entry.cmt.id === activePinId) || null
    : null;
  const resolvedPendingPin = pendingPin
    ? computePendingPinAnchor({
        xPct: pendingPin.xPct,
        yPct: pendingPin.yPct,
        anchorRect: pendingPin.anchorRect,
        clickOffset: pendingPin.clickOffset,
        liveRect: anchorSnapshots.get(pendingPin.elementId)?.position ?? null,
        frameSize: {
          width: prototypeStageMetrics.measured
            ? prototypeStageMetrics.frameOffset.width
            : frameViewport.width,
          height: prototypeStageMetrics.measured
            ? prototypeStageMetrics.frameOffset.height
            : frameViewport.height,
        },
      })
    : null;

  const handleSubmitNewScreen = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWriteProject || agentBusy) return;
    const title = newScreenTitle.trim();
    if (!title) return;
    const rawCustom = newScreenFilePathDraft.trim();
    const customParsed = rawCustom ? normalizeScreenFilePath(rawCustom) : null;
    let filePath = customParsed || generateSafeScreenFilePath(title, project.files);
    if (project.files[filePath]) {
      const base = filePath.replace(/\.html$/i, '');
      let suffix = 2;
      while (project.files[`${base}-${suffix}.html`]) {
        suffix += 1;
      }
      filePath = `${base}-${suffix}.html`;
    }
    onAddScreenFile(title, filePath, { generateWithAi: newScreenGenerateAi });
    setNewScreenTitle('');
    setNewScreenFilePathDraft('');
    setNewScreenFilePathEdited(false);
    setAddingScreen(false);
  };

  const handleConfirmPinComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingPin || !pinDraftBody.trim()) return;
    await onCreateCanvasComment({
      filePath: activeFilePath,
      elementId: pendingPin.elementId,
      elementLabel: pendingPin.elementLabel,
      selector: pendingPin.selector,
      htmlHint: pendingPin.htmlHint,
      xPct: pendingPin.xPct,
      yPct: pendingPin.yPct,
      anchorRect: pendingPin.anchorRect,
      body: pinDraftBody.trim(),
      ...(pinMentionedUserIds.length > 0 ? { mentionedUserIds: pinMentionedUserIds } : {}),
    });
    setPendingPin(null);
    setPinDraftBody('');
    setPinMentionedUserIds([]);
    setShowPins(true);
  };

  const sketchStencilSig = useMemo(
    () =>
      workspaceResources
        .filter(
          (r) =>
            r.kind === 'stencil' &&
            !r.deprecated &&
            (!r.projectId || r.projectId === project.id)
        )
        .map((r) => `${r.id}:${r.sha256}`)
        .join('|'),
    [workspaceResources, project.id]
  );
  const sketchStencilResources = useMemo(
    () =>
      workspaceResources.filter(
        (r) =>
          r.kind === 'stencil' &&
          !r.deprecated &&
          (!r.projectId || r.projectId === project.id)
      ),
    // Keyed strictly on `sketchStencilSig` so `SketchCanvasHost` React.memo never churns during 120Hz strokes!
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sketchStencilSig]
  );

  const workspaceFontsForProject = useMemo(
    () =>
      workspaceResources.filter(
        (r) =>
          r.kind === 'font' &&
          !r.deprecated &&
          (!r.projectId || r.projectId === project.id)
      ),
    [workspaceResources, project.id]
  );

  const outdatedProjectResources = useMemo(
    () =>
      stage === 'prototype' && hasPrototypeFiles
        ? detectOutdatedProjectResources(project, workspaceResources)
        : [],
    [stage, hasPrototypeFiles, project, workspaceResources]
  );

  useEffect(() => {
    const onGlobalShortcut = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'l') {
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        toggleResourceDrawer();
      }
    };
    window.addEventListener('keydown', onGlobalShortcut);
    return () => window.removeEventListener('keydown', onGlobalShortcut);
  }, [toggleResourceDrawer]);

  const fetchResourceTextContent = useCallback(
    async (res: WorkspaceResourceRecord): Promise<string> => {
      if (res.inlinePreviewText) return res.inlinePreviewText;
      const resp = await fetch(`/api/resources/${encodeURIComponent(res.id)}?content=1`);
      if (!resp.ok) throw new Error('读取资源内容失败');
      const json = (await resp.json()) as { textContent?: string };
      return typeof json.textContent === 'string' ? json.textContent : '';
    },
    []
  );

  const handleInsertStencilResource = useCallback(
    async (res: WorkspaceResourceRecord) => {
      if (!canWriteProject || res.kind !== 'stencil') return;
      try {
        const libJson = await fetchResourceTextContent(res);
        const curScene = sketchExporterRef.current?.getLatestScene() || sketchScene;
        const cloned = cloneAndPlaceStencilElements(
          libJson,
          (curScene.elements || []) as Array<Record<string, unknown>>
        );
        if (cloned.length === 0) {
          onNotify?.('该模具内未发现可插入的图形元素');
          return;
        }
        const applied = sketchExporterRef.current?.applyRemoteSketchOps({
          elements: cloned,
        });
        const nextScene: ExcalidrawSketchScene = applied || {
          ...curScene,
          elements: [...(curScene.elements || []), ...cloned] as ExcalidrawSketchScene['elements'],
        };
        onSketchSceneChange(nextScene);
        await onSaveSketch(nextScene, { auto: true });
        onNotify?.(isEn ? `Inserted stencil "${res.name}"` : `已插入线框模具「${res.name}」`);
      } catch (err) {
        onNotify?.(err instanceof Error ? err.message : '插入线框模具失败');
      }
    },
    [canWriteProject, fetchResourceTextContent, sketchScene, onSketchSceneChange, onSaveSketch, onNotify, isEn]
  );

  const handleSaveSelectedSketchAsStencil = useCallback(async () => {
    if (!canWriteProject || !onCreateResource || selectedSketchElementIds.length === 0 || savingStencil) {
      return;
    }
    setSavingStencil(true);
    try {
      const curScene = sketchExporterRef.current?.getLatestScene() || sketchScene;
      const stencilName = isEn
        ? `${project.name} Stencil (${selectedSketchElementIds.length})`
        : `${project.name} 线框模具 (${selectedSketchElementIds.length})`;
      const libJson = buildExcalidrawLibFromSelectedElements(
        (curScene.elements || []) as Array<Record<string, unknown>>,
        selectedSketchElementIds,
        stencilName
      );
      if (!libJson) {
        onNotify?.('未读取到选中的草图元素');
        return;
      }
      await onCreateResource({
        projectId: effectiveCanWriteDs ? null : project.id,
        kind: 'stencil',
        name: stencilName,
        textContent: libJson,
      });
      onNotify?.(
        effectiveCanWriteDs
          ? isEn
            ? 'Saved selected wireframe elements to Workspace Stencils'
            : '已将选中线框元素存入空间模具库'
          : isEn
            ? 'Saved selected wireframe elements to Project Temporary Stencils'
            : '已将选中线框元素存入项目临时模具'
      );
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '保存草图模具失败');
    } finally {
      setSavingStencil(false);
    }
  }, [
    canWriteProject,
    onCreateResource,
    selectedSketchElementIds,
    savingStencil,
    sketchScene,
    isEn,
    project.name,
    project.id,
    effectiveCanWriteDs,
    onNotify,
  ]);

  const buildInsertedMarkupForResource = useCallback(
    async (
      res: WorkspaceResourceRecord,
      overrideUri?: string
    ): Promise<string> => {
      const uri = overrideUri || res.uri;
      const safeName = res.name.replace(/"/g, '&quot;');
      if (res.kind === 'component' || res.kind === 'template') {
        const html = await fetchResourceTextContent(res);
        return res.kind === 'component'
          ? expandComponentResourceForCanvas(res, html)
          : html;
      }
      if (res.kind === 'vector' || res.kind === 'image' || res.kind === 'icon-pack') {
        return `<img src="${uri}" alt="${safeName}" style="max-width:160px;height:auto;display:inline-block" />`;
      }
      if (res.kind === 'spritesheet') {
        const sm = res.metaJson.kind === 'spritesheet' ? res.metaJson : null;
        return `<div data-hd-sprite="${uri}" style="width:${sm?.frameWidth || 48}px;height:${sm?.frameHeight || 48}px;display:inline-block"></div>`;
      }
      if (res.kind === 'motion') {
        return `<div data-hd-motion="${uri}" style="width:160px;height:160px;display:inline-block"></div>`;
      }
      if (res.kind === 'audio') {
        return `<audio controls src="${uri}"></audio>`;
      }
      if (res.kind === 'video-loop') {
        return `<video src="${uri}" autoplay loop muted playsinline style="max-width:100%;border-radius:var(--radius-md,8px)"></video>`;
      }
      return '';
    },
    [fetchResourceTextContent]
  );

  const buildSvgInPlaceReplacementImg = useCallback(
    (
      uri: string,
      altText: string,
      box?: { width?: number; height?: number; className?: string; style?: string }
    ): string => {
      const safeAlt = String(altText || '').replace(/"/g, '&quot;');
      const safeClass = box?.className
        ? ` class="${box.className.replace(/"/g, '&quot;')}"`
        : '';
      const styleParts: string[] = [];
      if (box?.style?.trim()) {
        styleParts.push(box.style.trim().replace(/;+\s*$/, ''));
      }
      const w = Number(box?.width) || 0;
      const h = Number(box?.height) || 0;
      const rawStyleLower = (box?.style || '').toLowerCase();
      if (w > 0 && !/\bwidth\s*:/.test(rawStyleLower)) {
        styleParts.push(`width:${Math.round(w)}px`);
      }
      if (h > 0 && !/\bheight\s*:/.test(rawStyleLower)) {
        styleParts.push(`height:${Math.round(h)}px`);
      }
      if (!/\bobject-fit\s*:/.test(rawStyleLower)) {
        styleParts.push('object-fit:contain');
      }
      if (!/\bdisplay\s*:/.test(rawStyleLower)) {
        styleParts.push('display:inline-block');
      }
      const styleAttr =
        styleParts.length > 0
          ? ` style="${styleParts.join(';').replace(/"/g, '&quot;')}"`
          : '';
      return `<img src="${uri.replace(/"/g, '&quot;')}" alt="${safeAlt}"${safeClass}${styleAttr} />`;
    },
    []
  );

  const handleApplyResourceToPrototype = useCallback(
    (
      res: WorkspaceResourceRecord,
      opts?: { fontRole?: 'display' | 'body'; iconUri?: string }
    ) => {
      if (!canWriteProject) return;
      if (agentBusy) {
        onNotify?.(
          isEn
            ? 'Wait for AI streaming generation to finish before modifying canvas assets'
            : '请等待当前 AI 生成完成后再替换或插入画布资源'
        );
        return;
      }
      if (res.kind === 'font') {
        const fam = res.metaJson.kind === 'font' ? res.metaJson.fontFamily : res.name;
        const role = opts?.fontRole || 'body';
        onUpdateTweaks(
          role === 'display'
            ? { customFontDisplayUri: res.uri, customFontDisplay: fam }
            : { customFontBodyUri: res.uri, customFontBody: fam },
          project.id
        );
        onNotify?.(
          isEn
            ? `Applied "${fam}" as ${role === 'display' ? 'Display' : 'Body'} font`
            : `已将「${fam}」设为项目${role === 'display' ? '标题' : '正文'}字体`
        );
        return;
      }

      const targetUri = opts?.iconUri || res.uri;
      const selTag = selectedEditTarget?.tagName.toLowerCase();
      if (
        selectedEditTarget &&
        selTag === 'img' &&
        (res.kind === 'vector' || res.kind === 'image' || Boolean(opts?.iconUri))
      ) {
        applyEditPatchToSource(
          {
            id: selectedEditTarget.id,
            kind: 'set-image',
            src: targetUri,
            alt: selectedEditTarget.fields?.alt || res.name,
            meta: buildTargetPatchMeta(selectedEditTarget),
          },
          isEn ? `Replace image with ${res.name}` : `替换为资源「${res.name}」`
        );
        onNotify?.(isEn ? `Replaced image with ${targetUri}` : `已替换图片为 ${targetUri}`);
        return;
      }
      if (
        selectedEditTarget &&
        selTag === 'svg' &&
        (res.kind === 'vector' || res.kind === 'image' || Boolean(opts?.iconUri))
      ) {
        const classM = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(
          selectedEditTarget.outerHtml || ''
        );
        const styleM = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(
          selectedEditTarget.outerHtml || ''
        );
        const replacementImg = buildSvgInPlaceReplacementImg(targetUri, res.name, {
          width: selectedEditTarget.rect?.width,
          height: selectedEditTarget.rect?.height,
          className: classM?.[1] ?? classM?.[2] ?? '',
          style: styleM?.[1] ?? styleM?.[2] ?? '',
        });
        applyEditPatchToSource(
          {
            id: selectedEditTarget.id,
            kind: 'set-outer-html',
            html: replacementImg,
            meta: buildTargetPatchMeta(selectedEditTarget),
          },
          isEn ? `Replace SVG with ${res.name}` : `原地替换矢量为「${res.name}」`
        );
        onNotify?.(isEn ? `Replaced SVG with ${targetUri}` : `已原地替换矢量为 ${targetUri}`);
        return;
      }

      void buildInsertedMarkupForResource(res, targetUri)
        .then((markup) => {
          if (!markup) return;
          const destId = selectedEditTarget ? selectedEditTarget.id : '__body__';
          const destPos =
            !selectedEditTarget || selectedEditTarget.isLayoutContainer ? 'inside' : 'after';
          applyEditPatchToSource(
            {
              id: destId,
              kind: 'insert-html',
              position: destPos,
              html: markup,
            },
            res.kind === 'component'
              ? isEn
                ? `Expand component (${res.name})`
                : `展开插入组件 (${res.name})`
              : isEn
                ? `Insert resource (${res.name})`
                : `插入设计资源 (${res.name})`
          );
          onNotify?.(
            res.kind === 'component'
              ? isEn
                ? `Expanded component "${res.name}" onto canvas`
                : `已将组件「${res.name}」展开插入画布，可直接选中编辑内部文案与样式`
              : isEn
                ? `Inserted "${res.name}"`
                : `已插入「${res.name}」`
          );
        })
        .catch((err) => {
          onNotify?.(err instanceof Error ? err.message : '插入设计资源失败');
        });
    },
    [
      canWriteProject,
      agentBusy,
      onUpdateTweaks,
      project.id,
      onNotify,
      isEn,
      selectedEditTarget,
      applyEditPatchToSource,
      applyEditPatchesToSource,
      buildSvgInPlaceReplacementImg,
      buildInsertedMarkupForResource,
    ]
  );

  handleDropResourceRef.current = (msg: ManualEditDropResourceMessage) => {
    if (agentBusy) {
      onNotify?.(
        isEn
          ? 'Wait for AI streaming generation to finish before dropping canvas assets'
          : '请等待当前 AI 生成完成后再拖入画布资源'
      );
      return;
    }
    const dropped = msg.resource;
    const matchedRes = workspaceResources.find((r) => r.id === dropped.id || r.uri === dropped.uri);
    if (dropped.kind === 'font') {
      const fam =
        dropped.fontFamily ||
        (matchedRes?.metaJson.kind === 'font' ? matchedRes.metaJson.fontFamily : dropped.name);
      if (msg.id && msg.id !== '__body__') {
        setPendingDroppedFont({
          targetId: msg.id,
          uri: dropped.uri,
          fontFamily: fam,
          name: dropped.name,
        });
      } else {
        onUpdateTweaks(
          { customFontBodyUri: dropped.uri, customFontBody: fam },
          project.id
        );
        onNotify?.(isEn ? `Set Body font to "${fam}"` : `已将项目正文字体设为「${fam}」`);
      }
      return;
    }

    if (
      msg.tagName === 'img' &&
      msg.id &&
      msg.id !== '__body__' &&
      (dropped.kind === 'vector' || dropped.kind === 'image' || dropped.kind === 'icon')
    ) {
      applyEditPatchToSource(
        {
          id: msg.id,
          kind: 'set-image',
          src: dropped.uri,
          alt: dropped.name,
        },
        isEn ? `Drop replace image (${dropped.name})` : `拖入替换图片 (${dropped.name})`
      );
      onNotify?.(isEn ? `Replaced image with ${dropped.uri}` : `已原地替换为 ${dropped.uri}`);
      return;
    }

    if (
      msg.tagName === 'svg' &&
      msg.id &&
      msg.id !== '__body__' &&
      (dropped.kind === 'vector' || dropped.kind === 'image' || dropped.kind === 'icon')
    ) {
      const replacementImg = buildSvgInPlaceReplacementImg(
        dropped.uri,
        dropped.name,
        msg.targetBox
      );
      applyEditPatchToSource(
        {
          id: msg.id,
          kind: 'set-outer-html',
          html: replacementImg,
        },
        isEn ? `Drop replace SVG (${dropped.name})` : `拖入原地替换矢量 (${dropped.name})`
      );
      onNotify?.(isEn ? `Replaced SVG with ${dropped.uri}` : `已原地替换矢量为 ${dropped.uri}`);
      return;
    }

    if (matchedRes) {
      void buildInsertedMarkupForResource(
        matchedRes,
        dropped.kind === 'icon' ? dropped.uri : undefined
      ).then((markup) => {
        if (!markup) return;
        applyEditPatchToSource(
          {
            id: msg.id || '__body__',
            kind: 'insert-html',
            position: msg.position || 'inside',
            html: markup,
          },
          isEn ? `Drop resource (${dropped.name})` : `拖入设计资源 (${dropped.name})`
        );
      });
    } else if (dropped.kind === 'icon' || dropped.kind === 'vector' || dropped.kind === 'image') {
      applyEditPatchToSource(
        {
          id: msg.id || '__body__',
          kind: 'insert-html',
          position: msg.position || 'inside',
          html: `<img src="${dropped.uri}" alt="${dropped.name.replace(/"/g, '&quot;')}" style="max-width:160px;height:auto;display:inline-block" />`,
        },
        isEn ? `Drop resource (${dropped.name})` : `拖入设计资源 (${dropped.name})`
      );
    }
  };

  return (
    <KitLocaleProvider locale={locale}>
    {localizeNode(
    <section className="relative flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-[#fcfbf9]">
      {/* Flush 40px Studio Stage Header */}
      <div
        data-hidesign-top-region="stage-header"
        className="relative flex h-[40px] w-full shrink-0 items-center justify-between gap-1.5 border-b border-black/[0.06] bg-white px-2.5 sm:px-3"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
          {chatCollapsed && (
            <button
              onClick={onExpandChat}
              className="hidden h-6 w-6 shrink-0 place-items-center rounded-[5px] text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715] md:grid"
              title="展开对话栏"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
          )}

          <div className="no-scrollbar -m-1 flex min-w-0 items-center gap-0.5 overflow-x-auto p-1 sm:gap-1">
            {(['idea', 'sketch', 'prototype'] as const).map((tabId, idx) => {
              const meta = STAGE_META[tabId];
              const active = stage === tabId;
              const status = workflow.stageStatus[tabId];
              const isRunningInBackground = agentBusy && agentStage === tabId && !active;

              const shortTitleLabel = t(meta.shortTitle);
              const statusTip = isRunningInBackground
                ? isEn
                  ? `Updating "${shortTitleLabel}" in background · Click to view`
                  : `正在后台更新「${meta.shortTitle}」· 点击切回查看`
                : status === 'stale'
                  ? tabId === 'sketch'
                    ? isEn
                      ? `"${shortTitleLabel}" has content, but upstream Brief changed (${workflow.sketchIdeaChanges
                          .map((c) => t(c))
                          .join(', ')}) · Click to inspect (never overwritten automatically)`
                      : `「${meta.shortTitle}」已有内容，但上游「想法」已修改（${workflow.sketchIdeaChanges.join('、')}）· 点击查看（不会自动覆盖）`
                    : isEn
                      ? `"${shortTitleLabel}" has content, but upstream stage changed · Click to inspect (never overwritten automatically)`
                      : `「${meta.shortTitle}」已有内容，但上游已有新修改 · 点击查看（不会自动覆盖）`
                  : status === 'synced'
                    ? isEn
                      ? `Switch to "${shortTitleLabel}" (${
                          tabId === 'sketch'
                            ? `${workflow.sketchElementCount} ${workflow.sketchElementCount === 1 ? 'element' : 'elements'}`
                            : tabId === 'prototype'
                              ? `${workflow.prototypeScreenCount} ${workflow.prototypeScreenCount === 1 ? 'page' : 'pages'}`
                              : 'spec ready'
                        } · view switch only)`
                      : `切换到「${meta.shortTitle}」（${
                          tabId === 'sketch'
                            ? `${workflow.sketchElementCount} 元素`
                            : tabId === 'prototype'
                              ? `${workflow.prototypeScreenCount} 页`
                              : '已梳理方案'
                        } · 仅切换视图）`
                    : isEn
                      ? `View "${shortTitleLabel}" (${t(meta.scopeSummary)} · view switch only)`
                      : `查看「${meta.shortTitle}」（${meta.scopeSummary} · 仅切换视图）`;

              return (
                <React.Fragment key={tabId}>
                  {idx > 0 && (
                    <span
                      className={`text-[10px] text-[#c7c6c0] ${
                        chatCollapsed ? 'hidden sm:inline' : 'hidden lg:inline'
                      }`}
                    >
                      /
                    </span>
                  )}
                  <button
                    type="button"
                    data-hidesign-stage-tab={tabId}
                    onClick={() => requestChangeStage(tabId)}
                    title={statusTip}
                    className={`relative inline-flex h-[40px] shrink-0 items-center gap-1 whitespace-nowrap px-2 text-[12.5px] transition sm:px-2.5 ${
                      active
                        ? 'font-medium text-[#141413]'
                        : 'text-[#8e8d87] hover:text-[#141413]'
                    }`}
                  >
                    <span
                      className={`font-mono text-[10px] ${
                        active ? 'text-[#141413]' : 'text-[#a2a19b]'
                      }`}
                    >
                      {meta.step}
                    </span>
                    <span>{meta.label}</span>
                    {isRunningInBackground ? (
                      <Loader2 className="h-3 w-3 animate-spin text-[#575652]" />
                    ) : status === 'stale' ? (
                      <>
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                        <span
                          className={`rounded bg-amber-100 px-1 py-px text-[9.5px] font-medium text-amber-800 ${
                            chatCollapsed ? 'hidden md:inline' : 'hidden xl:inline'
                          }`}
                        >
                          待同步
                        </span>
                      </>
                    ) : status === 'synced' ? (
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          active ? 'bg-[#15803d]' : 'bg-[#bdbcb6]'
                        }`}
                      />
                    ) : null}
                    {active && (
                      <span className="absolute inset-x-1.5 bottom-0 h-[2px] rounded-full bg-[#141413]" />
                    )}
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        </div>

        {/* Quiet Right Actions */}
        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
          {/* Real-Time Online Collaborators Presence Stack */}
          {collabPeers.length > 0 && (
            <div ref={presenceMenuRef} className="relative mr-0.5">
              <button
                type="button"
                data-hidesign-collab-presence="true"
                data-collab-transport={collabTransport}
                data-collab-peer-count={collabPeers.length}
                onClick={() => setPresenceMenuOpen((v) => !v)}
                className="inline-flex h-7 items-center gap-1.5 rounded-[6px] border border-black/[0.08] bg-[#faf9f6] px-1.5 text-[11px] text-[#3d3c37] transition hover:border-black/[0.2]"
                title={`当前有 ${collabPeers.length} 位协作者同时在线（${collabTransport === 'ws' ? 'WebSocket 实时同步' : '实时同步'}）`}
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#15803d]" />
                <span className="flex -space-x-1.5">
                  {collabPeers.slice(0, 3).map((peer) => {
                    const peerDisplayName = formatCollaboratorDisplayName(peer.userName, locale);
                    const peerInitial = (peerDisplayName || '?').trim().slice(0, 1).toUpperCase();
                    return (
                      <span
                        key={peer.clientId}
                        style={{
                          backgroundColor: peer.color.stroke,
                        }}
                        className="grid h-4.5 w-4.5 place-items-center rounded-full border border-white text-[9.5px] font-medium text-white"
                        data-i18n-raw="true"
                        title={`${peerDisplayName} · ${t(STAGE_META[peer.stage]?.shortTitle || peer.stage)}`}
                      >
                        {peer.avatarUrl ? (
                          <img
                            src={peer.avatarUrl}
                            alt={peerDisplayName}
                            className="h-full w-full rounded-full object-cover"
                          />
                        ) : (
                          peerInitial
                        )}
                      </span>
                    );
                  })}
                </span>
                <span className="hidden font-mono text-[10.5px] text-[#57554e] lg:inline">
                  +{collabPeers.length}
                </span>
              </button>

              {presenceMenuOpen && (
                <div
                  data-hidesign-collab-popover="true"
                  className="od-safe-presence-popover fixed top-[84px] right-3 z-50 w-60 max-w-[calc(100vw-24px)] rounded-[10px] border border-black/[0.12] bg-white p-2 text-[11.5px] shadow-[0_12px_32px_rgba(20,20,19,0.16)] sm:absolute sm:top-full sm:right-0 sm:mt-1.5"
                >
                  <div className="flex items-center justify-between border-b border-black/[0.06] px-1.5 pb-1.5">
                    <span className="font-medium text-[#181715]">
                      在线协作者 ({collabPeers.length})
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono text-[10px] text-[#15803d]">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#15803d]" />
                      {collabTransport === 'ws' ? 'WS 实时' : 'SSE 实时'}
                    </span>
                  </div>
                  <div className="mt-1.5 max-h-52 space-y-1 overflow-y-auto p-1">
                    {collabPeers.map((peer) => {
                      const peerDisplayName = formatCollaboratorDisplayName(peer.userName, locale);
                      const peerInitial = (peerDisplayName || '?').trim().slice(0, 1).toUpperCase();
                      return (
                        <button
                          key={peer.clientId}
                          type="button"
                          onClick={() => {
                            requestChangeStage(peer.stage);
                            if (
                              peer.stage === 'prototype' &&
                              peer.screenFilePath &&
                              peer.screenFilePath in project.files
                            ) {
                              requestSwitchScreenFile(peer.screenFilePath);
                            }
                            setPresenceMenuOpen(false);
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-[5px] px-2 py-1.5 text-left transition hover:bg-[#f4f3ef]"
                          title="点击跟随至对方所在阶段与页面"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              style={{ backgroundColor: peer.color.stroke }}
                              className="grid h-5 w-5 shrink-0 place-items-center rounded-full text-[10px] font-medium text-white"
                            >
                              <RawText>{peerInitial}</RawText>
                            </span>
                            <div className="min-w-0">
                              <div className="truncate font-medium text-[#181715]">
                                <RawText>{peerDisplayName}</RawText>
                              </div>
                              <div className="truncate text-[10px] text-[#8a8880]">
                                {getWorkspaceRoleLabel(
                                  peer.role,
                                  {
                                    isWorkspaceOwner: peer.isWorkspaceOwner,
                                  },
                                  locale
                                )}
                                {peer.stage === 'prototype' && peer.screenFilePath
                                  ? ` · ${peer.screenFilePath}`
                                  : ''}
                              </div>
                            </div>
                          </div>
                          <span className="shrink-0 rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-[#57554e]">
                            {STAGE_META[peer.stage]?.shortTitle || peer.stage}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {stage === 'prototype' &&
            hasPrototypeFiles &&
            canWriteProject &&
            onReverseSyncFromPrototype && (
              <div ref={reverseSyncMenuRef} className="relative">
                <button
                  type="button"
                  disabled={agentBusy}
                  data-hidesign-reverse-sync-trigger="true"
                  onClick={() => setReverseSyncMenuOpen((prev) => !prev)}
                  className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] px-1.5 text-[12px] text-[#666560] transition hover:bg-black/[0.04] hover:text-[#141413] disabled:opacity-40 sm:px-2"
                  title="将多轮迭代后的原型页面结构与新增功能逆向同步回「1 想法」与「2 草图」"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  <span className={chatCollapsed ? 'hidden md:inline' : 'hidden xl:inline'}>
                    逆向同步
                  </span>
                  {workflow.showPrototypeReverseSyncBadge && (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#b84a27]" />
                  )}
                </button>
                {reverseSyncMenuOpen && (
                  <div
                    data-hidesign-reverse-sync-menu="true"
                    className="fixed top-[84px] right-3 z-50 flex w-[236px] max-w-[calc(100vw-24px)] flex-col gap-0.5 rounded-[10px] border border-black/[0.1] bg-white p-1 text-[11.5px] shadow-[0_12px_32px_rgba(20,20,19,0.14)] sm:absolute sm:top-full sm:right-0 sm:mt-1.5"
                  >
                    <div className="px-2 py-1 text-[10.5px] font-medium text-[#8a8880]">
                      从定稿原型逆向更新上游阶段
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setReverseSyncMenuOpen(false);
                        void onReverseSyncFromPrototype('idea');
                      }}
                      className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-left text-[#181715] transition hover:bg-[#f4f3ef]"
                    >
                      <span>同步至「1 想法」简报与功能</span>
                      {workflow.ideaBehindPrototype && (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#b84a27]" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setReverseSyncMenuOpen(false);
                        void onReverseSyncFromPrototype('sketch');
                      }}
                      className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-left text-[#181715] transition hover:bg-[#f4f3ef]"
                    >
                      <span>同步至「2 草图」页面线框</span>
                      {workflow.sketchBehindPrototype && (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#b84a27]" />
                      )}
                    </button>
                    <div className="my-0.5 h-px bg-black/[0.06]" />
                    <button
                      type="button"
                      onClick={() => {
                        setReverseSyncMenuOpen(false);
                        void onReverseSyncFromPrototype('both');
                      }}
                      className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-left font-medium text-[#181715] transition hover:bg-[#f4f3ef]"
                    >
                      <span>一键同步至想法与草图</span>
                    </button>
                  </div>
                )}
              </div>
            )}

          <button
            type="button"
            data-hidesign-resource-drawer-trigger="true"
            aria-pressed={resourceDrawerOpen}
            onClick={toggleResourceDrawer}
            className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] px-1.5 text-[12px] transition sm:px-2 ${
              resourceDrawerOpen
                ? 'bg-black/[0.07] font-medium text-[#141413]'
                : 'text-[#666560] hover:bg-black/[0.04] hover:text-[#141413]'
            }`}
            title="切换画布设计资源抽屉 (⌘⇧L)"
          >
            <Package className="h-3.5 w-3.5" />
            <span className={chatCollapsed ? 'hidden md:inline' : 'hidden xl:inline'}>
              资源
            </span>
            {Boolean(
              project.productGraph.brandKitId ||
                (project.productGraph.boundResourceUris?.length ?? 0) > 0
            ) && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#15803d]" />}
          </button>

          <button
            type="button"
            data-hidesign-critique-trigger="true"
            onClick={onToggleCritique}
            className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] px-1.5 text-[12px] text-[#666560] transition hover:bg-black/[0.04] hover:text-[#141413] sm:px-2"
            title={
              localAntiSlopP0Count > 0
                ? `设计审查清单（当前页检测到 ${localAntiSlopP0Count} 项 P0 质感问题）`
                : '设计审查清单'
            }
          >
            <MessageSquareWarning className="h-3.5 w-3.5" />
            <span className={chatCollapsed ? 'hidden md:inline' : 'hidden lg:inline'}>审查</span>
            {openCritiqueCount > 0 ? (
              <span className="rounded bg-black/[0.07] px-1 font-mono text-[10px] text-[#141413]">
                {openCritiqueCount}
              </span>
            ) : localAntiSlopP0Count > 0 ? (
              <span className="h-1.5 w-1.5 rounded-full bg-[#b84a27]" />
            ) : null}
          </button>

          <button
            onClick={onToggleVersions}
            data-active-custom-branch={activeCustomBranch || undefined}
            className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] px-1.5 text-[12px] transition sm:px-2 ${
              activeCustomBranch
                ? 'border border-black/[0.1] bg-[#faf9f6] text-[#141413] hover:bg-[#f2f0ea]'
                : 'text-[#666560] hover:bg-black/[0.04] hover:text-[#141413]'
            }`}
            title={
              activeCustomBranch
                ? `当前分支：${activeCustomBranch} · 点击打开版本树与快照（视觉对比、分支与回溯）`
                : '版本树与快照（视觉对比、分支与回溯）'
            }
          >
            <GitBranch className="h-3.5 w-3.5 shrink-0" />
            <span
              className={
                activeCustomBranch
                  ? 'hidden xl:inline'
                  : chatCollapsed
                    ? 'hidden md:inline'
                    : 'hidden lg:inline'
              }
            >
              版本
            </span>
            {activeCustomBranch && activeBranchColor && (
              <span
                className="inline-flex max-w-[96px] items-center gap-1 rounded-[4px] px-1.5 py-px text-[11px] font-medium"
                style={{
                  backgroundColor: buildBranchTintBackground(activeBranchColor),
                  color: resolveBranchUiColor(activeBranchColor),
                }}
              >
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: resolveBranchUiColor(activeBranchColor) }}
                />
                <span className="truncate">
                  <RawText>{getBranchDisplayLabel(activeCustomBranch, locale)}</RawText>
                </span>
              </span>
            )}
            <span className="rounded bg-black/[0.06] px-1 font-mono text-[10px] tabular-nums text-[#3a3935]">
              {isHydratingSummary && typeof project.versionCountSummary === 'number'
                ? project.versionCountSummary
                : project.versions.length}
            </span>
          </button>

          <button
            onClick={onOpenShare}
            className="ml-0.5 inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] bg-[#141413] px-2 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] sm:ml-1 sm:gap-1.5 sm:px-2.5"
          >
            <Share2 className="h-3 w-3" />
            <span className={chatCollapsed ? 'sm:hidden' : 'sm:hidden md:inline lg:hidden'}>分享</span>
            <span className={chatCollapsed ? 'hidden sm:inline' : 'hidden sm:inline md:hidden lg:inline'}>
              分享与导出
            </span>
          </button>
        </div>

        {/* Quiet 2px Indeterminate Progress Rail during active Agent execution for this project */}
        {Boolean(agentStage) && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-black/[0.05]">
            <div className="hidesign-progress-rail h-full bg-[#141413]" />
          </div>
        )}
      </div>

      {/* ================================================================
          STAGE 1: IDEA (4-Step Progressive Product Spec Sheet + Docked Next-Step Bar)
         ================================================================ */}
      {stage === 'idea' && (() => {
        const activeTension = project.productGraph.tensionCards.find(
          (t) => t.id === project.productGraph.activeTensionId
        );
        const activeScopeIds = primaryIdeaSurface
          ? primaryIdeaSurface.resolvedValue && primaryIdeaSurface.resolvedValue.length > 0
            ? primaryIdeaSurface.resolvedValue
            : primaryIdeaSurface.defaultSelected && primaryIdeaSurface.defaultSelected.length > 0
              ? primaryIdeaSurface.defaultSelected
              : primaryIdeaSurface.options[0]
                ? [primaryIdeaSurface.options[0].id]
                : []
          : [];
        const activeScopeLabels = primaryIdeaSurface
          ? primaryIdeaSurface.options
              .filter((o) => activeScopeIds.includes(o.id))
              .map((o) => o.label)
          : [];
        const hasSketchElements = workflow.hasSketch;

        return (
        <div className="flex flex-1 min-h-0 flex-col">
          {canWriteProject && workflow.showIdeaReverseSyncBanner && onReverseSyncFromPrototype && (
            <div
              data-hidesign-top-region="idea-reverse-sync-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.08] bg-[#f7f6f2] px-3.5 py-2 text-[11.5px] text-[#3d3d3a]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#b84a27]" />
                <span>「3 原型」已完成新一轮迭代，可将新增功能与页面定位逆向同步回产品简报与功能清单。</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={agentBusy}
                  onClick={() => void onReverseSyncFromPrototype('idea')}
                  className="rounded-[6px] bg-[#141413] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                >
                  从原型逆向同步
                </button>
                {onDismissReverseDrift && (
                  <button
                    type="button"
                    onClick={onDismissReverseDrift}
                    className="rounded-[6px] px-2 py-1 text-[11px] text-[#666560] transition hover:bg-black/[0.05] hover:text-[#141413]"
                  >
                    暂不更新
                  </button>
                )}
              </div>
            </div>
          )}
          <div
            ref={ideaScrollRef}
            className="thin-scroll flex-1 overflow-y-auto px-4 py-5 sm:px-8 sm:py-7"
          >
            <div className="mx-auto max-w-[840px] space-y-7 pb-4">
              {/* STEP 01 · 产品定位与简报 */}
              <section className="border-b border-black/[0.07] pb-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] font-medium tabular-nums text-[#b84a27]">
                      01
                    </span>
                    <span className="text-[12px] font-medium text-[#57554e]">产品简报</span>
                  </div>
                  {canWriteProject && onUpdateBrief && !editingBrief && !isHydratingSummary && (
                    <button
                      type="button"
                      onClick={() => {
                        briefSyncRef.current.baseBrief = project.productGraph.brief;
                        setBriefDraft(project.productGraph.brief);
                        setEditingBrief(true);
                      }}
                      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] px-2 py-0.5 text-[11.5px] text-[#68665f] transition hover:bg-black/[0.04] hover:text-[#181715]"
                      title="直接修改产品简报"
                    >
                      <Pencil className="h-3 w-3" /> 编辑简报
                    </button>
                  )}
                </div>

                <h2 className="studio-title mt-2 text-[20px] sm:text-[22px]">
                  <RawText>{project.name}</RawText>
                </h2>

                {canWriteProject && editingBrief && onUpdateBrief ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const cleaned = briefDraft.trim();
                      if (cleaned) {
                        const baseBrief = briefSyncRef.current.baseBrief;
                        briefSyncRef.current.baseBrief = cleaned;
                        onUpdateBrief(cleaned, baseBrief);
                      }
                      setEditingBrief(false);
                    }}
                    className="mt-2.5 space-y-2"
                  >
                    <textarea
                      autoFocus
                      rows={4}
                      value={briefDraft}
                      onChange={(e) => setBriefDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setEditingBrief(false);
                      }}
                      className="w-full resize-none rounded-[8px] border border-black/[0.18] bg-white p-3 text-[13px] leading-relaxed text-[#181715] outline-none focus:border-black/[0.35]"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="submit"
                        disabled={!briefDraft.trim()}
                        className="rounded-[6px] bg-[#181715] px-3 py-1 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
                      >
                        保存简报
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingBrief(false)}
                        className="rounded-[6px] px-2.5 py-1 text-[11.5px] text-[#68665f] hover:bg-black/[0.04]"
                      >
                        取消
                      </button>
                    </div>
                  </form>
                ) : (
                  <p
                    data-i18n-raw="true"
                    className="mt-1.5 text-[13px] leading-[1.7] text-[#57554e]"
                  >
                    {project.productGraph.brief}
                  </p>
                )}
              </section>

              {/* STEP 02 · 产品方向 (Who & Positioning Strategy) */}
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] font-medium tabular-nums text-[#8a8880]">
                      02
                    </span>
                    <span className="text-[13px] font-medium text-[#181715]">产品方向</span>
                    <InfoTip
                      label="产品方向说明"
                      content="单选 1 个主定位方向作为后续重心，可手动编辑或单独换一个。"
                    />
                  </div>
                  {canWriteProject && onGenerateIdeaSpec && project.productGraph.tensionCards.length > 0 && !isHydratingSummary && (
                    <button
                      type="button"
                      disabled={agentBusy || Boolean(shufflingTensionId)}
                      onClick={() => void onGenerateIdeaSpec()}
                      className="shrink-0 rounded-[6px] border border-black/[0.1] bg-white px-2.5 py-1 text-[11.5px] text-[#57554e] transition hover:border-black/[0.25] hover:text-[#181715] disabled:opacity-40"
                    >
                      {agentBusy ? '重新梳理中...' : '重新梳理方向与功能'}
                    </button>
                  )}
                </div>

                {isHydratingSummary ? (
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-3" aria-busy="true">
                    {[0, 1, 2].map((idx) => (
                      <div
                        key={idx}
                        className="h-36 rounded-[8px] border border-black/[0.07] bg-white/60 p-4"
                      />
                    ))}
                  </div>
                ) : project.productGraph.tensionCards.length === 0 ? (
                  <div className="flex flex-col items-start justify-between gap-3 rounded-[8px] border border-dashed border-black/[0.12] bg-[#faf9f6] p-5 sm:flex-row sm:items-center">
                    <div className="flex items-center gap-1.5 text-[13px] font-medium text-[#181715]">
                      {agentStage === 'idea' && <Loader2 className="h-3.5 w-3.5 animate-spin text-[#57554e]" />}
                      <span>
                        {agentStage === 'idea'
                          ? '正在梳理方向与功能...'
                          : !canWriteProject
                            ? '尚未梳理方向与功能'
                            : isLiveModel
                              ? '尚未梳理方向与功能'
                              : '未配置模型'}
                      </span>
                      {agentStage !== 'idea' && canWriteProject && (
                        <InfoTip
                          size="xs"
                          label="梳理说明"
                          content={
                            isLiveModel
                              ? '在左侧补充想法，或点击右侧按钮梳理产品方向与功能。'
                              : '配置模型后可自动梳理，也可直接选用下方规范开始绘制草图。'
                          }
                        />
                      )}
                    </div>
                    {!canWriteProject ? (
                      <span className="shrink-0 text-[11.5px] text-[#8a8880]">
                        只读角色暂无法生成产品方案
                      </span>
                    ) : !agentBusy &&
                      (isLiveModel && onGenerateIdeaSpec ? (
                        <button
                          type="button"
                          onClick={() => void onGenerateIdeaSpec()}
                          className="shrink-0 rounded-[6px] bg-[#181715] px-3 py-1.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29]"
                        >
                          梳理方向与功能
                        </button>
                      ) : canManageVault && onOpenModelSettings ? (
                        <button
                          type="button"
                          onClick={onOpenModelSettings}
                          className="shrink-0 rounded-[6px] bg-[#181715] px-3 py-1.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29]"
                        >
                          配置模型
                        </button>
                      ) : (
                        <span className="shrink-0 text-[11.5px] text-[#8a8880]">
                          请联系空间管理员配置模型
                        </span>
                      ))}
                  </div>
                ) : (
                  <div
                    className={`grid grid-cols-1 gap-3 md:grid-cols-3 ${
                      editingTensionId ? 'items-start' : ''
                    }`}
                  >
                    {project.productGraph.tensionCards.map((card) => {
                      const active = card.id === project.productGraph.activeTensionId;
                      const isEditing =
                        canWriteProject && editingTensionId === card.id && Boolean(onUpdateTension);
                      const isShuffling = shufflingTensionId === card.id;
                      const matchedDsItem = card.recommendedDesignSystem
                        ? findDesignSystemBySlug(card.recommendedDesignSystem, designSystems)
                        : undefined;

                      const openInlineEdit = (e: React.MouseEvent) => {
                        e.stopPropagation();
                        if (agentBusy || isShuffling) return;
                        setTensionDraft({
                          title: card.title,
                          tagline: card.tagline,
                          persona: card.persona,
                          differentiator: card.differentiator,
                          recommendedDesignSystem:
                            matchedDsItem?.slug ?? card.recommendedDesignSystem ?? '',
                        });
                        setEditingTensionId(card.id);
                      };

                      const submitInlineEdit = () => {
                        const title = tensionDraft.title.trim();
                        if (!title || !onUpdateTension) return;
                        onUpdateTension(card.id, {
                          title,
                          tagline: tensionDraft.tagline.trim(),
                          persona: tensionDraft.persona.trim(),
                          differentiator: tensionDraft.differentiator.trim(),
                          recommendedDesignSystem: tensionDraft.recommendedDesignSystem.trim(),
                        });
                        setEditingTensionId(null);
                      };

                      const handleFormKeyDown = (e: React.KeyboardEvent) => {
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setEditingTensionId(null);
                        } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                          e.preventDefault();
                          submitInlineEdit();
                        }
                      };

                      if (isEditing) {
                        const hasUnknownDsSlug =
                          Boolean(tensionDraft.recommendedDesignSystem) &&
                          !findDesignSystemBySlug(
                            tensionDraft.recommendedDesignSystem,
                            designSystems
                          );
                        return (
                          <div
                            key={card.id}
                            data-tension-card={card.id}
                            data-tension-editing="true"
                            onClick={(e) => e.stopPropagation()}
                            className="flex flex-col rounded-[8px] border border-[#181715] bg-white p-3.5 text-left shadow-[0_2px_12px_-4px_rgba(24,23,21,0.16)]"
                          >
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                submitInlineEdit();
                              }}
                              onKeyDown={handleFormKeyDown}
                              className="flex flex-1 flex-col justify-between gap-2.5"
                            >
                              <div className="space-y-2">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-[11px] font-medium text-[#68665f]">
                                    编辑方向
                                  </span>
                                  {active && (
                                    <span className="rounded-[4px] bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] font-medium text-[#57554e]">
                                      当前主方向
                                    </span>
                                  )}
                                </div>

                                <label className="block space-y-1">
                                  <span className="block text-[10.5px] font-medium text-[#68665f]">
                                    方向标题
                                  </span>
                                  <input
                                    autoFocus
                                    type="text"
                                    maxLength={48}
                                    value={tensionDraft.title}
                                    onChange={(e) =>
                                      setTensionDraft((prev) => ({
                                        ...prev,
                                        title: e.target.value,
                                      }))
                                    }
                                    placeholder="输入方向标题..."
                                    className="w-full rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[12.5px] font-medium text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                                  />
                                </label>

                                <label className="block space-y-1">
                                  <span className="block text-[10.5px] font-medium text-[#68665f]">
                                    一句话定位
                                  </span>
                                  <textarea
                                    rows={2}
                                    maxLength={140}
                                    value={tensionDraft.tagline}
                                    onChange={(e) =>
                                      setTensionDraft((prev) => ({
                                        ...prev,
                                        tagline: e.target.value,
                                      }))
                                    }
                                    placeholder="一句话说明核心使用场景与体验重心..."
                                    className="w-full resize-none rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                                  />
                                </label>

                                <label className="block space-y-1">
                                  <span className="block text-[10.5px] font-medium text-[#68665f]">
                                    面向人群
                                  </span>
                                  <textarea
                                    rows={2}
                                    maxLength={180}
                                    value={tensionDraft.persona}
                                    onChange={(e) =>
                                      setTensionDraft((prev) => ({
                                        ...prev,
                                        persona: e.target.value,
                                      }))
                                    }
                                    placeholder="明确目标使用人群与使用时机..."
                                    className="w-full resize-none rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                                  />
                                </label>

                                <label className="block space-y-1">
                                  <span className="block text-[10.5px] font-medium text-[#68665f]">
                                    核心差异
                                  </span>
                                  <textarea
                                    rows={2}
                                    maxLength={200}
                                    value={tensionDraft.differentiator}
                                    onChange={(e) =>
                                      setTensionDraft((prev) => ({
                                        ...prev,
                                        differentiator: e.target.value,
                                      }))
                                    }
                                    placeholder="明确首屏重心与主动舍弃的功能..."
                                    className="w-full resize-none rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                                  />
                                </label>

                                {designSystems.length > 0 && (
                                  <label className="block space-y-1">
                                    <span className="block text-[10.5px] font-medium text-[#68665f]">
                                      推荐规范
                                    </span>
                                    <StudioSelect
                                      size="sm"
                                      value={tensionDraft.recommendedDesignSystem}
                                      onChange={(e) =>
                                        setTensionDraft((prev) => ({
                                          ...prev,
                                          recommendedDesignSystem: e.target.value,
                                        }))
                                      }
                                      className="rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 font-mono text-[11px] text-[#181715] transition focus-within:border-[#181715] focus-within:bg-white"
                                    >
                                      <option value="">不指定</option>
                                      {hasUnknownDsSlug && (
                                        <option value={tensionDraft.recommendedDesignSystem}>
                                          <RawText>
                                            {formatDesignSystemCompactLabel(
                                              tensionDraft.recommendedDesignSystem,
                                              designSystems,
                                              locale
                                            )}
                                          </RawText>
                                        </option>
                                      )}
                                      {groupedDesignSystemsForSelect.map((group) => (
                                        <optgroup key={group.id} label={group.label}>
                                          {group.items.map((ds) => (
                                            <option key={ds.slug} value={ds.slug}>
                                              <RawText>
                                                {isEn
                                                  ? formatDesignSystemSelectOptionLabel(ds, locale)
                                                  : formatDesignSystemSelectOptionLabel(ds)}
                                              </RawText>
                                            </option>
                                          ))}
                                        </optgroup>
                                      ))}
                                    </StudioSelect>
                                  </label>
                                )}
                              </div>

                              <div className="flex items-center justify-between gap-2 border-t border-black/[0.06] pt-2.5">
                                <span className="text-[10px] text-[#9b9991]">Esc 取消</span>
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setEditingTensionId(null)}
                                    className="rounded-[5px] px-2 py-1 text-[11.5px] text-[#68665f] transition hover:bg-black/[0.05] hover:text-[#181715]"
                                  >
                                    取消
                                  </button>
                                  <button
                                    type="submit"
                                    disabled={!tensionDraft.title.trim()}
                                    className="rounded-[5px] bg-[#181715] px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-40"
                                  >
                                    保存
                                  </button>
                                </div>
                              </div>
                            </form>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={card.id}
                          role="button"
                          tabIndex={canWriteProject ? 0 : -1}
                          aria-pressed={active}
                          aria-disabled={!canWriteProject ? 'true' : undefined}
                          aria-busy={isShuffling || undefined}
                          data-tension-card={card.id}
                          onClick={
                            canWriteProject
                              ? () => {
                                  if (isShuffling) return;
                                  onSelectTension(card.id);
                                }
                              : undefined
                          }
                          onKeyDown={
                            canWriteProject
                              ? (e) => {
                                  if (e.target !== e.currentTarget) return;
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    if (!isShuffling) onSelectTension(card.id);
                                  }
                                }
                              : undefined
                          }
                          className={`group flex flex-col justify-between rounded-[8px] border p-4 text-left transition outline-none ${
                            canWriteProject
                              ? active
                                ? 'cursor-pointer border-[#181715] bg-white shadow-[0_2px_10px_-4px_rgba(24,23,21,0.12)] focus-visible:ring-2 focus-visible:ring-[#181715]/25'
                                : 'cursor-pointer border-black/[0.08] bg-white/75 hover:border-black/[0.22] hover:bg-white focus-visible:ring-2 focus-visible:ring-[#181715]/25'
                              : active
                                ? 'cursor-default border-[#181715]/70 bg-white shadow-[0_2px_10px_-4px_rgba(24,23,21,0.08)]'
                                : 'cursor-default border-black/[0.08] bg-white/75'
                          }`}
                        >
                          <div className={isShuffling ? 'opacity-45 transition-opacity' : 'transition-opacity'}>
                            <div className="flex w-full items-start justify-between gap-2">
                              <span className="text-[13.5px] font-medium leading-[1.4] text-[#181715]">
                                <RawText>{card.title}</RawText>
                              </span>
                              {active ? (
                                <span className="mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-[4px] bg-[#181715] text-white">
                                  <Check className="h-2.5 w-2.5 stroke-[2.6]" />
                                </span>
                              ) : (
                                <span className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded-[4px] border border-black/[0.18]" />
                              )}
                            </div>
                            <p className="mt-1.5 text-[12px] leading-relaxed text-[#3d3c37]">
                              <RawText>{card.tagline}</RawText>
                            </p>
                            {card.persona && (
                              <div className="mt-2.5 rounded-[5px] bg-[#f4f3ef] px-2.5 py-1.5 text-[11px] leading-relaxed text-[#57554e]">
                                <span className="font-medium text-[#181715]">
                                  {isEn ? 'Audience: ' : '面向人群：'}
                                </span>
                                <RawText>{card.persona}</RawText>
                              </div>
                            )}
                          </div>
                          <div className="mt-3 space-y-2 border-t border-black/[0.06] pt-2.5 text-[11.5px] leading-relaxed text-[#68665f]">
                            <div className={isShuffling ? 'opacity-45 transition-opacity' : 'transition-opacity'}>
                              <span className="font-medium text-[#3d3c37]">
                                {isEn ? 'Differentiator: ' : '核心差异：'}
                              </span>
                              <RawText>{card.differentiator}</RawText>
                            </div>
                            <div className="flex items-center justify-between gap-2 pt-0.5">
                              {isShuffling ? (
                                <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[#181715]">
                                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                                  <span className="truncate">换方向中...</span>
                                </span>
                              ) : matchedDsItem ? (
                                canWriteProject &&
                                matchedDsItem.slug !== project.productGraph.designSystemSlug ? (
                                  <button
                                    type="button"
                                    data-tension-apply-ds={matchedDsItem.slug}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onSelectDesignSystem(
                                        matchedDsItem.slug,
                                        matchedDsItem.swatch.accent
                                      );
                                    }}
                                    className="inline-flex min-w-0 items-center gap-1 rounded-[4px] px-1 py-0.5 font-mono text-[10.5px] text-[#68665f] transition hover:bg-black/[0.06] hover:text-[#181715]"
                                    title={
                                      isEn
                                        ? `Apply recommended design system: ${formatDesignSystemCompactLabel(matchedDsItem.slug, designSystems, locale)}`
                                        : `点击应用此方向推荐规范：${formatDesignSystemCompactLabel(matchedDsItem.slug, designSystems)}`
                                    }
                                  >
                                    <span
                                      aria-hidden="true"
                                      className="h-2 w-2 shrink-0 rounded-full border border-black/15"
                                      style={{ background: matchedDsItem.swatch.accent }}
                                    />
                                    <span className="truncate">
                                      {isEn ? 'Recommended DS: ' : '推荐规范：'}
                                      <RawText>
                                        {formatDesignSystemCompactLabel(
                                          matchedDsItem.slug,
                                          designSystems,
                                          locale
                                        )}
                                      </RawText>
                                    </span>
                                  </button>
                                ) : (
                                  <span
                                    className="min-w-0 truncate font-mono text-[10.5px] text-[#8a8880]"
                                    title={
                                      isEn
                                        ? `Recommended DS: ${formatDesignSystemCompactLabel(matchedDsItem.slug, designSystems, locale)}`
                                        : `推荐规范：${formatDesignSystemCompactLabel(matchedDsItem.slug, designSystems)}`
                                    }
                                  >
                                    {isEn ? 'Recommended DS: ' : '推荐规范：'}
                                    <RawText>
                                      {formatDesignSystemCompactLabel(
                                        matchedDsItem.slug,
                                        designSystems,
                                        locale
                                      )}
                                    </RawText>
                                  </span>
                                )
                              ) : (
                                <span />
                              )}

                              {canWriteProject && (onUpdateTension || onShuffleTension) && (
                                <div className="flex shrink-0 items-center gap-0.5">
                                  {onUpdateTension && (
                                    <button
                                      type="button"
                                      data-tension-edit={card.id}
                                      disabled={agentBusy || isShuffling || isHydratingSummary}
                                      onClick={openInlineEdit}
                                      aria-label={`编辑方向「${card.title}」`}
                                      title="手动编辑此方向"
                                      className="grid h-6 w-6 place-items-center rounded-[5px] text-[#8a8880] transition hover:bg-black/[0.06] hover:text-[#181715] group-hover:text-[#57554e] disabled:pointer-events-none disabled:opacity-35"
                                    >
                                      <Pencil className="h-3 w-3" />
                                    </button>
                                  )}
                                  {onShuffleTension && (
                                    <button
                                      type="button"
                                      data-tension-shuffle={card.id}
                                      disabled={
                                        agentBusy || Boolean(shufflingTensionId) || isHydratingSummary
                                      }
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        if (editingTensionId === card.id) setEditingTensionId(null);
                                        void onShuffleTension(card.id);
                                      }}
                                      aria-label={`重新生成方向「${card.title}」`}
                                      title="换一个方向"
                                      className="grid h-6 w-6 place-items-center rounded-[5px] text-[#8a8880] transition hover:bg-black/[0.06] hover:text-[#181715] group-hover:text-[#57554e] disabled:pointer-events-none disabled:opacity-35"
                                    >
                                      {isShuffling ? (
                                        <Loader2 className="h-3 w-3 animate-spin text-[#181715]" />
                                      ) : (
                                        <Shuffle className="h-3 w-3" />
                                      )}
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* STEP 03 · 产品功能 (Feature modules checklist — moved out of Chat onto Right Spec Sheet!) */}
              {(isHydratingSummary || primaryIdeaSurface || project.productGraph.tensionCards.length > 0) && (
                <section className="space-y-3 border-t border-black/[0.07] pt-6">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] font-medium tabular-nums text-[#8a8880]">
                      03
                    </span>
                    <span className="text-[13px] font-medium text-[#181715]">产品功能</span>
                    <InfoTip
                      label="产品功能说明"
                      content={
                        activeTension
                          ? `在「${activeTension.title}」方向下勾选核心功能模块，支持直接编辑或新增模块。`
                          : '勾选核心功能模块，支持直接编辑或新增模块。'
                      }
                    />
                  </div>

                  {isHydratingSummary ? (
                    <div
                      aria-busy="true"
                      className="grid grid-cols-1 gap-2.5 rounded-[8px] border border-black/[0.07] bg-white/60 p-3.5 sm:grid-cols-2"
                    >
                      {[0, 1, 2, 3].map((idx) => (
                        <div
                          key={idx}
                          className="h-14 rounded-[7px] border border-black/[0.06] bg-[#faf9f6]"
                        />
                      ))}
                    </div>
                  ) : displayIdeaSurface ? (
                    <GenUISurfaceCard
                      spec={displayIdeaSurface}
                      variant="canvas"
                      hideHeader
                      busy={agentBusy}
                      readOnly={!canWriteProject}
                      onChangeSelection={onUpdateIdeaScope}
                      onUpdateOption={onUpdateIdeaScopeOption}
                      onAddOption={onAddIdeaScopeOption}
                      onDeleteOption={onDeleteIdeaScopeOption}
                      onRefineWithSelection={isLiveModel ? onRefineIdeaScope : undefined}
                    />
                  ) : canWriteProject && addingEmptyScopeOption && onAddIdeaScopeOption ? (
                    <form
                      data-scope-add-form="true"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const label = emptyScopeDraft.label.trim();
                        if (!label) return;
                        onAddIdeaScopeOption(null, {
                          label,
                          description: emptyScopeDraft.description.trim(),
                        });
                        setAddingEmptyScopeOption(false);
                        setEmptyScopeDraft({ label: '', description: '' });
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.stopPropagation();
                          setAddingEmptyScopeOption(false);
                          setEmptyScopeDraft({ label: '', description: '' });
                        }
                      }}
                      className="space-y-2 rounded-[8px] border border-[#181715] bg-white p-3.5 shadow-[0_2px_10px_-4px_rgba(24,23,21,0.14)]"
                    >
                      <div className="text-[11.5px] font-medium text-[#68665f]">新增首个功能模块</div>
                      <input
                        autoFocus
                        type="text"
                        maxLength={60}
                        value={emptyScopeDraft.label}
                        onChange={(e) =>
                          setEmptyScopeDraft((prev) => ({ ...prev, label: e.target.value }))
                        }
                        placeholder="输入功能模块名称..."
                        className="w-full rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[12px] font-medium text-[#181715] outline-none focus:border-[#181715] focus:bg-white"
                      />
                      <textarea
                        rows={2}
                        maxLength={200}
                        value={emptyScopeDraft.description}
                        onChange={(e) =>
                          setEmptyScopeDraft((prev) => ({ ...prev, description: e.target.value }))
                        }
                        placeholder="模块说明（可选）..."
                        className="w-full resize-none rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[#181715] outline-none focus:border-[#181715] focus:bg-white"
                      />
                      <div className="flex items-center justify-end gap-1.5 pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            setAddingEmptyScopeOption(false);
                            setEmptyScopeDraft({ label: '', description: '' });
                          }}
                          className="rounded-[5px] px-2.5 py-1 text-[11.5px] text-[#68665f] hover:bg-black/[0.05] hover:text-[#181715]"
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          disabled={!emptyScopeDraft.label.trim()}
                          className="rounded-[5px] bg-[#181715] px-3 py-1 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
                        >
                          添加
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="flex items-center justify-between gap-3 rounded-[8px] border border-dashed border-black/[0.12] bg-[#faf9f6] px-4 py-3 text-[12px] text-[#68665f]">
                      <span>暂无功能模块清单</span>
                      {canWriteProject && onAddIdeaScopeOption && (
                        <button
                          type="button"
                          data-scope-add-trigger="true"
                          disabled={agentBusy}
                          onClick={() => setAddingEmptyScopeOption(true)}
                          className="inline-flex items-center gap-1 rounded-[6px] border border-black/[0.12] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#181715] transition hover:border-black/[0.28] disabled:opacity-40"
                        >
                          <Plus className="h-3 w-3" />
                          新增模块
                        </button>
                      )}
                    </div>
                  )}
                </section>
              )}

              {/* STEP 04 · 视觉设计规范 */}
              <section className="space-y-3 border-t border-black/[0.07] pt-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] font-medium tabular-nums text-[#8a8880]">
                      04
                    </span>
                    <span className="text-[13px] font-medium text-[#181715]">视觉设计规范</span>
                    <InfoTip
                      label="视觉设计规范说明"
                      content={`共 ${designSystems.length} 套规范。单击选用，支持按分类或关键词检索；可通过网址提炼、导入、订阅或手动创建扩展规范库，也可在左侧对话让 AI 直接从网址或描述提炼规范${workflow.hasPrototype ? '；已有原型的色彩与字体变量会实时生效' : ''}。`}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {effectiveCanWriteDs && activeDsItem?.isCustom && onEditDesignSystem && (
                      <button
                        type="button"
                        onClick={() => onEditDesignSystem(activeDsItem, 'edit')}
                        className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-black/[0.14] bg-[#faf9f6] px-2.5 text-[11.5px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-white"
                      >
                        <Pencil className="h-3 w-3" />
                        <span>编辑规范</span>
                      </button>
                    )}
                    {activeDsItem && (
                      <button
                        type="button"
                        onClick={() => onPreviewDesignSystem(activeDsItem)}
                        className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2.5 text-[11.5px] text-[#3d3d3a] hover:border-black/[0.25] hover:text-[#141413]"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        <span>组件预览</span>
                      </button>
                    )}
                    {effectiveCanWriteDs && onOpenExtractUrlDesignSystem && (
                      <button
                        type="button"
                        onClick={onOpenExtractUrlDesignSystem}
                        className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2.5 text-[11.5px] text-[#3d3d3a] hover:border-black/[0.25] hover:text-[#141413]"
                        title="输入任意网站 URL，提炼其色彩、字体与圆角为可用设计规范"
                      >
                        <Globe className="h-3 w-3" />
                        <span>网址提炼</span>
                      </button>
                    )}
                    {effectiveCanWriteDs && onOpenImportDesignSystem && (
                      <button
                        type="button"
                        onClick={onOpenImportDesignSystem}
                        className="inline-flex h-7 items-center gap-1 rounded-[6px] border border-black/[0.1] bg-white px-2.5 text-[11.5px] text-[#3d3d3a] hover:border-black/[0.25] hover:text-[#141413]"
                        title="导入 JSON / W3C Tokens / CSS / DESIGN.md 设计规范"
                      >
                        <Upload className="h-3 w-3" />
                        <span>导入</span>
                      </button>
                    )}
                    {effectiveCanWriteDs && (
                      <button
                        type="button"
                        onClick={onOpenCreateDesignSystem}
                        className="inline-flex h-7 items-center gap-1 rounded-[6px] bg-[#141413] px-2.5 text-[11.5px] font-medium text-white hover:bg-[#2b2b28]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>新建规范</span>
                      </button>
                    )}
                  </div>
                </div>

                {designSystems.length > 0 && (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <div className="relative w-full shrink-0 sm:w-48">
                      <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3 w-3 -translate-y-1/2 text-[#9b9991]" />
                      <input
                        value={ideaDsSearch}
                        onChange={(e) => setIdeaDsSearch(e.target.value)}
                        placeholder="搜索规范、分类、来源..."
                        className="h-7 w-full rounded-[6px] border border-black/[0.1] bg-white pr-6 pl-7 text-[11.5px] text-[#141413] outline-none placeholder:text-[#9b9991] focus:border-[#141413]"
                      />
                      {ideaDsSearch && (
                        <button
                          type="button"
                          onClick={() => setIdeaDsSearch('')}
                          aria-label="清空规范搜索"
                          className="absolute top-1/2 right-1.5 grid h-4 w-4 -translate-y-1/2 place-items-center rounded text-[#8e8d87] hover:text-[#141413]"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      )}
                    </div>
                    <div className="no-scrollbar -mx-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto p-1">
                      <button
                        type="button"
                        onClick={() => setIdeaDsCategory('all')}
                        className={`shrink-0 rounded-[5px] px-2 py-0.5 text-[11px] transition ${
                          ideaDsCategory === 'all'
                            ? 'bg-[#141413] font-medium text-white'
                            : 'text-[#666560] hover:bg-black/[0.05] hover:text-[#141413]'
                        }`}
                      >
                        全部
                      </button>
                      {ideaDsCategoryFacets.categories.map((cat) => (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => setIdeaDsCategory(cat.id)}
                          className={`shrink-0 rounded-[5px] px-2 py-0.5 text-[11px] transition ${
                            ideaDsCategory === cat.id
                              ? 'bg-[#141413] font-medium text-white'
                              : 'text-[#666560] hover:bg-black/[0.05] hover:text-[#141413]'
                          }`}
                        >
                          {cat.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {(() => {
                  const hasIdeaDsFilter =
                    Boolean(ideaDsSearch.trim()) || ideaDsCategory !== 'all';
                  const activeRecommendedSlug = findDesignSystemBySlug(
                    activeTension?.recommendedDesignSystem,
                    designSystems
                  )?.slug;
                  const visibleList = hasIdeaDsFilter
                    ? designSystems.filter((ds) =>
                        matchesDesignSystemFilters(ds, {
                          query: ideaDsSearch,
                          category: ideaDsCategory,
                        })
                      )
                    : buildVisibleIdeaDesignSystems({
                        designSystems,
                        showAll: showAllIdeaDs,
                        activeItem: activeDsItem,
                        recommendedSlug: activeRecommendedSlug,
                        limit: 20,
                      });
                  return (
                    <>
                      {visibleList.length === 0 ? (
                        <div className="flex items-center justify-between rounded-[8px] border border-dashed border-black/[0.12] bg-[#fafaf9] px-3.5 py-3 text-[11.5px] text-[#78766e]">
                          <span>未找到匹配当前筛选的设计规范</span>
                          <button
                            type="button"
                            onClick={() => {
                              setIdeaDsSearch('');
                              setIdeaDsCategory('all');
                            }}
                            className="font-medium text-[#141413] hover:underline"
                          >
                            重置筛选
                          </button>
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                          {visibleList.map((ds) => {
                            const active = activeDsItem
                              ? ds.slug === activeDsItem.slug
                              : ds.slug === project.productGraph.designSystemSlug;
                            const isRecommended = Boolean(
                              activeRecommendedSlug && activeRecommendedSlug === ds.slug
                            );
                            return (
                              <IdeaDesignSystemPill
                                key={ds.slug}
                                ds={ds}
                                active={active}
                                isRecommended={isRecommended}
                                canWriteProject={canWriteProject}
                                effectiveCanWriteDs={effectiveCanWriteDs}
                                onSelectDesignSystem={onSelectDesignSystem}
                                onPreviewDesignSystem={onPreviewDesignSystem}
                                onEditDesignSystem={onEditDesignSystem}
                              />
                            );
                          })}
                        </div>
                      )}
                      {!hasIdeaDsFilter && designSystems.length > 20 && (
                        <button
                          type="button"
                          onClick={() => setShowAllIdeaDs((v) => !v)}
                          className="text-[11.5px] text-[#666560] transition hover:text-[#141413] hover:underline"
                        >
                          {showAllIdeaDs ? '收起设计规范列表' : `展开全部 ${designSystems.length} 套设计规范`}
                        </button>
                      )}
                    </>
                  );
                })()}

                <div className="overflow-hidden rounded-[8px] border border-black/[0.08] bg-[#fafaf9]">
                  <div className="flex items-center justify-between gap-2 px-3.5 py-2">
                    <button
                      id={ideaDesignMdButtonId}
                      type="button"
                      aria-expanded={ideaDesignMdOpen}
                      aria-controls={ideaDesignMdOpen ? ideaDesignMdPanelId : undefined}
                      onClick={() => setIdeaDesignMdOpen((v) => !v)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] text-[#575652] transition hover:text-[#141413]"
                    >
                      <ChevronRight
                        className={`h-3.5 w-3.5 shrink-0 text-[#8a8880] transition-transform ${
                          ideaDesignMdOpen ? 'rotate-90' : ''
                        }`}
                      />
                      <span className="truncate">
                        {isEn ? 'View ' : '查看 '}
                        <RawText>
                          {formatDesignSystemDocLabel(
                            project.productGraph.designSystemSlug,
                            designSystems,
                            'DESIGN.md',
                            ' · ',
                            locale
                          )}
                        </RawText>
                      </span>
                    </button>
                    {effectiveCanWriteDs && activeDsItem?.isCustom && onEditDesignSystem ? (
                      <button
                        type="button"
                        onClick={() => onEditDesignSystem(activeDsItem, 'design-md')}
                        className="inline-flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] font-medium text-[#181715] hover:bg-black/[0.06]"
                      >
                        <Pencil className="h-2.5 w-2.5" /> 编辑
                      </button>
                    ) : (
                      effectiveCanWriteDs &&
                      activeDsItem &&
                      onDuplicateDesignSystem && (
                        <button
                          type="button"
                          onClick={() => onDuplicateDesignSystem(activeDsItem)}
                          className="inline-flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11px] text-[#575652] hover:bg-black/[0.06] hover:text-[#181715]"
                        >
                          <Copy className="h-2.5 w-2.5" /> 复制并自定义
                        </button>
                      )
                    )}
                  </div>
                  {ideaDesignMdOpen && (
                    <pre
                      id={ideaDesignMdPanelId}
                      role="region"
                      aria-labelledby={ideaDesignMdButtonId}
                      className="thin-scroll max-h-56 overflow-auto border-t border-black/[0.06] bg-white p-4 font-mono text-[11px] leading-relaxed text-[#3d3d3a]"
                    >
                      {designMd ? <RawText>{designMd.slice(0, 3200)}</RawText> : tx('加载中...', 'Loading...')}
                    </pre>
                  )}
                </div>
              </section>
            </div>
          </div>

          {/* Docked Idea Completion Summary & Context-Aware Next-Step / Sync Action Bar */}
          <div
            data-hidesign-bottom-dock="idea-action-bar"
            className="od-safe-pb-2_5 flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-black/[0.08] bg-[#fafaf9] px-4 py-2.5 sm:px-8"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[#666560]">
              {workflow.ideaHasUnsyncedDownstream ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-medium text-amber-900">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                  <span>
                    {isEn
                      ? `Updated "${workflow.ideaUnsyncedChanges.map((c) => t(c)).join(', ')}" · ${workflow.ideaUnsyncedTargets
                          .map((target) => (target === 'sketch' ? 'Wireframe' : 'Prototype'))
                          .join(' & ')} out of sync`
                      : `已修改「${workflow.ideaUnsyncedChanges.join('、')}」· ${workflow.ideaUnsyncedTargets
                          .map((t) => (t === 'sketch' ? '草图' : '原型'))
                          .join('与')}待同步`}
                  </span>
                  <InfoTip
                    size="xs"
                    side="top"
                    label="同步备份说明"
                    content="同步更新前会自动保留当前版本快照，可随时在版本树恢复。"
                  />
                </span>
              ) : (
                <>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${activeTension ? 'bg-[#15803d]' : 'bg-[#c5c4be]'}`}
                    />
                    <span>
                      {isEn ? 'Direction: ' : '方向：'}
                      {activeTension ? <RawText>{activeTension.title}</RawText> : tx('未选定', 'Unselected')}
                    </span>
                  </span>
                  {activeScopeLabels.length > 0 && (
                    <span className="inline-flex max-w-[240px] items-center gap-1.5 truncate">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#15803d]" />
                      <span className="truncate">
                        {activeScopeLabels.length === 1 ? (
                          <>
                            {isEn ? 'Features: ' : '功能：'}
                            <RawText>{activeScopeLabels[0]}</RawText>
                          </>
                        ) : isEn ? (
                          `Features: ${activeScopeLabels.length} selected`
                        ) : (
                          `功能：已选 ${activeScopeLabels.length} 项`
                        )}
                      </span>
                    </span>
                  )}
                  <span
                    className="inline-flex max-w-[300px] items-center gap-1.5"
                    title={
                      isEn
                        ? `Design System: ${formatDesignSystemFullName(project.productGraph.designSystemSlug, designSystems, locale)}`
                        : `规范：${formatDesignSystemFullName(project.productGraph.designSystemSlug, designSystems)}`
                    }
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#15803d]" />
                    <span className="truncate">
                      {isEn ? 'System: ' : '规范：'}
                      <RawText>
                        {formatDesignSystemFullName(
                          project.productGraph.designSystemSlug,
                          designSystems,
                          locale
                        )}
                      </RawText>
                    </span>
                    {workflow.prototypeDesignSystemChanged && (
                      <span
                        data-hidesign-ds-live-badge="true"
                        className="shrink-0 rounded-full bg-emerald-100/90 px-2 py-0.5 text-[10.5px] font-medium text-emerald-900"
                      >
                        {isEn ? 'Live tokens active' : '实时变量已生效'}
                      </span>
                    )}
                  </span>
                </>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2.5">
              {!canWriteProject ? (
                <>
                  <button
                    type="button"
                    onClick={() => onChangeStage('sketch')}
                    className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline"
                  >
                    {hasSketchElements ? '查看草图' : '前往草图'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeStage('prototype')}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                  >
                    <span>{hasPrototypeFiles ? '查看原型' : '前往原型'}</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : workflow.ideaHasUnsyncedDownstream ? (
                (() => {
                  const sketchNeedsSync = workflow.showSketchSyncBanner;
                  const protoNeedsSync =
                    workflow.prototypeStaleFromIdea && !workflow.prototypeDriftDismissed;

                  if (sketchNeedsSync && protoNeedsSync) {
                    return (
                      <>
                        {isLiveModel ? (
                          <button
                            type="button"
                            disabled={agentBusy}
                            onClick={() => void onSyncPrototypeFromIdea()}
                            className="text-[12px] text-[#575652] transition hover:text-[#141413] hover:underline disabled:opacity-40"
                          >
                            跳过草图，直接更新原型
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onChangeStage('prototype')}
                            className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline"
                          >
                            仅查看原原型
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={agentBusy}
                          onClick={() =>
                            isLiveModel ? void onSyncSketchFromIdea() : onChangeStage('sketch')
                          }
                          className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                        >
                          <span>{isLiveModel ? '按新想法更新草图' : '前往草图手动修改'}</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                      </>
                    );
                  }

                  if (sketchNeedsSync) {
                    return (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            onChangeStage(workflow.hasPrototype ? 'prototype' : 'sketch')
                          }
                          className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline"
                        >
                          {workflow.hasPrototype ? '返回已同步原型' : '仅查看原草图'}
                        </button>
                        <button
                          type="button"
                          disabled={agentBusy}
                          onClick={() =>
                            isLiveModel ? void onSyncSketchFromIdea() : onChangeStage('sketch')
                          }
                          className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                        >
                          <span>{isLiveModel ? '按新想法更新草图' : '前往草图手动修改'}</span>
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                      </>
                    );
                  }

                  // Only Prototype is unsynced (either no Sketch exists, or user kept current Sketch)
                  return (
                    <>
                      <button
                        type="button"
                        disabled={!workflow.hasSketch && agentBusy}
                        onClick={() =>
                          workflow.hasSketch
                            ? onChangeStage('sketch')
                            : isLiveModel
                              ? void onSyncSketchFromIdea()
                              : onChangeStage('sketch')
                        }
                        className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline disabled:opacity-40"
                      >
                        {workflow.hasSketch
                          ? '仅查看草图'
                          : isLiveModel
                            ? '先按新想法画草图'
                            : '去草图手绘'}
                      </button>
                      <button
                        type="button"
                        disabled={agentBusy}
                        onClick={() =>
                          isLiveModel ? void onSyncPrototypeFromIdea() : onChangeStage('prototype')
                        }
                        className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                      >
                        <span>{isLiveModel ? '按新想法更新原型' : '前往原型手动调整'}</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    </>
                  );
                })()
              ) : !hasSketchElements && !hasPrototypeFiles ? (
                <>
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={() =>
                      isLiveModel ? void onSyncPrototypeFromIdea() : onChangeStage('prototype')
                    }
                    className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline disabled:opacity-40"
                  >
                    {isLiveModel ? '跳过草图，直接生成原型' : '进入空白原型'}
                  </button>
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={() =>
                      isLiveModel ? void onSyncSketchFromIdea() : onChangeStage('sketch')
                    }
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                  >
                    <span>{isLiveModel ? '定稿并生成草图' : '进入草图手绘'}</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : hasPrototypeFiles && !hasSketchElements ? (
                <>
                  {workflow.prototypeDesignSystemChanged && isLiveModel && (
                    <button
                      type="button"
                      disabled={agentBusy}
                      onClick={() => void onSyncPrototypeFromIdea()}
                      className="inline-flex h-8 items-center rounded-[7px] border border-black/[0.14] bg-white px-3 text-[12px] font-medium text-[#141413] transition hover:border-black/[0.28] hover:bg-[#f4f3ef] disabled:opacity-40"
                    >
                      按新规范重绘原型
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={() =>
                      isLiveModel ? void onSyncSketchFromIdea() : onChangeStage('sketch')
                    }
                    className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline disabled:opacity-40"
                  >
                    {isLiveModel ? '补充绘制草图' : '去草图手绘'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeStage('prototype')}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                  >
                    <span>返回已有原型</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : hasSketchElements && !hasPrototypeFiles ? (
                <>
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={() =>
                      isLiveModel ? void onSyncPrototypeFromIdea() : onChangeStage('prototype')
                    }
                    className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline disabled:opacity-40"
                  >
                    {isLiveModel ? '跳过草图，直接生成原型' : '进入空白原型'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeStage('sketch')}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                  >
                    <span>返回草图继续调整</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : (
                <>
                  {workflow.prototypeDesignSystemChanged && isLiveModel && (
                    <button
                      type="button"
                      disabled={agentBusy}
                      onClick={() => void onSyncPrototypeFromIdea()}
                      className="inline-flex h-8 items-center rounded-[7px] border border-black/[0.14] bg-white px-3 text-[12px] font-medium text-[#141413] transition hover:border-black/[0.28] hover:bg-[#f4f3ef] disabled:opacity-40"
                    >
                      按新规范重绘原型
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onChangeStage('sketch')}
                    className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline"
                  >
                    前往草图
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeStage('prototype')}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                  >
                    <span>前往已有原型</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
        );
      })()}

      {/* ================================================================
          STAGE 2: SKETCH (Upstream Sync Banner + Excalidraw Canvas + Docked Bottom Action Bar)
         ================================================================ */}
      {stage === 'sketch' && (
        <div className="flex flex-1 min-h-0 flex-col">
          {/* Reverse Prototype->Sketch Drift Banner (shown when Prototype iterated ahead of Sketch) */}
          {canWriteProject && workflow.showSketchReverseSyncBanner && onReverseSyncFromPrototype && (
            <div
              data-hidesign-top-region="sketch-reverse-sync-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.08] bg-[#f7f6f2] px-3.5 py-2 text-[11.5px] text-[#3d3d3a]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#b84a27]" />
                <span>「3 原型」已迭代新增页面或交互结构，可逆向同步更新当前线框流转图。</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={agentBusy}
                  onClick={() => void onReverseSyncFromPrototype('sketch')}
                  className="rounded-[6px] bg-[#141413] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                >
                  从原型逆向同步
                </button>
                {onDismissReverseDrift && (
                  <button
                    type="button"
                    onClick={onDismissReverseDrift}
                    className="rounded-[6px] px-2 py-1 text-[11px] text-[#666560] transition hover:bg-black/[0.05] hover:text-[#141413]"
                  >
                    暂不更新
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Upstream Idea Drift Banner (only shown when Idea was edited after Sketch was built) */}
          {canWriteProject && workflow.showSketchSyncBanner && (
            <div
              data-hidesign-top-region="sketch-drift-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/75 px-3.5 py-2 text-[11.5px] text-[#3d3d3a]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                {isEn ? (
                  <span>
                    <strong className="font-medium text-[#141413]">&ldquo;01 Brief&rdquo; updated</strong>{' '}
                    (changed: {workflow.sketchIdeaChanges.map((c) => t(c)).join(', ')}) — wireframe still reflects an earlier spec
                  </span>
                ) : (
                  <span>
                    <strong className="font-medium text-[#141413]">「1 想法」已更新</strong>（修改了：
                    {workflow.sketchIdeaChanges.join('、')}），当前草图仍基于旧版方案
                  </span>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {isLiveModel ? (
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={() => void onSyncSketchFromIdea()}
                    className="rounded-[6px] border border-transparent bg-[#141413] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                    title="更新前会自动将当前草图存入版本历史，可随时恢复"
                  >
                    {agentBusy ? '更新中...' : '按新想法更新草图'}
                  </button>
                ) : canManageVault && onOpenModelSettings ? (
                  <button
                    type="button"
                    onClick={onOpenModelSettings}
                    className="rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#2e2c29]"
                  >
                    配置模型后同步
                  </button>
                ) : (
                  <span
                    data-vault-readonly-hint="true"
                    className="text-[11px] text-[#68665f]"
                  >
                    请联系管理员配置模型
                  </span>
                )}
                <button
                  type="button"
                  onClick={onDismissSketchDrift}
                  className="rounded-[6px] px-2 py-1 text-[11px] text-[#666560] transition hover:bg-black/[0.06] hover:text-[#141413]"
                >
                  保持当前草图
                </button>
              </div>
            </div>
          )}

          {(() => {
            const wfResolved = resolveWireframeConfig(
              project.productGraph.wireframeTemplateSlug,
              project.productGraph.wireframeConfig
            );
            const sketchConfigMismatch = workflow.hasSketch
              ? detectSketchConfigMismatch(project.sketchSceneJson, wfResolved)
              : { deviceMismatch: false, layoutMismatch: false, hasMismatch: false };
            return (
          <div
            data-hidesign-top-region="sketch-toolbar"
            className="flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 border-b border-black/[0.06] bg-[#fafaf9] px-3.5 py-1.5 text-[12px]"
          >
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
              <div className="flex flex-wrap items-center gap-1">
                <span className="mr-0.5 whitespace-nowrap text-[11.5px] text-[#8e8d87]">
                  {isEn ? 'Style' : '线框样式'}
                </span>
                <WireframeStyleSelector
                  templates={wireframeTemplates}
                  activeSlug={wfResolved.styleSlug}
                  onSelect={onSelectWireframeTemplate}
                  disabled={!canWriteProject}
                />
              </div>

              <span aria-hidden="true" className="mx-0.5 hidden h-3.5 w-px bg-black/[0.09] sm:inline-block" />

              <div
                role="group"
                aria-label="线框目标设备"
                data-hidesign-wireframe-device-group="true"
                className="flex items-center gap-1"
              >
                <span className="text-[11px] text-[#8e8d87]">设备</span>
                <div className="inline-flex h-7 items-center gap-0.5 rounded-[6px] border border-black/[0.08] bg-black/[0.03] p-[2px]">
                  {WIREFRAME_DEVICE_OPTIONS.map((opt) => {
                    const active = wfResolved.requestedDevice === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={!canWriteProject}
                        title={canWriteProject ? opt.description : `${opt.description}（只读）`}
                        aria-pressed={active}
                        data-hidesign-wireframe-device={opt.id}
                        onClick={() => {
                          if (canWriteProject) onChangeWireframeConfig?.({ device: opt.id });
                        }}
                        className={`inline-flex h-full items-center whitespace-nowrap rounded-[3px] px-1.5 text-[11px] leading-tight transition focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-black/25 disabled:cursor-not-allowed disabled:opacity-60 ${
                          active
                            ? 'bg-white font-medium text-[#141413] shadow-[0_1px_2px_rgba(20,20,19,0.08)]'
                            : 'cursor-pointer text-[#666560] hover:text-[#141413] disabled:hover:text-[#666560]'
                        }`}
                      >
                        {opt.shortLabel}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div
                role="group"
                aria-label="线框页面组织"
                data-hidesign-wireframe-layout-group="true"
                className="flex items-center gap-1"
              >
                <span className="text-[11px] text-[#8e8d87]">布局</span>
                <div className="inline-flex h-7 items-center gap-0.5 rounded-[6px] border border-black/[0.08] bg-black/[0.03] p-[2px]">
                  {WIREFRAME_LAYOUT_OPTIONS.map((opt) => {
                    const active = wfResolved.requestedLayout === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={!canWriteProject}
                        title={canWriteProject ? opt.description : `${opt.description}（只读）`}
                        aria-pressed={active}
                        data-hidesign-wireframe-layout={opt.id}
                        onClick={() => {
                          if (canWriteProject) onChangeWireframeConfig?.({ layout: opt.id });
                        }}
                        className={`inline-flex h-full items-center whitespace-nowrap rounded-[3px] px-1.5 text-[11px] leading-tight transition focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-black/25 disabled:cursor-not-allowed disabled:opacity-60 ${
                          active
                            ? 'bg-white font-medium text-[#141413] shadow-[0_1px_2px_rgba(20,20,19,0.08)]'
                            : 'cursor-pointer text-[#666560] hover:text-[#141413] disabled:hover:text-[#666560]'
                        }`}
                      >
                        {isEn && opt.id === 'multi-flow' ? 'Multi-Screen' : opt.shortLabel}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              {canWriteProject && onCreateResource && selectedSketchElementIds.length > 0 && (
                <button
                  type="button"
                  disabled={savingStencil}
                  data-save-sketch-stencil="true"
                  onClick={() => void handleSaveSelectedSketchAsStencil()}
                  className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.12] bg-white px-2.5 text-[11.5px] font-medium text-[#141413] transition hover:border-black/[0.28] disabled:opacity-40"
                >
                  <Package className="h-3 w-3 shrink-0" />
                  <span>{savingStencil ? '保存中...' : '存入模具库'}</span>
                </button>
              )}
              {!canWriteProject ? (
                <span
                  data-sketch-readonly-badge="true"
                  className="inline-flex h-7 items-center rounded-[6px] border border-black/[0.08] bg-white px-2 text-[11px] text-[#68665f]"
                >
                  只读画布
                </span>
              ) : isLiveModel ? (
                <button
                  type="button"
                  disabled={agentBusy}
                  data-hidesign-sketch-config-mismatch={
                    sketchConfigMismatch.hasMismatch ? 'true' : undefined
                  }
                  onClick={() => void onGenerateWireframeSketch()}
                  title={
                    workflow.hasSketch
                      ? isEn
                        ? 'Regenerate wireframe with current style, device & layout settings'
                        : '按当前样式、设备与布局配置重新生成线框'
                      : undefined
                  }
                  className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border px-2.5 text-[11.5px] font-medium transition disabled:opacity-40 ${
                    sketchConfigMismatch.hasMismatch
                      ? 'border-transparent bg-[#141413] text-white hover:bg-[#2b2b28]'
                      : 'border-black/[0.12] bg-white text-[#141413] hover:border-black/[0.28]'
                  }`}
                >
                  {sketchConfigMismatch.hasMismatch ? (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
                      title={
                        isEn
                          ? 'Canvas device/layout differs from selected toolbar config'
                          : '当前画布设备或屏数与所选配置不同'
                      }
                    />
                  ) : (
                    <LayoutGrid className="h-3 w-3 shrink-0" />
                  )}
                  <span>
                    {agentBusy
                      ? '生成中...'
                      : workflow.hasSketch
                        ? isEn
                          ? 'Regenerate'
                          : '按当前配置重新生成'
                        : isEn
                          ? 'Generate'
                          : '生成线框'}
                  </span>
                </button>
              ) : (
                <InfoTip
                  size="xs"
                  label="草图模式说明"
                  content="当前未配置模型，可直接手绘或插入框架；配置模型后可按想法与设备/布局配置自动生成线框。"
                />
              )}
            </div>
          </div>
            );
          })()}

          <div className="relative flex-1 min-h-0 p-2">
            <SketchCanvasHost
              key={project.id}
              projectId={project.id}
              previewRevision={sketchPreviewRevision}
              deferCanvasMount={isHydratingSummary}
              summaryElementCount={workflow.sketchElementCount}
              onSelectedElementIdsChange={onSelectedSketchElementsChange}
              onReadySelectionReader={onRegisterSketchSelectionReader}
              stencilResources={sketchStencilResources}
              scene={sketchScene}
              sceneRevision={sketchRevision}
              onSceneChange={!isHydratingSummary && canWriteProject ? onSketchSceneChange : undefined}
              onSave={!isHydratingSummary && canWriteProject ? onSaveSketch : undefined}
              hideSendToAgentButton={true}
              onReadyExporter={handleReadySketchExporter}
              saving={saving}
              sendingToAgent={agentBusy}
              readOnly={!canWriteProject}
              isCollaborating={hasCollabPeers}
              collaborators={sketchCollaborators}
              collabCursorStore={collabCursorStore}
              onPointerUpdate={
                sketchCollaborators.length > 0 && onSendCollabCursor
                  ? handleSketchPointerUpdate
                  : undefined
              }
              onLiveElementsDelta={
                canWriteProject && hasCollabPeers && onSendSketchOps
                  ? handleSketchLiveDelta
                  : undefined
              }
              onRemoteSketchApplied={onRemoteSketchApplied}
            />
            {Boolean(agentStage) && (
              <div
                data-hidesign-bottom-dock="workspace-activity-pill"
                className="pointer-events-auto absolute bottom-4 left-1/2 z-30 flex max-w-[calc(100%-160px)] -translate-x-1/2 items-center gap-2 rounded-full border border-black/[0.1] bg-white/95 px-3 py-1.5 text-[11.5px] text-[#141413] shadow-[0_8px_24px_rgba(20,20,19,0.12)] backdrop-blur-md"
              >
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#141413]" />
                <span className="max-w-[220px] truncate">
                  {agentStatusLabel ? t(agentStatusLabel) : tx('HiDesign 正在处理...', 'HiDesign is working...')}
                </span>
                {canWriteProject && onStopAgent && (
                  <button
                    type="button"
                    onClick={onStopAgent}
                    className="shrink-0 rounded-full bg-black/[0.06] px-2 py-0.5 text-[10.5px] font-medium text-[#575652] transition hover:bg-black/[0.12] hover:text-[#141413]"
                  >
                    停止
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Unified Docked Sketch Action Bar (mirrors Idea's clean spatial grammar) */}
          {(() => {
            const protoNeedsSketchSync =
              workflow.hasPrototype &&
              workflow.prototypeStaleFromSketch &&
              !workflow.prototypeDriftDismissed;
            const protoNeedsOnlyIdeaSync =
              workflow.hasPrototype &&
              !workflow.prototypeStaleFromSketch &&
              workflow.prototypeStaleFromIdea &&
              !workflow.prototypeDriftDismissed;

            return (
          <div
            data-hidesign-bottom-dock="sketch-action-bar"
            className="od-safe-pb-2_5 flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-black/[0.08] bg-[#fafaf9] px-4 py-2.5 sm:px-6"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-3 text-[11.5px] text-[#666560]">
              <button
                type="button"
                onClick={() => onChangeStage('idea')}
                className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.09] bg-white px-2.5 py-1 text-[11.5px] text-[#3d3d3a] transition hover:border-black/[0.24] hover:text-[#141413]"
                title="返回「1 想法」修改简报、方向或功能（当前草图会完整保留）"
              >
                <ArrowLeft className="h-3 w-3" />
                <span>返回想法</span>
              </button>

              {!workflow.hasSketch ? (
                <span className="truncate text-[#8a8880]">空白画布</span>
              ) : workflow.showSketchSyncBanner ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-medium text-amber-900">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                  <span>
                    {isEn
                      ? `Wireframe on earlier brief · ${workflow.sketchElementCount} ${workflow.sketchElementCount === 1 ? 'element' : 'elements'}`
                      : `草图基于旧想法 · ${workflow.sketchElementCount} 元素`}
                  </span>
                </span>
              ) : protoNeedsSketchSync ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-medium text-amber-900">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                  <span>
                    {isEn
                      ? `Wireframe edited (${workflow.sketchElementCount} ${workflow.sketchElementCount === 1 ? 'element' : 'elements'}) · Prototype (${workflow.prototypeScreenCount} ${workflow.prototypeScreenCount === 1 ? 'page' : 'pages'}) out of sync`
                      : `草图已修改（${workflow.sketchElementCount} 元素）· 原型（${workflow.prototypeScreenCount} 页）待同步`}
                  </span>
                </span>
              ) : protoNeedsOnlyIdeaSync ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[11px] font-medium text-amber-900">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                  <span>
                    {isEn
                      ? `Wireframe · ${workflow.sketchElementCount} ${workflow.sketchElementCount === 1 ? 'element' : 'elements'} · Prototype out of sync with Brief`
                      : `草图 · ${workflow.sketchElementCount} 元素 · 原型待同步新想法`}
                  </span>
                </span>
              ) : workflow.hasPrototype ? (
                project.stageSync?.prototypeSyncedSketchRev !== undefined ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#15803d]" />
                    <span>
                      {isEn
                        ? `Wireframe · ${workflow.sketchElementCount} ${workflow.sketchElementCount === 1 ? 'element' : 'elements'} · Synced with ${workflow.prototypeScreenCount}-page prototype`
                        : `草图 · ${workflow.sketchElementCount} 元素 · 已与 ${workflow.prototypeScreenCount} 页原型同步`}
                    </span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#9b9a94]" />
                    <span>
                      {isEn
                        ? `Wireframe · ${workflow.sketchElementCount} ${workflow.sketchElementCount === 1 ? 'element' : 'elements'} · ${workflow.prototypeScreenCount}-page prototype ready`
                        : `草图 · ${workflow.sketchElementCount} 元素 · 已有 ${workflow.prototypeScreenCount} 页原型`}
                    </span>
                  </span>
                )
              ) : (
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#15803d]" />
                  <span>
                    {isEn
                      ? `Wireframe · ${workflow.sketchElementCount} ${workflow.sketchElementCount === 1 ? 'element' : 'elements'}`
                      : `草图 · ${workflow.sketchElementCount} 元素`}
                  </span>
                </span>
              )}

              {selectedSketchElementIds.length > 0 && (
                <span
                  data-hidesign-sketch-selection-pill="true"
                  className="inline-flex items-center gap-1 rounded-full border border-black/[0.1] bg-white px-2.5 py-0.5 text-[11px] font-medium text-[#141413]"
                  title="对话改稿将自动优先针对框选元素局部精修，不覆盖未选中区域"
                >
                  <span>
                    {isEn
                      ? `${selectedSketchElementIds.length} selected · Targeted refine`
                      : `已框选 ${selectedSketchElementIds.length} 项 · 对话优先局部精修`}
                  </span>
                </span>
              )}

              {canWriteProject && sketchFreedrawCounts.total > 0 && onTidyFreedrawSketch && (
                <button
                  type="button"
                  disabled={agentBusy || saving}
                  data-hidesign-tidy-freedraw="true"
                  onClick={() => void onTidyFreedrawSketch(selectedSketchElementIds)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.12] bg-white px-2.5 py-1 text-[11px] font-medium text-[#141413] transition hover:border-black/[0.28] hover:bg-[#f4f3ef] disabled:opacity-40"
                  title="将手绘自由笔迹一键几何识别并规整为 8px 网格对齐的标准线框形状与箭头"
                >
                  <PenTool className="h-3 w-3" />
                  <span>
                    {sketchFreedrawCounts.selected > 0
                      ? isEn
                        ? `Tidy Selected Strokes (${sketchFreedrawCounts.selected})`
                        : `规整选中笔迹 (${sketchFreedrawCounts.selected})`
                      : isEn
                        ? `Tidy Freedraw (${sketchFreedrawCounts.total})`
                        : `规整手绘 (${sketchFreedrawCounts.total})`}
                  </span>
                </button>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2.5">
              {!canWriteProject ? (
                <button
                  type="button"
                  onClick={() => onChangeStage('prototype')}
                  className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                >
                  <span>{workflow.hasPrototype ? '查看原型' : '前往原型'}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              ) : !workflow.hasSketch ? (
                workflow.hasPrototype ? (
                  <button
                    type="button"
                    onClick={() => onChangeStage('prototype')}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                  >
                    <span>前往已有原型</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  <>
                    {isLiveModel && (
                      <button
                        type="button"
                        disabled={agentBusy}
                        onClick={() => void onSyncPrototypeFromIdea()}
                        className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline disabled:opacity-40"
                      >
                        跳过草图，直接生成原型
                      </button>
                    )}
                    {isLiveModel ? (
                      <button
                        type="button"
                        disabled={agentBusy}
                        onClick={() => void onSyncSketchFromIdea()}
                        className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                      >
                        <LayoutGrid className="h-3.5 w-3.5" />
                        <span>{agentBusy ? '绘制中...' : '按想法生成草图'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onChangeStage('prototype')}
                        className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                      >
                        <span>进入空白原型</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </>
                )
              ) : workflow.showSketchSyncBanner ? (
                <>
                  {isLiveModel && (
                    <button
                      type="button"
                      onClick={() => onChangeStage('prototype')}
                      className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline"
                    >
                      {workflow.hasPrototype ? '仅查看已有原型' : '直接进入原型'}
                    </button>
                  )}
                  {isLiveModel ? (
                    <button
                      type="button"
                      disabled={agentBusy}
                      onClick={() => void onSyncSketchFromIdea()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                      title="更新前会自动将当前草图存入版本历史，可随时恢复"
                    >
                      {agentBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      <span>{agentBusy ? '同步草图中...' : '先按新想法更新草图'}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onChangeStage('prototype')}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                    >
                      <span>{workflow.hasPrototype ? '前往已有原型' : '进入原型手动编写'}</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  )}
                </>
              ) : !workflow.hasPrototype ? (
                isLiveModel ? (
                  <button
                    type="button"
                    disabled={agentBusy || exportingSketchPng}
                    onClick={() => void triggerSketchToPrototype()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                  >
                    {(agentBusy || exportingSketchPng) && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    )}
                    <span>
                      {exportingSketchPng
                        ? '导出草图中...'
                        : agentBusy
                          ? agentStage === 'prototype'
                            ? '生成原型中...'
                            : '草图生成中...'
                          : '按草图生成可交互原型'}
                    </span>
                    {!agentBusy && !exportingSketchPng && <ArrowRight className="h-3.5 w-3.5" />}
                  </button>
                ) : (
                  <>
                    {canManageVault && onOpenModelSettings ? (
                      <button
                        type="button"
                        onClick={onOpenModelSettings}
                        className="text-[12px] text-[#57554e] transition hover:text-[#181715] hover:underline"
                      >
                        配置模型后转换
                      </button>
                    ) : (
                      <span
                        data-vault-readonly-hint="true"
                        className="text-[11.5px] text-[#8a8880]"
                      >
                        联系管理员配置模型后可 AI 转换
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => onChangeStage('prototype')}
                      className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                    >
                      <span>进入原型手动编写</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </>
                )
              ) : protoNeedsSketchSync || protoNeedsOnlyIdeaSync ? (
                <>
                  <button
                    type="button"
                    onClick={() => onChangeStage('prototype')}
                    className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline"
                  >
                    仅查看已有原型
                  </button>
                  <button
                    type="button"
                    disabled={agentBusy || exportingSketchPng}
                    onClick={() =>
                      isLiveModel ? void triggerSketchToPrototype() : onChangeStage('prototype')
                    }
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                    title="更新前会自动将旧版原型存入版本历史，可随时恢复"
                  >
                    {(agentBusy || exportingSketchPng) && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    )}
                    <span>
                      {exportingSketchPng
                        ? '导出草图中...'
                        : agentBusy
                          ? agentStage === 'prototype'
                            ? '同步原型中...'
                            : '草图更新中...'
                          : isLiveModel
                            ? protoNeedsSketchSync
                              ? '按修改后的草图更新原型'
                              : '按新想法与草图更新原型'
                            : '前往原型手动调整'}
                    </span>
                    {!agentBusy && !exportingSketchPng && <ArrowRight className="h-3.5 w-3.5" />}
                  </button>
                </>
              ) : (
                <>
                  {isLiveModel && (
                    <button
                      type="button"
                      disabled={agentBusy || exportingSketchPng}
                      onClick={() => void triggerSketchToPrototype()}
                      className="text-[12px] text-[#666560] transition hover:text-[#141413] hover:underline disabled:opacity-40"
                    >
                      按当前草图重绘原型
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onChangeStage('prototype')}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#141413] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                  >
                    <span>前往已有原型</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </div>
          </div>
            );
          })()}
        </div>
      )}

      {/* ================================================================
          STAGE 3: PROTOTYPE (Single-Row Precision Toolbar + KeepAlive Pool)
         ================================================================ */}
      {stage === 'prototype' && (
        <div className="flex flex-1 min-h-0 flex-col">
          <div
            data-hidesign-top-region="prototype-toolbar"
            className="flex min-h-[38px] w-full flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-black/[0.06] bg-[#fafaf9] px-2.5 py-1"
          >
            {/* Left: Pinned File Tree + History Back/Forward + Scrollable Screen Tabs + Pinned Add Page */}
            <div className="flex min-w-[260px] max-w-full flex-1 items-center gap-1">
              {(() => {
                const toolbarArch = normalizePrototypeArchitecture(
                  project.productGraph.prototypeConfig?.architecture
                );
                const archMismatchHint =
                  toolbarArch === 'single-spa' && screens.length >= 2
                    ? `页面架构已设为单页，当前仍有 ${screens.length} 个独立页面`
                    : toolbarArch === 'multi-page' && screens.length === 1
                      ? '页面架构已设为多页，当前仅 1 个页面'
                      : '';
                const brokenCount = linkScan?.brokenLinks.length || 0;
                const badgeHint = [
                  brokenCount > 0 ? `检测到 ${brokenCount} 处未创建的跨页跳转` : '',
                  archMismatchHint,
                ]
                  .filter(Boolean)
                  .join('；');
                return (
                  <button
                    type="button"
                    onClick={() => setShowFiles((v) => !v)}
                    className={`relative grid h-6 w-6 shrink-0 place-items-center rounded-[5px] transition ${
                      showFiles
                        ? 'bg-[#141413] text-white'
                        : 'text-[#666560] hover:bg-black/[0.05] hover:text-[#141413]'
                    }`}
                    title={badgeHint ? `页面与链接面板（${badgeHint}）` : '页面与链接面板'}
                  >
                    <FolderTree className="h-3.5 w-3.5" />
                    {badgeHint && !showFiles && (
                      <span
                        data-hidesign-pages-indicator="true"
                        className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-amber-500"
                        title={badgeHint}
                      />
                    )}
                  </button>
                );
              })()}

              {(screens.length > 1 || navHistory.length > 1) && (
                <div className="inline-flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    disabled={navIndex <= 0}
                    onClick={() => navigateHistory('back')}
                    title="返回上一页"
                    aria-label="返回上一页"
                    className="grid h-6 w-6 place-items-center rounded-[5px] text-[#666560] transition hover:bg-black/[0.05] hover:text-[#141413] disabled:opacity-30"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={navIndex < 0 || navIndex >= navHistory.length - 1}
                    onClick={() => navigateHistory('forward')}
                    title="前进下一页"
                    aria-label="前进下一页"
                    className="grid h-6 w-6 place-items-center rounded-[5px] text-[#666560] transition hover:bg-black/[0.05] hover:text-[#141413] disabled:opacity-30"
                  >
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              <span className="h-3.5 w-px shrink-0 bg-black/[0.08]" />

              <div
                ref={screenTabsRef}
                className="no-scrollbar -my-1 -ml-1 flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-1 py-1 scroll-px-1"
              >
                {screens.map((scr) => {
                  const active = !inspectMetaFile && scr.filePath === activeFilePath;
                  const isEntry = scr.filePath === entryFilePath;
                  const tabOpenComments = openComments.filter((c) => c.filePath === scr.filePath).length;
                  return (
                    <button
                      key={scr.filePath}
                      type="button"
                      onClick={() => requestSwitchScreenFile(scr.filePath)}
                      aria-current={active ? 'page' : undefined}
                      title={`${scr.title || scr.filePath} (${scr.filePath})${isEntry ? ' · 入口页' : ''}`}
                      className={`inline-flex h-[26px] shrink-0 items-center gap-1 whitespace-nowrap rounded-[5px] border px-2 text-[12px] transition ${
                        active
                          ? 'border-black/[0.08] bg-white font-medium text-[#141413] shadow-[0_1px_2px_rgba(20,20,19,0.06)]'
                          : 'border-transparent text-[#666560] hover:text-[#141413]'
                      }`}
                    >
                      {isEntry && screens.length > 1 && (
                        <Home className="h-3 w-3 shrink-0 opacity-60" />
                      )}
                      <span className="max-w-[140px] truncate">
                        <RawText>{scr.title || scr.filePath}</RawText>
                      </span>
                      {tabOpenComments > 0 && (
                        <span className="rounded bg-black/[0.07] px-1 font-mono text-[9.5px] text-[#575652]">
                          {tabOpenComments}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {canWriteProject && (
                <button
                  type="button"
                  disabled={agentBusy}
                  onClick={() => {
                    setAddingScreen((v) => !v);
                    setNewScreenFilePathEdited(false);
                  }}
                  className={`grid h-6 w-6 shrink-0 place-items-center rounded-[5px] transition disabled:opacity-35 ${
                    addingScreen
                      ? 'bg-[#141413] text-white'
                      : 'text-[#8e8d87] hover:bg-black/[0.05] hover:text-[#141413]'
                  }`}
                  title="新建页面"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* Right: Quiet Studio Controls (wraps cleanly on narrow mobile/tablet viewports) */}
            <div className="flex max-w-full flex-wrap items-center gap-1">
              {canWriteProject && (canUndo || canRedo) && (
                <>
                  <button
                    type="button"
                    disabled={!canUndo}
                    onClick={handleUndo}
                    title="撤销 (⌘Z)"
                    className="grid h-6 w-6 place-items-center rounded-[5px] text-[#666560] hover:bg-black/[0.05] hover:text-[#141413] disabled:opacity-30"
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={!canRedo}
                    onClick={handleRedo}
                    title="重做 (⇧⌘Z)"
                    className="grid h-6 w-6 place-items-center rounded-[5px] text-[#666560] hover:bg-black/[0.05] hover:text-[#141413] disabled:opacity-30"
                  >
                    <Redo2 className="h-3.5 w-3.5" />
                  </button>
                  <span className="h-3.5 w-px bg-black/[0.08]" />
                </>
              )}

              {/* Orthogonal View State Custom Popover (no native <select>; pure transient preview state) */}
              <div ref={stateMenuRef} className="relative">
                <button
                  type="button"
                  disabled={!hasPrototypeFiles}
                  onClick={() => setStateMenuOpen((v) => !v)}
                  aria-haspopup="menu"
                  aria-expanded={stateMenuOpen}
                  aria-label="预览视图态"
                  title={
                    hasPrototypeFiles
                      ? '切换原型视图生命周期态（不影响主题明暗）'
                      : '请先生成或创建页面后预览视图态'
                  }
                  className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-[5px] px-1.5 text-[11.5px] transition disabled:cursor-not-allowed disabled:opacity-35 ${
                    viewState !== 'populated'
                      ? 'bg-[#141413] font-medium text-white'
                      : 'text-[#575652] hover:bg-black/[0.05] hover:text-[#141413]'
                  }`}
                >
                  {renderViewStateIcon(viewState, 'h-3 w-3 shrink-0')}
                  <span className="whitespace-nowrap">
                    {VIEW_STATES.find((m) => m.id === viewState)?.label || '正常态'}
                  </span>
                  {hasPrototypeFiles && viewState !== 'populated' && (
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        isCurrentViewStateNative ? 'bg-emerald-300' : 'bg-amber-300'
                      }`}
                    />
                  )}
                  <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
                </button>
                {stateMenuOpen && hasPrototypeFiles && (
                  <div
                    ref={stateMenuPanelRef}
                    role="menu"
                    style={stateMenuShiftX ? { transform: `translateX(${stateMenuShiftX}px)` } : undefined}
                    className="absolute left-0 top-full z-40 mt-1.5 min-w-52 max-w-[calc(100vw-24px)] w-max whitespace-nowrap rounded-[9px] border border-black/[0.1] bg-white p-1 text-[12px] shadow-[0_12px_32px_rgba(20,20,19,0.14)] xl:left-auto xl:right-0"
                  >
                    <div className="flex items-center justify-between px-2 py-1 text-[10px] text-[#8e8d87]">
                      <span>页面视图态</span>
                      <span className="inline-flex items-center gap-1">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> 原生
                        <span className="ml-1 h-1.5 w-1.5 rounded-full bg-black/20" /> 兜底
                      </span>
                    </div>
                    {VIEW_STATES.map((st) => {
                      const isNative =
                        st.id === 'populated' || Boolean(activeScreenCaps?.nativeStates[st.id]);
                      const isSelected = viewState === st.id;
                      return (
                        <button
                          key={st.id}
                          role="menuitemradio"
                          aria-checked={isSelected}
                          type="button"
                          onClick={() => {
                            setViewState(st.id);
                            setStateMenuOpen(false);
                          }}
                          className={`flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left transition ${
                            isSelected
                              ? 'bg-[#141413] text-white'
                              : 'text-[#141413] hover:bg-[#f4f4f2]'
                          }`}
                        >
                          {renderViewStateIcon(st.id, 'h-3.5 w-3.5 shrink-0')}
                          <div className="min-w-0 flex-1">
                            <div className="text-[11.5px] font-medium leading-tight">{st.label}</div>
                            <div
                              className={`truncate text-[10px] ${
                                isSelected ? 'text-white/70' : 'text-[#8e8d87]'
                              }`}
                            >
                              {st.description}
                            </div>
                          </div>
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              isNative
                                ? isSelected
                                  ? 'bg-emerald-300'
                                  : 'bg-emerald-500'
                                : isSelected
                                  ? 'bg-white/40'
                                  : 'bg-black/20'
                            }`}
                            title={isNative ? '当前页已实现原生业务态' : '当前页使用系统兜底预览'}
                          />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Independent Theme Polarity Switcher (auto / light / dark — orthogonal to viewState!) */}
              <div
                role="group"
                aria-label="主题明暗极性"
                className={`inline-flex h-6 items-center gap-0.5 rounded-[6px] border border-black/[0.08] bg-black/[0.03] p-[2px] ${
                  !hasPrototypeFiles || !canWriteProject ? 'opacity-45' : ''
                }`}
              >
                {THEME_POLARITY_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={!hasPrototypeFiles || !canWriteProject}
                    onClick={() => handleChangeThemePolarity(opt.id)}
                    title={
                      !canWriteProject
                        ? `主题：${opt.label}（只读角色不可修改）`
                        : `主题：${opt.label}${
                            opt.id === 'auto'
                              ? `（当前规范默认${themeInfo.dsIsNativeDark ? '深色' : '浅色'}）`
                              : ''
                          }`
                    }
                    aria-label={`主题：${opt.label}`}
                    aria-pressed={themePolarity === opt.id}
                    className={`grid h-full w-[18px] place-items-center rounded-[3px] transition disabled:cursor-not-allowed ${
                      themePolarity === opt.id
                        ? 'bg-white text-[#141413] shadow-xs'
                        : 'text-[#8e8d87] hover:text-[#141413] disabled:hover:text-[#8e8d87]'
                    }`}
                  >
                    {opt.id === 'auto' ? (
                      <SunMoon className="h-3 w-3" />
                    ) : opt.id === 'light' ? (
                      <Sun className="h-3 w-3" />
                    ) : (
                      <Moon className="h-3 w-3" />
                    )}
                  </button>
                ))}
              </div>

              <span className="h-3.5 w-px bg-black/[0.08]" />

              <div className="hidden items-center gap-0.5 sm:flex">
                {(
                  [
                    { id: 'desktop', icon: <Monitor className="h-3.5 w-3.5" />, title: '桌面端' },
                    { id: 'tablet', icon: <Tablet className="h-3.5 w-3.5" />, title: '平板' },
                    { id: 'mobile', icon: <Smartphone className="h-3.5 w-3.5" />, title: '移动端' },
                  ] as const
                ).map((v) => {
                  const activeToolbarVp =
                    flowCanvasMode && !explicitViewportSelected ? naturalFlowDevice : viewport;
                  return (
                    <button
                      key={v.id}
                      onClick={() => {
                        setExplicitViewportSelected(true);
                        setViewport(v.id);
                      }}
                      title={v.title}
                      className={`grid h-6 w-6 place-items-center rounded-[5px] transition ${
                        activeToolbarVp === v.id
                          ? 'bg-black/[0.08] text-[#141413]'
                          : 'text-[#8e8d87] hover:bg-black/[0.04] hover:text-[#141413]'
                      }`}
                    >
                      {v.icon}
                    </button>
                  );
                })}
              </div>

              <span className="hidden h-3.5 w-px bg-black/[0.08] sm:block" />

              <button
                type="button"
                aria-pressed={flowCanvasMode && !inspectMetaFile}
                data-hidesign-flow-canvas-toggle="true"
                disabled={!hasPrototypeFiles}
                onClick={() => {
                  if (hasUnsavedCodeEdits) {
                    setPendingCodeLeave({ kind: 'close-code' });
                    return;
                  }
                  const returningFromMetaInspect = Boolean(inspectMetaFile);
                  if (editMode) flushPendingManualEdit();
                  setEditMode(false);
                  setDrawOverlayOpen(false);
                  setCommentMode(false);
                  setActivePinId(null);
                  setPendingPin(null);
                  setShowTweaks(false);
                  setShowCode(false);
                  setInspectMetaFile(null);
                  setFlowCanvasMode((v) => (returningFromMetaInspect ? true : !v));
                }}
                title="多页流程画布（展示跨页跳转连线与无效链接）"
                className={`inline-flex h-6 items-center gap-1 rounded-[5px] px-2 text-[11.5px] transition disabled:opacity-35 ${
                  flowCanvasMode && !inspectMetaFile
                    ? 'bg-[#141413] font-medium text-white'
                    : 'text-[#575652] hover:bg-black/[0.05] hover:text-[#141413]'
                }`}
              >
                <Workflow className="h-3.5 w-3.5" />
                <span>全景流</span>
                {linkScan && linkScan.brokenLinks.length > 0 && (
                  <span
                    className={`rounded px-1 font-mono text-[9.5px] ${
                      flowCanvasMode && !inspectMetaFile
                        ? 'bg-orange-500 text-white'
                        : 'bg-orange-100 text-orange-900'
                    }`}
                  >
                    !{linkScan.brokenLinks.length}
                  </span>
                )}
              </button>

              {canWriteProject && (
                <button
                  type="button"
                  aria-pressed={editMode}
                  title="可视化直改"
                  disabled={!hasPrototypeFiles}
                  onClick={() => {
                    if (hasUnsavedCodeEdits) {
                      setPendingCodeLeave({ kind: 'close-code' });
                      return;
                    }
                    if (editMode) flushPendingManualEdit();
                    if (typeof window !== 'undefined' && window.innerWidth < 768) {
                      setShowFiles(false);
                    }
                    setFlowCanvasMode(false);
                    setDrawOverlayOpen(false);
                    setCommentMode(false);
                    setActivePinId(null);
                    setPendingPin(null);
                    setShowTweaks(false);
                    setShowCode(false);
                    setInspectMetaFile(null);
                    setEditMode((v) => !v);
                  }}
                  className={`inline-flex h-6 items-center gap-1 rounded-[5px] px-2 text-[11.5px] transition disabled:opacity-35 ${
                    editMode
                      ? 'bg-[#141413] font-medium text-white'
                      : 'text-[#575652] hover:bg-black/[0.05] hover:text-[#141413]'
                  }`}
                >
                  <MousePointerClick className="h-3.5 w-3.5" />
                  <span>直改</span>
                </button>
              )}

              <button
                type="button"
                aria-pressed={commentMode}
                disabled={!hasPrototypeFiles}
                onClick={() => {
                  if (hasUnsavedCodeEdits) {
                    setPendingCodeLeave({ kind: 'close-code' });
                    return;
                  }
                  if (editMode) flushPendingManualEdit();
                  if (typeof window !== 'undefined' && window.innerWidth < 768) {
                    setShowFiles(false);
                  }
                  setEditMode(false);
                  setFlowCanvasMode(false);
                  setDrawOverlayOpen(false);
                  setShowCode(false);
                  setInspectMetaFile(null);
                  setCommentMode((v) => !v);
                  setShowPins(true);
                }}
                className={`inline-flex h-6 items-center gap-1 rounded-[5px] px-2 text-[11.5px] transition disabled:opacity-35 ${
                  commentMode
                    ? 'bg-[#141413] font-medium text-white'
                    : 'text-[#575652] hover:bg-black/[0.05] hover:text-[#141413]'
                }`}
                title="点击元素插入评论图钉"
              >
                <MessageCircle className="h-3.5 w-3.5" />
                <span>图钉</span>
                {openComments.length > 0 && (
                  <span className="rounded bg-black/[0.08] px-1 font-mono text-[10px]">
                    {openComments.length}
                  </span>
                )}
              </button>

              {canWriteProject && (
                <button
                  type="button"
                  aria-pressed={drawOverlayOpen}
                  title="圈选标注"
                  disabled={!hasPrototypeFiles}
                  onClick={() => {
                    if (hasUnsavedCodeEdits) {
                      setPendingCodeLeave({ kind: 'close-code' });
                      return;
                    }
                    if (editMode) flushPendingManualEdit();
                    if (typeof window !== 'undefined' && window.innerWidth < 768) {
                      setShowFiles(false);
                    }
                    setEditMode(false);
                    setFlowCanvasMode(false);
                    setCommentMode(false);
                    setActivePinId(null);
                    setPendingPin(null);
                    setShowCode(false);
                    setInspectMetaFile(null);
                    setDrawOverlayOpen((v) => !v);
                  }}
                  className={`inline-flex h-6 items-center gap-1 rounded-[5px] px-2 text-[11.5px] transition disabled:opacity-35 ${
                    drawOverlayOpen
                      ? 'bg-[#141413] font-medium text-white'
                      : 'text-[#575652] hover:bg-black/[0.05] hover:text-[#141413]'
                  }`}
                >
                  <PenTool className="h-3.5 w-3.5" />
                  <span>圈选</span>
                </button>
              )}

              <span className="h-3.5 w-px bg-black/[0.08]" />

              {canWriteProject && (
                <button
                  onClick={() => {
                    if (hasUnsavedCodeEdits) {
                      setPendingCodeLeave({ kind: 'close-code' });
                      return;
                    }
                    if (editMode) flushPendingManualEdit();
                    if (typeof window !== 'undefined' && window.innerWidth < 768) {
                      setShowFiles(false);
                    }
                    setEditMode(false);
                    setDrawOverlayOpen(false);
                    setCommentMode(false);
                    setActivePinId(null);
                    setPendingPin(null);
                    setShowCode(false);
                    setInspectMetaFile(null);
                    setShowTweaks((v) => !v);
                  }}
                  className={`grid h-6 w-6 place-items-center rounded-[5px] transition ${
                    showTweaks
                      ? 'bg-[#141413] text-white'
                      : 'text-[#666560] hover:bg-black/[0.05] hover:text-[#141413]'
                  }`}
                  title="外观微调 (Tweaks)"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                </button>
              )}

              <button
                type="button"
                disabled={!hasPrototypeFiles}
                onClick={() => {
                  if (hasUnsavedCodeEdits) {
                    setPendingCodeLeave({ kind: 'close-code' });
                    return;
                  }
                  handleCloseEditMode();
                  setDrawOverlayOpen(false);
                  setCommentMode(false);
                  setActivePinId(null);
                  setPendingPin(null);
                  setShowTweaks(false);
                  setShowCode(false);
                  setInspectMetaFile(null);
                  setDeckStateMenuOpen(false);
                  setDeckMode(true);
                }}
                className="grid h-6 w-6 place-items-center rounded-[5px] text-[#666560] transition hover:bg-black/[0.05] hover:text-[#141413] disabled:opacity-35"
                title="全屏演示 (←/→ 切页)"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>

              <button
                disabled={!hasPrototypeFiles}
                onClick={() => {
                  if (showCode) {
                    requestCloseCodeEditor();
                    return;
                  }
                  if (editMode) flushPendingManualEdit();
                  if (typeof window !== 'undefined' && window.innerWidth < 768) {
                    setShowFiles(false);
                  }
                  setInspectMetaFile(null);
                  setFlowCanvasMode(false);
                  setEditMode(false);
                  setDrawOverlayOpen(false);
                  setCommentMode(false);
                  setActivePinId(null);
                  setPendingPin(null);
                  setShowTweaks(false);
                  setShowCode(true);
                }}
                className={`grid h-6 w-6 place-items-center rounded-[5px] transition disabled:opacity-35 ${
                  showCode
                    ? 'bg-[#141413] text-white'
                    : 'text-[#666560] hover:bg-black/[0.05] hover:text-[#141413]'
                }`}
                title={canWriteProject ? '编辑 HTML 源码' : '查看 HTML 源码（只读）'}
              >
                <Code2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Dedicated Non-Clipping New Page Bar (never squeezed by File Explorer or screen tabs) */}
          {canWriteProject && addingScreen && (
            <form
              data-hidesign-top-region="prototype-new-page"
              onSubmit={handleSubmitNewScreen}
              className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-white px-3 py-1.5 text-[12px]"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="shrink-0 text-[11.5px] font-medium text-[#575652]">新建页面</span>
                <input
                  autoFocus
                  value={newScreenTitle}
                  onChange={(e) => {
                    const nextTitle = e.target.value;
                    setNewScreenTitle(nextTitle);
                    if (!newScreenFilePathEdited) {
                      setNewScreenFilePathDraft(
                        nextTitle.trim() ? generateSafeScreenFilePath(nextTitle, project.files) : ''
                      );
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setAddingScreen(false);
                  }}
                  placeholder="页面名称（如 订单详情 / 设置）"
                  className="h-7 w-48 rounded-[6px] border border-black/[0.18] bg-[#fafaf9] px-2.5 text-[12px] text-[#141413] outline-none focus:border-black/[0.35] focus:bg-white"
                />
                <input
                  value={newScreenFilePathDraft}
                  onChange={(e) => {
                    setNewScreenFilePathDraft(e.target.value);
                    setNewScreenFilePathEdited(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setAddingScreen(false);
                  }}
                  placeholder={hasPrototypeFiles ? 'detail.html' : 'index.html'}
                  aria-label="页面文件名"
                  className="h-7 w-36 rounded-[6px] border border-black/[0.12] bg-[#fafaf9] px-2 font-mono text-[11.5px] text-[#3d3d3a] outline-none focus:border-black/[0.35] focus:bg-white"
                />
                <div className="inline-flex shrink-0 items-center gap-1">
                  <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap text-[11.5px] text-[#57554e] select-none">
                    <input
                      type="checkbox"
                      checked={newScreenGenerateAi}
                      onChange={(e) => setNewScreenGenerateAi(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[#181715]"
                    />
                    <span>自动填充</span>
                  </label>
                  <InfoTip
                    size="xs"
                    label="自动填充说明"
                    content="勾选后自动基于项目简报编写本页内容；取消则仅创建空白页。"
                  />
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="submit"
                  disabled={agentBusy || !newScreenTitle.trim()}
                  className="rounded-[6px] bg-[#141413] px-3 py-1 text-[11.5px] font-medium text-white hover:bg-[#2b2b28] disabled:opacity-40"
                >
                  {agentBusy ? '处理中...' : '添加页面'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddingScreen(false);
                    setNewScreenFilePathEdited(false);
                  }}
                  className="rounded-[6px] px-2 py-1 text-[11.5px] text-[#666560] hover:bg-black/[0.04] hover:text-[#141413]"
                >
                  取消
                </button>
              </div>
            </form>
          )}

          {/* Lightweight Non-Populated View State Notice Bar */}
          {hasPrototypeFiles && viewState !== 'populated' && !showCode && !inspectMetaFile && (
            <div
              data-hidesign-top-region="prototype-view-state-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.07] bg-[#f8f8f6] px-3.5 py-1.5 text-[11.5px] text-[#3d3d3a]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    isCurrentViewStateNative ? 'bg-emerald-500' : 'bg-amber-500'
                  }`}
                />
                <span>
                  {isEn ? (
                    <>
                      Previewing{' '}
                      <strong className="font-medium text-[#141413]">
                        {t(VIEW_STATES.find((m) => m.id === viewState)?.label || '')}
                      </strong>
                      <span className="ml-1.5 text-[#666560]">
                        ({isCurrentViewStateNative ? 'Native screen state' : 'Fallback preview · screen has not implemented this state yet'})
                      </span>
                    </>
                  ) : (
                    <>
                      正在预览 <strong className="font-medium text-[#141413]">{VIEW_STATES.find((m) => m.id === viewState)?.label}</strong>
                      <span className="ml-1.5 text-[#666560]">
                        （{isCurrentViewStateNative ? '当前页原生业务态' : '系统兜底预览 · 当前页尚未编写该业务态'}）
                      </span>
                    </>
                  )}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {canWriteProject && !isCurrentViewStateNative && isLiveModel && onFillMissingStatesWithAi && (
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={() => {
                      const missing = (['empty', 'loading', 'error'] as PrototypeViewState[]).filter(
                        (s) => !activeScreenCaps?.nativeStates[s]
                      );
                      onFillMissingStatesWithAi(missing.length > 0 ? missing : [viewState]);
                    }}
                    className="rounded-[5px] border border-transparent bg-[#141413] px-2.5 py-0.5 text-[11px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                  >
                    {agentBusy ? '处理中...' : '让 AI 补全真实业务态'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setViewState('populated')}
                  className="rounded-[5px] border border-black/[0.12] bg-white px-2 py-0.5 text-[11px] text-[#3d3d3a] hover:border-black/[0.26] hover:text-[#141413]"
                >
                  返回正常态
                </button>
              </div>
            </div>
          )}

          {/* Unsaved Code Editor Confirmation Strip */}
          {canWriteProject && pendingCodeLeave && (
            <div
              data-hidesign-top-region="prototype-unsaved-code-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3.5 py-1.5 text-[11.5px] text-amber-950"
            >
              <span>
                {isEn
                  ? `Unsaved HTML edits in ${activeFilePath} — leaving without saving will discard changes.`
                  : `当前页面源码（${activeFilePath}）有未保存修改，切换将丢失更改。`}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    commitWithHistory(
                      codeDraft,
                      isEn
                        ? `Manual HTML edit (${activeFilePath})`
                        : `手写源码更新 (${activeFilePath})`,
                      codeSyncRef.current.baseHtml
                    );
                    const pending = pendingCodeLeave;
                    setPendingCodeLeave(null);
                    executePendingCodeLeave(pending);
                  }}
                  className="rounded-[5px] border border-transparent bg-[#141413] px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-[#2b2b28]"
                >
                  保存并继续
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const pending = pendingCodeLeave;
                    codeSyncRef.current.baseHtml = rawHtml;
                    setCodeDraft(rawHtml);
                    setPendingCodeLeave(null);
                    executePendingCodeLeave(pending);
                  }}
                  className="rounded-[5px] border border-amber-300 bg-white px-2.5 py-0.5 text-[11px] text-amber-900 hover:bg-amber-100"
                >
                  放弃修改
                </button>
                <button
                  type="button"
                  onClick={() => setPendingCodeLeave(null)}
                  className="rounded-[5px] border border-transparent px-2 py-0.5 text-[11px] text-amber-800 hover:bg-amber-100/60"
                >
                  取消
                </button>
              </div>
            </div>
          )}

          {/* Upstream Sync Banner when Idea or Sketch was modified after Prototype was built */}
          {canWriteProject && workflow.showPrototypeSyncBanner && (
            <div
              data-hidesign-top-region="prototype-drift-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/75 px-3.5 py-2 text-[11.5px] text-[#3d3d3a]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                <span>
                  {workflow.prototypeStaleFromIdea && workflow.prototypeStaleFromSketch ? (
                    isEn ? (
                      <>
                        <strong className="font-medium text-[#141413]">&ldquo;01 Brief&rdquo; &amp; &ldquo;02 Wireframe&rdquo; updated</strong>{' '}
                        (changed: {workflow.prototypeIdeaChanges.map((c) => t(c)).join(', ')} &amp; wireframe layout) — prototype is out of sync
                      </>
                    ) : (
                      <>
                        <strong className="font-medium text-[#141413]">「1 想法」与「2 草图」均已更新</strong>
                        （修改了：{workflow.prototypeIdeaChanges.join('、')}与草图布局），当前原型尚未同步
                      </>
                    )
                  ) : workflow.prototypeStaleFromSketch ? (
                    isEn ? (
                      <>
                        <strong className="font-medium text-[#141413]">&ldquo;02 Wireframe&rdquo; canvas updated</strong>{' '}
                        ({workflow.sketchElementCount} {workflow.sketchElementCount === 1 ? 'element' : 'elements'}) — prototype is out of sync
                      </>
                    ) : (
                      <>
                        <strong className="font-medium text-[#141413]">「2 草图」画布已有新修改</strong>
                        （{workflow.sketchElementCount} 元素），当前原型尚未同步
                      </>
                    )
                  ) : isEn ? (
                    <>
                      <strong className="font-medium text-[#141413]">&ldquo;01 Brief&rdquo; updated</strong>{' '}
                      (changed: {workflow.prototypeIdeaChanges.map((c) => t(c)).join(', ')}) — prototype still reflects an earlier spec
                    </>
                  ) : (
                    <>
                      <strong className="font-medium text-[#141413]">「1 想法」已更新</strong>
                      （修改了：{workflow.prototypeIdeaChanges.join('、')}），当前原型仍基于旧版方案
                    </>
                  )}
                </span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {workflow.prototypeStaleFromIdea && workflow.showSketchSyncBanner && (
                  <button
                    type="button"
                    onClick={() => onChangeStage('sketch')}
                    className="rounded-[6px] border border-black/[0.1] bg-white px-2.5 py-1 text-[11px] text-[#3d3d3a] transition hover:border-black/[0.25] hover:text-[#141413]"
                  >
                    先去草图同步
                  </button>
                )}
                {isLiveModel ? (
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={() =>
                      void (workflow.prototypeStaleFromSketch
                        ? onSyncPrototypeFromSketch()
                        : onSyncPrototypeFromIdea())
                    }
                    className="rounded-[6px] border border-transparent bg-[#141413] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                    title="更新前会自动将当前原型存入版本历史，可随时回溯"
                  >
                    {agentBusy
                      ? '更新中...'
                      : workflow.prototypeStaleFromIdea && workflow.prototypeStaleFromSketch
                        ? '按最新方案与草图更新原型'
                        : workflow.prototypeStaleFromSketch
                          ? '按最新草图更新原型'
                          : '按最新想法更新原型'}
                  </button>
                ) : canManageVault && onOpenModelSettings ? (
                  <button
                    type="button"
                    onClick={onOpenModelSettings}
                    className="rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#2e2c29]"
                  >
                    配置模型后同步
                  </button>
                ) : (
                  <span
                    data-vault-readonly-hint="true"
                    className="text-[11px] text-[#68665f]"
                  >
                    请联系管理员配置模型
                  </span>
                )}
                <button
                  type="button"
                  onClick={onDismissPrototypeDrift}
                  className="rounded-[6px] px-2 py-1 text-[11px] text-[#666560] transition hover:bg-black/[0.06] hover:text-[#141413]"
                >
                  暂不更新
                </button>
              </div>
            </div>
          )}

          {/* Soft Design-System Switched Strip (tokens already hot-swapped live; offers optional full AI component restyle) */}
          {canWriteProject && workflow.showPrototypeDesignSystemBanner && (
            <div
              data-hidesign-top-region="prototype-ds-sync-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.08] bg-[#f7f6f2] px-3.5 py-2 text-[11.5px] text-[#3d3d3a]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#15803d]" />
                <span>
                  {isEn ? (
                    <>
                      Switched to{' '}
                      <strong className="font-medium text-[#141413]">
                        <RawText>
                          {formatDesignSystemFullName(
                            project.productGraph.designSystemSlug,
                            designSystems,
                            locale
                          )}
                        </RawText>
                      </strong>
                      {' '}— base colors, radius &amp; typography tokens are live; restyle screens to sync component craft &amp; details.
                    </>
                  ) : (
                    <>
                      已切换为「
                      <strong className="font-medium text-[#141413]">
                        <RawText>
                          {formatDesignSystemFullName(
                            project.productGraph.designSystemSlug,
                            designSystems
                          )}
                        </RawText>
                      </strong>
                      」规范：基础配色、圆角与字体变量已实时生效；如需同步组件质感与细节样式，可按新规范重绘页面。
                    </>
                  )}
                </span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {isLiveModel ? (
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={() => void onSyncPrototypeFromIdea()}
                    className="rounded-[6px] border border-transparent bg-[#141413] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                    title="重绘前会自动将当前原型存入版本历史，可随时回溯"
                  >
                    {agentBusy ? '重绘中...' : '按新规范重绘原型'}
                  </button>
                ) : canManageVault && onOpenModelSettings ? (
                  <button
                    type="button"
                    onClick={onOpenModelSettings}
                    className="rounded-[6px] border border-transparent bg-[#181715] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#2e2c29]"
                  >
                    配置模型后重绘
                  </button>
                ) : null}
                {onDismissPrototypeDesignSystemDrift && (
                  <button
                    type="button"
                    onClick={onDismissPrototypeDesignSystemDrift}
                    className="rounded-[6px] px-2 py-1 text-[11px] text-[#666560] transition hover:bg-black/[0.06] hover:text-[#141413]"
                  >
                    仅保留实时变量
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Non-intrusive Resource Library Version Update Prompt (never breaks layout silently) */}
          {canWriteProject && !agentBusy && outdatedProjectResources.length > 0 && onSyncProjectResources && (
            <div
              data-hidesign-resource-update-banner="true"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.07] bg-[#faf9f6] px-3.5 py-1.5 text-[11.5px] text-[#3d3d3a]"
            >
              <div className="flex min-w-0 items-center gap-2">
                <Package className="h-3.5 w-3.5 shrink-0 text-[#575652]" />
                <span className="truncate">
                  {isEn
                    ? `${outdatedProjectResources.length} workspace asset(s) updated (${outdatedProjectResources
                        .map((n) => n.name)
                        .slice(0, 2)
                        .join(', ')}) — historical versions remain locked.`
                    : `空间资源库中有 ${outdatedProjectResources.length} 项引用资产发布了新版（${outdatedProjectResources
                        .map((n) => n.name)
                        .slice(0, 2)
                        .join('、')}），历史快照与锁定分享保持不变`}
                </span>
              </div>
              <button
                type="button"
                disabled={syncingProjectResources}
                data-hidesign-confirm-resource-sync="true"
                onClick={() => {
                  setSyncingProjectResources(true);
                  void Promise.resolve(onSyncProjectResources()).finally(() =>
                    setSyncingProjectResources(false)
                  );
                }}
                className="inline-flex h-6 shrink-0 items-center rounded-[5px] border border-transparent bg-[#181715] px-2.5 text-[11px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-45"
              >
                {syncingProjectResources ? '同步中...' : '同步至新版'}
              </button>
            </div>
          )}

          {/* Dropped Font Target Scope Choice Strip */}
          {canWriteProject && pendingDroppedFont && (
            <div
              data-hidesign-dropped-font-bar="true"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.07] bg-[#faf9f6] px-3.5 py-1.5 text-[11.5px] text-[#181715]"
            >
              <span className="truncate">
                应用字体「<RawText>{pendingDroppedFont.fontFamily}</RawText>」至：
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    applyEditPatchToSource(
                      {
                        id: pendingDroppedFont.targetId,
                        kind: 'set-style',
                        styles: {
                          fontFamily: `"${pendingDroppedFont.fontFamily}", sans-serif`,
                        },
                      },
                      `应用字体 ${pendingDroppedFont.fontFamily}`
                    );
                    setPendingDroppedFont(null);
                  }}
                  className="inline-flex h-6 items-center rounded-[5px] border border-black/[0.12] bg-white px-2 text-[11px] font-medium text-[#181715] hover:border-black/[0.28]"
                >
                  仅当前元素
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onUpdateTweaks(
                      {
                        customFontDisplayUri: pendingDroppedFont.uri,
                        customFontDisplay: pendingDroppedFont.fontFamily,
                      },
                      project.id
                    );
                    setPendingDroppedFont(null);
                  }}
                  className="inline-flex h-6 items-center rounded-[5px] border border-black/[0.12] bg-white px-2 text-[11px] font-medium text-[#181715] hover:border-black/[0.28]"
                >
                  全项目标题字体
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onUpdateTweaks(
                      {
                        customFontBodyUri: pendingDroppedFont.uri,
                        customFontBody: pendingDroppedFont.fontFamily,
                      },
                      project.id
                    );
                    setPendingDroppedFont(null);
                  }}
                  className="inline-flex h-6 items-center rounded-[5px] border border-transparent bg-[#181715] px-2 text-[11px] font-medium text-white hover:bg-[#2e2c29]"
                >
                  全项目正文字体
                </button>
                <button
                  type="button"
                  onClick={() => setPendingDroppedFont(null)}
                  className="grid h-6 w-6 place-items-center rounded-[5px] text-[#68665f] hover:bg-black/[0.05]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Contextual Status Strips */}
          {(editMode || editNotice) && (
            <div
              data-hidesign-top-region="prototype-status-strip"
              className="flex items-center justify-between border-b border-black/[0.06] bg-[#f8f8f7] px-3.5 py-1.5 text-[11.5px] text-[#3d3d3a]"
            >
              {editNotice ? (
                <span>{editNotice}</span>
              ) : (
                <span className="inline-flex items-center gap-1.5">
                  <span>直改模式</span>
                  <InfoTip
                    size="xs"
                    label="直改模式说明"
                    content="点击元素编辑样式，双击原地改文字，按住拖拽位移，支持 ⌘Z 撤销。"
                  />
                </span>
              )}
              {editMode && (
                <button
                  onClick={() => {
                    flushPendingManualEdit();
                    setEditMode(false);
                  }}
                  className="text-[#141413] underline underline-offset-2"
                >
                  完成
                </button>
              )}
            </div>
          )}

          {commentMode && !editMode && (
            <div
              data-hidesign-top-region="prototype-status-strip"
              className="flex items-center justify-between border-b border-black/[0.06] bg-[#f8f8f7] px-3.5 py-1.5 text-[11.5px] text-[#3d3d3a]"
            >
              <span className="inline-flex items-center gap-1.5">
                <span>图钉模式</span>
                <InfoTip
                  size="xs"
                  label="图钉模式说明"
                  content="点击原型内任意元素留评，图钉会自动跟随元素滚动与视口缩放。"
                />
              </span>
              <button
                onClick={() => setCommentMode(false)}
                className="text-[#141413] underline underline-offset-2"
              >
                退出
              </button>
            </div>
          )}

          {!editMode && !commentMode && openComments.length > 0 && (() => {
            const openOnCurrent = openComments.filter(
              (c) => c.filePath === activeFilePath || (!c.filePath && activeFilePath === 'index.html')
            );
            const openOnOthers = openComments.filter(
              (c) => c.filePath !== activeFilePath && !(!c.filePath && activeFilePath === 'index.html')
            );
            const otherScreenCounts = Array.from(
              openOnOthers.reduce((acc, c) => {
                acc.set(c.filePath, (acc.get(c.filePath) || 0) + 1);
                return acc;
              }, new Map<string, number>())
            );
            return (
              <div
                data-hidesign-top-region="prototype-status-strip"
                className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-white px-3.5 py-1.5 text-[11.5px] text-[#575652]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    {screens.length > 1
                      ? `本页 ${openOnCurrent.length} 条 · 其他页 ${openOnOthers.length} 条待处理批注`
                      : `${openComments.length} 条待处理图钉评论`}
                  </span>
                  {otherScreenCounts.slice(0, 3).map(([fp, count]) => {
                    const scrTitle = screens.find((s) => s.filePath === fp)?.title || fp;
                    return (
                      <button
                        key={fp}
                        type="button"
                        onClick={() => requestSwitchScreenFile(fp)}
                        className="rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10.5px] text-[#3d3d3a] hover:bg-black/[0.08]"
                        title={`跳转到 ${fp}`}
                      >
                        <RawText>{scrTitle}</RawText> ({count})
                      </button>
                    );
                  })}
                  <button
                    onClick={() => setShowPins((v) => !v)}
                    className="text-[#8e8d87] hover:text-[#141413]"
                  >
                    {showPins ? '隐藏图钉' : '显示图钉'}
                  </button>
                </div>
                {canWriteProject && (
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={onDigestAllComments}
                    className="rounded-[5px] bg-[#141413] px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-[#2b2b28] disabled:opacity-40"
                  >
                    {agentBusy ? '处理中...' : '批量消化批注'}
                  </button>
                )}
              </div>
            );
          })()}

          {/* Main Prototype Workspace Area */}
          <div
            ref={previewWorkspaceRef}
            className={`od-safe-stage-pad od-landscape-row-workspace relative flex flex-1 min-h-0 flex-col gap-2 overflow-hidden bg-[#efeee9] p-2 ${
              !chatCollapsed
                ? 'sm:max-md:flex-row sm:max-md:gap-2.5 sm:max-md:p-2.5 lg:flex-row lg:gap-2.5 lg:p-2.5'
                : 'sm:flex-row sm:gap-2.5 sm:p-2.5'
            }`}
          >
            {/* Multi-file Pages & Links Explorer Sidebar (floating drawer below xl, docked side-by-side at xl+) */}
            {showFiles && (() => {
              const currentArch = normalizePrototypeArchitecture(
                project.productGraph.prototypeConfig?.architecture
              );
              const effectiveArch = resolveEffectivePrototypeArchitecture(
                project.productGraph,
                activeSketchScreenCount
              );
              const keepSingleFp =
                activeFilePath && activeFilePath in project.files ? activeFilePath : entryFilePath;
              const keepSingleScreen = screens.find((s) => s.filePath === keepSingleFp);
              const keepSingleLabel = keepSingleScreen?.title || keepSingleFp;
              const otherScreensForCollapse = screens.filter((s) => s.filePath !== keepSingleFp);
              const moveScreen = (fp: string, dir: -1 | 1) => {
                if (!canWriteProject || !onReorderScreens) return;
                const idx = screens.findIndex((s) => s.filePath === fp);
                const nextIdx = idx + dir;
                if (idx < 0 || nextIdx < 0 || nextIdx >= screens.length) return;
                const nextOrder = screens.map((s) => s.filePath);
                const [moved] = nextOrder.splice(idx, 1);
                nextOrder.splice(nextIdx, 0, moved);
                onReorderScreens(nextOrder);
              };
              const reorderScreenFromTo = (fromFp: string, toFp: string) => {
                if (!canWriteProject || !fromFp || !toFp || fromFp === toFp || !onReorderScreens) {
                  setDraggingScreenFp(null);
                  setDragOverScreenFp(null);
                  return;
                }
                const order = screens.map((s) => s.filePath);
                const fromIdx = order.indexOf(fromFp);
                const toIdx = order.indexOf(toFp);
                if (fromIdx >= 0 && toIdx >= 0) {
                  const [moved] = order.splice(fromIdx, 1);
                  order.splice(toIdx, 0, moved);
                  onReorderScreens(order);
                }
                setDraggingScreenFp(null);
                setDragOverScreenFp(null);
              };
              const handleDropOnScreen = (targetFp: string) => {
                if (!draggingScreenFp) {
                  setDraggingScreenFp(null);
                  setDragOverScreenFp(null);
                  return;
                }
                reorderScreenFromTo(draggingScreenFp, targetFp);
              };
              const resolveTouchDropScreenFp = (clientY: number): string | null => {
                const drawerEl = filesDrawerRef.current;
                if (!drawerEl) return null;
                const cards = Array.from(
                  drawerEl.querySelectorAll<HTMLElement>('[data-screen-card-fp]')
                );
                if (cards.length === 0) return null;
                let closestFp: string | null = null;
                let closestDist = Number.POSITIVE_INFINITY;
                for (const card of cards) {
                  const rect = card.getBoundingClientRect();
                  const cardFp = card.getAttribute('data-screen-card-fp');
                  if (!cardFp || rect.height <= 0) continue;
                  if (clientY >= rect.top && clientY <= rect.bottom) {
                    return cardFp;
                  }
                  const center = rect.top + rect.height / 2;
                  const dist = Math.abs(clientY - center);
                  if (dist < closestDist) {
                    closestDist = dist;
                    closestFp = cardFp;
                  }
                }
                return closestFp;
              };
              return (
              <aside
                ref={filesDrawerRef}
                data-workspace-drawer="left"
                className="thin-scroll absolute inset-y-2 left-2 z-30 flex w-[248px] max-w-[calc(100%-16px)] shrink-0 flex-col overflow-y-auto rounded-[10px] border border-black/[0.08] bg-white p-2.5 text-[12px] shadow-xl xl:static xl:inset-auto xl:z-auto xl:shadow-none"
              >
                <div className="mb-2 flex items-center justify-between px-1">
                  <span className="text-[11px] font-medium text-[#575652]">
                    页面与链接 ({screens.length})
                  </span>
                  <div className="flex items-center gap-0.5">
                    {canWriteProject && (
                      <button
                        type="button"
                        disabled={agentBusy}
                        onClick={() => {
                          setAddingScreen(true);
                          setNewScreenFilePathEdited(false);
                        }}
                        className="rounded p-0.5 text-[#666560] hover:bg-black/[0.05] hover:text-[#141413] disabled:opacity-35"
                        title="新建页面"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowFiles(false)}
                      aria-label="关闭页面与链接面板"
                      title="关闭页面与链接面板"
                      className="rounded p-0.5 text-[#8e8d87] hover:bg-black/[0.05] hover:text-[#141413] xl:hidden"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Explicit Single/Multi-File Architecture Control (Bidirectional) */}
                {canWriteProject && onUpdatePrototypeConfig && (
                  <div className="mb-2.5 rounded-[9px] border border-black/[0.06] bg-[#fafaf9] p-[3px]">
                    <div className="mb-1 flex items-center justify-between px-1 pt-0.5 text-[10px] text-[#8e8d87]">
                      <span>页面架构策略</span>
                      <span>
                        {currentArch === 'auto'
                          ? effectiveArch === 'multi-page'
                            ? '当前偏向多页'
                            : effectiveArch === 'single-spa'
                              ? '当前偏向单页'
                              : '按草图自适应'
                          : currentArch === 'multi-page'
                            ? '多页模式'
                            : '单页 SPA'}
                      </span>
                    </div>
                    <div
                      role="group"
                      aria-label="页面架构策略"
                      data-hidesign-prototype-arch-group="true"
                      className="grid grid-cols-3 gap-0.5 rounded-[5px] bg-black/[0.04] p-[2px] text-[10.5px]"
                    >
                      {PROTOTYPE_ARCH_OPTIONS.map((opt) => {
                        const isSelected = currentArch === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            aria-pressed={isSelected}
                            data-hidesign-prototype-arch={opt.id}
                            onClick={() => {
                              if (opt.id !== 'single-spa') {
                                setConfirmCollapseSingle(false);
                              }
                              onUpdatePrototypeConfig({ architecture: opt.id });
                            }}
                            title={opt.hint}
                            className={`rounded-[3px] px-1 py-1 text-center transition ${
                              isSelected
                                ? 'bg-white font-medium text-[#141413] shadow-xs'
                                : 'text-[#666560] hover:text-[#141413]'
                            }`}
                          >
                            {opt.id === 'single-spa' ? '单页' : opt.id === 'multi-page' ? '多页' : '自动'}
                          </button>
                        );
                      })}
                    </div>

                    {screens.length === 1 && (
                      <>
                        {currentArch === 'multi-page' && (
                          <div className="mt-1.5 px-0.5 text-[10px] leading-snug text-amber-800">
                            当前仅 1 个页面，尚未拆分为多页
                          </div>
                        )}
                        {isLiveModel && onSplitToMultiPage ? (
                          <button
                            type="button"
                            disabled={agentBusy}
                            onClick={onSplitToMultiPage}
                            data-hidesign-arch-action="split-multi"
                            className={`mt-1.5 w-full rounded-[5px] py-1 text-[10.5px] font-medium transition disabled:opacity-40 ${
                              currentArch === 'multi-page'
                                ? 'bg-[#141413] text-white hover:bg-[#2b2b28]'
                                : 'border border-black/[0.1] bg-white text-[#141413] hover:border-black/[0.24] hover:bg-[#f4f3ef]'
                            }`}
                          >
                            {agentBusy ? '处理中...' : '让 AI 拆分为多页面流程'}
                          </button>
                        ) : currentArch === 'multi-page' ? (
                          <div className="mt-1 px-0.5 text-[10px] leading-snug text-[#7c7a74]">
                            点击右上角 + 可手动添加页面，或配置模型由 AI 拆分
                          </div>
                        ) : null}
                      </>
                    )}

                    {screens.length >= 2 && (
                      <>
                        {currentArch === 'single-spa' && (
                          <div className="mt-1.5 px-0.5 text-[10px] leading-snug text-amber-800">
                            当前仍有 {screens.length} 个独立页面，可合并或精简为单页
                          </div>
                        )}
                        {isLiveModel && onMergeToSinglePage && (
                          <button
                            type="button"
                            disabled={agentBusy}
                            onClick={() => {
                              setConfirmCollapseSingle(false);
                              onMergeToSinglePage();
                            }}
                            data-hidesign-arch-action="merge-single"
                            className={`mt-1.5 w-full rounded-[5px] py-1 text-[10.5px] font-medium transition disabled:opacity-40 ${
                              currentArch === 'single-spa'
                                ? 'bg-[#141413] text-white hover:bg-[#2b2b28]'
                                : 'border border-black/[0.1] bg-white text-[#141413] hover:border-black/[0.24] hover:bg-[#f4f3ef]'
                            }`}
                          >
                            {agentBusy ? '处理中...' : '让 AI 合并为单页 SPA'}
                          </button>
                        )}
                        {onCollapseToSinglePage && (currentArch === 'single-spa' || !isLiveModel) && (
                          confirmCollapseSingle ? (
                            <div
                              data-hidesign-collapse-confirm="true"
                              className="mt-1.5 rounded-[5px] border border-amber-200 bg-amber-50/85 p-2 text-[10.5px] text-amber-950"
                            >
                              <div className="font-medium leading-snug">
                                {isEn ? (
                                  <>
                                    Keep only &ldquo;<RawText>{keepSingleLabel}</RawText>&rdquo; and switch to Single-Page?
                                  </>
                                ) : (
                                  <>
                                    仅保留「<RawText>{keepSingleLabel}</RawText>」并切回单页？
                                  </>
                                )}
                              </div>
                              <div className="mt-1 text-[10px] leading-snug text-amber-900/90">
                                {isEn ? (
                                  <>
                                    The other {otherScreensForCollapse.length}{' '}
                                    {otherScreensForCollapse.length === 1 ? 'page' : 'pages'} (
                                    <RawText>
                                      {otherScreensForCollapse
                                        .slice(0, 3)
                                        .map((s) => s.title || s.filePath)
                                        .join(', ')}
                                    </RawText>
                                    {otherScreensForCollapse.length > 3 ? ', etc.' : ''}
                                    ) will be backed up to the Version Tree automatically.
                                  </>
                                ) : (
                                  <>
                                    其余 {otherScreensForCollapse.length} 页（
                                    <RawText>
                                      {otherScreensForCollapse
                                        .slice(0, 3)
                                        .map((s) => s.title || s.filePath)
                                        .join('、')}
                                    </RawText>
                                    {otherScreensForCollapse.length > 3 ? ' 等' : ''}
                                    ）将自动备份至版本树，可随时找回。
                                  </>
                                )}
                              </div>
                              <div className="mt-2 flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setConfirmCollapseSingle(false)}
                                  className="rounded px-2 py-0.5 text-[10px] text-[#575652] hover:bg-black/[0.06]"
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  disabled={agentBusy}
                                  onClick={() => {
                                    setConfirmCollapseSingle(false);
                                    onCollapseToSinglePage(keepSingleFp);
                                  }}
                                  className="rounded bg-[#141413] px-2 py-0.5 text-[10px] font-medium text-white hover:bg-[#2b2b28] disabled:opacity-40"
                                >
                                  确认切回单页
                                </button>
                              </div>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={agentBusy}
                              onClick={() => setConfirmCollapseSingle(true)}
                              data-hidesign-arch-action="collapse-single"
                              className="mt-1 w-full truncate rounded-[5px] border border-black/[0.08] bg-white px-2 py-1 text-[10px] text-[#575652] transition hover:border-black/[0.2] hover:text-[#141413] disabled:opacity-40"
                              title={
                                isEn
                                  ? `Keep only "${keepSingleLabel}" (${keepSingleFp}) — back up other pages to Version Tree`
                                  : `仅保留「${keepSingleLabel}」(${keepSingleFp})，其余页面自动备份至版本树`
                              }
                            >
                              {isEn ? (
                                <>
                                  Keep only &ldquo;<RawText>{keepSingleLabel}</RawText>&rdquo; (backup others)
                                </>
                              ) : (
                                <>
                                  仅保留「<RawText>{keepSingleLabel}</RawText>」（其余存至版本树）
                                </>
                              )}
                            </button>
                          )
                        )}
                      </>
                    )}
                  </div>
                )}

                <div className="space-y-1">
                  {screens.map((scr, idx) => {
                    const fp = scr.filePath;
                    const active = !inspectMetaFile && fp === activeFilePath;
                    const isEntry = fp === entryFilePath;
                    const canDelete = screens.length > 1;
                    const screenOpenComments = openComments.filter((c) => c.filePath === fp).length;
                    const screenFindings = projectAntiSlopAudit?.byFile[fp] || [];
                    const screenP0 = screenFindings.filter((f) => f.severity === 'P0').length;
                    const screenP1 = screenFindings.filter((f) => f.severity === 'P1').length;
                    const incomingRefs = linkScan?.incomingByFile[fp] || [];

                    if (canWriteProject && renamingScreenFp === fp) {
                      return (
                        <form
                          key={fp}
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (renameScreenDraft.trim()) {
                              onRenameScreenFile(
                                fp,
                                renameScreenDraft.trim(),
                                renameScreenFileDraft.trim() || fp
                              );
                            }
                            setRenamingScreenFp(null);
                          }}
                          className="space-y-1 rounded-[9px] border border-black/[0.14] bg-[#fafaf9] p-1.5"
                        >
                          <input
                            autoFocus
                            value={renameScreenDraft}
                            onChange={(e) => setRenameScreenDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') setRenamingScreenFp(null);
                            }}
                            placeholder="页面标题（中文）"
                            className="w-full rounded border border-black/[0.18] bg-white px-1.5 py-1 text-[11.5px] outline-none"
                          />
                          <div className="flex items-center gap-1">
                            <input
                              value={renameScreenFileDraft}
                              onChange={(e) => setRenameScreenFileDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') setRenamingScreenFp(null);
                              }}
                              placeholder="文件名.html"
                              className="min-w-0 flex-1 rounded border border-black/[0.14] bg-white px-1.5 py-0.5 font-mono text-[10.5px] outline-none"
                            />
                            <button
                              type="submit"
                              className="shrink-0 rounded border border-transparent bg-[#141413] px-2 py-0.5 text-[10.5px] font-medium text-white"
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              onClick={() => setRenamingScreenFp(null)}
                              className="shrink-0 rounded border border-transparent px-1.5 py-0.5 text-[10.5px] text-[#666560] hover:bg-black/[0.06]"
                            >
                              取消
                            </button>
                          </div>
                        </form>
                      );
                    }

                    if (canWriteProject && confirmDeleteScreenFp === fp) {
                      const totalCommentsOnScreen = project.comments.filter(
                        (c) => c.filePath === fp
                      ).length;
                      return (
                        <div
                          key={fp}
                          className="rounded-[7px] border border-red-200 bg-red-50/80 p-2 text-[11px] text-red-950"
                        >
                          <div className="font-medium">
                            {isEn ? (
                              <>
                                Delete &ldquo;<RawText>{scr.title || fp}</RawText>&rdquo;?
                              </>
                            ) : (
                              <>
                                确认删除「<RawText>{scr.title || fp}</RawText>」？
                              </>
                            )}
                          </div>
                          {(incomingRefs.length > 0 || totalCommentsOnScreen > 0) && (
                            <div className="mt-1 space-y-0.5 text-[10.5px] text-red-800">
                              {incomingRefs.length > 0 && (
                                <div>
                                  {isEn
                                    ? `· ${incomingRefs.length} ${incomingRefs.length === 1 ? 'page links' : 'pages link'} here (${incomingRefs.join(', ')})`
                                    : `· ${incomingRefs.length} 个页面链接到此页（${incomingRefs.join(', ')}）`}
                                </div>
                              )}
                              {totalCommentsOnScreen > 0 && (
                                <div>
                                  {isEn
                                    ? `· Also clears ${totalCommentsOnScreen} ${totalCommentsOnScreen === 1 ? 'comment' : 'comments'} on this page`
                                    : `· 将同时清理该页 ${totalCommentsOnScreen} 条批注`}
                                </div>
                              )}
                            </div>
                          )}
                          <div className="mt-2 flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteScreenFp(null)}
                              className="rounded px-2 py-0.5 text-[10.5px] text-[#575652] hover:bg-black/[0.06]"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteScreenFp(null);
                                onDeleteScreenFile(fp);
                              }}
                              className="rounded bg-red-600 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-red-700"
                            >
                              确认删除
                            </button>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div
                        key={fp}
                        data-screen-card-fp={fp}
                        draggable={canWriteProject && Boolean(onReorderScreens) && screens.length > 1}
                        onDragStart={() => {
                          if (canWriteProject) setDraggingScreenFp(fp);
                        }}
                        onDragOver={(e) => {
                          if (!canWriteProject || !draggingScreenFp || draggingScreenFp === fp) return;
                          e.preventDefault();
                          setDragOverScreenFp(fp);
                        }}
                        onDragLeave={() => {
                          if (dragOverScreenFp === fp) setDragOverScreenFp(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          if (canWriteProject) handleDropOnScreen(fp);
                        }}
                        onDragEnd={() => {
                          setDraggingScreenFp(null);
                          setDragOverScreenFp(null);
                        }}
                        onPointerDown={(e) => {
                          if (e.pointerType === 'mouse') return;
                          if (!canWriteProject || !onReorderScreens || screens.length <= 1) return;
                          const targetEl = e.target as HTMLElement | null;
                          if (targetEl?.closest('[data-screen-drag-handle], input, textarea, select')) {
                            return;
                          }
                          if (touchCardLongPressRef.current) {
                            clearTimeout(touchCardLongPressRef.current.timer);
                            touchCardLongPressRef.current = null;
                          }
                          const cardEl = e.currentTarget;
                          const pointerId = e.pointerId;
                          const startX = e.clientX;
                          const startY = e.clientY;
                          const timer = setTimeout(() => {
                            if (
                              !touchCardLongPressRef.current ||
                              touchCardLongPressRef.current.pointerId !== pointerId
                            ) {
                              return;
                            }
                            touchCardLongPressRef.current = null;
                            try {
                              cardEl.setPointerCapture(pointerId);
                            } catch {
                              // synthetic test pointer events may lack capture registry
                            }
                            touchScreenDragRef.current = {
                              pointerId,
                              sourceFp: fp,
                              overFp: fp,
                              fromLongPress: true,
                            };
                            suppressCardClickUntilRef.current = Date.now() + 800;
                            setDraggingScreenFp(fp);
                            setDragOverScreenFp(null);
                          }, 280);
                          touchCardLongPressRef.current = {
                            pointerId,
                            fp,
                            startX,
                            startY,
                            timer,
                          };
                        }}
                        onPointerMove={(e) => {
                          const lp = touchCardLongPressRef.current;
                          if (lp && lp.pointerId === e.pointerId) {
                            if (Math.hypot(e.clientX - lp.startX, e.clientY - lp.startY) > 8) {
                              clearTimeout(lp.timer);
                              touchCardLongPressRef.current = null;
                            }
                            return;
                          }
                          const drag = touchScreenDragRef.current;
                          if (!drag || !drag.fromLongPress || drag.pointerId !== e.pointerId) return;
                          e.preventDefault();
                          const drawerEl = filesDrawerRef.current;
                          if (drawerEl) {
                            const dRect = drawerEl.getBoundingClientRect();
                            const edgeZone = 28;
                            if (e.clientY < dRect.top + edgeZone) {
                              drawerEl.scrollTop -= 8;
                            } else if (e.clientY > dRect.bottom - edgeZone) {
                              drawerEl.scrollTop += 8;
                            }
                          }
                          const hitFp = resolveTouchDropScreenFp(e.clientY);
                          drag.overFp = hitFp;
                          setDragOverScreenFp(hitFp && hitFp !== drag.sourceFp ? hitFp : null);
                        }}
                        onPointerUp={(e) => {
                          const lp = touchCardLongPressRef.current;
                          if (lp && lp.pointerId === e.pointerId) {
                            clearTimeout(lp.timer);
                            touchCardLongPressRef.current = null;
                          }
                          const drag = touchScreenDragRef.current;
                          if (!drag || !drag.fromLongPress || drag.pointerId !== e.pointerId) return;
                          touchScreenDragRef.current = null;
                          suppressCardClickUntilRef.current = Date.now() + 450;
                          try {
                            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                              e.currentTarget.releasePointerCapture(e.pointerId);
                            }
                          } catch {
                            // ignore
                          }
                          if (drag.overFp && drag.overFp !== drag.sourceFp) {
                            reorderScreenFromTo(drag.sourceFp, drag.overFp);
                          } else {
                            setDraggingScreenFp(null);
                            setDragOverScreenFp(null);
                          }
                        }}
                        onPointerCancel={(e) => {
                          const lp = touchCardLongPressRef.current;
                          if (lp && lp.pointerId === e.pointerId) {
                            clearTimeout(lp.timer);
                            touchCardLongPressRef.current = null;
                          }
                          const drag = touchScreenDragRef.current;
                          if (!drag || !drag.fromLongPress || drag.pointerId !== e.pointerId) return;
                          touchScreenDragRef.current = null;
                          try {
                            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                              e.currentTarget.releasePointerCapture(e.pointerId);
                            }
                          } catch {
                            // ignore
                          }
                          setDraggingScreenFp(null);
                          setDragOverScreenFp(null);
                        }}
                        onClickCapture={(e) => {
                          if (Date.now() < suppressCardClickUntilRef.current) {
                            suppressCardClickUntilRef.current = 0;
                            e.preventDefault();
                            e.stopPropagation();
                          }
                        }}
                        className={`group rounded-[6px] border px-1.5 py-1.5 transition ${
                          draggingScreenFp === fp ? 'opacity-70 ring-1 ring-black/15 ' : ''
                        }${
                          dragOverScreenFp === fp
                            ? 'border-[#141413] bg-[#f4f3ef]'
                            : active
                              ? 'border-black/[0.08] bg-[#f4f4f2] text-[#141413]'
                              : 'border-transparent text-[#666560] hover:bg-black/[0.03] hover:text-[#141413]'
                        }`}
                      >
                        <div className="flex items-start gap-1">
                          {canWriteProject && screens.length > 1 && onReorderScreens && (
                            <span
                              data-screen-drag-handle={fp}
                              onPointerDown={(e) => {
                                if (e.pointerType === 'mouse') return;
                                if (!canWriteProject || !onReorderScreens || screens.length <= 1) return;
                                e.preventDefault();
                                e.stopPropagation();
                                try {
                                  e.currentTarget.setPointerCapture(e.pointerId);
                                } catch {
                                  // synthetic test pointer events may lack capture registry
                                }
                                touchScreenDragRef.current = {
                                  pointerId: e.pointerId,
                                  sourceFp: fp,
                                  overFp: fp,
                                };
                                setDraggingScreenFp(fp);
                                setDragOverScreenFp(null);
                              }}
                              onPointerMove={(e) => {
                                const drag = touchScreenDragRef.current;
                                if (!drag || drag.pointerId !== e.pointerId) return;
                                e.preventDefault();
                                const drawerEl = filesDrawerRef.current;
                                if (drawerEl) {
                                  const dRect = drawerEl.getBoundingClientRect();
                                  const edgeZone = 28;
                                  if (e.clientY < dRect.top + edgeZone) {
                                    drawerEl.scrollTop -= 8;
                                  } else if (e.clientY > dRect.bottom - edgeZone) {
                                    drawerEl.scrollTop += 8;
                                  }
                                }
                                const hitFp = resolveTouchDropScreenFp(e.clientY);
                                drag.overFp = hitFp;
                                setDragOverScreenFp(hitFp && hitFp !== drag.sourceFp ? hitFp : null);
                              }}
                              onPointerUp={(e) => {
                                const drag = touchScreenDragRef.current;
                                if (!drag || drag.pointerId !== e.pointerId) return;
                                touchScreenDragRef.current = null;
                                try {
                                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                                    e.currentTarget.releasePointerCapture(e.pointerId);
                                  }
                                } catch {
                                  // ignore synthetic event release errors
                                }
                                if (drag.overFp && drag.overFp !== drag.sourceFp) {
                                  reorderScreenFromTo(drag.sourceFp, drag.overFp);
                                } else {
                                  setDraggingScreenFp(null);
                                  setDragOverScreenFp(null);
                                }
                              }}
                              onPointerCancel={(e) => {
                                const drag = touchScreenDragRef.current;
                                if (!drag || drag.pointerId !== e.pointerId) return;
                                touchScreenDragRef.current = null;
                                try {
                                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                                    e.currentTarget.releasePointerCapture(e.pointerId);
                                  }
                                } catch {
                                  // ignore
                                }
                                setDraggingScreenFp(null);
                                setDragOverScreenFp(null);
                              }}
                              className="relative -ml-0.5 mt-0.5 inline-flex h-6 w-5 shrink-0 cursor-grab touch-none select-none items-center justify-center rounded text-[#b2b0a9] opacity-65 after:absolute after:-inset-1.5 after:content-[''] hover:bg-black/[0.04] hover:text-[#575652] active:cursor-grabbing group-hover:opacity-100"
                              title="拖拽调整页面顺序"
                            >
                              <GripVertical className="h-3.5 w-3.5" />
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => requestSwitchScreenFile(fp)}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex items-center gap-1">
                              {isEntry && (
                                <span
                                  className="inline-flex shrink-0 items-center text-[#141413]"
                                  title="项目入口页"
                                >
                                  <Home className="h-3 w-3" />
                                </span>
                              )}
                              <span className={`truncate text-[12px] ${active ? 'font-medium' : ''}`}>
                                <RawText>{scr.title || fp}</RawText>
                              </span>
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px] text-[#8e8d87]">
                              <span className="truncate">{fp}</span>
                              {screenOpenComments > 0 && (
                                <span
                                  className="shrink-0 rounded bg-amber-100 px-1 text-[9px] font-medium text-amber-900"
                                  title={`${screenOpenComments} 条待处理批注`}
                                >
                                  {screenOpenComments} 评
                                </span>
                              )}
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                  screenP0 > 0
                                    ? 'bg-[#b84a27]'
                                    : screenP1 > 0
                                      ? 'bg-amber-500'
                                      : 'bg-emerald-500/70'
                                }`}
                                title={
                                  screenP0 > 0
                                    ? `质感自检：${screenP0} 项 P0 问题`
                                    : screenP1 > 0
                                      ? `质感自检：${screenP1} 项 P1 优化项`
                                      : '质感自检通过'
                                }
                              />
                            </div>
                          </button>

                          {canWriteProject && (
                            <div className="od-hover-reveal flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
                              {screens.length > 1 && onReorderScreens && (
                                <>
                                  <button
                                    type="button"
                                    disabled={idx === 0}
                                    onClick={() => moveScreen(fp, -1)}
                                    className="rounded p-0.5 text-[#8e8d87] hover:bg-black/[0.06] hover:text-[#141413] disabled:opacity-25"
                                    title="上移"
                                  >
                                    <ArrowUp className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={idx === screens.length - 1}
                                    onClick={() => moveScreen(fp, 1)}
                                    className="rounded p-0.5 text-[#8e8d87] hover:bg-black/[0.06] hover:text-[#141413] disabled:opacity-25"
                                    title="下移"
                                  >
                                    <ArrowDown className="h-3 w-3" />
                                  </button>
                                </>
                              )}
                              {!isEntry && onSetEntryScreen && (
                                <button
                                  type="button"
                                  onClick={() => onSetEntryScreen(fp)}
                                  className="rounded p-0.5 text-[#8e8d87] hover:bg-black/[0.06] hover:text-[#141413]"
                                  title="设为入口页"
                                >
                                  <Home className="h-3 w-3" />
                                </button>
                              )}
                              {onDuplicateScreenFile && (
                                <button
                                  type="button"
                                  disabled={agentBusy}
                                  onClick={() => onDuplicateScreenFile(fp)}
                                  className="rounded p-0.5 text-[#8e8d87] hover:bg-black/[0.06] hover:text-[#141413] disabled:opacity-35"
                                  title="复制此页"
                                >
                                  <Copy className="h-3 w-3" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  setRenamingScreenFp(fp);
                                  setRenameScreenDraft(scr.title || fp.replace(/\.html$/i, ''));
                                  setRenameScreenFileDraft(fp);
                                }}
                                className="rounded p-0.5 text-[#8e8d87] hover:bg-black/[0.06] hover:text-[#141413]"
                                title="编辑标题与文件名"
                              >
                                <Pencil className="h-3 w-3" />
                              </button>
                              {canDelete && (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteScreenFp(fp)}
                                  className="rounded p-0.5 text-[#8e8d87] hover:bg-red-50 hover:text-red-600"
                                  title="删除页面"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Static Cross-Page Broken Link Scanner */}
                {linkScan && linkScan.brokenLinks.length > 0 && (() => {
                  const brokenSourceFp =
                    linkScan.brokenLinks.find((b) => b.fromFilePath === activeFilePath)
                      ?.fromFilePath || linkScan.brokenLinks[0].fromFilePath;
                  const missingForSource = linkScan.brokenLinks
                    .filter((b) => b.fromFilePath === brokenSourceFp)
                    .map((b) => b.targetFilePath);
                  const isSingleSpaBroken = currentArch === 'single-spa';
                  return (
                  <div
                    data-hidesign-broken-links="true"
                    className="mt-3 rounded-[7px] border border-amber-200/90 bg-amber-50/75 p-2 text-[11px]"
                  >
                    <div className="flex items-center gap-1.5 font-medium text-amber-950">
                      <Link2Off className="h-3.5 w-3.5 shrink-0 text-amber-700" />
                      <span>检测到 {linkScan.brokenLinks.length} 处未创建跳转</span>
                    </div>
                    {canWriteProject && isSingleSpaBroken && isLiveModel && onConvertBrokenLinksToInPage && (
                      <button
                        type="button"
                        disabled={agentBusy}
                        data-hidesign-broken-link-action="convert-in-page"
                        onClick={() =>
                          onConvertBrokenLinksToInPage(brokenSourceFp, missingForSource)
                        }
                        className="mt-1.5 w-full rounded-[5px] bg-[#141413] px-2 py-1 text-[10.5px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                      >
                        {agentBusy ? '处理中...' : '让 AI 改为页内交互（保持单页）'}
                      </button>
                    )}
                    <div className="mt-1.5 space-y-1.5">
                      {linkScan.brokenLinks.slice(0, 6).map((bl) => (
                        <div
                          key={`${bl.fromFilePath}->${bl.targetFilePath}`}
                          className="rounded-[5px] border border-amber-200/70 bg-white/90 p-1.5"
                        >
                          <div className="truncate font-mono text-[10px] text-[#575652]">
                            {bl.fromFilePath} → <strong className="text-amber-900">{bl.targetFilePath}</strong>
                          </div>
                          {canWriteProject && onCreateBrokenLinkScreen && (
                            <div className="mt-1 flex items-center gap-1">
                              <button
                                type="button"
                                disabled={agentBusy}
                                onClick={() =>
                                  onCreateBrokenLinkScreen(bl.targetFilePath, bl.fromFilePath, false)
                                }
                                className="rounded border border-black/[0.12] bg-white px-1.5 py-0.5 text-[10px] text-[#3d3d3a] hover:bg-[#f4f3ef] disabled:opacity-40"
                              >
                                建空白页
                              </button>
                              {isLiveModel && (
                                <button
                                  type="button"
                                  disabled={agentBusy}
                                  onClick={() =>
                                    onCreateBrokenLinkScreen(bl.targetFilePath, bl.fromFilePath, true)
                                  }
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium disabled:opacity-40 ${
                                    isSingleSpaBroken
                                      ? 'border border-black/[0.12] bg-white text-[#3d3d3a] hover:bg-[#f4f3ef]'
                                      : 'bg-[#141413] text-white hover:bg-[#2b2b28]'
                                  }`}
                                >
                                  AI 补全此页
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                  );
                })()}

                <div className="mt-3 border-t border-black/[0.06] pt-2">
                  <div className="mb-1 px-1 text-[10.5px] text-[#8e8d87]">规范与草图</div>
                  {(
                    [
                      { id: 'DESIGN.md', label: 'DESIGN.md' },
                      { id: 'tokens.css', label: 'tokens.css' },
                      { id: 'sketch.json', label: 'sketch.excalidraw.json' },
                    ] as const
                  ).map((mf) => (
                    <button
                      key={mf.id}
                      onClick={() => {
                        if (editMode) flushPendingManualEdit();
                        setInspectMetaFile(inspectMetaFile === mf.id ? null : mf.id);
                      }}
                      className={`flex w-full items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-left text-[11.5px] transition ${
                        inspectMetaFile === mf.id
                          ? 'bg-[#f4f4f2] font-medium text-[#141413]'
                          : 'text-[#666560] hover:bg-black/[0.03]'
                      }`}
                    >
                      <FileText className="h-3.5 w-3.5 shrink-0 text-[#9b9a94]" />
                      <span className="truncate">{mf.label}</span>
                    </button>
                  ))}
                </div>
              </aside>
              );
            })()}

            {/* Center Stage Wrapper (full center width so floating toolbars & pin popovers escape 390px/768px frames) */}
            <div
              ref={previewStageRef}
              tabIndex={-1}
              data-prototype-stage="true"
              style={
                framedHorizontalClearance.paddingLeft > 0 ||
                framedHorizontalClearance.paddingRight > 0
                  ? {
                      ...(framedHorizontalClearance.paddingLeft > 0
                        ? { paddingLeft: framedHorizontalClearance.paddingLeft }
                        : {}),
                      ...(framedHorizontalClearance.paddingRight > 0
                        ? { paddingRight: framedHorizontalClearance.paddingRight }
                        : {}),
                    }
                  : undefined
              }
              className="relative flex h-full w-full min-h-0 min-w-0 flex-1 flex-col items-center outline-none"
            >
              {/* Center Live Sandbox Frame / Editable Code View */}
              <div
                ref={previewFrameRef}
                data-prototype-frame={isDeviceFramedView ? viewport : 'full'}
                onPointerMove={(e) => {
                  if (
                    !hasSamePrototypeScreenPeers ||
                    !onSendCollabCursor ||
                    showCode ||
                    inspectMetaFile ||
                    !hasPrototypeFiles
                  ) {
                    return;
                  }
                  const rect = e.currentTarget.getBoundingClientRect();
                  if (rect.width <= 0 || rect.height <= 0) return;
                  const xPct = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
                  const yPct = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));
                  prototypeCursorActiveRef.current = true;
                  onSendCollabCursor({
                    kind: 'prototype',
                    screenFilePath: activeFilePath,
                    xPct,
                    yPct,
                  });
                }}
                onPointerLeave={() => {
                  if (onSendCollabCursor && prototypeCursorActiveRef.current) {
                    prototypeCursorActiveRef.current = false;
                    onSendCollabCursor(null);
                  }
                }}
                onPointerUpCapture={(e) => {
                  if (
                    (e.pointerType === 'touch' || e.pointerType === 'pen') &&
                    onSendCollabCursor &&
                    prototypeCursorActiveRef.current
                  ) {
                    prototypeCursorActiveRef.current = false;
                    onSendCollabCursor(null);
                  }
                }}
                onPointerCancelCapture={(e) => {
                  if (
                    (e.pointerType === 'touch' || e.pointerType === 'pen') &&
                    onSendCollabCursor &&
                    prototypeCursorActiveRef.current
                  ) {
                    prototypeCursorActiveRef.current = false;
                    onSendCollabCursor(null);
                  }
                }}
                onPointerUp={(e) => {
                  if (
                    (e.pointerType === 'touch' || e.pointerType === 'pen') &&
                    onSendCollabCursor &&
                    prototypeCursorActiveRef.current
                  ) {
                    prototypeCursorActiveRef.current = false;
                    onSendCollabCursor(null);
                  }
                }}
                onPointerCancel={(e) => {
                  if (
                    (e.pointerType === 'touch' || e.pointerType === 'pen') &&
                    onSendCollabCursor &&
                    prototypeCursorActiveRef.current
                  ) {
                    prototypeCursorActiveRef.current = false;
                    onSendCollabCursor(null);
                  }
                }}
                className={`relative flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-[8px] border border-black/[0.08] shadow-[0_1px_3px_rgba(20,20,19,0.04)] ${
                  allowFrameWidthTransition ? 'transition-[max-width]' : ''
                } ${
                  !inspectMetaFile && !(flowCanvasMode && hasPrototypeFiles) && hasPrototypeFiles
                    ? previewSurfaceBgClass
                    : 'bg-white'
                } ${effectiveFrameWidthClass}`}
              >
              {inspectMetaFile ? (
                <div className="flex h-full min-h-0 flex-1 flex-col">
                  <div className="flex items-center justify-between border-b border-black/[0.06] bg-[#fafaf9] px-4 py-2 text-[12px]">
                    <span className="font-mono font-medium text-[#141413]">{inspectMetaFile}</span>
                    <div className="flex items-center gap-2.5">
                      {effectiveCanWriteDs &&
                        (inspectMetaFile === 'DESIGN.md' || inspectMetaFile === 'tokens.css') &&
                        activeDsItem &&
                        (activeDsItem.isCustom && onEditDesignSystem ? (
                          <button
                            type="button"
                            onClick={() =>
                              onEditDesignSystem(
                                activeDsItem,
                                inspectMetaFile === 'tokens.css' ? 'tokens' : 'design-md'
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-[5px] border border-black/[0.12] bg-white px-2 py-0.5 text-[11.5px] font-medium text-[#141413] hover:border-black/[0.28]"
                          >
                            <Pencil className="h-3 w-3" /> 编辑规范
                          </button>
                        ) : (
                          onDuplicateDesignSystem && (
                            <button
                              type="button"
                              onClick={() => onDuplicateDesignSystem(activeDsItem)}
                              className="inline-flex items-center gap-1 rounded-[5px] border border-black/[0.12] bg-white px-2 py-0.5 text-[11.5px] text-[#575652] hover:border-black/[0.28] hover:text-[#141413]"
                            >
                              <Copy className="h-3 w-3" /> 复制并自定义
                            </button>
                          )
                        ))}
                      <button
                        type="button"
                        onClick={() => setInspectMetaFile(null)}
                        className="text-[11.5px] text-[#666560] hover:text-[#141413]"
                      >
                        返回预览
                      </button>
                    </div>
                  </div>
                  <pre
                    ref={inspectMetaPreRef}
                    data-i18n-raw="true"
                    data-studio-dark-zone="true"
                    className="thin-scroll flex-1 overflow-auto bg-[#171717] p-4 font-mono text-[11.5px] leading-relaxed text-[#e5e5e5]"
                  >
                    <code>
                      {inspectMetaFile === 'DESIGN.md'
                        ? designMd
                        : inspectMetaFile === 'tokens.css'
                          ? tokensCss
                          : isHydratingSummary && !project.sketchSceneJson
                            ? tx('/* 正在加载草图数据... */', '/* Loading sketch data... */')
                            : project.sketchSceneJson}
                    </code>
                  </pre>
                </div>
              ) : !flowCanvasMode && isHydratingTargetScreen ? (
                <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center bg-[#fafaf9] px-8 text-center">
                  <div className="inline-flex items-center gap-2 text-[12.5px] text-[#68665f]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#57554e]" />
                    <span>正在加载页面...</span>
                  </div>
                </div>
              ) : showCode && !hasPrototypeFiles ? (
                <div
                  data-studio-dark-zone="true"
                  className="flex h-full min-h-0 flex-1 flex-col bg-[#171717]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#202020] px-4 py-2 text-[12px] text-zinc-200">
                    <span className="font-mono">{activeFilePath}</span>
                    <button
                      type="button"
                      onClick={requestCloseCodeEditor}
                      className="rounded-[5px] bg-white/10 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-white/15"
                    >
                      返回画布
                    </button>
                  </div>
                  <textarea
                    ref={codeTextareaRef}
                    data-i18n-raw="true"
                    value={canWriteProject ? codeDraft : rawHtml}
                    readOnly={!canWriteProject || isHydratingTargetScreen}
                    data-code-editor-readonly={!canWriteProject ? 'true' : undefined}
                    onChange={(e) => {
                      if (canWriteProject && !isHydratingTargetScreen) setCodeDraft(e.target.value);
                    }}
                    spellCheck={false}
                    className="thin-scroll flex-1 resize-none bg-[#171717] p-4 font-mono text-[11.5px] leading-relaxed text-[#e5e5e5] outline-none"
                  />
                </div>
              ) : !hasPrototypeFiles && activeStreamingShellSrcDoc && streamingHtmlPreview ? (
                <div
                  data-hidesign-streaming-preview-stage="true"
                  className={`relative h-full w-full min-h-0 flex-1 ${previewSurfaceBgClass}`}
                >
                  <iframe
                    key={`stream-blank-${streamingHtmlPreview.toolCallId}`}
                    ref={streamingIframeRef}
                    title={`${project.name}-${streamingHtmlPreview.filePath}-streaming`}
                    sandbox="allow-scripts"
                    srcDoc={activeStreamingShellSrcDoc}
                    onLoad={pushLatestStreamingHtmlToIframe}
                    className={`block h-full w-full border-0 ${previewSurfaceBgClass}`}
                  />
                  <div
                    data-hidesign-streaming-preview-badge="true"
                    className="pointer-events-none absolute top-3 left-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-black/[0.1] bg-white/95 px-2.5 py-1 text-[11px] font-medium text-[#181715] shadow-[0_6px_18px_rgba(20,20,19,0.1)] backdrop-blur-md"
                  >
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#181715]" />
                    <span>正在流式构建画面</span>
                    <span className="font-mono text-[10.5px] text-[#68665f]">
                      <RawText>{streamingHtmlPreview.filePath}</RawText>
                    </span>
                    <span className="text-[10.5px] font-normal text-[#8a8880]">
                      · 交互脚本将在生成后激活
                    </span>
                  </div>
                </div>
              ) : !hasPrototypeFiles ? (
                <div className="thin-scroll flex h-full min-h-0 flex-1 flex-col items-center overflow-y-auto bg-[#fafaf9] px-6 py-6 text-center sm:px-8">
                  <div
                    data-hidesign-prototype-empty-state="true"
                    className="my-auto flex w-full max-w-[440px] flex-col items-center gap-3"
                  >
                    {agentStage === 'prototype' ? (
                      <>
                        <div className="mx-auto grid h-10 w-10 place-items-center rounded-[8px] border border-black/[0.08] bg-white text-[#181715]">
                          <Loader2 className="h-4 w-4 animate-spin" />
                        </div>
                        <h3 className="text-[15px] font-medium text-[#181715]">
                          正在生成页面...
                        </h3>
                        <p className="text-[12.5px] leading-relaxed text-[#68665f]">
                          {isEn ? (
                            <>
                              Building &ldquo;<RawText>{project.name}</RawText>&rdquo; with{' '}
                              <RawText>
                                {formatDesignSystemFullName(
                                  project.productGraph.designSystemSlug,
                                  designSystems,
                                  locale
                                )}
                              </RawText>
                            </>
                          ) : (
                            <>
                              按「
                              <RawText>
                                {formatDesignSystemFullName(
                                  project.productGraph.designSystemSlug,
                                  designSystems
                                )}
                              </RawText>
                              」规范构建「<RawText>{project.name}</RawText>」
                            </>
                          )}
                        </p>
                      </>
                    ) : (
                      <>
                        <div className="mx-auto grid h-10 w-10 place-items-center rounded-[8px] border border-black/[0.08] bg-white text-[#68665f]">
                          <FileCode2 className="h-4 w-4" />
                        </div>
                        <div className="flex flex-wrap items-center justify-center gap-1.5">
                          <h3 className="text-[15px] font-medium text-[#181715]">空白原型画布</h3>
                          {canWriteProject && !isLiveModel && (
                            <InfoTip
                              size="xs"
                              side="top"
                              label="空白原型说明"
                              content="未配置模型或本地 CLI 时可新建空白页手动编写，配置后可按想法或草图自动生成。"
                            />
                          )}
                        </div>
                        {!canWriteProject && (
                          <p className="text-[12.5px] leading-relaxed text-[#68665f]">
                            当前原型画布为空，只读角色暂无法创建或生成页面。
                          </p>
                        )}
                        {canWriteProject && isLiveModel && workflow.hasSketch && workflow.showSketchSyncBanner && (
                          <p className="text-[12.5px] leading-relaxed text-[#68665f]">
                            {isEn
                              ? `"01 Brief" updated (${workflow.sketchIdeaChanges.map((c) => t(c)).join(', ')}) — update wireframe first or generate directly from the new brief.`
                              : `「1 想法」已更新（${workflow.sketchIdeaChanges.join('、')}），可先更新草图或按新想法生成。`}
                          </p>
                        )}
                        {canWriteProject && onUpdatePrototypeConfig && (
                          <div className="flex w-full flex-col items-center gap-1.5 pt-1">
                            <div
                              role="group"
                              aria-label="原型页面架构"
                              className="inline-flex max-w-full flex-wrap items-center justify-center gap-0.5 rounded-[8px] border border-black/[0.08] bg-white p-[3px] text-[11.5px] shadow-[0_1px_2px_rgba(20,20,19,0.03)]"
                            >
                              {PROTOTYPE_ARCH_OPTIONS.map((opt) => {
                                const currentArch = normalizePrototypeArchitecture(
                                  project.productGraph.prototypeConfig?.architecture
                                );
                                const isSelected = currentArch === opt.id;
                                return (
                                  <button
                                    key={opt.id}
                                    type="button"
                                    aria-pressed={isSelected}
                                    data-hidesign-blank-arch={opt.id}
                                    onClick={() =>
                                      onUpdatePrototypeConfig({ architecture: opt.id })
                                    }
                                    title={opt.hint}
                                    className={`whitespace-nowrap rounded-[4px] px-2.5 py-1 transition ${
                                      isSelected
                                        ? 'bg-[#141413] font-medium text-white'
                                        : 'text-[#666560] hover:bg-black/[0.04] hover:text-[#141413]'
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                );
                              })}
                            </div>
                            <p className="text-[11px] leading-relaxed text-[#8e8d87]">
                              {(() => {
                                const arch = normalizePrototypeArchitecture(
                                  project.productGraph.prototypeConfig?.architecture
                                );
                                if (arch === 'single-spa') return '将生成单文件可交互 SPA（index.html）';
                                if (arch === 'multi-page') return '将生成多页互跳流程（独立 .html 文件）';
                                const eff = resolveEffectivePrototypeArchitecture(
                                  project.productGraph,
                                  activeSketchScreenCount
                                );
                                return eff === 'multi-page'
                                  ? activeSketchScreenCount >= 2
                                    ? `当前关联草图（${activeSketchScreenCount} 屏）：默认多页面流程`
                                    : '当前关联草图：默认多页面流程'
                                  : eff === 'single-spa'
                                    ? '当前关联草图：默认单页聚焦'
                                    : '按需求复杂度与草图页数自动决定单页或多页';
                              })()}
                            </p>
                          </div>
                        )}
                        <div
                          data-hidesign-prototype-empty-ctas="true"
                          className="flex flex-wrap items-center justify-center gap-2 pt-2"
                        >
                          {canWriteProject &&
                            (isLiveModel ? (
                              workflow.hasSketch && workflow.showSketchSyncBanner ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={agentBusy}
                                    onClick={() => void onSyncPrototypeFromIdea()}
                                    className="inline-flex items-center justify-center rounded-[7px] border border-transparent bg-[#141413] px-3.5 py-2 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                                  >
                                    跳过旧草图，按新想法生成首屏
                                  </button>
                                  <button
                                    type="button"
                                    disabled={agentBusy}
                                    onClick={() => void onSyncPrototypeFromSketch()}
                                    className="inline-flex items-center justify-center rounded-[7px] border border-black/[0.12] bg-white px-3 py-2 text-[12px] text-[#3d3d3a] transition hover:border-black/[0.28] hover:text-[#141413] disabled:opacity-40"
                                  >
                                    按现有草图生成
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  disabled={agentBusy}
                                  onClick={() =>
                                    void (workflow.hasSketch
                                      ? onSyncPrototypeFromSketch()
                                      : onSyncPrototypeFromIdea())
                                  }
                                  className="inline-flex items-center justify-center rounded-[7px] border border-transparent bg-[#141413] px-3.5 py-2 text-[12px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
                                >
                                  {workflow.hasSketch ? '按已有草图生成首屏' : '按想法从零生成首屏'}
                                </button>
                              )
                            ) : canManageVault && onOpenModelSettings ? (
                              <button
                                type="button"
                                onClick={onOpenModelSettings}
                                className="inline-flex items-center justify-center rounded-[7px] border border-transparent bg-[#141413] px-3.5 py-2 text-[12px] font-medium text-white transition hover:bg-[#2b2b28]"
                              >
                                配置模型或本地 CLI
                              </button>
                            ) : null)}
                          <button
                            type="button"
                            onClick={() => onChangeStage('sketch')}
                            className="inline-flex items-center justify-center gap-1 rounded-[7px] border border-black/[0.12] bg-white px-3 py-2 text-[12px] text-[#3d3d3a] transition hover:border-black/[0.28] hover:text-[#141413]"
                          >
                            <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                            <span>
                              {canWriteProject && workflow.hasSketch && workflow.showSketchSyncBanner
                                ? '先返回更新草图'
                                : workflow.hasSketch
                                  ? '返回查看草图'
                                  : canWriteProject
                                    ? '先去绘制草图'
                                    : '查看草图'}
                            </span>
                          </button>
                          {canWriteProject && (
                            <button
                              type="button"
                              onClick={() => {
                                setNewScreenGenerateAi(false);
                                setAddingScreen(true);
                              }}
                              className="inline-flex items-center justify-center rounded-[7px] border border-black/[0.12] bg-white px-3.5 py-2 text-[12px] text-[#3d3d3a] transition hover:border-black/[0.28] hover:text-[#141413]"
                            >
                              + 新建空白页
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {(!flowCanvasMode || keepWarmPreviewPoolMounted) && (
                    <div
                      data-hidesign-code-canvas-stage="true"
                      className={
                        flowCanvasMode
                          ? 'hidden'
                          : 'relative flex h-full w-full min-h-0 flex-1 flex-col lg:flex-row'
                      }
                    >
                  {showCode && (
                    <div
                      data-hidesign-code-split-pane="true"
                      data-studio-dark-zone="true"
                      className={`flex min-h-0 flex-col bg-[#171717] ${
                        codeSplitMode
                          ? 'h-1/2 w-full border-b border-white/10 lg:h-full lg:w-[50%] lg:border-r lg:border-b-0'
                          : 'h-full w-full flex-1'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#202020] px-3.5 py-2 text-[12px] text-zinc-200">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="font-mono">
                            <RawText>{activeFilePath}</RawText>
                          </span>
                          {!canWriteProject && (
                            <span
                              data-code-readonly-badge="true"
                              className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] text-zinc-300"
                            >
                              只读
                            </span>
                          )}
                          {canWriteProject && codeDraft !== rawHtml && (
                            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-300">
                              未保存
                            </span>
                          )}
                          {codeCursorElement && (
                            <span
                              data-i18n-raw="true"
                              data-code-cursor-locator={codeCursorElement.odId}
                              className="hidden max-w-[200px] truncate rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[10px] text-amber-200/90 sm:inline-block"
                              title={`data-od-id="${codeCursorElement.odId}"`}
                            >
                              <RawText>
                                {`<${codeCursorElement.tagName}> · ${codeCursorElement.odId} · Ln ${codeCursorElement.line}`}
                              </RawText>
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            aria-pressed={codeSplitMode}
                            data-code-split-toggle="true"
                            onClick={() => setCodeSplitMode((v) => !v)}
                            className={`inline-flex items-center gap-1 rounded-[5px] px-2 py-1 text-[11px] transition ${
                              codeSplitMode
                                ? 'bg-amber-400/20 font-medium text-amber-200 ring-1 ring-inset ring-amber-400/35'
                                : 'bg-white/10 text-zinc-300 hover:bg-white/15'
                            }`}
                            title="开启源码与画布分屏双向定位（点击画布跳源码，移动光标高亮画布）"
                          >
                            <Columns2 className="h-3 w-3" />
                            <span>分屏联动</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setCodeSearchSeq((s) => s + 1)}
                            className="inline-flex items-center gap-1 rounded-[5px] bg-white/10 px-2 py-1 text-[11px] text-zinc-300 hover:bg-white/15"
                            title="搜索与替换 (⌘F)"
                          >
                            <Search className="h-3 w-3" />
                            <span>查找</span>
                          </button>
                          {canWriteProject && codeDraft !== rawHtml && (
                            <button
                              type="button"
                              onClick={() => {
                                codeSyncRef.current.baseHtml = rawHtml;
                                setCodeDraft(rawHtml);
                              }}
                              className="rounded-[5px] bg-white/10 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-white/15"
                            >
                              放弃修改
                            </button>
                          )}
                          {canWriteProject && (
                            <button
                              type="button"
                              disabled={codeDraft === rawHtml}
                              onClick={() => {
                                commitWithHistory(
                                  codeDraft,
                                  isEn
                                    ? `Manual HTML edit (${activeFilePath})`
                                    : `手写源码更新 (${activeFilePath})`,
                                  codeSyncRef.current.baseHtml
                                );
                                setEditNotice(
                                  isEn
                                    ? `Saved HTML (${activeFilePath})`
                                    : `已保存源码 (${activeFilePath})`
                                );
                                setTimeout(() => setEditNotice(null), 2000);
                              }}
                              className="inline-flex items-center gap-1 rounded-[5px] bg-white px-2.5 py-1 text-[11px] font-medium text-[#141413] disabled:opacity-40"
                            >
                              <Save className="h-3 w-3" /> 保存并应用 (⌘S)
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={requestCloseCodeEditor}
                            className="rounded-[5px] bg-white/10 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-white/15"
                          >
                            返回画布
                          </button>
                        </div>
                      </div>

                      {cmClientMounted ? (
                        <React.Suspense
                          fallback={
                            <textarea
                              ref={codeTextareaRef}
                              data-i18n-raw="true"
                              value={canWriteProject ? codeDraft : rawHtml}
                              readOnly={!canWriteProject || isHydratingTargetScreen}
                              data-code-editor-readonly={!canWriteProject ? 'true' : undefined}
                              onChange={(e) => {
                                if (canWriteProject && !isHydratingTargetScreen) {
                                  setCodeDraft(e.target.value);
                                }
                              }}
                              spellCheck={false}
                              className="thin-scroll flex-1 resize-none bg-[#171717] p-4 font-mono text-[11.5px] leading-relaxed text-[#e5e5e5] outline-none"
                            />
                          }
                        >
                          <LazyCodeMirrorHtmlEditor
                            value={canWriteProject ? codeDraft : rawHtml}
                            readOnly={!canWriteProject || isHydratingTargetScreen}
                            onChange={(nextVal) => {
                              if (canWriteProject && !isHydratingTargetScreen) {
                                setCodeDraft(nextVal);
                              }
                            }}
                            onSaveShortcut={() => {
                              if (!canWriteProject || codeDraft === rawHtml) return;
                              commitWithHistory(
                                codeDraft,
                                isEn
                                  ? `Manual HTML edit (${activeFilePath})`
                                  : `手写源码更新 (${activeFilePath})`,
                                codeSyncRef.current.baseHtml
                              );
                              setEditNotice(
                                isEn
                                  ? `Saved HTML (${activeFilePath})`
                                  : `已保存源码 (${activeFilePath})`
                              );
                              setTimeout(() => setEditNotice(null), 2000);
                            }}
                            focusOdRequest={codeFocusOdRequest}
                            openSearchSeq={codeSearchSeq}
                            onCursorElementChange={(hit) => {
                              setCodeCursorElement(hit);
                              if (codeSplitMode && hit?.odId) {
                                iframeRef.current?.contentWindow?.postMessage(
                                  {
                                    type: 'od-edit-selected-target',
                                    id: hit.odId,
                                    emitSelect: false,
                                    scrollIntoView: true,
                                  },
                                  '*'
                                );
                              }
                            }}
                          />
                        </React.Suspense>
                      ) : (
                        <textarea
                          ref={codeTextareaRef}
                          data-i18n-raw="true"
                          value={canWriteProject ? codeDraft : rawHtml}
                          readOnly={!canWriteProject || isHydratingTargetScreen}
                          data-code-editor-readonly={!canWriteProject ? 'true' : undefined}
                          onChange={(e) => {
                            if (canWriteProject && !isHydratingTargetScreen) {
                              setCodeDraft(e.target.value);
                            }
                          }}
                          spellCheck={false}
                          className="thin-scroll flex-1 resize-none bg-[#171717] p-4 font-mono text-[11.5px] leading-relaxed text-[#e5e5e5] outline-none"
                        />
                      )}
                    </div>
                  )}

                  <div
                    className={
                      showCode
                        ? codeSplitMode
                          ? `relative min-h-0 min-w-0 flex-1 ${previewSurfaceBgClass} lg:h-full`
                          : 'hidden'
                        : 'relative h-full w-full min-h-0 min-w-0 flex-1'
                    }
                  >
                  <div className="absolute inset-0">
                <PreviewDrawOverlay
                  active={canWriteProject && drawOverlayOpen}
                  floatingContainerRef={previewStageRef}
                  safeInsets={overlayDrawerInsets}
                  layoutKey={prototypeLayoutKey}
                  onClose={() => setDrawOverlayOpen(false)}
                  onInspectRegion={handleInspectRegion}
                  onSubmitAnnotation={onSubmitDrawAnnotation}
                >
                  {/* In-Place Warm Multi-Screen Iframe Pool (zero DOM reparenting, zero blank flash) */}
                  <div className={`relative h-full w-full ${previewSurfaceBgClass}`}>
                    {Object.entries(warmSrcDocs).map(([fp, entry]) => {
                      const isActive = fp === activeFilePath;
                      const isUnderlay = !isActive && fp === transitionUnderlayFp;
                      const frameReadyKey = `${project.id}::${fp}::${popstateEpoch}::${entry.reloadRev}`;
                      return (
                        <iframe
                          key={`${project.id}::${fp}::${popstateEpoch}::${entry.reloadRev}`}
                          ref={getIframeRefCallback(fp)}
                          title={`${project.name}-${fp}`}
                          sandbox="allow-scripts allow-forms allow-pointer-lock"
                          allow="fullscreen"
                          srcDoc={entry.srcDoc}
                          onLoad={(e) => {
                            syncIframeRuntime(e.currentTarget.contentWindow, fp);
                            setTimeout(() => {
                              markWarmIframeKeyReady(frameReadyKey);
                            }, 3600);
                          }}
                          className={
                            isActive
                              ? transitionUnderlayFp
                                ? `pointer-events-none absolute inset-0 z-10 block h-full w-full border-0 opacity-0 ${previewSurfaceBgClass}`
                                : `block h-full w-full border-0 ${previewSurfaceBgClass}`
                              : isUnderlay
                                ? `block h-full w-full border-0 ${previewSurfaceBgClass}`
                                : 'hidden'
                          }
                        />
                      );
                    })}
                    {activeStreamingShellSrcDoc &&
                      streamingHtmlPreview &&
                      (streamingHtmlPreview.filePath === activeFilePath ||
                        !(streamingHtmlPreview.filePath in (project.files || {}))) && (
                        <div
                          data-hidesign-streaming-preview-stage="true"
                          className={`absolute inset-0 z-10 ${previewSurfaceBgClass}`}
                        >
                          <iframe
                            key={`stream-overlay-${streamingHtmlPreview.toolCallId}`}
                            ref={streamingIframeRef}
                            title={`${project.name}-${streamingHtmlPreview.filePath}-streaming`}
                            sandbox="allow-scripts"
                            srcDoc={activeStreamingShellSrcDoc}
                            onLoad={pushLatestStreamingHtmlToIframe}
                            className={`block h-full w-full border-0 ${previewSurfaceBgClass}`}
                          />
                          <div
                            data-hidesign-streaming-preview-badge="true"
                            className="pointer-events-none absolute top-3 left-3 z-20 inline-flex items-center gap-1.5 rounded-full border border-black/[0.1] bg-white/95 px-2.5 py-1 text-[11px] font-medium text-[#181715] shadow-[0_6px_18px_rgba(20,20,19,0.1)] backdrop-blur-md"
                          >
                            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#181715]" />
                            <span>{tx('正在流式构建画面', 'Live streaming preview')}</span>
                            <span className="font-mono text-[10.5px] text-[#68665f]">
                              <RawText>{streamingHtmlPreview.filePath}</RawText>
                            </span>
                            <span className="text-[10.5px] font-normal text-[#8a8880]">
                              {tx('· 交互脚本将在生成后激活', '· Interactive scripts activate on completion')}
                            </span>
                          </div>
                        </div>
                      )}
                  </div>

                  {/* Live Remote Collaborator Cursors over Prototype Preview */}
                  <PrototypeRemoteCursorsOverlay
                    peers={collabPeers}
                    cursorStore={collabCursorStore}
                    activeFilePath={activeFilePath}
                  />

                  {/* Live DOM-Anchored Comment Pin Badges (locked 1:1 to iframe elements; popovers float outside frame below) */}
                  {showPins && !drawOverlayOpen && !editMode && (
                    <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
                      {resolvedScreenPins.map(({ cmt, index, resolved, leftStyle, topStyle, offscreen }) => {
                        const isOpenPin = activePinId === cmt.id;
                        const isResolved = cmt.status === 'resolved_by_agent';
                        return (
                          <div
                            key={cmt.id}
                            style={{
                              left: leftStyle,
                              top: topStyle,
                              opacity: offscreen ? 0.22 : 1,
                            }}
                            className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 transition-opacity duration-100"
                          >
                            <button
                              type="button"
                              data-comment-pin="true"
                              onClick={() => {
                                setPendingPin(null);
                                if (isOpenPin) {
                                  setActivePinId(null);
                                } else {
                                  setActivePinId(cmt.id);
                                  if (offscreen) {
                                    requestScrollToCommentAnchor(cmt, 'smooth');
                                  }
                                }
                              }}
                              className={`grid h-6 w-6 place-items-center rounded-full border-2 border-white font-mono text-[10.5px] font-semibold shadow-md transition hover:scale-105 ${
                                isResolved
                                  ? 'bg-[#bdbcb6] text-white'
                                  : isOpenPin
                                    ? 'bg-[#141413] text-white ring-2 ring-[#141413]/25'
                                    : 'bg-[#141413] text-white'
                              }`}
                              data-i18n-raw="true"
                              title={`${formatCommentElementLabel(cmt.elementLabel, locale)} (${resolved.state}): ${cmt.body}`}
                            >
                              {isResolved ? '✓' : index + 1}
                            </button>
                          </div>
                        );
                      })}

                      {/* Temporary Live-Tracked Anchor Marker while Composing a New Pin */}
                      {pendingPin && resolvedPendingPin && (
                        <div
                          aria-hidden="true"
                          style={{
                            left: resolvedPendingPin.leftStyle,
                            top: resolvedPendingPin.topStyle,
                            opacity: resolvedPendingPin.offscreen ? 0.25 : 1,
                          }}
                          className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 transition-opacity duration-100"
                        >
                          <span
                            data-comment-pin="true"
                            className="grid h-5 w-5 place-items-center rounded-full border-2 border-white bg-[#141413] text-[10px] font-semibold text-white shadow-md ring-4 ring-[#141413]/15"
                          >
                            +
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </PreviewDrawOverlay>
                  </div>
                  </div>
                    </div>
                  )}
                  {keepWarmFlowCanvasMounted && (
                    <PrototypeFlowCanvas
                      project={project}
                      activeFilePath={activeFilePath}
                      tokensCss={rawTokensCssProp}
                      brandFontCss={brandFontCss}
                      brandAssets={brandAssets}
                      resourceInlineMap={resourceInlineMap}
                      tokensPending={tokensPending}
                      tweaks={tweaks}
                      themePolarity={themePolarity}
                      viewState={viewState}
                      viewportPreset={flowViewportPreset}
                      initialStore={flowInitialStore}
                      canWriteProject={canWriteProject}
                      isLiveModel={isLiveModel}
                      agentBusy={agentBusy}
                      active={flowCanvasMode}
                      safeInsets={overlayDrawerInsets}
                      suspendGlobalShortcuts={Boolean(
                        externalOverlayOpen ||
                          deckMode ||
                          stateMenuOpen ||
                          presenceMenuOpen ||
                          addingScreen ||
                          renamingScreenFp ||
                          confirmDeleteScreenFp ||
                          confirmCollapseSingle
                      )}
                      onSelectScreen={(fp, openEdit) => {
                        setFlowCanvasMode(false);
                        requestSwitchScreenFile(fp);
                        if (openEdit && canWriteProject) {
                          setEditMode(true);
                        }
                      }}
                      onCreateBrokenLinkScreen={onCreateBrokenLinkScreen}
                      onExitFlowCanvas={() => {
                        if (showTweaks) {
                          setShowTweaks(false);
                          return;
                        }
                        setFlowCanvasMode(false);
                      }}
                    />
                  )}
                </>
              )}
              </div>

              {/* Floating Comment Pin Detail & Composer Popovers (escaped from 390px/768px overflow-hidden frame) */}
              {isDeviceFramedView && showPins && !drawOverlayOpen && !editMode && activePinEntry && (
                <FloatingStagePopover
                  anchor={{
                    x: prototypeStageMetrics.frameOffset.left + activePinEntry.pinX,
                    y: prototypeStageMetrics.frameOffset.top + activePinEntry.pinY,
                    width: 24,
                    height: 24,
                  }}
                  stageSize={prototypeStageMetrics.stageSize}
                  frameOffset={prototypeStageMetrics.frameOffset}
                  safeInsets={overlayDrawerInsets}
                  estimatedWidth={256}
                  estimatedHeight={184}
                  preferredPlacement="side"
                  gap={12}
                  margin={12}
                  ready={prototypeStageMetrics.measured}
                  dataPopoverKind="pin-detail"
                  className="w-64 rounded-[10px] border border-black/[0.12] bg-white p-3 text-[12px] shadow-[0_12px_32px_rgba(20,20,19,0.16)]"
                >
                  {localizeNode((() => {
                    const { cmt, resolved } = activePinEntry;
                    const isResolved = cmt.status === 'resolved_by_agent';
                    return (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-[#141413]">
                            <RawText>{formatCollaboratorDisplayName(cmt.author, locale)}</RawText>
                          </span>
                          <button
                            type="button"
                            onClick={() => setActivePinId(null)}
                            className="rounded p-0.5 text-[#8e8d87] hover:bg-black/[0.04]"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                        <div className="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] text-[#8e8d87]">
                          <span className="truncate">
                            <RawText>{formatCommentElementLabel(cmt.elementLabel, locale)}</RawText>
                          </span>
                          <span className="shrink-0">{resolved.state}</span>
                        </div>
                        <p className="mt-2 rounded-[7px] bg-[#f8f8f7] p-2 text-[12px] leading-relaxed text-[#141413]">
                          <CommentBodyWithMentions body={cmt.body} mentions={cmt.mentions} />
                        </p>
                        {(canWriteProject ||
                          canManageComments ||
                          Boolean(currentUserId && cmt.authorUserId === currentUserId)) && (
                          <div className="mt-2.5 flex items-center gap-1.5">
                            {canWriteProject && (
                              <button
                                type="button"
                                onClick={() => {
                                  onQuoteToChat(
                                    isEn
                                      ? `[Comment Pin · ${cmt.filePath} · ${formatCommentElementLabel(cmt.elementLabel, 'en')}] ${cmt.body}`
                                      : `[评论图钉 · ${cmt.filePath} · ${formatCommentElementLabel(cmt.elementLabel, 'zh')}] ${cmt.body}`
                                  );
                                  setActivePinId(null);
                                }}
                                className="inline-flex h-7 flex-1 items-center justify-center rounded-[6px] border border-transparent bg-[#141413] text-[11px] font-medium text-white hover:bg-[#2b2b28]"
                              >
                                引用修改
                              </button>
                            )}
                            {canManageComments && (
                              <button
                                type="button"
                                onClick={() => void onResolveComment(cmt.id, !isResolved)}
                                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-black/[0.1] text-[11px] text-[#575652] hover:border-black/[0.25]"
                                title={isResolved ? '重新打开' : '标记已解决'}
                              >
                                <Check className="h-3 w-3" />
                              </button>
                            )}
                            {(canManageComments ||
                              Boolean(currentUserId && cmt.authorUserId === currentUserId)) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setActivePinId(null);
                                  void onDeleteComment(cmt.id);
                                }}
                                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-black/[0.1] text-[11px] text-[#8e8d87] hover:border-red-300 hover:text-red-600"
                                title="删除评论"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        )}
                      </>
                    );
                  })())}
                </FloatingStagePopover>
              )}

              {isDeviceFramedView &&
                showPins &&
                !drawOverlayOpen &&
                !editMode &&
                pendingPin &&
                resolvedPendingPin && (
                <FloatingStagePopover
                  anchor={{
                    x: prototypeStageMetrics.frameOffset.left + resolvedPendingPin.x,
                    y: prototypeStageMetrics.frameOffset.top + resolvedPendingPin.y,
                    width: 20,
                    height: 20,
                  }}
                  stageSize={prototypeStageMetrics.stageSize}
                  frameOffset={prototypeStageMetrics.frameOffset}
                  safeInsets={overlayDrawerInsets}
                  estimatedWidth={288}
                  estimatedHeight={168}
                  preferredPlacement="side"
                  gap={12}
                  margin={12}
                  ready={prototypeStageMetrics.measured}
                  dataPopoverKind="pin-composer"
                  className="w-72 rounded-[10px] border border-black/[0.18] bg-white p-3 text-[12px] shadow-[0_14px_36px_rgba(20,20,19,0.16)]"
                >
                  {localizeNode(
                    <form onSubmit={handleConfirmPinComment}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-[10.5px] text-[#666560]">
                          <RawText>{pendingPin.elementLabel}</RawText>
                        </span>
                        <button
                          type="button"
                          onClick={() => setPendingPin(null)}
                          className="rounded p-0.5 text-[#8e8d87] hover:bg-black/[0.04]"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <MentionTextarea
                        autoFocus
                        rows={2}
                        value={pinDraftBody}
                        onChange={setPinDraftBody}
                        members={workspaceMembers}
                        currentUserId={currentUserId}
                        onMentionedIdsChange={setPinMentionedUserIds}
                        placeholder="记录具体的修改意见，输入 @ 可提醒成员..."
                        className="mt-2 w-full resize-none rounded-[7px] border border-black/[0.1] bg-[#fafaf9] p-2 text-[12px] outline-none focus:border-black/[0.28] focus:bg-white"
                      />
                      <div className="mt-2 flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setPendingPin(null)}
                          className="rounded-[6px] px-2.5 py-1 text-[11px] text-[#666560] hover:bg-black/[0.04]"
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          disabled={!pinDraftBody.trim()}
                          className="inline-flex items-center gap-1 rounded-[6px] bg-[#141413] px-3 py-1 text-[11px] font-medium text-white disabled:opacity-40"
                        >
                          <Send className="h-3 w-3" /> 保存图钉
                        </button>
                      </div>
                    </form>
                  )}
                </FloatingStagePopover>
              )}
            </div>

            {/* Right Panel #1: ManualEditPanel */}
            {canWriteProject && editMode && !showCode && !flowCanvasMode && !inspectMetaFile && (
              <React.Suspense fallback={null}>
                <LazyManualEditPanel
                  target={selectedEditTarget}
                  selectedIds={selectedEditIds}
                  tokensCss={tokensCss}
                  componentsHtml={resolvedComponentsHtml}
                  brandAssets={brandAssets}
                  workspaceResources={workspaceResources}
                  flowReorderMode={flowReorderMode}
                  onToggleFlowReorderMode={handleToggleFlowReorderMode}
                  onOpenBrandAssetsModal={
                    onOpenBrandAssetsModal ? handleOpenBrandAssetsFromEdit : undefined
                  }
                  onOpenResourceDrawer={toggleResourceDrawer}
                  onSaveElementToResourceLibrary={
                    onCreateResource
                      ? async (item) => {
                          await onCreateResource({
                            projectId: effectiveCanWriteDs ? null : project.id,
                            kind: item.kind,
                            name: item.name,
                            textContent: item.textContent,
                          });
                        }
                      : undefined
                  }
                  onNotify={onNotify}
                  contextKey={fileKey}
                  historyRev={manualEditHistoryRev}
                  onPreviewStyles={handlePreviewManualStyles}
                  onPreviewText={handlePreviewManualText}
                  onPreviewTextSegment={handlePreviewManualTextSegment}
                  onPreviewImage={handlePreviewManualImage}
                  onPreviewAttributes={handlePreviewManualAttributes}
                  onApplyPatch={applyEditPatchToSource}
                  onApplyPatches={applyEditPatchesToSource}
                  onSelectTargetById={handleSelectManualTargetById}
                  onHoverTargetById={handleHoverManualTargetById}
                  onUndo={handleUndo}
                  onRedo={handleRedo}
                  canUndo={canUndo}
                  canRedo={canRedo}
                  bottomSplitBelowLg={!chatCollapsed}
                  onRegisterFlush={handleRegisterManualEditFlush}
                  onQuoteToChat={handleQuoteManualTarget}
                  onClose={handleCloseEditMode}
                />
              </React.Suspense>
            )}

            {/* Right Panel #2: Quiet Side Tweaks Inspector (floating drawer below xl, docked at xl+) */}
            {canWriteProject && showTweaks && !editMode && (
              <TweaksInspectorDrawer
                projectId={project.id}
                tweaks={tweaks}
                themePolarity={themePolarity}
                dsIsNativeDark={themeInfo.dsIsNativeDark}
                designSystems={designSystems}
                workspaceFonts={workspaceFontsForProject}
                activeDesignSystemSlug={project.productGraph.designSystemSlug}
                onSelectDesignSystem={onSelectDesignSystem}
                prototypeDesignSystemChanged={workflow.prototypeDesignSystemChanged}
                isLiveModel={isLiveModel}
                agentBusy={agentBusy}
                onRestylePrototypeWithDesignSystem={() => void onSyncPrototypeFromIdea()}
                onPreviewTweaks={handlePreviewTweaks}
                onCommitTweaks={onUpdateTweaks}
                onChangeThemePolarity={handleChangeThemePolarity}
                onResetTweaks={handleResetTweaks}
                allowExternalAssets={allowExternalPrototypeAssets}
                onToggleAllowExternalAssets={
                  onUpdatePrototypeConfig
                    ? (next) => onUpdatePrototypeConfig({ allowExternalAssets: next })
                    : undefined
                }
                bottomSplitBelowLg={!chatCollapsed}
                onClose={handleCloseTweaks}
                onRegisterFlush={onRegisterTweaksFlush}
              />
            )}
          </div>
        </div>
      )}

      {/* Offscreen 390x844 Mobile Media-Query Telemetry Probe (mounted briefly post-generation only) */}
      {stage === 'prototype' && activeMobileProbe && (
        <iframe
          key={activeMobileProbe.requestId}
          ref={mobileProbeIframeRef}
          title="hidesign-mobile-390-probe"
          aria-hidden="true"
          tabIndex={-1}
          sandbox="allow-scripts"
          srcDoc={activeMobileProbe.srcDoc}
          onLoad={(e) => {
            const win = e.currentTarget.contentWindow;
            if (!win) return;
            setTimeout(() => {
              try {
                win.postMessage(
                  {
                    type: 'HIDESIGN_RUN_FIRST_FRAME_AUDIT',
                    requestId: activeMobileProbe.requestId,
                    checkDualTheme: false,
                    checkOverflow: true,
                  },
                  '*'
                );
              } catch {
                // ignore
              }
            }, 140);
          }}
          style={{
            position: 'fixed',
            left: '-9999px',
            top: 0,
            width: '390px',
            height: '844px',
            visibility: 'hidden',
            pointerEvents: 'none',
            border: 0,
          }}
        />
      )}

      {/* Prototype Runtime Script Error Self-Heal Bar */}
      {stage === 'prototype' && runtimeError && !agentBusy && (
        <div
          data-hidesign-bottom-dock="prototype-error-bar"
          className="od-safe-float-bottom-4 pointer-events-auto absolute right-4 bottom-4 left-4 z-30 mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-2 rounded-[9px] border border-amber-300/80 bg-amber-50/95 px-3.5 py-2 text-[11.5px] text-[#3d3d3a] shadow-[0_8px_24px_rgba(20,20,19,0.12)] backdrop-blur-md"
        >
          <div className="min-w-0 flex-1">
            <span className="font-medium text-[#141413]">检测到原型脚本异常：</span>
            <span className="font-mono text-[11px] text-[#666560]">
              <RawText>{runtimeError.message}</RawText>
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {canWriteProject && isLiveModel && onFixRuntimeError && (
              <button
                type="button"
                onClick={() => {
                  const err = runtimeError;
                  setRuntimeError(null);
                  void onFixRuntimeError(err.filePath, err.message);
                }}
                className="rounded-[6px] bg-[#181715] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#2e2c29]"
              >
                自动修复
              </button>
            )}
            <button
              type="button"
              onClick={() => setRuntimeError(null)}
              className="rounded-[6px] px-2 py-1 text-[11px] text-[#666560] hover:bg-black/[0.06]"
            >
              忽略
            </button>
          </div>
        </div>
      )}

      {/* Non-blocking Workspace Activity Pill for Prototype (Sketch renders its own inside the canvas flex area above the docked bar) */}
      {Boolean(agentStage) && stage === 'prototype' && hasPrototypeFiles && (
        <div
          data-hidesign-bottom-dock="workspace-activity-pill"
          className="od-safe-float-bottom-4 pointer-events-auto absolute right-4 bottom-4 z-30 flex max-w-[calc(100%-32px)] items-center gap-2 rounded-full border border-black/[0.1] bg-white/95 px-3 py-1.5 text-[11.5px] text-[#141413] shadow-[0_8px_24px_rgba(20,20,19,0.12)] backdrop-blur-md"
        >
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#141413]" />
          <span className="max-w-[220px] truncate">
            {agentStatusLabel ? t(agentStatusLabel) : tx('HiDesign 正在处理...', 'HiDesign is working...')}
          </span>
          {canWriteProject && onStopAgent && (
            <button
              type="button"
              onClick={onStopAgent}
              className="shrink-0 rounded-full bg-black/[0.06] px-2 py-0.5 text-[10.5px] font-medium text-[#575652] transition hover:bg-black/[0.12] hover:text-[#141413]"
            >
              停止
            </button>
          )}
        </div>
      )}

      {/* Fullscreen Interactive Deck Presentation Overlay (with full Design Tokens + Tweaks sync!) */}
      {deckMode && (() => {
        const activeDeckScreenIdx = screens.findIndex((s) => s.filePath === activeFilePath);
        const prevDeckScreen = activeDeckScreenIdx > 0 ? screens[activeDeckScreenIdx - 1] : null;
        const nextDeckScreen =
          activeDeckScreenIdx >= 0 && activeDeckScreenIdx < screens.length - 1
            ? screens[activeDeckScreenIdx + 1]
            : null;
        const deckDsLabel = formatDesignSystemCompactLabel(
          project.productGraph.designSystemSlug,
          designSystems,
          locale
        );
        const deckMetaText = deckDsLabel
          ? `${deckDsLabel} · ${activeFilePath}`
          : activeFilePath;

        return (
          <div
            data-hidesign-fullscreen-overlay="deck"
            className="fixed inset-0 z-50 flex flex-col bg-[#141413]"
          >
            <div
              data-hidesign-overlay-top-region="deck-header"
              className="od-safe-deck-header flex h-11 shrink-0 items-center justify-between gap-2 border-b border-white/10 px-3 text-white md:px-5"
            >
              <div className="flex min-w-0 max-w-[84px] shrink items-center gap-2 sm:max-w-[100px] sm:gap-3 md:max-w-[150px] lg:max-w-[260px] xl:max-w-[380px]">
                <span className="truncate text-[13px] font-medium">
                  <RawText>{project.name}</RawText>
                </span>
                <span
                  className="hidden truncate font-mono text-[11px] text-white/45 lg:inline"
                  title={deckMetaText}
                >
                  <RawText>{deckMetaText}</RawText>
                </span>
              </div>
              <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5">
                <div
                  ref={deckTabsRef}
                  className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto -my-1 px-1 py-1 scroll-px-1"
                >
                  {screens.map((scr, idx) => (
                    <button
                      key={scr.filePath}
                      type="button"
                      onClick={() => selectDeckScreenFile(scr.filePath)}
                      title={`${scr.title || scr.filePath} (${scr.filePath})`}
                      aria-current={scr.filePath === activeFilePath ? 'page' : undefined}
                      className={`inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-[6px] px-2.5 text-[11.5px] transition focus-visible:outline-white/45 ${
                        scr.filePath === activeFilePath
                          ? 'bg-white font-medium text-[#141413]'
                          : 'text-white/60 hover:bg-white/10 hover:text-white'
                      }`}
                    >
                      {idx + 1}. <RawText>{scr.title || scr.filePath}</RawText>
                    </button>
                  ))}
                </div>

                {/* Multi-screen Deck prev/next controls in top bar (outside iframe so bottom prototype UI is never occluded) */}
                {screens.length > 1 && (
                  <div
                    role="group"
                    aria-label="演示页面切换"
                    data-hidesign-deck-nav="prev-next"
                    className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-[6px] border border-white/15 bg-white/5 p-[2px]"
                  >
                    <button
                      type="button"
                      disabled={!prevDeckScreen}
                      onClick={() => {
                        if (prevDeckScreen) selectDeckScreenFile(prevDeckScreen.filePath);
                      }}
                      title={
                        prevDeckScreen
                          ? `上一页：${prevDeckScreen.title || prevDeckScreen.filePath} (←)`
                          : '已是第一页'
                      }
                      aria-label="上一页"
                      className="grid h-full w-[22px] place-items-center rounded-[3px] text-white/75 transition enabled:hover:bg-white/10 enabled:hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                    </button>
                    <span className="hidden select-none px-1 font-mono text-[10.5px] tabular-nums text-white/55 md:inline">
                      {activeDeckScreenIdx >= 0 ? activeDeckScreenIdx + 1 : '–'}/{screens.length}
                    </span>
                    <button
                      type="button"
                      disabled={!nextDeckScreen}
                      onClick={() => {
                        if (nextDeckScreen) selectDeckScreenFile(nextDeckScreen.filePath);
                      }}
                      title={
                        nextDeckScreen
                          ? `下一页：${nextDeckScreen.title || nextDeckScreen.filePath} (→)`
                          : '已是最后一页'
                      }
                      aria-label="下一页"
                      className="grid h-full w-[22px] place-items-center rounded-[3px] text-white/75 transition enabled:hover:bg-white/10 enabled:hover:text-white disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <ArrowRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {/* Deck Orthogonal View State Popover */}
                <div ref={deckStateMenuRef} className="relative shrink-0">
                  <button
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={deckStateMenuOpen}
                    onClick={() => setDeckStateMenuOpen((v) => !v)}
                    className={`inline-flex h-7 items-center gap-1 rounded-[6px] border px-2 text-[11.5px] transition ${
                      viewState !== 'populated'
                        ? 'border-white bg-white font-medium text-[#141413]'
                        : 'border-white/15 bg-white/5 text-white/80 hover:bg-white/10 hover:text-white'
                    }`}
                    title="切换演示视图态"
                  >
                    {renderViewStateIcon(viewState, 'h-3 w-3 shrink-0')}
                    <span className="hidden sm:inline">
                      {VIEW_STATES.find((m) => m.id === viewState)?.label || '正常态'}
                    </span>
                    <ChevronDown className="h-3 w-3 opacity-70" />
                  </button>
                  {deckStateMenuOpen && (
                    <div className="absolute right-0 top-full z-50 mt-1.5 min-w-44 w-max whitespace-nowrap rounded-[9px] border border-white/15 bg-[#1e1e1c] p-1 text-[12px] text-white shadow-2xl">
                      {VIEW_STATES.map((st) => {
                        const isNative =
                          st.id === 'populated' || Boolean(activeScreenCaps?.nativeStates[st.id]);
                        return (
                          <button
                            key={st.id}
                            type="button"
                            onClick={() => {
                              setViewState(st.id);
                              setDeckStateMenuOpen(false);
                            }}
                            className={`flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-left transition ${
                              viewState === st.id
                                ? 'bg-white font-medium text-[#141413]'
                                : 'text-white/80 hover:bg-white/10'
                            }`}
                          >
                            {renderViewStateIcon(st.id, 'h-3.5 w-3.5 shrink-0')}
                            <span className="flex-1">{st.label}</span>
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                isNative ? 'bg-emerald-400' : 'bg-white/25'
                              }`}
                            />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Deck Theme Polarity Switcher */}
                {canWriteProject && (
                  <div
                    role="group"
                    aria-label="演示主题极性"
                    className="hidden h-7 shrink-0 items-center gap-0.5 rounded-[6px] border border-white/15 bg-white/5 p-[2px] sm:inline-flex"
                  >
                    {THEME_POLARITY_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleChangeThemePolarity(opt.id)}
                        title={`主题：${opt.label}`}
                        aria-label={`主题：${opt.label}`}
                        aria-pressed={themePolarity === opt.id}
                        className={`grid h-full w-[22px] place-items-center rounded-[3px] transition ${
                          themePolarity === opt.id
                            ? 'bg-white text-[#141413]'
                            : 'text-white/65 hover:bg-white/10 hover:text-white'
                        }`}
                      >
                        {opt.id === 'auto' ? (
                          <SunMoon className="h-3.5 w-3.5" />
                        ) : opt.id === 'light' ? (
                          <Sun className="h-3.5 w-3.5" />
                        ) : (
                          <Moon className="h-3.5 w-3.5" />
                        )}
                      </button>
                    ))}
                  </div>
                )}

                <div
                  role="group"
                  aria-label="演示设备尺寸"
                  className="hidden h-7 shrink-0 items-center gap-0.5 rounded-[6px] border border-white/15 bg-white/5 p-[2px] sm:inline-flex"
                >
                  {(
                    [
                      { id: 'desktop', icon: <Monitor className="h-3.5 w-3.5" />, title: '桌面端' },
                      { id: 'tablet', icon: <Tablet className="h-3.5 w-3.5" />, title: '平板 (768px)' },
                      { id: 'mobile', icon: <Smartphone className="h-3.5 w-3.5" />, title: '移动端 (390px)' },
                    ] as const
                  ).map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() => {
                        setExplicitViewportSelected(true);
                        setViewport(v.id);
                      }}
                      title={v.title}
                      aria-label={v.title}
                      aria-pressed={viewport === v.id}
                      className={`grid h-full w-[22px] place-items-center rounded-[3px] transition ${
                        viewport === v.id
                          ? 'bg-white text-[#141413]'
                          : 'text-white/65 hover:bg-white/10 hover:text-white'
                      }`}
                    >
                      {v.icon}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setDeckStateMenuOpen(false);
                    setDeckMode(false);
                  }}
                  className="ml-0.5 inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-[6px] border border-white/15 px-2.5 text-[11.5px] text-white/75 hover:bg-white/10 md:ml-1.5"
                >
                  退出 (ESC)
                </button>
              </div>
            </div>
            <div className="od-safe-deck-stage relative flex min-h-0 flex-1 items-center justify-center p-5">
              <iframe
                key={`deck-${project.id}-${activeFilePath}-${navEnvRev}-${allowExternalPrototypeAssets ? 'ext1' : 'ext0'}`}
                ref={deckIframeRef}
                title={`deck-${activeFilePath}`}
                srcDoc={deckSrcDoc}
                sandbox="allow-scripts allow-forms allow-pointer-lock"
                allow="fullscreen"
                className={`h-full w-full border border-white/10 ${previewSurfaceBgClass} shadow-2xl transition-[max-width,border-radius] duration-200 ${
                  viewport === 'mobile'
                    ? 'max-w-[390px] rounded-[18px]'
                    : viewport === 'tablet'
                      ? 'max-w-[768px] rounded-[14px]'
                      : 'max-w-full rounded-[10px]'
                }`}
                onLoad={() => {
                  const win = deckIframeRef.current?.contentWindow;
                  if (!win) return;
                  const s = syncStateRef.current;
                  const polarity = getTweaksThemePolarity(s.tweaks);
                  const info = resolveEffectiveThemePolarity(s.tweaks, s.tokensCss, polarity);
                  const vars = buildExplicitTweaksVars(s.tweaks, s.tokensCss, polarity, {
                    designSystemOverride: s.designSystemOverride,
                  });
                  win.postMessage({ type: 'HIDESIGN_SET_LOCALE', locale: s.locale }, '*');
                  win.postMessage({ type: 'HIDESIGN_UPDATE_DESIGN_TOKENS', css: s.tokensCss }, '*');
                  win.postMessage(
                    {
                      type: 'HIDESIGN_SET_THEME',
                      polarity,
                      effectivePolarity: info.effectivePolarity,
                      designSystemOverride: s.designSystemOverride,
                    },
                    '*'
                  );
                  win.postMessage({ type: 'HIDESIGN_UPDATE_TOKENS', cssVars: vars }, '*');
                  win.postMessage({ type: 'HIDESIGN_STORE_SYNC', store: sharedStoreRef.current }, '*');
                  win.postMessage(
                    {
                      type: 'HIDESIGN_NAV_PARAMS',
                      query: navParamsRef.current.query,
                      hash: navParamsRef.current.hash,
                    },
                    '*'
                  );
                  win.postMessage({ type: 'HIDESIGN_SET_STATE', mode: s.viewState }, '*');
                  win.postMessage({ type: 'HIDESIGN_ANCHOR_TRACKING', enabled: false }, '*');
                  win.postMessage({ type: 'HIDESIGN_COLLAB_POINTER_TRACKING', enabled: false }, '*');
                }}
              />
            </div>
          </div>
        );
      })()}
      {resourceDrawerOpen && (
        <div className="pointer-events-none absolute inset-x-0 top-[40px] bottom-0 z-30">
          <ProjectResourceDrawer
            open={resourceDrawerOpen}
            projectId={project.id}
            stage={stage}
            resources={workspaceResources}
            brandKits={brandKits}
            mountedBrandKitId={project.productGraph.brandKitId}
            boundResourceUris={project.productGraph.boundResourceUris}
            activeTargetTag={selectedEditTarget?.tagName?.toLowerCase()}
            canWriteProject={canWriteProject}
            canWriteWorkspaceResources={effectiveCanWriteDs}
            canManageOfficialLock={canManageOfficialLock}
            onChangeMountedBrandKit={onChangeMountedBrandKit}
            onToggleBindResource={onToggleBindResource}
            onInsertStencil={handleInsertStencilResource}
            onApplyResourceToPrototype={handleApplyResourceToPrototype}
            onStartPrototypeDrag={() => {
              if (stage === 'prototype' && canWriteProject && !editMode) {
                setEditMode(true);
              }
            }}
            onCreateResource={async (payload) => {
              if (!onCreateResource) throw new Error('当前工作区只读');
              return onCreateResource(payload);
            }}
            onPromoteResource={async (id) => {
              if (onPromoteResource) await onPromoteResource(id);
            }}
            onDeleteResource={async (id) => {
              if (onDeleteResource) await onDeleteResource(id);
            }}
            onOpenFullLibrary={onOpenFullResourceLibrary}
            onNotify={onNotify}
            onClose={toggleResourceDrawer}
          />
        </div>
      )}
    </section>
    )}
    </KitLocaleProvider>
  );
});
ProjectRightWorkspace.displayName = 'ProjectRightWorkspace';
