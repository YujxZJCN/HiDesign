'use client';

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  parseSketchWorkspaceDocument,
  serializeExcalidrawSketchScene,
  type ExcalidrawSketchScene,
} from '@hidesign/open-design-kit/sketch-model';
import type { DrawAnnotationSubmission } from '@hidesign/open-design-kit/draw-overlay';
import {
  formatSelfHealPromptFromTelemetry,
  hasActionableFirstFrameTelemetry,
  type PrototypeFirstFrameTelemetry,
} from '@hidesign/open-design-kit/preview-runtime';
import {
  addScopeOptionToProject,
  applyDesignTweaksPatch,
  applySketchElementPatchesCrdt,
  applyScopeOptionUpdate,
  applyTensionCardUpdate,
  applyWireframePresetToSketchSceneJson,
  areSketchScenesEquivalent,
  buildBrandAssetsFontFaceCss,
  buildCompactSketchKeepaliveDelta,
  buildSnapshotResourceLock,
  detectOutdatedProjectResources,
  expandComponentResourceForCanvas,
  upgradeExpandedComponentsInHtml,
  WORKSPACE_ROLE_RANK,
  buildReverseSyncToIdeaPrompt,
  buildReverseSyncToSketchPrompt,
  coalesceProjectPatchPayloads,
  collapseProjectToSingleScreen,
  computeProjectPatch,
  computePrototypeContentRev,
  computeSketchContentRev,
  countSemanticSketchElementsFromArray,
  countSketchScreenFrames,
  deleteScreenFromProject,
  dismissPrototypeDesignSystemDrift,
  dismissPrototypeDrift,
  dismissReversePrototypeDrift,
  dismissSketchDrift,
  ensureSnapshotBeforeOverwrite,
  evaluateStageWorkflow,
  extractHtmlTitle,
  formatActiveModelTriggerLabel,
  formatModelDisplayLabel,
  formatModelRoutingTooltipSummary,
  formatSavedModelOptionLabel,
  getAiProviderLabel,
  getAiProviderShortTag,
  getArtifactVersionKey,
  getBranchDisplayLabel,
  getTweaksThemePolarity,
  getWorkspaceRoleLabel,
  hasOmittedVersionContent,
  hasWorkspacePermission,
  isCustomVersionBranch,
  isEffectiveWorkspaceOwner,
  isLocalCliProvider,
  isRawSketchSkeleton,
  isViewNavigationOnlyProjectPatch,
  LOCAL_CLI_DEFAULT_MODEL,
  localizeSystemVersionLabel,
  mergeAgentResultIntoLatestProject,
  mergeCrdtSketchElementOrSlimPatch,
  mergeRefreshedProjectSummaries,
  mergeSketchElementsCrdt,
  mergeSketchSceneJsonCrdt,
  normalizeFreedrawSketchScene,
  normalizeProjectRename,
  parseProjectUpdatedAtMs,
  prepareStageSyncBeforeActiveDesignSystemEdit,
  prepareStageSyncBeforeCustomDesignSystemEdit,
  prepareStageSyncBeforeDesignSystemMutation,
  prepareStageSyncBeforeIdeaMutation,
  prepareStageSyncBeforePrototypeMutation,
  buildWireframePromptDirective,
  formatWireframeConfigLabel,
  formatWireframeDeviceLabel,
  formatWireframeLayoutLabel,
  migrateLegacyWireframeSelection,
  normalizeProjectScreens,
  normalizeProjectWireframeCompat,
  normalizePrototypeArchitecture,
  normalizeWireframeLayoutConfig,
  pickWinningSketchElement,
  prepareStageSyncBeforeSketchMutation,
  primeLiveSketchElementsCache,
  primeSanitizedSketchSceneFromMemory,
  reconcileSketchHydrationSync,
  removeScopeOptionFromProject,
  removeVersionWithReparent,
  reorderProjectScreens,
  resolveActiveBranchName,
  resolveEffectivePrototypeArchitecture,
  resolveEntryScreenFilePath,
  resolveParentVersionId,
  resolveWireframeConfig,
  rewriteScreenReferencesInProject,
  sanitizeExcalidrawSceneJson,
  sanitizeIdeaFeatureTitle,
  STAGE_META,
  translateUiText,
  type ActiveAgentPendingUser,
  type ActiveAgentRunSnapshot,
  type AgentStreamEvent,
  type AgentToolStepRecord,
  type AiProviderId,
  type AntiSlopFinding,
  type ApplyProjectPatchMergeSummary,
  type ArtifactVersionRecord,
  type AssetCatalog,
  type AuthCapabilities,
  type AuthMode,
  type AuthUser,
  type ByokProviderConfig,
  type ByokVaultStatus,
  type ContextChipRef,
  type CritiqueItemRecord,
  type DesignSystemCatalogItem,
  type DesignSystemSubscriptionRecord,
  type DesignTweaks,
  type NotificationRecord,
  type ProjectCommentRecord,
  type ProjectPatchPayload,
  type ProjectRecord,
  type ProjectSortOrder,
  type PrototypeConfig,
  type PrototypeViewState,
  type ReferenceImageAttachment,
  type SketchCrdtDeltaPayload,
  type SketchCrdtElement,
  type StageActionProposal,
  type StageMode,
  type StageSyncSource,
  type StreamingHtmlPreviewFrame,
  type TensionCard,
  type TensionShuffleJobSnapshot,
  type ThemePolarity,
  type UsageSummaryRecord,
  type UiLocale,
  type VersionActorInfo,
  type WireframeLayoutConfig,
  type WorkspaceBrandAssetKind,
  type WorkspaceBrandAssetRecord,
  type WorkspaceBrandKitRecord,
  type WorkspaceMemberInfo,
  type WorkspaceResourceFeedRecord,
  type WorkspaceResourceRecord,
  type WorkspaceResourceSubscriptionRecord,
  type WorkspaceRole,
  type WorkspaceSummary,
} from '@hidesign/shared';
import {
  attachParentResourceFetchResponder,
  buildStudioFontResourcesCss,
  buildSynchronousResourceInlineMap,
  notifyMountedSandboxFramesResourceHostReady,
  prewarmWorkspaceFontBinaries,
} from '../../lib/parentResourceCache';
import type {
  CreateOrUpdateResourcePayload,
  UpsertBrandKitPayload,
} from './ResourceLibraryView';
import { useProjectCollaboration } from '../../lib/useProjectCollaboration';
import type { WorkspaceStateSyncPayload } from './AccountWorkspacePanel';
import { WorkspaceChrome } from './WorkspaceChrome';
import {
  EntryHomeView,
  type HomeSection,
  type ProjectLifecycleDraftInput,
} from './EntryHomeView';
import {
  appendErrorTurnToMessages,
  CHAT_PREPAINT_SCROLL_SCRIPT,
  createStreamingTextStore,
  preserveEphemeralErrorTurnsOnHydrate,
  ProjectChatPane,
  resolveErrorTurnModelIdentity,
  type ErrorTurnPartialProgress,
  type QueuedChatItem,
  type StreamingChatState,
  type StreamingTextStore,
} from './ProjectChatPane';
import type { ProjectRightWorkspaceProps } from './ProjectRightWorkspace';
import type { VersionTreeModalProps } from './VersionTreeModal';
import type { BrandAssetsModalProps } from './BrandAssetsModal';
import { preloadSketchCanvasModule } from './SketchCanvasHost';
import { SKETCH_PREVIEW_PREPAINT_SCRIPT } from '../../lib/sketchPreviewCache';
import {
  rasterizeSketchSceneToPngDataUrl,
  shouldAutoRasterizeSketchForRun,
} from '../../lib/sketchRasterizer';
import type { ProjectWorkspaceBootstrap } from '../../lib/workspaceBootstrapTypes';
import type { DesignSystemModalTab } from './DesignSystemModals';
import {
  buildHomeQueryFromSyncState,
  buildHomeSectionUrl,
  buildProjectQueryFromWorkspaceSnapshot,
  buildProjectWorkspaceUrl,
  getHomeSectionPath,
  parseStudioLocation,
  type AccountPanelTabId,
  type EntryHomeUrlFilterSnapshot,
  type HomeLibraryModalId,
  type HomeRouteQuery,
  type ParsedStudioLocation,
  type ProjectRightWorkspaceUrlSnapshot,
  type ProjectRouteQuery,
  type ProjectWorkspacePanelId,
  type ShareHandoffTabId,
} from '../../lib/studioRouting';

const ProjectRightWorkspace = dynamic<ProjectRightWorkspaceProps>(
  () => import('./ProjectRightWorkspace').then((mod) => mod.ProjectRightWorkspace),
  { ssr: true }
);

const DesignSystemPreviewModal = dynamic<
  React.ComponentProps<typeof import('./DesignSystemModals').DesignSystemPreviewModal>
>(() => import('./DesignSystemModals').then((mod) => mod.DesignSystemPreviewModal), {
  ssr: false,
});

const CreateDesignSystemModal = dynamic<
  React.ComponentProps<typeof import('./DesignSystemModals').CreateDesignSystemModal>
>(() => import('./DesignSystemModals').then((mod) => mod.CreateDesignSystemModal), {
  ssr: false,
});

const ExtractUrlDesignSystemModal = dynamic<
  React.ComponentProps<typeof import('./DesignSystemAcquireModals').ExtractUrlDesignSystemModal>
>(() => import('./DesignSystemAcquireModals').then((mod) => mod.ExtractUrlDesignSystemModal), {
  ssr: false,
});

const ImportDesignSystemModal = dynamic<
  React.ComponentProps<typeof import('./DesignSystemAcquireModals').ImportDesignSystemModal>
>(() => import('./DesignSystemAcquireModals').then((mod) => mod.ImportDesignSystemModal), {
  ssr: false,
});

const DesignSystemSubscriptionsModal = dynamic<
  React.ComponentProps<
    typeof import('./DesignSystemAcquireModals').DesignSystemSubscriptionsModal
  >
>(
  () => import('./DesignSystemAcquireModals').then((mod) => mod.DesignSystemSubscriptionsModal),
  { ssr: false }
);

const ModelSettingsModal = dynamic<
  React.ComponentProps<typeof import('../StudioModals').ModelSettingsModal>
>(() => import('../StudioModals').then((mod) => mod.ModelSettingsModal), {
  ssr: false,
});

const AuthModal = dynamic<React.ComponentProps<typeof import('../StudioModals').AuthModal>>(
  () => import('../StudioModals').then((mod) => mod.AuthModal),
  { ssr: false }
);

const ShareHandoffModal = dynamic<
  React.ComponentProps<typeof import('../StudioModals').ShareHandoffModal>
>(() => import('../StudioModals').then((mod) => mod.ShareHandoffModal), {
  ssr: false,
});

const CritiqueDrawer = dynamic<
  React.ComponentProps<typeof import('../StudioModals').CritiqueDrawer>
>(() => import('../StudioModals').then((mod) => mod.CritiqueDrawer), {
  ssr: false,
});

const VersionTreeModal = dynamic<VersionTreeModalProps>(
  () => import('./VersionTreeModal').then((mod) => mod.VersionTreeModal),
  { ssr: false }
);

const BrandAssetsModal = dynamic<BrandAssetsModalProps>(
  () => import('./BrandAssetsModal').then((mod) => mod.BrandAssetsModal),
  { ssr: false }
);
import { CommandPaletteModal } from './CommandPaletteModal';
import type { NotificationWorkspaceSyncEvent } from './NotificationBell';
import { subscribeSharedNotificationStream } from '../../lib/notificationStreamCoordinator';
import { StudioErrorBoundary } from './StudioErrorBoundary';
import {
  classifyDraggableToastRegion,
  computeToastLayout,
  type ToastLayoutStyle,
  type ViewportRect,
} from '../../lib/toastLayout';
import {
  installParentWebFontCacheResponder,
  isParentFontCacheHydrating,
  subscribeParentFontCacheHydration,
} from '../../lib/parentFontCache';
import {
  findDesignSystemBySlug,
  formatDesignSystemFullName,
} from '../../lib/designSystemDisplay';
import { getWireframeStyleSpec } from '../../lib/wireframeStyleMeta';
import {
  mergeSettledDesignTokens,
  selectMissingTokenSlugs,
} from '../../lib/thumbnailScale';
import { LOCALE_CHANGE_EVENT, RawText, useI18n } from '../../lib/i18n';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const sharedTextEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(str: string): number {
  if (sharedTextEncoder) {
    return sharedTextEncoder.encode(str).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * When merging a `?lite=1` project response (where historical versions carry `content: ''` +
 * `contentOmitted: true` to avoid transferring 20+ MB on initial load) against an already-hydrated
 * local copy, preserve any previously loaded version contents by version id and clear the
 * `contentOmitted` / `contentBytes` markers so diffing/restore never downgrade local version history.
 */
function preserveHydratedVersionContents(
  existing: ProjectRecord | undefined,
  incoming: ProjectRecord
): ProjectRecord {
  if (!existing || !existing.versions?.length || !incoming.versions?.length) {
    return incoming;
  }
  const contentById = new Map<string, string>();
  for (const v of existing.versions) {
    if (!v.contentOmitted && v.content) contentById.set(v.id, v.content);
  }
  if (contentById.size === 0) return incoming;
  let restoredAny = false;
  const mergedVersions = incoming.versions.map((v) => {
    if (v.contentOmitted || v.content === '') {
      const prevContent = contentById.get(v.id);
      if (prevContent !== undefined) {
        restoredAny = true;
        const { contentOmitted: _omitted, contentBytes: _bytes, ...rest } = v;
        return { ...rest, content: prevContent };
      }
    }
    return v;
  });
  return restoredAny ? { ...incoming, versions: mergedVersions } : incoming;
}

const TOAST_LAYOUT_SELECTOR =
  '[data-hidesign-bottom-dock], [data-hidesign-top-region], [data-hidesign-fullscreen-overlay], [data-hidesign-overlay-top-region]';

function nodeAffectsToastLayout(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  return node.matches(TOAST_LAYOUT_SELECTOR) || Boolean(node.querySelector(TOAST_LAYOUT_SELECTOR));
}

function toViewportRect(el: Element): ViewportRect {
  const r = el.getBoundingClientRect();
  return {
    left: r.left,
    right: r.right,
    top: r.top,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
  };
}

const DEFAULT_BYOK: ByokProviderConfig = {
  provider: 'openrouter',
  model: '',
  apiKey: '',
  baseUrl: '',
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

const EMPTY_STREAMING: StreamingChatState = {
  active: false,
  thinking: '',
  toolSteps: [],
  text: '',
};

function upsertStreamingToolStep(
  steps: AgentToolStepRecord[],
  nextStep: AgentToolStepRecord
): AgentToolStepRecord[] {
  if (steps.some((s) => s.id === nextStep.id)) {
    return steps.map((s) => (s.id === nextStep.id ? nextStep : s));
  }
  return [...steps, nextStep];
}

function escapeHtmlText(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildNewScreenHtml(
  projectName: string,
  title: string,
  filePath: string,
  screens: { title: string; filePath: string }[],
  brief?: string,
  locale: UiLocale = 'zh'
): string {
  const safeProjectName = escapeHtmlText(projectName);
  const safeTitle = escapeHtmlText(title);
  const safeFilePath = escapeHtmlText(filePath);
  const safeBrief = escapeHtmlText((brief || '').trim().slice(0, 140));
  const navButtons = screens
    .map(
      (s) =>
        `<button type="button" class="tab${s.filePath === filePath ? ' active' : ''}" data-nav-target="${escapeHtmlText(s.filePath)}">${escapeHtmlText(s.title)}</button>`
    )
    .join('\n        ');
  const htmlLang = locale === 'en' ? 'en' : 'zh-CN';
  const emptyCopy =
    locale === 'en'
      ? 'Blank screen — ask AI in the left chat to build this page, or open the HTML editor to craft it manually.'
      : '空白页面 — 可在左侧对话让 AI 编写页面内容，或开启源码编辑手动搭建。';
  return `<!doctype html>
<html lang="${htmlLang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeProjectName} — ${safeTitle}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg, #ffffff);
      color: var(--fg, var(--ink, #181715));
      font-family: var(--font-body, "PingFang SC", "Noto Sans SC", -apple-system, BlinkMacSystemFont, sans-serif);
      padding: calc(24px * var(--pad-scale, 1));
      line-height: 1.65;
    }
    h1, h2, h3 { font-family: var(--font-display, var(--font-body, inherit)); }
    .wrap { max-width: 960px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
    .bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--border, rgba(24, 23, 21, 0.12));
      flex-wrap: wrap;
    }
    .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
    .tab {
      border: 1px solid var(--border, rgba(24, 23, 21, 0.12));
      background: var(--surface, #faf9f6);
      padding: 6px 12px;
      border-radius: var(--radius-sm, var(--radius, 8px));
      font-size: 12.5px;
      cursor: pointer;
      color: var(--fg, var(--ink, #181715));
      white-space: nowrap;
      flex-shrink: 0;
    }
    .tab.active {
      background: var(--accent, #181715);
      color: var(--accent-on, #ffffff);
      border-color: var(--accent, #181715);
    }
    .blank-stage {
      min-height: 360px;
      border: 1px dashed var(--border, rgba(24, 23, 21, 0.16));
      border-radius: var(--radius-md, var(--radius, 10px));
      background: var(--surface, #faf9f6);
      padding: 32px;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: flex-start;
      gap: 10px;
    }
    .meta { font-size: 11.5px; color: var(--muted, #68665f); font-family: var(--font-mono, ui-monospace, monospace); }
    h1 { font-size: 22px; line-height: 1.35; letter-spacing: 0; }
    p { font-size: 13.5px; color: var(--muted, #68665f); max-width: 520px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="bar" data-od-id="od-shell-header">
      <strong>${safeProjectName}</strong>
      <nav class="tabs">
        ${navButtons}
      </nav>
    </header>
    <main class="blank-stage" data-hidesign-main="true" data-od-id="od-shell-main">
      <span class="meta">${safeFilePath}</span>
      <h1>${safeTitle}</h1>
      <p>${safeBrief || emptyCopy}</p>
    </main>
  </div>
</body>
</html>`;
}

function buildByokFromVault(vault: ByokVaultStatus | null | undefined): ByokProviderConfig {
  if (vault?.configured && vault.provider) {
    return {
      provider: vault.provider,
      model: vault.model || '',
      baseUrl: vault.baseUrl || '',
      apiKey: '',
      visionSupported: vault.visionOverride,
    };
  }
  return DEFAULT_BYOK;
}

function hasStage3ExclusiveRouteQuery(query?: ProjectRouteQuery | null): boolean {
  if (!query) return false;
  return Boolean(
    query.view === 'flow' ||
      query.view === 'deck' ||
      query.view === 'code' ||
      query.screen ||
      query.viewport ||
      query.state ||
      query.panel === 'tweaks' ||
      query.files ||
      query.file
  );
}

export function resolveProjectRouteQueryStage(
  query: ProjectRouteQuery | undefined,
  project?: Pick<ProjectRecord, 'files' | 'screenCount'> | null,
  options?: { assumePrototypeWhileUnloaded?: boolean }
): StageMode | undefined {
  if (!query) return undefined;
  if (query.stage) return query.stage;
  if (!hasStage3ExclusiveRouteQuery(query)) return undefined;
  if (!project) {
    return options?.assumePrototypeWhileUnloaded ? 'prototype' : undefined;
  }
  const hasProtoScreens =
    (typeof project.screenCount === 'number' && project.screenCount > 0) ||
    Object.keys(project.files || {}).length > 0;
  return hasProtoScreens ? 'prototype' : undefined;
}

export const OpenDesignApp: React.FC<{
  initialProjectId?: string;
  initialHomeSection?: HomeSection;
  initialHomeQuery?: HomeRouteQuery;
  initialProjectQuery?: ProjectRouteQuery;
  initialBootstrap?: ProjectWorkspaceBootstrap;
}> = ({
  initialProjectId,
  initialHomeSection,
  initialHomeQuery,
  initialProjectQuery,
  initialBootstrap,
}) => {
  const { locale, isEn, t, tx } = useI18n();
  const localeRef = useRef<UiLocale>(locale);
  localeRef.current = locale;
  const resolvedInitialHomeSection: HomeSection =
    initialHomeSection ?? initialHomeQuery?.section ?? 'home';
  const rawBootstrappedProject = initialBootstrap?.activeProject
    ? normalizeProjectScreens(normalizeProjectWireframeCompat(initialBootstrap.activeProject))
    : null;
  const bootstrappedProject = (() => {
    if (!rawBootstrappedProject || !initialProjectQuery) return rawBootstrappedProject;
    const nextStage = resolveProjectRouteQueryStage(initialProjectQuery, rawBootstrappedProject);
    const nextScreen =
      initialProjectQuery.screen && initialProjectQuery.screen in rawBootstrappedProject.files
        ? initialProjectQuery.screen
        : undefined;
    if (
      (!nextStage || nextStage === rawBootstrappedProject.activeStage) &&
      (!nextScreen || nextScreen === rawBootstrappedProject.activeScreenFilePath)
    ) {
      return rawBootstrappedProject;
    }
    return {
      ...rawBootstrappedProject,
      ...(nextStage ? { activeStage: nextStage } : {}),
      ...(nextScreen ? { activeScreenFilePath: nextScreen } : {}),
    };
  })();
  const bootstrappedNeedsAuth = Boolean(
    initialBootstrap?.hydrated && initialBootstrap.authRequired && !initialBootstrap.user
  );
  const bootstrappedMissingProject = Boolean(
    initialBootstrap?.hydrated && initialProjectId && initialBootstrap.projectNotFound
  );
  const pendingUrlProjectQueryRef = useRef<{
    projectId: string;
    query: ProjectRouteQuery;
  } | null>(
    initialProjectId &&
      !bootstrappedMissingProject &&
      initialProjectQuery &&
      (initialProjectQuery.stage ||
        initialProjectQuery.screen ||
        hasStage3ExclusiveRouteQuery(initialProjectQuery)) &&
      !bootstrappedProject
      ? { projectId: initialProjectId, query: initialProjectQuery }
      : null
  );
  const bootstrappedStageInferred = Boolean(
    rawBootstrappedProject &&
      bootstrappedProject &&
      bootstrappedProject.activeStage !== rawBootstrappedProject.activeStage
  );
  const projectUrlNavOverridesRef = useRef<
    Map<string, { includeStage?: boolean; includeScreen?: boolean }>
  >(
    new Map(
      initialProjectId &&
        !bootstrappedMissingProject &&
        (initialProjectQuery?.stage || initialProjectQuery?.screen || bootstrappedStageInferred)
        ? [
            [
              initialProjectId,
              {
                includeStage: Boolean(initialProjectQuery?.stage || bootstrappedStageInferred),
                includeScreen: Boolean(initialProjectQuery?.screen),
              },
            ],
          ]
        : []
    )
  );

  // Kick off Excalidraw chunk import as early as possible on the client when booting into Stage 2
  const startedInitialSketchPreloadRef = useRef(false);
  if (
    typeof window !== 'undefined' &&
    !startedInitialSketchPreloadRef.current &&
    bootstrappedProject?.activeStage === 'sketch'
  ) {
    startedInitialSketchPreloadRef.current = true;
    void preloadSketchCanvasModule();
  }

  const [projects, setProjects] = useState<ProjectRecord[]>(() =>
    bootstrappedProject
      ? [bootstrappedProject]
      : Array.isArray(initialBootstrap?.initialProjects)
        ? initialBootstrap!.initialProjects!
        : []
  );
  const projectsRef = useRef<ProjectRecord[]>(projects);
  projectsRef.current = projects;
  const locallyMutatedProjectIdsRef = useRef<Set<string>>(new Set());
  const homeSummaryRefreshSeqRef = useRef(0);
  const projectListStructureSeqRef = useRef(0);
  const locallyAddedAtSeqByProjectRef = useRef<Map<string, number>>(new Map());
  const locallyDeletedAtSeqByProjectRef = useRef<Map<string, number>>(new Map());
  const hydratedVersionProjectIdsRef = useRef<Set<string>>(
    new Set(
      bootstrappedProject && !hasOmittedVersionContent(bootstrappedProject)
        ? [bootstrappedProject.id]
        : []
    )
  );
  const hydratingVersionProjectIdsRef = useRef<Set<string>>(new Set());
  const lastPersistedSketchByProjectRef = useRef<Map<string, string>>(
    new Map(
      bootstrappedProject ? [[bootstrappedProject.id, bootstrappedProject.sketchSceneJson || '']] : []
    )
  );
  const projectMutationSeqRef = useRef<Map<string, number>>(new Map());
  const refreshVersionsInFlightRef = useRef(0);
  const persistChainRef = useRef<Promise<void>>(Promise.resolve());
  const updateProjectsState = useCallback(
    (updater: (prev: ProjectRecord[]) => ProjectRecord[]) => {
      const prevList = projectsRef.current;
      const rawNext = updater(prevList);
      if (rawNext === prevList) return prevList;
      const prevById = new Map<string, ProjectRecord>();
      for (let i = 0; i < prevList.length; i += 1) {
        prevById.set(prevList[i].id, prevList[i]);
      }
      let anyChanged = rawNext.length !== prevList.length;
      const nextList = rawNext.map((p, idx) => {
        const prevMatch = prevById.get(p.id);
        if (prevMatch === p) {
          if (!anyChanged && prevList[idx] !== p) anyChanged = true;
          return p;
        }
        anyChanged = true;
        return normalizeProjectScreens(normalizeProjectWireframeCompat(p));
      });
      if (!anyChanged) return prevList;
      projectsRef.current = nextList;
      setProjects(nextList);
      return nextList;
    },
    []
  );
  const [catalog, setCatalog] = useState<AssetCatalog | null>(
    () => initialBootstrap?.catalog ?? null
  );
  const [tokensBySlug, setTokensBySlug] = useState<Record<string, string>>(() => {
    const slug = (bootstrappedProject?.productGraph.designSystemSlug || '').trim();
    const css = initialBootstrap?.designBundle?.tokensCss;
    return slug && css ? { [slug]: css } : {};
  });

  // Auth, Workspaces, Vault & Usage state
  const [user, setUser] = useState<AuthUser | null>(() => initialBootstrap?.user ?? null);
  const userRef = useRef<AuthUser | null>(user);
  userRef.current = user;
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>(
    () => initialBootstrap?.workspaces ?? []
  );
  const [authMode, setAuthMode] = useState<AuthMode>(() => initialBootstrap?.authMode ?? 'none');
  const authModeRef = useRef<AuthMode>(authMode);
  authModeRef.current = authMode;
  const [authRequired, setAuthRequired] = useState(() =>
    Boolean(initialBootstrap?.authRequired)
  );
  const [authCapabilities, setAuthCapabilities] = useState<AuthCapabilities>(
    () => initialBootstrap?.authCapabilities ?? DEFAULT_AUTH_CAPABILITIES
  );
  const [vaultStatus, setVaultStatus] = useState<ByokVaultStatus>(
    () => initialBootstrap?.vaultStatus ?? { configured: false }
  );
  const [usage, setUsage] = useState<UsageSummaryRecord | null>(
    () => initialBootstrap?.usage ?? null
  );

  // OpenDesign entry-first navigation synced with URL (/, /projects, /design-systems, /trash, or /p/[id])
  const [activeView, setActiveView] = useState<'home' | 'project'>(() => {
    if (!initialProjectId || bootstrappedMissingProject) return 'home';
    return 'project';
  });
  const activeViewRef = useRef<'home' | 'project'>(activeView);
  activeViewRef.current = activeView;
  const [workspaceLoading, setWorkspaceLoading] = useState(() =>
    initialBootstrap?.hydrated && !bootstrappedNeedsAuth ? false : true
  );
  const [homeSection, setHomeSection] = useState<HomeSection>(resolvedInitialHomeSection);
  const homeSectionRef = useRef<HomeSection>(homeSection);
  homeSectionRef.current = homeSection;
  const [homeSyncQuery, setHomeSyncQuery] = useState<HomeRouteQuery | undefined>(initialHomeQuery);
  const [homeQuerySyncRev, setHomeQuerySyncRev] = useState(0);
  const homeFiltersRef = useRef<EntryHomeUrlFilterSnapshot>({
    statusFilter: initialHomeQuery?.status ?? 'all',
    folderFilter: initialHomeQuery?.folder ?? 'all',
    tagFilter: initialHomeQuery?.tag ?? 'all',
    dsSearch:
      resolvedInitialHomeSection === 'design-systems' && initialHomeQuery?.q
        ? initialHomeQuery.q
        : '',
    dsCategory:
      resolvedInitialHomeSection === 'design-systems' && initialHomeQuery?.category
        ? initialHomeQuery.category
        : 'all',
    dsPolarityFilter: initialHomeQuery?.polarity ?? 'all',
    dsSourceFilter: initialHomeQuery?.source ?? 'all',
    resSearch:
      resolvedInitialHomeSection === 'resources' && initialHomeQuery?.q
        ? initialHomeQuery.q
        : '',
    resCategory:
      resolvedInitialHomeSection === 'resources' && initialHomeQuery?.category
        ? initialHomeQuery.category
        : 'all',
  });
  const [workspaceSyncQuery, setWorkspaceSyncQuery] = useState<ProjectRouteQuery | undefined>(
    initialProjectQuery
  );
  const [workspaceQuerySyncRev, setWorkspaceQuerySyncRev] = useState(0);
  const initialWorkspaceSnapshot: Partial<ProjectRightWorkspaceUrlSnapshot> = {
    ...(initialProjectQuery?.viewport ? { viewport: initialProjectQuery.viewport } : {}),
    showTweaks: initialProjectQuery?.panel === 'tweaks',
    showFiles: Boolean(initialProjectQuery?.files),
    inspectMetaFile: initialProjectQuery?.file ?? null,
    showCode: initialProjectQuery?.view === 'code',
    codeSplitMode: initialProjectQuery?.split !== undefined ? initialProjectQuery.split : true,
    flowCanvasMode: initialProjectQuery?.view === 'flow',
    deckMode: initialProjectQuery?.view === 'deck',
  };
  const workspaceViewRef = useRef<Partial<ProjectRightWorkspaceUrlSnapshot>>(
    initialWorkspaceSnapshot
  );
  const workspaceViewByProjectRef = useRef<
    Map<string, Partial<ProjectRightWorkspaceUrlSnapshot>>
  >(
    new Map(
      initialProjectId && !bootstrappedMissingProject
        ? [[initialProjectId, initialWorkspaceSnapshot]]
        : []
    )
  );
  const prototypeViewStateByProjectRef = useRef<Map<string, PrototypeViewState>>(
    new Map(
      initialProjectId && !bootstrappedMissingProject && initialProjectQuery?.state
        ? [[initialProjectId, initialProjectQuery.state]]
        : []
    )
  );
  const hasInitialTrashedBootstrapRef = useRef(
    !bootstrappedNeedsAuth && Array.isArray(initialBootstrap?.initialTrashedProjects)
  );
  const [trashedProjects, setTrashedProjects] = useState<ProjectRecord[]>(() =>
    Array.isArray(initialBootstrap?.initialTrashedProjects)
      ? initialBootstrap!.initialTrashedProjects!
      : []
  );
  const [trashedCount, setTrashedCount] = useState<number>(() =>
    typeof initialBootstrap?.initialTrashedCount === 'number'
      ? initialBootstrap.initialTrashedCount
      : Array.isArray(initialBootstrap?.initialTrashedProjects)
        ? initialBootstrap!.initialTrashedProjects!.length
        : 0
  );
  const [trashLoading, setTrashLoading] = useState<boolean>(false);
  const [importingProject, setImportingProject] = useState<boolean>(false);
  const [homeProjectSort, setHomeProjectSort] = useState<ProjectSortOrder>(
    () => initialHomeQuery?.sort ?? 'updated-desc'
  );
  const homeProjectSortRef = useRef<ProjectSortOrder>(homeProjectSort);
  homeProjectSortRef.current = homeProjectSort;
  const [homeProjectSearch, setHomeProjectSearch] = useState<string>(() =>
    resolvedInitialHomeSection === 'projects' && initialHomeQuery?.q ? initialHomeQuery.q : ''
  );
  const homeProjectSearchRef = useRef<string>(homeProjectSearch);
  homeProjectSearchRef.current = homeProjectSearch;
  const [heroSelectedDs, setHeroSelectedDs] = useState<string>('claude');
  const [heroDsLocked, setHeroDsLocked] = useState<boolean>(false);
  const handleSelectHeroDs = useCallback((slug: string) => {
    setHeroSelectedDs(slug);
    setHeroDsLocked(true);
  }, []);
  const [railOpen, setRailOpen] = useState(true);
  const [openProjectIds, setOpenProjectIds] = useState<string[]>(() => {
    if (!initialProjectId || bootstrappedMissingProject) return [];
    return [initialProjectId];
  });
  const openProjectIdsRef = useRef<string[]>(openProjectIds);
  openProjectIdsRef.current = openProjectIds;
  const [activeProjectId, setActiveProjectId] = useState<string | null>(() => {
    if (!initialProjectId || bootstrappedMissingProject) return null;
    return initialProjectId;
  });
  const activeProjectIdRef = useRef<string | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;

  // Split-pane chat width, collapse & mobile single-pane mode (< 768px)
  const [chatWidth, setChatWidth] = useState(410);
  const [prototypeViewState, setPrototypeViewState] = useState<PrototypeViewState>(() =>
    initialProjectId && !bootstrappedMissingProject && initialProjectQuery?.state
      ? initialProjectQuery.state
      : 'populated'
  );
  const prototypeViewStateRef = useRef<PrototypeViewState>(prototypeViewState);
  prototypeViewStateRef.current = prototypeViewState;
  const prototypeViewportRef = useRef<'desktop' | 'tablet' | 'mobile'>('desktop');
  const handlePrototypeViewportChange = useCallback((vp: 'desktop' | 'tablet' | 'mobile') => {
    prototypeViewportRef.current = vp;
  }, []);
  const prevActiveProjectIdForViewStateRef = useRef<string | null>(activeProjectId);
  useEffect(() => {
    if (!activeProjectId) return;
    if (prevActiveProjectIdForViewStateRef.current === activeProjectId) {
      prototypeViewStateByProjectRef.current.set(activeProjectId, prototypeViewState);
      return;
    }
    prevActiveProjectIdForViewStateRef.current = activeProjectId;
    const restored = prototypeViewStateByProjectRef.current.get(activeProjectId) ?? 'populated';
    setPrototypeViewState(restored);
  }, [activeProjectId, prototypeViewState]);
  const [resizingSplit, setResizingSplit] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(false);
  const [mobilePane, setMobilePane] = useState<'canvas' | 'chat'>(() =>
    initialProjectId && !bootstrappedMissingProject && initialProjectQuery?.pane === 'chat'
      ? 'chat'
      : 'canvas'
  );
  const mobilePaneRef = useRef<'canvas' | 'chat'>(mobilePane);
  mobilePaneRef.current = mobilePane;
  const isMobileViewportRef = useRef(false);
  isMobileViewportRef.current = isMobileViewport;
  const resizingRef = useRef(false);
  const chatPaneContainerRef = useRef<HTMLDivElement | null>(null);
  const splitDragWidthRef = useRef(410);
  const splitDragRafRef = useRef(0);
  const splitDragCleanupRef = useRef<(() => void) | null>(null);
  const autoCollapsedRailRef = useRef(false);

  // Sync responsive rail & mobile single-pane mode on resize (cleanly restores auto-collapsed rail on desktop!)
  useEffect(() => {
    const syncViewport = () => {
      const w = window.innerWidth;
      const nextMobile = w < 768;
      if (
        nextMobile &&
        !isMobileViewportRef.current &&
        typeof document !== 'undefined' &&
        document.activeElement &&
        chatPaneContainerRef.current?.contains(document.activeElement)
      ) {
        setMobilePane('chat');
      }
      isMobileViewportRef.current = nextMobile;
      setIsMobileViewport(nextMobile);
      if (w < 900) {
        setRailOpen((prev) => {
          if (prev) autoCollapsedRailRef.current = true;
          return false;
        });
      } else if (w >= 1024 && autoCollapsedRailRef.current) {
        autoCollapsedRailRef.current = false;
        setRailOpen(true);
      }
    };
    syncViewport();
    window.addEventListener('resize', syncViewport);
    return () => window.removeEventListener('resize', syncViewport);
  }, []);

  const [designBundle, setDesignBundle] = useState<{
    slug: string;
    projectId: string | null;
    designMd: string;
    tokensCss: string;
  }>(() =>
    initialBootstrap?.designBundle
      ? {
          slug: (bootstrappedProject?.productGraph.designSystemSlug || '').trim(),
          projectId: bootstrappedProject?.id ?? null,
          designMd: initialBootstrap.designBundle.designMd,
          tokensCss: initialBootstrap.designBundle.tokensCss,
        }
      : {
          slug: '',
          projectId: null,
          designMd: '',
          tokensCss: '',
        }
  );
  const [failedDesignBundleSlugs, setFailedDesignBundleSlugs] = useState<Record<string, true>>({});
  const [byok, setByok] = useState<ByokProviderConfig>(() =>
    buildByokFromVault(initialBootstrap?.vaultStatus)
  );
  const [creatingShowcase, setCreatingShowcase] = useState(false);
  const hydratingSummaryPromisesRef = useRef<Map<string, Promise<ProjectRecord | null>>>(
    new Map()
  );

  // Streaming chat + QueuedSendStack + QuoteBar + Resumable Run Tracking
  const [streaming, setStreaming] = useState<StreamingChatState>(EMPTY_STREAMING);
  const streamingTextStoreRef = useRef<StreamingTextStore | null>(null);
  if (!streamingTextStoreRef.current) {
    streamingTextStoreRef.current = createStreamingTextStore();
  }
  const [queuedItems, setQueuedItems] = useState<QueuedChatItem[]>([]);
  const [quotedContext, setQuotedContext] = useState<string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const userRequestedStopRef = useRef(false);
  const pageUnloadingRef = useRef(false);
  const patchDispatchSeqRef = useRef(0);
  const pendingUnloadReplayPatchesRef = useRef<
    Map<
      number,
      {
        projectId: string;
        putUrl: string;
        patch: ProjectPatchPayload;
        bodyStr: string;
        byteLength: number;
        dispatched: boolean;
        abortController?: AbortController;
      }
    >
  >(new Map());
  const inFlightPatchCountByProjectRef = useRef<Map<string, number>>(new Map());
  const deferredRemoteRefreshProjectIdsRef = useRef<Set<string>>(new Set());
  const refreshActiveProjectRef = useRef<
    ((projectId: string, opts?: { notifyResult?: boolean; lite?: boolean }) => Promise<void>) | null
  >(null);
  const sketchFlushRef = useRef<(() => Promise<void>) | null>(null);
  const tweaksFlushRef = useRef<(() => void) | null>(null);
  const manualEditFlushRef = useRef<(() => void) | null>(null);
  const debouncedUrlSyncFlushRef = useRef<(() => void) | null>(null);
  const dsCloseGuardRef = useRef<{ isDirty: () => boolean; promptClose: () => void } | null>(
    null
  );
  const codeLeaveGuardRef = useRef<{
    hasUnsavedEdits: () => boolean;
    promptLeave: (onConfirm: () => void) => void;
  } | null>(null);
  const deferredPopStateTargetRef = useRef<{
    targetUrl: string;
    parsed: ParsedStudioLocation;
  } | null>(null);
  const flushSyncLocalDrafts = useCallback(() => {
    try {
      debouncedUrlSyncFlushRef.current?.();
    } catch {
      // ignore debounced url sync flush errors
    }
    try {
      tweaksFlushRef.current?.();
    } catch {
      // ignore tweaks flush errors
    }
    try {
      manualEditFlushRef.current?.();
    } catch {
      // ignore manual edit flush errors
    }
  }, []);
  const attachToAgentRunRef = useRef<
    ((snapshot: ActiveAgentRunSnapshot, opts?: { silent?: boolean }) => Promise<ProjectRecord | null>) | null
  >(null);

  // Track real page reload/close so an aborted fetch on refresh NEVER flashes a fake network error,
  // NEVER cancels the server-side Agent run, flushes pending Direct Edit / Tweaks drafts with keepalive,
  // and coalesces any unacknowledged <60 KiB PUT patches into at most ONE ordered `keepalive: true` request
  // per project so rapid edits + instant Cmd+R / reload NEVER race or drop the final state.
  useEffect(() => {
    const markUnloading = () => {
      pageUnloadingRef.current = true;
      flushSyncLocalDrafts();
      if (pendingUnloadReplayPatchesRef.current.size > 0) {
        const entries = Array.from(pendingUnloadReplayPatchesRef.current.values());
        pendingUnloadReplayPatchesRef.current.clear();
        const byProject = new Map<string, typeof entries>();
        for (let i = 0; i < entries.length; i += 1) {
          const item = entries[i];
          const bucket = byProject.get(item.projectId);
          if (bucket) bucket.push(item);
          else byProject.set(item.projectId, [item]);
        }
        let usedBytes = 0;
        for (const [, bucket] of byProject.entries()) {
          for (let i = 0; i < bucket.length; i += 1) {
            bucket[i].abortController?.abort();
          }
          let finalUrl = bucket[bucket.length - 1].putUrl;
          let finalBody = bucket[bucket.length - 1].bodyStr;
          let finalBytes = bucket[bucket.length - 1].byteLength;
          if (bucket.length > 1) {
            for (let i = 0; i < bucket.length; i += 1) {
              if (!bucket[i].putUrl.includes('compact=1')) {
                finalUrl = bucket[i].putUrl;
              }
            }
            const combined = coalesceProjectPatchPayloads(bucket.map((b) => b.patch));
            const candidateBody = JSON.stringify(combined);
            const candidateBytes = utf8ByteLength(candidateBody);
            if (candidateBytes < 60_000) {
              finalBody = candidateBody;
              finalBytes = candidateBytes;
            }
          }
          if (usedBytes + finalBytes >= 60_000) continue;
          usedBytes += finalBytes;
          try {
            void fetch(finalUrl, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: finalBody,
              keepalive: true,
            }).catch(() => undefined);
          } catch {
            // ignore unload fetch errors
          }
        }
      }
    };
    const markVisible = () => {
      pageUnloadingRef.current = false;
    };
    window.addEventListener('beforeunload', markUnloading);
    window.addEventListener('pagehide', markUnloading);
    window.addEventListener('pageshow', markVisible);
    return () => {
      window.removeEventListener('beforeunload', markUnloading);
      window.removeEventListener('pagehide', markUnloading);
      window.removeEventListener('pageshow', markVisible);
    };
  }, [flushSyncLocalDrafts]);

  // Modals & Drawers
  const initialCanWriteDsForBoot = hasWorkspacePermission(
    initialBootstrap?.user?.role || 'owner',
    'design_system:write',
    { isWorkspaceOwner: initialBootstrap?.user?.isWorkspaceOwner }
  );
  const initialRouteModal: HomeLibraryModalId | null =
    (initialProjectId && !bootstrappedMissingProject
      ? initialProjectQuery?.modal
      : initialHomeQuery?.modal) ?? null;
  const initialRouteAccountTab: AccountPanelTabId =
    (initialProjectId && !bootstrappedMissingProject
      ? initialProjectQuery?.acctTab
      : initialHomeQuery?.acctTab) ?? 'workspaces';
  const initialProjectPanelReady = Boolean(
    initialProjectId && !bootstrappedMissingProject && !bootstrappedNeedsAuth
  );
  const initialModalReady = Boolean(
    !bootstrappedNeedsAuth && !(initialProjectId && bootstrappedMissingProject)
  );
  const pendingUrlPanelRef = useRef<{
    panel: ProjectWorkspacePanelId;
    shareTab?: ShareHandoffTabId;
  } | null>(
    initialProjectId &&
      !bootstrappedMissingProject &&
      bootstrappedNeedsAuth &&
      initialProjectQuery?.panel
      ? {
          panel: initialProjectQuery.panel,
          shareTab: initialProjectQuery.shareTab,
        }
      : null
  );
  const pendingUrlHomeModalRef = useRef<{
    modal: HomeLibraryModalId;
    acctTab?: AccountPanelTabId;
  } | null>(
    bootstrappedNeedsAuth && initialRouteModal
      ? { modal: initialRouteModal, acctTab: initialRouteAccountTab }
      : null
  );
  const pendingUrlDsRef = useRef<{ slug: string; tab: DesignSystemModalTab } | null>(
    initialProjectId && !bootstrappedMissingProject
      ? initialProjectQuery?.ds
        ? { slug: initialProjectQuery.ds, tab: initialProjectQuery.tab || 'specimen' }
        : null
      : initialHomeQuery?.ds
        ? { slug: initialHomeQuery.ds, tab: initialHomeQuery.tab || 'specimen' }
        : null
  );
  const pushNextUrlSyncRef = useRef(false);
  const [modelModalOpen, setModelModalOpen] = useState(
    () => Boolean(initialModalReady && initialRouteModal === 'models')
  );
  const modelModalOpenRef = useRef(modelModalOpen);
  modelModalOpenRef.current = modelModalOpen;
  const [authModalOpen, setAuthModalOpen] = useState(
    () =>
      Boolean(
        bootstrappedNeedsAuth ||
          (initialModalReady &&
            initialBootstrap?.authMode === 'accounts' &&
            initialBootstrap?.user &&
            !initialBootstrap.user.isGuest &&
            initialRouteModal === 'account')
      )
  );
  const authModalOpenRef = useRef(authModalOpen);
  authModalOpenRef.current = authModalOpen;
  const [accountModalTab, setAccountModalTab] = useState<AccountPanelTabId>(
    initialRouteAccountTab
  );
  const accountModalTabRef = useRef<AccountPanelTabId>(accountModalTab);
  accountModalTabRef.current = accountModalTab;
  const [cmdOpen, setCmdOpen] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(
    () => initialProjectPanelReady && initialProjectQuery?.panel === 'share'
  );
  const shareModalOpenRef = useRef(shareModalOpen);
  shareModalOpenRef.current = shareModalOpen;
  const [shareModalTab, setShareModalTab] = useState<ShareHandoffTabId>(
    () => initialProjectQuery?.shareTab ?? 'share'
  );
  const shareModalTabRef = useRef<ShareHandoffTabId>(shareModalTab);
  shareModalTabRef.current = shareModalTab;
  const [critiqueOpen, setCritiqueOpen] = useState(
    () => initialProjectPanelReady && initialProjectQuery?.panel === 'critique'
  );
  const critiqueOpenRef = useRef(critiqueOpen);
  critiqueOpenRef.current = critiqueOpen;
  const [versionsOpen, setVersionsOpen] = useState(
    () => initialProjectPanelReady && initialProjectQuery?.panel === 'versions'
  );
  const versionsOpenRef = useRef(versionsOpen);
  versionsOpenRef.current = versionsOpen;
  const [refreshingVersions, setRefreshingVersions] = useState(false);
  const [previewDsState, setPreviewDsState] = useState<{
    item: DesignSystemCatalogItem;
    initialTab: DesignSystemModalTab;
  } | null>(null);
  const previewDsStateRef = useRef(previewDsState);
  previewDsStateRef.current = previewDsState;
  const [createDsOpen, setCreateDsOpen] = useState(
    () =>
      initialModalReady &&
      initialCanWriteDsForBoot &&
      initialRouteModal === 'create-ds'
  );
  const createDsOpenRef = useRef(createDsOpen);
  createDsOpenRef.current = createDsOpen;
  const [extractUrlDsOpen, setExtractUrlDsOpen] = useState(
    () =>
      initialModalReady &&
      initialCanWriteDsForBoot &&
      initialRouteModal === 'extract-url'
  );
  const extractUrlDsOpenRef = useRef(extractUrlDsOpen);
  extractUrlDsOpenRef.current = extractUrlDsOpen;
  const [importDsOpen, setImportDsOpen] = useState(
    () =>
      initialModalReady &&
      initialCanWriteDsForBoot &&
      initialRouteModal === 'import-ds'
  );
  const importDsOpenRef = useRef(importDsOpen);
  importDsOpenRef.current = importDsOpen;
  const [subscriptionsModalOpen, setSubscriptionsModalOpen] = useState(
    () => initialModalReady && initialRouteModal === 'subscriptions'
  );
  const subscriptionsModalOpenRef = useRef(subscriptionsModalOpen);
  subscriptionsModalOpenRef.current = subscriptionsModalOpen;
  const [dsSubscriptions, setDsSubscriptions] = useState<DesignSystemSubscriptionRecord[]>(() =>
    !bootstrappedNeedsAuth && Array.isArray(initialBootstrap?.initialSubscriptions)
      ? initialBootstrap.initialSubscriptions
      : []
  );
  const [dsSubscriptionsHydrated, setDsSubscriptionsHydrated] = useState<boolean>(() =>
    Boolean(!bootstrappedNeedsAuth && Array.isArray(initialBootstrap?.initialSubscriptions))
  );
  const subscriptionsFetchSeqRef = useRef(0);
  const [syncingSubscriptions, setSyncingSubscriptions] = useState(false);
  const [brandAssets, setBrandAssets] = useState<WorkspaceBrandAssetRecord[]>([]);
  const [workspaceResources, setWorkspaceResources] = useState<WorkspaceResourceRecord[]>(() =>
    !bootstrappedNeedsAuth && Array.isArray(initialBootstrap?.initialResources)
      ? initialBootstrap.initialResources
      : []
  );
  const workspaceResourcesRef = useRef<WorkspaceResourceRecord[]>(workspaceResources);
  workspaceResourcesRef.current = workspaceResources;
  const [brandKits, setBrandKits] = useState<WorkspaceBrandKitRecord[]>(() =>
    !bootstrappedNeedsAuth && Array.isArray(initialBootstrap?.initialBrandKits)
      ? initialBootstrap.initialBrandKits
      : []
  );
  const [resourceFeeds, setResourceFeeds] = useState<WorkspaceResourceFeedRecord[]>([]);
  const [resourceSubscriptions, setResourceSubscriptions] = useState<
    WorkspaceResourceSubscriptionRecord[]
  >([]);
  const [heroSelectedBrandKitId, setHeroSelectedBrandKitId] = useState<string | null>(null);
  const [resourceDrawerOpen, setResourceDrawerOpen] = useState(false);
  const [fontBlobHydrationRev, setFontBlobHydrationRev] = useState(0);
  const resourceFontCss = useMemo(
    () => {
      void fontBlobHydrationRev;
      return buildStudioFontResourcesCss(workspaceResources);
    },
    [workspaceResources, fontBlobHydrationRev]
  );
  const resourceInlineMap = useMemo(
    () => {
      void fontBlobHydrationRev;
      return buildSynchronousResourceInlineMap(workspaceResources);
    },
    [workspaceResources, fontBlobHydrationRev]
  );
  const brandFontCss = useMemo(
    () => [buildBrandAssetsFontFaceCss(brandAssets), resourceFontCss].filter(Boolean).join('\n'),
    [brandAssets, resourceFontCss]
  );
  const [brandAssetsModalState, setBrandAssetsModalState] = useState<{
    open: boolean;
    activeTargetTag?: string;
    onApplyAsset?: (asset: WorkspaceBrandAssetRecord) => void;
  }>(() => ({ open: Boolean(initialModalReady && initialRouteModal === 'brand-assets') }));
  const brandAssetsModalOpenRef = useRef(brandAssetsModalState.open);
  brandAssetsModalOpenRef.current = brandAssetsModalState.open;
  const autoSyncedWorkspacesRef = useRef<Set<string>>(new Set());
  const duplicatingDsRef = useRef(false);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [shufflingTension, setShufflingTension] = useState<{
    projectId: string;
    tensionId: string;
    jobId?: string;
  } | null>(null);
  const shuffleAttachAbortRef = useRef<AbortController | null>(null);
  const attachToShuffleJobRef = useRef<((job: TensionShuffleJobSnapshot) => Promise<void>) | null>(null);
  const shuffledHistoryByCardRef = useRef<Record<string, string[]>>({});
  const [toast, setToast] = useState<{ id: number; message: string } | null>(null);
  const [toastLayout, setToastLayout] = useState<ToastLayoutStyle | null>(null);
  const toastSeqRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rightPaneRef = useRef<HTMLDivElement | null>(null);
  const toastPillRef = useRef<HTMLDivElement | null>(null);

  // Real-time collaboration, workspace member directory (@mentions) & in-app notifications
  const [workspaceMembers, setWorkspaceMembers] = useState<WorkspaceMemberInfo[]>([]);
  const [membersRefreshSeq, setMembersRefreshSeq] = useState(0);
  const [incomingNotification, setIncomingNotification] = useState<{
    notification: NotificationRecord;
    unreadCount?: number;
  } | null>(null);
  const [focusCommentId, setFocusCommentId] = useState<string | null>(null);
  const sketchRemoteApplierRef = useRef<
    ((delta: SketchCrdtDeltaPayload & { batchFrame?: boolean }) => ExcalidrawSketchScene | null) | null
  >(null);
  const flushOffstageSketchOpsRef = useRef<((onlyProjectId?: string) => void) | null>(null);
  const lastSerializedSketchSceneRef = useRef<{
    scene: ExcalidrawSketchScene;
    json: string;
  } | null>(null);
  const canvasAuthoredSketchJsonByProjectRef = useRef<Map<string, string>>(new Map());
  const serializeSketchSceneCached = useCallback((scene: ExcalidrawSketchScene): string => {
    const cached = lastSerializedSketchSceneRef.current;
    if (cached && cached.scene === scene) {
      return cached.json;
    }
    const json = serializeExcalidrawSketchScene(scene);
    primeLiveSketchElementsCache(json, scene.elements);
    primeSanitizedSketchSceneFromMemory(json, scene.elements, scene.appState);
    lastSerializedSketchSceneRef.current = { scene, json };
    return json;
  }, []);
  const handleRemoteSketchApplied = useCallback(
    (scene: ExcalidrawSketchScene) => {
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      // HiDesignSketchCanvas already debounces non-replaceAll remote notifications to 450ms
      // post-gesture and always emits the canonical latest scene matching `lastSignatureRef`,
      // so a stale snapshot can NEVER bounce back mid-drag and trigger `applyExternalScene`.
      const serialized = serializeSketchSceneCached(scene);
      canvasAuthoredSketchJsonByProjectRef.current.set(targetId, serialized);
      updateProjectsState((prev) => {
        let changed = false;
        const next = prev.map((p) => {
          if (p.id !== targetId || p.sketchSceneJson === serialized) return p;
          changed = true;
          return { ...p, sketchSceneJson: serialized };
        });
        return changed ? next : prev;
      });
    },
    [serializeSketchSceneCached, updateProjectsState]
  );
  const handleRegisterSketchRemoteApplier = useCallback(
    (
      fn:
        | ((delta: SketchCrdtDeltaPayload & { batchFrame?: boolean }) => ExcalidrawSketchScene | null)
        | null
    ) => {
      sketchRemoteApplierRef.current = fn;
    },
    []
  );
  const collabClientIdRef = useRef<string>('');
  const pendingNotificationNavRef = useRef<NotificationRecord | null>(null);
  const [streamingHtmlPreview, setStreamingHtmlPreview] = useState<{
    projectId: string;
    frame: StreamingHtmlPreviewFrame;
  } | null>(null);
  const [autoAuditRequest, setAutoAuditRequest] = useState<{
    projectId: string;
    requestId: string;
    filePath: string;
  } | null>(null);
  const autoHealedRequestIdsRef = useRef<Set<string>>(new Set());
  const [selectedSketchElementIds, setSelectedSketchElementIds] = useState<string[]>([]);
  const sketchSelectionReaderRef = useRef<(() => string[]) | null>(null);
  const handleRegisterSketchSelectionReader = useCallback(
    (reader: (() => string[]) | null) => {
      sketchSelectionReaderRef.current = reader;
    },
    []
  );
  const handleFocusCommentConsumed = useCallback(() => {
    setFocusCommentId(null);
  }, []);

  const activeProject = projects.find((p) => p.id === activeProjectId) || null;
  const stage: StageMode = activeProject?.activeStage || 'idea';
  const activeProjectRef = useRef<ProjectRecord | null>(activeProject);
  activeProjectRef.current = activeProject;
  const stageRef = useRef<StageMode>(stage);
  stageRef.current = stage;
  const streamingActiveRef = useRef<boolean>(streaming.active);
  streamingActiveRef.current = streaming.active;
  const queuedItemsRef = useRef<QueuedChatItem[]>(queuedItems);
  queuedItemsRef.current = queuedItems;
  const shufflingTensionRef = useRef(shufflingTension);
  shufflingTensionRef.current = shufflingTension;
  const catalogRef = useRef<AssetCatalog | null>(catalog);
  catalogRef.current = catalog;
  const byokRef = useRef<ByokProviderConfig>(byok);
  byokRef.current = byok;
  const isLiveModel = Boolean(vaultStatus.configured || byok.apiKey.trim());
  const hasFullScreenModal =
    modelModalOpen ||
    authModalOpen ||
    Boolean(previewDsState) ||
    createDsOpen ||
    extractUrlDsOpen ||
    importDsOpen ||
    subscriptionsModalOpen ||
    shareModalOpen ||
    versionsOpen ||
    cmdOpen;

  const notify = useCallback((msg: string) => {
    const id = ++toastSeqRef.current;
    const localized = localeRef.current === 'en' ? translateUiText(msg, 'en') : msg;
    setToast({ id, message: localized });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      if (toastSeqRef.current === id) {
        setToast(null);
        setToastLayout(null);
      }
    }, 2800);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!toast) {
      setToastLayout(null);
      return;
    }

    const measure = () => {
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
      const activeFullscreenOverlay = document.querySelector('[data-hidesign-fullscreen-overlay]');
      const hasOverlay = hasFullScreenModal || Boolean(activeFullscreenOverlay);
      const useRightPaneAnchor =
        activeView === 'project' &&
        Boolean(activeProject) &&
        !isMobileViewport &&
        viewportWidth >= 768 &&
        !hasOverlay &&
        Boolean(rightPaneRef.current);
      const anchorRect =
        useRightPaneAnchor && rightPaneRef.current ? toViewportRect(rightPaneRef.current) : null;
      const bottomDocks = hasOverlay
        ? []
        : Array.from(document.querySelectorAll('[data-hidesign-bottom-dock]')).map(toViewportRect);
      const topRegions: ViewportRect[] = [];
      if (hasOverlay) {
        if (activeFullscreenOverlay) {
          activeFullscreenOverlay
            .querySelectorAll('[data-hidesign-overlay-top-region]')
            .forEach((el) => topRegions.push(toViewportRect(el)));
        }
      } else {
        document.querySelectorAll('[data-hidesign-top-region]').forEach((el) => {
          const rect = toViewportRect(el);
          const isDragged = el.getAttribute('data-hidesign-floating-dragged') === 'true';
          if (isDragged) {
            const placement = classifyDraggableToastRegion(rect, viewportHeight, true);
            if (placement === 'bottom') {
              bottomDocks.push(rect);
            } else if (placement === 'top') {
              topRegions.push(rect);
            }
          } else {
            topRegions.push(rect);
          }
        });
      }
      const estimatedToastHeightPx = toastPillRef.current?.getBoundingClientRect().height || 56;

      const next = computeToastLayout({
        viewportWidth,
        viewportHeight,
        anchorRect,
        bottomDocks,
        topRegions,
        estimatedToastHeightPx,
      });

      setToastLayout((prev) =>
        prev &&
        prev.left === next.left &&
        prev.width === next.width &&
        prev.bottom === next.bottom &&
        prev.maxWidth === next.maxWidth
          ? prev
          : next
      );
    };

    let measureRaf = 0;
    const scheduleMeasure = () => {
      if (measureRaf) return;
      measureRaf = window.requestAnimationFrame(() => {
        measureRaf = 0;
        measure();
      });
    };

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null;
    const syncResizeTargets = () => {
      if (!ro) return;
      ro.disconnect();
      if (rightPaneRef.current) ro.observe(rightPaneRef.current);
      if (toastPillRef.current) ro.observe(toastPillRef.current);
      document
        .querySelectorAll(
          '[data-hidesign-bottom-dock], [data-hidesign-top-region], [data-hidesign-overlay-top-region]'
        )
        .forEach((el) => ro.observe(el));
    };

    measure();
    syncResizeTargets();
    window.addEventListener('resize', scheduleMeasure);

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && document.body) {
      mo = new MutationObserver((records) => {
        for (const rec of records) {
          if (rec.type === 'attributes') {
            scheduleMeasure();
            return;
          }
          for (const added of rec.addedNodes) {
            if (nodeAffectsToastLayout(added)) {
              syncResizeTargets();
              scheduleMeasure();
              return;
            }
          }
          for (const removed of rec.removedNodes) {
            if (nodeAffectsToastLayout(removed)) {
              syncResizeTargets();
              scheduleMeasure();
              return;
            }
          }
        }
      });
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-hidesign-floating-dragged', 'data-hidesign-floating-pos'],
      });
    }

    return () => {
      if (measureRaf) window.cancelAnimationFrame(measureRaf);
      window.removeEventListener('resize', scheduleMeasure);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [
    toast,
    activeView,
    activeProject,
    stage,
    isMobileViewport,
    mobilePane,
    chatCollapsed,
    hasFullScreenModal,
    streaming.active,
  ]);

  const debouncedUrlSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearPendingDebouncedUrlSync = useCallback(() => {
    if (debouncedUrlSyncTimerRef.current) {
      clearTimeout(debouncedUrlSyncTimerRef.current);
      debouncedUrlSyncTimerRef.current = null;
    }
    debouncedUrlSyncFlushRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      clearPendingDebouncedUrlSync();
    };
  }, [clearPendingDebouncedUrlSync]);

  const [fontCacheHydrating, setFontCacheHydrating] = useState(false);
  useIsomorphicLayoutEffect(() => {
    if (!isParentFontCacheHydrating()) return;
    setFontCacheHydrating(true);
    return subscribeParentFontCacheHydration(() => {
      setFontCacheHydrating(false);
    });
  }, []);
  useEffect(() => installParentWebFontCacheResponder(), []);

  const syncUrlPath = useCallback(
    (nextUrl: string, replace = false) => {
      if (typeof window === 'undefined') return;
      clearPendingDebouncedUrlSync();
      const currentUrl = `${window.location.pathname}${window.location.search}`;
      if (currentUrl === nextUrl) return;
      try {
        if (replace) {
          window.history.replaceState(null, '', nextUrl);
        } else {
          window.history.pushState(null, '', nextUrl);
        }
      } catch {
        // Guard against Safari/WebKit SecurityError history rate limits
      }
    },
    [clearPendingDebouncedUrlSync]
  );

  const getActiveHomeModalIdFromRefs = useCallback((): HomeLibraryModalId | null => {
    if (modelModalOpenRef.current) return 'models';
    if (
      authModalOpenRef.current &&
      authModeRef.current === 'accounts' &&
      userRef.current &&
      !userRef.current.isGuest
    ) {
      return 'account';
    }
    if (createDsOpenRef.current) return 'create-ds';
    if (extractUrlDsOpenRef.current) return 'extract-url';
    if (importDsOpenRef.current) return 'import-ds';
    if (subscriptionsModalOpenRef.current) return 'subscriptions';
    if (brandAssetsModalOpenRef.current) return 'brand-assets';
    return pendingUrlHomeModalRef.current?.modal ?? null;
  }, []);

  const getActiveProjectPanelIdFromRefs = useCallback((): ProjectWorkspacePanelId | null => {
    if (shareModalOpenRef.current) return 'share';
    if (versionsOpenRef.current) return 'versions';
    if (critiqueOpenRef.current) return 'critique';
    if (pendingUrlPanelRef.current?.panel) return pendingUrlPanelRef.current.panel;
    if (workspaceViewRef.current.showTweaks) return 'tweaks';
    return null;
  }, []);

  const buildCurrentBrowserUrlFromRefs = useCallback((): string => {
    const activeDsSlugForUrl =
      previewDsStateRef.current?.item.slug ?? pendingUrlDsRef.current?.slug ?? null;
    const activeDsTabForUrl =
      previewDsStateRef.current?.initialTab ?? pendingUrlDsRef.current?.tab ?? null;
    const activeModalForUrl = getActiveHomeModalIdFromRefs();
    const activeAcctTabForUrl =
      activeModalForUrl === 'account'
        ? pendingUrlHomeModalRef.current?.acctTab ?? accountModalTabRef.current
        : null;

    if (activeViewRef.current === 'project' && activeProjectIdRef.current) {
      const pid = activeProjectIdRef.current;
      const proj = projectsRef.current.find((p) => p.id === pid);
      const pendingProjQ =
        pendingUrlProjectQueryRef.current?.projectId === pid
          ? pendingUrlProjectQueryRef.current.query
          : undefined;
      const navOverrides = projectUrlNavOverridesRef.current.get(pid);
      const effectiveRoleNow = userRef.current?.role || 'owner';
      const isReadOnlyViewer = !hasWorkspacePermission(effectiveRoleNow, 'project:write', {
        isWorkspaceOwner: userRef.current?.isWorkspaceOwner,
      });
      const activePanelForUrl = getActiveProjectPanelIdFromRefs();
      const activeShareTabForUrl =
        activePanelForUrl === 'share'
          ? pendingUrlPanelRef.current?.shareTab ?? shareModalTabRef.current
          : null;
      const currentStage: StageMode =
        resolveProjectRouteQueryStage(pendingProjQ, proj, {
          assumePrototypeWhileUnloaded: true,
        }) ??
        proj?.activeStage ??
        'idea';
      const currentScreen =
        pendingProjQ?.screen ?? proj?.activeScreenFilePath ?? 'index.html';
      const entryScreen = proj ? resolveEntryScreenFilePath(proj) : 'index.html';
      return buildProjectWorkspaceUrl(pid, {
        stage: currentStage,
        includeStage: Boolean(navOverrides?.includeStage || isReadOnlyViewer),
        screen: currentScreen,
        includeScreen: Boolean(navOverrides?.includeScreen || isReadOnlyViewer),
        entryScreen,
        viewState: prototypeViewStateRef.current,
        workspace: workspaceViewRef.current,
        panel: activePanelForUrl,
        shareTab: activeShareTabForUrl,
        mobilePane: mobilePaneRef.current,
        isMobileViewport: isMobileViewportRef.current,
        ds: activeDsSlugForUrl,
        tab: activeDsTabForUrl,
        modal: activeModalForUrl,
        acctTab: activeAcctTabForUrl,
      });
    }

    return buildHomeSectionUrl(homeSectionRef.current, {
      projectSearch: homeProjectSearchRef.current,
      projectSort: homeProjectSortRef.current,
      filters: homeFiltersRef.current,
      ds: activeDsSlugForUrl,
      tab: activeDsTabForUrl,
      modal: activeModalForUrl,
      acctTab: activeAcctTabForUrl,
    });
  }, [getActiveHomeModalIdFromRefs, getActiveProjectPanelIdFromRefs]);

  const syncCurrentRouteQueryInPlace = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (authRequired && !userRef.current) return;
    syncUrlPath(buildCurrentBrowserUrlFromRefs(), true);
  }, [authRequired, buildCurrentBrowserUrlFromRefs, syncUrlPath]);

  const scheduleDebouncedRouteQuerySync = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (authRequired && !userRef.current) return;
    if (debouncedUrlSyncTimerRef.current) {
      clearTimeout(debouncedUrlSyncTimerRef.current);
    }
    const flushNow = () => {
      if (debouncedUrlSyncTimerRef.current) {
        clearTimeout(debouncedUrlSyncTimerRef.current);
        debouncedUrlSyncTimerRef.current = null;
      }
      debouncedUrlSyncFlushRef.current = null;
      syncCurrentRouteQueryInPlace();
    };
    debouncedUrlSyncFlushRef.current = flushNow;
    debouncedUrlSyncTimerRef.current = setTimeout(flushNow, 150);
  }, [authRequired, syncCurrentRouteQueryInPlace]);

  const handleHomeFiltersChange = useCallback(
    (snapshot: EntryHomeUrlFilterSnapshot) => {
      const prev = homeFiltersRef.current;
      homeFiltersRef.current = snapshot;
      if (activeViewRef.current !== 'home') return;
      const discreteUnchanged =
        prev.statusFilter === snapshot.statusFilter &&
        prev.folderFilter === snapshot.folderFilter &&
        prev.tagFilter === snapshot.tagFilter &&
        prev.dsCategory === snapshot.dsCategory &&
        prev.dsPolarityFilter === snapshot.dsPolarityFilter &&
        prev.dsSourceFilter === snapshot.dsSourceFilter &&
        (prev.resCategory || 'all') === (snapshot.resCategory || 'all');
      if (discreteUnchanged) {
        if (
          prev.dsSearch !== snapshot.dsSearch ||
          (prev.resSearch || '') !== (snapshot.resSearch || '')
        ) {
          scheduleDebouncedRouteQuerySync();
        }
        return;
      }
      syncCurrentRouteQueryInPlace();
    },
    [scheduleDebouncedRouteQuerySync, syncCurrentRouteQueryInPlace]
  );

  const handleWorkspaceViewChange = useCallback(
    (snapshot: ProjectRightWorkspaceUrlSnapshot) => {
      workspaceViewRef.current = snapshot;
      if (activeViewRef.current === 'project' && activeProjectIdRef.current) {
        workspaceViewByProjectRef.current.set(activeProjectIdRef.current, snapshot);
        syncCurrentRouteQueryInPlace();
      }
    },
    [syncCurrentRouteQueryInPlace]
  );

  const markProjectUrlNavOverride = useCallback(
    (projectId: string, opts: { stage?: boolean; screen?: boolean }) => {
      if (!projectId) return;
      const prev = projectUrlNavOverridesRef.current.get(projectId) || {};
      projectUrlNavOverridesRef.current.set(projectId, {
        includeStage: Boolean(prev.includeStage || opts.stage),
        includeScreen: Boolean(prev.includeScreen || opts.screen),
      });
    },
    []
  );

  // Batch fetch Design System tokens state (hoisted here so session/401 reset can safely cancel in-flight fetches)
  const inFlightTokenSlugsRef = useRef<Set<string>>(new Set());
  const tokenFetchEpochRef = useRef(0);
  const workspaceLoadEpochRef = useRef(0);
  const tokenAbortControllersRef = useRef<Set<AbortController>>(new Set());

  const resetTokenFetchState = useCallback(() => {
    tokenFetchEpochRef.current += 1;
    for (const ctrl of tokenAbortControllersRef.current) {
      ctrl.abort();
    }
    tokenAbortControllersRef.current.clear();
    inFlightTokenSlugsRef.current.clear();
  }, []);

  /**
   * Atomically wipes all workspace-scoped client state on logout or HTTP 401 so stale
   * vault status, usage counters, open project tabs, or active project views never leak across sessions.
   */
  const clearWorkspaceSessionState = useCallback(
    (opts?: { openAuthModal?: boolean; notifyMessage?: string }) => {
      workspaceLoadEpochRef.current += 1;
      homeSummaryRefreshSeqRef.current += 1;
      locallyMutatedProjectIdsRef.current.clear();
      locallyAddedAtSeqByProjectRef.current.clear();
      locallyDeletedAtSeqByProjectRef.current.clear();
      hydratedVersionProjectIdsRef.current.clear();
      hydratingVersionProjectIdsRef.current.clear();
      lastPersistedSketchByProjectRef.current.clear();
      projectMutationSeqRef.current.clear();
      abortControllerRef.current?.abort();
      shuffleAttachAbortRef.current?.abort();
      setShufflingTension(null);
      streamingTextStoreRef.current?.reset();
      setStreaming(EMPTY_STREAMING);
      resetTokenFetchState();
      setTokensBySlug({});
      setFailedDesignBundleSlugs({});
      setDesignBundle({ slug: '', projectId: null, designMd: '', tokensCss: '' });
      setHeroSelectedDs((prev) => (prev.startsWith('custom-') ? 'claude' : prev));
      setHeroDsLocked(false);
      setHomeProjectSort('updated-desc');
      setHomeProjectSearch('');
      // Strip workspace-private custom design systems immediately so they never linger across sessions
      setCatalog((prev) =>
        prev
          ? {
              ...prev,
              designSystems: prev.designSystems.filter((d) => !d.isCustom),
            }
          : null
      );
      setUser(null);
      setWorkspaces([]);
      setWorkspaceMembers([]);
      setIncomingNotification(null);
      setFocusCommentId(null);
      pendingNotificationNavRef.current = null;
      setVaultStatus({ configured: false });
      setByok(DEFAULT_BYOK);
      setUsage(null);
      updateProjectsState(() => []);
      setTrashedProjects([]);
      setTrashedCount(0);
      setTrashLoading(false);
      setOpenProjectIds([]);
      setActiveProjectId(null);
      setActiveView('home');
      homeSectionRef.current = 'home';
      setHomeSection('home');
      homeFiltersRef.current = {
        statusFilter: 'all',
        folderFilter: 'all',
        tagFilter: 'all',
        dsSearch: '',
        dsCategory: 'all',
        dsPolarityFilter: 'all',
        dsSourceFilter: 'all',
        resSearch: '',
        resCategory: 'all',
      };
      setHomeSyncQuery(undefined);
      workspaceViewRef.current = {};
      workspaceViewByProjectRef.current.clear();
      prototypeViewStateByProjectRef.current.clear();
      setWorkspaceSyncQuery(undefined);
      deferredPopStateTargetRef.current = null;
      pendingUrlDsRef.current = null;
      pendingUrlPanelRef.current = null;
      pendingUrlHomeModalRef.current = null;
      pendingUrlProjectQueryRef.current = null;
      projectUrlNavOverridesRef.current.clear();
      setQueuedItems([]);
      setQuotedContext(null);
      setModelModalOpen(false);
      setAccountModalTab('workspaces');
      setShareModalOpen(false);
      setShareModalTab('share');
      setCritiqueOpen(false);
      setVersionsOpen(false);
      setCmdOpen(false);
      setPreviewDsState(null);
      setCreateDsOpen(false);
      setExtractUrlDsOpen(false);
      setImportDsOpen(false);
      setSubscriptionsModalOpen(false);
      subscriptionsFetchSeqRef.current += 1;
      setDsSubscriptions([]);
      setDsSubscriptionsHydrated(false);
      setSyncingSubscriptions(false);
      inflightResourcesSeqRef.current += 1;
      inflightResourcesFetchRef.current = null;
      workspaceResourcesRef.current = [];
      setBrandAssets([]);
      setWorkspaceResources([]);
      setBrandKits([]);
      setResourceFeeds([]);
      setResourceSubscriptions([]);
      setHeroSelectedBrandKitId(null);
      setBrandAssetsModalState({ open: false });
      autoSyncedWorkspacesRef.current.clear();
      syncUrlPath('/', true);
      if (opts?.openAuthModal) {
        setAuthModalOpen(true);
      }
      if (opts?.notifyMessage) {
        notify(opts.notifyMessage);
      }
    },
    [notify, resetTokenFetchState, syncUrlPath, updateProjectsState]
  );

  const handleUnauthorized = useCallback(
    (customMsg?: string) => {
      setAuthRequired(true);
      clearWorkspaceSessionState({
        openAuthModal: true,
        notifyMessage: customMsg || '会话已失效或尚未解锁，请重新认证',
      });
      // Quietly refresh auth mode & capabilities so AuthModal always reflects live server config
      void fetch('/api/auth/me', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (
            meJson: {
              authMode?: AuthMode;
              authRequired?: boolean;
              authCapabilities?: AuthCapabilities;
            } | null
          ) => {
            if (!meJson) return;
            if (meJson.authMode) setAuthMode(meJson.authMode);
            if (typeof meJson.authRequired === 'boolean') setAuthRequired(meJson.authRequired);
            if (meJson.authCapabilities) setAuthCapabilities(meJson.authCapabilities);
          }
        )
        .catch(() => undefined);
    },
    [clearWorkspaceSessionState]
  );

  const refreshCatalog = useCallback(async () => {
    const aRes = await fetch('/api/assets', { cache: 'no-store' });
    const aJson = (await aRes.json()) as { catalog?: AssetCatalog };
    if (aJson.catalog) setCatalog(aJson.catalog);
  }, []);

  const refreshDesignSystemSubscriptions = useCallback(async () => {
    const loadEpoch = workspaceLoadEpochRef.current;
    const fetchSeq = ++subscriptionsFetchSeqRef.current;
    try {
      const res = await fetch('/api/assets/subscriptions', { cache: 'no-store' });
      if (
        loadEpoch !== workspaceLoadEpochRef.current ||
        fetchSeq !== subscriptionsFetchSeqRef.current
      ) {
        return;
      }
      if (!res.ok) return;
      const json = (await res.json()) as { subscriptions?: DesignSystemSubscriptionRecord[] };
      if (
        loadEpoch !== workspaceLoadEpochRef.current ||
        fetchSeq !== subscriptionsFetchSeqRef.current
      ) {
        return;
      }
      if (Array.isArray(json.subscriptions)) {
        setDsSubscriptions(json.subscriptions);
        setDsSubscriptionsHydrated(true);
      }
    } catch {
      // non-fatal
    }
  }, []);

  const inflightResourcesSeqRef = useRef(0);
  const inflightResourcesFetchRef = useRef<{
    id: number;
    key: string;
    promise: Promise<WorkspaceResourceRecord[]>;
  } | null>(null);

  const refreshWorkspaceResources = useCallback(
    async (
      projectIdHint?: string | null,
      opts?: { force?: boolean }
    ): Promise<WorkspaceResourceRecord[]> => {
      const loadEpoch = workspaceLoadEpochRef.current;
      const wsScope = userRef.current?.workspaceId || 'default';
      const cacheKey = `${loadEpoch}:${wsScope}:${projectIdHint ? `p:${projectIdHint}` : '__ws__'}`;
      if (!opts?.force && inflightResourcesFetchRef.current?.key === cacheKey) {
        return inflightResourcesFetchRef.current.promise;
      }
      const reqId = (inflightResourcesSeqRef.current += 1);
      const task = (async (): Promise<WorkspaceResourceRecord[]> => {
        try {
          const qs =
            projectIdHint === '__all_projects__'
              ? '?includeProjectScoped=1&includeRefCounts=1'
              : projectIdHint
                ? `?projectId=${encodeURIComponent(projectIdHint)}&includeRefCounts=1`
                : '?includeRefCounts=1';
          const res = await fetch(`/api/resources${qs}`, { cache: 'no-store' });
          if (!res.ok) return workspaceResourcesRef.current;
          const json = (await res.json()) as {
            resources?: WorkspaceResourceRecord[];
            brandKits?: WorkspaceBrandKitRecord[];
            feeds?: WorkspaceResourceFeedRecord[];
            subscriptions?: WorkspaceResourceSubscriptionRecord[];
          };
          const latestWsScope = userRef.current?.workspaceId || 'default';
          if (
            reqId !== inflightResourcesSeqRef.current ||
            loadEpoch !== workspaceLoadEpochRef.current ||
            (wsScope !== 'default' && latestWsScope !== wsScope)
          ) {
            return workspaceResourcesRef.current;
          }
          if (Array.isArray(json.resources)) {
            workspaceResourcesRef.current = json.resources;
            setWorkspaceResources(json.resources);
            notifyMountedSandboxFramesResourceHostReady();
          }
          if (Array.isArray(json.brandKits)) setBrandKits(json.brandKits);
          if (Array.isArray(json.feeds)) setResourceFeeds(json.feeds);
          if (Array.isArray(json.subscriptions)) setResourceSubscriptions(json.subscriptions);
          return workspaceResourcesRef.current;
        } catch {
          return workspaceResourcesRef.current;
        } finally {
          if (inflightResourcesFetchRef.current?.id === reqId) {
            inflightResourcesFetchRef.current = null;
          }
        }
      })();
      inflightResourcesFetchRef.current = { id: reqId, key: cacheKey, promise: task };
      return task;
    },
    []
  );

  useEffect(() => {
    const detach = attachParentResourceFetchResponder(() => workspaceResourcesRef.current, {
      reloadResourcesOnMiss: () =>
        refreshWorkspaceResources(activeProjectIdRef.current || '__all_projects__'),
    });
    return detach;
  }, [refreshWorkspaceResources]);

  useEffect(() => {
    if (workspaceResources.length === 0) return;
    let cancelled = false;
    void prewarmWorkspaceFontBinaries(workspaceResources).then((hydrated) => {
      if (!cancelled && hydrated) {
        setFontBlobHydrationRev((v) => v + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceResources]);

  useEffect(() => {
    if (activeProjectId) {
      void refreshWorkspaceResources(activeProjectId);
    }
  }, [activeProjectId, refreshWorkspaceResources]);

  const refreshBrandAssets = useCallback(async () => {
    try {
      const res = await fetch('/api/workspace/brand-assets', { cache: 'no-store' });
      if (!res.ok) return;
      const json = (await res.json()) as { assets?: WorkspaceBrandAssetRecord[] };
      if (Array.isArray(json.assets)) {
        setBrandAssets(json.assets);
      }
    } catch {
      // non-fatal
    }
  }, []);

  const loadWorkspaceDataRef = useRef<
    ((opts?: { backgroundProjectSyncOnly?: boolean; skipAutoSwitch?: boolean }) => Promise<void>) | null
  >(null);

  const loadWorkspaceData = useCallback(
    async (opts?: { backgroundProjectSyncOnly?: boolean; skipAutoSwitch?: boolean }) => {
      const backgroundOnly = Boolean(opts?.backgroundProjectSyncOnly);
      const loadEpoch = backgroundOnly
        ? workspaceLoadEpochRef.current
        : (workspaceLoadEpochRef.current += 1);
      if (!backgroundOnly) {
        setWorkspaceLoading(true);
        homeSummaryRefreshSeqRef.current += 1;
        locallyMutatedProjectIdsRef.current.clear();
        locallyAddedAtSeqByProjectRef.current.clear();
        locallyDeletedAtSeqByProjectRef.current.clear();
      }
      let resolvedCanWrite = true;
      let resolvedAuthMode: AuthMode = 'none';
      let resolvedUser: AuthUser | null = null;
      let resolvedWorkspacesCount = 0;
      let resolvedVault: ByokVaultStatus | undefined;
      try {
        void fetch('/api/workspace/brand-assets', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((baJson: { assets?: WorkspaceBrandAssetRecord[] } | null) => {
            if (loadEpoch !== workspaceLoadEpochRef.current) return;
            if (Array.isArray(baJson?.assets)) {
              setBrandAssets(baJson.assets);
            }
          })
          .catch(() => undefined);

        void refreshWorkspaceResources(activeProjectIdRef.current);

        const applyFetchedSubscriptions = (
          subJson: { subscriptions?: DesignSystemSubscriptionRecord[] } | null,
          subFetchSeq: number,
          canWriteDs: boolean,
          wsKey: string
        ) => {
          if (loadEpoch !== workspaceLoadEpochRef.current) return;
          if (!Array.isArray(subJson?.subscriptions)) return;
          if (subFetchSeq === subscriptionsFetchSeqRef.current) {
            setDsSubscriptions(subJson.subscriptions);
            setDsSubscriptionsHydrated(true);
          }
          const AUTO_SYNC_STALE_MS = 6 * 60 * 60 * 1000;
          const hasDueAutoSync =
            canWriteDs &&
            !autoSyncedWorkspacesRef.current.has(wsKey) &&
            subJson.subscriptions.some((sub) => {
              if (!sub.autoSync) return false;
              if (!sub.lastSyncedAt) return true;
              const ts = Date.parse(sub.lastSyncedAt);
              return Number.isNaN(ts) || Date.now() - ts >= AUTO_SYNC_STALE_MS;
            });
          if (hasDueAutoSync) {
            autoSyncedWorkspacesRef.current.add(wsKey);
            const syncDueSeq = ++subscriptionsFetchSeqRef.current;
            void fetch('/api/assets/subscriptions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'sync-due' }),
            })
              .then((r) => (r.ok ? r.json() : null))
              .then(
                (
                  syncJson: {
                    subscriptions?: DesignSystemSubscriptionRecord[];
                    catalog?: AssetCatalog;
                    syncedCount?: number;
                  } | null
                ) => {
                  if (
                    loadEpoch !== workspaceLoadEpochRef.current ||
                    syncDueSeq !== subscriptionsFetchSeqRef.current ||
                    !syncJson
                  ) {
                    return;
                  }
                  if (Array.isArray(syncJson.subscriptions)) {
                    setDsSubscriptions(syncJson.subscriptions);
                    setDsSubscriptionsHydrated(true);
                  }
                  if (syncJson.syncedCount && syncJson.syncedCount > 0 && syncJson.catalog) {
                    setCatalog(syncJson.catalog);
                    setTokensBySlug((prev) => {
                      let changed = false;
                      const next = { ...prev };
                      for (const key of Object.keys(next)) {
                        if (key.startsWith('custom-')) {
                          delete next[key];
                          changed = true;
                        }
                      }
                      return changed ? next : prev;
                    });
                  }
                }
              )
              .catch(() => undefined);
          }
        };

        if (!backgroundOnly) {
          const parallelSubFetchSeq = ++subscriptionsFetchSeqRef.current;
          const [meRes, aRes, subRes] = await Promise.all([
            fetch('/api/auth/me', { cache: 'no-store' }),
            fetch('/api/assets', { cache: 'no-store' }),
            fetch('/api/assets/subscriptions', { cache: 'no-store' }).catch(() => null),
          ]);
          if (loadEpoch !== workspaceLoadEpochRef.current) return;
          const [meJson, aJson, subJson] = await Promise.all([
            meRes.json() as Promise<{
              user?: AuthUser | null;
              workspaces?: WorkspaceSummary[];
              authMode?: AuthMode;
              authRequired?: boolean;
              authCapabilities?: AuthCapabilities;
              vault?: ByokVaultStatus;
              usage?: UsageSummaryRecord;
            }>,
            aRes.json() as Promise<{ catalog?: AssetCatalog }>,
            subRes?.ok
              ? (subRes
                  .json()
                  .catch(() => null) as Promise<{
                  subscriptions?: DesignSystemSubscriptionRecord[];
                } | null>)
              : Promise.resolve(null),
          ]);
          if (loadEpoch !== workspaceLoadEpochRef.current) return;
          if (aJson.catalog) setCatalog(aJson.catalog);

          const nextAuthRequired = Boolean(meJson.authRequired);
          const nextAuthMode: AuthMode =
            meJson.authMode || (nextAuthRequired ? 'accounts' : 'none');
          resolvedAuthMode = nextAuthMode;
          setAuthMode(nextAuthMode);
          setAuthRequired(nextAuthRequired);
          if (meJson.authCapabilities) {
            setAuthCapabilities(meJson.authCapabilities);
          }

          if (nextAuthRequired && !meJson.user) {
            clearWorkspaceSessionState({ openAuthModal: true });
            return;
          }

          resolvedUser = meJson.user ?? null;
          setUser(resolvedUser);
          if (meJson.user) {
            resolvedCanWrite = hasWorkspacePermission(meJson.user.role, 'project:write', {
              isWorkspaceOwner: meJson.user.isWorkspaceOwner,
            });
          }
          if (Array.isArray(meJson.workspaces)) {
            resolvedWorkspacesCount = meJson.workspaces.length;
            setWorkspaces(meJson.workspaces);
          }
          if (meJson.vault) {
            resolvedVault = meJson.vault;
            setVaultStatus(meJson.vault);
            setByok(buildByokFromVault(meJson.vault));
          } else {
            resolvedVault = { configured: false };
            setVaultStatus({ configured: false });
            setByok(DEFAULT_BYOK);
          }
          setUsage(meJson.usage ?? null);

          const resolvedCanWriteDs =
            resolvedAuthMode === 'none' ||
            (resolvedUser
              ? hasWorkspacePermission(resolvedUser.role, 'design_system:write', {
                  isWorkspaceOwner: resolvedUser.isWorkspaceOwner,
                })
              : false);
          const resolvedWsKey = resolvedUser?.workspaceId || 'default';
          applyFetchedSubscriptions(
            subJson,
            parallelSubFetchSeq,
            resolvedCanWriteDs,
            resolvedWsKey
          );
        } else {
          const effectiveAuthModeForSubs: AuthMode = authModeRef.current;
          const effectiveUserForSubs: AuthUser | null = userRef.current;
          const resolvedCanWriteDs =
            effectiveAuthModeForSubs === 'none' ||
            (effectiveUserForSubs
              ? hasWorkspacePermission(effectiveUserForSubs.role, 'design_system:write', {
                  isWorkspaceOwner: effectiveUserForSubs.isWorkspaceOwner,
                })
              : false);
          const resolvedWsKey = effectiveUserForSubs?.workspaceId || 'default';
          const subFetchSeq = ++subscriptionsFetchSeqRef.current;
          void fetch('/api/assets/subscriptions', { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .then((subJson: { subscriptions?: DesignSystemSubscriptionRecord[] } | null) => {
              applyFetchedSubscriptions(subJson, subFetchSeq, resolvedCanWriteDs, resolvedWsKey);
            })
            .catch(() => undefined);
        }

        // Fetch active server-side runs BEFORE /api/projects so there is zero race window:
        // - If a run finished before /api/agent/runs, /api/projects is guaranteed to read its saved result.
        // - If a run was still active during /api/agent/runs, we immediately restore and attach to its live stream.
        const runsRes = await fetch('/api/agent/runs', { cache: 'no-store' }).catch(() => null);
        if (loadEpoch !== workspaceLoadEpochRef.current) return;
        if (runsRes?.status === 401) {
          handleUnauthorized();
          return;
        }
        const runsJson = runsRes?.ok
          ? ((await runsRes.json().catch(() => null)) as {
              runs?: ActiveAgentRunSnapshot[];
              shuffleJobs?: TensionShuffleJobSnapshot[];
            } | null)
          : null;
        if (loadEpoch !== workspaceLoadEpochRef.current) return;
        const serverRuns = Array.isArray(runsJson?.runs) ? runsJson!.runs! : [];
        const serverShuffleJobs = Array.isArray(runsJson?.shuffleJobs) ? runsJson!.shuffleJobs! : [];

        const pRes = await fetch('/api/projects?lite=1&summary=1&includeTrashCount=1', {
          cache: 'no-store',
        });
        if (loadEpoch !== workspaceLoadEpochRef.current) return;
        if (pRes.status === 401) {
          handleUnauthorized();
          return;
        }
        if (pRes.ok) {
          const pJson = (await pRes.json()) as {
            projects?: ProjectRecord[];
            trashedCount?: number;
          };
          if (loadEpoch !== workspaceLoadEpochRef.current) return;
          if (typeof pJson.trashedCount === 'number') {
            setTrashedCount(pJson.trashedCount);
          }
          if (pJson.projects) {
            const nextProjects = pJson.projects;
            const validIds = new Set(nextProjects.map((p) => p.id));

            // Surface any unacknowledged background error or server-restart interruption with 1-click retry
            const terminalNoticeRuns = serverRuns.filter(
              (r) => (r.status === 'error' || r.status === 'interrupted') && validIds.has(r.projectId)
            );
            const staleHydratedIdsToRefresh: string[] = [];
            const mergeProjectRecord = (serverProj: ProjectRecord): ProjectRecord => {
              const existing = projectsRef.current.find((p) => p.id === serverProj.id);
              if (serverProj.listSummaryOnly && existing && !existing.listSummaryOnly) {
                const serverTs = parseProjectUpdatedAtMs(serverProj.updatedAt);
                const existingTs = parseProjectUpdatedAtMs(existing.updatedAt);
                const localProtected =
                  locallyMutatedProjectIdsRef.current.has(existing.id) ||
                  (inFlightPatchCountByProjectRef.current.get(existing.id) || 0) > 0 ||
                  (Number.isFinite(existingTs) &&
                    (!Number.isFinite(serverTs) || existingTs > serverTs));
                const serverIsNewer = Boolean(
                  !localProtected &&
                    serverProj.updatedAt !== existing.updatedAt &&
                    Number.isFinite(serverTs) &&
                    (!Number.isFinite(existingTs) || serverTs > existingTs)
                );
                let nextProductGraph = existing.productGraph;
                if (serverIsNewer) {
                  if (!staleHydratedIdsToRefresh.includes(existing.id)) {
                    staleHydratedIdsToRefresh.push(existing.id);
                  }
                  const sg = serverProj.productGraph;
                  const mergedGraph = {
                    ...existing.productGraph,
                    activeTensionId: sg.activeTensionId,
                    designSystemSlug: sg.designSystemSlug,
                    wireframeTemplateSlug: sg.wireframeTemplateSlug,
                    prototypeTemplateSlug: sg.prototypeTemplateSlug,
                    screens: sg.screens,
                    tweaks: sg.tweaks,
                  };
                  if (sg.designSystemLocked !== undefined) {
                    mergedGraph.designSystemLocked = sg.designSystemLocked;
                  } else {
                    delete mergedGraph.designSystemLocked;
                  }
                  if (sg.wireframeConfig !== undefined) {
                    mergedGraph.wireframeConfig = sg.wireframeConfig;
                  } else {
                    delete mergedGraph.wireframeConfig;
                  }
                  if (sg.prototypeConfig !== undefined) {
                    mergedGraph.prototypeConfig = sg.prototypeConfig;
                  } else {
                    delete mergedGraph.prototypeConfig;
                  }
                  nextProductGraph = mergedGraph;
                }
                const keepHydrated: ProjectRecord = localProtected
                  ? existing
                  : {
                      ...existing,
                      name: serverProj.name,
                      shareEnabled: serverProj.shareEnabled,
                      shareSlug: serverProj.shareSlug,
                      ...(serverIsNewer
                        ? {
                            updatedAt: serverProj.updatedAt,
                            productGraph: nextProductGraph,
                          }
                        : {}),
                      screenCount:
                        serverProj.screenCount ?? Object.keys(existing.files || {}).length,
                    };
                const notices = terminalNoticeRuns.filter((r) => r.projectId === keepHydrated.id);
                if (notices.length === 0) return keepHydrated;
                serverProj = keepHydrated;
              }
              const normalizedServerRaw = serverProj.listSummaryOnly
                ? serverProj
                : preserveHydratedVersionContents(
                    existing,
                    normalizeProjectScreens(normalizeProjectWireframeCompat(serverProj))
                  );
              const normalizedServer =
                !serverProj.listSummaryOnly && existing
                  ? (() => {
                      const mergedMsgs = preserveEphemeralErrorTurnsOnHydrate(
                        normalizedServerRaw.messages,
                        existing.messages
                      );
                      return mergedMsgs === normalizedServerRaw.messages
                        ? normalizedServerRaw
                        : { ...normalizedServerRaw, messages: mergedMsgs };
                    })()
                  : normalizedServerRaw;
              const baseProj =
                backgroundOnly && existing
                  ? locallyMutatedProjectIdsRef.current.has(normalizedServer.id)
                    ? existing
                    : existing.updatedAt === normalizedServer.updatedAt &&
                        (existing.sketchSceneJson === normalizedServer.sketchSceneJson ||
                          computeSketchContentRev(existing.sketchSceneJson) ===
                            computeSketchContentRev(normalizedServer.sketchSceneJson)) &&
                        existing.activeStage === normalizedServer.activeStage &&
                        existing.activeScreenFilePath === normalizedServer.activeScreenFilePath &&
                        existing.productGraph.prototypeConfig?.architecture ===
                          normalizedServer.productGraph.prototypeConfig?.architecture &&
                        existing.productGraph.prototypeConfig?.entryFilePath ===
                          normalizedServer.productGraph.prototypeConfig?.entryFilePath &&
                        existing.productGraph.prototypeConfig?.allowExternalAssets ===
                          normalizedServer.productGraph.prototypeConfig?.allowExternalAssets &&
                        existing.productGraph.wireframeConfig?.device ===
                          normalizedServer.productGraph.wireframeConfig?.device &&
                        existing.productGraph.wireframeConfig?.layout ===
                          normalizedServer.productGraph.wireframeConfig?.layout &&
                        Object.keys(existing.files).join('|') ===
                          Object.keys(normalizedServer.files).join('|') &&
                        existing.messages.length === normalizedServer.messages.length &&
                        existing.versions.length === normalizedServer.versions.length &&
                        existing.comments.length === normalizedServer.comments.length &&
                        existing.critiques.length === normalizedServer.critiques.length
                      ? existing
                      : normalizedServer
                  : normalizedServer;

              const notices = terminalNoticeRuns.filter((r) => r.projectId === baseProj.id);
              if (notices.length === 0) return baseProj;
              let msgs = [...baseProj.messages];
              for (const nr of notices) {
                const ts = new Date(nr.updatedAt || Date.now()).toISOString();
                const errCode = nr.errorCode || 'MODEL_ERROR';
                const effectiveProvider = resolvedVault?.provider || byokRef.current.provider;
                const effectiveModel = resolvedVault?.model || byokRef.current.model;
                const isConfigured = Boolean(
                  resolvedVault?.configured ||
                    byokRef.current.apiKey.trim() ||
                    isLocalCliProvider(effectiveProvider)
                );
                const fallbackIdentity = resolveErrorTurnModelIdentity({
                  provider: effectiveProvider,
                  model: effectiveModel,
                  isConfigured,
                  errorCode: errCode,
                  locale: localeRef.current,
                });
                const modelIdentity =
                  errCode === 'MODEL_NOT_CONFIGURED'
                    ? {}
                    : {
                        agentBadge: nr.agentBadge || fallbackIdentity.agentBadge,
                        modelUsed: nr.modelUsed || fallbackIdentity.modelUsed,
                      };
                msgs = appendErrorTurnToMessages(msgs, {
                  runStage: nr.stage,
                  pending: nr.pendingUser,
                  errMsg:
                    nr.error ||
                    (localeRef.current === 'en'
                      ? 'Previous generation was interrupted during reload｜Click Retry below to resend.'
                      : '上次生成在刷新期间中断｜点击下方按钮可重新发送。'),
                  errCode,
                  nowIso: ts,
                  userId: `msg-u-rec-${nr.runId}`,
                  assistantId: `msg-a-rec-${nr.runId}`,
                  partial: {
                    thinking: nr.thinking || undefined,
                    toolSteps: nr.toolSteps,
                    ...modelIdentity,
                  },
                });
              }
              return { ...baseProj, messages: msgs };
            };

            const missingActiveId = activeProjectIdRef.current;
            if (
              !backgroundOnly &&
              !opts?.skipAutoSwitch &&
              !pendingNotificationNavRef.current &&
              missingActiveId &&
              !validIds.has(missingActiveId) &&
              resolvedAuthMode === 'accounts' &&
              resolvedUser &&
              !resolvedUser.isGuest &&
              resolvedUser.authSource === 'session' &&
              resolvedWorkspacesCount > 1
            ) {
              const probeRes = await fetch(
                `/api/projects/${encodeURIComponent(missingActiveId)}?autoSwitch=1`,
                { cache: 'no-store' }
              ).catch(() => null);
              if (loadEpoch !== workspaceLoadEpochRef.current) return;
              if (probeRes?.ok) {
                const probeJson = (await probeRes.json().catch(() => null)) as {
                  switchedWorkspace?: boolean;
                } | null;
                if (loadEpoch !== workspaceLoadEpochRef.current) return;
                if (probeJson?.switchedWorkspace) {
                  await loadWorkspaceDataRef.current?.({ skipAutoSwitch: true });
                  return;
                }
              }
            }

            const projectsWithNotices = nextProjects.map(mergeProjectRecord);
            for (const sp of nextProjects) {
              if (!sp.listSummaryOnly && !locallyMutatedProjectIdsRef.current.has(sp.id)) {
                lastPersistedSketchByProjectRef.current.set(sp.id, sp.sketchSceneJson || '');
              }
            }
            updateProjectsState(() => projectsWithNotices);
            for (const staleId of staleHydratedIdsToRefresh) {
              void refreshActiveProjectRef.current?.(staleId, {
                lite: !versionsOpenRef.current,
              });
            }

            if (resolvedCanWrite) {
              for (const nr of terminalNoticeRuns) {
                void fetch(`/api/agent/runs/${encodeURIComponent(nr.runId)}`, {
                  method: 'DELETE',
                }).catch(() => undefined);
              }
            }

            // Prune stale open tabs from any previous workspace/account session
            setOpenProjectIds((prev) => prev.filter((id) => validIds.has(id)));
            setActiveProjectId((curr) => {
              if (curr && !validIds.has(curr)) {
                setActiveView('home');
                syncUrlPath(getHomeSectionPath(homeSectionRef.current), true);
                return null;
              }
              return curr;
            });

            const pendingProjQ = pendingUrlProjectQueryRef.current;
            if (pendingProjQ && validIds.has(pendingProjQ.projectId)) {
              const target = projectsWithNotices.find((p) => p.id === pendingProjQ.projectId);
              if (target) {
                const nextStage = resolveProjectRouteQueryStage(pendingProjQ.query, target);
                if (nextStage && nextStage !== target.activeStage) {
                  markProjectUrlNavOverride(target.id, { stage: true });
                }
                const nextScreen = !target.listSummaryOnly
                  ? pendingProjQ.query.screen && pendingProjQ.query.screen in (target.files || {})
                    ? pendingProjQ.query.screen
                    : undefined
                  : undefined;
                if (!target.listSummaryOnly) {
                  pendingUrlProjectQueryRef.current = null;
                }
                if (nextStage || nextScreen) {
                  updateProjectsState((prev) =>
                    prev.map((p) =>
                      p.id === target.id
                        ? {
                            ...p,
                            ...(nextStage ? { activeStage: nextStage } : {}),
                            ...(nextScreen ? { activeScreenFilePath: nextScreen } : {}),
                          }
                        : p
                    )
                  );
                }
              }
            }

            // Complete any deferred cross-workspace notification navigation once projects finish loading
            const pendingNtf = pendingNotificationNavRef.current;
            if (pendingNtf) {
              pendingNotificationNavRef.current = null;
              if (pendingNtf.projectId) {
                const targetProj = projectsWithNotices.find((p) => p.id === pendingNtf.projectId);
                if (targetProj) {
                  const targetScreen =
                    pendingNtf.screenFilePath &&
                    pendingNtf.screenFilePath in (targetProj.files || {})
                      ? pendingNtf.screenFilePath
                      : targetProj.activeScreenFilePath;
                  if (pendingNtf.commentId || pendingNtf.screenFilePath) {
                    updateProjectsState((prev) =>
                      prev.map((p) =>
                        p.id === targetProj.id
                          ? {
                              ...p,
                              activeStage: 'prototype',
                              activeScreenFilePath: targetScreen,
                            }
                          : p
                      )
                    );
                  }
                  setOpenProjectIds((prev) =>
                    prev.includes(targetProj.id) ? prev : [...prev, targetProj.id]
                  );
                  setActiveProjectId(targetProj.id);
                  setActiveView('project');
                  setMobilePane('canvas');
                  syncUrlPath(`/p/${encodeURIComponent(targetProj.id)}`);
                  if (pendingNtf.commentId) {
                    if (targetProj.comments.some((c) => c.id === pendingNtf.commentId)) {
                      setFocusCommentId(pendingNtf.commentId);
                    } else {
                      notify('该批注已被删除或不存在');
                    }
                  }
                } else {
                  notify('关联项目已不存在或已被删除');
                }
              } else if (
                pendingNtf.type === 'member_added' ||
                pendingNtf.type === 'role_changed'
              ) {
                setAuthModalOpen(true);
              }
            }

            // Restore any in-progress server run seamlessly (preferring the currently opened project URL)
            const urlMatch =
              typeof window !== 'undefined'
                ? window.location.pathname.match(/^\/p\/([^/]+)/)
                : null;
            const preferredId =
              (urlMatch?.[1] ? decodeURIComponent(urlMatch[1]) : null) || initialProjectId;

            const runningRuns = serverRuns.filter(
              (r) => r.status === 'running' && validIds.has(r.projectId)
            );
            if (runningRuns.length > 0 && !abortControllerRef.current) {
              const targetRun =
                runningRuns.find((r) => r.projectId === preferredId) || runningRuns[0];
              if (targetRun && attachToAgentRunRef.current) {
                void attachToAgentRunRef.current(targetRun);
              }
            }

            // Restore any in-progress single-card direction shuffle seamlessly across page refreshes
            const runningShuffleJobs = serverShuffleJobs.filter(
              (j) => j.status === 'running' && validIds.has(j.projectId)
            );
            if (runningShuffleJobs.length > 0 && !shuffleAttachAbortRef.current) {
              const targetShuffle =
                runningShuffleJobs.find((j) => j.projectId === preferredId) ||
                runningShuffleJobs[0];
              if (targetShuffle && attachToShuffleJobRef.current) {
                void attachToShuffleJobRef.current(targetShuffle);
              }
            }

            // Surface & acknowledge any unacknowledged shuffle error that occurred during reload
            const failedShuffleJobs = serverShuffleJobs.filter(
              (j) => j.status === 'error' && validIds.has(j.projectId)
            );
            for (const fj of failedShuffleJobs) {
              if (fj.error) {
                notify(`换方向失败：${fj.error.split('｜')[0]}`);
              }
              if (resolvedCanWrite) {
                void fetch(
                  `/api/projects/${encodeURIComponent(fj.projectId)}/shuffle-tension?jobId=${encodeURIComponent(fj.jobId)}`,
                  { method: 'DELETE' }
                ).catch(() => undefined);
              }
            }
          }
        }
      } finally {
        setWorkspaceLoading(false);
      }
    },
    [
      clearWorkspaceSessionState,
      handleUnauthorized,
      initialProjectId,
      markProjectUrlNavOverride,
      notify,
      syncUrlPath,
      updateProjectsState,
    ]
  );
  loadWorkspaceDataRef.current = loadWorkspaceData;

  // Debounced silent permission & workspace refresh for mid-session live role/membership changes
  // (Editor <-> Viewer <-> Admin, ownership transfer, member added) without disrupting open route/state.
  const silentAuthRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const silentAuthRefreshSeqRef = useRef(0);
  const refreshAuthPermissionsSilently = useCallback(async () => {
    const seq = ++silentAuthRefreshSeqRef.current;
    try {
      const meRes = await fetch('/api/auth/me', { cache: 'no-store' });
      if (seq !== silentAuthRefreshSeqRef.current) return;
      if (meRes.status === 401) {
        handleUnauthorized();
        return;
      }
      if (!meRes.ok) return;
      const meJson = (await meRes.json()) as {
        user?: AuthUser | null;
        workspaces?: WorkspaceSummary[];
        authMode?: AuthMode;
        authRequired?: boolean;
        authCapabilities?: AuthCapabilities;
        vault?: ByokVaultStatus;
        usage?: UsageSummaryRecord;
      };
      if (seq !== silentAuthRefreshSeqRef.current) return;

      const nextAuthRequired = Boolean(meJson.authRequired);
      const nextAuthMode: AuthMode =
        meJson.authMode || (nextAuthRequired ? 'accounts' : 'none');
      setAuthMode(nextAuthMode);
      setAuthRequired(nextAuthRequired);
      if (meJson.authCapabilities) {
        setAuthCapabilities(meJson.authCapabilities);
      }

      if (nextAuthRequired && !meJson.user) {
        clearWorkspaceSessionState({ openAuthModal: true });
        return;
      }

      const prevWorkspaceId = userRef.current?.workspaceId;
      const nextUser = meJson.user ?? null;
      setUser(nextUser);
      if (Array.isArray(meJson.workspaces)) {
        setWorkspaces(meJson.workspaces);
      }
      if (meJson.vault) {
        setVaultStatus(meJson.vault);
        setByok(buildByokFromVault(meJson.vault));
      } else {
        setVaultStatus({ configured: false });
        setByok(DEFAULT_BYOK);
      }
      setUsage(meJson.usage ?? null);
      setMembersRefreshSeq((s) => s + 1);

      // If the active workspace itself changed (e.g. removed from current space while on Home),
      // sync workspace projects cleanly; otherwise keep current project/route/canvas untouched!
      if (prevWorkspaceId && nextUser?.workspaceId && prevWorkspaceId !== nextUser.workspaceId) {
        void loadWorkspaceDataRef.current?.();
      }
    } catch {
      // ignore transient network errors during silent sync
    }
  }, [clearWorkspaceSessionState, handleUnauthorized]);

  const scheduleSilentAuthRefresh = useCallback(() => {
    if (silentAuthRefreshTimerRef.current) {
      clearTimeout(silentAuthRefreshTimerRef.current);
    }
    silentAuthRefreshTimerRef.current = setTimeout(() => {
      silentAuthRefreshTimerRef.current = null;
      void refreshAuthPermissionsSilently();
    }, 120);
  }, [refreshAuthPermissionsSilently]);

  useEffect(() => {
    return () => {
      if (silentAuthRefreshTimerRef.current) {
        clearTimeout(silentAuthRefreshTimerRef.current);
        silentAuthRefreshTimerRef.current = null;
      }
    };
  }, []);

  const initialBootstrapHydratedRef = useRef(Boolean(initialBootstrap?.hydrated));
  const initialBootstrapNeedsAuthRef = useRef(bootstrappedNeedsAuth);
  const initialBootstrapMissingProjectRef = useRef(bootstrappedMissingProject);

  useEffect(() => {
    if (initialBootstrapMissingProjectRef.current) {
      syncUrlPath(getHomeSectionPath(homeSectionRef.current), true);
    }
    if (initialBootstrapHydratedRef.current) {
      if (initialBootstrapNeedsAuthRef.current) return;
      void loadWorkspaceData({ backgroundProjectSyncOnly: true });
      return;
    }
    void loadWorkspaceData();
  }, [loadWorkspaceData, syncUrlPath]);

  // Client-only fallback when mounted without SSR route props (e.g. client router mount without initialBootstrap)
  const standaloneLocationParsedRef = useRef(false);
  useEffect(() => {
    if (standaloneLocationParsedRef.current) return;
    standaloneLocationParsedRef.current = true;
    if (initialBootstrap || initialProjectId || initialHomeSection || initialHomeQuery) return;
    const parsed = parseStudioLocation(window.location.pathname, window.location.search);
    if (parsed.view === 'home' && parsed.homeSection !== homeSectionRef.current) {
      homeSectionRef.current = parsed.homeSection;
      setHomeSection(parsed.homeSection);
    }
  }, [initialBootstrap, initialHomeQuery, initialHomeSection, initialProjectId]);

  // Hydrate full historical versions or comments when deep-linked directly into ?panel=versions or ?panel=share
  const ensureProjectVersionsHydratedRef = useRef<((projectId: string) => Promise<void>) | null>(
    null
  );
  const hydrateSummaryProjectRef = useRef<
    ((projectId: string) => Promise<ProjectRecord | null>) | null
  >(null);
  const refreshActiveProjectCommentsRef = useRef<((projectId: string) => Promise<void>) | null>(
    null
  );
  const restoredInitialPanelForProjectRef = useRef<string | null>(null);
  useEffect(() => {
    if (authRequired && !user) return;
    if (workspaceLoading) return;
    if (pendingUrlPanelRef.current && activeView === 'project' && activeProjectId) {
      const deferredPanel = pendingUrlPanelRef.current;
      pendingUrlPanelRef.current = null;
      if (deferredPanel.panel === 'versions') setVersionsOpen(true);
      else if (deferredPanel.panel === 'critique') setCritiqueOpen(true);
      else if (deferredPanel.panel === 'share') {
        if (deferredPanel.shareTab) setShareModalTab(deferredPanel.shareTab);
        setShareModalOpen(true);
      } else if (deferredPanel.panel === 'tweaks') {
        setWorkspaceSyncQuery((prev) => ({ ...(prev || {}), panel: 'tweaks' }));
        setWorkspaceQuerySyncRev((r) => r + 1);
      }
    }
    if (pendingUrlHomeModalRef.current) {
      const deferred = pendingUrlHomeModalRef.current;
      pendingUrlHomeModalRef.current = null;
      const allowWriteDs = hasWorkspacePermission(
        user?.role || 'owner',
        'design_system:write',
        { isWorkspaceOwner: user?.isWorkspaceOwner }
      );
      if (deferred.modal === 'create-ds' && allowWriteDs) setCreateDsOpen(true);
      else if (deferred.modal === 'extract-url' && allowWriteDs) setExtractUrlDsOpen(true);
      else if (deferred.modal === 'import-ds' && allowWriteDs) setImportDsOpen(true);
      else if (deferred.modal === 'subscriptions') setSubscriptionsModalOpen(true);
      else if (deferred.modal === 'brand-assets') setBrandAssetsModalState({ open: true });
      else if (deferred.modal === 'models') setModelModalOpen(true);
      else if (
        deferred.modal === 'account' &&
        authModeRef.current === 'accounts' &&
        user &&
        !user.isGuest
      ) {
        if (deferred.acctTab) setAccountModalTab(deferred.acctTab);
        setAuthModalOpen(true);
      }
    }
  }, [activeProjectId, activeView, authRequired, user, workspaceLoading]);

  useEffect(() => {
    if (authRequired && !user) return;
    if (activeView !== 'project' || !activeProjectId) return;
    const key = `${activeProjectId}:${versionsOpen ? 'v' : ''}:${shareModalOpen ? 's' : ''}`;
    if (restoredInitialPanelForProjectRef.current === key) return;
    restoredInitialPanelForProjectRef.current = key;
    if (versionsOpen) {
      void ensureProjectVersionsHydratedRef.current?.(activeProjectId);
    }
    if (shareModalOpen) {
      void refreshActiveProjectCommentsRef.current?.(activeProjectId);
    }
  }, [
    activeProjectId,
    activeView,
    authRequired,
    shareModalOpen,
    user,
    versionsOpen,
  ]);

  const skipInitialMountSubRefreshRef = useRef(true);
  // Keep Design System subscriptions and Workspace Resources fresh when navigating into /design-systems or /resources
  useEffect(() => {
    if (skipInitialMountSubRefreshRef.current) {
      skipInitialMountSubRefreshRef.current = false;
      return;
    }
    if (authRequired && !user) return;
    if (
      (activeView === 'home' && homeSection === 'design-systems') ||
      subscriptionsModalOpen
    ) {
      void refreshDesignSystemSubscriptions();
    }
    if (activeView === 'home' && homeSection === 'resources') {
      void refreshWorkspaceResources(activeProjectIdRef.current);
    }
  }, [
    activeView,
    authRequired,
    homeSection,
    refreshDesignSystemSubscriptions,
    refreshWorkspaceResources,
    subscriptionsModalOpen,
    user,
  ]);

  // Resolve deep-linked ?ds=<slug>&tab=<tab> once catalog is ready
  const canWriteDsForUrlRestore = hasWorkspacePermission(
    user?.role || 'owner',
    'design_system:write',
    { isWorkspaceOwner: user?.isWorkspaceOwner }
  );
  useEffect(() => {
    const pendingDs = pendingUrlDsRef.current;
    if (!pendingDs) return;
    if (authRequired && !user) return;
    if (workspaceLoading) return;
    if (!catalog) return;
    pendingUrlDsRef.current = null;
    const found = findDesignSystemBySlug(pendingDs.slug, catalog.designSystems);
    if (found) {
      const safeTab: DesignSystemModalTab =
        pendingDs.tab === 'edit' && (!found.isCustom || !canWriteDsForUrlRestore)
          ? 'specimen'
          : pendingDs.tab;
      setPreviewDsState({ item: found, initialTab: safeTab });
    } else {
      setPreviewDsState(null);
      syncCurrentRouteQueryInPlace();
    }
  }, [
    authRequired,
    canWriteDsForUrlRestore,
    catalog,
    syncCurrentRouteQueryInPlace,
    user,
    workspaceLoading,
  ]);

  const prevHomeProjectSearchForUrlRef = useRef(homeProjectSearch);
  useEffect(() => {
    if (prevHomeProjectSearchForUrlRef.current === homeProjectSearch) return;
    prevHomeProjectSearchForUrlRef.current = homeProjectSearch;
    if (activeViewRef.current === 'home' && homeSectionRef.current === 'projects') {
      scheduleDebouncedRouteQuerySync();
    }
  }, [homeProjectSearch, scheduleDebouncedRouteQuerySync]);

  // Declarative URL synchronization for active section, project stage/screen, filters, panels & DS modal
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (initialBootstrapMissingProjectRef.current && activeView === 'project') return;
    if (authRequired && !user) return;
    if (workspaceLoading && activeView === 'project' && !activeProject) return;
    const shouldPush = pushNextUrlSyncRef.current;
    pushNextUrlSyncRef.current = false;
    syncUrlPath(buildCurrentBrowserUrlFromRefs(), !shouldPush);
  }, [
    activeView,
    homeSection,
    activeProjectId,
    stage,
    activeProject,
    activeProject?.activeScreenFilePath,
    prototypeViewState,
    homeProjectSort,
    modelModalOpen,
    authModalOpen,
    accountModalTab,
    shareModalOpen,
    shareModalTab,
    critiqueOpen,
    versionsOpen,
    previewDsState,
    createDsOpen,
    extractUrlDsOpen,
    importDsOpen,
    subscriptionsModalOpen,
    brandAssetsModalState.open,
    isMobileViewport,
    mobilePane,
    authRequired,
    user,
    workspaceLoading,
    buildCurrentBrowserUrlFromRefs,
    syncUrlPath,
  ]);

  useEffect(() => {
    if (activeView === 'project' && stage === 'sketch') {
      void preloadSketchCanvasModule();
    }
  }, [activeView, stage]);

  useEffect(() => {
    return () => {
      resetTokenFetchState();
    };
  }, [resetTokenFetchState]);

  const projectSlugsKey = Array.from(
    new Set(
      (homeSection === 'trash' ? [...projects, ...trashedProjects] : projects)
        .map((p) => (p.productGraph.designSystemSlug || '').trim())
        .filter(Boolean)
    )
  )
    .sort()
    .join('\0');
  const projectTokenSlugs = useMemo(
    () => (projectSlugsKey ? projectSlugsKey.split('\0') : []),
    [projectSlugsKey]
  );

  useEffect(() => {
    if (projectTokenSlugs.length === 0) return;
    const batch = selectMissingTokenSlugs(
      projectTokenSlugs,
      tokensBySlug,
      inFlightTokenSlugsRef.current
    );
    if (batch.length === 0) return;

    const epoch = tokenFetchEpochRef.current;
    const controller = new AbortController();
    tokenAbortControllersRef.current.add(controller);
    for (const slug of batch) inFlightTokenSlugsRef.current.add(slug);

    const releaseBatch = () => {
      tokenAbortControllersRef.current.delete(controller);
      if (tokenFetchEpochRef.current === epoch) {
        for (const slug of batch) inFlightTokenSlugsRef.current.delete(slug);
      }
    };

    fetch(`/api/assets?tokens=${encodeURIComponent(batch.join(','))}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { tokens?: Record<string, string> } | null) => {
        releaseBatch();
        if (tokenFetchEpochRef.current !== epoch) return;
        setTokensBySlug((prev) => mergeSettledDesignTokens(prev, batch, json?.tokens));
      })
      .catch(() => {
        releaseBatch();
        if (controller.signal.aborted || tokenFetchEpochRef.current !== epoch) return;
        setTokensBySlug((prev) => mergeSettledDesignTokens(prev, batch, null));
      });
  }, [projectTokenSlugs, tokensBySlug]);

  const applyParsedStudioLocation = useCallback(
    (parsed: ParsedStudioLocation) => {
      deferredPopStateTargetRef.current = null;
      const allowWriteDsNow = hasWorkspacePermission(
        userRef.current?.role || 'owner',
        'design_system:write',
        { isWorkspaceOwner: userRef.current?.isWorkspaceOwner }
      );
      const applyRouteModals = (
        routeModal?: HomeLibraryModalId,
        routeAcctTab?: AccountPanelTabId
      ) => {
        setModelModalOpen(routeModal === 'models');
        const shouldOpenAccount = Boolean(
          routeModal === 'account' &&
            authModeRef.current === 'accounts' &&
            userRef.current &&
            !userRef.current.isGuest
        );
        if (shouldOpenAccount) {
          setAccountModalTab(routeAcctTab ?? 'workspaces');
          setAuthModalOpen(true);
        } else if (!(authRequired && !userRef.current)) {
          setAuthModalOpen(false);
        }
        setCreateDsOpen(Boolean(allowWriteDsNow && routeModal === 'create-ds'));
        setExtractUrlDsOpen(Boolean(allowWriteDsNow && routeModal === 'extract-url'));
        setImportDsOpen(Boolean(allowWriteDsNow && routeModal === 'import-ds'));
        setSubscriptionsModalOpen(routeModal === 'subscriptions');
        setBrandAssetsModalState({ open: routeModal === 'brand-assets' });
      };
      const resolveDsModalFromQuery = (dsSlug?: string, dsTab?: DesignSystemModalTab) => {
        if (!dsSlug) {
          pendingUrlDsRef.current = null;
          setPreviewDsState(null);
          return;
        }
        const targetTab: DesignSystemModalTab = dsTab || 'specimen';
        const curCatalog = catalogRef.current;
        if (!curCatalog) {
          pendingUrlDsRef.current = { slug: dsSlug, tab: targetTab };
          return;
        }
        pendingUrlDsRef.current = null;
        const found = findDesignSystemBySlug(dsSlug, curCatalog.designSystems);
        if (found) {
          const safeTab: DesignSystemModalTab =
            targetTab === 'edit' && (!found.isCustom || !allowWriteDsNow)
              ? 'specimen'
              : targetTab;
          setPreviewDsState({ item: found, initialTab: safeTab });
        } else {
          setPreviewDsState(null);
        }
      };

      if (parsed.view === 'project') {
        const pid = parsed.projectId;
        if (activeProjectIdRef.current && activeProjectIdRef.current !== pid) {
          flushSyncLocalDrafts();
        }
        const pq = parsed.projectQuery;
        projectUrlNavOverridesRef.current.set(pid, {
          includeStage: Boolean(pq.stage),
          includeScreen: Boolean(pq.screen),
        });
        const existing = projectsRef.current.find((p) => p.id === pid);
        if (existing && !existing.listSummaryOnly) {
          pendingUrlProjectQueryRef.current = null;
          const nextStage = resolveProjectRouteQueryStage(pq, existing);
          if (nextStage && nextStage !== existing.activeStage) {
            markProjectUrlNavOverride(pid, { stage: true });
          }
          const nextScreen =
            pq.screen && pq.screen in (existing.files || {}) ? pq.screen : undefined;
          if (
            (nextStage && nextStage !== existing.activeStage) ||
            (nextScreen && nextScreen !== existing.activeScreenFilePath)
          ) {
            updateProjectsState((prev) =>
              prev.map((p) =>
                p.id === pid
                  ? {
                      ...p,
                      ...(nextStage ? { activeStage: nextStage } : {}),
                      ...(nextScreen ? { activeScreenFilePath: nextScreen } : {}),
                    }
                  : p
              )
            );
          }
        } else {
          if (pq.stage || pq.screen || hasStage3ExclusiveRouteQuery(pq)) {
            pendingUrlProjectQueryRef.current = { projectId: pid, query: pq };
          }
          void hydrateSummaryProjectRef.current?.(pid);
        }
        const nextSnap: Partial<ProjectRightWorkspaceUrlSnapshot> = {
          ...(pq.viewport ? { viewport: pq.viewport } : {}),
          showTweaks: pq.panel === 'tweaks',
          showFiles: Boolean(pq.files),
          inspectMetaFile: pq.file ?? null,
          showCode: pq.view === 'code',
          codeSplitMode: pq.split !== undefined ? pq.split : true,
          flowCanvasMode: pq.view === 'flow',
          deckMode: pq.view === 'deck',
        };
        workspaceViewRef.current = nextSnap;
        workspaceViewByProjectRef.current.set(pid, nextSnap);
        const nextViewState = pq.state ?? 'populated';
        prototypeViewStateByProjectRef.current.set(pid, nextViewState);
        prevActiveProjectIdForViewStateRef.current = pid;
        setOpenProjectIds((prev) => (prev.includes(pid) ? prev : [...prev, pid]));
        setActiveProjectId(pid);
        setActiveView('project');
        setPrototypeViewState(nextViewState);
        setMobilePane(pq.pane === 'chat' ? 'chat' : 'canvas');
        setShareModalOpen(pq.panel === 'share');
        if (pq.panel === 'share') {
          setShareModalTab(pq.shareTab ?? 'share');
        }
        setCritiqueOpen(pq.panel === 'critique');
        setVersionsOpen(pq.panel === 'versions');
        if (pq.panel === 'versions') {
          void ensureProjectVersionsHydratedRef.current?.(pid);
        }
        applyRouteModals(pq.modal, pq.acctTab);
        setWorkspaceSyncQuery(pq);
        setWorkspaceQuerySyncRev((r) => r + 1);
        resolveDsModalFromQuery(pq.ds, pq.tab);
      } else {
        if (activeViewRef.current === 'project') {
          flushSyncLocalDrafts();
        }
        const hq = parsed.homeQuery;
        homeSectionRef.current = parsed.homeSection;
        setHomeSection(parsed.homeSection);
        setActiveView('home');
        setShareModalOpen(false);
        setCritiqueOpen(false);
        setVersionsOpen(false);
        const nextSort = hq.sort ?? 'updated-desc';
        const nextProjSearch = parsed.homeSection === 'projects' && hq.q ? hq.q : '';
        prevHomeProjectSearchForUrlRef.current = nextProjSearch;
        setHomeProjectSort(nextSort);
        setHomeProjectSearch(nextProjSearch);
        homeFiltersRef.current = {
          statusFilter: hq.status ?? 'all',
          folderFilter: hq.folder ?? 'all',
          tagFilter: hq.tag ?? 'all',
          dsSearch: parsed.homeSection === 'design-systems' && hq.q ? hq.q : '',
          dsCategory:
            parsed.homeSection === 'design-systems' && hq.category ? hq.category : 'all',
          dsPolarityFilter: hq.polarity ?? 'all',
          dsSourceFilter: hq.source ?? 'all',
          resSearch: parsed.homeSection === 'resources' && hq.q ? hq.q : '',
          resCategory:
            parsed.homeSection === 'resources' && hq.category ? hq.category : 'all',
        };
        setHomeSyncQuery(hq);
        setHomeQuerySyncRev((r) => r + 1);
        applyRouteModals(hq.modal, hq.acctTab);
        resolveDsModalFromQuery(hq.ds, hq.tab);
      }
    },
    [authRequired, flushSyncLocalDrafts, markProjectUrlNavOverride, updateProjectsState]
  );

  // Browser Back / Forward URL synchronization (/, /projects, /design-systems, /trash, and /p/[id])
  useEffect(() => {
    const onPopState = () => {
      const targetUrl = `${window.location.pathname}${window.location.search}`;
      const parsed = parseStudioLocation(window.location.pathname, window.location.search);

      // Protect unsaved custom Design System edits in DesignSystemPreviewModal on Browser Back/Forward
      const openDsSlug = previewDsStateRef.current?.item.slug;
      const targetDsSlug =
        parsed.view === 'project' ? parsed.projectQuery.ds : parsed.homeQuery.ds;
      if (openDsSlug && dsCloseGuardRef.current?.isDirty() && targetDsSlug !== openDsSlug) {
        deferredPopStateTargetRef.current = { targetUrl, parsed };
        syncUrlPath(buildCurrentBrowserUrlFromRefs(), false);
        dsCloseGuardRef.current.promptClose();
        return;
      }

      // Protect unsaved Stage 3 HTML Code Editor edits on Browser Back/Forward
      if (activeViewRef.current === 'project' && codeLeaveGuardRef.current?.hasUnsavedEdits()) {
        const curPid = activeProjectIdRef.current;
        const curProj = activeProjectRef.current;
        const curScreen = curProj?.activeScreenFilePath || 'index.html';
        const staysInSameCodeEditor =
          parsed.view === 'project' &&
          parsed.projectId === curPid &&
          (parsed.projectQuery.stage ?? curProj?.activeStage ?? 'prototype') === 'prototype' &&
          (!parsed.projectQuery.screen || parsed.projectQuery.screen === curScreen) &&
          parsed.projectQuery.view === 'code' &&
          !parsed.projectQuery.file;
        if (!staysInSameCodeEditor) {
          syncUrlPath(buildCurrentBrowserUrlFromRefs(), false);
          codeLeaveGuardRef.current.promptLeave(() => {
            syncUrlPath(targetUrl, true);
            applyParsedStudioLocation(parsed);
          });
          return;
        }
      }

      applyParsedStudioLocation(parsed);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [applyParsedStudioLocation, buildCurrentBrowserUrlFromRefs, syncUrlPath]);

  // Replay any pre-hydration Cmd/Ctrl+K, Home rail section click, or unhydrated button click captured while chunks streamed
  useEffect(() => {
    const win = window as Window & {
      __odEarlyQueue?: {
        cmdK?: boolean;
        section?: string | null;
        btn?: HTMLButtonElement | null;
      };
      __odDisposeEarlyQueue?: () => void;
    };
    const queued = win.__odEarlyQueue;
    win.__odDisposeEarlyQueue?.();
    win.__odEarlyQueue = undefined;
    if (!queued) return;
    if (
      queued.section === 'home' ||
      queued.section === 'projects' ||
      queued.section === 'design-systems' ||
      queued.section === 'resources' ||
      queued.section === 'trash'
    ) {
      homeSectionRef.current = queued.section;
      setHomeSection(queued.section);
      syncUrlPath(getHomeSectionPath(queued.section));
    } else if (queued.btn && queued.btn.isConnected && !queued.btn.disabled) {
      const btnToReplay = queued.btn;
      queueMicrotask(() => {
        if (btnToReplay.isConnected && !btnToReplay.disabled) {
          btnToReplay.click();
        }
      });
    }
    if (queued.cmdK && !(authRequired && !user)) {
      setCmdOpen(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Global Cmd/Ctrl+K Command Palette shortcut (disabled while locked behind AuthModal)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (authRequired && !user) return;
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [authRequired, user]);

  const activeDsSlug = activeProject?.productGraph.designSystemSlug;
  const activeDsSlugRef = useRef<string | undefined>(activeDsSlug);
  activeDsSlugRef.current = activeDsSlug;
  const bundleFetchSeqRef = useRef(0);
  const inFlightActiveBundleSlugRef = useRef<string>('');

  const normalizedActiveDsSlug = (activeDsSlug || '').trim();
  const bundleMatchesActiveSlug = Boolean(
    normalizedActiveDsSlug && designBundle.slug === normalizedActiveDsSlug
  );
  const hasCachedSlugTokens = Boolean(
    normalizedActiveDsSlug &&
      Object.prototype.hasOwnProperty.call(tokensBySlug, normalizedActiveDsSlug)
  );
  const legacyProjectBundleMatches = Boolean(
    activeProject &&
      designBundle.projectId === activeProject.id &&
      (!designBundle.slug || designBundle.slug === normalizedActiveDsSlug)
  );
  const activeProjectTokensCss = bundleMatchesActiveSlug
    ? designBundle.tokensCss
    : hasCachedSlugTokens
      ? tokensBySlug[normalizedActiveDsSlug] || ''
      : legacyProjectBundleMatches
        ? designBundle.tokensCss
        : '';
  const activeProjectDesignMd = bundleMatchesActiveSlug ? designBundle.designMd : '';
  const activeTokensPending =
    fontCacheHydrating ||
    Boolean(
      normalizedActiveDsSlug &&
        !bundleMatchesActiveSlug &&
        !hasCachedSlugTokens &&
        !failedDesignBundleSlugs[normalizedActiveDsSlug] &&
        !(legacyProjectBundleMatches && designBundle.tokensCss)
    );
  const versionPreviewTokensCss = useMemo(
    () => [activeProjectTokensCss, brandFontCss].filter(Boolean).join('\n'),
    [activeProjectTokensCss, brandFontCss]
  );

  const fetchDesignSystemBundle = useCallback(
    async (rawSlug: string, opts?: { forceActive?: boolean }) => {
      const slug = rawSlug.trim();
      if (!slug) return;
      const isTargetedActive = Boolean(
        opts?.forceActive || (activeDsSlugRef.current || '').trim() === slug
      );
      if (isTargetedActive) {
        inFlightActiveBundleSlugRef.current = slug;
      }
      const seq = isTargetedActive ? ++bundleFetchSeqRef.current : 0;
      try {
        const res = await fetch(`/api/assets?designSystem=${encodeURIComponent(slug)}&lite=1`, {
          cache: 'no-store',
        });
        if (!res.ok) {
          setFailedDesignBundleSlugs((prev) =>
            prev[slug] ? prev : { ...prev, [slug]: true }
          );
          return;
        }
        const json = (await res.json()) as {
          designSystem?: { designMd: string; tokensCss: string };
        };
        if (json.designSystem) {
          if (
            (opts?.forceActive || (activeDsSlugRef.current || '').trim() === slug) &&
            (!isTargetedActive || seq === bundleFetchSeqRef.current)
          ) {
            setDesignBundle({
              slug,
              projectId: activeProjectIdRef.current,
              designMd: json.designSystem.designMd,
              tokensCss: json.designSystem.tokensCss,
            });
          }
          const nextCss = json.designSystem.tokensCss;
          setTokensBySlug((prev) =>
            Object.prototype.hasOwnProperty.call(prev, slug) && prev[slug] === nextCss
              ? prev
              : { ...prev, [slug]: nextCss }
          );
        } else {
          setFailedDesignBundleSlugs((prev) =>
            prev[slug] ? prev : { ...prev, [slug]: true }
          );
        }
      } catch {
        setFailedDesignBundleSlugs((prev) =>
          prev[slug] ? prev : { ...prev, [slug]: true }
        );
      } finally {
        if (isTargetedActive && inFlightActiveBundleSlugRef.current === slug) {
          inFlightActiveBundleSlugRef.current = '';
        }
      }
    },
    []
  );

  const preloadedDesignBundleSlugRef = useRef<string | undefined>(
    initialBootstrap?.designBundle ? bootstrappedProject?.productGraph.designSystemSlug : undefined
  );

  useEffect(() => {
    if (!activeDsSlug) return;
    if (preloadedDesignBundleSlugRef.current === activeDsSlug) {
      preloadedDesignBundleSlugRef.current = undefined;
      return;
    }
    if (inFlightActiveBundleSlugRef.current === activeDsSlug.trim()) {
      return;
    }
    void fetchDesignSystemBundle(activeDsSlug);
  }, [activeDsSlug, fetchDesignSystemBundle]);

  // Smooth 120fps horizontal split-pane resize drag supporting mouse, touch & Apple Pencil
  // (synchronous listener attach + direct DOM width in rAF; zero React re-renders mid-drag)
  const startSplitResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      splitDragCleanupRef.current?.();
      resizingRef.current = true;
      const activePointerId = e.pointerId;
      const measuredWidth = Math.round(
        chatPaneContainerRef.current?.getBoundingClientRect().width || chatWidth
      );
      splitDragWidthRef.current = measuredWidth;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      setResizingSplit(true);

      const applySplitWidth = () => {
        splitDragRafRef.current = 0;
        const pane = chatPaneContainerRef.current;
        if (pane) {
          pane.style.width = `${splitDragWidthRef.current}px`;
        }
      };

      const cleanupListeners = () => {
        if (splitDragRafRef.current) {
          window.cancelAnimationFrame(splitDragRafRef.current);
          splitDragRafRef.current = 0;
        }
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finishResize);
        window.removeEventListener('pointercancel', finishResize);
        window.removeEventListener('blur', finishResize);
        splitDragCleanupRef.current = null;
      };

      const finishResize = (endEv?: PointerEvent | FocusEvent) => {
        if (
          endEv &&
          'pointerId' in endEv &&
          typeof endEv.pointerId === 'number' &&
          endEv.pointerId !== activePointerId
        ) {
          return;
        }
        if (!resizingRef.current) return;
        resizingRef.current = false;
        cleanupListeners();
        const finalWidth = splitDragWidthRef.current;
        if (chatPaneContainerRef.current) {
          chatPaneContainerRef.current.style.width = `${finalWidth}px`;
        }
        setChatWidth(finalWidth);
        setResizingSplit(false);
      };

      const onMove = (moveEv: PointerEvent) => {
        if (!resizingRef.current || moveEv.pointerId !== activePointerId) return;
        if (moveEv.pointerType === 'mouse' && (moveEv.buttons & 1) === 0) {
          finishResize(moveEv);
          return;
        }
        const vw = window.innerWidth || 1280;
        const minW = vw >= 1024 ? 290 : 260;
        const maxW = Math.max(minW, Math.min(580, Math.floor(vw * 0.46)));
        const clamped = Math.round(Math.max(minW, Math.min(maxW, moveEv.clientX)));
        if (clamped === splitDragWidthRef.current) return;
        splitDragWidthRef.current = clamped;
        if (!splitDragRafRef.current) {
          splitDragRafRef.current = window.requestAnimationFrame(applySplitWidth);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finishResize);
      window.addEventListener('pointercancel', finishResize);
      window.addEventListener('blur', finishResize);
      splitDragCleanupRef.current = cleanupListeners;
    },
    [chatWidth]
  );

  useEffect(() => {
    if (!isMobileViewport || !resizingRef.current) return;
    resizingRef.current = false;
    splitDragCleanupRef.current?.();
    setResizingSplit(false);
  }, [isMobileViewport]);

  useEffect(() => {
    return () => {
      resizingRef.current = false;
      splitDragCleanupRef.current?.();
    };
  }, []);

  const ensureProjectVersionsHydrated = useCallback(
    async (projectId: string) => {
      if (hydratingVersionProjectIdsRef.current.has(projectId)) {
        return;
      }
      const current = projectsRef.current.find((p) => p.id === projectId);
      if (current && !hasOmittedVersionContent(current)) {
        hydratedVersionProjectIdsRef.current.add(projectId);
        return;
      }
      // If local state still contains omitted historical versions (e.g. newly pushed by a teammate
      // over WS `project_sync` or `?lite=1` reconnect), force re-hydration instead of skipping!
      hydratedVersionProjectIdsRef.current.delete(projectId);
      const epochAtStart = workspaceLoadEpochRef.current;
      hydratingVersionProjectIdsRef.current.add(projectId);
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
          cache: 'no-store',
        });
        if (!res.ok || workspaceLoadEpochRef.current !== epochAtStart) return;
        const json = (await res.json()) as { project?: ProjectRecord };
        if (!json.project || workspaceLoadEpochRef.current !== epochAtStart) return;
        const contentById = new Map<string, string>();
        for (const v of json.project.versions || []) {
          if (!v.contentOmitted && typeof v.content === 'string') {
            contentById.set(v.id, v.content);
          }
        }
        let stillHasOmitted = false;
        updateProjectsState((prev) => {
          let changed = false;
          const next = prev.map((p) => {
            if (p.id !== projectId) return p;
            let projectChanged = false;
            const nextVersions = p.versions.map((v) => {
              if (v.contentOmitted || v.content === '') {
                const hydratedContent = contentById.get(v.id);
                if (hydratedContent !== undefined) {
                  projectChanged = true;
                  const { contentOmitted: _omitted, contentBytes: _bytes, ...rest } = v;
                  return { ...rest, content: hydratedContent };
                }
                if (v.contentOmitted) stillHasOmitted = true;
              }
              return v;
            });
            if (!projectChanged) return p;
            changed = true;
            return { ...p, versions: nextVersions };
          });
          return changed ? next : prev;
        });
        if (!stillHasOmitted) {
          hydratedVersionProjectIdsRef.current.add(projectId);
        }
      } catch {
        // ignore transient network failures; Version modal open retries full refresh
      } finally {
        hydratingVersionProjectIdsRef.current.delete(projectId);
      }
    },
    [updateProjectsState]
  );
  ensureProjectVersionsHydratedRef.current = ensureProjectVersionsHydrated;

  const hydrateSummaryProject = useCallback(
    async (projectId: string): Promise<ProjectRecord | null> => {
      if (!projectId) return null;
      const current = projectsRef.current.find((p) => p.id === projectId);
      if (current && !current.listSummaryOnly) {
        return current;
      }
      const inFlight = hydratingSummaryPromisesRef.current.get(projectId);
      if (inFlight) {
        return inFlight;
      }
      const loadEpoch = workspaceLoadEpochRef.current;
      const seqAtStart = projectMutationSeqRef.current.get(projectId) || 0;
      const initialName = current?.name;
      const initialStage = current?.activeStage;
      const initialScreen = current?.activeScreenFilePath;
      let task: Promise<ProjectRecord | null> | undefined;
      task = (async (): Promise<ProjectRecord | null> => {
        try {
          const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}?lite=1`, {
            cache: 'no-store',
          });
          if (res.status === 401) {
            handleUnauthorized();
            return null;
          }
          const latestBeforeApply = projectsRef.current.find((p) => p.id === projectId) || current;
          if (!res.ok) return latestBeforeApply || null;
          const json = (await res.json().catch(() => null)) as { project?: ProjectRecord } | null;
          if (!json?.project || loadEpoch !== workspaceLoadEpochRef.current) {
            return latestBeforeApply || null;
          }
          const hydrated = normalizeProjectScreens(normalizeProjectWireframeCompat(json.project));
          if (!locallyMutatedProjectIdsRef.current.has(projectId)) {
            lastPersistedSketchByProjectRef.current.set(projectId, hydrated.sketchSceneJson || '');
          }
          const mutatedDuringFetch =
            (projectMutationSeqRef.current.get(projectId) || 0) !== seqAtStart;
          let resolvedRecord: ProjectRecord = { ...hydrated, listSummaryOnly: false };
          const pendingProjQ =
            pendingUrlProjectQueryRef.current?.projectId === projectId
              ? pendingUrlProjectQueryRef.current.query
              : undefined;
          if (pendingProjQ) {
            pendingUrlProjectQueryRef.current = null;
          }
          const pendingStageForHydrate = resolveProjectRouteQueryStage(pendingProjQ, hydrated);
          if (pendingStageForHydrate && pendingStageForHydrate !== hydrated.activeStage) {
            markProjectUrlNavOverride(projectId, { stage: true });
          }
          updateProjectsState((prev) =>
            prev.map((p) => {
              if (p.id !== projectId) return p;
              const pendingStage = pendingStageForHydrate;
              const pendingScreen =
                pendingProjQ?.screen && pendingProjQ.screen in (hydrated.files || {})
                  ? pendingProjQ.screen
                  : undefined;
              const nameChanged = mutatedDuringFetch || (initialName !== undefined && p.name !== initialName);
              const stageChanged =
                Boolean(pendingStage) ||
                mutatedDuringFetch ||
                (initialStage !== undefined && p.activeStage !== initialStage);
              const screenChanged = Boolean(
                pendingScreen ||
                  (p.activeScreenFilePath &&
                    (mutatedDuringFetch ||
                      (initialScreen !== undefined && p.activeScreenFilePath !== initialScreen)) &&
                    p.activeScreenFilePath in (hydrated.files || {}))
              );
              const baseHydrated: ProjectRecord =
                nameChanged || stageChanged || screenChanged
                  ? {
                      ...hydrated,
                      ...(nameChanged ? { name: p.name } : {}),
                      ...(stageChanged ? { activeStage: pendingStage || p.activeStage } : {}),
                      ...(screenChanged
                        ? { activeScreenFilePath: pendingScreen || p.activeScreenFilePath }
                        : {}),
                      listSummaryOnly: false,
                    }
                  : { ...hydrated, listSummaryOnly: false };
              const mergedMessages = preserveEphemeralErrorTurnsOnHydrate(
                baseHydrated.messages,
                p.messages
              );
              const mergedCandidate: ProjectRecord =
                mergedMessages === baseHydrated.messages
                  ? baseHydrated
                  : { ...baseHydrated, messages: mergedMessages };
              const nextProj = preserveHydratedVersionContents(p, mergedCandidate);
              resolvedRecord = nextProj;
              return nextProj;
            })
          );
          return resolvedRecord;
        } catch {
          return projectsRef.current.find((p) => p.id === projectId) || current || null;
        } finally {
          if (hydratingSummaryPromisesRef.current.get(projectId) === task) {
            hydratingSummaryPromisesRef.current.delete(projectId);
          }
        }
      })();
      hydratingSummaryPromisesRef.current.set(projectId, task);
      return task;
    },
    [handleUnauthorized, markProjectUrlNavOverride, updateProjectsState]
  );
  hydrateSummaryProjectRef.current = hydrateSummaryProject;

  const openProjectTab = useCallback(
    (projectId: string) => {
      if (activeProjectIdRef.current && activeProjectIdRef.current !== projectId) {
        flushSyncLocalDrafts();
      }
      deferredPopStateTargetRef.current = null;
      pendingUrlDsRef.current = null;
      pendingUrlPanelRef.current = null;
      pendingUrlHomeModalRef.current = null;
      previewDsStateRef.current = null;
      modelModalOpenRef.current = false;
      if (!(authRequired && !userRef.current)) {
        authModalOpenRef.current = false;
        setAuthModalOpen(false);
      }
      createDsOpenRef.current = false;
      extractUrlDsOpenRef.current = false;
      importDsOpenRef.current = false;
      subscriptionsModalOpenRef.current = false;
      brandAssetsModalOpenRef.current = false;
      shareModalOpenRef.current = false;
      critiqueOpenRef.current = false;
      versionsOpenRef.current = false;
      setModelModalOpen(false);
      setPreviewDsState(null);
      setCreateDsOpen(false);
      setExtractUrlDsOpen(false);
      setImportDsOpen(false);
      setSubscriptionsModalOpen(false);
      setBrandAssetsModalState((prev) => (prev.open ? { open: false } : prev));
      const savedSnap = workspaceViewByProjectRef.current.get(projectId) || {};
      const savedViewState = prototypeViewStateByProjectRef.current.get(projectId) ?? 'populated';
      workspaceViewRef.current = savedSnap;
      prototypeViewStateRef.current = savedViewState;
      prevActiveProjectIdForViewStateRef.current = projectId;
      setPrototypeViewState(savedViewState);
      const nextWsQuery: ProjectRouteQuery = {
        ...buildProjectQueryFromWorkspaceSnapshot(savedSnap),
        ...(savedViewState !== 'populated' ? { state: savedViewState } : {}),
      };
      setWorkspaceSyncQuery(nextWsQuery);
      setWorkspaceQuerySyncRev((r) => r + 1);
      setOpenProjectIds((prev) => (prev.includes(projectId) ? prev : [...prev, projectId]));
      activeProjectIdRef.current = projectId;
      activeViewRef.current = 'project';
      setActiveProjectId(projectId);
      setActiveView('project');
      setQuotedContext(null);
      setShareModalOpen(false);
      setCritiqueOpen(false);
      setVersionsOpen(false);
      syncUrlPath(buildCurrentBrowserUrlFromRefs());
      const existing = projectsRef.current.find((p) => p.id === projectId);
      if (!existing || existing.listSummaryOnly) {
        void hydrateSummaryProject(projectId);
      }
    },
    [authRequired, buildCurrentBrowserUrlFromRefs, flushSyncLocalDrafts, hydrateSummaryProject, syncUrlPath]
  );

  useEffect(() => {
    if (activeView !== 'project' || !activeProjectId) return;
    const active = projects.find((p) => p.id === activeProjectId);
    if (active?.listSummaryOnly) {
      void hydrateSummaryProject(activeProjectId);
    }
  }, [activeView, activeProjectId, projects, hydrateSummaryProject]);

  const goHomeView = useCallback(
    (sec: HomeSection = 'home') => {
      flushSyncLocalDrafts();
      deferredPopStateTargetRef.current = null;
      pendingUrlDsRef.current = null;
      pendingUrlPanelRef.current = null;
      pendingUrlHomeModalRef.current = null;
      previewDsStateRef.current = null;
      modelModalOpenRef.current = false;
      if (!(authRequired && !userRef.current)) {
        authModalOpenRef.current = false;
        setAuthModalOpen(false);
      }
      createDsOpenRef.current = false;
      extractUrlDsOpenRef.current = false;
      importDsOpenRef.current = false;
      subscriptionsModalOpenRef.current = false;
      brandAssetsModalOpenRef.current = false;
      shareModalOpenRef.current = false;
      critiqueOpenRef.current = false;
      versionsOpenRef.current = false;
      homeSectionRef.current = sec;
      activeViewRef.current = 'home';
      setHomeSection(sec);
      setActiveView('home');
      setHomeSyncQuery(
        buildHomeQueryFromSyncState(sec, {
          projectSearch: homeProjectSearchRef.current,
          projectSort: homeProjectSortRef.current,
          filters: homeFiltersRef.current,
        })
      );
      setQuotedContext(null);
      setModelModalOpen(false);
      setShareModalOpen(false);
      setCritiqueOpen(false);
      setVersionsOpen(false);
      setPreviewDsState(null);
      setCreateDsOpen(false);
      setExtractUrlDsOpen(false);
      setImportDsOpen(false);
      setSubscriptionsModalOpen(false);
      setBrandAssetsModalState((prev) => (prev.open ? { open: false } : prev));
      syncUrlPath(
        buildHomeSectionUrl(sec, {
          projectSearch: homeProjectSearchRef.current,
          projectSort: homeProjectSortRef.current,
          filters: homeFiltersRef.current,
        })
      );
    },
    [authRequired, flushSyncLocalDrafts, syncUrlPath]
  );

  const handleToggleRail = useCallback(() => setRailOpen((v) => !v), []);
  const handleOpenNewProject = useCallback(() => goHomeView('home'), [goHomeView]);
  const handleOpenCommandPalette = useCallback(() => setCmdOpen(true), []);
  const handleOpenModelSettings = useCallback(() => setModelModalOpen(true), []);
  const handleOpenAuthModal = useCallback(() => setAuthModalOpen(true), []);
  const handleOpenAuth = useCallback(() => handleUnauthorized(), [handleUnauthorized]);

  // Effective RBAC permissions derived from server-authenticated user role & workspace ownership
  const effectiveRole = user?.role || 'owner';
  const roleCtx = useMemo(
    () => ({ isWorkspaceOwner: user?.isWorkspaceOwner }),
    [user?.isWorkspaceOwner]
  );
  const canWriteProject = hasWorkspacePermission(effectiveRole, 'project:write', roleCtx);
  const canDeleteProject = hasWorkspacePermission(effectiveRole, 'project:delete', roleCtx);
  const canShareProject = hasWorkspacePermission(effectiveRole, 'project:share', roleCtx);
  const canManageComments = hasWorkspacePermission(effectiveRole, 'comment:manage', roleCtx);
  const canWriteDesignSystem = hasWorkspacePermission(effectiveRole, 'design_system:write', roleCtx);
  const canManageVault = hasWorkspacePermission(effectiveRole, 'vault:manage', roleCtx);

  const promptMissingModelConfig = useCallback(
    (actionSuffix?: string, overrideMessage?: string) => {
      if (canManageVault) {
        setModelModalOpen(true);
        if (overrideMessage) {
          notify(overrideMessage);
        } else if (localeRef.current === 'en') {
          notify(
            actionSuffix
              ? `Configure a model or enable Local CLI before ${translateUiText(actionSuffix, 'en').toLowerCase()}`
              : 'Configure a model or enable Local CLI first'
          );
        } else {
          notify(
            actionSuffix
              ? `请先配置模型或启用本地 CLI 后再${actionSuffix}`
              : '请先配置模型或启用本地 CLI'
          );
        }
      } else {
        notify('当前工作区尚未配置模型，请联系空间所有者或管理员配置');
      }
    },
    [canManageVault, notify]
  );

  useEffect(() => {
    if (!canWriteDesignSystem) {
      if (createDsOpen) setCreateDsOpen(false);
      if (extractUrlDsOpen) setExtractUrlDsOpen(false);
      if (importDsOpen) setImportDsOpen(false);
    }
  }, [canWriteDesignSystem, createDsOpen, extractUrlDsOpen, importDsOpen]);

  const optimisticVersionActor = useMemo<VersionActorInfo | undefined>(() => {
    if (authMode !== 'accounts' || !user || user.isGuest) return undefined;
    const resolvedRole: WorkspaceRole = isEffectiveWorkspaceOwner(user.role, {
      isWorkspaceOwner: user.isWorkspaceOwner,
    })
      ? 'owner'
      : user.role;
    const fallbackMemberLabel = isEn ? 'Member' : '成员';
    return {
      userId: user.id,
      userName:
        (user.name || user.email || fallbackMemberLabel).trim().slice(0, 80) ||
        fallbackMemberLabel,
      role: resolvedRole,
    };
  }, [authMode, user, isEn]);
  const optimisticVersionActorFields = useMemo(
    () =>
      optimisticVersionActor
        ? {
            ...(optimisticVersionActor.userId
              ? { createdByUserId: optimisticVersionActor.userId }
              : {}),
            ...(optimisticVersionActor.userName
              ? { createdByName: optimisticVersionActor.userName }
              : {}),
            ...(optimisticVersionActor.role
              ? { createdByRole: optimisticVersionActor.role }
              : {}),
          }
        : {},
    [optimisticVersionActor]
  );
  const optimisticVersionActorRef = useRef<VersionActorInfo | undefined>(optimisticVersionActor);
  optimisticVersionActorRef.current = optimisticVersionActor;
  const optimisticVersionActorFieldsRef = useRef(optimisticVersionActorFields);
  optimisticVersionActorFieldsRef.current = optimisticVersionActorFields;

  const handleWorkspaceSync = useCallback(
    (payload: WorkspaceStateSyncPayload) => {
      if (payload.workspaceSwitched) {
        workspaceLoadEpochRef.current += 1;
        homeSummaryRefreshSeqRef.current += 1;
        hydratingSummaryPromisesRef.current.clear();
        locallyMutatedProjectIdsRef.current.clear();
        locallyAddedAtSeqByProjectRef.current.clear();
        locallyDeletedAtSeqByProjectRef.current.clear();
        projectMutationSeqRef.current.clear();
        abortControllerRef.current?.abort();
        shuffleAttachAbortRef.current?.abort();
        setShufflingTension(null);
        streamingTextStoreRef.current?.reset();
        setStreaming(EMPTY_STREAMING);
        resetTokenFetchState();
        setTokensBySlug({});
        setFailedDesignBundleSlugs({});
        setDesignBundle({ slug: '', projectId: null, designMd: '', tokensCss: '' });
        setHeroSelectedDs((prev) => (prev.startsWith('custom-') ? 'claude' : prev));
        setHeroDsLocked(false);
        setHomeProjectSort('updated-desc');
        setHomeProjectSearch('');
        homeFiltersRef.current = {
          statusFilter: 'all',
          folderFilter: 'all',
          tagFilter: 'all',
          dsSearch: '',
          dsCategory: 'all',
          dsPolarityFilter: 'all',
          dsSourceFilter: 'all',
          resSearch: '',
          resCategory: 'all',
        };
        setHomeSyncQuery(undefined);
        workspaceViewRef.current = {};
        workspaceViewByProjectRef.current.clear();
        prototypeViewStateByProjectRef.current.clear();
        projectUrlNavOverridesRef.current.clear();
        setWorkspaceSyncQuery(undefined);
        setCatalog((prev) =>
          prev
            ? {
                ...prev,
                designSystems: prev.designSystems.filter((d) => !d.isCustom),
              }
            : null
        );
        updateProjectsState(() => []);
        setWorkspaceMembers([]);
        setFocusCommentId(null);
        setOpenProjectIds([]);
        setActiveProjectId(null);
        setActiveView('home');
        setQueuedItems([]);
        setQuotedContext(null);
        setModelModalOpen(false);
        setShareModalOpen(false);
        setCritiqueOpen(false);
        setVersionsOpen(false);
        setPreviewDsState(null);
        setCreateDsOpen(false);
        setExtractUrlDsOpen(false);
        setImportDsOpen(false);
        setSubscriptionsModalOpen(false);
        subscriptionsFetchSeqRef.current += 1;
        setDsSubscriptions([]);
        setDsSubscriptionsHydrated(false);
        setSyncingSubscriptions(false);
        inflightResourcesSeqRef.current += 1;
        inflightResourcesFetchRef.current = null;
        workspaceResourcesRef.current = [];
        setBrandAssets([]);
        setWorkspaceResources([]);
        setBrandKits([]);
        setResourceFeeds([]);
        setResourceSubscriptions([]);
        setHeroSelectedBrandKitId(null);
        syncUrlPath(getHomeSectionPath(homeSectionRef.current), true);
      }
      if (payload.user) {
        setUser(payload.user);
      }
      if (Array.isArray(payload.workspaces)) {
        setWorkspaces(payload.workspaces);
      }
      if (payload.vault) {
        setVaultStatus(payload.vault);
        setByok(buildByokFromVault(payload.vault));
      }
      if (payload.usage !== undefined) {
        setUsage(payload.usage ?? null);
      }
      if (payload.notice) {
        notify(payload.notice);
      }
      if (payload.workspaceSwitched) {
        void loadWorkspaceData();
      } else {
        setMembersRefreshSeq((s) => s + 1);
      }
    },
    [loadWorkspaceData, notify, resetTokenFetchState, syncUrlPath, updateProjectsState]
  );

  // Keep workspace member directory in sync for `@成员` comment mention autocomplete in accounts mode
  useEffect(() => {
    const wsId = user?.workspaceId;
    if (
      authMode !== 'accounts' ||
      !user ||
      user.isGuest ||
      !wsId
    ) {
      setWorkspaceMembers([]);
      return;
    }
    let cancelled = false;
    fetch(`/api/workspaces/${encodeURIComponent(wsId)}/members`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { members?: WorkspaceMemberInfo[] } | null) => {
        if (!cancelled && Array.isArray(json?.members)) {
          setWorkspaceMembers(json.members);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [authMode, user?.id, user?.workspaceId, user?.isGuest, user?.authSource, membersRefreshSeq]);

  const handleQuickSwitchWorkspace = useCallback(
    async (targetWorkspaceId: string) => {
      try {
        const res = await fetch(`/api/workspaces/${encodeURIComponent(targetWorkspaceId)}/switch`, {
          method: 'POST',
        });
        if (res.status === 401) {
          pendingNotificationNavRef.current = null;
          handleUnauthorized();
          return;
        }
        const json = (await res.json().catch(() => ({}))) as WorkspaceStateSyncPayload & {
          error?: string;
        };
        if (!res.ok) {
          pendingNotificationNavRef.current = null;
          notify(json.error || '切换空间失败');
          return;
        }
        handleWorkspaceSync({
          ...json,
          workspaceSwitched: true,
          notice: json.user ? `已切换至空间「${json.user.workspaceName}」` : '已切换空间',
        });
      } catch {
        pendingNotificationNavRef.current = null;
        notify('网络异常，切换空间失败');
      }
    },
    [handleUnauthorized, handleWorkspaceSync, notify]
  );

  const closeProjectTab = useCallback(
    (projectId: string) => {
      if (activeProjectIdRef.current === projectId) {
        flushSyncLocalDrafts();
      }
      workspaceViewByProjectRef.current.delete(projectId);
      prototypeViewStateByProjectRef.current.delete(projectId);
      projectUrlNavOverridesRef.current.delete(projectId);
      setQuotedContext(null);
      setOpenProjectIds((prev) => {
        const next = prev.filter((id) => id !== projectId);
        if (activeProjectIdRef.current === projectId) {
          if (next.length > 0) {
            const fallbackId = next[next.length - 1];
            const savedSnap = workspaceViewByProjectRef.current.get(fallbackId) || {};
            const savedViewState =
              prototypeViewStateByProjectRef.current.get(fallbackId) ?? 'populated';
            workspaceViewRef.current = savedSnap;
            prototypeViewStateRef.current = savedViewState;
            prevActiveProjectIdForViewStateRef.current = fallbackId;
            setPrototypeViewState(savedViewState);
            setWorkspaceSyncQuery({
              ...buildProjectQueryFromWorkspaceSnapshot(savedSnap),
              ...(savedViewState !== 'populated' ? { state: savedViewState } : {}),
            });
            setWorkspaceQuerySyncRev((r) => r + 1);
            activeProjectIdRef.current = fallbackId;
            setActiveProjectId(fallbackId);
            syncUrlPath(buildCurrentBrowserUrlFromRefs());
          } else {
            workspaceViewRef.current = {};
            setWorkspaceSyncQuery(undefined);
            activeProjectIdRef.current = null;
            activeViewRef.current = 'home';
            setActiveProjectId(null);
            setActiveView('home');
            setHomeSyncQuery(
              buildHomeQueryFromSyncState(homeSectionRef.current, {
                projectSearch: homeProjectSearchRef.current,
                projectSort: homeProjectSortRef.current,
                filters: homeFiltersRef.current,
              })
            );
            syncUrlPath(
              buildHomeSectionUrl(homeSectionRef.current, {
                projectSearch: homeProjectSearchRef.current,
                projectSort: homeProjectSortRef.current,
                filters: homeFiltersRef.current,
              })
            );
          }
        }
        return next;
      });
    },
    [buildCurrentBrowserUrlFromRefs, flushSyncLocalDrafts, syncUrlPath]
  );

  const handleRegisterSketchFlush = useCallback((fn: (() => Promise<void>) | null) => {
    sketchFlushRef.current = fn;
  }, []);
  const handleRegisterTweaksFlush = useCallback((fn: (() => void) | null) => {
    tweaksFlushRef.current = fn;
  }, []);
  const handleRegisterManualEditFlush = useCallback((fn: (() => void) | null) => {
    manualEditFlushRef.current = fn;
  }, []);
  const handleRegisterCodeLeaveGuard = useCallback(
    (
      guard: {
        hasUnsavedEdits: () => boolean;
        promptLeave: (onConfirm: () => void) => void;
      } | null
    ) => {
      codeLeaveGuardRef.current = guard;
    },
    []
  );
  const handleRegisterDsCloseGuard = useCallback(
    (guard: { isDirty: () => boolean; promptClose: () => void } | null) => {
      dsCloseGuardRef.current = guard;
    },
    []
  );
  const flushPendingLocalChanges = useCallback(async () => {
    flushSyncLocalDrafts();
    try {
      await sketchFlushRef.current?.();
    } catch {
      // ignore sketch flush errors before stream start
    }
    try {
      await persistChainRef.current;
    } catch {
      // ignore prior persist errors
    }
  }, []);

  const sendProjectPatch = useCallback(
    (
      projectId: string,
      patch: ProjectPatchPayload,
      opts?: {
        keepalive?: boolean;
        silent?: boolean;
        expectedSeq?: number;
        prevSnapshot?: ProjectRecord;
      }
    ): Promise<{ ok: boolean; project?: ProjectRecord }> => {
      if (Object.keys(patch).length === 0) {
        return Promise.resolve({ ok: true });
      }
      const wantKeepalive = Boolean(opts?.keepalive || pageUnloadingRef.current);
      let effectivePatch: ProjectPatchPayload = patch;
      let bodyStr = JSON.stringify(effectivePatch);
      // On pagehide/unmount keepalive saves for large Excalidraw sketches (100+ elements easily
      // exceed Chrome's hard 64 KiB keepalive limit), emit a field-level CRDT element delta against
      // the last server-persisted sketch so drags/edits survive tab close under 60 KiB UTF-8.
      if (
        wantKeepalive &&
        typeof patch.sketchSceneJson === 'string' &&
        !patch.replaceSketchScene &&
        !patch.backupServerBeforeOverwrite &&
        utf8ByteLength(bodyStr) >= 58_000
      ) {
        const baseSketch = lastPersistedSketchByProjectRef.current.get(projectId);
        const compactDelta = buildCompactSketchKeepaliveDelta(baseSketch, patch.sketchSceneJson);
        if (compactDelta) {
          const { sketchSceneJson: _fullSketch, ...restPatch } = patch;
          const deltaPatch: ProjectPatchPayload = {
            ...restPatch,
            sketchElementPatches: compactDelta.elements,
            ...(compactDelta.appStateVisual
              ? { sketchAppStateVisual: compactDelta.appStateVisual }
              : {}),
          };
          const deltaBodyStr = JSON.stringify(deltaPatch);
          if (utf8ByteLength(deltaBodyStr) < 60_000) {
            effectivePatch = deltaPatch;
            bodyStr = deltaBodyStr;
          }
        }
      }
      const clientPatchSeq = ++patchDispatchSeqRef.current;
      effectivePatch = {
        ...effectivePatch,
        clientPatchSeq,
      };
      bodyStr = JSON.stringify(effectivePatch);
      const useKeepalive = Boolean(wantKeepalive && utf8ByteLength(bodyStr) < 60_000);
      const isSilent = Boolean(opts?.silent);
      const shouldSyncServerProject = Boolean(
        effectivePatch.versions !== undefined ||
          effectivePatch.deletedVersionIds !== undefined ||
          effectivePatch.versionMetadataPatches !== undefined ||
          effectivePatch.activeVersionByKey !== undefined ||
          effectivePatch.changedActiveVersionKeys !== undefined ||
          effectivePatch.clearedProjectKeys !== undefined ||
          effectivePatch.files !== undefined ||
          effectivePatch.backupServerBeforeOverwrite === true
      );
      const isHydratedLocally = hydratedVersionProjectIdsRef.current.has(projectId);
      const putUrl = shouldSyncServerProject
        ? isHydratedLocally
          ? `/api/projects/${encodeURIComponent(projectId)}`
          : `/api/projects/${encodeURIComponent(projectId)}?lite=1`
        : isHydratedLocally
          ? `/api/projects/${encodeURIComponent(projectId)}?compact=1`
          : `/api/projects/${encodeURIComponent(projectId)}?compact=1&lite=1`;
      const patchChangedStage = 'activeStage' in effectivePatch;
      const patchChangedScreen = 'activeScreenFilePath' in effectivePatch;
      const workspaceEpochAtSend = workspaceLoadEpochRef.current;

      const patchReplacesSketch = Boolean(
        effectivePatch.replaceSketchScene === true ||
          (effectivePatch.backupServerBeforeOverwrite === true &&
            typeof effectivePatch.sketchSceneJson === 'string')
      );
      const applyServerProjectPreservingLocalNav = (
        serverProj: ProjectRecord,
        applyOpts?: { forceReplaceSketch?: boolean }
      ) => {
        if (workspaceLoadEpochRef.current !== workspaceEpochAtSend) return;
        lastPersistedSketchByProjectRef.current.set(projectId, serverProj.sketchSceneJson || '');
        updateProjectsState((prev) =>
          prev.map((p) => {
            if (p.id !== projectId) return p;
            const mergedVersionsProj = preserveHydratedVersionContents(p, serverProj);
            const keepStage = patchChangedStage ? mergedVersionsProj.activeStage : p.activeStage;
            const keepScreen = patchChangedScreen
              ? mergedVersionsProj.activeScreenFilePath
              : p.activeScreenFilePath && p.activeScreenFilePath in (mergedVersionsProj.files || {})
                ? p.activeScreenFilePath
                : mergedVersionsProj.activeScreenFilePath;
            const nextSketchJson =
              patchReplacesSketch || applyOpts?.forceReplaceSketch
                ? mergedVersionsProj.sketchSceneJson
                : mergeSketchSceneJsonCrdt(p.sketchSceneJson, mergedVersionsProj.sketchSceneJson);
            return {
              ...mergedVersionsProj,
              sketchSceneJson: nextSketchJson,
              activeStage: keepStage,
              activeScreenFilePath: keepScreen,
            };
          })
        );
      };

      const rollbackToPrevIfUnchanged = () => {
        if (
          opts?.prevSnapshot &&
          workspaceLoadEpochRef.current === workspaceEpochAtSend &&
          !abortControllerRef.current &&
          (opts.expectedSeq === undefined ||
            projectMutationSeqRef.current.get(projectId) === opts.expectedSeq)
        ) {
          const rollbackSnap = opts.prevSnapshot;
          updateProjectsState((prev) =>
            prev.map((p) => (p.id === projectId ? rollbackSnap : p))
          );
        }
      };

      if (useKeepalive && pageUnloadingRef.current && pendingUnloadReplayPatchesRef.current.size === 0) {
        // Dispatch keepalive fetch synchronously inside beforeunload/pagehide when no prior patches
        // are pending; otherwise queue into pendingUnloadReplayPatchesRef so markUnloading coalesces
        // all pending patches for this project into a single ordered keepalive request.
        const keepaliveTask = fetch(putUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr,
          keepalive: true,
        })
          .then((res) => ({ ok: res.ok }))
          .catch(() => ({ ok: false }));
        persistChainRef.current = Promise.all([persistChainRef.current, keepaliveTask]).then(
          () => undefined,
          () => undefined
        );
        return keepaliveTask;
      }

      const bodyByteLength = utf8ByteLength(bodyStr);
      const patchDispatchId = bodyByteLength < 60_000 ? clientPatchSeq : 0;
      if (patchDispatchId > 0) {
        pendingUnloadReplayPatchesRef.current.set(patchDispatchId, {
          projectId,
          putUrl,
          patch: effectivePatch,
          bodyStr,
          byteLength: bodyByteLength,
          dispatched: false,
        });
      }
      inFlightPatchCountByProjectRef.current.set(
        projectId,
        (inFlightPatchCountByProjectRef.current.get(projectId) || 0) + 1
      );

      // Serialize PUT requests to guarantee strict ordering (e.g. click Direction -> immediate Advance)
      const task = persistChainRef.current.then(async (): Promise<{ ok: boolean; project?: ProjectRecord }> => {
        try {
          if (
            patchDispatchId > 0 &&
            pageUnloadingRef.current &&
            !pendingUnloadReplayPatchesRef.current.has(patchDispatchId)
          ) {
            // Already upgraded & dispatched synchronously via `keepalive: true` in beforeunload/pagehide
            return { ok: true };
          }
          const pendingEntry =
            patchDispatchId > 0
              ? pendingUnloadReplayPatchesRef.current.get(patchDispatchId)
              : undefined;
          const fetchAbortController = !useKeepalive ? new AbortController() : undefined;
          if (pendingEntry) {
            pendingEntry.dispatched = true;
            if (fetchAbortController) {
              pendingEntry.abortController = fetchAbortController;
            }
          }
          if (!isSilent) setSaving(true);
          try {
            const res = await fetch(putUrl, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: bodyStr,
              ...(useKeepalive ? { keepalive: true } : {}),
              ...(fetchAbortController ? { signal: fetchAbortController.signal } : {}),
            });
            if (patchDispatchId > 0) {
              pendingUnloadReplayPatchesRef.current.delete(patchDispatchId);
            }
            if (res.status === 401) {
              rollbackToPrevIfUnchanged();
              handleUnauthorized();
              return { ok: false };
            }
            if (!res.ok) {
              const errJson = (await res.json().catch(() => ({}))) as { error?: string };
              notify(
                res.status === 403
                  ? errJson.error || '当前角色无权修改此项目'
                  : errJson.error || `保存失败 (${res.status})，请检查网络或重新登录`
              );
              if (!useKeepalive) {
                // Immediately roll back optimistic UI, then re-sync role (on 403) and authoritative server state
                rollbackToPrevIfUnchanged();
                if (res.status === 403) {
                  void fetch('/api/auth/me', { cache: 'no-store' })
                    .then((r) => (r.ok ? r.json() : null))
                    .then(
                      (
                        meJson: {
                          user?: AuthUser | null;
                          workspaces?: WorkspaceSummary[];
                        } | null
                      ) => {
                        if (!meJson || workspaceLoadEpochRef.current !== workspaceEpochAtSend) return;
                        if (meJson.user !== undefined) setUser(meJson.user);
                        if (Array.isArray(meJson.workspaces)) setWorkspaces(meJson.workspaces);
                      }
                    )
                    .catch(() => undefined);
                }
                if (
                  opts?.expectedSeq === undefined ||
                  projectMutationSeqRef.current.get(projectId) === opts.expectedSeq
                ) {
                  void fetch(`/api/projects/${encodeURIComponent(projectId)}`, { cache: 'no-store' })
                    .then((r) => (r.ok ? r.json() : null))
                    .then((pJson: { project?: ProjectRecord } | null) => {
                      if (
                        pJson?.project &&
                        !abortControllerRef.current &&
                        (opts?.expectedSeq === undefined ||
                          projectMutationSeqRef.current.get(projectId) === opts.expectedSeq)
                      ) {
                        applyServerProjectPreservingLocalNav(pJson.project, {
                          forceReplaceSketch: true,
                        });
                      }
                    })
                    .catch(() => undefined);
                }
              }
              return { ok: false };
            }
            if (
              typeof patch.sketchSceneJson === 'string' &&
              workspaceLoadEpochRef.current === workspaceEpochAtSend
            ) {
              lastPersistedSketchByProjectRef.current.set(projectId, patch.sketchSceneJson);
            }
            if (!useKeepalive || !pageUnloadingRef.current) {
              const okJson = (await res.json().catch(() => ({}))) as {
                ok?: boolean;
                updatedAt?: string;
                superseded?: boolean;
                project?: ProjectRecord;
                mergeSummary?: ApplyProjectPatchMergeSummary;
              };
              if (okJson.superseded) {
                return { ok: true };
              }
              if (okJson.project && workspaceLoadEpochRef.current === workspaceEpochAtSend) {
                lastPersistedSketchByProjectRef.current.set(
                  projectId,
                  okJson.project.sketchSceneJson || ''
                );
              }
              if (okJson.mergeSummary) {
                if (okJson.mergeSummary.conflictFiles.length > 0) {
                  notify('检测到同区域并发修改，已自动合并并备份先前版本至历史记录');
                } else if (okJson.mergeSummary.mergedFiles.length > 0) {
                  notify('已自动合并同伴的并发页面改动');
                }
              }
              if (okJson.project && (shouldSyncServerProject || Boolean(okJson.mergeSummary))) {
                if (
                  !abortControllerRef.current &&
                  (opts?.expectedSeq === undefined ||
                    projectMutationSeqRef.current.get(projectId) === opts.expectedSeq)
                ) {
                  applyServerProjectPreservingLocalNav(okJson.project);
                  if ((inFlightPatchCountByProjectRef.current.get(projectId) || 0) <= 1) {
                    deferredRemoteRefreshProjectIdsRef.current.delete(projectId);
                  }
                }
                return { ok: true, project: okJson.project };
              }
              if (
                typeof okJson.updatedAt === 'string' &&
                okJson.updatedAt &&
                workspaceLoadEpochRef.current === workspaceEpochAtSend &&
                !abortControllerRef.current &&
                (opts?.expectedSeq === undefined ||
                  projectMutationSeqRef.current.get(projectId) === opts.expectedSeq)
              ) {
                const nextUpdatedAt = okJson.updatedAt;
                updateProjectsState((prev) =>
                  prev.map((p) =>
                    p.id === projectId && p.updatedAt !== nextUpdatedAt
                      ? { ...p, updatedAt: nextUpdatedAt }
                      : p
                  )
                );
              }
            }
            return { ok: true };
          } catch (err) {
            if (patchDispatchId > 0 && !pageUnloadingRef.current) {
              pendingUnloadReplayPatchesRef.current.delete(patchDispatchId);
            }
            if (!useKeepalive && !pageUnloadingRef.current && !fetchAbortController?.signal.aborted) {
              rollbackToPrevIfUnchanged();
              notify(`保存异常：${err instanceof Error ? err.message : '网络中断'}`);
            }
            return { ok: false };
          } finally {
            if (!isSilent) setSaving(false);
          }
        } finally {
          const remaining = Math.max(
            0,
            (inFlightPatchCountByProjectRef.current.get(projectId) || 1) - 1
          );
          if (remaining === 0) {
            inFlightPatchCountByProjectRef.current.delete(projectId);
            if (
              deferredRemoteRefreshProjectIdsRef.current.has(projectId) &&
              !pageUnloadingRef.current &&
              !abortControllerRef.current
            ) {
              deferredRemoteRefreshProjectIdsRef.current.delete(projectId);
              queueMicrotask(() => {
                if (
                  !pageUnloadingRef.current &&
                  !abortControllerRef.current &&
                  (inFlightPatchCountByProjectRef.current.get(projectId) || 0) === 0
                ) {
                  void refreshActiveProjectRef.current?.(projectId, {
                    lite: !versionsOpenRef.current,
                  });
                }
              });
            }
          } else {
            inFlightPatchCountByProjectRef.current.set(projectId, remaining);
          }
        }
      });
      persistChainRef.current = task.then(
        () => undefined,
        () => undefined
      );
      return task;
    },
    [handleUnauthorized, notify, updateProjectsState]
  );

  /**
   * Applies a functional mutation onto the freshest ProjectRecord by id (eliminates stale closure races)
   * and transmits ONLY the changed top-level fields as a minimal PATCH payload so concurrent background
   * Agent saves and teammate edits on the server are NEVER overwritten.
   */
  const mutateAndPersistProject = useCallback(
    async (
      projectId: string,
      updater: (latest: ProjectRecord) => ProjectRecord,
      opts?: {
        keepalive?: boolean;
        silent?: boolean;
        forceKeys?: Array<keyof ProjectRecord>;
        forceFileContents?: Record<string, string>;
        backupServerBeforeOverwrite?: boolean;
        restoredFilePaths?: string[];
        replaceSketchScene?: boolean;
        explicitBaseFiles?: Record<string, string>;
        explicitBaseBrief?: string;
      }
    ): Promise<{ ok: boolean; project: ProjectRecord | null }> => {
      let latest = projectsRef.current.find((p) => p.id === projectId);
      if (!latest) return { ok: false, project: null };
      if (latest.listSummaryOnly) {
        const SUMMARY_SAFE_SCALAR_KEYS = new Set<string>([
          'name',
          'activeStage',
          'activeScreenFilePath',
        ]);
        const hasForcedNonScalar =
          Boolean(opts?.forceFileContents && Object.keys(opts.forceFileContents).length > 0) ||
          Boolean(opts?.backupServerBeforeOverwrite) ||
          Boolean(opts?.restoredFilePaths && opts.restoredFilePaths.length > 0) ||
          Boolean(opts?.replaceSketchScene) ||
          Boolean(opts?.forceKeys?.some((k) => !SUMMARY_SAFE_SCALAR_KEYS.has(String(k))));
        let requiresHydration = hasForcedNonScalar;
        if (!requiresHydration) {
          const trialUpdated = updater(latest);
          const trialPatch = computeProjectPatch(latest, trialUpdated);
          requiresHydration = Object.keys(trialPatch).some(
            (k) => !SUMMARY_SAFE_SCALAR_KEYS.has(k)
          );
        }
        if (requiresHydration) {
          const hydrated = await hydrateSummaryProject(projectId);
          const refreshed = projectsRef.current.find((p) => p.id === projectId) || hydrated;
          if (!refreshed || refreshed.listSummaryOnly) {
            notify('项目完整内容仍在加载，请稍候再试');
            return { ok: false, project: latest };
          }
          latest = refreshed;
        }
      }
      let updated = updater(latest);
      const patch = computeProjectPatch(latest, updated);
      if (opts?.explicitBaseFiles && 'files' in patch) {
        patch.baseFiles = {
          ...(patch.baseFiles || {}),
          ...opts.explicitBaseFiles,
        };
      }
      if (typeof opts?.explicitBaseBrief === 'string' && 'productGraph' in patch) {
        patch.baseProductGraph = {
          ...(patch.baseProductGraph || latest.productGraph),
          brief: opts.explicitBaseBrief,
        };
      }
      if (opts?.forceKeys) {
        for (const k of opts.forceKeys) {
          if (updated[k] !== undefined) {
            (patch as Record<string, unknown>)[k] = updated[k];
          }
        }
      }
      if (opts?.forceFileContents && Object.keys(opts.forceFileContents).length > 0) {
        const mergedForceFiles: Record<string, string> = { ...(patch.files || {}) };
        const mergedUpdatedPaths = new Set(patch.updatedFilePaths || []);
        for (const [fp, html] of Object.entries(opts.forceFileContents)) {
          mergedForceFiles[fp] = html;
          mergedUpdatedPaths.add(fp);
        }
        patch.files = mergedForceFiles;
        patch.updatedFilePaths = Array.from(mergedUpdatedPaths);
      }
      if (opts?.backupServerBeforeOverwrite) {
        patch.backupServerBeforeOverwrite = true;
      }
      if (opts?.restoredFilePaths && opts.restoredFilePaths.length > 0) {
        patch.restoredFilePaths = opts.restoredFilePaths;
      }
      if (opts?.replaceSketchScene) {
        patch.replaceSketchScene = true;
      }
      if (Object.keys(patch).length === 0) {
        return { ok: true, project: latest };
      }
      if (!canWriteProject) {
        const patchKeys = Object.keys(patch);
        const viewOnlyKeys = new Set(['activeStage', 'activeScreenFilePath']);
        const isViewNavigationOnly = patchKeys.every((k) => viewOnlyKeys.has(k));
        if (isViewNavigationOnly) {
          updateProjectsState((prev) => prev.map((p) => (p.id === projectId ? updated : p)));
          return { ok: true, project: updated };
        }
        notify('当前角色为只读权限（查看者），无权修改项目内容');
        return { ok: false, project: latest };
      }
      if (collabClientIdRef.current) {
        patch.collabClientId = collabClientIdRef.current;
      }
      const nextSeq = (projectMutationSeqRef.current.get(projectId) || 0) + 1;
      projectMutationSeqRef.current.set(projectId, nextSeq);
      locallyMutatedProjectIdsRef.current.add(projectId);
      const isViewOnly = isViewNavigationOnlyProjectPatch(patch);
      if (updated !== latest && !isViewOnly) {
        updated = { ...updated, updatedAt: new Date().toISOString() };
      }
      if (updated !== latest) {
        updateProjectsState((prev) => prev.map((p) => (p.id === projectId ? updated : p)));
      }
      const res = await sendProjectPatch(projectId, patch, {
        keepalive: opts?.keepalive,
        silent: opts?.silent,
        expectedSeq: nextSeq,
        prevSnapshot: latest,
      });
      return { ok: res.ok, project: res.project || (res.ok ? updated : latest) };
    },
    [canWriteProject, hydrateSummaryProject, notify, sendProjectPatch, updateProjectsState]
  );

  // Project CRUD: Rename, Duplicate, Delete
  const handleRenameProject = useCallback(
    async (projectId: string, nextName: string) => {
      const existing = projectsRef.current.find((p) => p.id === projectId);
      const normalized = normalizeProjectRename(existing?.name, nextName);
      if (normalized === null) return;
      let didRename = false;
      const { ok } = await mutateAndPersistProject(projectId, (latest) => {
        didRename = false;
        if (normalizeProjectRename(latest.name, normalized) === null) {
          return latest;
        }
        didRename = true;
        return {
          ...latest,
          name: normalized,
        };
      });
      if (ok && didRename) notify(`已重命名为「${normalized}」`);
    },
    [mutateAndPersistProject, notify]
  );

  const handleDuplicateProject = useCallback(
    async (projectId: string) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权复制项目');
        return;
      }
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}?lite=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'duplicate' }),
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        project?: ProjectRecord;
        error?: string;
      };
      if (res.ok && json.project) {
        const structSeq = ++projectListStructureSeqRef.current;
        locallyAddedAtSeqByProjectRef.current.set(json.project.id, structSeq);
        locallyDeletedAtSeqByProjectRef.current.delete(json.project.id);
        lastPersistedSketchByProjectRef.current.set(
          json.project.id,
          json.project.sketchSceneJson || ''
        );
        updateProjectsState((prev) => [json.project!, ...prev]);
        notify(`已复制项目「${json.project.name}」`);
      } else {
        notify(json.error || '复制项目失败');
      }
    },
    [canWriteProject, handleUnauthorized, notify, updateProjectsState]
  );

  const handleUpdateShareSettings = useCallback(
    async (
      projectId: string,
      input: {
        shareEnabled?: boolean;
        rotateSlug?: boolean;
        pinnedVersionId?: string | null;
        passcode?: string | null;
        expiresAt?: string | null;
        allowComments?: boolean;
        exposeInternalComments?: boolean;
      }
    ) => {
      if (!canShareProject) {
        notify('当前角色为只读权限（查看者），无权管理公开分享链接');
        return;
      }
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}?lite=1`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'update-share',
            ...input,
            ...(collabClientIdRef.current ? { collabClientId: collabClientIdRef.current } : {}),
          }),
        });
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        const json = (await res.json().catch(() => ({}))) as {
          project?: ProjectRecord;
          error?: string;
        };
        if (res.ok && json.project) {
          const nextProj = json.project;
          updateProjectsState((prev) =>
            prev.map((p) => {
              if (p.id !== nextProj.id) return p;
              const merged: ProjectRecord = {
                ...p,
                shareEnabled: nextProj.shareEnabled,
                shareSlug: nextProj.shareSlug,
                ...(nextProj.shareConfig ? { shareConfig: nextProj.shareConfig } : {}),
                updatedAt: nextProj.updatedAt,
              };
              if (!nextProj.shareConfig) {
                delete merged.shareConfig;
              }
              return merged;
            })
          );
          if (input.rotateSlug) {
            notify('已重置公开评审链接，旧链接已立即失效');
          } else if (input.shareEnabled === true) {
            notify('已开启公开评审链接');
          } else if (input.shareEnabled === false) {
            notify('已关闭公开评审链接');
          } else {
            notify('已更新公开分享访问与隐私设置');
          }
        } else {
          notify(json.error || '更新公开分享设置失败');
        }
      } catch {
        notify('网络异常，更新公开分享设置失败');
      }
    },
    [canShareProject, handleUnauthorized, notify, updateProjectsState]
  );

  // Sync user's preferredLocale to `/api/auth/profile` in `accounts` mode so transactional emails match UI language
  useEffect(() => {
    if (typeof window === 'undefined' || authMode !== 'accounts' || !user?.id) return;
    const syncPreferredLocale = (targetLocale: 'zh' | 'en') => {
      void fetch('/api/auth/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferredLocale: targetLocale }),
      })
        .then(async (res) => {
          if (!res.ok) return;
          setUser((prev) => (prev ? { ...prev, preferredLocale: targetLocale } : prev));
        })
        .catch(() => undefined);
    };
    if (locale === 'en' && user.preferredLocale !== 'en') {
      syncPreferredLocale('en');
    }
    const onLocaleChanged = (e: Event) => {
      const detail = (e as CustomEvent<'zh' | 'en'>).detail;
      if ((detail === 'en' || detail === 'zh') && detail !== user.preferredLocale) {
        syncPreferredLocale(detail);
      }
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, onLocaleChanged);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, onLocaleChanged);
  }, [authMode, locale, user?.id, user?.preferredLocale]);

  const refreshTrashedProjects = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) {
        setTrashLoading(true);
      }
      try {
        const res = await fetch('/api/projects/trash', { cache: 'no-store' });
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        if (!res.ok) return;
        const json = (await res.json().catch(() => ({}))) as {
          projects?: ProjectRecord[];
          trashedCount?: number;
        };
        if (Array.isArray(json.projects)) {
          setTrashedProjects(json.projects);
          setTrashedCount(
            typeof json.trashedCount === 'number' ? json.trashedCount : json.projects.length
          );
        }
      } catch {
        // non-fatal
      } finally {
        if (!opts?.silent) {
          setTrashLoading(false);
        }
      }
    },
    [handleUnauthorized]
  );

  useEffect(() => {
    if (authRequired && !user) return;
    if (activeView === 'home' && homeSection === 'trash') {
      const useSilent = hasInitialTrashedBootstrapRef.current;
      hasInitialTrashedBootstrapRef.current = false;
      void refreshTrashedProjects({ silent: useSilent });
    }
  }, [activeView, authRequired, homeSection, refreshTrashedProjects, user]);

  const handleDeleteProject = useCallback(
    async (projectId: string) => {
      if (!canDeleteProject) {
        notify('当前角色为只读权限（查看者），无权删除项目');
        return;
      }
      const deletedSnapshot = projectsRef.current.find((p) => p.id === projectId);
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: 'DELETE',
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (res.ok) {
        const resJson = (await res.json().catch(() => ({}))) as { deletedAt?: string };
        const structSeq = ++projectListStructureSeqRef.current;
        locallyDeletedAtSeqByProjectRef.current.set(projectId, structSeq);
        locallyAddedAtSeqByProjectRef.current.delete(projectId);
        lastPersistedSketchByProjectRef.current.delete(projectId);
        hydratedVersionProjectIdsRef.current.delete(projectId);
        updateProjectsState((prev) => prev.filter((p) => p.id !== projectId));
        setQueuedItems((prev) => prev.filter((q) => q.projectId !== projectId));
        closeProjectTab(projectId);
        if (deletedSnapshot) {
          const trashedCopy: ProjectRecord = {
            ...deletedSnapshot,
            deletedAt: resJson.deletedAt || new Date().toISOString(),
          };
          setTrashedProjects((prev) => [
            trashedCopy,
            ...prev.filter((item) => item.id !== projectId),
          ]);
        }
        setTrashedCount((prev) => prev + 1);
        notify('已移入回收站（30 天内可恢复）');
      } else {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        notify(errJson.error || '删除项目失败');
      }
    },
    [canDeleteProject, closeProjectTab, handleUnauthorized, notify, updateProjectsState]
  );

  const handleRestoreProject = useCallback(
    async (projectId: string) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权恢复项目');
        return;
      }
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}?lite=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'restore',
          ...(collabClientIdRef.current ? { collabClientId: collabClientIdRef.current } : {}),
        }),
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        project?: ProjectRecord;
        error?: string;
      };
      if (res.ok && json.project) {
        const restored = json.project;
        const structSeq = ++projectListStructureSeqRef.current;
        locallyAddedAtSeqByProjectRef.current.set(restored.id, structSeq);
        locallyDeletedAtSeqByProjectRef.current.delete(restored.id);
        setTrashedProjects((prev) => prev.filter((p) => p.id !== projectId));
        setTrashedCount((prev) => Math.max(0, prev - 1));
        updateProjectsState((prev) => [restored, ...prev.filter((p) => p.id !== restored.id)]);
        notify(`已从回收站恢复「${restored.name}」`);
      } else {
        notify(json.error || '恢复项目失败');
      }
    },
    [canWriteProject, handleUnauthorized, notify, updateProjectsState]
  );

  const handlePermanentDeleteProject = useCallback(
    async (projectId: string) => {
      if (!canDeleteProject) {
        notify('当前角色为只读权限（查看者），无权删除项目');
        return;
      }
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}?permanent=1`, {
        method: 'DELETE',
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (res.ok) {
        setTrashedProjects((prev) => prev.filter((p) => p.id !== projectId));
        setTrashedCount((prev) => Math.max(0, prev - 1));
        notify('已彻底删除项目');
      } else {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        notify(errJson.error || '彻底删除项目失败');
      }
    },
    [canDeleteProject, handleUnauthorized, notify]
  );

  const handleEmptyTrash = useCallback(async () => {
    if (!canDeleteProject) {
      notify('当前角色为只读权限（查看者），无权清空回收站');
      return;
    }
    const res = await fetch('/api/projects/trash', { method: 'DELETE' });
    if (res.status === 401) {
      handleUnauthorized();
      return;
    }
    if (res.ok) {
      const json = (await res.json().catch(() => ({}))) as { purgedCount?: number };
      const count = typeof json.purgedCount === 'number' ? json.purgedCount : trashedProjects.length;
      setTrashedProjects([]);
      setTrashedCount(0);
      notify(`已清空回收站（共清理 ${count} 个项目）`);
    } else {
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      notify(errJson.error || '清空回收站失败');
    }
  }, [canDeleteProject, handleUnauthorized, notify, trashedProjects.length]);

  const handleUpdateProjectLifecycle = useCallback(
    async (projectId: string, input: ProjectLifecycleDraftInput) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权修改项目状态');
        return;
      }
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}?lite=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update-lifecycle',
          ...input,
          ...(collabClientIdRef.current ? { collabClientId: collabClientIdRef.current } : {}),
        }),
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        project?: ProjectRecord;
        error?: string;
      };
      if (res.ok && json.project) {
        const nextProj = json.project;
        updateProjectsState((prev) =>
          prev.map((p) => {
            if (p.id !== nextProj.id) return p;
            const merged: ProjectRecord = {
              ...p,
              ...(nextProj.lifecycleStatus ? { lifecycleStatus: nextProj.lifecycleStatus } : {}),
              ...(nextProj.folder ? { folder: nextProj.folder } : {}),
              ...(nextProj.tags && nextProj.tags.length > 0 ? { tags: nextProj.tags } : {}),
              updatedAt: nextProj.updatedAt,
            };
            if (!nextProj.lifecycleStatus) delete merged.lifecycleStatus;
            if (!nextProj.folder) delete merged.folder;
            if (!nextProj.tags || nextProj.tags.length === 0) delete merged.tags;
            return merged;
          })
        );
        notify('已更新项目状态与归档标签');
      } else {
        notify(json.error || '更新项目状态失败');
      }
    },
    [canWriteProject, handleUnauthorized, notify, updateProjectsState]
  );

  const handleImportProjectArchive = useCallback(
    async (rawJsonText: string) => {
      if (!canWriteProject || importingProject) return;
      setImportingProject(true);
      try {
        const res = await fetch('/api/projects/import?lite=1', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ archive: rawJsonText }),
        });
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        const json = (await res.json().catch(() => ({}))) as {
          project?: ProjectRecord;
          importedCustomDesignSystem?: string;
          restoredResourceCount?: number;
          reusedResourceCount?: number;
          restoredBrandKitId?: string;
          error?: string;
        };
        if (res.ok && json.project) {
          await Promise.all([
            json.importedCustomDesignSystem
              ? refreshCatalog().catch(() => undefined)
              : Promise.resolve(),
            refreshWorkspaceResources(json.project.id).catch(() => undefined),
          ]);
          const structSeq = ++projectListStructureSeqRef.current;
          locallyAddedAtSeqByProjectRef.current.set(json.project.id, structSeq);
          locallyDeletedAtSeqByProjectRef.current.delete(json.project.id);
          lastPersistedSketchByProjectRef.current.set(
            json.project.id,
            json.project.sketchSceneJson || ''
          );
          updateProjectsState((prev) => [json.project!, ...prev]);
          openProjectTab(json.project.id);
          notify(`已导入项目「${json.project.name}」`);
        } else {
          notify(json.error || '导入项目归档失败');
        }
      } catch {
        notify('网络异常，导入项目归档失败');
      } finally {
        setImportingProject(false);
      }
    },
    [
      canWriteProject,
      handleUnauthorized,
      importingProject,
      notify,
      openProjectTab,
      refreshCatalog,
      refreshWorkspaceResources,
      updateProjectsState,
    ]
  );

  const streamingStateRef = useRef<StreamingChatState>(streaming);
  streamingStateRef.current = streaming;
  const liveStreamMetaRef = useRef<{
    active: boolean;
    projectId?: string;
    toolSteps: AgentToolStepRecord[];
    agentBadge?: string;
    modelUsed?: string;
  }>({
    active: false,
    toolSteps: [],
  });
  // Match line 3545: inline `byok` is sent on POST /api/agent/stream only when an explicit inline apiKey is present
  const preferInlineByokForTurn = Boolean(canManageVault && byok.apiKey.trim());
  const activeModelIdentityRef = useRef<{
    provider?: AiProviderId;
    model?: string;
    isConfigured: boolean;
  }>({
    provider: vaultStatus.provider || byok.provider,
    model: vaultStatus.model || byok.model,
    isConfigured: isLiveModel,
  });
  activeModelIdentityRef.current = {
    provider: preferInlineByokForTurn ? byok.provider : vaultStatus.provider || byok.provider,
    model: preferInlineByokForTurn ? byok.model : vaultStatus.model || byok.model,
    isConfigured: Boolean(preferInlineByokForTurn || isLiveModel),
  };

  const appendErrorTurnForProject = useCallback(
    (
      projectId: string,
      runStage: StageMode,
      pending: ActiveAgentPendingUser,
      errMsg: string,
      errCode: 'MODEL_NOT_CONFIGURED' | 'MODEL_ERROR' = 'MODEL_ERROR',
      partialOverride?: ErrorTurnPartialProgress
    ) => {
      streamingTextStoreRef.current?.flush();
      const liveMeta = liveStreamMetaRef.current;
      const liveStreamSnap = streamingStateRef.current;
      const isMatchingLiveMeta = liveMeta.active && liveMeta.projectId === projectId;
      const isMatchingLiveStream =
        liveStreamSnap.active && liveStreamSnap.projectId === projectId;
      const liveThinking =
        isMatchingLiveMeta || isMatchingLiveStream
          ? streamingTextStoreRef.current?.getSnapshot().thinking || liveStreamSnap.thinking
          : '';
      const liveSteps = isMatchingLiveMeta
        ? liveMeta.toolSteps
        : isMatchingLiveStream
          ? liveStreamSnap.toolSteps
          : [];
      const fallbackModelIdentity = resolveErrorTurnModelIdentity({
        ...activeModelIdentityRef.current,
        errorCode: errCode,
        locale: localeRef.current,
      });
      const serverRunBadge =
        errCode === 'MODEL_NOT_CONFIGURED' || !isMatchingLiveMeta ? undefined : liveMeta.agentBadge;
      const serverRunModel =
        errCode === 'MODEL_NOT_CONFIGURED' || !isMatchingLiveMeta ? undefined : liveMeta.modelUsed;
      const mergedPartial: ErrorTurnPartialProgress = {
        thinking: partialOverride?.thinking ?? liveThinking,
        toolSteps:
          partialOverride?.toolSteps && partialOverride.toolSteps.length > 0
            ? partialOverride.toolSteps
            : liveSteps,
        agentBadge:
          partialOverride?.agentBadge ?? serverRunBadge ?? fallbackModelIdentity.agentBadge,
        modelUsed:
          partialOverride?.modelUsed ?? serverRunModel ?? fallbackModelIdentity.modelUsed,
      };
      const now = new Date().toISOString();
      updateProjectsState((prev) =>
        prev.map((p) => {
          if (p.id !== projectId) return p;
          return {
            ...p,
            messages: appendErrorTurnToMessages(p.messages, {
              runStage,
              pending,
              errMsg,
              errCode,
              nowIso: now,
              partial: mergedPartial,
            }),
          };
        })
      );
    },
    [updateProjectsState]
  );

  const consumeAgentSseResponse = useCallback(
    async (
      res: Response,
      ctx: {
        projectId: string;
        runStage: StageMode;
        pendingUser: ActiveAgentPendingUser;
        baseBeforeRun?: ProjectRecord;
        resumed?: boolean;
        initialToolSteps?: AgentToolStepRecord[];
      }
    ): Promise<{
      completedProject: ProjectRecord | null;
      sawTerminalEvent: boolean;
      runId: string | null;
    }> => {
      let completedProject: ProjectRecord | null = null;
      let sawTerminalEvent = false;
      let lastAppliedAgentBase = ctx.baseBeforeRun;
      let liveToolSteps: AgentToolStepRecord[] = ctx.initialToolSteps
        ? [...ctx.initialToolSteps]
        : [];
      let currentRunId: string | null = res.headers.get('X-HiDesign-Run-Id') || activeRunIdRef.current;
      if (currentRunId) {
        activeRunIdRef.current = currentRunId;
        const headerRunId = currentRunId;
        setStreaming((prev) => (prev.active ? { ...prev, runId: headerRunId } : prev));
      }

      if (!res.body) {
        return { completedProject, sawTerminalEvent, runId: currentRunId };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';

        for (const frame of frames) {
          const line = frame.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          const rawJson = line.slice(6);
          let ev: AgentStreamEvent;
          try {
            ev = JSON.parse(rawJson) as AgentStreamEvent;
          } catch {
            continue;
          }

          if (ev.type === 'run_started') {
            currentRunId = ev.runId;
            activeRunIdRef.current = ev.runId;
            if (ev.agentBadge || ev.modelUsed) {
              liveStreamMetaRef.current = {
                ...liveStreamMetaRef.current,
                ...(ev.agentBadge ? { agentBadge: ev.agentBadge } : {}),
                ...(ev.modelUsed ? { modelUsed: ev.modelUsed } : {}),
              };
            }
            setStreaming((prev) => ({
              ...prev,
              runId: ev.runId,
              startedAt: ev.startedAt,
            }));
          } else if (ev.type === 'run_snapshot') {
            const snap = ev.snapshot;
            currentRunId = snap.runId;
            activeRunIdRef.current = snap.runId;
            liveToolSteps = [...snap.toolSteps];
            liveStreamMetaRef.current = {
              active: true,
              projectId: snap.projectId,
              toolSteps: [...snap.toolSteps],
              agentBadge: snap.agentBadge ?? liveStreamMetaRef.current.agentBadge,
              modelUsed: snap.modelUsed ?? liveStreamMetaRef.current.modelUsed,
            };
            if (snap.baseProject) {
              lastAppliedAgentBase = snap.baseProject;
            }
            streamingTextStoreRef.current?.reset({
              thinking: snap.thinking,
              text: snap.text,
            });
            setStreaming({
              active: true,
              runId: snap.runId,
              resumed: ctx.resumed,
              projectId: snap.projectId,
              stage: snap.stage,
              thinking: '',
              toolSteps: snap.toolSteps,
              text: '',
              hasThinking: Boolean(snap.thinking),
              hasText: Boolean(snap.text),
              startedAt: snap.startedAt,
              pendingUser: snap.pendingUser,
            });
            if (snap.streamingHtmlPreview && snap.status === 'running') {
              setStreamingHtmlPreview({
                projectId: snap.projectId,
                frame: snap.streamingHtmlPreview,
              });
            } else {
              setStreamingHtmlPreview((curr) =>
                curr?.projectId === snap.projectId ? null : curr
              );
            }
            if (snap.latestCatalog) {
              setCatalog(snap.latestCatalog);
            }
            if (snap.latestProject) {
              const snapProj = snap.latestProject;
              lastPersistedSketchByProjectRef.current.set(
                snapProj.id,
                snapProj.sketchSceneJson || ''
              );
              const stepBase = lastAppliedAgentBase;
              lastAppliedAgentBase = snapProj;
              updateProjectsState((prev) =>
                prev.map((p) =>
                  p.id === snapProj.id
                    ? mergeAgentResultIntoLatestProject(p, snapProj, snap.stage, stepBase, {
                        locale: localeRef.current,
                      })
                    : p
                )
              );
              if (snap.latestCatalog && snapProj.productGraph.designSystemSlug) {
                void fetchDesignSystemBundle(snapProj.productGraph.designSystemSlug, {
                  forceActive: snapProj.id === activeProjectIdRef.current,
                });
              }
            } else if (snap.latestCatalog) {
              const currentProj = projectsRef.current.find((p) => p.id === snap.projectId);
              const slugToRefresh = currentProj?.productGraph.designSystemSlug || activeDsSlugRef.current;
              if (slugToRefresh) {
                void fetchDesignSystemBundle(slugToRefresh, {
                  forceActive: snap.projectId === activeProjectIdRef.current,
                });
              }
            }
          } else if (ev.type === 'thinking_delta') {
            if (ev.delta) {
              streamingTextStoreRef.current?.appendThinking(ev.delta);
              setStreaming((prev) => (prev.hasThinking ? prev : { ...prev, hasThinking: true }));
            }
          } else if (ev.type === 'tool_start') {
            liveToolSteps = upsertStreamingToolStep(liveToolSteps, ev.step);
            liveStreamMetaRef.current = {
              ...liveStreamMetaRef.current,
              toolSteps: liveToolSteps,
            };
            setStreaming((prev) => ({
              ...prev,
              toolSteps: upsertStreamingToolStep(prev.toolSteps, ev.step),
            }));
          } else if (ev.type === 'tool_done') {
            liveToolSteps = upsertStreamingToolStep(liveToolSteps, ev.step);
            liveStreamMetaRef.current = {
              ...liveStreamMetaRef.current,
              toolSteps: liveToolSteps,
            };
            setStreaming((prev) => ({
              ...prev,
              toolSteps: upsertStreamingToolStep(prev.toolSteps, ev.step),
            }));
            if (ev.step.name === 'write_html') {
              setStreamingHtmlPreview((curr) =>
                curr?.projectId === ctx.projectId ? null : curr
              );
            }
          } else if (ev.type === 'html_preview_delta') {
            setStreamingHtmlPreview({
              projectId: ctx.projectId,
              frame: {
                toolCallId: ev.toolCallId,
                filePath: ev.filePath,
                html: ev.html,
                ...(ev.done ? { done: true } : {}),
              },
            });
          } else if (ev.type === 'text_delta') {
            if (ev.delta) {
              streamingTextStoreRef.current?.appendText(ev.delta);
              setStreaming((prev) => (prev.hasText ? prev : { ...prev, hasText: true }));
            }
          } else if (ev.type === 'catalog_update') {
            setCatalog(ev.catalog);
            if (ev.designSystem) {
              const updatedDs = ev.designSystem;
              setPreviewDsState((curr) =>
                curr && curr.item.slug === updatedDs.slug ? { ...curr, item: updatedDs } : curr
              );
              void fetchDesignSystemBundle(updatedDs.slug);
            }
            if (ev.resourcesMutated) {
              void refreshWorkspaceResources(activeProjectIdRef.current || ctx.projectId, {
                force: true,
              });
            }
          } else if (ev.type === 'resources_update') {
            if (ev.resource) {
              const savedRes = ev.resource;
              const currentPid = activeProjectIdRef.current || ctx.projectId;
              if (!savedRes.projectId || savedRes.projectId === currentPid) {
                const nextList = [
                  savedRes,
                  ...workspaceResourcesRef.current.filter((r) => r.id !== savedRes.id),
                ];
                workspaceResourcesRef.current = nextList;
                setWorkspaceResources((prev) => [
                  savedRes,
                  ...prev.filter((r) => r.id !== savedRes.id),
                ]);
                notifyMountedSandboxFramesResourceHostReady();
              }
            }
            if (ev.brandKit) {
              const savedKit = ev.brandKit;
              setBrandKits((prev) => [
                savedKit,
                ...prev
                  .filter((k) => k.id !== savedKit.id)
                  .map((k) => (savedKit.isDefault ? { ...k, isDefault: false } : k)),
              ]);
            }
            void refreshWorkspaceResources(activeProjectIdRef.current || ctx.projectId, {
              force: true,
            });
          } else if (ev.type === 'project_update') {
            setStreamingHtmlPreview((curr) =>
              curr?.projectId === ev.project.id ? null : curr
            );
            // Advance stepBase across streamed project_update frames so multi-step Agent runs
            // (write -> patch -> rename/delete -> end-of-run groupId) compute exact incremental
            // deltas without resurrecting renamed/deleted screens or clobbering concurrent user edits.
            lastPersistedSketchByProjectRef.current.set(
              ev.project.id,
              ev.project.sketchSceneJson || ''
            );
            const stepBase = lastAppliedAgentBase;
            lastAppliedAgentBase = ev.project;
            updateProjectsState((prev) =>
              prev.map((p) =>
                p.id === ev.project.id
                  ? mergeAgentResultIntoLatestProject(p, ev.project, ctx.runStage, stepBase, {
                      locale: localeRef.current,
                    })
                  : p
              )
            );
          } else if (ev.type === 'done') {
            sawTerminalEvent = true;
            setStreamingHtmlPreview(null);
            if (ev.response.catalog) {
              setCatalog(ev.response.catalog);
            }
            if (ev.response.resourcesMutated) {
              void refreshWorkspaceResources(
                activeProjectIdRef.current || ev.response.project.id,
                { force: true }
              );
            }
            lastPersistedSketchByProjectRef.current.set(
              ev.response.project.id,
              ev.response.project.sketchSceneJson || ''
            );
            let finalProj: ProjectRecord = ev.response.project;
            const stepBase = lastAppliedAgentBase;
            lastAppliedAgentBase = ev.response.project;
            updateProjectsState((prev) =>
              prev.map((p) => {
                if (p.id !== ev.response.project.id) return p;
                finalProj = mergeAgentResultIntoLatestProject(
                  p,
                  ev.response.project,
                  ctx.runStage,
                  stepBase,
                  { locale: localeRef.current }
                );
                return finalProj;
              })
            );
            completedProject = finalProj;
            if (ev.response.catalog && finalProj.productGraph.designSystemSlug) {
              void fetchDesignSystemBundle(finalProj.productGraph.designSystemSlug, {
                forceActive: finalProj.id === activeProjectIdRef.current,
              });
            }
            notify(`${STAGE_META[ctx.runStage].shortTitle}已更新完成`);
            // Refresh usage counters quietly
            fetch('/api/auth/me', { cache: 'no-store' })
              .then((r) => (r.ok ? r.json() : null))
              .then((j: { usage?: UsageSummaryRecord } | null) => {
                if (j?.usage) setUsage(j.usage);
              })
              .catch(() => undefined);
          } else if (ev.type === 'aborted') {
            sawTerminalEvent = true;
            setStreamingHtmlPreview(null);
            notify('已停止当前生成');
          } else if (ev.type === 'error') {
            sawTerminalEvent = true;
            setStreamingHtmlPreview(null);
            streamingTextStoreRef.current?.flush();
            const accumulatedThinking = streamingTextStoreRef.current?.getSnapshot().thinking || '';
            appendErrorTurnForProject(
              ctx.projectId,
              ctx.runStage,
              ctx.pendingUser,
              ev.message,
              ev.code || 'MODEL_ERROR',
              {
                thinking: accumulatedThinking,
                toolSteps: liveToolSteps,
                ...(ev.agentBadge ? { agentBadge: ev.agentBadge } : {}),
                ...(ev.modelUsed ? { modelUsed: ev.modelUsed } : {}),
              }
            );
            notify(`执行失败：${ev.message.split('｜')[0]}`);
          }
        }
      }

      return { completedProject, sawTerminalEvent, runId: currentRunId };
    },
    [appendErrorTurnForProject, fetchDesignSystemBundle, notify, updateProjectsState]
  );

  // Explicit user Stop: cancels BOTH the local SSE reader AND the detached server-side LLM run.
  const handleStopStreaming = useCallback(() => {
    if (!canWriteProject) {
      notify('当前角色为只读权限（查看者），无权中止运行中的任务');
      return;
    }
    userRequestedStopRef.current = true;
    const rid = activeRunIdRef.current;
    if (rid) {
      void fetch(`/api/agent/runs/${encodeURIComponent(rid)}`, { method: 'DELETE' })
        .then((r) => {
          if (r.status === 401) handleUnauthorized();
        })
        .catch(() => undefined);
    }
    abortControllerRef.current?.abort();
  }, [canWriteProject, handleUnauthorized, notify]);

  // Re-attach to an in-flight server Agent run after page reload, tab reopen, or 409 conflict
  const attachToAgentRun = useCallback(
    async (
      snapshot: ActiveAgentRunSnapshot,
      opts?: { silent?: boolean }
    ): Promise<ProjectRecord | null> => {
      if (abortControllerRef.current && activeRunIdRef.current === snapshot.runId) {
        return null;
      }
      if (abortControllerRef.current) {
        return null;
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;
      activeRunIdRef.current = snapshot.runId;
      userRequestedStopRef.current = false;
      let completedProject: ProjectRecord | null = null;

      streamingTextStoreRef.current?.reset({
        thinking: snapshot.thinking,
        text: snapshot.text,
      });
      liveStreamMetaRef.current = {
        active: true,
        projectId: snapshot.projectId,
        toolSteps: [...snapshot.toolSteps],
        agentBadge: snapshot.agentBadge,
        modelUsed: snapshot.modelUsed,
      };
      setStreaming({
        active: true,
        runId: snapshot.runId,
        resumed: true,
        projectId: snapshot.projectId,
        stage: snapshot.stage,
        thinking: '',
        toolSteps: snapshot.toolSteps,
        text: '',
        hasThinking: Boolean(snapshot.thinking),
        hasText: Boolean(snapshot.text),
        startedAt: snapshot.startedAt,
        pendingUser: snapshot.pendingUser,
      });

      if (!opts?.silent) {
        notify('已恢复进行中的任务');
      }

      try {
        const res = await fetch(
          `/api/agent/runs/${encodeURIComponent(snapshot.runId)}/stream`,
          {
            method: 'GET',
            cache: 'no-store',
            signal: controller.signal,
          }
        );

        if (res.status === 401) {
          handleUnauthorized();
          return null;
        }

        if (res.status === 404) {
          // Run already finished and aged out right before attach; refresh project & catalog quietly
          void refreshCatalog();
          const latestRes = await fetch(`/api/projects/${encodeURIComponent(snapshot.projectId)}`, {
            cache: 'no-store',
          }).catch(() => null);
          if (latestRes?.status === 401) {
            handleUnauthorized();
            return null;
          }
          const latestJson = latestRes?.ok
            ? ((await latestRes.json().catch(() => null)) as { project?: ProjectRecord } | null)
            : null;
          if (latestJson?.project) {
            const refreshed = latestJson.project;
            updateProjectsState((prev) =>
              prev.map((p) => (p.id === refreshed.id ? refreshed : p))
            );
            completedProject = refreshed;
          }
          return completedProject;
        }

        if (!res.ok || !res.body) {
          if (!pageUnloadingRef.current) {
            appendErrorTurnForProject(
              snapshot.projectId,
              snapshot.stage,
              snapshot.pendingUser,
              `重连进行中的任务失败 (HTTP ${res.status})｜请点击重试继续生成。`,
              'MODEL_ERROR',
              {
                thinking: snapshot.thinking,
                toolSteps: snapshot.toolSteps,
                ...(snapshot.agentBadge ? { agentBadge: snapshot.agentBadge } : {}),
                ...(snapshot.modelUsed ? { modelUsed: snapshot.modelUsed } : {}),
              }
            );
          }
          return null;
        }

        const outcome = await consumeAgentSseResponse(res, {
          projectId: snapshot.projectId,
          runStage: snapshot.stage,
          pendingUser: snapshot.pendingUser,
          resumed: true,
          initialToolSteps: snapshot.toolSteps,
        });
        completedProject = outcome.completedProject;

        if (!outcome.sawTerminalEvent && !userRequestedStopRef.current && !pageUnloadingRef.current) {
          // Transient SSE drop while run may still be alive on server: refresh project & catalog once
          void refreshCatalog();
          const prevMsgCount =
            projectsRef.current.find((p) => p.id === snapshot.projectId)?.messages.length ?? 0;
          const latestRes = await fetch(`/api/projects/${encodeURIComponent(snapshot.projectId)}`, {
            cache: 'no-store',
          }).catch(() => null);
          if (latestRes?.status === 401) {
            handleUnauthorized();
            return null;
          }
          const latestJson = latestRes?.ok
            ? ((await latestRes.json().catch(() => null)) as { project?: ProjectRecord } | null)
            : null;
          if (latestJson?.project && latestJson.project.messages.length > prevMsgCount) {
            const refreshed = latestJson.project;
            updateProjectsState((prev) =>
              prev.map((p) => (p.id === refreshed.id ? refreshed : p))
            );
            completedProject = refreshed;
          } else {
            streamingTextStoreRef.current?.flush();
            const dropMsg = '重连流意外断开｜已保留当前进度，请刷新页面或点击重试。';
            const effectiveBadge = liveStreamMetaRef.current.agentBadge || snapshot.agentBadge;
            const effectiveModel = liveStreamMetaRef.current.modelUsed || snapshot.modelUsed;
            appendErrorTurnForProject(
              snapshot.projectId,
              snapshot.stage,
              snapshot.pendingUser,
              dropMsg,
              'MODEL_ERROR',
              {
                thinking:
                  streamingTextStoreRef.current?.getSnapshot().thinking || snapshot.thinking,
                toolSteps:
                  liveStreamMetaRef.current.toolSteps.length > 0
                    ? liveStreamMetaRef.current.toolSteps
                    : snapshot.toolSteps,
                ...(effectiveBadge ? { agentBadge: effectiveBadge } : {}),
                ...(effectiveModel ? { modelUsed: effectiveModel } : {}),
              }
            );
            notify(dropMsg.split('｜')[0]);
          }
        }
      } catch (err) {
        if (pageUnloadingRef.current) {
          return null;
        }
        if ((err as Error)?.name === 'AbortError') {
          if (userRequestedStopRef.current) {
            notify('已停止当前生成');
          }
        } else {
          streamingTextStoreRef.current?.flush();
          const errMsg = `重连流中断：${err instanceof Error ? err.message : String(err)}｜请刷新页面或点击重试。`;
          const effectiveBadge = liveStreamMetaRef.current.agentBadge || snapshot.agentBadge;
          const effectiveModel = liveStreamMetaRef.current.modelUsed || snapshot.modelUsed;
          appendErrorTurnForProject(
            snapshot.projectId,
            snapshot.stage,
            snapshot.pendingUser,
            errMsg,
            'MODEL_ERROR',
            {
              thinking:
                streamingTextStoreRef.current?.getSnapshot().thinking || snapshot.thinking,
              toolSteps:
                liveStreamMetaRef.current.toolSteps.length > 0
                  ? liveStreamMetaRef.current.toolSteps
                  : snapshot.toolSteps,
              ...(effectiveBadge ? { agentBadge: effectiveBadge } : {}),
              ...(effectiveModel ? { modelUsed: effectiveModel } : {}),
            }
          );
          notify(errMsg.split('｜')[0]);
        }
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          activeRunIdRef.current = null;
          userRequestedStopRef.current = false;
          liveStreamMetaRef.current = { active: false, toolSteps: [] };
          streamingTextStoreRef.current?.reset();
          setStreamingHtmlPreview(null);
          setStreaming(EMPTY_STREAMING);
        }
      }
      return completedProject;
    },
    [
      appendErrorTurnForProject,
      consumeAgentSseResponse,
      handleUnauthorized,
      notify,
      refreshCatalog,
      updateProjectsState,
    ]
  );

  attachToAgentRunRef.current = attachToAgentRun;

  const attachToShuffleJob = useCallback(
    async (job: TensionShuffleJobSnapshot) => {
      if (shuffleAttachAbortRef.current) {
        shuffleAttachAbortRef.current.abort();
      }
      const controller = new AbortController();
      shuffleAttachAbortRef.current = controller;
      setShufflingTension({
        projectId: job.projectId,
        tensionId: job.tensionId,
        jobId: job.jobId,
      });

      try {
        const res = await fetch(
          `/api/projects/${encodeURIComponent(job.projectId)}/shuffle-tension?jobId=${encodeURIComponent(job.jobId)}&wait=1`,
          {
            method: 'GET',
            cache: 'no-store',
            signal: controller.signal,
          }
        );

        if (res.status === 401) {
          handleUnauthorized();
          return;
        }

        if (res.status === 404) {
          // Job finished and aged out before reconnect; quietly refresh project snapshot
          const latestRes = await fetch(`/api/projects/${encodeURIComponent(job.projectId)}`, {
            cache: 'no-store',
          }).catch(() => null);
          if (latestRes?.status === 401) {
            handleUnauthorized();
            return;
          }
          const latestJson = latestRes?.ok
            ? ((await latestRes.json().catch(() => null)) as { project?: ProjectRecord } | null)
            : null;
          if (latestJson?.project) {
            const refreshed = latestJson.project;
            updateProjectsState((prev) =>
              prev.map((p) => (p.id === refreshed.id ? refreshed : p))
            );
          }
          return;
        }

        const json = (await res.json().catch(() => ({}))) as {
          card?: TensionCard;
          project?: ProjectRecord;
          error?: string;
          background?: boolean;
        };
        if (res.status === 202 || json.background) {
          return;
        }
        if (!res.ok || !json.card) {
          if (!pageUnloadingRef.current) {
            notify(json.error?.split('｜')[0] || `换方向失败 (${res.status})`);
          }
          return;
        }
        const nextCard = json.card;
        const nextUpdatedAt = json.project?.updatedAt;
        const historyKey = `${job.projectId}:${job.tensionId}`;
        const prevList = shuffledHistoryByCardRef.current[historyKey] || [];
        shuffledHistoryByCardRef.current[historyKey] = Array.from(
          new Set([...prevList, nextCard.title].filter(Boolean))
        ).slice(-8);
        updateProjectsState((prev) =>
          prev.map((p) => {
            if (p.id !== job.projectId) return p;
            const patched = applyTensionCardUpdate(p, job.tensionId, nextCard);
            return nextUpdatedAt ? { ...patched, updatedAt: nextUpdatedAt } : patched;
          })
        );
        notify(`已换为新方向「${nextCard.title}」`);
      } catch (err) {
        if (pageUnloadingRef.current || (err as Error)?.name === 'AbortError') {
          return;
        }
        notify(`换方向失败：${err instanceof Error ? err.message : '网络异常'}`);
      } finally {
        if (shuffleAttachAbortRef.current === controller) {
          shuffleAttachAbortRef.current = null;
          setShufflingTension((curr) =>
            curr && curr.projectId === job.projectId && curr.tensionId === job.tensionId
              ? null
              : curr
          );
        }
      }
    },
    [handleUnauthorized, notify, updateProjectsState]
  );

  attachToShuffleJobRef.current = attachToShuffleJob;

  // On unmount, detach local SSE & shuffle wait listeners ONLY (never cancel server jobs!)
  useEffect(() => {
    const store = streamingTextStoreRef.current;
    return () => {
      abortControllerRef.current?.abort();
      shuffleAttachAbortRef.current?.abort();
      store?.dispose();
    };
  }, []);

  // SSE Streaming Agent Runner with Detached Server Run + Reload Recovery + Stage/Project Isolation
  const runAgentStream = useCallback(
    async (
      targetProject: ProjectRecord,
      opts: {
        prompt: string;
        displayContent?: string;
        stageOverride?: StageMode;
        syncSource?: StageSyncSource;
        sketchPngBase64?: string;
        referenceImages?: ReferenceImageAttachment[];
        contextRefs?: ContextChipRef[];
        quotedContext?: string;
        annotation?: DrawAnnotationSubmission;
        selectedSketchElementIds?: string[];
        isAutoHealPass?: boolean;
      }
    ): Promise<ProjectRecord | null> => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权向 AI 发送修改指令');
        return null;
      }
      // Never allow two SSE streams to collide and corrupt streaming state or abort handles
      if (abortControllerRef.current) {
        notify('已有任务正在运行，请等待完成或先点击停止');
        return null;
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;
      activeRunIdRef.current = null;
      userRequestedStopRef.current = false;
      let completedProject: ProjectRecord | null = null;
      let conflictRunToAttach: ActiveAgentRunSnapshot | null = null;

      // Flush any debounced Excalidraw strokes and in-flight PUT patches BEFORE hitting /api/agent/stream
      // so the server ALWAYS reads the user's latest edits rather than stale pre-flush disk state.
      await flushPendingLocalChanges();

      let freshTarget =
        projectsRef.current.find((p) => p.id === targetProject.id) || targetProject;
      if (freshTarget.listSummaryOnly) {
        freshTarget = (await hydrateSummaryProject(freshTarget.id)) || freshTarget;
      }
      const baseBeforeRun: ProjectRecord = JSON.parse(JSON.stringify(freshTarget));
      const runStage: StageMode = opts.stageOverride || freshTarget.activeStage;
      const liveSketchSelectedIds =
        runStage === 'sketch'
          ? opts.selectedSketchElementIds ??
            sketchSelectionReaderRef.current?.() ??
            selectedSketchElementIds
          : undefined;
      let effectiveSketchPngBase64 = opts.sketchPngBase64;
      if (!effectiveSketchPngBase64) {
        const wfAtSend = evaluateStageWorkflow(freshTarget);
        if (
          shouldAutoRasterizeSketchForRun({
            existingSketchPngBase64: opts.sketchPngBase64,
            sketchSceneJson: freshTarget.sketchSceneJson,
            stage: runStage,
            syncSource: opts.syncSource,
            contextRefs: opts.contextRefs,
            hasPrototypeFiles: wfAtSend.hasPrototype,
            sketchStaleFromIdea: wfAtSend.sketchStaleFromIdea,
          })
        ) {
          effectiveSketchPngBase64 = await rasterizeSketchSceneToPngDataUrl(
            freshTarget.sketchSceneJson
          );
        }
      }
      const pendingUser: ActiveAgentPendingUser = {
        prompt: opts.prompt,
        displayPrompt: opts.displayContent,
        syncSource: opts.syncSource,
        attachments: opts.referenceImages,
        contextRefs: opts.contextRefs,
        quotedContext: opts.quotedContext,
      };
      const initialTurnModelIdentity = resolveErrorTurnModelIdentity({
        ...activeModelIdentityRef.current,
        errorCode: 'MODEL_ERROR',
        locale: localeRef.current,
      });
      streamingTextStoreRef.current?.reset();
      liveStreamMetaRef.current = {
        active: true,
        projectId: freshTarget.id,
        toolSteps: [],
        ...initialTurnModelIdentity,
      };
      setStreaming({
        active: true,
        projectId: freshTarget.id,
        stage: runStage,
        thinking: '',
        toolSteps: [],
        text: '',
        hasThinking: false,
        hasText: false,
        startedAt: Date.now(),
        pendingUser,
      });

      let wasStoppedByUser = false;
      try {
        const res = await fetch('/api/agent/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            projectId: freshTarget.id,
            stage: runStage,
            syncSource: opts.syncSource,
            prompt: opts.prompt,
            displayContent: opts.displayContent,
            activeFilePath: freshTarget.activeScreenFilePath,
            previewContext:
              runStage === 'prototype'
                ? {
                    stateMode: prototypeViewStateRef.current,
                    themePolarity: getTweaksThemePolarity(freshTarget.productGraph.tweaks),
                    viewport: prototypeViewportRef.current,
                  }
                : undefined,
            sketchPngBase64: effectiveSketchPngBase64,
            selectedSketchElementIds:
              liveSketchSelectedIds && liveSketchSelectedIds.length > 0
                ? liveSketchSelectedIds
                : undefined,
            isAutoHealPass: opts.isAutoHealPass ? true : undefined,
            referenceImages: opts.referenceImages,
            contextRefs: opts.contextRefs,
            quotedContext: opts.quotedContext,
            annotation: opts.annotation
              ? {
                  tool: opts.annotation.tool,
                  note: opts.annotation.note,
                  bounds: opts.annotation.bounds,
                  screenshotBase64: opts.annotation.screenshotBase64,
                  targetedElements: opts.annotation.targetedElements,
                }
              : undefined,
            byok: canManageVault && byok.apiKey.trim() ? byok : undefined,
          }),
        });

        if (res.status === 401) {
          handleUnauthorized();
          return null;
        }

        if (res.status === 409) {
          const conflictJson = (await res.json().catch(() => null)) as {
            run?: ActiveAgentRunSnapshot;
            error?: string;
          } | null;
          if (conflictJson?.run) {
            conflictRunToAttach = conflictJson.run;
            return null;
          }
        }

        if (!res.ok || !res.body) {
          const errJson = (await res.json().catch(() => null)) as {
            error?: string;
            code?: 'MODEL_NOT_CONFIGURED' | 'MODEL_ERROR';
          } | null;
          const errCode =
            errJson?.code === 'MODEL_NOT_CONFIGURED' || res.status === 428
              ? 'MODEL_NOT_CONFIGURED'
              : 'MODEL_ERROR';
          const errMsg = errJson?.error || `请求失败 (HTTP ${res.status})`;
          appendErrorTurnForProject(freshTarget.id, runStage, pendingUser, errMsg, errCode);
          notify(errMsg.split('｜')[0]);
          return null;
        }

        const outcome = await consumeAgentSseResponse(res, {
          projectId: freshTarget.id,
          runStage,
          pendingUser,
          baseBeforeRun,
        });
        completedProject = outcome.completedProject;
        let sawFinalTerminalEvent = outcome.sawTerminalEvent;

        // If stream closed prematurely (e.g. transient proxy timeout) while server run is still alive, re-attach once
        if (
          !sawFinalTerminalEvent &&
          outcome.runId &&
          !userRequestedStopRef.current &&
          !pageUnloadingRef.current
        ) {
          const retryRes = await fetch(
            `/api/agent/runs/${encodeURIComponent(outcome.runId)}/stream`,
            { method: 'GET', cache: 'no-store', signal: controller.signal }
          ).catch(() => null);
          if (retryRes?.status === 401) {
            handleUnauthorized();
            return null;
          }
          if (retryRes?.ok && retryRes.body) {
            const retryOutcome = await consumeAgentSseResponse(retryRes, {
              projectId: freshTarget.id,
              runStage,
              pendingUser,
              baseBeforeRun,
              resumed: true,
              initialToolSteps: liveStreamMetaRef.current.toolSteps,
            });
            completedProject = retryOutcome.completedProject;
            sawFinalTerminalEvent = retryOutcome.sawTerminalEvent;
          }
        }

        if (
          !sawFinalTerminalEvent &&
          !userRequestedStopRef.current &&
          !pageUnloadingRef.current
        ) {
          const latestRes = await fetch(`/api/projects/${encodeURIComponent(freshTarget.id)}`, {
            cache: 'no-store',
          }).catch(() => null);
          if (latestRes?.status === 401) {
            handleUnauthorized();
            return null;
          }
          const latestJson = latestRes?.ok
            ? ((await latestRes.json().catch(() => null)) as { project?: ProjectRecord } | null)
            : null;
          if (
            latestJson?.project &&
            latestJson.project.messages.length > baseBeforeRun.messages.length
          ) {
            const refreshed = latestJson.project;
            updateProjectsState((prev) =>
              prev.map((p) => (p.id === refreshed.id ? refreshed : p))
            );
            completedProject = refreshed;
          } else {
            const dropMsg = '响应流连接意外断开｜已保留当前进度，请检查网络或服务状态后点击重试。';
            appendErrorTurnForProject(freshTarget.id, runStage, pendingUser, dropMsg);
            notify(dropMsg.split('｜')[0]);
          }
        }
      } catch (err) {
        if (pageUnloadingRef.current) {
          // Page is reloading/closing — server run keeps executing cleanly and will resume on reload
          return null;
        }
        if ((err as Error)?.name === 'AbortError') {
          if (userRequestedStopRef.current) {
            notify('已停止当前生成');
          }
        } else {
          const errMsg = `网络连接中断：${err instanceof Error ? err.message : String(err)}｜请检查服务或网络状态后点击重试。`;
          appendErrorTurnForProject(freshTarget.id, runStage, pendingUser, errMsg);
          notify(errMsg.split('｜')[0]);
        }
      } finally {
        wasStoppedByUser = userRequestedStopRef.current;
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          activeRunIdRef.current = null;
          userRequestedStopRef.current = false;
          streamingActiveRef.current = false;
          liveStreamMetaRef.current = { active: false, toolSteps: [] };
          streamingTextStoreRef.current?.reset();
          setStreamingHtmlPreview(null);
          setStreaming(EMPTY_STREAMING);
        }
      }

      if (conflictRunToAttach) {
        return attachToAgentRun(conflictRunToAttach);
      }
      if (wasStoppedByUser) {
        return null;
      }

      // Bounded 1-round zero-click post-generation first-frame self-healing probe
      if (
        completedProject &&
        runStage === 'prototype' &&
        !opts.isAutoHealPass &&
        !wasStoppedByUser &&
        !pageUnloadingRef.current &&
        !queuedItemsRef.current.some((q) => q.projectId === completedProject!.id)
      ) {
        const beforeProtoRev = computePrototypeContentRev(
          baseBeforeRun.files,
          baseBeforeRun.productGraph.screens
        );
        const afterProtoRev = computePrototypeContentRev(
          completedProject.files,
          completedProject.productGraph.screens
        );
        if (afterProtoRev && afterProtoRev !== beforeProtoRev) {
          const auditFp =
            (completedProject.activeScreenFilePath &&
              completedProject.files[completedProject.activeScreenFilePath]
              ? completedProject.activeScreenFilePath
              : Object.keys(completedProject.files)[0]) || 'index.html';
          setAutoAuditRequest({
            projectId: completedProject.id,
            requestId: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            filePath: auditFp,
          });
        }
      }
      return completedProject;
    },
    [
      appendErrorTurnForProject,
      attachToAgentRun,
      byok,
      canManageVault,
      canWriteProject,
      consumeAgentSseResponse,
      flushPendingLocalChanges,
      handleUnauthorized,
      hydrateSummaryProject,
      notify,
      updateProjectsState,
    ]
  );

  // Auto-drain QueuedSendStack scoped strictly by projectId + captured stage right after streaming finishes
  useEffect(() => {
    if (streaming.active || queuedItems.length === 0) return;
    const nextItem = queuedItems[0];
    setQueuedItems((prev) => prev.filter((q) => q.id !== nextItem.id));
    const target = projectsRef.current.find((p) => p.id === nextItem.projectId);
    if (!target) return;
    void runAgentStream(target, { ...nextItem, stageOverride: nextItem.stage });
  }, [streaming.active, queuedItems, runAgentStream]);

  // Creating from Hero ALWAYS triggers a tailored stage-appropriate Agent kickoff!
  const handleCreateFromHero = useCallback(
    async (input: {
      prompt: string;
      stage: StageMode;
      designSystemSlug: string;
      designSystemLocked?: boolean;
      referenceImages?: ReferenceImageAttachment[];
      contextRefs?: ContextChipRef[];
    }) => {
      setCreating(true);
      try {
        const mentionedBrandKitRef = input.contextRefs?.find((c) => c.kind === 'brand-kit');
        const mentionedBrandKit = mentionedBrandKitRef
          ? brandKits.find(
              (k) =>
                !k.deprecated &&
                (k.id === mentionedBrandKitRef.value || k.slug === mentionedBrandKitRef.value)
            )
          : undefined;
        const explicitHeroKit = heroSelectedBrandKitId
          ? brandKits.find((k) => k.id === heroSelectedBrandKitId && !k.deprecated)
          : undefined;
        const defaultOrOfficialKit =
          brandKits.find((k) => k.isDefault && k.officialLocked && !k.deprecated) ||
          brandKits.find((k) => k.isDefault && !k.deprecated) ||
          (!input.designSystemLocked
            ? brandKits.find((k) => k.officialLocked && !k.deprecated)
            : undefined);
        const kitToBind =
          explicitHeroKit?.id || mentionedBrandKit?.id || defaultOrOfficialKit?.id;

        const mentionedResourceUris = Array.from(
          new Set(
            (input.contextRefs || [])
              .filter((c) => c.kind === 'resource' && Boolean(c.value?.trim()))
              .map((c) => c.value.trim())
          )
        );

        const mentionedDsRef = input.contextRefs?.find((c) => c.kind === 'design-system');
        const effectiveHeroDsSlug =
          !input.designSystemLocked && mentionedBrandKit?.designSystemSlug
            ? mentionedBrandKit.designSystemSlug
            : !input.designSystemLocked && mentionedDsRef?.value
              ? mentionedDsRef.value
              : input.designSystemSlug;
        const effectiveHeroDsLocked =
          input.designSystemLocked === true ||
          Boolean(mentionedBrandKit?.designSystemSlug) ||
          Boolean(mentionedDsRef?.value);

        const res = await fetch('/api/projects', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: input.prompt.slice(0, 18),
            brief: input.prompt,
            designSystemSlug: effectiveHeroDsSlug,
            designSystemLocked: effectiveHeroDsLocked,
            ...(kitToBind ? { brandKitId: kitToBind } : {}),
            ...(mentionedResourceUris.length > 0
              ? { boundResourceUris: mentionedResourceUris }
              : {}),
            stage: input.stage,
          }),
        });
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        const json = (await res.json().catch(() => ({}))) as {
          project?: ProjectRecord;
          error?: string;
        };
        if (res.ok && json.project) {
          const createdProj = json.project;
          if (heroSelectedBrandKitId) {
            setHeroSelectedBrandKitId(null);
          }
          const structSeq = ++projectListStructureSeqRef.current;
          locallyAddedAtSeqByProjectRef.current.set(createdProj.id, structSeq);
          locallyDeletedAtSeqByProjectRef.current.delete(createdProj.id);
          lastPersistedSketchByProjectRef.current.set(
            createdProj.id,
            createdProj.sketchSceneJson || ''
          );
          updateProjectsState((prev) => [createdProj, ...prev]);
          openProjectTab(createdProj.id);
          notify(`已创建项目「${createdProj.name}」`);
          void runAgentStream(createdProj, {
            prompt: input.prompt,
            referenceImages: input.referenceImages,
            contextRefs: input.contextRefs,
          });
        } else {
          notify(json.error || '创建项目失败');
        }
      } finally {
        setCreating(false);
      }
    },
    [
      brandKits,
      handleUnauthorized,
      heroSelectedBrandKitId,
      notify,
      openProjectTab,
      runAgentStream,
      updateProjectsState,
    ]
  );

  const handleCreateShowcase = useCallback(
    async (slug?: string) => {
      if (!canWriteProject || creatingShowcase) return;
      setCreatingShowcase(true);
      try {
        const res = await fetch('/api/projects/showcase?lite=1', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug, locale: localeRef.current }),
        });
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        const json = (await res.json().catch(() => ({}))) as {
          project?: ProjectRecord;
          error?: string;
        };
        if (res.ok && json.project) {
          const structSeq = ++projectListStructureSeqRef.current;
          locallyAddedAtSeqByProjectRef.current.set(json.project.id, structSeq);
          locallyDeletedAtSeqByProjectRef.current.delete(json.project.id);
          lastPersistedSketchByProjectRef.current.set(
            json.project.id,
            json.project.sketchSceneJson || ''
          );
          updateProjectsState((prev) => [json.project!, ...prev]);
          openProjectTab(json.project.id);
          notify(
            localeRef.current === 'en'
              ? `Loaded interactive showcase "${json.project.name}"`
              : `已载入三阶段交互示范「${json.project.name}」`
          );
        } else {
          notify(json.error || '载入交互示范失败');
        }
      } finally {
        setCreatingShowcase(false);
      }
    },
    [canWriteProject, creatingShowcase, handleUnauthorized, notify, openProjectTab, updateProjectsState]
  );

  const handleCreateCanvasComment = useCallback(
    async (input: {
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
    }) => {
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      const res = await fetch(`/api/projects/${encodeURIComponent(targetId)}/comments?compact=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...input,
          ...(collabClientIdRef.current ? { collabClientId: collabClientIdRef.current } : {}),
        }),
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        comments?: ProjectCommentRecord[];
        project?: ProjectRecord;
        updatedAt?: string;
      };
      const nextComments = json.comments ?? json.project?.comments;
      const nextUpdatedAt = json.updatedAt ?? json.project?.updatedAt;
      if (res.ok && Array.isArray(nextComments)) {
        updateProjectsState((prev) =>
          prev.map((p) =>
            p.id === targetId
              ? {
                  ...p,
                  comments: nextComments,
                  ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
                }
              : p
          )
        );
        notify('已添加评论图钉');
      }
    },
    [handleUnauthorized, notify, updateProjectsState]
  );

  const handleResolveComment = useCallback(
    async (commentId: string, resolved: boolean) => {
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      if (!canManageComments) {
        notify('当前角色无权变更批注解决状态');
        return;
      }
      const res = await fetch(`/api/projects/${encodeURIComponent(targetId)}/comments?compact=1`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          commentId,
          status: resolved ? 'resolved_by_agent' : 'open',
          ...(collabClientIdRef.current ? { collabClientId: collabClientIdRef.current } : {}),
        }),
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        comments?: ProjectCommentRecord[];
        project?: ProjectRecord;
        updatedAt?: string;
        error?: string;
      };
      const nextComments = json.comments ?? json.project?.comments;
      const nextUpdatedAt = json.updatedAt ?? json.project?.updatedAt;
      if (res.ok && Array.isArray(nextComments)) {
        updateProjectsState((prev) =>
          prev.map((p) =>
            p.id === targetId
              ? {
                  ...p,
                  comments: nextComments,
                  ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
                }
              : p
          )
        );
      } else {
        notify(json.error || '更新批注状态失败');
      }
    },
    [canManageComments, handleUnauthorized, notify, updateProjectsState]
  );

  const handleDeleteComment = useCallback(
    async (commentId: string) => {
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      const res = await fetch(`/api/projects/${encodeURIComponent(targetId)}/comments?compact=1`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          commentId,
          delete: true,
          ...(collabClientIdRef.current ? { collabClientId: collabClientIdRef.current } : {}),
        }),
      });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const json = (await res.json().catch(() => ({}))) as {
        comments?: ProjectCommentRecord[];
        project?: ProjectRecord;
        updatedAt?: string;
        error?: string;
      };
      const nextComments = json.comments ?? json.project?.comments;
      const nextUpdatedAt = json.updatedAt ?? json.project?.updatedAt;
      if (res.ok && Array.isArray(nextComments)) {
        updateProjectsState((prev) =>
          prev.map((p) =>
            p.id === targetId
              ? {
                  ...p,
                  comments: nextComments,
                  ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
                }
              : p
          )
        );
        notify('已移除评论图钉');
      } else {
        notify(json.error || '删除批注失败');
      }
    },
    [handleUnauthorized, notify, updateProjectsState]
  );

  const handleDigestComments = useCallback(async () => {
    let proj = activeProjectRef.current;
    if (!proj) return;
    if (streamingActiveRef.current) {
      notify('已有任务正在运行，请等待完成后再消化批注');
      return;
    }
    if (proj.listSummaryOnly) {
      proj = (await hydrateSummaryProject(proj.id)) || proj;
    }
    const open = proj.comments.filter((c) => c.status === 'open');
    if (open.length === 0) return;
    if (!isLiveModel) {
      promptMissingModelConfig('消化批注');
      return;
    }
    const openIds = new Set(open.map((c) => c.id));
    const summary = open
      .map((c) => `[${c.filePath} · ${c.elementLabel}] ${c.author}：${c.body}`)
      .join('；');
    // Pin comments belong strictly to Stage 3 (Prototype); switch cleanly before executing
    void mutateAndPersistProject(proj.id, (latest) => ({
      ...latest,
      activeStage: 'prototype',
    })).then(({ ok, project: protoProj }) => {
      if (!ok || !protoProj) return;
      const isEnNow = localeRef.current === 'en';
      // Only mark comments resolved AFTER the Agent stream completes cleanly (never on abort/error)
      void runAgentStream(protoProj, {
        stageOverride: 'prototype',
        displayContent: isEnNow
          ? `Digest ${open.length} canvas review ${open.length === 1 ? 'comment' : 'comments'}`
          : `批量消化 ${open.length} 条画布评审批注`,
        prompt: isEnNow
          ? `Please digest and address all of the following canvas and guest review comments in batch: ${summary}`
          : `请批量消化并修复以下画布与访客评审批注：${summary}`,
      }).then((finalProj) => {
        if (!finalProj) return;
        void mutateAndPersistProject(finalProj.id, (latest) => ({
          ...latest,
          comments: latest.comments.map((c) =>
            openIds.has(c.id) ? { ...c, status: 'resolved_by_agent' as const } : c
          ),
        }));
      });
    });
  }, [hydrateSummaryProject, isLiveModel, mutateAndPersistProject, notify, promptMissingModelConfig, runAgentStream]);

  const handleAddScreenFile = useCallback(
    (
      title: string,
      filePath: string,
      opts?: { generateWithAi?: boolean; extraPromptContext?: string }
    ) => {
      const pid = activeProjectIdRef.current;
      if (!pid) return;
      if (streamingActiveRef.current) {
        notify('已有任务正在运行，请等待完成后再新建页面');
        return;
      }
      let isFirstScreen = false;
      void mutateAndPersistProject(pid, (latest) => {
        if (latest.files[filePath]) {
          return { ...latest, activeScreenFilePath: filePath };
        }
        isFirstScreen = Object.keys(latest.files).length === 0;
        const isEnNow = localeRef.current === 'en';
        const nextScreens = [
          ...latest.productGraph.screens,
          {
            id: `scr-${Date.now()}`,
            code: String(latest.productGraph.screens.length + 1).padStart(2, '0'),
            title,
            route: `/${filePath.replace(/\.html$/i, '')}`,
            filePath,
            purpose: isEnNow ? `${title} interactive view` : `${title}交互视图`,
          },
        ];
        const html = buildNewScreenHtml(
          latest.name,
          title,
          filePath,
          nextScreens,
          latest.productGraph.brief,
          localeRef.current
        );
        const v1Id = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
        const v1Record: ArtifactVersionRecord = {
          id: v1Id,
          projectId: latest.id,
          parentVersionId: null,
          branchName: 'main',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath,
          label: isEnNow ? `New page (${title})` : `新建页面（${title}）`,
          content: html,
          createdAt: new Date().toISOString(),
          ...optimisticVersionActorFieldsRef.current,
        };
        const nextFiles = { ...latest.files, [filePath]: html };
        const shouldPromoteMulti =
          Object.keys(nextFiles).length >= 2 &&
          latest.productGraph.prototypeConfig?.architecture === 'single-spa';
        return normalizeProjectScreens({
          ...latest,
          stageSync: prepareStageSyncBeforePrototypeMutation(latest),
          activeScreenFilePath: filePath,
          productGraph: {
            ...latest.productGraph,
            screens: nextScreens,
            ...(shouldPromoteMulti
              ? {
                  prototypeConfig: {
                    ...latest.productGraph.prototypeConfig,
                    architecture: 'multi-page' as const,
                  },
                }
              : {}),
          },
          files: nextFiles,
          versions: [...latest.versions, v1Record],
          activeVersionByKey: {
            ...(latest.activeVersionByKey || {}),
            [getArtifactVersionKey('prototype_html', filePath)]: v1Id,
          },
        });
      }).then(({ ok, project: nextProject }) => {
        if (!ok) return;
        notify(
          opts?.generateWithAi && !streamingActiveRef.current
            ? `已创建 ${filePath}，正在填充页面内容...`
            : `已新建空白页 ${filePath}`
        );
        if (nextProject && opts?.generateWithAi && !streamingActiveRef.current) {
          const isEnNow = localeRef.current === 'en';
          const dsDisplayName = formatDesignSystemFullName(
            nextProject.productGraph.designSystemSlug,
            catalogRef.current?.designSystems,
            localeRef.current
          );
          void runAgentStream(nextProject, {
            stageOverride: 'prototype',
            syncSource: isFirstScreen ? 'initial' : undefined,
            displayContent: isEnNow
              ? `Auto-build new page "${title}" (${filePath})`
              : `自动填充新建页面「${title}」（${filePath}）`,
            prompt: isEnNow
              ? `Please build a complete, interactive HTML screen from scratch for the new page "${title}" (${filePath}) based on the project brief "${nextProject.productGraph.brief}" and the "${dsDisplayName}" design system. Preserve cross-page navigation tabs and include native declarative view states (data-hidesign-state-view="populated|empty|loading|error").${opts.extraPromptContext ? `\n${opts.extraPromptContext}` : ''}`
              : `请为新建页面「${title}」（${filePath}）结合项目需求「${nextProject.productGraph.brief}」与「${dsDisplayName}」设计规范，从零编写完整、高质感且可交互的 HTML 页面内容，保留与其它页面的导航切换，并包含原生业务态（data-hidesign-state-view="populated|empty|loading|error"）。${opts.extraPromptContext ? `\n${opts.extraPromptContext}` : ''}`,
          });
        }
      });
    },
    [mutateAndPersistProject, notify, runAgentStream]
  );

  const handleRenameScreenFile = useCallback(
    (oldFilePath: string, nextTitle: string, nextFilePath?: string) => {
      const pid = activeProjectIdRef.current;
      if (!pid) return;
      let errorMsg: string | undefined;
      let rewrittenLinksCount = 0;
      let resolvedFp = oldFilePath;
      void mutateAndPersistProject(pid, (latest) => {
        const preSync = prepareStageSyncBeforePrototypeMutation(latest);
        const res = rewriteScreenReferencesInProject(latest, oldFilePath, {
          newTitle: nextTitle,
          newFilePath: nextFilePath && nextFilePath !== oldFilePath ? nextFilePath : undefined,
        });
        if (res.error) {
          errorMsg = res.error;
          return latest;
        }
        rewrittenLinksCount = res.rewrittenLinksCount;
        resolvedFp = res.resolvedFilePath;
        return preSync ? { ...res.project, stageSync: preSync } : res.project;
      }).then(({ ok }) => {
        if (errorMsg) {
          notify(errorMsg);
        } else if (!ok) {
          return;
        } else if (resolvedFp !== oldFilePath) {
          notify(
            rewrittenLinksCount > 0
              ? `已重命名为「${nextTitle}」(${resolvedFp})，同步更新 ${rewrittenLinksCount} 处跨页链接`
              : `已重命名为「${nextTitle}」(${resolvedFp})`
          );
        } else {
          notify(`已更新页面标题为「${nextTitle}」`);
        }
      });
    },
    [mutateAndPersistProject, notify]
  );

  const handleDeleteScreenFile = useCallback(
    (filePath: string) => {
      const pid = activeProjectIdRef.current;
      if (!pid) return;
      let removedComments = 0;
      let errorMsg: string | undefined;
      void mutateAndPersistProject(pid, (latest) => {
        const preSync = prepareStageSyncBeforePrototypeMutation(latest);
        const actor = optimisticVersionActorRef.current;
        const res = deleteScreenFromProject(latest, filePath, {
          ...(actor ? { actor } : {}),
          locale: localeRef.current,
        });
        if (!res.deleted) {
          errorMsg = res.error;
          return latest;
        }
        removedComments = res.removedCommentsCount;
        return preSync ? { ...res.project, stageSync: preSync } : res.project;
      }).then(({ ok }) => {
        if (errorMsg) {
          notify(errorMsg);
        } else if (!ok) {
          return;
        } else {
          notify(
            removedComments > 0
              ? `已删除页面 ${filePath}，并清理 ${removedComments} 条关联批注（可在版本树找回）`
              : `已删除页面 ${filePath}（可在版本树找回）`
          );
        }
      });
    },
    [mutateAndPersistProject, notify]
  );

  const handleReorderScreens = useCallback(
    (orderedFilePaths: string[]) => {
      const pid = activeProjectIdRef.current;
      if (!pid) return;
      void mutateAndPersistProject(pid, (latest) =>
        reorderProjectScreens(latest, orderedFilePaths)
      );
    },
    [mutateAndPersistProject]
  );

  const handleDuplicateScreenFile = useCallback(
    (sourceFilePath: string) => {
      const pid = activeProjectIdRef.current;
      if (!pid || streamingActiveRef.current) return;
      let createdPath = '';
      void mutateAndPersistProject(pid, (latest) => {
        const sourceHtml = latest.files[sourceFilePath];
        if (!sourceHtml) return latest;
        const sourceScreen = latest.productGraph.screens.find((s) => s.filePath === sourceFilePath);
        const base = sourceFilePath.replace(/\.html$/i, '');
        let candidate = `${base}-copy.html`;
        let suffix = 2;
        while (latest.files[candidate]) {
          candidate = `${base}-copy-${suffix}.html`;
          suffix += 1;
        }
        createdPath = candidate;
        const isEnNow = localeRef.current === 'en';
        const copyTitle = isEnNow
          ? `${sourceScreen?.title || base} Copy`
          : `${sourceScreen?.title || base} 副本`;
        const copySpec = {
          id: `scr-${Date.now()}`,
          code: '00',
          title: copyTitle,
          route: `/${candidate.replace(/\.html$/i, '')}`,
          filePath: candidate,
          purpose: sourceScreen?.purpose || (isEnNow ? `${copyTitle} view` : `${copyTitle}交互视图`),
        };
        const sourceIdx = latest.productGraph.screens.findIndex((s) => s.filePath === sourceFilePath);
        const nextScreens = [...latest.productGraph.screens];
        nextScreens.splice(sourceIdx >= 0 ? sourceIdx + 1 : nextScreens.length, 0, copySpec);
        const renumbered = nextScreens.map((s, idx) => ({
          ...s,
          code: String(idx + 1).padStart(2, '0'),
        }));
        const verId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
        const v1: ArtifactVersionRecord = {
          id: verId,
          projectId: latest.id,
          parentVersionId: null,
          branchName: 'main',
          stage: 'prototype',
          kind: 'prototype_html',
          filePath: candidate,
          label: isEnNow
            ? `Duplicated from ${sourceScreen?.title ? `${sourceScreen.title} (${sourceFilePath})` : sourceFilePath}`
            : `复制自 ${sourceScreen?.title ? `${sourceScreen.title} (${sourceFilePath})` : sourceFilePath}`,
          content: sourceHtml,
          createdAt: new Date().toISOString(),
          ...optimisticVersionActorFieldsRef.current,
        };
        const nextFiles = { ...latest.files, [candidate]: sourceHtml };
        const shouldPromoteMulti =
          Object.keys(nextFiles).length >= 2 &&
          latest.productGraph.prototypeConfig?.architecture === 'single-spa';
        return normalizeProjectScreens({
          ...latest,
          stageSync: prepareStageSyncBeforePrototypeMutation(latest),
          activeScreenFilePath: candidate,
          files: nextFiles,
          versions: [...latest.versions, v1],
          activeVersionByKey: {
            ...(latest.activeVersionByKey || {}),
            [getArtifactVersionKey('prototype_html', candidate)]: verId,
          },
          productGraph: {
            ...latest.productGraph,
            screens: renumbered,
            ...(shouldPromoteMulti
              ? {
                  prototypeConfig: {
                    ...latest.productGraph.prototypeConfig,
                    architecture: 'multi-page' as const,
                  },
                }
              : {}),
          },
        });
      }).then(({ ok }) => {
        if (ok && createdPath) notify(`已复制页面为 ${createdPath}`);
      });
    },
    [mutateAndPersistProject, notify]
  );

  const handleSetEntryScreen = useCallback(
    (filePath: string) => {
      const pid = activeProjectIdRef.current;
      if (!pid) return;
      void mutateAndPersistProject(pid, (latest) => ({
        ...latest,
        productGraph: {
          ...latest.productGraph,
          prototypeConfig: {
            ...(latest.productGraph.prototypeConfig || {}),
            architecture: latest.productGraph.prototypeConfig?.architecture || 'auto',
            entryFilePath: filePath,
          },
        },
      }));
      notify(`已将 ${filePath} 设为默认入口页`);
    },
    [mutateAndPersistProject, notify]
  );

  const handleUpdatePrototypeConfig = useCallback(
    (patch: Partial<PrototypeConfig>) => {
      const pid = activeProjectIdRef.current;
      if (!pid) return;
      let nextArch: PrototypeConfig['architecture'] | undefined;
      let liveScreenCount = 0;
      void mutateAndPersistProject(pid, (latest) => {
        const normalized = normalizeProjectScreens(latest);
        liveScreenCount = normalized.productGraph.screens.length;
        const mergedArch = normalizePrototypeArchitecture(
          patch.architecture ?? normalized.productGraph.prototypeConfig?.architecture
        );
        nextArch = mergedArch;
        const nextEntry =
          'entryFilePath' in patch
            ? patch.entryFilePath?.trim() || undefined
            : normalized.productGraph.prototypeConfig?.entryFilePath;
        const nextAllowExt =
          'allowExternalAssets' in patch
            ? typeof patch.allowExternalAssets === 'boolean'
              ? patch.allowExternalAssets
              : undefined
            : normalized.productGraph.prototypeConfig?.allowExternalAssets;
        return normalizeProjectScreens({
          ...normalized,
          productGraph: {
            ...normalized.productGraph,
            prototypeConfig: {
              architecture: mergedArch,
              ...(nextEntry ? { entryFilePath: nextEntry } : {}),
              ...(typeof nextAllowExt === 'boolean'
                ? { allowExternalAssets: nextAllowExt }
                : {}),
            },
          },
        });
      }).then(({ ok }) => {
        if (!ok || !patch.architecture || !nextArch) return;
        if (nextArch === 'single-spa') {
          notify(
            liveScreenCount >= 2
              ? `页面架构已设为单页 SPA（当前仍有 ${liveScreenCount} 页，可在页面面板合并或精简为单页）`
              : '页面架构策略：单文件 SPA'
          );
        } else if (nextArch === 'multi-page') {
          notify(
            liveScreenCount === 1
              ? '页面架构已设为多页面流程（可在页面面板拆分或新建页面）'
              : '页面架构策略：多页面流程'
          );
        } else {
          notify('页面架构策略：自动（联动草图自适应）');
        }
      });
    },
    [mutateAndPersistProject, notify]
  );

  const handleSplitToMultiPage = useCallback(() => {
    const proj = activeProjectRef.current;
    if (!proj || streamingActiveRef.current) return;
    if (!isLiveModel) {
      promptMissingModelConfig('拆分为多页面');
      return;
    }
    void mutateAndPersistProject(proj.id, (latest) => {
      const entryFp = resolveEntryScreenFilePath(latest);
      return {
        ...latest,
        productGraph: {
          ...latest.productGraph,
          prototypeConfig: {
            ...(latest.productGraph.prototypeConfig || {}),
            architecture: 'multi-page',
            ...(Object.keys(latest.files).length > 0 ? { entryFilePath: entryFp } : {}),
          },
        },
      };
    }).then(({ ok, project: updatedProj }) => {
      if (!ok || !updatedProj) return;
      const isEnNow = localeRef.current === 'en';
      const entryFp = resolveEntryScreenFilePath(updatedProj);
      void runAgentStream(updatedProj, {
        stageOverride: 'prototype',
        displayContent: isEnNow
          ? 'Split single-page SPA into multi-page flow'
          : '将当前单页 SPA 拆分为多页面流程',
        prompt: isEnNow
          ? `Please split the current single-file SPA (${entryFp}) into clean, self-contained standalone \`.html\` pages (preserving shared navigation and current design system CSS variables without external shared.css/shared.js), wire cross-page navigation via \`data-nav-target="<file>.html"\`, and create every referenced target page via \`write_html\` in this run.`
          : `请将当前单文件 SPA（${entryFp}）合理拆分为多个独立的、完全自包含的 \`.html\` 页面（保留统一导航栏与当前设计规范变量，不得引用外部 shared.css/shared.js），使用 \`data-nav-target="<file>.html"\` 完整串联页面跳转，并在同一次执行中通过 \`write_html\` 创建每一个被引用的目标页面。`,
      });
    });
  }, [isLiveModel, mutateAndPersistProject, promptMissingModelConfig, runAgentStream]);

  const handleMergeToSinglePage = useCallback(() => {
    const proj = activeProjectRef.current;
    if (!proj || streamingActiveRef.current) return;
    if (!isLiveModel) {
      promptMissingModelConfig('合并为单页应用');
      return;
    }
    void mutateAndPersistProject(proj.id, (latest) => {
      const normalized = normalizeProjectScreens(latest);
      const entryFp = resolveEntryScreenFilePath(normalized);
      return {
        ...normalized,
        productGraph: {
          ...normalized.productGraph,
          prototypeConfig: {
            ...(normalized.productGraph.prototypeConfig || {}),
            architecture: 'single-spa',
            ...(Object.keys(normalized.files).length > 0 ? { entryFilePath: entryFp } : {}),
          },
        },
      };
    }).then(({ ok, project: updatedProj }) => {
      if (!ok || !updatedProj) return;
      const normalized = normalizeProjectScreens(updatedProj);
      const entryFp = resolveEntryScreenFilePath(normalized);
      const secondaryScreens = normalized.productGraph.screens.filter(
        (s) => s.filePath !== entryFp
      );
      const isEnNow = localeRef.current === 'en';
      const secondaryList = secondaryScreens
        .map((s) => `${s.filePath}${s.title ? (isEnNow ? ` (${s.title})` : `（${s.title}）`) : ''}`)
        .join(isEnNow ? ', ' : '、');
      void runAgentStream(normalized, {
        stageOverride: 'prototype',
        displayContent: isEnNow
          ? 'Merge multi-page flow into single-page SPA'
          : '将当前多页面流程合并为单页 SPA',
        prompt: isEnNow
          ? `Please consolidate the current multi-page prototype into a single self-contained interactive SPA in \`${entryFp}\`. Steps: 1) Call \`read_html\` on all existing screens (\`${entryFp}\`${secondaryList ? ` and secondary pages: ${secondaryList}` : ''}) to preserve all content and flows; 2) Integrate sub-views, detail drawers/modals, and navigation tabs into in-page state transitions inside \`${entryFp}\`, removing all cross-page \`data-nav-target="*.html"\` / \`<a href="*.html">\` / \`HiDesignNav.go\` links (zero broken links) while keeping native declarative view states (populated / empty / loading / error) and design system CSS variables; 3) Call \`delete_html\` on every redundant secondary page (${secondaryScreens.map((s) => s.filePath).join(', ') || 'all non-entry pages'}) so only \`${entryFp}\` remains under \`single-spa\` architecture.`
          : `请将当前多页面原型完整整合为单个自包含可交互 SPA 页面（保留并更新入口页 \`${entryFp}\`）。执行步骤：1）先调用 \`read_html\` 读取所有现有页面（入口页 \`${entryFp}\`${secondaryList ? ` 及次级页面：${secondaryList}` : ''}），完整保留核心信息与交互流程；2）将所有子视图、详情面板、弹窗/抽屉与导航切换整合进 \`${entryFp}\` 的单页内即时状态切换，清除所有指向已删页面的 \`data-nav-target="*.html"\` / \`<a href="*.html">\` / \`HiDesignNav.go\` 跨页跳转（确保零断链），并保留原生声明式视图态（populated / empty / loading / error）与当前设计规范变量；3）对所有多余的次级页面（${secondaryScreens.map((s) => s.filePath).join('、') || '除入口页外的其他页面'}）逐一调用 \`delete_html\` 移除，确保最终仅保留 \`${entryFp}\` 这 1 个页面，并保持页面架构策略为 \`single-spa\`。`,
      });
    });
  }, [isLiveModel, mutateAndPersistProject, promptMissingModelConfig, runAgentStream]);

  const handleCollapseToSinglePage = useCallback(
    (keepFilePath?: string) => {
      const pid = activeProjectIdRef.current;
      if (!pid) return;
      if (streamingActiveRef.current) {
        notify('已有任务正在运行，请等待完成后再切换单页');
        return;
      }
      let keptLabel = '';
      let removedCount = 0;
      let removedComments = 0;
      void mutateAndPersistProject(pid, (latest) => {
        const normalized = normalizeProjectScreens(latest);
        const actor = optimisticVersionActorRef.current;
        const isEnCollapse = localeRef.current === 'en';
        const res = collapseProjectToSingleScreen(normalized, keepFilePath, {
          ...(actor ? { actor } : {}),
          locale: localeRef.current,
        });
        const keptScreen = res.project.productGraph.screens.find(
          (s) => s.filePath === res.keptFilePath
        );
        const keptTitle =
          isEnCollapse && keptScreen?.title === '首页' ? 'Home' : keptScreen?.title;
        keptLabel = keptTitle
          ? isEnCollapse
            ? `"${keptTitle}" (${res.keptFilePath})`
            : `「${keptTitle}」(${res.keptFilePath})`
          : res.keptFilePath;
        removedCount = res.removedFilePaths.length;
        removedComments = res.removedCommentsCount;
        return res.project;
      }).then(({ ok }) => {
        if (!ok) return;
        if (removedCount > 0) {
          notify(
            removedComments > 0
              ? `已切回单页模式，保留 ${keptLabel}（其余 ${removedCount} 页已备份至版本树，清理 ${removedComments} 条关联批注）`
              : `已切回单页模式，保留 ${keptLabel}（其余 ${removedCount} 页已备份至版本树，可随时找回）`
          );
        } else {
          notify(`已切为单页模式（${keptLabel || 'index.html'}）`);
        }
      });
    },
    [mutateAndPersistProject, notify]
  );

  const handleFillMissingStatesWithAi = useCallback(
    (missingStates: PrototypeViewState[]) => {
      const proj = activeProjectRef.current;
      if (!proj || streamingActiveRef.current) return;
      if (!isLiveModel) {
        promptMissingModelConfig('补全视图状态');
        return;
      }
      const isEnNow = localeRef.current === 'en';
      const targetFp = proj.activeScreenFilePath || 'index.html';
      const labels: Record<PrototypeViewState, string> = isEnNow
        ? {
            populated: 'Populated',
            empty: 'Empty',
            loading: 'Loading Skeleton',
            error: 'Error Recovery',
          }
        : {
            populated: '正常态',
            empty: '空态',
            loading: '加载骨架态',
            error: '异常报错态',
          };
      const stateDesc = missingStates
        .map((s) => `${labels[s]} (data-hidesign-state-view="${s}")`)
        .join(isEnNow ? ', ' : '、');
      void runAgentStream(proj, {
        stageOverride: 'prototype',
        displayContent: isEnNow
          ? `Implement native view states for ${targetFp} (${missingStates.map((s) => labels[s]).join(' / ')})`
          : `为 ${targetFp} 补全原生业务态（${missingStates.map((s) => labels[s]).join(' / ')}）`,
        prompt: isEnNow
          ? `Please implement authentic domain-specific declarative view states in ${targetFp}: ${stateDesc}. Keep persistent chrome (<header>/<nav>/<aside>) outside the state containers, wrap normal content inside <main> with data-hidesign-state-view="populated", and add sibling empty / loading / error containers (with domain copy and a data-hidesign-recover="populated" recovery action) strictly adhering to current design system CSS variables via patch_html or write_html.`
          : `请针对当前页面 ${targetFp} 补全真实贴合业务的声明式视图态：${stateDesc}。要求：保留顶部/侧边导航框架（<header>/<nav>/<aside>）在视图态之外，在 <main> 主内容区内部用 data-hidesign-state-view="populated" 包裹当前正常业务视图，并补充对应的 empty / loading / error 兄弟节点（含贴合业务的中文引导文案与 data-hidesign-recover="populated" 恢复按钮），严格遵循当前设计规范 CSS 变量（使用 patch_html 或 write_html 更新 ${targetFp}）。`,
      });
    },
    [isLiveModel, promptMissingModelConfig, runAgentStream]
  );

  const handleCreateBrokenLinkScreen = useCallback(
    (targetFilePath: string, fromFilePath: string, withAi: boolean) => {
      const titleBase = targetFilePath.replace(/\.html$/i, '');
      handleAddScreenFile(titleBase, targetFilePath, {
        generateWithAi: withAi,
        extraPromptContext:
          localeRef.current === 'en'
            ? `This page is linked from ${fromFilePath}; call read_html on ${fromFilePath} first so navigation chrome, visual tokens, and back-links stay consistent.`
            : `该页面由 ${fromFilePath} 中的跨页链接触发，请先使用 read_html 读取 ${fromFilePath} 以保持统一的导航栏结构、视觉风格和返回链接。`,
      });
    },
    [handleAddScreenFile]
  );

  const handleConvertBrokenLinksToInPage = useCallback(
    (fromFilePath: string, missingTargets: string[]) => {
      const proj = activeProjectRef.current;
      if (!proj || streamingActiveRef.current) return;
      if (!isLiveModel) {
        promptMissingModelConfig('修复页面跳转');
        return;
      }
      const uniqueTargets = Array.from(new Set(missingTargets.filter(Boolean)));
      if (uniqueTargets.length === 0) return;
      const isEnNow = localeRef.current === 'en';
      const targetList = uniqueTargets.join(isEnNow ? ', ' : '、');
      void runAgentStream(proj, {
        stageOverride: 'prototype',
        displayContent: isEnNow
          ? `Convert broken links in ${fromFilePath} to in-page interactions (${targetList})`
          : `将 ${fromFilePath} 中的跨页断链改为单页内交互（${targetList}）`,
        prompt: isEnNow
          ? `The prototype is configured as a single-file SPA, but \`${fromFilePath}\` still contains links to missing pages: ${targetList}. Read \`${fromFilePath}\` via \`read_html\` and use \`patch_html\` or \`write_html\` to convert those \`data-nav-target="*.html"\` / \`<a href="*.html">\` / \`HiDesignNav.go\` cross-page links into real in-page views, drawers, or modals without creating extra \`.html\` files, ensuring zero broken links under \`single-spa\` architecture.`
          : `当前原型已设为单文件 SPA 模式，但 \`${fromFilePath}\` 中仍存在指向已移除/未创建页面的跨页链接：${targetList}。请使用 \`read_html\` 读取 \`${fromFilePath}\`，并通过 \`patch_html\` 或 \`write_html\` 将这些 \`data-nav-target="*.html"\` / \`<a href="*.html">\` / \`HiDesignNav.go\` 跨页跳转全部改造为单页内的真实即时交互（页内标签视图、详情抽屉或弹窗），不要创建额外的 \`.html\` 页面，确保零断链且所有按钮真实可点击响应，并保持页面架构策略为 \`single-spa\`。`,
      });
    },
    [isLiveModel, promptMissingModelConfig, runAgentStream]
  );

  const handleSaveVault = async (
    cfg: ByokProviderConfig,
    opts?: { editingModelId?: string; setAsDefault?: boolean }
  ) => {
    const isLocal = isLocalCliProvider(cfg.provider);
    const hasSavedCloudKey = Boolean(
      (vaultStatus.savedModels || []).some((m) => !isLocalCliProvider(m.provider)) ||
        (vaultStatus.configured &&
          vaultStatus.provider &&
          !isLocalCliProvider(vaultStatus.provider))
    );
    if (!isLocal && !cfg.apiKey.trim() && !hasSavedCloudKey) {
      throw new Error('请填写 API Key 后再保存');
    }
    const res = await fetch('/api/settings/byok', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...cfg,
        ...(opts?.editingModelId ? { editingModelId: opts.editingModelId } : {}),
        ...(typeof opts?.setAsDefault === 'boolean' ? { setAsDefault: opts.setAsDefault } : {}),
      }),
    });
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error('会话已失效，请重新认证后再保存');
    }
    const json = (await res.json().catch(() => ({}))) as {
      vault?: ByokVaultStatus;
      error?: string;
      hint?: string;
    };
    if (res.ok && json.vault && json.vault.configured) {
      setVaultStatus(json.vault);
      setByok({
        provider: json.vault.provider || cfg.provider,
        model: json.vault.model || cfg.model,
        baseUrl: json.vault.baseUrl || '',
        apiKey: '',
        visionSupported: json.vault.visionOverride,
      });
      const normBase = (u?: string) => (u || '').trim().replace(/\/+$/, '').toLowerCase();
      const targetModelName = isLocal
        ? cfg.model.trim() || LOCAL_CLI_DEFAULT_MODEL
        : cfg.model.trim();
      const nextSavedList = json.vault.savedModels || [];
      const matchedSavedProfile = nextSavedList.find(
        (m) =>
          m.provider === cfg.provider &&
          m.model.trim() === targetModelName &&
          (isLocal || normBase(m.baseUrl) === normBase(cfg.baseUrl))
      );
      const savedProfile =
        matchedSavedProfile ||
        (json.vault.activeModelId
          ? nextSavedList.find((m) => m.id === json.vault!.activeModelId)
          : undefined) || {
          id: `${cfg.provider}::${targetModelName}`,
          provider: cfg.provider,
          model: targetModelName,
          baseUrl: isLocal ? undefined : cfg.baseUrl,
        };
      const savedOptionLabel = formatSavedModelOptionLabel(
        savedProfile,
        nextSavedList.length > 0 ? nextSavedList : [savedProfile],
        'zh'
      );
      notify(
        isLocalCliProvider(savedProfile.provider)
          ? `已启用本地 CLI：${savedOptionLabel}`
          : `已保存模型配置：${savedOptionLabel}`
      );
    } else {
      const saveErr = new Error(json.error || '配置保存失败') as Error & { hint?: string };
      if (typeof json.hint === 'string' && json.hint.trim()) {
        saveErr.hint = json.hint.trim();
      }
      throw saveErr;
    }
  };

  const handleClearVault = async (): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch('/api/settings/byok', { method: 'DELETE' });
      if (res.status === 401) {
        handleUnauthorized();
        return { ok: false, error: '会话已失效，请重新认证后再保存' };
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        const errMsg = errJson.error || '清除模型配置失败';
        notify(errMsg);
        return { ok: false, error: errMsg };
      }
      setVaultStatus({ configured: false });
      setByok(DEFAULT_BYOK);
      notify('已清除模型配置');
      return { ok: true };
    } catch {
      const errMsg = '清除模型配置失败';
      notify(errMsg);
      return { ok: false, error: errMsg };
    }
  };

  // Switch cleanly between strictly user-saved models stored in the workspace vault
  const handleSelectSavedModel = useCallback(
    async (modelId: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch('/api/settings/byok', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId }),
        });
        if (res.status === 401) {
          handleUnauthorized();
          return { ok: false, error: '会话已失效，请重新认证后再保存' };
        }
        const json = (await res.json().catch(() => ({}))) as {
          vault?: ByokVaultStatus;
          error?: string;
        };
        if (res.ok && json.vault && json.vault.configured && json.vault.provider) {
          setVaultStatus(json.vault);
          setByok({
            provider: json.vault.provider,
            model: json.vault.model || '',
            baseUrl: json.vault.baseUrl || '',
            apiKey: '',
            visionSupported: json.vault.visionOverride,
          });
          const nextSavedList = json.vault.savedModels || [];
          const activatedProfile =
            (json.vault.activeModelId
              ? nextSavedList.find((m) => m.id === json.vault!.activeModelId)
              : undefined) || {
              id: json.vault.activeModelId || `${json.vault.provider}::${json.vault.model || ''}`,
              provider: json.vault.provider,
              model: json.vault.model || '',
              baseUrl: json.vault.baseUrl,
            };
          const switchedLabel = formatSavedModelOptionLabel(
            activatedProfile,
            nextSavedList.length > 0 ? nextSavedList : [activatedProfile],
            'zh'
          );
          notify(`已切换模型：${switchedLabel}`);
          return { ok: true };
        }
        const errMsg = json.error || '切换模型失败';
        notify(errMsg);
        return { ok: false, error: errMsg };
      } catch {
        const errMsg = '切换模型失败，请检查网络连接';
        notify(errMsg);
        return { ok: false, error: errMsg };
      }
    },
    [handleUnauthorized, notify]
  );

  const handleUpdateModelRouting = useCallback(
    async (patch: {
      fastModelId?: string | null;
      flagshipModelId?: string | null;
      autoFailoverEnabled?: boolean;
    }): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch('/api/settings/byok', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ routing: patch }),
        });
        if (res.status === 401) {
          handleUnauthorized();
          return { ok: false, error: '会话已失效，请重新认证后再保存' };
        }
        const json = (await res.json().catch(() => ({}))) as {
          vault?: ByokVaultStatus;
          error?: string;
        };
        if (res.ok && json.vault) {
          setVaultStatus(json.vault);
          notify('已更新任务模型分配');
          return { ok: true };
        }
        const errMsg = json.error || '更新任务模型分配失败';
        notify(errMsg);
        return { ok: false, error: errMsg };
      } catch {
        const errMsg = '更新任务模型分配失败，请检查网络连接';
        notify(errMsg);
        return { ok: false, error: errMsg };
      }
    },
    [handleUnauthorized, notify]
  );

  const handleDeleteSavedModel = useCallback(
    async (modelId: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch(`/api/settings/byok?modelId=${encodeURIComponent(modelId)}`, {
          method: 'DELETE',
        });
        if (res.status === 401) {
          handleUnauthorized();
          return { ok: false, error: '会话已失效，请重新认证后再保存' };
        }
        const json = (await res.json().catch(() => ({}))) as {
          vault?: ByokVaultStatus;
          error?: string;
        };
        if (res.ok && json.vault) {
          setVaultStatus(json.vault);
          if (json.vault.configured && json.vault.provider) {
            setByok({
              provider: json.vault.provider,
              model: json.vault.model || '',
              baseUrl: json.vault.baseUrl || '',
              apiKey: '',
              visionSupported: json.vault.visionOverride,
            });
          } else {
            setByok(DEFAULT_BYOK);
          }
          notify('已移除该模型配置');
          return { ok: true };
        }
        const errMsg = json.error || '移除模型失败';
        notify(errMsg);
        return { ok: false, error: errMsg };
      } catch {
        const errMsg = '移除模型失败，请检查网络连接';
        notify(errMsg);
        return { ok: false, error: errMsg };
      }
    },
    [handleUnauthorized, notify]
  );

  const activeProvider = vaultStatus.provider || byok.provider;
  const activeSavedList = vaultStatus.savedModels || [];
  const activeModelIdentity = isLiveModel
    ? (vaultStatus.activeModelId
        ? activeSavedList.find((m) => m.id === vaultStatus.activeModelId)
        : undefined) || {
        id: vaultStatus.activeModelId || `${activeProvider}::${(vaultStatus.model || byok.model || '').trim()}`,
        provider: activeProvider,
        model: vaultStatus.model || byok.model,
        baseUrl: vaultStatus.baseUrl || byok.baseUrl,
      }
    : null;
  const activeIdentityList =
    activeModelIdentity && activeSavedList.length === 0 ? [activeModelIdentity] : activeSavedList;
  const activeModelName = activeModelIdentity
    ? formatActiveModelTriggerLabel(activeModelIdentity, activeIdentityList, locale)
    : '';
  const activeModelTooltip = activeModelIdentity
    ? formatModelRoutingTooltipSummary(
        activeModelIdentity,
        activeIdentityList,
        {
          fastModelId: vaultStatus.fastModelId,
          flagshipModelId: vaultStatus.flagshipModelId,
        },
        locale
      )
    : '';

  const openDesignSystemModal = useCallback(
    (item: DesignSystemCatalogItem, initialTab: DesignSystemModalTab = 'specimen') => {
      const safeTab: DesignSystemModalTab =
        initialTab === 'edit' && !canWriteDesignSystem ? 'specimen' : initialTab;
      if (!previewDsStateRef.current) {
        pushNextUrlSyncRef.current = true;
      }
      setPreviewDsState({ item, initialTab: safeTab });
    },
    [canWriteDesignSystem]
  );

  const handlePreviewDsTabChange = useCallback((nextTab: DesignSystemModalTab) => {
    setPreviewDsState((curr) =>
      curr && curr.initialTab !== nextTab ? { ...curr, initialTab: nextTab } : curr
    );
  }, []);

  const applyDesignSystemToActive = useCallback(
    (slug: string, label?: string) => {
      if (!activeProjectId) return;
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权更改项目设计规范');
        return;
      }
      const trimmedSlug = slug.trim();
      if (trimmedSlug) {
        void fetchDesignSystemBundle(trimmedSlug, { forceActive: true });
      }
      const currentProj = activeProjectRef.current;
      const hasProtoNow = Boolean(
        currentProj &&
          (Object.keys(currentProj.files || {}).length > 0 || (currentProj.screenCount ?? 0) > 0)
      );
      void mutateAndPersistProject(activeProjectId, (latest) => ({
        ...latest,
        stageSync: prepareStageSyncBeforeDesignSystemMutation(latest, trimmedSlug || slug),
        productGraph: {
          ...latest.productGraph,
          designSystemSlug: trimmedSlug || slug,
          designSystemLocked: true,
          tweaks: applyDesignTweaksPatch(
            latest.productGraph.tweaks,
            {
              densityScale: latest.productGraph.tweaks.densityScale,
              fontMood: 'design-system',
              darkMode: false,
              themePolarity: 'auto',
            },
            { replaceOptionalIfOmitted: true }
          ),
        },
      }));
      const dsDisplayName =
        label || formatDesignSystemFullName(trimmedSlug || slug, catalog?.designSystems);
      notify(
        hasProtoNow
          ? `已应用设计规范：${dsDisplayName}（原型配色与字体已实时生效）`
          : `已应用设计规范：${dsDisplayName}`
      );
    },
    [
      activeProjectId,
      canWriteProject,
      catalog?.designSystems,
      fetchDesignSystemBundle,
      mutateAndPersistProject,
      notify,
    ]
  );

  const handleDuplicateDesignSystem = useCallback(
    async (source: DesignSystemCatalogItem) => {
      if (!canWriteDesignSystem) {
        notify('当前角色无权创建或复制自定义设计规范');
        return;
      }
      if (duplicatingDsRef.current) return;
      duplicatingDsRef.current = true;
      try {
        const res = await fetch('/api/assets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cloneFromSlug: source.slug }),
        });
        const json = (await res.json().catch(() => null)) as {
          designSystem?: DesignSystemCatalogItem;
          catalog?: AssetCatalog;
          error?: string;
        } | null;
        if (res.status === 401) {
          handleUnauthorized('请先登录或解锁工作空间后再复制或编辑设计规范');
          return;
        }
        if (!res.ok || !json?.designSystem) {
          notify(json?.error || `复制设计规范失败 (HTTP ${res.status})`);
          return;
        }
        if (json.catalog) {
          setCatalog(json.catalog);
        } else {
          void refreshCatalog();
        }
        const activeProj = activeProjectRef.current;
        if (activeProj && canWriteProject) {
          applyDesignSystemToActive(json.designSystem.slug, json.designSystem.name);
        } else if (!activeProj) {
          setHeroSelectedDs(json.designSystem.slug);
          setHeroDsLocked(true);
        }
        setPreviewDsState({ item: json.designSystem, initialTab: 'edit' });
        notify(`已复制为自建规范「${json.designSystem.name}」`);
      } catch (err) {
        notify(err instanceof Error ? err.message : '复制设计规范失败');
      } finally {
        duplicatingDsRef.current = false;
      }
    },
    [
      applyDesignSystemToActive,
      canWriteDesignSystem,
      canWriteProject,
      handleUnauthorized,
      notify,
      refreshCatalog,
    ]
  );

  // Pure, non-destructive view switch across the 3 stages (NEVER auto-runs AI or overwrites artifacts)
  const handleChangeStage = useCallback(
    (nextStage: StageMode) => {
      if (!activeProjectId) return;
      markProjectUrlNavOverride(activeProjectId, { stage: true });
      if (nextStage === 'sketch') {
        flushOffstageSketchOpsRef.current?.(activeProjectId);
      }
      void mutateAndPersistProject(activeProjectId, (latest) =>
        latest.activeStage === nextStage ? latest : { ...latest, activeStage: nextStage }
      );
    },
    [activeProjectId, markProjectUrlNavOverride, mutateAndPersistProject]
  );

  // Explicit user-triggered forward / sync: Stage 1 (想法) -> Stage 2 (草图)
  const handleSyncSketchFromIdea = useCallback(async () => {
    if (!activeProjectId) return;
    if (abortControllerRef.current) {
      notify('已有任务正在运行，请等待完成或先点击停止');
      return;
    }
    if (!isLiveModel) {
      promptMissingModelConfig('生成或同步草图');
      return;
    }
    flushOffstageSketchOpsRef.current?.(activeProjectId);
    const currentBeforeSync = projectsRef.current.find((p) => p.id === activeProjectId);
    if (currentBeforeSync?.listSummaryOnly) {
      await hydrateSummaryProject(activeProjectId);
    }
    const { ok, project: latest } = await mutateAndPersistProject(activeProjectId, (curr) => ({
      ...curr,
      activeStage: 'sketch',
    }));
    if (!ok || !latest) return;

    const isEnNow = localeRef.current === 'en';
    const wf = evaluateStageWorkflow(latest);
    const activeTension = latest.productGraph.tensionCards.find(
      (t) => t.id === latest.productGraph.activeTensionId
    );
    const scopeText =
      wf.currentIdeaSnapshot.scopeLabels.length > 0
        ? isEnNow
          ? `, feature modules: "${wf.currentIdeaSnapshot.scopeLabels.join(', ')}"`
          : `，产品功能：「${wf.currentIdeaSnapshot.scopeLabels.join('、')}」`
        : '';

    const wfDirective = buildWireframePromptDirective(
      latest.productGraph.wireframeTemplateSlug,
      latest.productGraph.wireframeConfig,
      localeRef.current
    );

    if (wf.hasSketch) {
      const changeSummary =
        wf.sketchIdeaChanges.length > 0
          ? isEnNow
            ? wf.sketchIdeaChanges.map((c) => translateUiText(c, 'en')).join(', ')
            : wf.sketchIdeaChanges.join('、')
          : isEnNow
            ? 'product brief'
            : '产品方案';
      notify('正在按新想法更新草图...');
      await runAgentStream(latest, {
        stageOverride: 'sketch',
        syncSource: 'idea',
        displayContent: isEnNow
          ? `Sync wireframe from updated Brief (${changeSummary})`
          : `按最新想法（${changeSummary}）同步更新草图`,
        prompt: isEnNow
          ? `I updated ${changeSummary} in Stage 1 Brief. Strictly follow the latest product brief${activeTension ? `, primary direction "${activeTension.title}"` : ''}${scopeText}, and update the low-fidelity wireframe on the sketch canvas (${wfDirective}; update the sketch canvas only and do NOT generate HTML; use English labels in the wireframe).`
          : `我已返回「1 想法」修改了${changeSummary}。请严格依据最新定稿的产品简报${activeTension ? `、主方向「${activeTension.title}」` : ''}${scopeText}，按以下线框配置同步更新草图画布中的低保真线框结构（${wfDirective}；仅更新草图画布，不要生成 HTML）。`,
      });
    } else {
      notify('正在绘制线框草图...');
      await runAgentStream(latest, {
        stageOverride: 'sketch',
        syncSource: 'initial',
        displayContent: isEnNow
          ? 'Generate wireframe from Brief'
          : '按想法方案绘制线框草图',
        prompt: isEnNow
          ? `Strictly follow the finalized product brief${activeTension ? `, primary direction "${activeTension.title}"` : ''}${scopeText}, and draw a clear low-fidelity wireframe structure on the sketch canvas (${wfDirective}; update the sketch canvas only and do NOT generate HTML; use English labels in the wireframe).`
          : `请严格结合已定稿的产品简报${activeTension ? `、主方向「${activeTension.title}」` : ''}${scopeText}，按以下线框配置在草图画布绘制清晰的低保真线框结构（${wfDirective}；仅更新草图画布，不要生成 HTML）。`,
      });
    }
  }, [activeProjectId, hydrateSummaryProject, isLiveModel, mutateAndPersistProject, notify, promptMissingModelConfig, runAgentStream]);

  const buildPrototypeArchDirective = (
    proj: ProjectRecord,
    hasExisting: boolean,
    syncFrom: 'idea' | 'sketch',
    loc: UiLocale = 'zh'
  ): string => {
    const isEnDir = loc === 'en';
    const explicitArch = normalizePrototypeArchitecture(
      proj.productGraph.prototypeConfig?.architecture
    );
    const sketchScreens =
      syncFrom === 'sketch' ? countSketchScreenFrames(proj.sketchSceneJson) : 0;
    const effectiveArch = resolveEffectivePrototypeArchitecture(
      proj.productGraph,
      sketchScreens
    );
    const fileCount = Object.keys(proj.files || {}).length;
    const entryFp = resolveEntryScreenFilePath(proj);
    if (effectiveArch === 'single-spa') {
      if (hasExisting && fileCount >= 2) {
        return explicitArch === 'single-spa'
          ? isEnDir
            ? ` (Architecture is set to Single-Page SPA: consolidate screens into in-page transitions inside ${entryFp} and call delete_html on redundant pages with zero broken links)`
            : `（当前页面架构已设为单文件 SPA，请将各页内容整合进入口页 ${entryFp} 的页内交互切换，并调用 delete_html 清理多余独立页面，确保零断链）`
          : syncFrom === 'sketch'
            ? isEnDir
              ? ` (Wireframe is now single-screen: consolidate screens into in-page transitions inside ${entryFp} and call delete_html on redundant pages with zero broken links)`
              : `（当前草图已收敛为单屏布局，请将各页内容整合进入口页 ${entryFp} 的页内交互切换，并调用 delete_html 清理多余独立页面，确保零断链）`
            : '';
      }
      return isEnDir
        ? ' (Organize strictly as a single-file interactive SPA in the entry screen using in-page views/tabs/drawers/modals without extra .html files)'
        : '（严格按单文件可交互 SPA 组织在入口页内，通过页内视图/标签/抽屉/弹窗切换，不拆分为多余 .html 文件）';
    }
    if (effectiveArch === 'multi-page') {
      if (!hasExisting || explicitArch === 'multi-page') {
        return isEnDir
          ? ' (Split into standalone self-contained .html pages linked via data-nav-target)'
          : '（按多页面流程拆分为多个独立自包含 .html 页面，并使用 data-nav-target 串联完整互跳）';
      }
      return '';
    }
    return hasExisting
      ? ''
      : isEnDir
        ? ' (Organize naturally as single-page or multi-page based on product complexity)'
        : '（按产品复杂度自然组织为单页或多页）';
  };

  // Explicit user-triggered forward / sync: Stage 1 (想法) -> Stage 3 (原型)
  const handleSyncPrototypeFromIdea = useCallback(async () => {
    if (!activeProjectId) return;
    if (abortControllerRef.current) {
      notify('已有任务正在运行，请等待完成或先点击停止');
      return;
    }
    if (!isLiveModel) {
      promptMissingModelConfig('生成或同步原型');
      return;
    }
    const currentBeforeSync = projectsRef.current.find((p) => p.id === activeProjectId);
    if (currentBeforeSync?.listSummaryOnly) {
      await hydrateSummaryProject(activeProjectId);
    }
    const { ok, project: latest } = await mutateAndPersistProject(activeProjectId, (curr) => ({
      ...curr,
      activeStage: 'prototype',
    }));
    if (!ok || !latest) return;

    const isEnNow = localeRef.current === 'en';
    const wf = evaluateStageWorkflow(latest);
    const activeTension = latest.productGraph.tensionCards.find(
      (t) => t.id === latest.productGraph.activeTensionId
    );
    const scopeText =
      wf.currentIdeaSnapshot.scopeLabels.length > 0
        ? isEnNow
          ? `, feature modules "${wf.currentIdeaSnapshot.scopeLabels.join(', ')}"`
          : `、产品功能「${wf.currentIdeaSnapshot.scopeLabels.join('、')}」`
        : '';

    const dsDisplayName = formatDesignSystemFullName(
      latest.productGraph.designSystemSlug,
      catalog?.designSystems,
      localeRef.current
    );
    const archDirective = buildPrototypeArchDirective(
      latest,
      wf.hasPrototype,
      'idea',
      localeRef.current
    );

    if (wf.hasPrototype) {
      const onlyDesignSystemChanged =
        wf.prototypeIdeaChanges.length === 0 &&
        !wf.prototypeStaleFromIdea &&
        wf.prototypeDesignSystemChanged;
      if (onlyDesignSystemChanged) {
        const screenList = Object.keys(latest.files).join(isEnNow ? ', ' : '、');
        notify('正在按新规范重绘原型...');
        await runAgentStream(latest, {
          stageOverride: 'prototype',
          syncSource: 'idea',
          displayContent: isEnNow
            ? `Restyle prototype screens with "${dsDisplayName}"`
            : `按「${dsDisplayName}」设计规范重绘原型`,
          prompt: isEnNow
            ? `I switched the project's visual design system to "${dsDisplayName}". Preserve all existing prototype screens (${screenList}), information architecture, domain copy, sample records, cross-page navigation, and interactive JS handlers 1:1, and thoroughly restyle every screen's CSS tokens (:root), secondary brand colors, hardcoded hexes, card/button borders & elevation shadows, border radii, and typography pairings to faithfully match the "${dsDisplayName}" design system${archDirective}. Inspect sibling screens via read_html before editing so every screen stays cohesive.`
            : `我已将项目视觉设计规范切换为「${dsDisplayName}」。请在完整保留现有全部原型页面（当前已有：${screenList}）的页面结构、业务文案、数据与全部交互脚本逻辑的前提下，对每一页的 CSS 变量（:root）、衍生强调色与底色、遗留硬编码色值、按钮与卡片边框/阴影质感、圆角层级以及中英文字体栈按「${dsDisplayName}」设计规范进行一致性重绘${archDirective}（多页时请先通过 read_html 读取各兄弟页面再逐页更新，确保全站视觉与交互完全统一）。`,
        });
        return;
      }
      const changeSummary =
        wf.prototypeIdeaChanges.length > 0
          ? isEnNow
            ? wf.prototypeIdeaChanges.map((c) => translateUiText(c, 'en')).join(', ')
            : wf.prototypeIdeaChanges.join('、')
          : isEnNow
            ? 'design system & product spec'
            : '视觉规范与产品方案';
      notify('正在按新想法更新原型...');
      await runAgentStream(latest, {
        stageOverride: 'prototype',
        syncSource: 'idea',
        displayContent: isEnNow
          ? `Sync prototype from updated Brief (${changeSummary})`
          : `按最新想法（${changeSummary}）同步更新原型`,
        prompt: isEnNow
          ? `I updated ${changeSummary} in Stage 1 Brief. Strictly follow the latest product brief${activeTension ? `, primary direction "${activeTension.title}"` : ''}${scopeText}, and the "${dsDisplayName}" design system to update existing prototype screens (${Object.keys(latest.files).join(', ')})${archDirective}, keeping every button and interaction live.`
          : `我已修改「1 想法」中的${changeSummary}。请严格依据最新的产品简报${activeTension ? `、主方向「${activeTension.title}」` : ''}${scopeText}与「${dsDisplayName}」设计规范，同步更新现有原型页面（当前已有：${Object.keys(latest.files).join('、')}）${archDirective}，保证页面完整可演示且所有按钮真实可交互。`,
      });
    } else {
      notify('正在生成原型...');
      await runAgentStream(latest, {
        stageOverride: 'prototype',
        syncSource: 'idea',
        displayContent: isEnNow
          ? 'Skip wireframe and generate interactive prototype from Brief'
          : '跳过草图，按想法方案直接生成可交互原型',
        prompt: isEnNow
          ? `Strictly follow the finalized product brief${activeTension ? `, primary direction "${activeTension.title}"` : ''}${scopeText}, and the "${dsDisplayName}" design system to build a presentation-ready, fully interactive HTML5 prototype${archDirective} with zero dead links.`
          : `请严格基于已定稿的产品简报${activeTension ? `、主方向「${activeTension.title}」` : ''}${scopeText}与「${dsDisplayName}」设计规范，编写一套可直接对外演示、交互完整、所有按钮均真实可响应的 HTML5 可交互原型${archDirective}，严禁出现空链接或跳转至宿主首页的标签。`,
      });
    }
  }, [activeProjectId, catalog?.designSystems, hydrateSummaryProject, isLiveModel, mutateAndPersistProject, notify, promptMissingModelConfig, runAgentStream]);

  // Explicit user-triggered forward / sync: Stage 2 (草图) -> Stage 3 (原型)
  const handleSyncPrototypeFromSketch = useCallback(
    async (payload?: {
      pngBase64?: string;
      elementCount?: number;
      scene?: ExcalidrawSketchScene;
    }) => {
      if (!activeProjectId) return;
      if (abortControllerRef.current) {
        notify('已有任务正在运行，请等待完成或先点击停止');
        return;
      }
      if (!isLiveModel) {
        promptMissingModelConfig('将草图转为原型');
        return;
      }
      const currentBeforeSync = projectsRef.current.find((p) => p.id === activeProjectId);
      if (currentBeforeSync?.listSummaryOnly) {
        await hydrateSummaryProject(activeProjectId);
      }
      const serializedFromCanvas = payload?.scene
        ? serializeExcalidrawSketchScene(payload.scene)
        : undefined;
      const { ok, project: latest } = await mutateAndPersistProject(
        activeProjectId,
        (curr) => {
          const nextSketchJson = serializedFromCanvas ?? curr.sketchSceneJson;
          const nextSync =
            serializedFromCanvas && serializedFromCanvas !== curr.sketchSceneJson
              ? isRawSketchSkeleton(curr.sketchSceneJson) &&
                areSketchScenesEquivalent(curr.sketchSceneJson, serializedFromCanvas)
                ? reconcileSketchHydrationSync(curr, serializedFromCanvas)
                : prepareStageSyncBeforeSketchMutation(curr, serializedFromCanvas)
              : curr.stageSync;
          return {
            ...curr,
            activeStage: 'prototype',
            sketchSceneJson: nextSketchJson,
            stageSync: nextSync,
          };
        },
        serializedFromCanvas ? { forceKeys: ['sketchSceneJson', 'stageSync'] } : undefined
      );
      if (!ok || !latest) return;

      const wf = evaluateStageWorkflow(latest);
      const count = payload?.elementCount ?? wf.sketchElementCount;
      const activeTension = latest.productGraph.tensionCards.find(
        (t) => t.id === latest.productGraph.activeTensionId
      );
      const syncSource: StageSyncSource = !wf.hasPrototype
        ? 'initial'
        : wf.prototypeStaleFromIdea
          ? 'idea-and-sketch'
          : 'sketch';

      const isEnNow = localeRef.current === 'en';
      const dsDisplayName = formatDesignSystemFullName(
        latest.productGraph.designSystemSlug,
        catalog?.designSystems,
        localeRef.current
      );
      const archDirective = buildPrototypeArchDirective(
        latest,
        wf.hasPrototype,
        'sketch',
        localeRef.current
      );

      if (wf.hasPrototype) {
        notify('正在按最新草图更新原型...');
        await runAgentStream(latest, {
          stageOverride: 'prototype',
          syncSource,
          sketchPngBase64: payload?.pngBase64,
          displayContent: isEnNow
            ? wf.prototypeStaleFromIdea
              ? `Sync prototype from latest Brief & wireframe (${count} ${count === 1 ? 'element' : 'elements'})`
              : `Sync prototype from latest wireframe (${count} ${count === 1 ? 'element' : 'elements'})`
            : wf.prototypeStaleFromIdea
              ? `按最新想法与草图（${count} 元素）同步更新原型`
              : `按最新草图（${count} 元素）同步更新原型`,
          prompt: isEnNow
            ? `I updated the Stage 2 wireframe (${count} elements)${wf.prototypeStaleFromIdea ? ` and Stage 1 Brief (${wf.prototypeIdeaChanges.map((c) => translateUiText(c, 'en')).join(', ')})` : ''}. Align existing prototype screens (${Object.keys(latest.files).join(', ')}) with the latest wireframe layout, product brief${activeTension ? `, primary direction "${activeTension.title}"` : ''}, and "${dsDisplayName}" design system${archDirective}, keeping all interactions live.`
            : `我已修改「2 草图」线框（当前包含 ${count} 个元素）${wf.prototypeStaleFromIdea ? `及「1 想法」（${wf.prototypeIdeaChanges.join('、')}）` : ''}。请对照最新草图结构、产品简报${activeTension ? `、主方向「${activeTension.title}」` : ''}与「${dsDisplayName}」设计规范，同步更新现有原型页面（${Object.keys(latest.files).join('、')}）${archDirective}，确保布局与草图一致且所有交互完整可用。`,
        });
      } else {
        notify('正在按草图生成原型...');
        await runAgentStream(latest, {
          stageOverride: 'prototype',
          syncSource: 'initial',
          sketchPngBase64: payload?.pngBase64,
          displayContent: isEnNow
            ? `Generate interactive prototype from wireframe (${count} ${count === 1 ? 'element' : 'elements'})`
            : `按草图（${count} 元素）生成可交互原型`,
          prompt: isEnNow
            ? `Strictly follow the Excalidraw wireframe structure (${count} elements), product brief${activeTension ? `, primary direction "${activeTension.title}"` : ''}, and "${dsDisplayName}" design system to build a presentation-ready, fully interactive HTML5 prototype${archDirective}.`
            : `请严格对照包含 ${count} 个元素的 Excalidraw 草图结构，并结合最新产品简报${activeTension ? `、主方向「${activeTension.title}」` : ''}与「${dsDisplayName}」设计规范，构建为一套可直接对外演示、交互完整、所有按钮均真实可响应的 HTML5 可交互原型${archDirective}。`,
        });
      }
    },
    [activeProjectId, catalog?.designSystems, hydrateSummaryProject, isLiveModel, mutateAndPersistProject, notify, promptMissingModelConfig, runAgentStream]
  );

  // Execute a 1-click Chat Handoff Card proposed by the Agent when user requested cross-stage work
  const handleExecuteStageProposal = useCallback(
    async (turnId: string, proposal: StageActionProposal) => {
      if (!activeProjectId) return;
      if (abortControllerRef.current) {
        notify('已有任务正在运行，请等待完成或先点击停止');
        return;
      }
      if (!isLiveModel) {
        promptMissingModelConfig('执行此建议操作');
        return;
      }
      // Flush any dirty sketch strokes before switching stages
      await flushPendingLocalChanges();

      const { ok, project: updatedProj } = await mutateAndPersistProject(
        activeProjectId,
        (curr) => ({
          ...curr,
          activeStage: proposal.targetStage,
          messages: curr.messages.map((m) =>
            m.id === turnId && m.stageProposal
              ? { ...m, stageProposal: { ...m.stageProposal, executed: true } }
              : m
          ),
        }),
        { forceKeys: ['activeStage', 'messages'] }
      );
      if (!ok || !updatedProj) return;

      const wf = evaluateStageWorkflow(updatedProj);
      let resolvedSyncSource = proposal.syncSource;
      if (!resolvedSyncSource && proposal.actionKind !== 'edit') {
        if (proposal.targetStage === 'sketch') {
          resolvedSyncSource = wf.hasSketch ? 'idea' : 'initial';
        } else if (proposal.targetStage === 'prototype') {
          resolvedSyncSource = !wf.hasPrototype
            ? wf.hasSketch && !wf.sketchStaleFromIdea
              ? 'initial'
              : 'idea'
            : wf.prototypeStaleFromSketch && wf.prototypeStaleFromIdea
              ? 'idea-and-sketch'
              : wf.prototypeStaleFromSketch
                ? 'sketch'
                : 'idea';
        }
      }

      notify(`已切至「${STAGE_META[proposal.targetStage].shortTitle}」，正在执行...`);
      const rawDisplayContent = proposal.displayPrompt || proposal.buttonLabel;
      await runAgentStream(updatedProj, {
        stageOverride: proposal.targetStage,
        syncSource: resolvedSyncSource,
        displayContent:
          localeRef.current === 'en'
            ? translateUiText(rawDisplayContent, 'en')
            : rawDisplayContent,
        prompt: proposal.followUpPrompt,
      });
    },
    [
      activeProjectId,
      flushPendingLocalChanges,
      isLiveModel,
      mutateAndPersistProject,
      notify,
      promptMissingModelConfig,
      runAgentStream,
    ]
  );

  const refreshActiveProjectComments = useCallback(
    async (projectId: string) => {
      if (abortControllerRef.current) return;
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/comments`, {
          cache: 'no-store',
        });
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        if (!res.ok) return;
        const json = (await res.json()) as {
          comments?: ProjectCommentRecord[];
          updatedAt?: string;
        };
        if (Array.isArray(json.comments)) {
          const freshComments = json.comments;
          const freshUpdatedAt =
            typeof json.updatedAt === 'string' && json.updatedAt ? json.updatedAt : undefined;
          const freshUpdatedMs = parseProjectUpdatedAtMs(freshUpdatedAt);
          const freshJson = JSON.stringify(freshComments);
          updateProjectsState((prev) => {
            let changed = false;
            const next = prev.map((p) => {
              if (p.id !== projectId) return p;
              const prevUpdatedMs = parseProjectUpdatedAtMs(p.updatedAt);
              const shouldAdvanceUpdatedAt =
                Boolean(freshUpdatedAt) &&
                freshUpdatedAt !== p.updatedAt &&
                Number.isFinite(freshUpdatedMs) &&
                (!Number.isFinite(prevUpdatedMs) || freshUpdatedMs > prevUpdatedMs);
              if (JSON.stringify(p.comments) === freshJson && !shouldAdvanceUpdatedAt) return p;
              changed = true;
              return {
                ...p,
                comments: freshComments,
                ...(shouldAdvanceUpdatedAt && freshUpdatedAt ? { updatedAt: freshUpdatedAt } : {}),
              };
            });
            return changed ? next : prev;
          });
        }
      } catch {
        // ignore transient network failures on background focus sync
      }
    },
    [handleUnauthorized, markProjectUrlNavOverride, updateProjectsState]
  );
  refreshActiveProjectCommentsRef.current = refreshActiveProjectComments;

  const refreshActiveProject = useCallback(
    async (projectId: string, opts?: { notifyResult?: boolean; lite?: boolean }) => {
      if (abortControllerRef.current) {
        if (!opts?.lite) void ensureProjectVersionsHydrated(projectId);
        return;
      }
      const useLite = Boolean(opts?.lite);
      const workspaceEpochAtStart = workspaceLoadEpochRef.current;
      refreshVersionsInFlightRef.current += 1;
      setRefreshingVersions(true);
      try {
        if (canWriteProject) {
          await flushPendingLocalChanges();
        }
        if (
          abortControllerRef.current ||
          workspaceLoadEpochRef.current !== workspaceEpochAtStart
        ) {
          return;
        }
        const seqBefore = projectMutationSeqRef.current.get(projectId) || 0;
        const prevProj = projectsRef.current.find((p) => p.id === projectId);
        const prevVerFingerprints = new Map(
          (prevProj?.versions || []).map((v) => [
            v.id,
            `${v.label}|${v.branchName}|${Boolean(v.pinned)}|${v.note || ''}|${v.filePath}`,
          ])
        );
        const meRefreshPromise =
          authMode === 'accounts'
            ? fetch('/api/auth/me', { cache: 'no-store' })
                .then((r) => (r.ok ? r.json() : null))
                .catch(() => null)
            : Promise.resolve(null);
        const [res, meJson] = await Promise.all([
          fetch(`/api/projects/${encodeURIComponent(projectId)}${useLite ? '?lite=1' : ''}`, {
            cache: 'no-store',
          }),
          meRefreshPromise as Promise<{
            user?: AuthUser | null;
            workspaces?: WorkspaceSummary[];
          } | null>,
        ]);
        if (workspaceLoadEpochRef.current !== workspaceEpochAtStart) return;
        if (meJson) {
          if (meJson.user !== undefined) setUser(meJson.user);
          if (Array.isArray(meJson.workspaces)) setWorkspaces(meJson.workspaces);
        }
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        if (!res.ok) {
          if (opts?.notifyResult) {
            notify(
              res.status === 404
                ? '该项目已不存在或您已失去访问权限'
                : '同步最新快照失败，请稍后重试'
            );
          }
          return;
        }
        const json = (await res.json()) as { project?: ProjectRecord };
        if (
          !json.project ||
          abortControllerRef.current ||
          workspaceLoadEpochRef.current !== workspaceEpochAtStart ||
          (projectMutationSeqRef.current.get(projectId) || 0) !== seqBefore
        ) {
          return;
        }
        const fresh = json.project;
        const currentBeforeMerge = projectsRef.current.find((p) => p.id === projectId);
        const mergedFreshForHydrationCheck = useLite
          ? preserveHydratedVersionContents(currentBeforeMerge, fresh)
          : fresh;
        const mergedStillHasOmitted =
          useLite && hasOmittedVersionContent(mergedFreshForHydrationCheck);
        lastPersistedSketchByProjectRef.current.set(projectId, fresh.sketchSceneJson || '');
        updateProjectsState((prev) =>
          prev.map((p) => {
            if (p.id !== projectId) return p;
            const keepScreen =
              p.activeScreenFilePath && p.activeScreenFilePath in (fresh.files || {})
                ? p.activeScreenFilePath
                : fresh.activeScreenFilePath;
            const mergedProj = useLite ? preserveHydratedVersionContents(p, fresh) : fresh;
            return {
              ...mergedProj,
              activeStage: p.activeStage,
              activeScreenFilePath: keepScreen,
            };
          })
        );
        if (!useLite || !mergedStillHasOmitted) {
          hydratedVersionProjectIdsRef.current.add(projectId);
        } else {
          hydratedVersionProjectIdsRef.current.delete(projectId);
          if (versionsOpenRef.current && activeProjectIdRef.current === projectId) {
            void ensureProjectVersionsHydrated(projectId);
          }
        }
        if (opts?.notifyResult) {
          const freshVersions = fresh.versions || [];
          const freshIds = new Set(freshVersions.map((v) => v.id));
          let addedCount = 0;
          let updatedCount = 0;
          for (const v of freshVersions) {
            const prevFp = prevVerFingerprints.get(v.id);
            if (prevFp === undefined) {
              addedCount += 1;
            } else if (
              prevFp !==
              `${v.label}|${v.branchName}|${Boolean(v.pinned)}|${v.note || ''}|${v.filePath}`
            ) {
              updatedCount += 1;
            }
          }
          let removedCount = 0;
          for (const prevId of prevVerFingerprints.keys()) {
            if (!freshIds.has(prevId)) removedCount += 1;
          }
          const parts: string[] = [];
          if (addedCount > 0) parts.push(`新增 ${addedCount} 个`);
          if (updatedCount > 0) parts.push(`更新 ${updatedCount} 个`);
          if (removedCount > 0) parts.push(`移除 ${removedCount} 个`);
          notify(
            parts.length > 0
              ? `已同步团队最新快照（${parts.join('，')}）`
              : '已是最新版本状态'
          );
        }
      } catch {
        if (opts?.notifyResult) {
          notify('网络异常，同步最新快照失败');
        }
      } finally {
        refreshVersionsInFlightRef.current = Math.max(0, refreshVersionsInFlightRef.current - 1);
        if (refreshVersionsInFlightRef.current === 0) {
          setRefreshingVersions(false);
        }
      }
    },
    [authMode, canWriteProject, ensureProjectVersionsHydrated, flushPendingLocalChanges, handleUnauthorized, notify, updateProjectsState]
  );
  refreshActiveProjectRef.current = refreshActiveProject;

  const collabTransportRef = useRef<'ws' | 'sse' | 'connecting' | 'offline'>('offline');
  const lastFocusCommentRefreshAtRef = useRef(0);
  const pendingOffstageSketchOpsRef = useRef<{
    projectId: string;
    elementsById: Map<string, SketchCrdtElement>;
    appStateVisual?: Record<string, unknown>;
  } | null>(null);
  const offstageSketchFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushPendingOffstageSketchOps = useCallback(
    (onlyProjectId?: string) => {
      if (offstageSketchFlushTimerRef.current) {
        clearTimeout(offstageSketchFlushTimerRef.current);
        offstageSketchFlushTimerRef.current = null;
      }
      const pending = pendingOffstageSketchOpsRef.current;
      if (!pending || (onlyProjectId && pending.projectId !== onlyProjectId)) return;
      pendingOffstageSketchOpsRef.current = null;
      if (pending.elementsById.size === 0 && !pending.appStateVisual) return;
      const patches = Array.from(pending.elementsById.values());
      canvasAuthoredSketchJsonByProjectRef.current.delete(pending.projectId);
      updateProjectsState((prev) => {
        let changed = false;
        const next = prev.map((p) => {
          if (p.id !== pending.projectId) return p;
          const mergedJson = applySketchElementPatchesCrdt(
            p.sketchSceneJson,
            patches,
            pending.appStateVisual
          ).json;
          if (mergedJson === p.sketchSceneJson) return p;
          changed = true;
          return { ...p, sketchSceneJson: mergedJson };
        });
        return changed ? next : prev;
      });
    },
    [updateProjectsState]
  );
  flushOffstageSketchOpsRef.current = flushPendingOffstageSketchOps;

  // Flush any buffered off-stage remote sketch deltas immediately when entering Stage 2 or switching projects
  useEffect(() => {
    if (stage === 'sketch') {
      flushPendingOffstageSketchOps(activeProjectId ?? undefined);
    }
  }, [stage, activeProjectId, flushPendingOffstageSketchOps]);

  useEffect(() => {
    return () => {
      if (offstageSketchFlushTimerRef.current) {
        clearTimeout(offstageSketchFlushTimerRef.current);
        offstageSketchFlushTimerRef.current = null;
      }
    };
  }, []);

  const lastHomeFocusSyncAtRef = useRef(0);
  const prevActiveViewForHomeSyncRef = useRef(activeView);
  const refreshHomeProjectSummariesSilently = useCallback(async () => {
    if (abortControllerRef.current || pageUnloadingRef.current) return;
    if (authRequired && !userRef.current) return;
    const epochAtStart = workspaceLoadEpochRef.current;
    const refreshSeq = ++homeSummaryRefreshSeqRef.current;
    const structSeqAtStart = projectListStructureSeqRef.current;
    try {
      const res = await fetch('/api/projects?lite=1&summary=1&includeTrashCount=1', {
        cache: 'no-store',
      });
      if (
        epochAtStart !== workspaceLoadEpochRef.current ||
        refreshSeq !== homeSummaryRefreshSeqRef.current
      ) {
        return;
      }
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (!res.ok) return;
      const json = (await res.json().catch(() => null)) as {
        projects?: ProjectRecord[];
        trashedCount?: number;
      } | null;
      if (
        !Array.isArray(json?.projects) ||
        epochAtStart !== workspaceLoadEpochRef.current ||
        refreshSeq !== homeSummaryRefreshSeqRef.current
      ) {
        return;
      }
      if (typeof json.trashedCount === 'number') {
        setTrashedCount(json.trashedCount);
      }
      const serverList = json.projects;
      let staleOpenIdsToRefresh: string[] = [];
      updateProjectsState((prev) => {
        const res = mergeRefreshedProjectSummaries(prev, serverList, {
          inFlightPatchCountByProject: inFlightPatchCountByProjectRef.current,
          openProjectIds: openProjectIdsRef.current,
          requestStartMutationSeq: structSeqAtStart,
          locallyAddedAtSeqByProject: locallyAddedAtSeqByProjectRef.current,
          locallyDeletedAtSeqByProject: locallyDeletedAtSeqByProjectRef.current,
        });
        staleOpenIdsToRefresh = res.staleOpenIdsToRefresh;
        return res.projects;
      });
      for (const pid of staleOpenIdsToRefresh) {
        void refreshActiveProjectRef.current?.(pid, { lite: !versionsOpenRef.current });
      }
    } catch {
      // ignore transient network errors during passive Home focus sync
    }
  }, [authRequired, handleUnauthorized, updateProjectsState]);

  // Quietly refresh passive Home/All Projects list on window focus / tab visibility (and upon returning from a project workspace) so edits in another tab promote immediately
  useEffect(() => {
    const cameFromProject =
      prevActiveViewForHomeSyncRef.current !== 'home' && activeView === 'home';
    prevActiveViewForHomeSyncRef.current = activeView;
    if (activeView !== 'home') return;
    const runThrottledSync = () => {
      const now = Date.now();
      if (now - lastHomeFocusSyncAtRef.current < 800) return;
      lastHomeFocusSyncAtRef.current = now;
      void refreshHomeProjectSummariesSilently();
    };
    if (cameFromProject) {
      runThrottledSync();
    }
    const onFocus = () => {
      runThrottledSync();
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      runThrottledSync();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [activeView, refreshHomeProjectSummariesSilently]);

  // Quietly refresh guest share comments (and full version tree while Version Modal is open) on window focus
  useEffect(() => {
    if (activeView !== 'project' || !activeProjectId) return;
    const onFocus = () => {
      if (versionsOpen) {
        void refreshActiveProject(activeProjectId);
        return;
      }
      const now = Date.now();
      // When live WebSocket already delivers real-time comment_sync, throttle focus polling to 15s
      if (
        collabTransportRef.current === 'ws' &&
        now - lastFocusCommentRefreshAtRef.current < 15_000
      ) {
        return;
      }
      lastFocusCommentRefreshAtRef.current = now;
      void refreshActiveProjectComments(activeProjectId);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [activeView, activeProjectId, versionsOpen, refreshActiveProject, refreshActiveProjectComments]);

  // Real-time multi-user collaboration (WebSocket with seamless SSE+POST fallback):
  // live cursors, presence avatars, CRDT sketch sync, project/comment sync & instant notifications.
  const collab = useProjectCollaboration({
    enabled:
      activeView === 'project' &&
      Boolean(activeProject) &&
      (!user?.workspaceId || activeProject?.workspaceId === user.workspaceId) &&
      (!authRequired || Boolean(user && !user.isGuest)),
    workspaceId: user?.workspaceId ?? null,
    projectId: activeView === 'project' && activeProject ? activeProject.id : null,
    stage,
    screenFilePath: activeProject?.activeScreenFilePath,
    onRemoteSketchOps: (delta) => {
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      if (sketchRemoteApplierRef.current) {
        // Mounted Stage 2 Excalidraw canvas coalesces streaming ops once per animation frame
        // (and defers until local drag ends so viewport pan/zoom/drags never hitch).
        sketchRemoteApplierRef.current({ ...delta, batchFrame: true });
        return;
      }
      // User is on Stage 1 or Stage 3 while peers draw on Stage 2:
      // explicit replaceAll applies immediately; streaming element deltas coalesce into a CvRDT
      // Map ref and flush lazily after 1.2s (or immediately upon entering Stage 2) so Stage 1/3
      // NEVER suffer 20Hz React re-renders from teammates drawing on Stage 2!
      if (delta.replaceAll) {
        if (pendingOffstageSketchOpsRef.current?.projectId === targetId) {
          pendingOffstageSketchOpsRef.current = null;
        }
        if (offstageSketchFlushTimerRef.current) {
          clearTimeout(offstageSketchFlushTimerRef.current);
          offstageSketchFlushTimerRef.current = null;
        }
        canvasAuthoredSketchJsonByProjectRef.current.delete(targetId);
        const incomingDeltaJson = JSON.stringify({
          type: 'excalidraw',
          version: 2,
          source: 'hidesign/sketch',
          elements: mergeSketchElementsCrdt([], delta.elements),
          ...(delta.appStateVisual ? { appState: delta.appStateVisual } : {}),
        });
        updateProjectsState((prev) =>
          prev.map((p) =>
            p.id === targetId ? { ...p, sketchSceneJson: incomingDeltaJson } : p
          )
        );
        return;
      }

      if (
        pendingOffstageSketchOpsRef.current &&
        pendingOffstageSketchOpsRef.current.projectId !== targetId
      ) {
        flushPendingOffstageSketchOps();
      }
      let bucket = pendingOffstageSketchOpsRef.current;
      if (!bucket) {
        bucket = {
          projectId: targetId,
          elementsById: new Map<string, SketchCrdtElement>(),
        };
        pendingOffstageSketchOpsRef.current = bucket;
      }
      for (let i = 0; i < delta.elements.length; i += 1) {
        const rawEl = delta.elements[i] as SketchCrdtElement | undefined;
        if (!rawEl || typeof rawEl.id !== 'string' || !rawEl.id) continue;
        const prevEl = bucket.elementsById.get(rawEl.id);
        bucket.elementsById.set(
          rawEl.id,
          prevEl ? mergeCrdtSketchElementOrSlimPatch(prevEl, rawEl) : rawEl
        );
      }
      if (delta.appStateVisual) {
        bucket.appStateVisual = {
          ...(bucket.appStateVisual || {}),
          ...delta.appStateVisual,
        };
      }
      if (offstageSketchFlushTimerRef.current) {
        clearTimeout(offstageSketchFlushTimerRef.current);
      }
      offstageSketchFlushTimerRef.current = setTimeout(() => {
        flushPendingOffstageSketchOps(targetId);
      }, 1200);
    },
    onRemoteProjectSync: ({ projectId, project: incomingFullProject, projectPatch, updatedAt, changedKeys }) => {
      if (abortControllerRef.current) return;
      if (
        changedKeys &&
        changedKeys.length > 0 &&
        changedKeys.every((k) => k === 'activeStage' || k === 'activeScreenFilePath')
      ) {
        return;
      }
      if ((inFlightPatchCountByProjectRef.current.get(projectId) || 0) > 0) {
        deferredRemoteRefreshProjectIdsRef.current.add(projectId);
        return;
      }
      const existingBeforeSync = projectsRef.current.find((p) => p.id === projectId);
      const effectiveIncomingUpdatedAt =
        updatedAt || incomingFullProject?.updatedAt || projectPatch?.updatedAt;
      if (
        existingBeforeSync?.updatedAt &&
        effectiveIncomingUpdatedAt &&
        Date.parse(effectiveIncomingUpdatedAt) < Date.parse(existingBeforeSync.updatedAt)
      ) {
        return;
      }
      const remoteProj: ProjectRecord | undefined =
        incomingFullProject ??
        (projectPatch && existingBeforeSync
          ? ({ ...existingBeforeSync, ...projectPatch } as ProjectRecord)
          : undefined);
      if (!remoteProj) {
        void refreshActiveProject(projectId);
        return;
      }
      const sketchTouched =
        !changedKeys ||
        changedKeys.length === 0 ||
        changedKeys.includes('sketchSceneJson') ||
        changedKeys.includes('sketchElementPatches') ||
        changedKeys.includes('replaceSketchScene');
      const isSketchOnlySync = Boolean(
        changedKeys &&
          changedKeys.length > 0 &&
          changedKeys.every(
            (k) =>
              k === 'sketchSceneJson' ||
              k === 'sketchElementPatches' ||
              k === 'sketchAppStateVisual' ||
              k === 'stageSync'
          )
      );
      const isExplicitSketchReplace = Boolean(
        changedKeys?.includes('replaceSketchScene') ||
          (changedKeys?.includes('backupServerBeforeOverwrite') &&
            changedKeys?.includes('sketchSceneJson'))
      );
      if (sketchTouched) {
        lastPersistedSketchByProjectRef.current.set(projectId, remoteProj.sketchSceneJson || '');
        if (pendingOffstageSketchOpsRef.current?.projectId === projectId) {
          if (isExplicitSketchReplace) {
            pendingOffstageSketchOpsRef.current = null;
            if (offstageSketchFlushTimerRef.current) {
              clearTimeout(offstageSketchFlushTimerRef.current);
              offstageSketchFlushTimerRef.current = null;
            }
          } else {
            flushPendingOffstageSketchOps(projectId);
          }
        }
      }
      // If user is currently on Stage 2 with a mounted Excalidraw canvas and sketch changed remotely,
      // reconcile smoothly through `applyRemoteSketchOps` so viewport zoom/pan & active drags are NEVER interrupted!
      let reconciledMountedSketchJson: string | null = null;
      let deferredMountedSketchReconcile = false;
      if (
        sketchTouched &&
        activeProjectIdRef.current === projectId &&
        sketchRemoteApplierRef.current
      ) {
        const parsedRemote = parseSketchWorkspaceDocument(remoteProj.sketchSceneJson).scene;
        const reconciled = sketchRemoteApplierRef.current({
          elements: (parsedRemote.elements || []) as SketchCrdtDeltaPayload['elements'],
          ...(parsedRemote.appState
            ? { appStateVisual: parsedRemote.appState as Record<string, unknown> }
            : {}),
          ...(isExplicitSketchReplace ? { replaceAll: true } : {}),
        });
        if (!reconciled && !isExplicitSketchReplace) {
          if (isSketchOnlySync) {
            // Local user is actively gesturing — deferred flush will reconcile & sync host state cleanly on gesture end
            return;
          }
          // Non-sketch fields (e.g. title/files/comments) still sync, while preserving current
          // `p.sketchSceneJson` so we never trigger a stale `applyExternalScene` wipeout mid-drag!
          deferredMountedSketchReconcile = true;
        } else if (reconciled) {
          reconciledMountedSketchJson = serializeSketchSceneCached(reconciled);
          canvasAuthoredSketchJsonByProjectRef.current.set(projectId, reconciledMountedSketchJson);
        }
      }
      const versionsTouched = Boolean(incomingFullProject || (projectPatch && 'versions' in projectPatch));
      const syncedHasOmittedVersions = versionsTouched
        ? hasOmittedVersionContent(preserveHydratedVersionContents(existingBeforeSync, remoteProj))
        : false;
      updateProjectsState((prev) => {
        let changed = false;
        const next = prev.map((p) => {
          if (p.id !== projectId) return p;
          const mergedRemote = versionsTouched
            ? preserveHydratedVersionContents(p, remoteProj)
            : (() => {
                const patched = { ...p, ...(projectPatch || {}) } as ProjectRecord;
                const stageSyncTouched = Boolean(
                  changedKeys?.some(
                    (k) =>
                      k === 'stageSync' ||
                      k === 'productGraph' ||
                      k === 'sketchSceneJson' ||
                      k === 'sketchElementPatches' ||
                      k === 'sketchAppStateVisual'
                  )
                );
                if (projectPatch && stageSyncTouched && !('stageSync' in projectPatch)) {
                  delete patched.stageSync;
                }
                if (
                  projectPatch &&
                  changedKeys?.includes('shareConfig') &&
                  !('shareConfig' in projectPatch)
                ) {
                  delete patched.shareConfig;
                }
                if (
                  projectPatch &&
                  changedKeys?.includes('resourceLock') &&
                  !('resourceLock' in projectPatch)
                ) {
                  delete patched.resourceLock;
                }
                return patched;
              })();
          const keepScreen =
            p.activeScreenFilePath && p.activeScreenFilePath in (mergedRemote.files || {})
              ? p.activeScreenFilePath
              : mergedRemote.activeScreenFilePath;
          const nextSketchJson =
            !sketchTouched || deferredMountedSketchReconcile
              ? p.sketchSceneJson
              : reconciledMountedSketchJson !== null
                ? reconciledMountedSketchJson
                : isExplicitSketchReplace
                  ? remoteProj.sketchSceneJson
                  : mergeSketchSceneJsonCrdt(p.sketchSceneJson, remoteProj.sketchSceneJson);
          if (
            isSketchOnlySync &&
            nextSketchJson === p.sketchSceneJson &&
            JSON.stringify(mergedRemote.stageSync ?? null) === JSON.stringify(p.stageSync ?? null)
          ) {
            const incomingMs = parseProjectUpdatedAtMs(effectiveIncomingUpdatedAt);
            const prevMs = parseProjectUpdatedAtMs(p.updatedAt);
            if (
              effectiveIncomingUpdatedAt &&
              effectiveIncomingUpdatedAt !== p.updatedAt &&
              Number.isFinite(incomingMs) &&
              (!Number.isFinite(prevMs) || incomingMs > prevMs)
            ) {
              changed = true;
              return { ...p, updatedAt: effectiveIncomingUpdatedAt };
            }
            return p;
          }
          changed = true;
          return {
            ...mergedRemote,
            ...(effectiveIncomingUpdatedAt ? { updatedAt: effectiveIncomingUpdatedAt } : {}),
            sketchSceneJson: nextSketchJson,
            activeStage: p.activeStage,
            activeScreenFilePath: keepScreen,
          };
        });
        return changed ? next : prev;
      });
      if (syncedHasOmittedVersions) {
        hydratedVersionProjectIdsRef.current.delete(projectId);
        if (versionsOpenRef.current && activeProjectIdRef.current === projectId) {
          void ensureProjectVersionsHydrated(projectId);
        }
      }
    },
    onRemoteCommentSync: ({ projectId, comments, updatedAt }) => {
      updateProjectsState((prev) =>
        prev.map((p) =>
          p.id === projectId
            ? {
                ...p,
                comments,
                ...(updatedAt ? { updatedAt } : {}),
              }
            : p
        )
      );
    },
    onRemoteProjectDeleted: (deletedId) => {
      updateProjectsState((prev) => prev.filter((p) => p.id !== deletedId));
      setQueuedItems((prev) => prev.filter((q) => q.projectId !== deletedId));
      closeProjectTab(deletedId);
      notify('该项目已被空间成员删除');
    },
    onRealtimeNotification: (notification, unreadCount) => {
      setIncomingNotification({ notification, unreadCount });
      notify(notification.title);
      if (notification.type === 'role_changed' || notification.type === 'member_added') {
        scheduleSilentAuthRefresh();
      }
    },
    onRoleUpdated: (payload) => {
      setUser((prev) => {
        if (!prev || prev.workspaceId !== payload.workspaceId) return prev;
        return {
          ...prev,
          role: payload.role,
          ...(typeof payload.isWorkspaceOwner === 'boolean'
            ? { isWorkspaceOwner: payload.isWorkspaceOwner }
            : {}),
        };
      });
      scheduleSilentAuthRefresh();
    },
    onAccessRevoked: (message) => {
      notify(message || '你的空间权限已变更，正在同步最新状态');
      void loadWorkspaceData();
    },
    onWorkspaceResourcesUpdated: (payload) => {
      if (user?.workspaceId && payload.workspaceId !== user.workspaceId) return;
      void refreshWorkspaceResources(activeProjectIdRef.current, { force: true });
      void refreshCatalog();
    },
    onReconnected: (projectId) => {
      void refreshActiveProject(projectId, { lite: !versionsOpenRef.current });
    },
    onHello: ({ projectId, latestProjectUpdatedAt }) => {
      if (!latestProjectUpdatedAt) return;
      if ((inFlightPatchCountByProjectRef.current.get(projectId) || 0) > 0) return;
      const existing = projectsRef.current.find((p) => p.id === projectId);
      if (
        existing?.updatedAt &&
        Date.parse(latestProjectUpdatedAt) > Date.parse(existing.updatedAt)
      ) {
        void refreshActiveProject(projectId, { lite: !versionsOpenRef.current });
      }
    },
  });
  collabTransportRef.current = collab.transport;
  collabClientIdRef.current = collab.clientId;

  // Keep local @mention member directory synced when teammates update their profile name/avatar live
  useEffect(() => {
    if (!collab.peers.length) return;
    setWorkspaceMembers((prev) => {
      if (prev.length === 0) return prev;
      let changed = false;
      const peerByUserId = new Map(collab.peers.map((peer) => [peer.userId, peer] as const));
      const next = prev.map((member) => {
        const peer = peerByUserId.get(member.userId);
        if (!peer) return member;
        const nextName = peer.userName || member.name;
        const nextAvatar = peer.avatarUrl;
        if (member.name !== nextName || member.avatarUrl !== nextAvatar) {
          changed = true;
          return { ...member, name: nextName, avatarUrl: nextAvatar };
        }
        return member;
      });
      return changed ? next : prev;
    });
  }, [collab.peers]);

  const handleRealtimeNotificationReceived = useCallback(
    (notification: NotificationRecord) => {
      if (notification.type === 'role_changed' || notification.type === 'member_added') {
        scheduleSilentAuthRefresh();
      }
    },
    [scheduleSilentAuthRefresh]
  );

  const handleWorkspaceNotificationSync = useCallback(
    (evt: NotificationWorkspaceSyncEvent) => {
      if (evt.deletedWorkspaceId) {
        const currentWsId = user?.workspaceId;
        if (currentWsId && evt.deletedWorkspaceId === currentWsId) {
          notify('当前工作空间已变更或已被移除，正在自动切换至可用空间');
          void loadWorkspaceData();
          return;
        }
        setWorkspaces((prev) => prev.filter((w) => w.id !== evt.deletedWorkspaceId));
        scheduleSilentAuthRefresh();
      }
      if (evt.renamedWorkspaceId && evt.workspaceName) {
        const nextName = evt.workspaceName;
        setUser((prev) =>
          prev && prev.workspaceId === evt.renamedWorkspaceId
            ? { ...prev, workspaceName: nextName }
            : prev
        );
        setWorkspaces((prev) =>
          prev.map((w) => (w.id === evt.renamedWorkspaceId ? { ...w, name: nextName } : w))
        );
      }
      if (
        evt.resourcesUpdatedWorkspaceId &&
        (!user?.workspaceId || evt.resourcesUpdatedWorkspaceId === user.workspaceId)
      ) {
        void refreshWorkspaceResources(activeProjectIdRef.current, { force: true });
        void refreshCatalog();
      }
    },
    [
      loadWorkspaceData,
      notify,
      refreshCatalog,
      refreshWorkspaceResources,
      scheduleSilentAuthRefresh,
      user?.workspaceId,
    ]
  );

  // In `none` and unlocked `password` modes (where accounts-only `<NotificationBell>` is unmounted),
  // subscribe via the cross-tab shared SSE coordinator so `/resources` and Home views live-update
  // immediately when `/api/mcp` (`push_workspace_component`) or another tab/teammate mutates resources.
  const workspaceNotifSyncRef = useRef(handleWorkspaceNotificationSync);
  workspaceNotifSyncRef.current = handleWorkspaceNotificationSync;
  useEffect(() => {
    if (authMode === 'accounts') return;
    if (authRequired && !user) return;
    const streamUserId = user?.id || 'local-studio';
    const streamWsId = user?.workspaceId || 'ws-demo';
    return subscribeSharedNotificationStream({
      userId: streamUserId,
      workspaceId: streamWsId,
      onMessage: (rawData) => {
        try {
          const msg = JSON.parse(rawData) as { type?: string; workspaceId?: string };
          if (msg.type === 'workspace_resources_updated' && msg.workspaceId) {
            workspaceNotifSyncRef.current({
              resourcesUpdatedWorkspaceId: msg.workspaceId,
            });
          }
        } catch {
          // ignore malformed SSE frame
        }
      },
    });
  }, [authMode, authRequired, user]);

  const handleNavigateNotification = useCallback(
    async (ntf: NotificationRecord) => {
      // Cross-workspace notification: switch workspace first, then jump once projects load
      if (ntf.workspaceId && user?.workspaceId && ntf.workspaceId !== user.workspaceId) {
        if (user.authSource === 'proxy') {
          notify('反向代理 SSO 会话不支持跨空间切换，请通过上游身份网关切换空间');
          return;
        }
        pendingNotificationNavRef.current = ntf;
        await handleQuickSwitchWorkspace(ntf.workspaceId);
        return;
      }
      if (ntf.projectId) {
        let targetProj = projectsRef.current.find((p) => p.id === ntf.projectId);
        if (!targetProj) {
          // Project may have been created by a teammate after this client initially loaded Home
          try {
            const res = await fetch(
              `/api/projects/${encodeURIComponent(ntf.projectId)}?lite=1`,
              { cache: 'no-store' }
            );
            if (res.status === 401) {
              handleUnauthorized();
              return;
            }
            if (res.ok) {
              const json = (await res.json().catch(() => ({}))) as { project?: ProjectRecord };
              if (json.project) {
                targetProj = json.project;
                lastPersistedSketchByProjectRef.current.set(
                  json.project.id,
                  json.project.sketchSceneJson || ''
                );
                updateProjectsState((prev) =>
                  prev.some((p) => p.id === json.project!.id) ? prev : [json.project!, ...prev]
                );
              }
            }
          } catch {
            // fall through to not-found notice
          }
          if (!targetProj) {
            notify('关联项目已不存在或已被删除');
            return;
          }
        } else if (targetProj.listSummaryOnly) {
          const hydratedTarget = await hydrateSummaryProject(targetProj.id);
          if (hydratedTarget) {
            targetProj = hydratedTarget;
          }
        } else {
          // Refresh stale project/comments BEFORE opening & setting focusCommentId so
          // ProjectRightWorkspace never drops a newly-posted comment pin on frame 0!
          const missingScreen = Boolean(
            ntf.screenFilePath && !(ntf.screenFilePath in (targetProj.files || {}))
          );
          const missingComment = Boolean(
            ntf.commentId && !targetProj.comments.some((c) => c.id === ntf.commentId)
          );
          if (missingScreen) {
            try {
              const res = await fetch(
                `/api/projects/${encodeURIComponent(targetProj.id)}?lite=1`,
                { cache: 'no-store' }
              );
              if (res.status === 401) {
                handleUnauthorized();
                return;
              }
              if (res.status === 404) {
                notify('关联项目已不存在或已被删除');
                return;
              }
              if (res.ok) {
                const json = (await res.json().catch(() => ({}))) as { project?: ProjectRecord };
                if (json.project) {
                  const merged = preserveHydratedVersionContents(targetProj, json.project);
                  targetProj = merged;
                  updateProjectsState((prev) =>
                    prev.map((p) => (p.id === merged.id ? merged : p))
                  );
                }
              }
            } catch {
              // continue with local copy
            }
          } else if (missingComment) {
            try {
              const res = await fetch(
                `/api/projects/${encodeURIComponent(targetProj.id)}/comments`,
                { cache: 'no-store' }
              );
              if (res.status === 401) {
                handleUnauthorized();
                return;
              }
              if (res.status === 404) {
                notify('关联项目已不存在或已被删除');
                return;
              }
              if (res.ok) {
                const json = (await res.json().catch(() => ({}))) as {
                  comments?: ProjectCommentRecord[];
                  updatedAt?: string;
                };
                if (Array.isArray(json.comments)) {
                  const freshComments = json.comments;
                  const freshUpdatedAt =
                    typeof json.updatedAt === 'string' && json.updatedAt
                      ? json.updatedAt
                      : undefined;
                  const freshUpdatedMs = parseProjectUpdatedAtMs(freshUpdatedAt);
                  const curUpdatedMs = parseProjectUpdatedAtMs(targetProj.updatedAt);
                  const shouldAdvanceUpdatedAt =
                    Boolean(freshUpdatedAt) &&
                    freshUpdatedAt !== targetProj.updatedAt &&
                    Number.isFinite(freshUpdatedMs) &&
                    (!Number.isFinite(curUpdatedMs) || freshUpdatedMs > curUpdatedMs);
                  targetProj = {
                    ...targetProj,
                    comments: freshComments,
                    ...(shouldAdvanceUpdatedAt && freshUpdatedAt
                      ? { updatedAt: freshUpdatedAt }
                      : {}),
                  };
                  updateProjectsState((prev) =>
                    prev.map((p) => {
                      if (p.id !== targetProj!.id) return p;
                      const prevMs = parseProjectUpdatedAtMs(p.updatedAt);
                      const advancePrev =
                        Boolean(freshUpdatedAt) &&
                        freshUpdatedAt !== p.updatedAt &&
                        Number.isFinite(freshUpdatedMs) &&
                        (!Number.isFinite(prevMs) || freshUpdatedMs > prevMs);
                      return {
                        ...p,
                        comments: freshComments,
                        ...(advancePrev && freshUpdatedAt ? { updatedAt: freshUpdatedAt } : {}),
                      };
                    })
                  );
                }
              }
            } catch {
              // continue with local copy
            }
          }
        }
        const targetScreen =
          ntf.screenFilePath && ntf.screenFilePath in (targetProj.files || {})
            ? ntf.screenFilePath
            : targetProj.activeScreenFilePath;
        if (ntf.commentId || ntf.screenFilePath) {
          updateProjectsState((prev) =>
            prev.map((p) =>
              p.id === targetProj!.id
                ? {
                    ...p,
                    activeStage: 'prototype',
                    activeScreenFilePath: targetScreen,
                  }
                : p
            )
          );
        }
        openProjectTab(targetProj.id);
        setMobilePane('canvas');
        if (ntf.commentId) {
          if (targetProj.comments.some((c) => c.id === ntf.commentId)) {
            setFocusCommentId(ntf.commentId);
          } else {
            notify('该批注已被删除或不存在');
          }
        }
        return;
      }
      if (ntf.type === 'member_added' || ntf.type === 'role_changed') {
        setAuthModalOpen(true);
      }
    },
    [
      handleQuickSwitchWorkspace,
      handleUnauthorized,
      hydrateSummaryProject,
      notify,
      openProjectTab,
      updateProjectsState,
      user?.authSource,
      user?.workspaceId,
    ]
  );

  const activeWorkflow = useMemo(
    () => (activeProject ? evaluateStageWorkflow(activeProject) : null),
    [activeProject]
  );
  const visibleActiveProject = activeView === 'project' ? activeProject : null;
  let activeCanvasSyncedSketchJson: string | null = null;
  if (activeProject) {
    const trackedCanvasJson = canvasAuthoredSketchJsonByProjectRef.current.get(activeProject.id);
    if (trackedCanvasJson !== undefined) {
      if (trackedCanvasJson === (activeProject.sketchSceneJson || '')) {
        activeCanvasSyncedSketchJson = trackedCanvasJson;
      } else {
        canvasAuthoredSketchJsonByProjectRef.current.delete(activeProject.id);
      }
    }
  }

  const effectiveChatByok = useMemo(
    () => ({
      ...byok,
      provider: vaultStatus.provider || byok.provider,
      model: vaultStatus.model || byok.model,
      apiKey: isLiveModel ? 'vault-configured' : '',
    }),
    [byok, vaultStatus.provider, vaultStatus.model, isLiveModel]
  );

  const openCritiqueCount = useMemo(
    () =>
      activeProject
        ? activeProject.listSummaryOnly && typeof activeProject.openCritiqueCountSummary === 'number'
          ? activeProject.openCritiqueCountSummary
          : activeProject.critiques.filter((c) => !c.resolved).length
        : 0,
    [activeProject]
  );

  const handleClearQuote = useCallback(() => setQuotedContext(null), []);
  const handleSetQuote = useCallback((q: string) => setQuotedContext(q), []);
  const handleCollapseChat = useCallback(() => {
    if (isMobileViewportRef.current) {
      setMobilePane('canvas');
      return;
    }
    setChatCollapsed(true);
  }, []);
  const handleExpandChat = useCallback(() => {
    setChatCollapsed(false);
    if (isMobileViewportRef.current) {
      setMobilePane('chat');
    }
  }, []);
  const handleViewStageOnCanvas = useCallback(
    (nextStage: StageMode) => {
      handleChangeStage(nextStage);
      setMobilePane('canvas');
    },
    [handleChangeStage]
  );
  const handleChatExecuteStageProposal = useCallback(
    (turnId: string, proposal: StageActionProposal) => {
      void handleExecuteStageProposal(turnId, proposal);
    },
    [handleExecuteStageProposal]
  );
  const handleChatSelectDesignSystem = useCallback(
    (slug: string) => {
      const found = findDesignSystemBySlug(slug, catalog?.designSystems);
      applyDesignSystemToActive(slug, found?.name);
    },
    [catalog?.designSystems, applyDesignSystemToActive]
  );
  const handleChatOpenDesignSystemPreview = useCallback(
    (slug: string) => {
      const found = findDesignSystemBySlug(slug, catalog?.designSystems);
      if (found) openDesignSystemModal(found, 'specimen');
    },
    [catalog?.designSystems, openDesignSystemModal]
  );
  const handleChatOpenDesignSystemEdit = useCallback(
    (slug: string) => {
      const found = findDesignSystemBySlug(slug, catalog?.designSystems);
      if (found) openDesignSystemModal(found, 'edit');
    },
    [catalog?.designSystems, openDesignSystemModal]
  );
  const handleOpenCreateDesignSystem = useCallback(() => {
    if (!canWriteDesignSystem) {
      notify('当前角色为只读权限（查看者），无权新建品牌规范');
      return;
    }
    setCreateDsOpen(true);
  }, [canWriteDesignSystem, notify]);
  const handleOpenExtractUrlDesignSystem = useCallback(() => {
    if (!canWriteDesignSystem) {
      notify('当前角色为只读权限（查看者），无权从网址提炼设计规范');
      return;
    }
    setExtractUrlDsOpen(true);
  }, [canWriteDesignSystem, notify]);
  const handleOpenImportDesignSystem = useCallback(() => {
    if (!canWriteDesignSystem) {
      notify('当前角色为只读权限（查看者），无权导入设计规范');
      return;
    }
    setImportDsOpen(true);
  }, [canWriteDesignSystem, notify]);
  const handleOpenSubscriptionsModal = useCallback(() => {
    void refreshDesignSystemSubscriptions();
    setSubscriptionsModalOpen(true);
  }, [refreshDesignSystemSubscriptions]);
  const handleOpenBrandAssetsModal = useCallback(
    (opts?: {
      activeTargetTag?: string;
      onApplyAsset?: (asset: WorkspaceBrandAssetRecord) => void;
    }) => {
      void refreshBrandAssets();
      setBrandAssetsModalState({
        open: true,
        activeTargetTag: opts?.activeTargetTag,
        onApplyAsset: opts?.onApplyAsset,
      });
    },
    [refreshBrandAssets]
  );
  const handleOpenHomeBrandAssetsModal = useCallback(() => {
    handleOpenBrandAssetsModal();
  }, [handleOpenBrandAssetsModal]);
  const handleUploadBrandAsset = useCallback(
    async (input: {
      kind: WorkspaceBrandAssetKind;
      name: string;
      dataUrl: string;
      fontFamily?: string;
      fontWeight?: string;
    }) => {
      if (!canWriteDesignSystem) {
        notify('当前角色无权上传工作空间品牌资产');
        throw new Error('当前角色无权上传工作空间品牌资产');
      }
      const res = await fetch('/api/workspace/brand-assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (res.status === 401) {
        handleUnauthorized();
        throw new Error('会话已失效或尚未解锁，请重新认证');
      }
      const json = (await res.json().catch(() => ({}))) as {
        asset?: WorkspaceBrandAssetRecord;
        error?: string;
      };
      if (!res.ok || !json.asset) {
        const errMsg = json.error || '上传品牌资产失败';
        throw new Error(errMsg);
      }
      setBrandAssets((prev) => [json.asset!, ...prev.filter((a) => a.id !== json.asset!.id)]);
      notify(`已上传品牌资产「${json.asset.name}」`);
    },
    [canWriteDesignSystem, handleUnauthorized, notify]
  );
  const handleDeleteBrandAsset = useCallback(
    async (assetId: string) => {
      if (!canWriteDesignSystem) {
        notify('当前角色无权删除工作空间品牌资产');
        throw new Error('当前角色无权删除工作空间品牌资产');
      }
      const res = await fetch(`/api/workspace/brand-assets/${encodeURIComponent(assetId)}`, {
        method: 'DELETE',
      });
      if (res.status === 401) {
        handleUnauthorized();
        throw new Error('会话已失效或尚未解锁，请重新认证');
      }
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(json.error || '删除品牌资产失败');
      }
      setBrandAssets((prev) => prev.filter((a) => a.id !== assetId));
      notify('已删除品牌资产');
    },
    [canWriteDesignSystem, handleUnauthorized, notify]
  );

  const canManageOfficialLock = useMemo(() => {
    if (authMode !== 'accounts' || !user) return true;
    if (isEffectiveWorkspaceOwner(user.role, { isWorkspaceOwner: user.isWorkspaceOwner })) {
      return true;
    }
    return (WORKSPACE_ROLE_RANK[user.role || 'viewer'] || 0) >= WORKSPACE_ROLE_RANK.admin;
  }, [authMode, user]);

  const handleEnsureDesignSystemTokens = useCallback(
    (slug: string) => {
      const clean = (slug || '').trim();
      if (!clean || Object.prototype.hasOwnProperty.call(tokensBySlug, clean)) return;
      void fetch(`/api/assets?tokens=${encodeURIComponent(clean)}`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((json: { tokens?: Record<string, string> } | null) => {
          if (json?.tokens) {
            setTokensBySlug((prev) => mergeSettledDesignTokens(prev, [clean], json.tokens));
          }
        })
        .catch(() => undefined);
    },
    [tokensBySlug]
  );

  const handleCreateWorkspaceResource = useCallback(
    async (payload: CreateOrUpdateResourcePayload): Promise<WorkspaceResourceRecord> => {
      const res = await fetch('/api/resources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        handleUnauthorized();
        throw new Error('会话已失效或尚未解锁，请重新认证');
      }
      const json = (await res.json().catch(() => ({}))) as {
        resource?: WorkspaceResourceRecord;
        error?: string;
      };
      if (!res.ok || !json.resource) {
        throw new Error(json.error || '添加设计资源失败');
      }
      setWorkspaceResources((prev) => [
        json.resource!,
        ...prev.filter((r) => r.id !== json.resource!.id),
      ]);
      notify(`已入库设计资源「${json.resource.name}」`);
      return json.resource;
    },
    [handleUnauthorized, notify]
  );

  const handleUpdateWorkspaceResource = useCallback(
    async (
      resourceId: string,
      patch: Partial<CreateOrUpdateResourcePayload> & {
        deprecated?: boolean;
        promoteToWorkspace?: boolean;
        clearDarkVariant?: boolean;
      }
    ): Promise<WorkspaceResourceRecord> => {
      const res = await fetch(`/api/resources/${encodeURIComponent(resourceId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (res.status === 401) {
        handleUnauthorized();
        throw new Error('会话已失效或尚未解锁，请重新认证');
      }
      const json = (await res.json().catch(() => ({}))) as {
        resource?: WorkspaceResourceRecord;
        error?: string;
      };
      if (!res.ok || !json.resource) {
        throw new Error(json.error || '更新设计资源失败');
      }
      setWorkspaceResources((prev) =>
        prev.map((r) =>
          r.id === json.resource!.id
            ? {
                ...json.resource!,
                projectRefCount: json.resource!.projectRefCount ?? r.projectRefCount,
                publicShareRefCount:
                  json.resource!.publicShareRefCount ?? r.publicShareRefCount,
              }
            : r
        )
      );
      if (patch.promoteToWorkspace) {
        notify(`已将「${json.resource.name}」转入空间共享库`);
      } else {
        notify(`已更新设计资源「${json.resource.name}」`);
      }
      return json.resource;
    },
    [handleUnauthorized, notify]
  );

  const handleDeleteWorkspaceResource = useCallback(
    async (resourceId: string) => {
      const res = await fetch(`/api/resources/${encodeURIComponent(resourceId)}`, {
        method: 'DELETE',
      });
      if (res.status === 401) {
        handleUnauthorized();
        throw new Error('会话已失效或尚未解锁，请重新认证');
      }
      const json = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      if (!res.ok) {
        notify(json.error || '删除设计资源失败');
        throw new Error(json.error || '删除设计资源失败');
      }
      setWorkspaceResources((prev) => prev.filter((r) => r.id !== resourceId));
      notify('已删除设计资源');
    },
    [handleUnauthorized, notify]
  );

  const handleUpsertBrandKit = useCallback(
    async (payload: UpsertBrandKitPayload): Promise<WorkspaceBrandKitRecord> => {
      const res = await fetch('/api/resources/kits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        handleUnauthorized();
        throw new Error('会话已失效或尚未解锁，请重新认证');
      }
      const json = (await res.json().catch(() => ({}))) as {
        brandKit?: WorkspaceBrandKitRecord;
        error?: string;
      };
      if (!res.ok || !json.brandKit) {
        throw new Error(json.error || '保存品牌套装失败');
      }
      const savedKit = json.brandKit;
      setBrandKits((prev) => {
        const filtered = prev
          .filter((k) => k.id !== savedKit.id)
          .map((k) => (savedKit.isDefault ? { ...k, isDefault: false } : k));
        return [savedKit, ...filtered];
      });
      notify(`已保存品牌套装「${savedKit.name}」`);
      return savedKit;
    },
    [handleUnauthorized, notify]
  );

  const handleDeleteBrandKit = useCallback(
    async (kitId: string) => {
      const res = await fetch(`/api/resources/kits/${encodeURIComponent(kitId)}`, {
        method: 'DELETE',
      });
      if (res.status === 401) {
        handleUnauthorized();
        throw new Error('会话已失效或尚未解锁，请重新认证');
      }
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        notify(json.error || '删除品牌套装失败');
        throw new Error(json.error || '删除品牌套装失败');
      }
      setBrandKits((prev) => prev.filter((k) => k.id !== kitId));
      notify('已删除品牌套装');
    },
    [handleUnauthorized, notify]
  );

  const handleUseBrandKitFromHome = useCallback(
    (kit: WorkspaceBrandKitRecord) => {
      setHeroSelectedBrandKitId(kit.id);
      if (kit.designSystemSlug) {
        handleSelectHeroDs(kit.designSystemSlug);
      }
      goHomeView('home');
      notify(`已选用品牌套装「${kit.name}」`);
    },
    [goHomeView, handleSelectHeroDs, notify]
  );

  const handleChangeProjectBrandKit = useCallback(
    (brandKitId: string | undefined) => {
      const proj = activeProjectRef.current;
      if (!proj || !canWriteProject) return;
      const pickedKit = brandKitId ? brandKits.find((k) => k.id === brandKitId) : undefined;
      const nextDsSlug = pickedKit?.designSystemSlug?.trim();
      if (nextDsSlug) {
        void fetchDesignSystemBundle(nextDsSlug, { forceActive: true });
      }
      void mutateAndPersistProject(proj.id, (latest) => {
        const prevDsSlug = latest.productGraph.designSystemSlug?.trim() || '';
        const nextGraph = {
          ...latest.productGraph,
          ...(nextDsSlug
            ? {
                designSystemSlug: nextDsSlug,
                designSystemLocked: true,
                tweaks: applyDesignTweaksPatch(
                  latest.productGraph.tweaks,
                  {
                    densityScale: latest.productGraph.tweaks.densityScale,
                    fontMood: 'design-system',
                    darkMode: false,
                    themePolarity: 'auto',
                  },
                  { replaceOptionalIfOmitted: true }
                ),
              }
            : {}),
        };
        if (brandKitId && brandKitId.trim()) {
          nextGraph.brandKitId = brandKitId.trim();
        } else {
          delete nextGraph.brandKitId;
        }
        return {
          ...latest,
          stageSync:
            nextDsSlug && nextDsSlug !== prevDsSlug
              ? prepareStageSyncBeforeDesignSystemMutation(latest, nextDsSlug)
              : latest.stageSync,
          productGraph: nextGraph,
        };
      });
      notify(
        pickedKit
          ? `已为项目挂载品牌套装「${pickedKit.name}」`
          : '已解除项目品牌套装绑定'
      );
    },
    [brandKits, canWriteProject, fetchDesignSystemBundle, mutateAndPersistProject, notify]
  );

  const handleToggleProjectBoundResource = useCallback(
    (uri: string) => {
      const proj = activeProjectRef.current;
      if (!proj || !canWriteProject) return;
      const cur = proj.productGraph.boundResourceUris || [];
      const exists = cur.includes(uri);
      const nextUris = exists ? cur.filter((u) => u !== uri) : [...cur, uri];
      void mutateAndPersistProject(proj.id, (latest) => {
        const curUris = latest.productGraph.boundResourceUris || [];
        const hasUri = curUris.includes(uri);
        const updatedUris = hasUri ? curUris.filter((u) => u !== uri) : [...curUris, uri];
        const nextGraph = { ...latest.productGraph };
        if (updatedUris.length > 0) {
          nextGraph.boundResourceUris = updatedUris;
        } else {
          delete nextGraph.boundResourceUris;
        }
        return {
          ...latest,
          productGraph: nextGraph,
        };
      });
      notify(exists ? `已从项目卸载 ${uri}` : `已挂载资源 ${uri}`);
    },
    [canWriteProject, mutateAndPersistProject, notify]
  );

  const handleSyncActiveProjectResources = useCallback(async () => {
    const proj = activeProjectRef.current;
    if (!proj || !canWriteProject) return;
    const notices = detectOutdatedProjectResources(proj, workspaceResourcesRef.current);
    if (notices.length === 0) return;

    // Fetch updated HTML for any expanded `data-hd-component` instances first
    const updatedCompHtmlByUri = new Map<string, { sha256: string; html: string }>();
    for (const n of notices) {
      if (!n.isExpandedComponent) continue;
      const hit = workspaceResourcesRef.current.find((r) => r.id === n.resourceId);
      if (!hit) continue;
      try {
        let text = hit.inlinePreviewText || '';
        if (!text) {
          const resp = await fetch(`/api/resources/${encodeURIComponent(hit.id)}?content=1`);
          if (resp.ok) {
            const json = (await resp.json()) as { textContent?: string };
            text = json.textContent || '';
          }
        }
        if (text) {
          updatedCompHtmlByUri.set(hit.uri, {
            sha256: hit.sha256,
            html: expandComponentResourceForCanvas(hit, text),
          });
        }
      } catch {
        // keep existing component DOM if fetch fails
      }
    }

    await mutateAndPersistProject(proj.id, (latest) => {
      let working = latest;
      const nextFiles = { ...latest.files };
      for (const [fp, html] of Object.entries(latest.files)) {
        // Snapshot current screen with its historical `resourceLock` before syncing!
        const prevVerLen = working.versions.length;
        const nextVers = [
          ...ensureSnapshotBeforeOverwrite(working, {
            kind: 'prototype_html',
            filePath: fp,
            label: '资源版本同步前快照',
          }),
        ];
        if (nextVers.length > prevVerLen) {
          const snapIdx = nextVers.length - 1;
          const snap = nextVers[snapIdx]!;
          if (!snap.resourceLock) {
            const snapLock = buildSnapshotResourceLock(
              snap.content,
              workspaceResourcesRef.current,
              working.resourceLock
            );
            if (snapLock) {
              nextVers[snapIdx] = { ...snap, resourceLock: snapLock };
            }
          }
        }
        working = {
          ...working,
          versions: nextVers,
        };
        const nextHtml =
          updatedCompHtmlByUri.size > 0
            ? upgradeExpandedComponentsInHtml(html, updatedCompHtmlByUri)
            : html;
        nextFiles[fp] = nextHtml;
      }
      const nextLock: Record<string, string> = {
        ...(latest.resourceLock || {}),
        ...(buildSnapshotResourceLock(
          Object.values(nextFiles).join('\n'),
          workspaceResourcesRef.current
        ) || {}),
      };
      for (const n of notices) {
        nextLock[n.uri] = n.latestSha256;
      }
      return {
        ...working,
        files: nextFiles,
        resourceLock: nextLock,
      };
    });
    notify(`已同步 ${notices.length} 项新版设计资源（历史快照已锁定归档）`);
  }, [canWriteProject, mutateAndPersistProject, notify]);
  const handleSubscriptionsChanged = useCallback(
    (nextSubs: DesignSystemSubscriptionRecord[], nextCatalog?: AssetCatalog) => {
      subscriptionsFetchSeqRef.current += 1;
      setDsSubscriptions(nextSubs);
      setDsSubscriptionsHydrated(true);
      if (nextCatalog) {
        setCatalog(nextCatalog);
        setTokensBySlug((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const key of Object.keys(next)) {
            if (key.startsWith('custom-')) {
              delete next[key];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        setPreviewDsState((prev) => {
          if (!prev) return prev;
          const refreshed = nextCatalog.designSystems.find((d) => d.slug === prev.item.slug);
          return refreshed ? { ...prev, item: refreshed } : null;
        });
        const validSlugs = new Set(nextCatalog.designSystems.map((d) => d.slug));
        const activeProj = activeProjectRef.current;
        if (activeProj) {
          const curSlug = activeProj.productGraph.designSystemSlug;
          if (!validSlugs.has(curSlug)) {
            applyDesignSystemToActive('vercel', 'Vercel');
          } else {
            void fetchDesignSystemBundle(curSlug, { forceActive: true });
            if (canWriteProject && curSlug.trim().toLowerCase().startsWith('custom-')) {
              void mutateAndPersistProject(activeProj.id, (latest) => {
                const nextSync = prepareStageSyncBeforeCustomDesignSystemEdit(latest, curSlug);
                return nextSync !== latest.stageSync
                  ? { ...latest, stageSync: nextSync }
                  : latest;
              });
            }
          }
        }
        if (heroSelectedDs && !validSlugs.has(heroSelectedDs)) {
          setHeroSelectedDs('claude');
          setHeroDsLocked(false);
        }
      } else {
        void refreshCatalog();
      }
    },
    [
      applyDesignSystemToActive,
      canWriteProject,
      fetchDesignSystemBundle,
      heroSelectedDs,
      mutateAndPersistProject,
      refreshCatalog,
    ]
  );
  const handleSyncAllSubscriptions = useCallback(async () => {
    if (!canWriteDesignSystem) {
      notify('当前角色为只读权限（查看者），无权同步规范订阅');
      return;
    }
    if (syncingSubscriptions) return;
    const loadEpoch = workspaceLoadEpochRef.current;
    setSyncingSubscriptions(true);
    try {
      const res = await fetch('/api/assets/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync-all' }),
      });
      if (loadEpoch !== workspaceLoadEpochRef.current) return;
      if (res.status === 401) {
        handleUnauthorized('请先登录或解锁工作空间后再同步订阅');
        return;
      }
      const json = (await res.json().catch(() => null)) as {
        error?: string;
        subscriptions?: DesignSystemSubscriptionRecord[];
        catalog?: AssetCatalog;
        results?: Array<{ createdCount: number; updatedCount: number; error?: string }>;
      } | null;
      if (loadEpoch !== workspaceLoadEpochRef.current) return;
      if (!res.ok) {
        notify(json?.error || `同步订阅失败 (HTTP ${res.status})`);
        return;
      }
      if (Array.isArray(json?.subscriptions)) {
        handleSubscriptionsChanged(json.subscriptions, json.catalog);
      } else {
        void refreshDesignSystemSubscriptions();
        void refreshCatalog();
      }
      const results = json?.results || [];
      const created = results.reduce((acc, r) => acc + (r.createdCount || 0), 0);
      const updated = results.reduce((acc, r) => acc + (r.updatedCount || 0), 0);
      const failed = results.filter((r) => r.error).length;
      if (failed > 0) {
        notify(`已同步订阅（新增 ${created} · 更新 ${updated} · ${failed} 个源失败）`);
      } else {
        notify(`已同步全部订阅（新增 ${created} · 更新 ${updated}）`);
      }
    } catch (err) {
      if (loadEpoch !== workspaceLoadEpochRef.current) return;
      notify(err instanceof Error ? err.message : '同步订阅失败');
    } finally {
      if (loadEpoch === workspaceLoadEpochRef.current) {
        setSyncingSubscriptions(false);
      }
    }
  }, [
    canWriteDesignSystem,
    handleSubscriptionsChanged,
    handleUnauthorized,
    notify,
    refreshCatalog,
    refreshDesignSystemSubscriptions,
    syncingSubscriptions,
  ]);
  const handleChatRespondGenUI = useCallback(
    (surfaceId: string, selectedIds: string[]) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权修改项目内容');
        return;
      }
      const proj = activeProjectRef.current;
      if (!proj) return;
      const pid = proj.id;
      const targetSurface = proj.productGraph.genuiSurfaces.find((s) => s.id === surfaceId);
      const targetStage: StageMode = targetSurface?.stage || stageRef.current;
      const pickedLabels = (targetSurface?.options || [])
        .filter((o) => selectedIds.includes(o.id))
        .map((o) => o.label);
      void mutateAndPersistProject(pid, (latest) => ({
        ...latest,
        stageSync:
          targetStage === 'idea' ? prepareStageSyncBeforeIdeaMutation(latest) : latest.stageSync,
        productGraph: {
          ...latest.productGraph,
          genuiSurfaces: latest.productGraph.genuiSurfaces.map((s) =>
            s.id === surfaceId ? { ...s, resolvedValue: selectedIds } : s
          ),
        },
      })).then(({ ok, project: updatedProj }) => {
        if (ok && updatedProj && isLiveModel && pickedLabels.length > 0 && !streamingActiveRef.current) {
          const isEnNow = localeRef.current === 'en';
          const stageName = isEnNow
            ? translateUiText(STAGE_META[targetStage].label, 'en')
            : STAGE_META[targetStage].label;
          const surfaceTitle =
            targetStage === 'idea'
              ? sanitizeIdeaFeatureTitle(targetSurface?.title)
              : targetSurface?.title || (isEnNow ? 'Feature decision' : '功能决策');
          void runAgentStream(updatedProj, {
            stageOverride: targetStage,
            displayContent: isEnNow
              ? `Confirmed selection: ${pickedLabels.join(', ')}`
              : `确认决策：${pickedLabels.join('、')}`,
            prompt: isEnNow
              ? `I confirmed "${surfaceTitle}" with selected items: ${pickedLabels.join(', ')}. Refine and update the current "${stageName}" artifact accordingly without switching stages.`
              : `我已确认「${surfaceTitle}」，选定项：${pickedLabels.join('、')}。请仅在当前「${stageName}」阶段内据此细化与更新当前产物，不要自动跳转到其他阶段。`,
          });
        }
      });
      notify(`已确认 ${selectedIds.length} 项决策`);
    },
    [canWriteProject, isLiveModel, mutateAndPersistProject, notify, runAgentStream]
  );
  const handleChatSendMessage = useCallback(
    async (payload: {
      prompt: string;
      quotedContext?: string;
      contextRefs?: ContextChipRef[];
      referenceImages?: ReferenceImageAttachment[];
    }) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      await runAgentStream(proj, payload);
    },
    [runAgentStream]
  );
  const handleChatEnqueueMessage = useCallback(
    (item: Omit<QueuedChatItem, 'id' | 'projectId'>) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权向 AI 发送修改指令');
        return;
      }
      const proj = activeProjectRef.current;
      if (!proj) return;
      setQueuedItems((prev) => [
        ...prev,
        {
          ...item,
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          projectId: proj.id,
        },
      ]);
      notify('已加入队列');
    },
    [canWriteProject, notify]
  );
  const handleChatRemoveQueuedItem = useCallback((id: string) => {
    setQueuedItems((prev) => prev.filter((q) => q.id !== id));
  }, []);
  const handleChatRetryPrompt = useCallback(
    (prompt: string, turnStage?: StageMode, syncSource?: StageSyncSource, displayContent?: string) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      void runAgentStream(proj, {
        prompt,
        stageOverride: turnStage,
        syncSource,
        displayContent,
      });
    },
    [runAgentStream]
  );
  const handleChatSelectSavedModel = useCallback(
    (modelId: string) => {
      void handleSelectSavedModel(modelId);
    },
    [handleSelectSavedModel]
  );
  const handleSketchSceneChange = useCallback(
    (scene: ExcalidrawSketchScene, meta?: { isInitialSync?: boolean }) => {
      if (!canWriteProject) return;
      const targetId = activeProjectRef.current?.id;
      if (!targetId) return;
      const serialized = serializeSketchSceneCached(scene);
      if (!meta?.isInitialSync) {
        canvasAuthoredSketchJsonByProjectRef.current.set(targetId, serialized);
        locallyMutatedProjectIdsRef.current.add(targetId);
        projectMutationSeqRef.current.set(
          targetId,
          (projectMutationSeqRef.current.get(targetId) || 0) + 1
        );
      }
      updateProjectsState((prev) => {
        let changed = false;
        const next = prev.map((p) => {
          if (p.id !== targetId) return p;
          const nextSync = meta?.isInitialSync
            ? reconcileSketchHydrationSync(p, serialized)
            : prepareStageSyncBeforeSketchMutation(p, serialized);
          if (p.sketchSceneJson === serialized && nextSync === p.stageSync) {
            return p;
          }
          changed = true;
          return {
            ...p,
            sketchSceneJson: serialized,
            stageSync: nextSync,
            ...(!meta?.isInitialSync ? { updatedAt: new Date().toISOString() } : {}),
          };
        });
        return changed ? next : prev;
      });
    },
    [canWriteProject, serializeSketchSceneCached, updateProjectsState]
  );
  const handleSaveSketch = useCallback(
    async (
      scene: ExcalidrawSketchScene,
      opts?: { auto?: boolean; keepalive?: boolean; replaceAll?: boolean }
    ) => {
      if (!canWriteProject) return;
      const targetId = activeProjectRef.current?.id;
      if (!targetId) return;
      const serialized = serializeSketchSceneCached(scene);
      canvasAuthoredSketchJsonByProjectRef.current.set(targetId, serialized);
      const { ok } = await mutateAndPersistProject(
        targetId,
        (latest) => {
          if (opts?.auto) {
            const nextSync = prepareStageSyncBeforeSketchMutation(latest, serialized);
            if (latest.sketchSceneJson === serialized && nextSync === latest.stageSync) {
              return latest;
            }
            return {
              ...latest,
              stageSync: nextSync,
              sketchSceneJson: serialized,
            };
          }
          const newVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
          const branchName = resolveActiveBranchName(
            latest,
            'excalidraw_scene',
            'sketch.excalidraw.json',
            'sketch'
          );
          const nextVersions: ArtifactVersionRecord[] = [
            ...latest.versions,
            {
              id: newVerId,
              projectId: latest.id,
              parentVersionId: resolveParentVersionId(
                latest,
                'excalidraw_scene',
                'sketch.excalidraw.json'
              ),
              branchName,
              stage: 'sketch',
              kind: 'excalidraw_scene',
              filePath: 'sketch.excalidraw.json',
              label:
                localeRef.current === 'en'
                  ? `Wireframe snapshot (${countSemanticSketchElementsFromArray(scene.elements)} elements)`
                  : `草图快照 (${countSemanticSketchElementsFromArray(scene.elements)} 元素)`,
              content: serialized,
              createdAt: new Date().toISOString(),
              ...optimisticVersionActorFieldsRef.current,
            },
          ];
          return {
            ...latest,
            stageSync: prepareStageSyncBeforeSketchMutation(latest, serialized),
            sketchSceneJson: serialized,
            versions: nextVersions,
            activeVersionByKey: {
              ...(latest.activeVersionByKey || {}),
              [getArtifactVersionKey('excalidraw_scene', 'sketch.excalidraw.json')]: newVerId,
            },
          };
        },
        {
          keepalive: opts?.keepalive,
          silent: Boolean(opts?.auto),
          forceKeys: ['sketchSceneJson', 'stageSync'],
          ...(opts?.replaceAll ? { replaceSketchScene: true } : {}),
        }
      );
      if (ok && !opts?.auto) notify('已保存草图快照');
    },
    [
      canWriteProject,
      mutateAndPersistProject,
      notify,
      serializeSketchSceneCached,
    ]
  );
  const handleSelectScreenFile = useCallback(
    (filePath: string) => {
      const targetId = activeProjectRef.current?.id;
      if (!targetId) return;
      markProjectUrlNavOverride(targetId, { stage: true, screen: true });
      void mutateAndPersistProject(targetId, (latest) => ({
        ...latest,
        activeScreenFilePath: filePath,
      }));
    },
    [markProjectUrlNavOverride, mutateAndPersistProject]
  );
  const handleUpdateTweaks = useCallback(
    (patch: Partial<DesignTweaks>, explicitProjectId?: string) => {
      const targetId = explicitProjectId || activeProjectRef.current?.id;
      if (!targetId) return;
      void mutateAndPersistProject(
        targetId,
        (latest) => ({
          ...latest,
          productGraph: {
            ...latest.productGraph,
            tweaks: applyDesignTweaksPatch(latest.productGraph.tweaks, patch),
          },
        }),
        pageUnloadingRef.current ? { keepalive: true } : undefined
      );
    },
    [mutateAndPersistProject]
  );
  const handleQuoteToChat = useCallback(
    (quote: string) => {
      setChatCollapsed(false);
      setMobilePane('chat');
      setQuotedContext(quote);
      notify('已引用到对话');
    },
    [notify]
  );
  const handleToggleCritique = useCallback(() => {
    setVersionsOpen(false);
    setCritiqueOpen((v) => !v);
  }, []);
  const handleToggleVersions = useCallback(() => {
    flushSyncLocalDrafts();
    setCritiqueOpen(false);
    setVersionsOpen((prev) => {
      const nextOpen = !prev;
      const targetId = activeProjectRef.current?.id;
      if (nextOpen && targetId) {
        flushOffstageSketchOpsRef.current?.(targetId);
        void refreshActiveProject(targetId);
      }
      return nextOpen;
    });
  }, [flushSyncLocalDrafts, refreshActiveProject]);
  const handleOpenShare = useCallback(() => {
    setCritiqueOpen(false);
    setVersionsOpen(false);
    setShareModalOpen(true);
    const targetId = activeProjectRef.current?.id;
    if (targetId) {
      void refreshActiveProjectComments(targetId);
    }
  }, [refreshActiveProjectComments]);

  // Stabilized callbacks for EntryHomeView & ProjectRightWorkspace so React.memo prevents full
  // workspace / canvas re-renders on unrelated shell state updates (toasts, split-drag, quotes, etc.)
  const handleCloseRail = useCallback(() => setRailOpen(false), []);
  const handlePreviewDesignSystemItem = useCallback(
    (item: DesignSystemCatalogItem) => openDesignSystemModal(item, 'specimen'),
    [openDesignSystemModal]
  );
  const handleEditDesignSystemItem = useCallback(
    (item: DesignSystemCatalogItem, tab: DesignSystemModalTab = 'edit') =>
      openDesignSystemModal(item, tab),
    [openDesignSystemModal]
  );
  const handleDuplicateDesignSystemItem = useCallback(
    (item: DesignSystemCatalogItem) => {
      void handleDuplicateDesignSystem(item);
    },
    [handleDuplicateDesignSystem]
  );

  const handleSelectTension = useCallback(
    (tensionId: string) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权修改项目内容');
        return;
      }
      const proj = activeProjectRef.current;
      if (!proj) return;
      const card = proj.productGraph.tensionCards.find((t) => t.id === tensionId);
      if (!card) return;
      const matchedRecDs =
        !proj.productGraph.designSystemLocked && card.recommendedDesignSystem
          ? findDesignSystemBySlug(card.recommendedDesignSystem, catalogRef.current?.designSystems)
          : undefined;
      if (matchedRecDs && matchedRecDs.slug !== proj.productGraph.designSystemSlug) {
        void fetchDesignSystemBundle(matchedRecDs.slug, { forceActive: true });
      }
      void mutateAndPersistProject(proj.id, (latest) => {
        const latestCard = latest.productGraph.tensionCards.find((t) => t.id === tensionId) || card;
        const autoRecDs =
          !latest.productGraph.designSystemLocked && latestCard.recommendedDesignSystem
            ? findDesignSystemBySlug(
                latestCard.recommendedDesignSystem,
                catalogRef.current?.designSystems
              )
            : undefined;
        const nextIdeaSync = prepareStageSyncBeforeIdeaMutation(latest);
        const withIdeaSync = nextIdeaSync !== latest.stageSync ? { ...latest, stageSync: nextIdeaSync } : latest;
        const shouldAutoAdoptDs = Boolean(
          autoRecDs && autoRecDs.slug !== latest.productGraph.designSystemSlug
        );
        const nextSync = shouldAutoAdoptDs
          ? prepareStageSyncBeforeDesignSystemMutation(withIdeaSync, autoRecDs!.slug)
          : nextIdeaSync;
        return {
          ...latest,
          stageSync: nextSync,
          productGraph: {
            ...latest.productGraph,
            activeTensionId: tensionId,
            ...(shouldAutoAdoptDs
              ? {
                  designSystemSlug: autoRecDs!.slug,
                  tweaks: applyDesignTweaksPatch(
                    latest.productGraph.tweaks,
                    {
                      densityScale: latest.productGraph.tweaks.densityScale,
                      fontMood: 'design-system',
                      darkMode: false,
                      themePolarity: 'auto',
                    },
                    { replaceOptionalIfOmitted: true }
                  ),
                }
              : {}),
          },
        };
      });
      notify(`已选定主方向「${card.title}」`);
    },
    [canWriteProject, fetchDesignSystemBundle, mutateAndPersistProject, notify]
  );

  const handleUpdateTension = useCallback(
    (tensionId: string, patch: Partial<TensionCard>) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权修改项目内容');
        return;
      }
      const proj = activeProjectRef.current;
      if (!proj) return;
      const targetId = proj.id;
      const existing = proj.productGraph.tensionCards.find((t) => t.id === tensionId);
      if (!existing) return;
      void mutateAndPersistProject(targetId, (latest) =>
        applyTensionCardUpdate(latest, tensionId, patch)
      );
      const nextTitle = patch.title?.trim() || existing.title;
      notify(`已更新方向「${nextTitle}」`);
    },
    [canWriteProject, mutateAndPersistProject, notify]
  );

  const handleShuffleTension = useCallback(
    async (tensionId: string) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权重新生成方向');
        return;
      }
      const proj = activeProjectRef.current;
      if (!proj) return;
      const currShuffle = shufflingTensionRef.current;
      if ((currShuffle && currShuffle.projectId === proj.id) || streamingActiveRef.current) {
        return;
      }
      if (!isLiveModel) {
        promptMissingModelConfig('换方向');
        return;
      }
      const targetProjectId = proj.id;
      const currentCard = proj.productGraph.tensionCards.find((t) => t.id === tensionId);
      if (!currentCard) return;

      const historyKey = `${targetProjectId}:${tensionId}`;
      const prevList = shuffledHistoryByCardRef.current[historyKey] || [];
      const previousTitles = Array.from(
        new Set([...prevList, currentCard.title].map((t) => t.trim()).filter(Boolean))
      ).slice(-8);
      shuffledHistoryByCardRef.current[historyKey] = previousTitles;

      setShufflingTension({ projectId: targetProjectId, tensionId });
      let handoffJob: TensionShuffleJobSnapshot | null = null;
      try {
        await flushPendingLocalChanges();
        const currByok = byokRef.current;
        const res = await fetch(
          `/api/projects/${encodeURIComponent(targetProjectId)}/shuffle-tension?lite=1`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              tensionId,
              previousTitles,
              byok: canManageVault && currByok.apiKey.trim() ? currByok : undefined,
              ...(collabClientIdRef.current ? { collabClientId: collabClientIdRef.current } : {}),
            }),
          }
        );
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        const json = (await res.json().catch(() => ({}))) as {
          card?: TensionCard;
          job?: TensionShuffleJobSnapshot;
          project?: ProjectRecord;
          background?: boolean;
          error?: string;
          code?: string;
        };
        if (res.status === 409 && json.job && json.job.status === 'running') {
          handoffJob = json.job;
          return;
        }
        if (res.status === 202 || json.background) {
          return;
        }
        if (res.status === 428 || json.code === 'MODEL_NOT_CONFIGURED') {
          promptMissingModelConfig('换方向', json.error?.split('｜')[0]);
          return;
        }
        if (!res.ok || !json.card) {
          if (!pageUnloadingRef.current) {
            notify(json.error?.split('｜')[0] || `换方向失败 (${res.status})`);
          }
          return;
        }
        const nextCard = json.card;
        const nextUpdatedAt = json.project?.updatedAt;
        shuffledHistoryByCardRef.current[historyKey] = Array.from(
          new Set([...previousTitles, nextCard.title].filter(Boolean))
        ).slice(-8);
        updateProjectsState((prev) =>
          prev.map((p) => {
            if (p.id !== targetProjectId) return p;
            const patched = applyTensionCardUpdate(p, tensionId, nextCard);
            return nextUpdatedAt ? { ...patched, updatedAt: nextUpdatedAt } : patched;
          })
        );
        notify(`已换为新方向「${nextCard.title}」`);
      } catch (err) {
        if (!pageUnloadingRef.current) {
          notify(`换方向失败：${err instanceof Error ? err.message : '网络异常'}`);
        }
      } finally {
        if (handoffJob) {
          void attachToShuffleJob(handoffJob);
        } else {
          setShufflingTension((curr) =>
            curr && curr.projectId === targetProjectId && curr.tensionId === tensionId
              ? null
              : curr
          );
        }
      }
    },
    [
      attachToShuffleJob,
      canManageVault,
      canWriteProject,
      flushPendingLocalChanges,
      handleUnauthorized,
      isLiveModel,
      notify,
      promptMissingModelConfig,
      updateProjectsState,
    ]
  );

  const handleSelectWireframeTemplate = useCallback(
    (slug: string) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权修改项目内容');
        return;
      }
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      flushOffstageSketchOpsRef.current?.(targetId);
      canvasAuthoredSketchJsonByProjectRef.current.delete(targetId);
      void mutateAndPersistProject(
        targetId,
        (latest) => {
          const current = migrateLegacyWireframeSelection(
            latest.productGraph.wireframeTemplateSlug,
            latest.productGraph.wireframeConfig
          );
          const nextSel = migrateLegacyWireframeSelection(slug, current.config);
          const restyledSketchJson = latest.sketchSceneJson
            ? applyWireframePresetToSketchSceneJson(
                latest.sketchSceneJson,
                nextSel.styleSlug,
                current.styleSlug
              )
            : latest.sketchSceneJson;
          return {
            ...latest,
            sketchSceneJson: restyledSketchJson,
            productGraph: {
              ...latest.productGraph,
              wireframeTemplateSlug: nextSel.styleSlug,
              ...(current.migratedFromLegacyMobileFlow || nextSel.migratedFromLegacyMobileFlow
                ? { wireframeConfig: nextSel.config }
                : {}),
            },
          };
        },
        { replaceSketchScene: true }
      );
      const matchedTemplate = catalogRef.current?.templates.find((t) => t.id === slug);
      notify(`线框样式：${getWireframeStyleSpec(slug, matchedTemplate?.name).label}`);
    },
    [canWriteProject, mutateAndPersistProject, notify]
  );

  const handleChangeWireframeConfig = useCallback(
    (patch: Partial<WireframeLayoutConfig>) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权修改项目内容');
        return;
      }
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      void mutateAndPersistProject(targetId, (latest) => {
        const current = migrateLegacyWireframeSelection(
          latest.productGraph.wireframeTemplateSlug,
          latest.productGraph.wireframeConfig
        );
        const nextConfig = normalizeWireframeLayoutConfig({ ...current.config, ...patch });
        return {
          ...latest,
          productGraph: {
            ...latest.productGraph,
            wireframeTemplateSlug: current.styleSlug,
            wireframeConfig: nextConfig,
          },
        };
      });
      if (patch.device) {
        notify(`线框设备：${formatWireframeDeviceLabel(patch.device)}`);
      } else if (patch.layout) {
        notify(`线框布局：${formatWireframeLayoutLabel(patch.layout)}`);
      }
    },
    [canWriteProject, mutateAndPersistProject, notify]
  );

  const handleGenerateIdeaSpec = useCallback(async () => {
    let proj = activeProjectRef.current;
    if (!proj) return;
    if (proj.listSummaryOnly) {
      proj = (await hydrateSummaryProject(proj.id)) || proj;
    }
    const isEnNow = localeRef.current === 'en';
    await runAgentStream(proj, {
      stageOverride: 'idea',
      displayContent: isEnNow ? 'Structure directions & features' : '梳理产品方向与功能',
      prompt: isEnNow
        ? `Based on the project brief "${proj.productGraph.brief}", call update_product_graph to define 3 differentiated product direction cards (each with a clear target audience and core differentiator), and call emit_genui_decision to output 1 complementary feature-module checklist (4–5 concrete modules, multi-choice, ~3 core modules pre-selected, tagged "Core" / "Optional"). Stay in the Brief stage without generating HTML.`
        : `请基于项目简报「${proj.productGraph.brief}」，使用 update_product_graph 工具梳理 3 个差异化的产品方向卡片（包含明确的目标人群与核心差异），并用 emit_genui_decision 输出 1 组与三个方向正交互补的产品功能模块勾选清单（4–5 个具体模块，优先使用 multi-choice，默认勾选约 3 个核心模块，标签使用「核心」/「可选」）。保持在当前「想法」阶段，无需生成 HTML。`,
    });
  }, [hydrateSummaryProject, runAgentStream]);

  const handleUpdateIdeaScope = useCallback(
    (surfaceId: string, selectedIds: string[]) => {
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      void mutateAndPersistProject(targetId, (latest) => ({
        ...latest,
        stageSync: prepareStageSyncBeforeIdeaMutation(latest),
        productGraph: {
          ...latest.productGraph,
          genuiSurfaces: latest.productGraph.genuiSurfaces.map((s) =>
            s.id === surfaceId ? { ...s, resolvedValue: selectedIds } : s
          ),
        },
      }));
    },
    [mutateAndPersistProject]
  );

  const handleUpdateIdeaScopeOption = useCallback(
    (
      surfaceId: string,
      optionId: string,
      patch: { label?: string; description?: string; tag?: string }
    ) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权修改项目内容');
        return;
      }
      const proj = activeProjectRef.current;
      if (!proj) return;
      const targetId = proj.id;
      const existingSurface = proj.productGraph.genuiSurfaces.find((s) => s.id === surfaceId);
      const existingOpt = existingSurface?.options.find((o) => o.id === optionId);
      if (!existingOpt) return;
      void mutateAndPersistProject(targetId, (latest) =>
        applyScopeOptionUpdate(latest, surfaceId, optionId, patch)
      );
      const nextLabel = patch.label?.trim() || existingOpt.label;
      notify(`已更新模块「${nextLabel}」`);
    },
    [canWriteProject, mutateAndPersistProject, notify]
  );

  const handleAddIdeaScopeOption = useCallback(
    (
      surfaceId: string | null,
      input: { label: string; description?: string; tag?: string }
    ) => {
      if (!canWriteProject) {
        notify('当前角色为只读权限（查看者），无权修改项目内容');
        return;
      }
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      const label = input.label.trim();
      if (!label) return;
      void mutateAndPersistProject(targetId, (latest) => {
        const added = addScopeOptionToProject(latest, surfaceId, input);
        return added ? added.project : latest;
      });
      notify(`已新增模块「${label}」`);
    },
    [canWriteProject, mutateAndPersistProject, notify]
  );

  const handleDeleteIdeaScopeOption = useCallback(
    (surfaceId: string, optionId: string) => {
      if (!canWriteProject) return;
      const proj = activeProjectRef.current;
      if (!proj) return;
      const targetId = proj.id;
      const existingSurface = proj.productGraph.genuiSurfaces.find((s) => s.id === surfaceId);
      const existingOpt = existingSurface?.options.find((o) => o.id === optionId);
      if (!existingSurface || !existingOpt || existingSurface.options.length <= 1) {
        return;
      }
      void mutateAndPersistProject(targetId, (latest) =>
        removeScopeOptionFromProject(latest, surfaceId, optionId)
      );
      notify(`已移除模块「${existingOpt.label}」`);
    },
    [canWriteProject, mutateAndPersistProject, notify]
  );

  const handleRefineIdeaScope = useCallback(
    (surfaceId: string, selectedIds: string[]) => {
      if (!canWriteProject) return;
      const proj = activeProjectRef.current;
      if (!proj) return;
      const targetSurface = proj.productGraph.genuiSurfaces.find((s) => s.id === surfaceId);
      const pickedLabels = (targetSurface?.options || [])
        .filter((o) => selectedIds.includes(o.id))
        .map((o) => o.label);
      void mutateAndPersistProject(proj.id, (latest) => ({
        ...latest,
        stageSync: prepareStageSyncBeforeIdeaMutation(latest),
        productGraph: {
          ...latest.productGraph,
          genuiSurfaces: latest.productGraph.genuiSurfaces.map((s) =>
            s.id === surfaceId ? { ...s, resolvedValue: selectedIds } : s
          ),
        },
      })).then(({ ok, project: updatedProj }) => {
        if (ok && updatedProj && isLiveModel && pickedLabels.length > 0) {
          const isEnNow = localeRef.current === 'en';
          const activeTension = updatedProj.productGraph.tensionCards.find(
            (t) => t.id === updatedProj.productGraph.activeTensionId
          );
          void runAgentStream(updatedProj, {
            stageOverride: 'idea',
            displayContent: isEnNow
              ? `Refine product brief around ${pickedLabels.length} selected ${pickedLabels.length === 1 ? 'module' : 'modules'}`
              : `按已选功能（${pickedLabels.length} 项）深化产品简报`,
            prompt: isEnNow
              ? `Based on my selected primary direction${activeTension ? ` "${activeTension.title}"` : ''} and selected feature modules "${pickedLabels.join(', ')}", call update_product_graph to refine the product brief (preserving my chosen direction and feature modules) while staying in the Brief stage.`
              : `请基于我当前选定的主方向${activeTension ? `「${activeTension.title}」` : ''}，以及已选产品功能「${pickedLabels.join('、')}」，仅通过 update_product_graph 细化产品简报（请保留我已选的方向与功能模块），继续停留在当前「想法」阶段。`,
          });
        }
      });
      notify(`正在按已选 ${selectedIds.length} 项功能深化简报...`);
    },
    [canWriteProject, isLiveModel, mutateAndPersistProject, notify, runAgentStream]
  );

  const handleDismissSketchDrift = useCallback(() => {
    if (!canWriteProject) return;
    const targetId = activeProjectIdRef.current;
    if (!targetId) return;
    void mutateAndPersistProject(targetId, (latest) => ({
      ...latest,
      stageSync: dismissSketchDrift(latest),
    }));
    notify('已保留当前草图');
  }, [canWriteProject, mutateAndPersistProject, notify]);

  const handleDismissPrototypeDrift = useCallback(() => {
    if (!canWriteProject) return;
    const targetId = activeProjectIdRef.current;
    if (!targetId) return;
    void mutateAndPersistProject(targetId, (latest) => ({
      ...latest,
      stageSync: dismissPrototypeDrift(latest),
    }));
    notify('已保留当前原型');
  }, [canWriteProject, mutateAndPersistProject, notify]);

  const handleDismissPrototypeDesignSystemDrift = useCallback(() => {
    if (!canWriteProject) return;
    const targetId = activeProjectIdRef.current;
    if (!targetId) return;
    void mutateAndPersistProject(targetId, (latest) => ({
      ...latest,
      stageSync: dismissPrototypeDesignSystemDrift(latest),
    }));
    notify('已保留当前页面结构与实时规范变量');
  }, [canWriteProject, mutateAndPersistProject, notify]);

  const handleDismissReverseDrift = useCallback(() => {
    if (!canWriteProject) return;
    const targetId = activeProjectIdRef.current;
    if (!targetId) return;
    void mutateAndPersistProject(targetId, (latest) => ({
      ...latest,
      stageSync: dismissReversePrototypeDrift(latest),
    }));
    notify('已保留当前上游文档');
  }, [canWriteProject, mutateAndPersistProject, notify]);

  const handleReverseSyncFromPrototype = useCallback(
    async (target: 'idea' | 'sketch' | 'both') => {
      if (!canWriteProject) return;
      const proj = activeProjectRef.current;
      if (!proj) return;
      if (streamingActiveRef.current) {
        notify('已有任务正在运行，请等待完成后再执行逆向同步');
        return;
      }
      if (!isLiveModel) {
        promptMissingModelConfig('从原型逆向同步');
        return;
      }
      let hydrated = proj;
      if (hydrated.listSummaryOnly) {
        hydrated = (await hydrateSummaryProject(hydrated.id)) || hydrated;
      }
      if (Object.keys(hydrated.files || {}).length === 0) {
        notify('请先在「3 原型」生成页面后再执行逆向同步');
        return;
      }
      const loc = localeRef.current;

      if (target === 'idea') {
        const { ok, project: switched } = await mutateAndPersistProject(hydrated.id, (latest) => ({
          ...latest,
          activeStage: 'idea',
        }));
        if (!ok || !switched) return;
        const built = buildReverseSyncToIdeaPrompt(switched, loc);
        await runAgentStream(switched, {
          stageOverride: 'idea',
          syncSource: 'prototype-to-idea',
          displayContent: built.displayContent,
          prompt: built.prompt,
        });
        return;
      }

      if (target === 'sketch') {
        const { ok, project: switched } = await mutateAndPersistProject(hydrated.id, (latest) => ({
          ...latest,
          activeStage: 'sketch',
        }));
        if (!ok || !switched) return;
        const built = buildReverseSyncToSketchPrompt(switched, loc);
        await runAgentStream(switched, {
          stageOverride: 'sketch',
          syncSource: 'prototype-to-sketch',
          displayContent: built.displayContent,
          prompt: built.prompt,
        });
        return;
      }

      // target === 'both': sequentially sync Stage 1 (Idea) then Stage 2 (Sketch)
      const { ok: okIdea, project: ideaProj } = await mutateAndPersistProject(
        hydrated.id,
        (latest) => ({
          ...latest,
          activeStage: 'idea',
        })
      );
      if (!okIdea || !ideaProj) return;
      const ideaBuilt = buildReverseSyncToIdeaPrompt(ideaProj, loc);
      const afterIdea = await runAgentStream(ideaProj, {
        stageOverride: 'idea',
        syncSource: 'prototype-to-idea',
        displayContent: ideaBuilt.displayContent,
        prompt: ideaBuilt.prompt,
      });
      if (!afterIdea || userRequestedStopRef.current) return;

      const { ok: okSketch, project: sketchProj } = await mutateAndPersistProject(
        afterIdea.id,
        (latest) => ({
          ...latest,
          activeStage: 'sketch',
        })
      );
      if (!okSketch || !sketchProj) return;
      const sketchBuilt = buildReverseSyncToSketchPrompt(sketchProj, loc);
      await runAgentStream(sketchProj, {
        stageOverride: 'sketch',
        syncSource: 'prototype-to-idea-and-sketch',
        displayContent: sketchBuilt.displayContent,
        prompt: sketchBuilt.prompt,
      });
    },
    [
      canWriteProject,
      hydrateSummaryProject,
      isLiveModel,
      mutateAndPersistProject,
      notify,
      promptMissingModelConfig,
      runAgentStream,
    ]
  );

  const handleTidyFreedrawSketch = useCallback(
    async (passedSelectedIds?: string[]) => {
      if (!canWriteProject) return;
      const proj = activeProjectRef.current;
      if (!proj) return;
      await flushPendingLocalChanges();
      const latest = projectsRef.current.find((p) => p.id === proj.id) || proj;
      const liveIds =
        sketchSelectionReaderRef.current?.() ?? passedSelectedIds ?? selectedSketchElementIds;
      const result = normalizeFreedrawSketchScene(latest.sketchSceneJson, {
        selectedElementIds: liveIds,
      });
      if (!result.changed) {
        notify('当前画布暂无可规整的手绘自由笔迹');
        return;
      }

      try {
        const parsed = JSON.parse(result.sceneJson) as { elements?: SketchCrdtElement[] };
        if (Array.isArray(parsed?.elements)) {
          sketchRemoteApplierRef.current?.({
            elements: parsed.elements,
            replaceAll: true,
          });
        }
      } catch {
        // fallback via project state update
      }

      const isEnNow = localeRef.current === 'en';
      const snapLabel = isEnNow
        ? `Tidied ${result.normalizedStrokeCount} freehand ${result.normalizedStrokeCount === 1 ? 'stroke' : 'strokes'}`
        : `规整手绘线框（${result.normalizedStrokeCount} 处笔迹）`;

      canvasAuthoredSketchJsonByProjectRef.current.set(latest.id, result.sceneJson);
      const { ok } = await mutateAndPersistProject(
        latest.id,
        (curr) => {
          const newVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
          const prevVerLen = curr.versions.length;
          const parentBeforeBackup = resolveParentVersionId(
            curr,
            'excalidraw_scene',
            'sketch.excalidraw.json'
          );
          const branchName = resolveActiveBranchName(
            curr,
            'excalidraw_scene',
            'sketch.excalidraw.json',
            'sketch'
          );
          const backedUp = ensureSnapshotBeforeOverwrite(
            curr,
            { kind: 'excalidraw_scene' },
            undefined,
            optimisticVersionActorRef.current
          );
          const parentVersionId =
            backedUp.length > prevVerLen
              ? backedUp[backedUp.length - 1]?.id ?? parentBeforeBackup
              : parentBeforeBackup;
          return {
            ...curr,
            stageSync: prepareStageSyncBeforeSketchMutation(curr, result.sceneJson),
            sketchSceneJson: result.sceneJson,
            versions: [
              ...backedUp,
              {
                id: newVerId,
                projectId: curr.id,
                parentVersionId,
                branchName,
                stage: 'sketch',
                kind: 'excalidraw_scene',
                filePath: 'sketch.excalidraw.json',
                label: snapLabel,
                content: result.sceneJson,
                createdAt: new Date().toISOString(),
                ...optimisticVersionActorFieldsRef.current,
              },
            ],
            activeVersionByKey: {
              ...(curr.activeVersionByKey || {}),
              [getArtifactVersionKey('excalidraw_scene', 'sketch.excalidraw.json')]: newVerId,
            },
          };
        },
        { forceKeys: ['sketchSceneJson', 'stageSync', 'versions', 'activeVersionByKey'] }
      );
      if (ok) {
        notify(`已将 ${result.normalizedStrokeCount} 处手绘笔迹规整为对齐线框`);
      }
    },
    [
      canWriteProject,
      flushPendingLocalChanges,
      mutateAndPersistProject,
      notify,
      selectedSketchElementIds,
    ]
  );

  const handleFirstFrameTelemetry = useCallback(
    (filePath: string, telemetry: PrototypeFirstFrameTelemetry, requestId: string) => {
      setAutoAuditRequest((curr) => (curr?.requestId === requestId ? null : curr));
      if (!canWriteProject || !isLiveModel) return;
      if (autoHealedRequestIdsRef.current.has(requestId)) return;
      if (!hasActionableFirstFrameTelemetry(telemetry)) return;
      if (streamingActiveRef.current || abortControllerRef.current) return;
      if (queuedItems.length > 0) return;

      const proj = activeProjectRef.current;
      if (!proj || proj.activeStage !== 'prototype' || !proj.files[filePath]) return;
      const currentActiveFp = proj.activeScreenFilePath || Object.keys(proj.files)[0];
      if (currentActiveFp && currentActiveFp !== filePath) return;
      if (queuedItemsRef.current.length > 0) return;

      autoHealedRequestIdsRef.current.add(requestId);
      const loc = localeRef.current === 'en' ? 'en' : 'zh';
      const heal = formatSelfHealPromptFromTelemetry(filePath, telemetry, loc, {
        allowExternalAssets: Boolean(proj.productGraph.prototypeConfig?.allowExternalAssets),
      });
      void runAgentStream(proj, {
        stageOverride: 'prototype',
        isAutoHealPass: true,
        displayContent: heal.displayContent,
        prompt: heal.prompt,
      });
    },
    [canWriteProject, isLiveModel, queuedItems.length, runAgentStream]
  );

  const handleUpdateBrief = useCallback(
    (nextBrief: string, baseBrief?: string) => {
      if (!canWriteProject) return;
      const targetId = activeProjectIdRef.current;
      if (!targetId) return;
      void mutateAndPersistProject(
        targetId,
        (latest) => ({
          ...latest,
          stageSync: prepareStageSyncBeforeIdeaMutation(latest),
          productGraph: { ...latest.productGraph, brief: nextBrief },
        }),
        baseBrief !== undefined ? { explicitBaseBrief: baseBrief } : undefined
      );
      notify('已更新产品简报');
    },
    [canWriteProject, mutateAndPersistProject, notify]
  );

  const handleGenerateWireframeSketch = useCallback(async () => {
    const proj = activeProjectRef.current;
    if (!proj) return;
    const latestProj = projectsRef.current.find((p) => p.id === proj.id) || proj;
    const resolvedWf = resolveWireframeConfig(
      latestProj.productGraph.wireframeTemplateSlug,
      latestProj.productGraph.wireframeConfig
    );
    const wfSlug = resolvedWf.styleSlug;
    const wfConfig = {
      device: resolvedWf.requestedDevice,
      layout: resolvedWf.requestedLayout,
    };
    const isEnNow = localeRef.current === 'en';
    const matchedTemplate = catalogRef.current?.templates.find((t) => t.id === wfSlug);
    const styleLabel = getWireframeStyleSpec(wfSlug, matchedTemplate?.name, localeRef.current).label;
    const rawConfigSuffix = formatWireframeConfigLabel(wfSlug, wfConfig);
    const configSuffix = isEnNow ? translateUiText(rawConfigSuffix, 'en') : rawConfigSuffix;
    const wfDirective = buildWireframePromptDirective(wfSlug, wfConfig, localeRef.current);
    await runAgentStream(latestProj, {
      stageOverride: 'sketch',
      syncSource: 'idea',
      displayContent: isEnNow
        ? configSuffix
          ? `Generate low-fidelity wireframe (${styleLabel} · ${configSuffix})`
          : `Generate low-fidelity wireframe (${styleLabel})`
        : configSuffix
          ? `按「${styleLabel} · ${configSuffix}」生成低保真线框草图`
          : `按「${styleLabel}」生成低保真线框草图`,
      prompt: isEnNow
        ? `Strictly follow the latest product brief, primary direction, and finalized feature modules to plan and draw a low-fidelity Excalidraw wireframe for "${latestProj.name}" (${wfDirective}; update the sketch canvas only, do NOT generate HTML, and use English labels in the wireframe).`
        : `请严格依据最新产品简报、主方向与已定稿产品功能，按以下线框配置为「${latestProj.name}」自由规划并生成低保真 Excalidraw 线框草图（${wfDirective}；仅更新草图画布，不要生成 HTML 页面）。`,
    });
  }, [runAgentStream]);

  const handleFixRuntimeError = useCallback(
    async (filePath: string, errorMessage: string) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      const isEnNow = localeRef.current === 'en';
      await runAgentStream(proj, {
        stageOverride: 'prototype',
        displayContent: isEnNow
          ? `Auto-fix runtime error in ${filePath}`
          : `自动修复 ${filePath} 运行时报错`,
        prompt: isEnNow
          ? `Screen ${filePath} threw a runtime script error: "${errorMessage}". Inspect its inline script and null DOM references, fix the issue via patch_html or write_html, and verify all interactive controls run cleanly without errors.`
          : `页面 ${filePath} 运行时报错：「${errorMessage}」。请立刻排查该页内的脚本逻辑与 DOM 空值引用，使用 patch_html 或 write_html 彻底修复此异常，并确保页面所有按钮和交互均正常运行且零报错。`,
      });
    },
    [runAgentStream]
  );

  const handleCommitManualEdit = useCallback(
    (
      filePath: string,
      nextHtml: string,
      summary: string,
      baseHtml?: string,
      opts?: { silent?: boolean; projectId?: string; keepalive?: boolean }
    ) => {
      if (!canWriteProject) return;
      const targetId = opts?.projectId || activeProjectIdRef.current;
      if (!targetId) return;
      const useKeepalive = Boolean(opts?.keepalive || pageUnloadingRef.current);
      void mutateAndPersistProject(
        targetId,
        (latest) => {
          const newVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
          const branchName = resolveActiveBranchName(
            latest,
            'prototype_html',
            filePath,
            'manual-edit'
          );
          const prevVerLen = latest.versions.length;
          const parentBeforeBackup = resolveParentVersionId(latest, 'prototype_html', filePath);
          const matchedScreen = latest.productGraph.screens.find((s) => s.filePath === filePath);
          const rawTargetTitle = matchedScreen?.title?.trim();
          const backupTargetLabel =
            localeRef.current === 'en' && rawTargetTitle === '首页'
              ? 'Home'
              : rawTargetTitle || filePath;
          const backedUpVersions = ensureSnapshotBeforeOverwrite(
            latest,
            {
              kind: 'prototype_html',
              filePath,
              label:
                localeRef.current === 'en'
                  ? `Auto-backup before manual edit (${backupTargetLabel})`
                  : `手动编辑前自动备份（${backupTargetLabel}）`,
            },
            undefined,
            optimisticVersionActorRef.current
          );
          const parentVersionId =
            backedUpVersions.length > prevVerLen
              ? backedUpVersions[backedUpVersions.length - 1]?.id ?? parentBeforeBackup
              : parentBeforeBackup;
          const nextVersions: ArtifactVersionRecord[] = [
            ...backedUpVersions,
            {
              id: newVerId,
              projectId: latest.id,
              parentVersionId,
              branchName,
              stage: 'prototype',
              kind: 'prototype_html',
              filePath,
              label: summary,
              content: nextHtml,
              createdAt: new Date().toISOString(),
              ...optimisticVersionActorFieldsRef.current,
            },
          ];
          return normalizeProjectScreens({
            ...latest,
            stageSync: prepareStageSyncBeforePrototypeMutation(latest),
            files: { ...latest.files, [filePath]: nextHtml },
            versions: nextVersions,
            activeVersionByKey: {
              ...(latest.activeVersionByKey || {}),
              [getArtifactVersionKey('prototype_html', filePath)]: newVerId,
            },
          });
        },
        {
          keepalive: useKeepalive,
          backupServerBeforeOverwrite: true,
          ...(baseHtml !== undefined ? { explicitBaseFiles: { [filePath]: baseHtml } } : {}),
        }
      ).then(({ ok }) => {
        if (ok && (opts?.silent || useKeepalive)) return;
        if (ok) notify(`已保存：${summary}`);
      });
    },
    [canWriteProject, mutateAndPersistProject, notify]
  );

  const handleSubmitDrawAnnotation = useCallback(
    async (submission: DrawAnnotationSubmission) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      await runAgentStream(proj, {
        stageOverride: 'prototype',
        prompt:
          localeRef.current === 'en'
            ? `Apply targeted changes to the annotated prototype region: ${submission.note}`
            : `针对原型圈选区域进行局部修改：${submission.note}`,
        annotation: submission,
      });
    },
    [runAgentStream]
  );

  const activeProjectStreaming: StreamingChatState =
    activeProject && streaming.active && streaming.projectId === activeProject.id
      ? streaming
      : EMPTY_STREAMING;
  const otherBusyProject =
    streaming.active && streaming.projectId && streaming.projectId !== activeProject?.id
      ? projects.find((p) => p.id === streaming.projectId) || null
      : null;

  return (
    <StudioErrorBoundary>
        <div className="od-viewport-shell flex h-screen w-screen flex-col overflow-hidden bg-white">
          {/* Top Multi-Tab Studio Chrome */}
          <WorkspaceChrome
            activeView={activeView}
            homeSection={homeSection}
            activeProjectId={activeProjectId}
            openProjectIds={openProjectIds}
            projects={projects}
            railOpen={railOpen}
            isLiveModel={isLiveModel}
            modelLabel={activeModelName}
            modelTooltip={activeModelTooltip}
            authMode={authMode}
            authRequired={authRequired}
            user={user}
            canWriteProject={canWriteProject}
            onToggleRail={handleToggleRail}
            onGoHome={goHomeView}
            onSelectProjectTab={openProjectTab}
            onCloseProjectTab={closeProjectTab}
            onOpenNewProject={handleOpenNewProject}
            onOpenCommandPalette={handleOpenCommandPalette}
            onOpenModelSettings={handleOpenModelSettings}
            onOpenAuth={handleOpenAuthModal}
            incomingNotification={incomingNotification}
            onRealtimeNotificationReceived={handleRealtimeNotificationReceived}
            onWorkspaceNotificationSync={handleWorkspaceNotificationSync}
            onNavigateNotification={handleNavigateNotification}
            onUnauthorized={handleUnauthorized}
          />

          {/* Entry Home View OR Deep-Link Loading Shell OR Split-Pane Project Workspace */}
          {activeView === 'project' && !activeProject && workspaceLoading ? (
            <div className="flex flex-1 items-center justify-center bg-[#fafaf9] text-[13px] text-[#666560]">
              {tx('正在载入项目工作区...', 'Loading project workspace...')}
            </div>
          ) : activeView === 'home' || !activeProject ? (
            <EntryHomeView
              railOpen={railOpen}
              onCloseRail={handleCloseRail}
              section={homeSection}
              projects={projects}
              trashedProjects={trashedProjects}
              trashedCount={trashedCount}
              trashLoading={trashLoading}
              catalog={catalog}
              tokensBySlug={tokensBySlug}
              isLiveModel={isLiveModel}
              modelLabel={activeModelName}
              modelTooltip={activeModelTooltip}
              creating={creating}
              selectedDesignSystemSlug={heroSelectedDs}
              selectedDesignSystemLocked={heroDsLocked}
              onSelectDesignSystemSlug={handleSelectHeroDs}
              projectSort={homeProjectSort}
              onChangeProjectSort={setHomeProjectSort}
              projectSearch={homeProjectSearch}
              onChangeProjectSearch={setHomeProjectSearch}
              onChangeSection={goHomeView}
              projectsHydrated={!workspaceLoading && (!authRequired || Boolean(user))}
              initialHomeQuery={homeSyncQuery}
              homeQuerySyncRev={homeQuerySyncRev}
              onHomeFiltersChange={handleHomeFiltersChange}
              onOpenProject={openProjectTab}
              onRenameProject={handleRenameProject}
              onDuplicateProject={handleDuplicateProject}
              onDeleteProject={handleDeleteProject}
              onRestoreProject={handleRestoreProject}
              onPermanentDeleteProject={handlePermanentDeleteProject}
              onEmptyTrash={handleEmptyTrash}
              onUpdateProjectLifecycle={handleUpdateProjectLifecycle}
              onImportProjectArchive={handleImportProjectArchive}
              importingProject={importingProject}
              onCreateFromHero={handleCreateFromHero}
              onPreviewDesignSystem={handlePreviewDesignSystemItem}
              onEditDesignSystem={handleEditDesignSystemItem}
              onDuplicateDesignSystem={handleDuplicateDesignSystemItem}
              onOpenCreateDesignSystem={handleOpenCreateDesignSystem}
              onOpenExtractUrlDesignSystem={handleOpenExtractUrlDesignSystem}
              onOpenImportDesignSystem={handleOpenImportDesignSystem}
              onOpenSubscriptionsModal={handleOpenSubscriptionsModal}
              onOpenBrandAssetsModal={handleOpenHomeBrandAssetsModal}
              brandAssetCount={brandAssets.length}
              brandAssets={brandAssets}
              brandFontCss={brandFontCss}
              resourceInlineMap={resourceInlineMap}
              workspaceResources={workspaceResources}
              brandKits={brandKits}
              selectedBrandKitId={heroSelectedBrandKitId}
              onClearSelectedBrandKit={() => setHeroSelectedBrandKitId(null)}
              resourceFeeds={resourceFeeds}
              resourceSubscriptions={resourceSubscriptions}
              canManageOfficialLock={canManageOfficialLock}
              onCreateResource={handleCreateWorkspaceResource}
              onUpdateResource={handleUpdateWorkspaceResource}
              onDeleteResource={handleDeleteWorkspaceResource}
              onUpsertBrandKit={handleUpsertBrandKit}
              onDeleteBrandKit={handleDeleteBrandKit}
              onFeedsOrSubscriptionsChanged={async () => {
                await Promise.all([
                  refreshWorkspaceResources(activeProjectId),
                  refreshCatalog(),
                ]);
              }}
              onUseBrandKit={handleUseBrandKitFromHome}
              onEnsureDesignSystemTokens={handleEnsureDesignSystemTokens}
              onNotify={notify}
              onSyncAllSubscriptions={handleSyncAllSubscriptions}
              subscriptions={dsSubscriptions}
              subscriptionsHydrated={dsSubscriptionsHydrated}
              syncingSubscriptions={syncingSubscriptions}
              onOpenModelSettings={handleOpenModelSettings}
              onCreateShowcase={handleCreateShowcase}
              creatingShowcase={creatingShowcase}
              canWriteProject={canWriteProject}
              canDeleteProject={canDeleteProject}
              canWriteDesignSystem={canWriteDesignSystem}
              canManageVault={canManageVault}
            />
          ) : (
            <div className="od-viewport-body flex h-[calc(100vh-42px)] w-full min-h-0 flex-col overflow-hidden bg-white md:flex-row">
              {/* Mobile Single-Pane Switcher (< 768px) so Chat & Canvas never crush each other */}
              {isMobileViewport && (
                <div
                  data-hidesign-top-region="mobile-switcher"
                  className="flex h-9 shrink-0 items-center justify-between border-b border-black/[0.06] bg-[#f8f8f7] px-2.5"
                >
                  <div className="grid h-7 grid-cols-2 gap-0.5 rounded-[6px] bg-black/[0.06] p-[2px] text-[12px]">
                    <button
                      type="button"
                      onClick={() => setMobilePane('chat')}
                      className={`inline-flex h-full items-center justify-center gap-1.5 rounded-[4px] px-3 transition ${
                        mobilePane === 'chat'
                          ? 'bg-white font-medium text-[#141413] shadow-xs'
                          : 'text-[#666560]'
                      }`}
                    >
                      <span>{tx('对话', 'Chat')}</span>
                      {activeProjectStreaming.active && (
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#15803d]" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMobilePane('canvas')}
                      className={`inline-flex h-full items-center justify-center rounded-[4px] px-3 transition ${
                        mobilePane === 'canvas'
                          ? 'bg-white font-medium text-[#141413] shadow-xs'
                          : 'text-[#666560]'
                      }`}
                    >
                      {tx('画布', 'Canvas')}
                    </button>
                  </div>
                  <span className="max-w-[180px] truncate text-[11.5px] text-[#8e8d87]">
                    <RawText>{activeProject.name}</RawText>
                  </span>
                </div>
              )}

              {/* Left Resizable Chat Pane (Full-width tab on mobile, resizable split on md+; stays mounted across mobile tab switches & Split View breakpoint crossings so unsent drafts, attachments, @-chips, and scroll state are never destroyed) */}
              <div
                ref={chatPaneContainerRef}
                style={
                  isMobileViewport || chatCollapsed
                    ? undefined
                    : { width: chatWidth, maxWidth: '46vw' }
                }
                className={
                  isMobileViewport
                    ? mobilePane === 'chat'
                      ? 'min-h-0 w-full flex-1'
                      : 'hidden'
                    : chatCollapsed
                      ? 'hidden'
                      : 'h-full min-w-[260px] shrink-0 min-h-0 lg:min-w-[290px]'
                }
              >
                <ProjectChatPane
                  project={activeProject}
                  stage={stage}
                  workflow={activeWorkflow!}
                  activeFilePath={activeProject.activeScreenFilePath || 'index.html'}
                  catalog={catalog}
                  workspaceResources={workspaceResources}
                  brandKits={brandKits}
                  byok={effectiveChatByok}
                  vaultProvider={vaultStatus.configured ? vaultStatus.provider : undefined}
                  savedModels={vaultStatus.savedModels}
                  activeModelId={vaultStatus.activeModelId}
                  fastModelId={vaultStatus.fastModelId}
                  flagshipModelId={vaultStatus.flagshipModelId}
                  streaming={activeProjectStreaming}
                  streamingTextStore={streamingTextStoreRef.current ?? undefined}
                  globalStreamingActive={streaming.active}
                  otherProjectBusyName={otherBusyProject?.name}
                  queuedItems={queuedItems}
                  quotedContext={quotedContext}
                  onClearQuote={handleClearQuote}
                  onSetQuote={handleSetQuote}
                  onCollapse={handleCollapseChat}
                  onSwitchStage={handleChangeStage}
                  onViewStageOnCanvas={handleViewStageOnCanvas}
                  onExecuteStageProposal={handleChatExecuteStageProposal}
                  onSelectDesignSystem={handleChatSelectDesignSystem}
                  onOpenDesignSystemPreview={handleChatOpenDesignSystemPreview}
                  onOpenDesignSystemEdit={handleChatOpenDesignSystemEdit}
                  onOpenCreateDesignSystem={handleOpenCreateDesignSystem}
                  onOpenExtractUrlDesignSystem={handleOpenExtractUrlDesignSystem}
                  onRespondGenUI={handleChatRespondGenUI}
                  onSendMessage={handleChatSendMessage}
                  onEnqueueMessage={handleChatEnqueueMessage}
                  onRemoveQueuedItem={handleChatRemoveQueuedItem}
                  onStopStreaming={handleStopStreaming}
                  onRetryPrompt={handleChatRetryPrompt}
                  onSelectSavedModel={handleChatSelectSavedModel}
                  onOpenModelSettings={handleOpenModelSettings}
                  canWriteProject={canWriteProject}
                  canWriteDesignSystem={canWriteDesignSystem}
                  canManageVault={canManageVault}
                />
              </div>

              {/* Resizable Split Handle (desktop / tablet with expanded invisible touch hit zone) */}
              {!isMobileViewport && !chatCollapsed && (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={tx('拖拽调整对话栏宽度', 'Drag to resize chat pane')}
                  data-split-resizer="true"
                  onPointerDown={startSplitResize}
                  className="relative z-20 w-[3px] shrink-0 touch-none cursor-col-resize bg-transparent transition after:absolute after:inset-y-0 after:-inset-x-2 after:content-[''] hover:bg-black/15"
                  title={tx('拖拽调整对话栏宽度', 'Drag to resize chat pane')}
                />
              )}
              {resizingSplit && !isMobileViewport && !chatCollapsed && (
                <div
                  aria-hidden="true"
                  className="fixed inset-0 z-[120] cursor-col-resize select-none"
                />
              )}

              {/* Right 3-Stage Workspace */}
              <div
                ref={rightPaneRef}
                className={
                  isMobileViewport
                    ? mobilePane === 'canvas'
                      ? 'min-h-0 min-w-0 w-full flex-1'
                      : 'hidden'
                    : 'h-full min-w-0 flex-1'
                }
              >
                <ProjectRightWorkspace
                  project={activeProject}
                  stage={stage}
                  workflow={activeWorkflow!}
                  chatCollapsed={chatCollapsed}
                  catalog={catalog}
                  designMd={activeProjectDesignMd}
                  tokensCss={activeProjectTokensCss}
                  tokensPending={activeTokensPending}
                  brandAssets={brandAssets}
                  workspaceResources={workspaceResources}
                  brandKits={brandKits}
                  resourceFontCss={resourceFontCss}
                  resourceInlineMap={resourceInlineMap}
                  canManageOfficialLock={canManageOfficialLock}
                  resourceDrawerOpen={resourceDrawerOpen}
                  onToggleResourceDrawer={() => setResourceDrawerOpen((v) => !v)}
                  onChangeMountedBrandKit={handleChangeProjectBrandKit}
                  onToggleBindResource={handleToggleProjectBoundResource}
                  onCreateResource={handleCreateWorkspaceResource}
                  onPromoteResource={async (id) => {
                    await handleUpdateWorkspaceResource(id, { promoteToWorkspace: true });
                  }}
                  onDeleteResource={handleDeleteWorkspaceResource}
                  onOpenFullResourceLibrary={() => goHomeView('resources')}
                  onSyncProjectResources={handleSyncActiveProjectResources}
                  onOpenBrandAssetsModal={handleOpenBrandAssetsModal}
                  onNotify={notify}
                  saving={saving}
                  agentBusy={streaming.active}
                  agentStage={activeProjectStreaming.active ? activeProjectStreaming.stage : undefined}
                  agentStatusLabel={
                    activeProjectStreaming.active
                      ? [...activeProjectStreaming.toolSteps].reverse().find((s) => s.status === 'running')
                          ?.label ||
                        (activeProjectStreaming.hasText || activeProjectStreaming.text
                          ? 'HiDesign 输出回复中...'
                          : activeProjectStreaming.hasThinking || activeProjectStreaming.thinking
                            ? 'HiDesign 整理思路中...'
                            : 'HiDesign 连接中...')
                      : undefined
                  }
                  onStopAgent={handleStopStreaming}
                  isLiveModel={isLiveModel}
                  openCritiqueCount={openCritiqueCount}
                  onOpenModelSettings={handleOpenModelSettings}
                  onExpandChat={handleExpandChat}
                  onChangeStage={handleChangeStage}
                  onSelectTension={handleSelectTension}
                  shufflingTensionId={
                    shufflingTension && shufflingTension.projectId === activeProject.id
                      ? shufflingTension.tensionId
                      : null
                  }
                  onUpdateTension={handleUpdateTension}
                  onShuffleTension={handleShuffleTension}
                  onSelectDesignSystem={handleChatSelectDesignSystem}
                  onPreviewDesignSystem={handlePreviewDesignSystemItem}
                  onEditDesignSystem={handleEditDesignSystemItem}
                  onDuplicateDesignSystem={handleDuplicateDesignSystemItem}
                  onOpenCreateDesignSystem={handleOpenCreateDesignSystem}
                  onOpenExtractUrlDesignSystem={handleOpenExtractUrlDesignSystem}
                  onOpenImportDesignSystem={handleOpenImportDesignSystem}
                  onSelectWireframeTemplate={handleSelectWireframeTemplate}
                  onChangeWireframeConfig={handleChangeWireframeConfig}
                  onGenerateIdeaSpec={handleGenerateIdeaSpec}
                  onUpdateIdeaScope={handleUpdateIdeaScope}
                  onUpdateIdeaScopeOption={handleUpdateIdeaScopeOption}
                  onAddIdeaScopeOption={handleAddIdeaScopeOption}
                  onDeleteIdeaScopeOption={handleDeleteIdeaScopeOption}
                  onRefineIdeaScope={handleRefineIdeaScope}
                  onSyncSketchFromIdea={handleSyncSketchFromIdea}
                  onSyncPrototypeFromIdea={handleSyncPrototypeFromIdea}
                  onSyncPrototypeFromSketch={handleSyncPrototypeFromSketch}
                  onDismissSketchDrift={handleDismissSketchDrift}
                  onDismissPrototypeDrift={handleDismissPrototypeDrift}
                  onDismissPrototypeDesignSystemDrift={handleDismissPrototypeDesignSystemDrift}
                  onReverseSyncFromPrototype={handleReverseSyncFromPrototype}
                  onDismissReverseDrift={handleDismissReverseDrift}
                  onUpdateBrief={handleUpdateBrief}
                  onGenerateWireframeSketch={handleGenerateWireframeSketch}
                  onFixRuntimeError={handleFixRuntimeError}
                  streamingHtmlPreview={
                    streamingHtmlPreview && streamingHtmlPreview.projectId === activeProject.id
                      ? streamingHtmlPreview.frame
                      : null
                  }
                  autoAuditRequest={
                    autoAuditRequest && autoAuditRequest.projectId === activeProject.id
                      ? autoAuditRequest
                      : null
                  }
                  onFirstFrameTelemetry={handleFirstFrameTelemetry}
                  selectedSketchElementIds={selectedSketchElementIds}
                  onSelectedSketchElementsChange={setSelectedSketchElementIds}
                  onRegisterSketchSelectionReader={handleRegisterSketchSelectionReader}
                  onTidyFreedrawSketch={handleTidyFreedrawSketch}
                  onSketchSceneChange={handleSketchSceneChange}
                  onSaveSketch={handleSaveSketch}
                  onSelectScreenFile={handleSelectScreenFile}
                  onAddScreenFile={handleAddScreenFile}
                  onRenameScreenFile={handleRenameScreenFile}
                  onDeleteScreenFile={handleDeleteScreenFile}
                  onReorderScreens={handleReorderScreens}
                  onDuplicateScreenFile={handleDuplicateScreenFile}
                  onSetEntryScreen={handleSetEntryScreen}
                  onUpdatePrototypeConfig={handleUpdatePrototypeConfig}
                  onSplitToMultiPage={handleSplitToMultiPage}
                  onMergeToSinglePage={handleMergeToSinglePage}
                  onCollapseToSinglePage={handleCollapseToSinglePage}
                  onFillMissingStatesWithAi={handleFillMissingStatesWithAi}
                  onCreateBrokenLinkScreen={handleCreateBrokenLinkScreen}
                  onConvertBrokenLinksToInPage={handleConvertBrokenLinksToInPage}
                  viewState={prototypeViewState}
                  onViewStateChange={setPrototypeViewState}
                  onViewportChange={handlePrototypeViewportChange}
                  initialWorkspaceQuery={workspaceSyncQuery}
                  workspaceQuerySyncRev={workspaceQuerySyncRev}
                  externalOverlayOpen={shareModalOpen || critiqueOpen || versionsOpen}
                  onWorkspaceViewChange={handleWorkspaceViewChange}
                  onUpdateTweaks={handleUpdateTweaks}
                  onCommitManualEdit={handleCommitManualEdit}
                  onSubmitDrawAnnotation={handleSubmitDrawAnnotation}
                  onCreateCanvasComment={handleCreateCanvasComment}
                  onResolveComment={handleResolveComment}
                  onDeleteComment={handleDeleteComment}
                  onQuoteToChat={handleQuoteToChat}
                  onDigestAllComments={handleDigestComments}
                  onToggleCritique={handleToggleCritique}
                  onToggleVersions={handleToggleVersions}
                  onOpenShare={handleOpenShare}
                  onRegisterSketchFlush={handleRegisterSketchFlush}
                  onRegisterSketchRemoteApplier={handleRegisterSketchRemoteApplier}
                  onRegisterTweaksFlush={handleRegisterTweaksFlush}
                  onRegisterManualEditFlush={handleRegisterManualEditFlush}
                  onRegisterCodeLeaveGuard={handleRegisterCodeLeaveGuard}
                  canWriteProject={canWriteProject}
                  canWriteDesignSystem={canWriteDesignSystem}
                  canManageComments={canManageComments}
                  canManageVault={canManageVault}
                  currentUserId={user?.id}
                  workspaceMembers={workspaceMembers}
                  collabPeers={collab.peers}
                  collabCursorStore={collab.cursorStore}
                  collabTransport={collab.transport}
                  onSendCollabCursor={collab.sendCursor}
                  onSendSketchOps={collab.sendSketchOps}
                  onRemoteSketchApplied={handleRemoteSketchApplied}
                  canvasSyncedSketchJson={activeCanvasSyncedSketchJson}
                  focusCommentId={focusCommentId}
                  onFocusCommentConsumed={handleFocusCommentConsumed}
                />
              </div>
              <ProjectPrepaintScripts />
            </div>
          )}

          {/* Modals & Drawers */}
          <CommandPaletteModal
            open={cmdOpen}
            projects={projects}
            activeProject={visibleActiveProject}
            designSystems={catalog?.designSystems || []}
            onClose={() => setCmdOpen(false)}
            onOpenProject={openProjectTab}
            onNewProject={() => goHomeView('home')}
            onChangeStage={(st) => {
              handleChangeStage(st);
              setMobilePane('canvas');
            }}
            onSelectDesignSystem={(slug) => {
              const found = findDesignSystemBySlug(slug, catalog?.designSystems);
              applyDesignSystemToActive(slug, found?.name);
            }}
            onOpenDesignSystems={() => goHomeView('design-systems')}
            onOpenResourceLibrary={() => goHomeView('resources')}
            onToggleResourceDrawer={
              visibleActiveProject ? () => setResourceDrawerOpen((v) => !v) : undefined
            }
            resourceCount={workspaceResources.filter((r) => !r.projectId && !r.deprecated).length}
            onEditDesignSystem={(item) => openDesignSystemModal(item, 'edit')}
            onOpenExtractUrlDesignSystem={handleOpenExtractUrlDesignSystem}
            onOpenImportDesignSystem={handleOpenImportDesignSystem}
            onOpenSubscriptionsModal={handleOpenSubscriptionsModal}
            onOpenModelSettings={() => setModelModalOpen(true)}
            onOpenShare={() => {
              if (visibleActiveProject) {
                setCritiqueOpen(false);
                setVersionsOpen(false);
                setShareModalOpen(true);
                void refreshActiveProjectComments(visibleActiveProject.id);
              }
            }}
            onToggleCritique={
              visibleActiveProject
                ? () => {
                    setVersionsOpen(false);
                    setCritiqueOpen((v) => !v);
                  }
                : undefined
            }
            onToggleVersions={
              visibleActiveProject
                ? () => {
                    flushSyncLocalDrafts();
                    setCritiqueOpen(false);
                    setVersionsOpen((prev) => {
                      const nextOpen = !prev;
                      if (nextOpen) {
                        void refreshActiveProject(visibleActiveProject.id);
                      }
                      return nextOpen;
                    });
                  }
                : undefined
            }
            authMode={authMode}
            authRequired={authRequired}
            canWriteProject={canWriteProject}
            canWriteDesignSystem={canWriteDesignSystem}
            workspaces={workspaces}
            onSwitchWorkspace={
              user?.authSource === 'proxy'
                ? undefined
                : (wsId) => {
                    void handleQuickSwitchWorkspace(wsId);
                  }
            }
            onOpenAuth={handleOpenAuthModal}
            onSelectScreenFile={
              visibleActiveProject
                ? (filePath) => {
                    setMobilePane('canvas');
                    markProjectUrlNavOverride(visibleActiveProject.id, {
                      stage: true,
                      screen: true,
                    });
                    void mutateAndPersistProject(visibleActiveProject.id, (latest) => ({
                      ...latest,
                      activeStage: 'prototype',
                      activeScreenFilePath: filePath,
                    }));
                  }
                : undefined
            }
            onSetViewState={
              visibleActiveProject
                ? (vs) => {
                    setMobilePane('canvas');
                    setPrototypeViewState(vs);
                  }
                : undefined
            }
            onSetThemePolarity={
              visibleActiveProject
                ? (polarity: ThemePolarity) => {
                    setMobilePane('canvas');
                    void mutateAndPersistProject(visibleActiveProject.id, (latest) => ({
                      ...latest,
                      productGraph: {
                        ...latest.productGraph,
                        tweaks: applyDesignTweaksPatch(latest.productGraph.tweaks, {
                          themePolarity: polarity,
                          darkMode: polarity === 'dark',
                        }),
                      },
                    }));
                  }
                : undefined
            }
            activeViewState={prototypeViewState}
            activeThemePolarity={
              visibleActiveProject
                ? getTweaksThemePolarity(visibleActiveProject.productGraph.tweaks)
                : 'auto'
            }
          />

          {modelModalOpen && (
            <ModelSettingsModal
              open={modelModalOpen}
              config={byok}
              vaultStatus={vaultStatus}
              usage={usage}
              onUsageChange={setUsage}
              canManageVault={canManageVault}
              userRoleLabel={getWorkspaceRoleLabel(user?.role, roleCtx, locale)}
              onSaveVault={handleSaveVault}
              onSelectSavedModel={handleSelectSavedModel}
              onDeleteSavedModel={handleDeleteSavedModel}
              onUpdateModelRouting={handleUpdateModelRouting}
              onClearVault={handleClearVault}
              onRequireAuth={handleOpenAuth}
              onClose={() => {
                setModelModalOpen(false);
                if (vaultStatus.configured) {
                  setByok({
                    provider: vaultStatus.provider || DEFAULT_BYOK.provider,
                    model: vaultStatus.model || DEFAULT_BYOK.model,
                    baseUrl: vaultStatus.baseUrl || '',
                    apiKey: '',
                    visionSupported: vaultStatus.visionOverride,
                  });
                }
              }}
            />
          )}

          {authModalOpen && (
            <AuthModal
              open={authModalOpen}
              user={user}
              workspaces={workspaces}
              membersRefreshSeq={membersRefreshSeq}
              authMode={authMode}
              authRequired={authRequired}
              authCapabilities={authCapabilities}
              initialAccountTab={accountModalTab}
              onAccountTabChange={setAccountModalTab}
              onAuthed={(nextUser) => {
                setWorkspaceLoading(true);
                setUser(nextUser);
                resetTokenFetchState();
                setTokensBySlug({});
                notify(
                  authMode === 'password'
                    ? '已解锁工作空间'
                    : `已登录「${nextUser.workspaceName}」`
                );
                void loadWorkspaceData();
              }}
              onWorkspaceSync={handleWorkspaceSync}
              onProfileUpdated={(nextUser) => {
                setUser(nextUser);
                setWorkspaceMembers((prev) =>
                  prev.map((m) =>
                    m.userId === nextUser.id
                      ? { ...m, name: nextUser.name, avatarUrl: nextUser.avatarUrl }
                      : m
                  )
                );
                notify('个人资料已更新');
              }}
              onLogout={async () => {
                await fetch('/api/auth/logout', { method: 'POST' });
                clearWorkspaceSessionState({
                  openAuthModal: authRequired,
                  notifyMessage: authMode === 'password' ? '已锁定工作空间' : '已退出登录',
                });
                await loadWorkspaceData();
              }}
              onAccountDeleted={async () => {
                clearWorkspaceSessionState({
                  openAuthModal: authRequired,
                  notifyMessage: '账号已永久注销',
                });
                await loadWorkspaceData();
              }}
              onUnauthorized={handleUnauthorized}
              onClose={() => {
                setAuthModalOpen(false);
                if (authMode === 'accounts' && user && !user.isGuest) {
                  setMembersRefreshSeq((s) => s + 1);
                }
              }}
            />
          )}

          {Boolean(previewDsState) && (
            <DesignSystemPreviewModal
              open={Boolean(previewDsState)}
              item={previewDsState?.item || null}
              initialTab={previewDsState?.initialTab || 'specimen'}
              actionLabel={
                visibleActiveProject
                  ? tx('应用到当前项目', 'Apply to Current Project')
                  : tx('选中此设计规范', 'Select Design System')
              }
              canWriteDesignSystem={canWriteDesignSystem}
              canApply={canWriteProject}
              workspaceResources={workspaceResources}
              onApply={(item) => {
                if (visibleActiveProject) {
                  applyDesignSystemToActive(item.slug, item.name);
                } else {
                  handleSelectHeroDs(item.slug);
                  goHomeView('home');
                  notify(`已选中「${item.name}」`);
                }
              }}
              onUpdated={(updated, nextCatalog, nextBundle) => {
                if (nextCatalog) {
                  setCatalog(nextCatalog);
                } else {
                  void refreshCatalog();
                }
                setPreviewDsState((curr) => (curr ? { ...curr, item: updated } : null));
                const normalizedSlug = updated.slug.trim();
                if (nextBundle) {
                  if ((activeDsSlugRef.current || '').trim() === normalizedSlug) {
                    bundleFetchSeqRef.current += 1;
                    setDesignBundle({
                      slug: normalizedSlug,
                      projectId: activeProjectIdRef.current,
                      designMd: nextBundle.designMd,
                      tokensCss: nextBundle.tokensCss,
                    });
                  }
                  if (normalizedSlug) {
                    setTokensBySlug((prev) =>
                      Object.prototype.hasOwnProperty.call(prev, normalizedSlug) &&
                      prev[normalizedSlug] === nextBundle.tokensCss
                        ? prev
                        : { ...prev, [normalizedSlug]: nextBundle.tokensCss }
                    );
                  }
                } else {
                  void fetchDesignSystemBundle(updated.slug, {
                    forceActive: activeDsSlugRef.current === updated.slug,
                  });
                }
                if (canWriteProject && normalizedSlug) {
                  const normalizedLower = normalizedSlug.toLowerCase();
                  const editStamp = new Date().toISOString();
                  const affectedIds = projectsRef.current
                    .filter((p) => {
                      const cur = (p.productGraph.designSystemSlug || '').trim().toLowerCase();
                      const base = (p.stageSync?.prototypeBaseline?.designSystemSlug || '')
                        .trim()
                        .toLowerCase();
                      return cur === normalizedLower || base === normalizedLower;
                    })
                    .map((p) => p.id);
                  for (const projId of affectedIds) {
                    void mutateAndPersistProject(projId, (latest) => {
                      const nextSync = prepareStageSyncBeforeCustomDesignSystemEdit(
                        latest,
                        normalizedSlug,
                        editStamp
                      );
                      const isActiveOnLatest =
                        (latest.productGraph.designSystemSlug || '').trim().toLowerCase() ===
                        normalizedLower;
                      const nextTweaks = isActiveOnLatest
                        ? applyDesignTweaksPatch(
                            latest.productGraph.tweaks,
                            {
                              densityScale: latest.productGraph.tweaks.densityScale,
                              fontMood: 'design-system',
                              darkMode: false,
                              themePolarity: 'auto',
                            },
                            { replaceOptionalIfOmitted: true }
                          )
                        : latest.productGraph.tweaks;
                      if (
                        nextSync === latest.stageSync &&
                        nextTweaks === latest.productGraph.tweaks
                      ) {
                        return latest;
                      }
                      return {
                        ...latest,
                        stageSync: nextSync,
                        ...(nextTweaks !== latest.productGraph.tweaks
                          ? {
                              productGraph: {
                                ...latest.productGraph,
                                tweaks: nextTweaks,
                              },
                            }
                          : {}),
                      };
                    });
                  }
                }
                notify(`已保存自定义规范「${updated.name}」`);
              }}
              onDuplicated={(created, nextCatalog) => {
                if (nextCatalog) {
                  setCatalog(nextCatalog);
                } else {
                  void refreshCatalog();
                }
                if (visibleActiveProject && canWriteProject) {
                  applyDesignSystemToActive(created.slug, created.name);
                } else if (!visibleActiveProject) {
                  handleSelectHeroDs(created.slug);
                }
                setPreviewDsState({ item: created, initialTab: 'edit' });
                notify(`已复制为自建规范「${created.name}」`);
              }}
              onDeleted={(slug, nextCatalog) => {
                if (nextCatalog) {
                  setCatalog(nextCatalog);
                } else {
                  void refreshCatalog();
                }
                const normalizedSlug = slug.trim();
                if (normalizedSlug) {
                  setTokensBySlug((prev) =>
                    Object.prototype.hasOwnProperty.call(prev, normalizedSlug) &&
                    prev[normalizedSlug] === ''
                      ? prev
                      : { ...prev, [normalizedSlug]: '' }
                  );
                }
                if (activeProject?.productGraph.designSystemSlug === slug) {
                  applyDesignSystemToActive('vercel', 'Vercel');
                }
                if (heroSelectedDs === slug) {
                  setHeroSelectedDs('claude');
                  setHeroDsLocked(false);
                }
                notify('已删除自定义设计规范');
              }}
              onTabChange={handlePreviewDsTabChange}
              onRegisterCloseGuard={handleRegisterDsCloseGuard}
              onRequireAuth={handleOpenAuth}
              onClose={() => {
                const deferred = deferredPopStateTargetRef.current;
                deferredPopStateTargetRef.current = null;
                setPreviewDsState(null);
                if (deferred) {
                  syncUrlPath(deferred.targetUrl, true);
                  applyParsedStudioLocation(deferred.parsed);
                }
              }}
            />
          )}

          {createDsOpen && (
            <CreateDesignSystemModal
              open={createDsOpen}
              byok={canManageVault ? byok : undefined}
              workspaceResources={workspaceResources}
              onCreated={(item, nextCatalog) => {
                if (nextCatalog) {
                  setCatalog(nextCatalog);
                } else {
                  void refreshCatalog();
                }
                if (visibleActiveProject) {
                  applyDesignSystemToActive(item.slug, item.name);
                } else {
                  handleSelectHeroDs(item.slug);
                }
                openDesignSystemModal(item, 'specimen');
                notify(`已生成品牌设计规范「${item.name}」`);
              }}
              onRequireAuth={handleOpenAuth}
              onClose={() => setCreateDsOpen(false)}
            />
          )}

          {extractUrlDsOpen && (
            <ExtractUrlDesignSystemModal
              open={extractUrlDsOpen}
              byok={canManageVault ? byok : undefined}
              isLiveModel={isLiveModel}
              applyActionLabel={
                visibleActiveProject
                  ? tx('保存并应用到当前项目', 'Save & Apply to Project')
                  : tx('保存到规范库', 'Save to Library')
              }
              onCreated={(item, nextCatalog, extra) => {
                if (nextCatalog) {
                  setCatalog(nextCatalog);
                } else {
                  void refreshCatalog();
                }
                if (extra?.createdBrandKit || (extra?.createdResources && extra.createdResources.length > 0)) {
                  void refreshWorkspaceResources(activeProjectId);
                }
                if (visibleActiveProject) {
                  applyDesignSystemToActive(item.slug, item.name);
                } else {
                  handleSelectHeroDs(item.slug);
                }
                openDesignSystemModal(item, 'specimen');
                notify(
                  extra?.createdBrandKit
                    ? `已提炼设计规范与品牌套装草稿「${extra.createdBrandKit.name}」`
                    : `已从网址提炼设计规范「${item.name}」`
                );
              }}
              onRequireAuth={handleOpenAuth}
              onClose={() => setExtractUrlDsOpen(false)}
            />
          )}

          {importDsOpen && (
            <ImportDesignSystemModal
              open={importDsOpen}
              onImported={(items, nextCatalog) => {
                if (nextCatalog) {
                  setCatalog(nextCatalog);
                } else {
                  void refreshCatalog();
                }
                const first = items[0];
                if (first) {
                  if (visibleActiveProject) {
                    applyDesignSystemToActive(first.slug, first.name);
                  } else {
                    handleSelectHeroDs(first.slug);
                  }
                  if (items.length === 1) {
                    openDesignSystemModal(first, 'specimen');
                  }
                }
                notify(
                  items.length === 1 && first
                    ? `已导入设计规范「${first.name}」`
                    : `已批量导入 ${items.length} 套设计规范`
                );
              }}
              onRequireAuth={handleOpenAuth}
              onClose={() => setImportDsOpen(false)}
            />
          )}

          {subscriptionsModalOpen &&
            (() => {
              const modalWorkspaceEpoch = workspaceLoadEpochRef.current;
              return (
                <DesignSystemSubscriptionsModal
                  key={user?.workspaceId || 'default'}
                  open={subscriptionsModalOpen}
                  subscriptions={dsSubscriptions}
                  canWriteDesignSystem={canWriteDesignSystem}
                  onSubscriptionsChanged={(nextSubs, nextCatalog, notice) => {
                    if (modalWorkspaceEpoch !== workspaceLoadEpochRef.current) return;
                    handleSubscriptionsChanged(nextSubs, nextCatalog);
                    if (notice) notify(notice);
                  }}
                  onRequireAuth={() => {
                    if (modalWorkspaceEpoch !== workspaceLoadEpochRef.current) return;
                    handleOpenAuth();
                  }}
                  onClose={() => setSubscriptionsModalOpen(false)}
                />
              );
            })()}

          {brandAssetsModalState.open && (
            <BrandAssetsModal
              open={brandAssetsModalState.open}
              assets={brandAssets}
              canWrite={canWriteDesignSystem}
              activeTargetTag={brandAssetsModalState.activeTargetTag}
              onApplyAssetToTarget={brandAssetsModalState.onApplyAsset}
              onUploadAsset={handleUploadBrandAsset}
              onDeleteAsset={handleDeleteBrandAsset}
              onClose={() => setBrandAssetsModalState({ open: false })}
            />
          )}

          {activeProject && (
            <>
              {shareModalOpen && (
                <ShareHandoffModal
                  open={shareModalOpen}
                  initialTab={shareModalTab}
                  onTabChange={setShareModalTab}
                  project={activeProject}
                  hydrating={Boolean(activeProject.listSummaryOnly)}
                  designSystem={
                    findDesignSystemBySlug(
                      activeProject.productGraph.designSystemSlug,
                      catalog?.designSystems
                    ) || null
                  }
                  designMd={activeProjectDesignMd}
                  tokensCss={activeProjectTokensCss}
                  brandFontCss={brandFontCss}
                  workspaceResources={workspaceResources}
                  brandKits={brandKits}
                  onOpenResourceLibrary={() => {
                    goHomeView('resources');
                  }}
                  agentBusy={streaming.active}
                  canShareProject={canShareProject}
                  canManageComments={canManageComments}
                  currentUserId={user?.id}
                  onClose={() => setShareModalOpen(false)}
                  onDigestComments={handleDigestComments}
                  onUpdateShareSettings={(input) =>
                    handleUpdateShareSettings(activeProject.id, input)
                  }
                  onResolveComment={(cid, resolved) => {
                    void handleResolveComment(cid, resolved);
                  }}
                  onDeleteComment={(cid) => {
                    void handleDeleteComment(cid);
                  }}
                  onSelectScreenFile={(filePath) => {
                    setMobilePane('canvas');
                    markProjectUrlNavOverride(activeProject.id, {
                      stage: true,
                      screen: true,
                    });
                    void mutateAndPersistProject(activeProject.id, (latest) => ({
                      ...latest,
                      activeStage: 'prototype',
                      activeScreenFilePath: filePath,
                    }));
                  }}
                  onFocusComment={(cmt) => {
                    const targetFile =
                      (cmt.filePath && cmt.filePath in (activeProject.files || {})
                        ? cmt.filePath
                        : undefined) ||
                      cmt.filePath ||
                      activeProject.activeScreenFilePath ||
                      'index.html';
                    setMobilePane('canvas');
                    markProjectUrlNavOverride(activeProject.id, {
                      stage: true,
                      screen: true,
                    });
                    void mutateAndPersistProject(activeProject.id, (latest) => ({
                      ...latest,
                      activeStage: 'prototype',
                      activeScreenFilePath: targetFile,
                    }));
                    setFocusCommentId(cmt.id);
                  }}
                />
              )}

              {critiqueOpen && (
                <CritiqueDrawer
                  open={critiqueOpen}
                hydrating={Boolean(activeProject.listSummaryOnly)}
                critiques={activeProject.critiques}
                activeStage={stage}
                hasIdeaReady={
                  Boolean(activeProject.productGraph.brief?.trim()) ||
                  (activeProject.productGraph.tensionCards || []).length > 0
                }
                hasSketchElements={Boolean(activeWorkflow?.hasSketch)}
                hasPrototypeFiles={
                  Object.keys(activeProject.files || {}).length > 0 ||
                  Boolean(activeProject.listSummaryOnly && (activeProject.screenCount ?? 0) > 0)
                }
                activeHtml={
                  activeProject.files[activeProject.activeScreenFilePath] ||
                  Object.values(activeProject.files || {})[0] ||
                  ''
                }
                activeFilePath={
                  activeProject.files[activeProject.activeScreenFilePath]
                    ? activeProject.activeScreenFilePath
                    : Object.keys(activeProject.files || {})[0] || 'index.html'
                }
                files={activeProject.files}
                screens={activeProject.productGraph.screens}
                isLiveModel={isLiveModel}
                agentBusy={streaming.active}
                canWriteProject={canWriteProject}
                canManageVault={canManageVault}
                onSelectScreenFile={(filePath) => {
                  setMobilePane('canvas');
                  markProjectUrlNavOverride(activeProject.id, {
                    stage: true,
                    screen: true,
                  });
                  void mutateAndPersistProject(activeProject.id, (latest) => ({
                    ...latest,
                    activeStage: 'prototype',
                    activeScreenFilePath: filePath,
                  }));
                }}
                onRunReview={() => {
                  setCritiqueOpen(false);
                  if (streaming.active) {
                    notify('已有任务正在运行，请等待完成后再执行设计走查');
                    return;
                  }
                  if (!isLiveModel) {
                    promptMissingModelConfig('执行设计走查');
                    return;
                  }
                  const targetStage = stage;
                  if (targetStage === 'sketch' && !activeWorkflow?.hasSketch) {
                    notify('请先在「2 草图」绘制或生成线框后再执行走查');
                    return;
                  }
                  if (
                    targetStage === 'prototype' &&
                    Object.keys(activeProject.files || {}).length === 0 &&
                    !(activeProject.listSummaryOnly && (activeProject.screenCount ?? 0) > 0)
                  ) {
                    notify('请先在「3 原型」生成页面后再执行设计走查');
                    return;
                  }
                  void (async () => {
                    let targetProj = activeProject;
                    if (targetProj.listSummaryOnly) {
                      targetProj = (await hydrateSummaryProject(targetProj.id)) || targetProj;
                    }
                    if (targetStage === 'prototype' && Object.keys(targetProj.files || {}).length === 0) {
                      notify('请先在「3 原型」生成页面后再执行设计走查');
                      return;
                    }
                    const isEnNow = localeRef.current === 'en';
                    const isMultiPageProtoReview =
                      targetStage === 'prototype' &&
                      Object.keys(targetProj.files || {}).length >= 2;
                    const reviewPayload =
                      targetStage === 'idea'
                        ? {
                            displayContent: isEnNow
                              ? 'Run Stage 1 requirement & scope completeness review'
                              : '执行「1 想法」需求与功能边界走查',
                            prompt: isEnNow
                              ? 'Run a thorough requirement & scope completeness review of Stage 1 (Idea): check target persona & scenario sharpness, direction differentiation & trade-offs, missing P0/P1 functional capabilities (onboarding/auth/empty/error/permission boundaries), mounted Brand Glossary & team checklist compliance, and visual system fit. Submit actionable findings via run_design_review.'
                              : '请对当前「1 想法」执行全面的需求完备性与功能边界走查：检查目标人群与核心场景清晰度、三个产品方向的差异化取舍、产品功能清单的完整度（是否遗漏关键异常/空态/权限或主流程缺口）、已挂载品牌术语表与走查清单合规度以及视觉设计规范契合度，并使用 run_design_review 工具提交结构化可执行建议。',
                          }
                        : targetStage === 'sketch'
                          ? {
                              displayContent: isEnNow
                                ? 'Run Stage 2 wireframe flow & state coverage review'
                                : '执行「2 草图」交互流转与状态覆盖走查',
                              prompt: isEnNow
                                ? 'Run a thorough wireframe architecture & UX flow critique of Stage 2 (Sketch): check for navigation dead-ends (screens missing back/exit/next transitions), missing empty/loading/error states, unclear primary CTA hierarchy, mounted Brand Glossary & dataset column alignment, and missing P0 scope coverage from Stage 1. Submit actionable findings via run_design_review.'
                                : '请对当前「2 草图」线框执行全面的信息架构与交互流转走查：重点排查交互死胡同（无返回/退出或断链节点）、缺失的空状态/加载/错误反馈、主次行动点层级模糊、品牌术语表与业务字段对齐度以及与「1 想法」核心功能的漏项，并使用 run_design_review 工具提交结构化可执行建议。',
                            }
                          : {
                              displayContent: isEnNow
                                ? 'Run design system & craft critique'
                                : '执行设计规范与质感走查',
                              prompt: isEnNow
                                ? 'Run a thorough design system compliance, team checklist & Brand Glossary audit, workspace res:// asset integrity, visual hierarchy, craft/anti-slop, accessibility, and usability critique across the prototype screens (include filePath per screen when multi-page, and submit findings via run_design_review).'
                                : '请对当前原型项目执行全面的设计规范、团队走查清单与品牌术语表合规度、空间 res:// 资源引用完整性、信息层级、视觉质感、无障碍对比度、反模板化与可用性走查（如涉及多页请标注对应 filePath，并使用 run_design_review 工具提交审查项）。',
                            };
                    void runAgentStream(targetProj, {
                      stageOverride: targetStage,
                      displayContent: reviewPayload.displayContent,
                      prompt: reviewPayload.prompt,
                      ...(isMultiPageProtoReview
                        ? {
                            contextRefs: [
                              {
                                id: `review-all-${Date.now()}`,
                                kind: 'file',
                                label: isEnNow ? 'All Screens' : '全部页面',
                                value: '*',
                              },
                            ],
                          }
                        : {}),
                    });
                  })();
                }}
                onFixAntiSlop={(findings: AntiSlopFinding[], targetFilePath?: string) => {
                  if (findings.length === 0) return;
                  setCritiqueOpen(false);
                  if (streaming.active) {
                    notify('已有任务正在运行，请等待完成后再修正质感问题');
                    return;
                  }
                  if (!isLiveModel) {
                    promptMissingModelConfig('修正质感问题');
                    return;
                  }
                  const targetFile =
                    (targetFilePath && activeProject.files[targetFilePath] ? targetFilePath : undefined) ||
                    activeProject.activeScreenFilePath ||
                    'index.html';
                  const isEnNow = localeRef.current === 'en';
                  const items = findings
                    .map((f, idx) =>
                      isEnNow
                        ? `${idx + 1}. [${f.severity} ${f.id}] ${translateUiText(f.title, 'en')}: ${translateUiText(f.message, 'en')} (${translateUiText(f.fix, 'en')})`
                        : `${idx + 1}. [${f.severity} ${f.id}] ${f.title}：${f.message}（${f.fix}）`
                    )
                    .join('\n');
                  void mutateAndPersistProject(activeProject.id, (latest) => ({
                    ...latest,
                    activeStage: 'prototype',
                    activeScreenFilePath: targetFile,
                  })).then(({ ok, project: protoProj }) => {
                    if (!ok || !protoProj) return;
                    void runAgentStream(protoProj, {
                      stageOverride: 'prototype',
                      displayContent: isEnNow
                        ? `Fix ${findings.length} UI craft ${findings.length === 1 ? 'issue' : 'issues'} in ${targetFile}`
                        : `修正 ${targetFile} 的 ${findings.length} 项界面质感问题`,
                      prompt: isEnNow
                        ? `Fix the following UI craft lint findings in ${targetFile} via patch_html or write_html while preserving full interactivity and current design system tokens:\n${items}`
                        : `请针对页面 ${targetFile} 修复以下界面质感自检命中的问题（使用 patch_html 或 write_html，保留完整交互与当前设计规范）：\n${items}`,
                    });
                  });
                }}
                onClose={() => setCritiqueOpen(false)}
                onFixCritique={(item: CritiqueItemRecord) => {
                  setCritiqueOpen(false);
                  if (streaming.active) {
                    notify('已有任务正在运行，请等待完成后再采纳修改');
                    return;
                  }
                  if (!isLiveModel) {
                    promptMissingModelConfig('采纳修改');
                    return;
                  }
                  const itemStage: StageMode = item.stage || 'prototype';
                  if (itemStage === 'prototype' && Object.keys(activeProject.files || {}).length === 0) {
                    notify('暂无可修改的原型页面');
                    return;
                  }
                  const targetFile =
                    itemStage === 'prototype' && item.filePath && activeProject.files[item.filePath]
                      ? item.filePath
                      : activeProject.activeScreenFilePath;
                  void mutateAndPersistProject(activeProject.id, (latest) => ({
                    ...latest,
                    activeStage: itemStage,
                    ...(itemStage === 'prototype' && targetFile && latest.files[targetFile]
                      ? { activeScreenFilePath: targetFile }
                      : {}),
                  })).then(({ ok, project: stageProj }) => {
                    if (!ok || !stageProj) return;
                    const isEnNow = localeRef.current === 'en';
                    void runAgentStream(stageProj, {
                      stageOverride: itemStage,
                      displayContent: isEnNow
                        ? `Apply critique fix: ${item.title}`
                        : `采纳审查建议：${item.title}`,
                      prompt: isEnNow
                        ? `Apply and fix critique item [id=${item.id}] "${item.title}"${item.filePath ? ` on ${item.filePath}` : ''}: ${item.fixPrompt}. Once fixed, call resolve_critiques with critiqueIds=["${item.id}"].`
                        : `请采纳并修复${item.filePath ? `页面 ${item.filePath} 的` : ''}设计审查项 [id=${item.id}]「${item.title}」：${item.fixPrompt}。修改完成后请调用 resolve_critiques 标记 critiqueIds=["${item.id}"] 为已处理。`,
                    }).then((finalProj) => {
                      if (!finalProj) return;
                      const alreadyResolved = finalProj.critiques.find((c) => c.id === item.id)?.resolved;
                      if (!alreadyResolved) {
                        void mutateAndPersistProject(finalProj.id, (latest) => ({
                          ...latest,
                          critiques: latest.critiques.map((c) =>
                            c.id === item.id ? { ...c, resolved: true } : c
                          ),
                        }));
                      }
                    });
                  });
                }}
                onFixAllCritiques={(openItems: CritiqueItemRecord[]) => {
                  if (openItems.length === 0) return;
                  setCritiqueOpen(false);
                  if (streaming.active) {
                    notify('已有任务正在运行，请等待完成后再批量采纳');
                    return;
                  }
                  if (!isLiveModel) {
                    promptMissingModelConfig('批量采纳审查意见');
                    return;
                  }
                  const targetStage: StageMode = openItems[0]?.stage || stage;
                  const sameStageItems = openItems.filter(
                    (c) => (c.stage || 'prototype') === targetStage
                  );
                  if (
                    targetStage === 'prototype' &&
                    Object.keys(activeProject.files || {}).length === 0
                  ) {
                    notify('暂无可修改的原型页面');
                    return;
                  }
                  const openIds = new Set(sameStageItems.map((c) => c.id));
                  const digest = sameStageItems
                    .map((c, idx) => `${idx + 1}. [id=${c.id}] ${c.title}：${c.fixPrompt}`)
                    .join('\n');
                  void mutateAndPersistProject(activeProject.id, (latest) => ({
                    ...latest,
                    activeStage: targetStage,
                  })).then(({ ok, project: stageProj }) => {
                    if (!ok || !stageProj) return;
                    const isEnNow = localeRef.current === 'en';
                    void runAgentStream(stageProj, {
                      stageOverride: targetStage,
                      displayContent: isEnNow
                        ? `Apply & fix all ${sameStageItems.length} design critique ${sameStageItems.length === 1 ? 'item' : 'items'}`
                        : `采纳并修复全部 ${sameStageItems.length} 条设计审查意见`,
                      prompt: isEnNow
                        ? `Apply and fix all ${sameStageItems.length} critique items below, then immediately call resolve_critiques(critiqueIds=${JSON.stringify(Array.from(openIds))}) once updates are complete:\n${digest}`
                        : `请采纳并修改以下全部 ${sameStageItems.length} 条设计审查意见，完成修复后立即调用 resolve_critiques(critiqueIds=${JSON.stringify(Array.from(openIds))}) 同步更新审查清单状态：\n${digest}`,
                    }).then((finalProj) => {
                      if (!finalProj) return;
                      const anyStillOpen = finalProj.critiques.some(
                        (c) => openIds.has(c.id) && !c.resolved
                      );
                      if (anyStillOpen) {
                        void mutateAndPersistProject(finalProj.id, (latest) => ({
                          ...latest,
                          critiques: latest.critiques.map((c) =>
                            openIds.has(c.id) ? { ...c, resolved: true } : c
                          ),
                        }));
                      }
                    });
                  });
                }}
                onToggleResolveCritique={(critiqueId, resolved) => {
                  if (!canWriteProject) return;
                  void mutateAndPersistProject(activeProject.id, (latest) => ({
                    ...latest,
                    critiques: latest.critiques.map((c) =>
                      c.id === critiqueId ? { ...c, resolved } : c
                    ),
                  }));
                  notify(resolved ? '已标记该审查项为已处理' : '已重新打开该审查项');
                }}
                onClearResolvedCritiques={() => {
                  if (!canWriteProject) return;
                  void mutateAndPersistProject(activeProject.id, (latest) => ({
                    ...latest,
                    critiques: latest.critiques.filter((c) => !c.resolved),
                  }));
                  notify('已清空已处理的审查记录');
                }}
              />
              )}

              {versionsOpen && (
                <VersionTreeModal
                  open={versionsOpen}
                projectId={activeProject.id}
                hydrating={Boolean(activeProject.listSummaryOnly)}
                projectName={activeProject.name}
                versions={activeProject.versions}
                currentFiles={activeProject.files}
                currentSketchJson={activeProject.sketchSceneJson}
                screens={activeProject.productGraph.screens}
                entryFilePath={resolveEntryScreenFilePath(activeProject)}
                initialViewState={prototypeViewState}
                initialViewport={prototypeViewportRef.current}
                activeStage={stage}
                activeScreenFilePath={
                  activeProject.activeScreenFilePath || resolveEntryScreenFilePath(activeProject)
                }
                activeVersionByKey={activeProject.activeVersionByKey}
                tokensCss={versionPreviewTokensCss}
                tokensPending={activeTokensPending}
                tweaks={activeProject.productGraph.tweaks}
                allowExternalAssets={Boolean(
                  activeProject.productGraph.prototypeConfig?.allowExternalAssets
                )}
                agentBusy={streaming.active}
                canWriteProject={canWriteProject}
                currentUserId={user?.id}
                authMode={authMode}
                onRefreshVersions={() => refreshActiveProject(activeProject.id, { notifyResult: true })}
                refreshingVersions={refreshingVersions}
                onClose={() => setVersionsOpen(false)}
                onFocusLiveArtifact={(target) => {
                  setMobilePane('canvas');
                  if (target.stage === 'sketch') {
                    markProjectUrlNavOverride(activeProject.id, { stage: true });
                    flushOffstageSketchOpsRef.current?.(activeProject.id);
                    void mutateAndPersistProject(
                      activeProject.id,
                      (latest) =>
                        latest.activeStage === 'sketch'
                          ? latest
                          : { ...latest, activeStage: 'sketch' },
                      { silent: true }
                    );
                  } else {
                    markProjectUrlNavOverride(activeProject.id, {
                      stage: true,
                      screen: true,
                    });
                    void mutateAndPersistProject(
                      activeProject.id,
                      (latest) =>
                        latest.activeStage === 'prototype' &&
                        latest.activeScreenFilePath === target.filePath
                          ? latest
                          : {
                              ...latest,
                              activeStage: 'prototype',
                              activeScreenFilePath: target.filePath,
                            },
                      { silent: true }
                    );
                  }
                }}
                onCreateSnapshot={async (input) => {
                  if (!canWriteProject) {
                    notify('当前角色为只读权限（查看者），无权创建快照');
                    return false;
                  }
                  if (input.kind === 'prototype_batch') {
                    const liveCandidates = Array.from(new Set(input.filePaths)).filter((fp) =>
                      Boolean(activeProject.files[fp]?.trim())
                    );
                    if (liveCandidates.length === 0) {
                      notify('当前画布暂无可保存的原型页面');
                      return false;
                    }
                    let savedCount = liveCandidates.length;
                    const { ok } = await mutateAndPersistProject(activeProject.id, (latest) => {
                      const liveTargets = Array.from(new Set(input.filePaths)).filter((fp) =>
                        Boolean(latest.files[fp]?.trim())
                      );
                      if (liveTargets.length === 0) return latest;
                      savedCount = liveTargets.length;
                      const now = Date.now();
                      const nowIso = new Date(now).toISOString();
                      const groupId =
                        liveTargets.length >= 2
                          ? `grp-${now}-${Math.random().toString(36).slice(2, 6)}`
                          : undefined;
                      const screenTitleByPath = new Map(
                        (latest.productGraph.screens || []).map((s) => [s.filePath, s.title])
                      );
                      const createdSnaps: ArtifactVersionRecord[] = [];
                      const nextActive: Record<string, string> = {
                        ...(latest.activeVersionByKey || {}),
                      };
                      liveTargets.forEach((fp, idx) => {
                        const liveHtml = latest.files[fp] || '';
                        const newVerId = `ver-${now}-${idx}-${Math.random().toString(36).slice(2, 5)}`;
                        const branchName = resolveActiveBranchName(
                          latest,
                          'prototype_html',
                          fp,
                          'main'
                        );
                        const pageTitle =
                          screenTitleByPath.get(fp)?.trim() ||
                          extractHtmlTitle(liveHtml) ||
                          fp.replace(/\.html$/i, '');
                        const snap: ArtifactVersionRecord = {
                          id: newVerId,
                          projectId: latest.id,
                          parentVersionId: resolveParentVersionId(latest, 'prototype_html', fp),
                          branchName,
                          stage: 'prototype',
                          kind: 'prototype_html',
                          filePath: fp,
                          label:
                            liveTargets.length >= 2 ? `${input.label} · ${pageTitle}` : input.label,
                          content: liveHtml,
                          createdAt: nowIso,
                          ...optimisticVersionActorFields,
                          ...(groupId ? { groupId, groupLabel: input.label } : {}),
                          ...(input.pinned ? { pinned: true } : {}),
                          ...(input.note ? { note: input.note } : {}),
                        };
                        createdSnaps.push(snap);
                        nextActive[getArtifactVersionKey('prototype_html', fp)] = newVerId;
                      });
                      return {
                        ...latest,
                        versions: [...latest.versions, ...createdSnaps],
                        activeVersionByKey: nextActive,
                      };
                    });
                    if (ok) notify(`已保存全站快照「${input.label}」（共 ${savedCount} 页）`);
                    return ok;
                  }
                  const content =
                    input.kind === 'excalidraw_scene'
                      ? activeProject.sketchSceneJson
                      : activeProject.files[input.filePath] || '';
                  if (!content || !content.trim()) {
                    notify('当前画布暂无可保存的内容');
                    return false;
                  }
                  const { ok } = await mutateAndPersistProject(activeProject.id, (latest) => {
                    const liveContent =
                      input.kind === 'excalidraw_scene'
                        ? latest.sketchSceneJson
                        : latest.files[input.filePath] || '';
                    if (!liveContent || !liveContent.trim()) return latest;
                    const newVerId = `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
                    const fallbackBranch =
                      input.kind === 'excalidraw_scene' ? 'sketch' : 'main';
                    const branchName = resolveActiveBranchName(
                      latest,
                      input.kind,
                      input.filePath,
                      fallbackBranch
                    );
                    const snap: ArtifactVersionRecord = {
                      id: newVerId,
                      projectId: latest.id,
                      parentVersionId: resolveParentVersionId(latest, input.kind, input.filePath),
                      branchName,
                      stage: input.kind === 'excalidraw_scene' ? 'sketch' : 'prototype',
                      kind: input.kind,
                      filePath: input.filePath,
                      label: input.label,
                      content: liveContent,
                      createdAt: new Date().toISOString(),
                      ...optimisticVersionActorFields,
                      ...(input.pinned ? { pinned: true } : {}),
                      ...(input.note ? { note: input.note } : {}),
                    };
                    return {
                      ...latest,
                      versions: [...latest.versions, snap],
                      activeVersionByKey: {
                        ...(latest.activeVersionByKey || {}),
                        [getArtifactVersionKey(input.kind, input.filePath)]: newVerId,
                      },
                    };
                  });
                  if (ok) notify(`已保存快照「${input.label}」`);
                  return ok;
                }}
                onUpdateVersion={async (versionId, patch) => {
                  if (!canWriteProject) {
                    notify('当前角色为只读权限（查看者），无权修改快照信息');
                    return false;
                  }
                  const { ok } = await mutateAndPersistProject(activeProject.id, (latest) => ({
                    ...latest,
                    versions: latest.versions.map((v) => {
                      if (v.id !== versionId) return v;
                      const nextVer: ArtifactVersionRecord = {
                        ...v,
                        ...(patch.label !== undefined ? { label: patch.label } : {}),
                        ...(patch.branchName !== undefined ? { branchName: patch.branchName } : {}),
                        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
                      };
                      if ('note' in patch) {
                        const cleanNote = (patch.note || '').trim();
                        if (cleanNote) {
                          nextVer.note = cleanNote;
                        } else {
                          delete nextVer.note;
                        }
                      }
                      return nextVer;
                    }),
                  }));
                  if (!ok) return false;
                  if (patch.pinned !== undefined && patch.label === undefined) {
                    notify(patch.pinned ? '已标记为里程碑快照' : '已取消里程碑标记');
                  } else {
                    notify('已更新快照信息');
                  }
                  return true;
                }}
                onDeleteVersion={async (versionId) => {
                  if (!canWriteProject) {
                    notify('当前角色为只读权限（查看者），无权删除快照');
                    return false;
                  }
                  const { ok } = await mutateAndPersistProject(activeProject.id, (latest) => {
                    const { versions: nextVersions, activeVersionByKey: nextActive } =
                      removeVersionWithReparent(latest, versionId);
                    return {
                      ...latest,
                      versions: nextVersions,
                      activeVersionByKey: nextActive,
                    };
                  });
                  if (ok) notify('已删除快照');
                  return ok;
                }}
                onRestore={async (ver) => {
                  if (!canWriteProject) {
                    notify('当前角色为只读权限（查看者），无权恢复版本');
                    return false;
                  }
                  if (ver.contentOmitted) {
                    void ensureProjectVersionsHydrated(activeProject.id);
                    notify('正在载入历史版本内容，请稍候重试');
                    return false;
                  }
                  if (streaming.active) {
                    notify('已有任务正在运行，请等待完成或先点击停止');
                    return false;
                  }
                  let didBackup = false;
                  let isBranchSwitchOnly = false;
                  let didReviveDeletedPage = false;
                  const artifactKey = getArtifactVersionKey(ver.kind, ver.filePath);
                  const persistPromise =
                    ver.kind === 'excalidraw_scene'
                      ? (() => {
                          const cleanSketch = sanitizeExcalidrawSceneJson(ver.content).json;
                          const targetRev = computeSketchContentRev(cleanSketch);
                          return mutateAndPersistProject(
                            activeProject.id,
                            (latest) => {
                              const liveRev = computeSketchContentRev(latest.sketchSceneJson);
                              const contentUnchanged = Boolean(
                                liveRev &&
                                  targetRev &&
                                  areSketchScenesEquivalent(latest.sketchSceneJson, cleanSketch)
                              );
                              const headId =
                                latest.activeVersionByKey?.[artifactKey] ||
                                resolveParentVersionId(latest, 'excalidraw_scene', 'sketch.excalidraw.json');
                              const headVer = headId
                                ? latest.versions.find((v) => v.id === headId)
                                : undefined;
                              isBranchSwitchOnly = Boolean(
                                contentUnchanged &&
                                  headVer &&
                                  headVer.id !== ver.id &&
                                  headVer.branchName !== ver.branchName &&
                                  (isCustomVersionBranch(headVer.branchName) ||
                                    isCustomVersionBranch(ver.branchName))
                              );
                              const backedUpVersions = contentUnchanged
                                ? latest.versions
                                : ensureSnapshotBeforeOverwrite(
                                    latest,
                                    {
                                      kind: 'excalidraw_scene',
                                      label: isEn
                                        ? 'Auto-backup before restoring sketch'
                                        : '恢复历史草图前自动备份',
                                    },
                                    undefined,
                                    optimisticVersionActor
                                  );
                              didBackup = backedUpVersions.length > latest.versions.length;
                              canvasAuthoredSketchJsonByProjectRef.current.delete(latest.id);
                              return {
                                ...latest,
                                activeStage: 'sketch',
                                stageSync: contentUnchanged
                                  ? latest.stageSync
                                  : prepareStageSyncBeforeSketchMutation(latest, cleanSketch),
                                sketchSceneJson: contentUnchanged
                                  ? latest.sketchSceneJson
                                  : cleanSketch,
                                versions: backedUpVersions,
                                activeVersionByKey: {
                                  ...(latest.activeVersionByKey || {}),
                                  [artifactKey]: ver.id,
                                },
                              };
                            },
                            {
                              backupServerBeforeOverwrite: true,
                              replaceSketchScene: true,
                              forceKeys: ['sketchSceneJson'],
                            }
                          );
                        })()
                      : mutateAndPersistProject(
                          activeProject.id,
                          (latest) => {
                            const liveHtml = latest.files[ver.filePath];
                            didReviveDeletedPage = !liveHtml || !liveHtml.trim();
                            const contentUnchanged = Boolean(liveHtml && liveHtml === ver.content);
                            const headId =
                              latest.activeVersionByKey?.[artifactKey] ||
                              resolveParentVersionId(latest, 'prototype_html', ver.filePath);
                            const headVer = headId
                              ? latest.versions.find((v) => v.id === headId)
                              : undefined;
                            isBranchSwitchOnly = Boolean(
                              contentUnchanged &&
                                headVer &&
                                headVer.id !== ver.id &&
                                headVer.branchName !== ver.branchName &&
                                (isCustomVersionBranch(headVer.branchName) ||
                                  isCustomVersionBranch(ver.branchName))
                            );
                            const backedUpVersions = contentUnchanged
                              ? latest.versions
                              : ensureSnapshotBeforeOverwrite(
                                  latest,
                                  {
                                    kind: 'prototype_html',
                                    filePath: ver.filePath,
                                    label: isEn
                                      ? `Auto-backup before restoring version (${ver.filePath})`
                                      : `恢复历史版本前自动备份（${ver.filePath}）`,
                                  },
                                  undefined,
                                  optimisticVersionActor
                                );
                            didBackup = backedUpVersions.length > latest.versions.length;
                            const hasScreenSpec = latest.productGraph.screens.some(
                              (s) => s.filePath === ver.filePath
                            );
                            const nextScreens = hasScreenSpec
                              ? latest.productGraph.screens
                              : [
                                  ...latest.productGraph.screens,
                                  {
                                    id: `scr-restored-${Date.now()}`,
                                    code: String(latest.productGraph.screens.length + 1).padStart(
                                      2,
                                      '0'
                                    ),
                                    title:
                                      extractHtmlTitle(ver.content) ||
                                      ver.filePath.replace(/\.html$/i, ''),
                                    route: `/${ver.filePath.replace(/\.html$/i, '')}`,
                                    filePath: ver.filePath,
                                    purpose: isEn
                                      ? 'Restored from version snapshot'
                                      : '从历史快照恢复页面',
                                  },
                                ];
                            const nextFiles = contentUnchanged
                              ? latest.files
                              : { ...latest.files, [ver.filePath]: ver.content };
                            const shouldPromoteMulti =
                              didReviveDeletedPage &&
                              Object.keys(nextFiles).length >= 2 &&
                              latest.productGraph.prototypeConfig?.architecture === 'single-spa';
                            return normalizeProjectScreens({
                              ...latest,
                              activeStage: 'prototype',
                              activeScreenFilePath: ver.filePath,
                              files: nextFiles,
                              productGraph: {
                                ...latest.productGraph,
                                screens: nextScreens,
                                ...(shouldPromoteMulti
                                  ? {
                                      prototypeConfig: {
                                        ...latest.productGraph.prototypeConfig,
                                        architecture: 'multi-page' as const,
                                      },
                                    }
                                  : {}),
                              },
                              versions: backedUpVersions,
                              activeVersionByKey: {
                                ...(latest.activeVersionByKey || {}),
                                [artifactKey]: ver.id,
                              },
                            });
                          },
                          {
                            backupServerBeforeOverwrite: true,
                            restoredFilePaths: [ver.filePath],
                            forceFileContents: { [ver.filePath]: ver.content },
                          }
                        );
                  const { ok } = await persistPromise;
                  if (!ok) return false;
                  setVersionsOpen(false);
                  setMobilePane('canvas');
                  if (isBranchSwitchOnly) {
                    notify(`已切换至分支「${getBranchDisplayLabel(ver.branchName)}」`);
                  } else if (didReviveDeletedPage) {
                    notify(`已找回页面「${ver.filePath}」`);
                  } else if (didBackup) {
                    notify(`已恢复版本「${ver.label}」（原内容已自动备份）`);
                  } else {
                    notify(`已恢复版本「${ver.label}」`);
                  }
                  return true;
                }}
                onRestoreGroup={async (groupVersions, opts) => {
                  if (!canWriteProject) {
                    notify('当前角色为只读权限（查看者），无权恢复版本');
                    return false;
                  }
                  if (streaming.active) {
                    notify('已有任务正在运行，请等待完成或先点击停止');
                    return false;
                  }
                  const dedupedByFile = new Map<string, ArtifactVersionRecord>();
                  for (const gv of groupVersions) {
                    if (gv.kind !== 'excalidraw_scene' && gv.filePath) {
                      dedupedByFile.set(gv.filePath, gv);
                    }
                  }
                  const targets = Array.from(dedupedByFile.values());
                  if (targets.length === 0) return false;
                  if (targets.some((t) => t.contentOmitted)) {
                    void ensureProjectVersionsHydrated(activeProject.id);
                    notify('正在载入历史版本内容，请稍候重试');
                    return false;
                  }

                  let backedUpCount = 0;
                  let revivedCount = 0;
                  const forcedGroupContents: Record<string, string> = {};
                  for (const t of targets) {
                    forcedGroupContents[t.filePath] = t.content;
                  }
                  const { ok } = await mutateAndPersistProject(
                    activeProject.id,
                    (latest) => {
                      let nextVersions = latest.versions;
                      const nextFiles = { ...latest.files };
                      const nextActive: Record<string, string> = {
                        ...(latest.activeVersionByKey || {}),
                      };
                      const nextScreens = [...latest.productGraph.screens];
                      const now = Date.now();

                      targets.forEach((gv, idx) => {
                        const liveHtml = latest.files[gv.filePath];
                        const contentUnchanged = Boolean(liveHtml && liveHtml === gv.content);
                        if (!liveHtml || !liveHtml.trim()) {
                          revivedCount += 1;
                        }
                        if (!contentUnchanged) {
                          const updatedVersions = ensureSnapshotBeforeOverwrite(
                            { ...latest, versions: nextVersions },
                            {
                              kind: 'prototype_html',
                              filePath: gv.filePath,
                              label: isEn
                                ? `Auto-backup before restoring batch (${gv.filePath})`
                                : `恢复整组快照前自动备份（${gv.filePath}）`,
                            },
                            undefined,
                            optimisticVersionActor
                          );
                          if (updatedVersions.length > nextVersions.length) {
                            backedUpCount += 1;
                          }
                          nextVersions = updatedVersions;
                          nextFiles[gv.filePath] = gv.content;
                        }
                        nextActive[getArtifactVersionKey('prototype_html', gv.filePath)] = gv.id;
                        if (!nextScreens.some((s) => s.filePath === gv.filePath)) {
                          nextScreens.push({
                            id: `scr-restored-${now}-${idx}`,
                            code: String(nextScreens.length + 1).padStart(2, '0'),
                            title:
                              extractHtmlTitle(gv.content) || gv.filePath.replace(/\.html$/i, ''),
                            route: `/${gv.filePath.replace(/\.html$/i, '')}`,
                            filePath: gv.filePath,
                            purpose: isEn
                              ? 'Restored from multi-screen snapshot'
                              : '从多页快照恢复页面',
                          });
                        }
                      });

                      const preferredFp =
                        opts?.preferredFilePath && nextFiles[opts.preferredFilePath]
                          ? opts.preferredFilePath
                          : targets[0].filePath;

                      const shouldPromoteMulti =
                        Object.keys(nextFiles).length >= 2 &&
                        latest.productGraph.prototypeConfig?.architecture === 'single-spa';

                      return normalizeProjectScreens({
                        ...latest,
                        activeStage: 'prototype',
                        activeScreenFilePath: preferredFp,
                        files: nextFiles,
                        productGraph: {
                          ...latest.productGraph,
                          screens: nextScreens,
                          ...(shouldPromoteMulti
                            ? {
                                prototypeConfig: {
                                  ...latest.productGraph.prototypeConfig,
                                  architecture: 'multi-page' as const,
                                },
                              }
                            : {}),
                        },
                        versions: nextVersions,
                        activeVersionByKey: nextActive,
                      });
                    },
                    {
                      backupServerBeforeOverwrite: true,
                      restoredFilePaths: targets.map((t) => t.filePath),
                      forceFileContents: forcedGroupContents,
                    }
                  );
                  if (!ok) return false;
                  setVersionsOpen(false);
                  setMobilePane('canvas');
                  const labelPart = opts?.groupLabel ? `「${opts.groupLabel}」` : '';
                  const details: string[] = [];
                  if (revivedCount > 0) details.push(`含找回 ${revivedCount} 页`);
                  if (backedUpCount > 0) details.push(`已自动备份 ${backedUpCount} 页改动`);
                  notify(
                    `已恢复整组快照${labelPart}（共 ${targets.length} 页${
                      details.length > 0 ? `，${details.join('，')}` : ''
                    }）`
                  );
                  return true;
                }}
                onFork={async (ver, opts) => {
                  if (!canWriteProject) {
                    notify('当前角色为只读权限（查看者），无权创建分支');
                    return false;
                  }
                  if (ver.contentOmitted) {
                    void ensureProjectVersionsHydrated(activeProject.id);
                    notify('正在载入历史版本内容，请稍候重试');
                    return false;
                  }
                  const isEnFork = localeRef.current === 'en';
                  const branchTag =
                    opts?.branchName?.trim() ||
                    (isEnFork
                      ? `Option-${Date.now().toString(36).slice(-3)}`
                      : `方案-${Date.now().toString(36).slice(-3)}`);
                  const switchToCanvas = opts?.switchToCanvas ?? true;
                  const {
                    note: _omittedParentNote,
                    groupId: _omittedGroupId,
                    groupLabel: _omittedGroupLabel,
                    createdByUserId: _omittedParentCreatorId,
                    createdByName: _omittedParentCreatorName,
                    createdByRole: _omittedParentCreatorRole,
                    ...baseVer
                  } = ver;
                  const forkedVer: ArtifactVersionRecord = {
                    ...baseVer,
                    id: `ver-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
                    parentVersionId: ver.id,
                    branchName: branchTag,
                    label:
                      opts?.label?.trim() ||
                      (isEnFork
                        ? `${localizeSystemVersionLabel(ver.label, 'en')} (${branchTag})`
                        : `${ver.label}（${branchTag}）`),
                    pinned: false,
                    createdAt: new Date().toISOString(),
                    ...optimisticVersionActorFields,
                  };
                  const { ok } = await mutateAndPersistProject(
                    activeProject.id,
                    (latest) => {
                      if (!switchToCanvas) {
                        const artifactKey = getArtifactVersionKey(ver.kind, ver.filePath);
                        const hasLiveTarget =
                          ver.kind === 'excalidraw_scene' ||
                          Boolean(latest.files[ver.filePath]?.trim());
                        const existingHead = hasLiveTarget
                          ? latest.activeVersionByKey?.[artifactKey] ||
                            resolveParentVersionId(latest, ver.kind, ver.filePath)
                          : undefined;
                        return {
                          ...latest,
                          versions: [...latest.versions, forkedVer],
                          ...(hasLiveTarget &&
                          existingHead &&
                          !latest.activeVersionByKey?.[artifactKey]
                            ? {
                                activeVersionByKey: {
                                  ...(latest.activeVersionByKey || {}),
                                  [artifactKey]: existingHead,
                                },
                              }
                            : {}),
                        };
                      }
                      if (ver.kind === 'excalidraw_scene') {
                        const cleanSketch = sanitizeExcalidrawSceneJson(ver.content).json;
                        const liveRev = computeSketchContentRev(latest.sketchSceneJson);
                        const targetRev = computeSketchContentRev(cleanSketch);
                        const contentUnchanged = Boolean(
                          liveRev &&
                            targetRev &&
                            areSketchScenesEquivalent(latest.sketchSceneJson, cleanSketch)
                        );
                        const backedUp = contentUnchanged
                          ? latest.versions
                          : ensureSnapshotBeforeOverwrite(
                              latest,
                              {
                                kind: 'excalidraw_scene',
                                label: isEnFork
                                  ? 'Auto-backup before branching (Sketch)'
                                  : '创建分支前自动备份（草图）',
                              },
                              undefined,
                              optimisticVersionActor
                            );
                        canvasAuthoredSketchJsonByProjectRef.current.delete(latest.id);
                        return {
                          ...latest,
                          activeStage: 'sketch',
                          stageSync: contentUnchanged
                            ? latest.stageSync
                            : prepareStageSyncBeforeSketchMutation(latest, cleanSketch),
                          sketchSceneJson: contentUnchanged ? latest.sketchSceneJson : cleanSketch,
                          versions: [...backedUp, forkedVer],
                          activeVersionByKey: {
                            ...(latest.activeVersionByKey || {}),
                            [getArtifactVersionKey(
                              'excalidraw_scene',
                              'sketch.excalidraw.json'
                            )]: forkedVer.id,
                          },
                        };
                      }
                      const liveHtml = latest.files[ver.filePath];
                      const contentUnchanged = Boolean(liveHtml && liveHtml === ver.content);
                      const backedUp = contentUnchanged
                        ? latest.versions
                        : ensureSnapshotBeforeOverwrite(
                            latest,
                            {
                              kind: 'prototype_html',
                              filePath: ver.filePath,
                              label: isEnFork
                                ? `Auto-backup before branching (${ver.filePath})`
                                : `创建分支前自动备份（${ver.filePath}）`,
                            },
                            undefined,
                            optimisticVersionActor
                          );
                      const hasScreenSpec = latest.productGraph.screens.some(
                        (s) => s.filePath === ver.filePath
                      );
                      const nextScreens = hasScreenSpec
                        ? latest.productGraph.screens
                        : [
                            ...latest.productGraph.screens,
                            {
                              id: `scr-fork-${Date.now()}`,
                              code: String(latest.productGraph.screens.length + 1).padStart(2, '0'),
                              title:
                                extractHtmlTitle(ver.content) ||
                                ver.filePath.replace(/\.html$/i, ''),
                              route: `/${ver.filePath.replace(/\.html$/i, '')}`,
                              filePath: ver.filePath,
                              purpose: isEnFork
                                ? 'Restored from branch snapshot'
                                : '从分支快照恢复页面',
                            },
                          ];
                      return normalizeProjectScreens({
                        ...latest,
                        activeStage: 'prototype',
                        activeScreenFilePath: ver.filePath,
                        files: contentUnchanged
                          ? latest.files
                          : { ...latest.files, [ver.filePath]: ver.content },
                        productGraph: { ...latest.productGraph, screens: nextScreens },
                        versions: [...backedUp, forkedVer],
                        activeVersionByKey: {
                          ...(latest.activeVersionByKey || {}),
                          [getArtifactVersionKey('prototype_html', ver.filePath)]: forkedVer.id,
                        },
                      });
                    },
                    {
                      backupServerBeforeOverwrite: switchToCanvas,
                      ...(switchToCanvas && ver.kind === 'excalidraw_scene'
                        ? {
                            replaceSketchScene: true,
                            forceKeys: ['sketchSceneJson'] as Array<keyof ProjectRecord>,
                          }
                        : switchToCanvas && ver.kind !== 'excalidraw_scene'
                          ? {
                              restoredFilePaths: [ver.filePath],
                              forceFileContents: { [ver.filePath]: ver.content },
                            }
                          : {}),
                    }
                  );
                  if (ok) {
                    if (switchToCanvas) setMobilePane('canvas');
                    notify(
                      switchToCanvas
                        ? `已创建并切换至分支「${branchTag}」`
                        : `已保存分支快照「${branchTag}」`
                    );
                  }
                  return ok;
                }}
              />
              )}
            </>
          )}

          <EarlyInteractionCaptureScript />

          {toast && (
            <div
              role="status"
              aria-live="polite"
              style={
                toastLayout
                  ? {
                      left: `${toastLayout.left}px`,
                      width: `${toastLayout.width}px`,
                      bottom: `max(${toastLayout.bottom}px, calc(12px + var(--od-safe-bottom, 0px)))`,
                    }
                  : undefined
              }
              className={`pointer-events-none fixed z-[60] flex justify-center px-3 ${
                toastLayout
                  ? ''
                  : activeView === 'project' &&
                      activeProject &&
                      (stage === 'idea' || stage === 'sketch')
                    ? 'inset-x-0 bottom-24'
                    : 'od-safe-float-bottom-4 inset-x-0 bottom-5'
              }`}
            >
              <div
                ref={toastPillRef}
                style={toastLayout ? { maxWidth: `${toastLayout.maxWidth}px` } : undefined}
                className="min-w-0 max-w-[min(460px,calc(100vw-24px))] rounded-[9px] bg-[#141413]/95 px-3.5 py-2 text-center text-[12px] leading-snug text-white whitespace-normal break-words [overflow-wrap:anywhere] shadow-[0_10px_28px_rgba(20,20,19,0.22)] ring-1 ring-white/10 backdrop-blur-sm"
              >
                {isEn ? translateUiText(toast.message, 'en') : toast.message}
              </div>
            </div>
          )}
        </div>
    </StudioErrorBoundary>
  );
};

const PROJECT_PREPAINT_HTML = {
  __html: `${CHAT_PREPAINT_SCROLL_SCRIPT}\n${SKETCH_PREVIEW_PREPAINT_SCRIPT}`,
};

const ProjectPrepaintScripts = React.memo(function ProjectPrepaintScripts() {
  return <script dangerouslySetInnerHTML={PROJECT_PREPAINT_HTML} />;
});

const EARLY_INTERACTION_CAPTURE_HTML = {
  __html: `(function(){try{if(window.__odEarlyHydrated)return;var s={cmdK:false,section:null,btn:null};window.__odEarlyQueue=s;function onKey(e){if((e.metaKey||e.ctrlKey)&&String(e.key||'').toLowerCase()==='k'){e.preventDefault();s.cmdK=!s.cmdK;}}function onClick(e){var t=e&&e.target&&e.target.closest?e.target.closest('[data-home-nav-section]'):null;if(t){var sec=t.getAttribute('data-home-nav-section');if(sec){s.section=sec;s.btn=null;return;}}var b=e&&e.target&&e.target.closest?e.target.closest('button'):null;if(b&&!b.disabled&&b.type!=='submit'&&b.getAttribute('type')!=='submit'&&!Object.keys(b).some(function(k){return k.indexOf('__reactProps')===0;})){s.btn=b;}else{s.btn=null;}}window.addEventListener('keydown',onKey);document.addEventListener('click',onClick,true);window.__odDisposeEarlyQueue=function(){window.__odEarlyHydrated=true;window.removeEventListener('keydown',onKey);document.removeEventListener('click',onClick,true);};}catch(_){}})();`,
};

const EarlyInteractionCaptureScript = React.memo(function EarlyInteractionCaptureScript() {
  return <script dangerouslySetInnerHTML={EARLY_INTERACTION_CAPTURE_HTML} />;
});
