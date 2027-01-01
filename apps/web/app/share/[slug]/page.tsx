'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Inbox,
  Loader2,
  MessageCircle,
  MessageSquarePlus,
  Monitor,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Send,
  Smartphone,
  Sun,
  SunMoon,
  Tablet,
  X,
} from 'lucide-react';
import {
  injectReadOnlyPreviewBridges,
  stampSourceIds,
} from '@hidesign/open-design-kit/preview-runtime';
import {
  resolveCommentAnchor,
  type PreviewCommentSnapshot,
} from '@hidesign/open-design-kit/comments';
import {
  computePendingPinAnchor,
  FloatingStagePopover,
  useStageFrameMetrics,
} from '@hidesign/open-design-kit/draw-overlay';
import {
  buildExplicitTweaksCss,
  buildExplicitTweaksVars,
  formatCollaboratorDisplayName,
  formatCommentElementLabel,
  getTweaksThemePolarity,
  isPrototypeDesignSystemOverridden,
  normalizeProjectScreens,
  normalizePrototypeViewState,
  normalizeScreenFilePath,
  normalizeThemePolarity,
  reconcileScreenNavHistory,
  resolveEffectiveThemePolarity,
  resolveEntryScreenFilePath,
  resolveInitialPrototypeViewport,
  type ProjectCommentRecord,
  type PublicProjectRecord,
  type PrototypeViewState,
  type ThemePolarity,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import {
  attachParentResourceFetchResponder,
  buildSynchronousResourceInlineMap,
  notifyMountedSandboxFramesResourceHostReady,
} from '../../../src/lib/parentResourceCache';
import { formatDesignSystemCompactLabel } from '../../../src/lib/designSystemDisplay';
import { HiDesignMark } from '../../../src/components/od/HiDesignMark';
import { InfoTip } from '../../../src/components/od/InfoTip';
import { LanguageSwitcher } from '../../../src/components/od/LanguageSwitcher';
import { ThemeSwitcher } from '../../../src/components/od/ThemeSwitcher';
import { RawText, useI18n } from '../../../src/lib/i18n';
import {
  normalizePrototypeDeviceViewport,
  type PrototypeDeviceViewport,
} from '../../../src/lib/studioRouting';
import {
  hydrateMemoryFontCacheFromStorage,
  installParentWebFontCacheResponder,
  prewarmWebFontsForHtml,
} from '../../../src/lib/parentFontCache';
import { isDarkHtmlSrcDoc } from '../../../src/lib/thumbnailScale';

interface GuestPendingPin {
  elementId: string;
  elementLabel: string;
  selector: string;
  htmlHint: string;
  xPct: number;
  yPct: number;
  clickOffset?: { rx: number; ry: number };
  anchorRect?: { x: number; y: number; width: number; height: number };
}

interface ShareStateCapabilities {
  nativeStates: Record<PrototypeViewState, boolean>;
  hasHook: boolean;
}

const SHARE_VIEW_STATES: ReadonlyArray<{
  id: PrototypeViewState;
  label: string;
  shortLabel: string;
}> = [
  { id: 'populated', label: '正常态', shortLabel: '正常' },
  { id: 'empty', label: '空态', shortLabel: '空态' },
  { id: 'loading', label: '加载态', shortLabel: '加载' },
  { id: 'error', label: '报错态', shortLabel: '报错' },
];

const SHARE_THEME_MODES: ReadonlyArray<{
  id: ThemePolarity;
  label: string;
}> = [
  { id: 'auto', label: '跟随规范' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
];

function renderStateIcon(mode: PrototypeViewState, cls = 'h-3.5 w-3.5') {
  if (mode === 'empty') return <Inbox className={cls} />;
  if (mode === 'loading') return <Loader2 className={cls} />;
  if (mode === 'error') return <AlertCircle className={cls} />;
  return <CheckCircle2 className={cls} />;
}

export default function PublicSharePage() {
  const { locale, isEn, t, tx, localizeNode } = useI18n();
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const params = useParams<{ slug: string }>();
  const slug = params?.slug;

  const [project, setProject] = useState<PublicProjectRecord | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [missingNotice, setMissingNotice] = useState<string | null>(null);
  const [tokensCss, setTokensCss] = useState('');
  const [designSystemLabel, setDesignSystemLabel] = useState('');
  const [sharedResources, setSharedResources] = useState<WorkspaceResourceRecord[]>([]);
  const [shareResourceToken, setShareResourceToken] = useState('');
  const [shareResourceLock, setShareResourceLock] = useState<Record<string, string> | undefined>(
    undefined
  );
  const sharedResourcesRef = useRef<WorkspaceResourceRecord[]>([]);
  sharedResourcesRef.current = sharedResources;
  const shareResourceTokenRef = useRef('');
  shareResourceTokenRef.current = shareResourceToken;
  const [allowGuestComments, setAllowGuestComments] = useState(true);
  const [isPinnedSnapshot, setIsPinnedSnapshot] = useState(false);
  const [requiresPasscode, setRequiresPasscode] = useState(false);
  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcodeError, setPasscodeError] = useState<string | null>(null);
  const [unlockingPasscode, setUnlockingPasscode] = useState(false);
  const [activeFile, setActiveFile] = useState('index.html');
  const [viewState, setViewState] = useState<PrototypeViewState>('populated');
  const [themePolarity, setThemePolarity] = useState<ThemePolarity>('auto');
  const [stateMenuOpen, setStateMenuOpen] = useState(false);
  const [stateCaps, setStateCaps] = useState<ShareStateCapabilities | null>(null);
  const [navHistoryState, setNavHistoryState] = useState<{
    entries: Array<{ filePath: string; query: string; hash: string }>;
    index: number;
  }>({ entries: [], index: -1 });
  const navHistory = navHistoryState.entries;
  const navIndex = navHistoryState.index;
  const [author, setAuthor] = useState(() => (isEn ? 'Guest Reviewer' : '评审访客'));
  const [commentText, setCommentText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [pinMode, setPinMode] = useState(false);
  const [showPins, setShowPins] = useState(true);
  const [commentsOpen, setCommentsOpen] = useState(true);
  const [viewport, setViewport] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [pendingPin, setPendingPin] = useState<GuestPendingPin | null>(null);
  const [activePinId, setActivePinId] = useState<string | null>(null);
  const [anchorSnapshots, setAnchorSnapshots] = useState<Map<string, PreviewCommentSnapshot>>(
    () => new Map()
  );
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: 1000,
    height: 700,
  });

  const [shareEnvRev, setShareEnvRev] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingShareAnchorScrollRef = useRef<{
    filePath: string;
    elementId: string;
    selector?: string;
    yPct?: number;
    expiresAt: number;
  } | null>(null);
  const scrollShareIframeToComment = useCallback(
    (
      cmt: { filePath?: string; elementId: string; selector?: string; yPct?: number },
      behavior: 'instant' | 'smooth' = 'smooth',
      switchingScreen = false
    ) => {
      const targetFp = cmt.filePath || 'index.html';
      pendingShareAnchorScrollRef.current = {
        filePath: targetFp,
        elementId: cmt.elementId,
        selector: cmt.selector,
        yPct: cmt.yPct,
        expiresAt: Date.now() + 2500,
      };
      const el = iframeRef.current;
      if (!switchingScreen && el?.contentWindow) {
        el.contentWindow.postMessage(
          {
            type: 'HIDESIGN_SCROLL_TO_ANCHOR',
            filePath: targetFp,
            elementId: cmt.elementId,
            selector: cmt.selector,
            yPct: cmt.yPct,
            behavior,
          },
          '*'
        );
      }
    },
    []
  );
  const shareStageRef = useRef<HTMLDivElement | null>(null);
  const shareFrameRef = useRef<HTMLDivElement | null>(null);
  const stateMenuRef = useRef<HTMLDivElement | null>(null);
  const sharedStoreRef = useRef<Record<string, unknown>>({});
  const navParamsRef = useRef<{ query: string; hash: string }>({ query: '', hash: '' });
  const viewStateRef = useRef<PrototypeViewState>(viewState);
  viewStateRef.current = viewState;
  const themePolarityRef = useRef<ThemePolarity>(themePolarity);
  themePolarityRef.current = themePolarity;
  const viewportRef = useRef<PrototypeDeviceViewport>(viewport);
  viewportRef.current = viewport;
  const projectDefaultThemeRef = useRef<ThemePolarity>('auto');
  const projectDefaultViewportRef = useRef<PrototypeDeviceViewport>('desktop');
  const projectDefaultEntryRef = useRef<string>('index.html');

  useEffect(() => installParentWebFontCacheResponder(), []);

  useEffect(() => {
    if (!slug) return;
    return attachParentResourceFetchResponder(() => sharedResourcesRef.current, {
      buildBlobFetchUrl: (sha256) =>
        `/api/share/${encodeURIComponent(slug)}/res?sha=${encodeURIComponent(sha256)}&token=${encodeURIComponent(shareResourceTokenRef.current)}`,
    });
  }, [slug]);

  // Keep unedited default guest author name aligned with active UI language
  useEffect(() => {
    setAuthor((prev) => {
      if (isEn && prev === '评审访客') return 'Guest Reviewer';
      if (!isEn && prev === 'Guest Reviewer') return '评审访客';
      return prev;
    });
  }, [isEn]);

  // Hot-sync iframe fallback overlay & toast locale without reloading the prototype iframe
  useEffect(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'HIDESIGN_SET_LOCALE', locale },
      '*'
    );
  }, [locale]);

  // Sync URL query params (?screen=...&state=...&theme=...&viewport=...) cleanly without triggering Next route reloads
  const syncUrlParams = useCallback(
    (
      nextScreen: string,
      nextState: PrototypeViewState,
      nextTheme: ThemePolarity,
      nextViewport: PrototypeDeviceViewport = viewportRef.current,
      push = false
    ) => {
      if (typeof window === 'undefined') return;
      try {
        const u = new URL(window.location.href);
        if (nextScreen) u.searchParams.set('screen', nextScreen);
        if (nextState !== 'populated') u.searchParams.set('state', nextState);
        else u.searchParams.delete('state');
        if (nextTheme !== projectDefaultThemeRef.current) u.searchParams.set('theme', nextTheme);
        else u.searchParams.delete('theme');
        if (nextViewport !== projectDefaultViewportRef.current) {
          u.searchParams.set('viewport', nextViewport);
        } else {
          u.searchParams.delete('viewport');
        }
        const nextHref = u.toString();
        if (nextHref === window.location.href) return;
        if (push) {
          window.history.pushState(null, '', nextHref);
        } else {
          window.history.replaceState(null, '', nextHref);
        }
      } catch {
        // ignore history errors
      }
    },
    []
  );

  const hydrateSharePayload = useCallback(
    (json: {
      project: PublicProjectRecord;
      tokensCss?: string;
      designSystemLabel?: string;
      shareMeta?: { allowComments?: boolean; isPinnedSnapshot?: boolean };
      sharedResources?: WorkspaceResourceRecord[];
      shareResourceToken?: string;
      resourceLock?: Record<string, string>;
    }) => {
      const normalized = normalizeProjectScreens(json.project);
      const nextSharedRes = Array.isArray(json.sharedResources) ? json.sharedResources : [];
      const nextShareToken = json.shareResourceToken || '';
      sharedResourcesRef.current = nextSharedRes;
      shareResourceTokenRef.current = nextShareToken;
      setProject(normalized);
      setTokensCss(json.tokensCss || '');
      setDesignSystemLabel(json.designSystemLabel || '');
      setSharedResources(nextSharedRes);
      setShareResourceToken(nextShareToken);
      setShareResourceLock(json.resourceLock);
      notifyMountedSandboxFramesResourceHostReady();
      const effectiveAllowComments =
        json.shareMeta?.allowComments !== undefined
          ? Boolean(json.shareMeta.allowComments)
          : normalized.shareConfig?.allowComments !== false;
      setAllowGuestComments(effectiveAllowComments);
      setCommentsOpen(effectiveAllowComments || normalized.comments.length > 0);
      setIsPinnedSnapshot(
        Boolean(json.shareMeta?.isPinnedSnapshot || normalized.shareConfig?.pinnedVersionId)
      );
      setRequiresPasscode(false);
      setPasscodeError(null);

      // Respect project target device and natural HTML shell layout for initial viewport
      const defaultVp = resolveInitialPrototypeViewport(
        normalized.productGraph.wireframeTemplateSlug,
        normalized.productGraph.wireframeConfig,
        normalized
      );
      projectDefaultViewportRef.current = defaultVp;
      let initialVp: PrototypeDeviceViewport = defaultVp;

      // Read optional URL query params (?screen=...&state=...&theme=...&viewport=...)
      const entryFp = resolveEntryScreenFilePath(normalized);
      projectDefaultEntryRef.current = entryFp;
      let initialScreen = entryFp;
      let initialState: PrototypeViewState = 'populated';
      const defaultTheme: ThemePolarity = getTweaksThemePolarity(normalized.productGraph.tweaks);
      projectDefaultThemeRef.current = defaultTheme;
      let initialTheme: ThemePolarity = defaultTheme;

      if (typeof window !== 'undefined') {
        const sp = new URLSearchParams(window.location.search);
        const qScreen = sp.get('screen') || sp.get('file');
        if (qScreen) {
          const normScreen = normalizeScreenFilePath(qScreen) || qScreen;
          if (normScreen in normalized.files) {
            initialScreen = normScreen;
          } else {
            setMissingNotice(`链接指定的页面「${qScreen}」不存在，已自动打开入口页。`);
          }
        }
        const qState = sp.get('state');
        if (qState) initialState = normalizePrototypeViewState(qState);
        const qTheme = sp.get('theme');
        if (qTheme) {
          initialTheme = normalizeThemePolarity(qTheme, normalized.productGraph.tweaks.darkMode);
        }
        const qVp = normalizePrototypeDeviceViewport(sp.get('viewport'));
        if (qVp) {
          initialVp = qVp;
        }
      }

      setViewport(initialVp);
      setActiveFile(initialScreen);
      setViewState(initialState);
      setThemePolarity(initialTheme);
      setNavHistoryState({
        entries: [{ filePath: initialScreen, query: '', hash: '' }],
        index: 0,
      });

      const shareTokens = json.tokensCss || '';
      const shareDsOverride = isPrototypeDesignSystemOverridden(normalized);
      const shareExplicitTweaks = buildExplicitTweaksCss(
        normalized.productGraph.tweaks,
        shareTokens,
        initialTheme,
        { designSystemOverride: shareDsOverride }
      );
      void prewarmWebFontsForHtml(
        Object.values(normalized.files).map((html) => ({
          html,
          extraCssList: [shareExplicitTweaks, shareTokens],
        }))
      );
    },
    []
  );

  useEffect(() => {
    if (!slug) return;
    setLoadError(null);
    setMissingNotice(null);
    setRequiresPasscode(false);
    (async () => {
      try {
        const [res] = await Promise.all([
          fetch(`/api/share/${encodeURIComponent(slug)}`),
          hydrateMemoryFontCacheFromStorage(),
        ]);
        if (!res.ok) {
          const errJson = (await res.json().catch(() => ({}))) as {
            error?: string;
            code?: string;
            requiresPasscode?: boolean;
          };
          if (
            res.status === 401 &&
            (errJson.requiresPasscode || errJson.code === 'SHARE_PASSCODE_REQUIRED')
          ) {
            setRequiresPasscode(true);
            return;
          }
          if (res.status === 410 || errJson.code === 'SHARE_EXPIRED') {
            setLoadError('该分享链接已过期');
            return;
          }
          setLoadError(
            res.status === 404
              ? '分享链接不存在、未开启或项目已被删除'
              : errJson.error || `加载失败 (${res.status})`
          );
          return;
        }
        const json = (await res.json()) as {
          project: PublicProjectRecord;
          tokensCss?: string;
          designSystemLabel?: string;
          shareMeta?: { allowComments?: boolean; isPinnedSnapshot?: boolean };
        };
        hydrateSharePayload(json);
      } catch {
        setLoadError('网络连接失败，请稍后刷新重试');
      }
    })();
  }, [slug]);

  useEffect(() => {
    if (!stateMenuOpen) return;
    const onOutside = (e: PointerEvent) => {
      if (stateMenuRef.current && !stateMenuRef.current.contains(e.target as Node)) {
        setStateMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setStateMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [stateMenuOpen]);

  const activeFileRef = useRef(activeFile);
  activeFileRef.current = activeFile;

  const navigateToScreen = useCallback(
    (targetFile: string, query = '', hash = '', pushHistory = true, forceReload = false) => {
      if (!project) return;
      const norm = normalizeScreenFilePath(targetFile) || targetFile;
      if (!(norm in project.files)) {
        setMissingNotice(`目标页面「${targetFile}」尚未创建，无法跳转。`);
        return;
      }
      setMissingNotice(null);
      const prevQuery = navParamsRef.current.query;
      navParamsRef.current = { query, hash };
      const isCrossScreen = norm !== activeFileRef.current;
      if (!isCrossScreen) {
        if (forceReload || query !== prevQuery) {
          setShareEnvRev((r) => r + 1);
        } else {
          iframeRef.current?.contentWindow?.postMessage(
            { type: 'HIDESIGN_NAV_PARAMS', query, hash },
            '*'
          );
        }
      } else {
        setActiveFile(norm);
        setStateCaps(null);
      }
      setPendingPin(null);
      setActivePinId(null);
      syncUrlParams(
        norm,
        viewStateRef.current,
        themePolarityRef.current,
        viewportRef.current,
        Boolean(pushHistory && isCrossScreen)
      );
      if (pushHistory) {
        setNavHistoryState((prev) => {
          const base = prev.index >= 0 ? prev.entries.slice(0, prev.index + 1) : prev.entries;
          const nextEntries = [...base, { filePath: norm, query, hash }];
          return { entries: nextEntries, index: nextEntries.length - 1 };
        });
      }
    },
    [project, activeFile, syncUrlParams]
  );

  const navigateHistory = useCallback(
    (dir: 'back' | 'forward') => {
      const nextIdx = dir === 'back' ? navHistoryState.index - 1 : navHistoryState.index + 1;
      if (nextIdx < 0 || nextIdx >= navHistoryState.entries.length) return;
      const entry = navHistoryState.entries[nextIdx];
      if (!entry) return;
      setNavHistoryState((prev) => ({ ...prev, index: nextIdx }));
      navigateToScreen(entry.filePath, entry.query, entry.hash, false);
    },
    [navHistoryState, navigateToScreen]
  );

  const handleSelectViewState = useCallback(
    (nextState: PrototypeViewState) => {
      setViewState(nextState);
      setStateMenuOpen(false);
      syncUrlParams(activeFile, nextState, themePolarityRef.current);
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'HIDESIGN_SET_STATE', mode: nextState },
        '*'
      );
    },
    [activeFile, syncUrlParams]
  );

  const handleSelectThemePolarity = useCallback(
    (nextTheme: ThemePolarity) => {
      setThemePolarity(nextTheme);
      syncUrlParams(activeFile, viewStateRef.current, nextTheme);
      if (!project) return;
      const dsOverride = isPrototypeDesignSystemOverridden(project);
      const info = resolveEffectiveThemePolarity(project.productGraph.tweaks, tokensCss, nextTheme);
      const vars = buildExplicitTweaksVars(project.productGraph.tweaks, tokensCss, nextTheme, {
        designSystemOverride: dsOverride,
      });
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: 'HIDESIGN_SET_THEME',
          polarity: nextTheme,
          effectivePolarity: info.effectivePolarity,
          designSystemOverride: dsOverride,
        },
        '*'
      );
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'HIDESIGN_UPDATE_TOKENS', cssVars: vars },
        '*'
      );
    },
    [activeFile, project, tokensCss, syncUrlParams]
  );

  const handleSelectViewport = useCallback(
    (nextVp: PrototypeDeviceViewport) => {
      setViewport(nextVp);
      syncUrlParams(activeFileRef.current, viewStateRef.current, themePolarityRef.current, nextVp);
    },
    [syncUrlParams]
  );

  useEffect(() => {
    if (!project) return;
    const onPopState = () => {
      const sp = new URLSearchParams(window.location.search);
      const qScreen = sp.get('screen') || sp.get('file');
      const resolvedScreen =
        qScreen && (normalizeScreenFilePath(qScreen) || qScreen) in project.files
          ? normalizeScreenFilePath(qScreen) || qScreen
          : projectDefaultEntryRef.current;
      const nextState = sp.get('state')
        ? normalizePrototypeViewState(sp.get('state'))
        : 'populated';
      const nextTheme = sp.get('theme')
        ? normalizeThemePolarity(sp.get('theme'), project.productGraph.tweaks.darkMode)
        : projectDefaultThemeRef.current;
      const nextVp =
        normalizePrototypeDeviceViewport(sp.get('viewport')) || projectDefaultViewportRef.current;
      setActiveFile(resolvedScreen);
      setViewState(nextState);
      setThemePolarity(nextTheme);
      setViewport(nextVp);
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'HIDESIGN_SET_STATE', mode: nextState },
        '*'
      );
      const dsOverride = isPrototypeDesignSystemOverridden(project);
      const info = resolveEffectiveThemePolarity(project.productGraph.tweaks, tokensCss, nextTheme);
      const vars = buildExplicitTweaksVars(project.productGraph.tweaks, tokensCss, nextTheme, {
        designSystemOverride: dsOverride,
      });
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: 'HIDESIGN_SET_THEME',
          polarity: nextTheme,
          effectivePolarity: info.effectivePolarity,
          designSystemOverride: dsOverride,
        },
        '*'
      );
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'HIDESIGN_UPDATE_TOKENS', cssVars: vars },
        '*'
      );
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [project, tokensCss]);

  const hasScreenComments = useMemo(
    () =>
      Boolean(
        project?.comments.some(
          (c) => c.filePath === activeFile || (!c.filePath && activeFile === 'index.html')
        )
      ),
    [project?.comments, activeFile]
  );
  const needsAnchorTracking = pinMode || Boolean(pendingPin) || (showPins && hasScreenComments);
  const needsAnchorTrackingRef = useRef(needsAnchorTracking);
  needsAnchorTrackingRef.current = needsAnchorTracking;

  useEffect(() => {
    if (!allowGuestComments && pinMode) {
      setPinMode(false);
    }
  }, [allowGuestComments, pinMode]);

  useEffect(() => {
    const effectivePinMode = pinMode && allowGuestComments;
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'HIDESIGN_COMMENT_MODE', enabled: effectivePinMode },
      '*'
    );
    if (!effectivePinMode) setPendingPin(null);
  }, [pinMode, allowGuestComments]);

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ type: 'HIDESIGN_ANCHOR_TRACKING', enabled: needsAnchorTracking }, '*');
    if (needsAnchorTracking) {
      win.postMessage({ type: 'HIDESIGN_SYNC_ANCHORS', filePath: activeFile }, '*');
    }
  }, [needsAnchorTracking, activeFile]);

  // Re-sync DOM comment anchors after switching desktop / tablet / mobile frame width or comments sidebar
  useEffect(() => {
    if (!needsAnchorTracking) return;
    let pendingRaf = 0;
    const sync = () => {
      pendingRaf = 0;
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'HIDESIGN_SYNC_ANCHORS', filePath: activeFile },
        '*'
      );
    };
    const scheduleSync = () => {
      if (pendingRaf) return;
      pendingRaf = window.requestAnimationFrame(sync);
    };
    const rafId = window.requestAnimationFrame(sync);
    const timer = window.setTimeout(sync, 230);
    const stageEl = shareStageRef.current;
    const frameEl = shareFrameRef.current;
    stageEl?.addEventListener('transitionend', scheduleSync);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && frameEl) {
      ro = new ResizeObserver(scheduleSync);
      ro.observe(frameEl);
    }
    return () => {
      if (pendingRaf) window.cancelAnimationFrame(pendingRaf);
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
      stageEl?.removeEventListener('transitionend', scheduleSync);
      ro?.disconnect();
    };
  }, [viewport, activeFile, needsAnchorTracking, commentsOpen]);

  useEffect(() => {
    if (!pendingPin && !activePinId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPendingPin(null);
        setActivePinId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pendingPin, activePinId]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (iframeRef.current?.contentWindow && event.source !== iframeRef.current.contentWindow) {
        return;
      }
      const msg = event.data as
        | ({ type: 'HIDESIGN_COMMENT_TARGET_PICKED' } & GuestPendingPin)
        | {
            type: 'HIDESIGN_ANCHOR_SNAPSHOTS';
            filePath?: string;
            viewport?: { width: number; height: number };
            snapshots?: PreviewCommentSnapshot[];
          }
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
            nativeStates?: Record<PrototypeViewState, boolean>;
            hasHook?: boolean;
          }
        | { type: 'HIDESIGN_IFRAME_ESCAPE' }
        | null;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'HIDESIGN_IFRAME_ESCAPE') {
        setPendingPin(null);
        setActivePinId(null);
        setStateMenuOpen(false);
        return;
      }
      if (msg.type === 'HIDESIGN_NAVIGATE' && msg.targetScreen) {
        navigateToScreen(
          msg.targetScreen,
          msg.query || '',
          msg.hash || '',
          !msg.reload,
          Boolean(msg.reload)
        );
        return;
      }
      if (msg.type === 'HIDESIGN_HISTORY_NAV' && msg.direction) {
        navigateHistory(msg.direction);
        return;
      }
      if (msg.type === 'HIDESIGN_STORE_SET' && msg.key) {
        const nextStore = { ...sharedStoreRef.current };
        if (msg.value === undefined) delete nextStore[msg.key];
        else nextStore[msg.key] = msg.value;
        sharedStoreRef.current = nextStore;
        return;
      }
      if (msg.type === 'HIDESIGN_STORE_CLEAR') {
        const nextStore: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(sharedStoreRef.current)) {
          if (k.startsWith('__hd_ls__:') || k.startsWith('__hd_ss__:')) nextStore[k] = v;
        }
        sharedStoreRef.current = nextStore;
        return;
      }
      if (msg.type === 'HIDESIGN_STATE_RECOVERED') {
        handleSelectViewState(normalizePrototypeViewState(msg.mode));
        return;
      }
      if (msg.type === 'HIDESIGN_STATE_CAPABILITIES' && msg.nativeStates) {
        setStateCaps({
          nativeStates: msg.nativeStates,
          hasHook: Boolean(msg.hasHook),
        });
        return;
      }
      if (msg.type === 'HIDESIGN_ANCHOR_SNAPSHOTS' && Array.isArray(msg.snapshots)) {
        if (!needsAnchorTrackingRef.current) return;
        const nextMap = new Map<string, PreviewCommentSnapshot>();
        for (const snap of msg.snapshots) nextMap.set(snap.elementId, snap);
        setAnchorSnapshots(nextMap);
        if (msg.viewport) {
          const vp = msg.viewport;
          setViewportSize((prev) =>
            prev.width === vp.width && prev.height === vp.height ? prev : vp
          );
        }
        return;
      }
      if (msg.type === 'HIDESIGN_COMMENT_TARGET_PICKED') {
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
        setSubmitError(null);
        setActivePinId(null);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [navigateToScreen, navigateHistory, handleSelectViewState]);

  const rawHtml = project?.files[activeFile] || '';
  const shareStageMetrics = useStageFrameMetrics(
    shareStageRef,
    shareFrameRef,
    Boolean(project && rawHtml),
    `${viewport}:${activeFile}:${Boolean(project && rawHtml)}:${commentsOpen ? 1 : 0}`
  );

  // Build initial srcDoc strictly per (project, rawHtml, tokensCss, activeFile) — viewState & themePolarity hot-sync at 0ms via postMessage!
  const sharedSrcDoc = useMemo(() => {
    if (!project || !rawHtml) return '';
    const dsOverride = isPrototypeDesignSystemOverridden(project);
    const initTheme = themePolarityRef.current;
    const effectiveTheme = resolveEffectiveThemePolarity(
      project.productGraph.tweaks,
      tokensCss,
      initTheme
    ).effectivePolarity;
    const explicitCss = buildExplicitTweaksCss(
      project.productGraph.tweaks,
      tokensCss,
      initTheme,
      { designSystemOverride: dsOverride }
    );
    const parentOrigin =
      typeof window !== 'undefined' &&
      window.location?.origin &&
      window.location.origin !== 'null'
        ? window.location.origin
        : '*';
    return injectReadOnlyPreviewBridges(stampSourceIds(rawHtml), {
      editModeEnabled: false,
      stateMode: viewStateRef.current,
      themePolarity: initTheme,
      effectiveTheme,
      designTokensCss: tokensCss,
      explicitTweaksCss: explicitCss,
      filePath: activeFile,
      initialQuery: navParamsRef.current.query,
      initialHash: navParamsRef.current.hash,
      initialStore: sharedStoreRef.current,
      parentOrigin,
      alreadyStamped: true,
      locale: localeRef.current,
      allowExternalAssets: Boolean(project.productGraph.prototypeConfig?.allowExternalAssets),
      designSystemOverride: dsOverride,
      resourceLock: shareResourceLock,
      resourceInlineMap: buildSynchronousResourceInlineMap(sharedResources),
    });
  }, [project, rawHtml, tokensCss, activeFile, shareEnvRev, sharedResources, shareResourceLock]);

  const postComment = async (payload: {
    text: string;
    elementId?: string;
    elementLabel?: string;
    selector?: string;
    htmlHint?: string;
    xPct?: number;
    yPct?: number;
    anchorRect?: { x: number; y: number; width: number; height: number };
  }) => {
    if (!slug || !payload.text.trim()) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch(`/api/share/${encodeURIComponent(slug)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          author,
          filePath: activeFile,
          elementId: payload.elementId || 'page-root',
          elementLabel: payload.elementLabel || activeFile,
          selector: payload.selector,
          htmlHint: payload.htmlHint,
          xPct: payload.xPct,
          yPct: payload.yPct,
          anchorRect: payload.anchorRect,
          text: payload.text.trim(),
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as { project: PublicProjectRecord };
        const normalized = normalizeProjectScreens(json.project);
        setProject(normalized);
        const nextActive =
          activeFile in normalized.files ? activeFile : resolveEntryScreenFilePath(normalized);
        if (nextActive !== activeFile) {
          setActiveFile(nextActive);
          navParamsRef.current = { query: '', hash: '' };
          syncUrlParams(nextActive, viewStateRef.current, themePolarityRef.current);
        }
        setNavHistoryState((prev) =>
          reconcileScreenNavHistory(prev, normalized.files, nextActive, navParamsRef.current)
        );
        setCommentText('');
        setPendingPin(null);
        setShowPins(true);
      } else {
        const errJson = (await res.json().catch(() => null)) as { error?: string } | null;
        setSubmitError(
          errJson?.error ||
            (res.status === 429
              ? '提交批注过于频繁，请稍后再试'
              : res.status === 404
                ? '公开分享链接已关闭或失效'
                : `提交失败 (${res.status})`)
        );
      }
    } catch {
      setSubmitError('网络连接失败，请稍后刷新重试');
    } finally {
      setSubmitting(false);
    }
  };

  if (loadError) {
    return localizeNode(
      <div className="grid h-screen place-items-center overflow-y-auto bg-[#fcfbf9] px-4">
        <div className="w-full max-w-sm rounded-[10px] border border-black/[0.09] bg-white p-6 text-center shadow-[0_6px_20px_-6px_rgba(24,23,21,0.08)]">
          <div className="mb-4 flex items-center justify-between gap-2">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 text-[#181715] transition hover:opacity-80"
            >
              <HiDesignMark size={20} />
              <span className="text-[12.5px] font-semibold tracking-[-0.01em]">HiDesign</span>
            </Link>
            <div className="flex shrink-0 items-center gap-1.5">
              <ThemeSwitcher variant="surface" />
              <LanguageSwitcher variant="surface" />
            </div>
          </div>
          <div className="text-[15px] font-medium text-[#181715]">无法打开分享页面</div>
          <p className="mt-1.5 text-[12.5px] text-[#68665f]">{t(loadError)}</p>
          <Link
            href="/"
            className="mt-4 inline-flex items-center gap-1.5 rounded-[7px] bg-[#181715] px-3.5 py-1.5 text-[12px] font-medium whitespace-nowrap text-white hover:bg-[#2e2c29]"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> 返回首页
          </Link>
        </div>
      </div>
    );
  }

  const handleUnlockPasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!slug || !passcodeInput.trim()) return;
    setUnlockingPasscode(true);
    setPasscodeError(null);
    try {
      const res = await fetch(`/api/share/${encodeURIComponent(slug)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'unlock', passcode: passcodeInput.trim() }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        project?: PublicProjectRecord;
        tokensCss?: string;
        designSystemLabel?: string;
        shareMeta?: { allowComments?: boolean; isPinnedSnapshot?: boolean };
      };
      if (!res.ok || !json.project) {
        setPasscodeError(json.error || '访问口令不正确');
        return;
      }
      hydrateSharePayload({
        project: json.project,
        tokensCss: json.tokensCss,
        designSystemLabel: json.designSystemLabel,
        shareMeta: json.shareMeta,
      });
    } catch {
      setPasscodeError('认证失败');
    } finally {
      setUnlockingPasscode(false);
    }
  };

  if (requiresPasscode) {
    return (
      <div className="grid min-h-screen place-items-center bg-[#fcfbf9] p-6">
        <form
          onSubmit={(e) => void handleUnlockPasscode(e)}
          className="w-full max-w-sm rounded-[12px] border border-black/[0.08] bg-white p-6"
        >
          <div className="mb-3 flex items-center justify-between">
            <span className="text-[12.5px] font-semibold tracking-[-0.01em] text-[#181715]">
              HiDesign
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <ThemeSwitcher variant="surface" />
              <LanguageSwitcher variant="surface" />
            </div>
          </div>
          <div className="text-[15px] font-medium text-[#181715]">{t('该分享链接受访问口令保护')}</div>
          <p className="mt-1 text-[12px] text-[#68665f]">{t('请输入访问口令查看此原型')}</p>
          <input
            type="password"
            value={passcodeInput}
            onChange={(e) => setPasscodeInput(e.target.value)}
            placeholder={t('访问口令')}
            autoFocus
            className="mt-3.5 w-full rounded-[7px] border border-black/[0.12] bg-[#faf9f6] px-3 py-2 text-[12.5px] outline-none focus:border-black/[0.3] focus:bg-white"
          />
          {passcodeError && (
            <div className="mt-2 rounded-[6px] border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700">
              {t(passcodeError)}
            </div>
          )}
          <button
            type="submit"
            disabled={unlockingPasscode || !passcodeInput.trim()}
            className="mt-3.5 inline-flex w-full items-center justify-center rounded-[7px] bg-[#181715] py-2 text-[12px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-40"
          >
            {unlockingPasscode ? t('验证中...') : t('解锁原型')}
          </button>
        </form>
      </div>
    );
  }

  if (!project) {
    return (
      <div className="grid h-screen place-items-center overflow-y-auto bg-[#fcfbf9] text-[13px] text-[#68665f]">
        {tx('加载中...', 'Loading...')}
      </div>
    );
  }

  const screenComments = project.comments.filter(
    (c) => c.filePath === activeFile || (!c.filePath && activeFile === 'index.html')
  );
  const otherScreenComments = project.comments.filter(
    (c) => c.filePath !== activeFile && !(!c.filePath && activeFile === 'index.html')
  );
  const titleByPath = new Map(project.productGraph.screens.map((s) => [s.filePath, s.title]));
  const shareDsOverride = isPrototypeDesignSystemOverridden(project);
  const shareEffectiveDark =
    resolveEffectiveThemePolarity(project.productGraph.tweaks, tokensCss, themePolarity)
      .effectivePolarity === 'dark' ||
    (!shareDsOverride && themePolarity !== 'light' && isDarkHtmlSrcDoc(rawHtml));
  const shareSurfaceBgClass = shareEffectiveDark
    ? 'od-proto-surface-dark'
    : 'od-proto-surface-light';
  const currentStateObj =
    SHARE_VIEW_STATES.find((s) => s.id === viewState) || SHARE_VIEW_STATES[0];

  const resolvedSharePins = screenComments.map((cmt: ProjectCommentRecord, idx: number) => {
    const res = resolveCommentAnchor(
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

    const frameW = Math.max(1, shareStageMetrics.frameOffset.width);
    const frameH = Math.max(1, shareStageMetrics.frameOffset.height);
    const effectiveFrameW = shareStageMetrics.measured ? frameW : viewportSize.width;
    const effectiveFrameH = shareStageMetrics.measured ? frameH : viewportSize.height;
    const fallbackXPct = typeof cmt.xPct === 'number' ? cmt.xPct : 82 - (idx % 3) * 12;
    const fallbackYPct = typeof cmt.yPct === 'number' ? cmt.yPct : 14 + idx * 10;
    let pinX = (fallbackXPct / 100) * frameW;
    let pinY = (fallbackYPct / 100) * frameH;
    let leftStyle = `${fallbackXPct}%`;
    let topStyle = `${fallbackYPct}%`;
    let offscreen = false;

    if (res.snapshot && res.state !== 'lost') {
      const pos = res.snapshot.position;
      const px = pos.x + Math.min(pos.width * 0.85, pos.width - 6);
      const py = pos.y + Math.min(18, pos.height / 2);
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

    return { cmt, idx, leftStyle, topStyle, pinX, pinY, offscreen };
  });
  const activeSharePinEntry = activePinId
    ? resolvedSharePins.find((entry) => entry.cmt.id === activePinId) || null
    : null;
  const resolvedSharePendingPin = pendingPin
    ? computePendingPinAnchor({
        xPct: pendingPin.xPct,
        yPct: pendingPin.yPct,
        anchorRect: pendingPin.anchorRect,
        clickOffset: pendingPin.clickOffset,
        liveRect: anchorSnapshots.get(pendingPin.elementId)?.position ?? null,
        frameSize: {
          width: shareStageMetrics.measured
            ? shareStageMetrics.frameOffset.width
            : viewportSize.width,
          height: shareStageMetrics.measured
            ? shareStageMetrics.frameOffset.height
            : viewportSize.height,
        },
      })
    : null;

  return localizeNode(
    <div className="od-viewport-shell od-safe-page-pad thin-scroll h-screen overflow-y-auto overflow-x-hidden bg-[#f4f3ef]">
      <div className="mx-auto flex min-h-full w-full max-w-[1600px] flex-col gap-2.5 lg:h-full">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-[10px] border border-black/[0.08] bg-white px-3 py-2 sm:px-3.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <Link
              href="/"
              className="inline-flex shrink-0 items-center gap-1.5 text-[#181715] transition hover:opacity-80"
            >
              <HiDesignMark size={22} />
              <span className="hidden text-[13px] font-semibold tracking-[-0.01em] sm:inline">
                HiDesign
              </span>
            </Link>
            <span className="h-4 w-px shrink-0 bg-black/[0.08]" />
            <Link
              href={`/p/${encodeURIComponent(project.id)}`}
              className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.1] px-2.5 text-[12px] text-[#57554e] hover:bg-[#f4f3ef] hover:text-[#181715]"
            >
              <ArrowLeft className="h-3.5 w-3.5 shrink-0" /> 返回工作区
            </Link>
            {project.productGraph.screens.length > 1 && (
              <div className="inline-flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  disabled={navIndex <= 0}
                  onClick={() => navigateHistory('back')}
                  title="后退"
                  aria-label="后退"
                  className="grid h-7 w-7 place-items-center rounded-[6px] text-[#57554e] hover:bg-black/[0.04] hover:text-[#181715] disabled:opacity-35"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={navIndex < 0 || navIndex >= navHistory.length - 1}
                  onClick={() => navigateHistory('forward')}
                  title="前进"
                  aria-label="前进"
                  className="grid h-7 w-7 place-items-center rounded-[6px] text-[#57554e] hover:bg-black/[0.04] hover:text-[#181715] disabled:opacity-35"
                >
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            <div className="min-w-0 basis-full sm:basis-auto">
              <div className="truncate text-[13.5px] font-medium text-[#181715]">
                <RawText>{project.name}</RawText>
              </div>
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[#8a8880]">
                {(() => {
                  const headerDsLabel =
                    designSystemLabel ||
                    formatDesignSystemCompactLabel(project.productGraph.designSystemSlug, undefined, locale);
                  return headerDsLabel ? (
                    <>
                      <span className="min-w-0 truncate font-mono" title={headerDsLabel}>
                        <RawText>{headerDsLabel}</RawText>
                      </span>
                      <span className="shrink-0">·</span>
                    </>
                  ) : null;
                })()}
                <span className="shrink-0 whitespace-nowrap">公开评审</span>
                <InfoTip
                  size="xs"
                  label="公开评审说明"
                  content="无需登录即可交互体验原型，支持多页跳转、视图态与明暗切换，点击「画布插图钉」可在任意元素上留评。"
                />
              </div>
            </div>
          </div>

          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            {project.productGraph.screens.length > 0 && (
              <div className="no-scrollbar -m-1 flex max-w-full items-center gap-1 overflow-x-auto p-1 sm:max-w-[36vw] xl:max-w-[40vw]">
                {project.productGraph.screens.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    title={s.filePath}
                    onClick={() => navigateToScreen(s.filePath)}
                    className={`inline-flex h-7 shrink-0 items-center rounded-[6px] px-2.5 text-[12px] whitespace-nowrap transition ${
                      activeFile === s.filePath
                        ? 'bg-[#181715] font-medium text-white'
                        : 'text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
                    }`}
                  >
                    <RawText>{s.title}</RawText>
                  </button>
                ))}
              </div>
            )}

            {rawHtml && (
              <>
                <span className="mx-0.5 h-4 w-px bg-black/[0.08]" />

                {/* Orthogonal View State Popover */}
                <div ref={stateMenuRef} className="relative">
                  <button
                    type="button"
                    onClick={() => setStateMenuOpen((v) => !v)}
                    className={`inline-flex h-7 items-center gap-1.5 rounded-[6px] border px-2 text-[11.5px] whitespace-nowrap transition ${
                      viewState !== 'populated'
                        ? 'border-[#181715] bg-[#181715] font-medium text-white'
                        : 'border-black/[0.1] bg-white text-[#3d3c37] hover:border-black/[0.24]'
                    }`}
                    title="切换原型视图状态"
                  >
                    {renderStateIcon(viewState, 'h-3 w-3 shrink-0')}
                    <span>{currentStateObj.label}</span>
                    <ChevronDown className="h-3 w-3 opacity-70" />
                  </button>
                  {stateMenuOpen && (
                    <div
                      role="menu"
                      className="absolute left-0 top-full z-40 mt-1.5 min-w-44 w-max rounded-[9px] border border-black/[0.1] bg-white p-1 text-[12px] whitespace-nowrap shadow-[0_12px_32px_rgba(24,23,21,0.14)] sm:left-auto sm:right-0"
                    >
                      {SHARE_VIEW_STATES.map((st) => {
                        const isNative = st.id === 'populated' || Boolean(stateCaps?.nativeStates[st.id]);
                        return (
                          <button
                            key={st.id}
                            type="button"
                            onClick={() => handleSelectViewState(st.id)}
                            className={`flex w-full items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-left transition ${
                              viewState === st.id
                                ? 'bg-[#181715] font-medium text-white'
                                : 'text-[#3d3c37] hover:bg-[#f4f3ef]'
                            }`}
                          >
                            {renderStateIcon(st.id, 'h-3.5 w-3.5 shrink-0')}
                            <span className="flex-1">{st.label}</span>
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                isNative
                                  ? viewState === st.id
                                    ? 'bg-emerald-300'
                                    : 'bg-emerald-500'
                                  : 'bg-black/20'
                              }`}
                              title={isNative ? '原生业务态' : '系统兜底预览'}
                            />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Independent Theme Polarity Switcher */}
                <div
                  role="group"
                  aria-label="主题明暗极性"
                  className="inline-flex h-7 items-center gap-0.5 rounded-[6px] border border-black/[0.08] bg-[#f4f3ef] p-[2px]"
                >
                  {SHARE_THEME_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => handleSelectThemePolarity(m.id)}
                      title={`主题：${m.label}`}
                      aria-label={`主题：${m.label}`}
                      aria-pressed={themePolarity === m.id}
                      className={`grid h-full w-[22px] place-items-center rounded-[3px] transition ${
                        themePolarity === m.id
                          ? 'bg-white text-[#181715] shadow-xs'
                          : 'text-[#8a8880] hover:text-[#181715]'
                      }`}
                    >
                      {m.id === 'auto' ? (
                        <SunMoon className="h-3.5 w-3.5" />
                      ) : m.id === 'light' ? (
                        <Sun className="h-3.5 w-3.5" />
                      ) : (
                        <Moon className="h-3.5 w-3.5" />
                      )}
                    </button>
                  ))}
                </div>
              </>
            )}

            <span className="mx-0.5 h-4 w-px bg-black/[0.08]" />

            <div
              role="group"
              aria-label="预览设备尺寸"
              className="inline-flex h-7 items-center gap-0.5 rounded-[6px] border border-black/[0.08] bg-[#f4f3ef] p-[2px]"
            >
              {(
                [
                  {
                    id: 'desktop',
                    icon: <Monitor className="h-3.5 w-3.5 shrink-0" />,
                    title: '桌面端',
                    shortLabel: '桌面',
                  },
                  {
                    id: 'tablet',
                    icon: <Tablet className="h-3.5 w-3.5 shrink-0" />,
                    title: '平板 (768px)',
                    shortLabel: '平板',
                  },
                  {
                    id: 'mobile',
                    icon: <Smartphone className="h-3.5 w-3.5 shrink-0" />,
                    title: '移动端 (390px)',
                    shortLabel: '移动',
                  },
                ] as const
              ).map((v) => (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => handleSelectViewport(v.id)}
                  title={v.title}
                  aria-label={v.title}
                  aria-pressed={viewport === v.id}
                  className={`inline-flex h-full items-center gap-1 rounded-[3px] px-1.5 text-[11px] whitespace-nowrap transition ${
                    viewport === v.id
                      ? 'bg-white font-medium text-[#181715] shadow-xs'
                      : 'text-[#68665f] hover:text-[#181715]'
                  }`}
                >
                  {v.icon}
                  <span className="hidden xl:inline">{v.shortLabel}</span>
                </button>
              ))}
            </div>

            <span className="mx-0.5 h-4 w-px bg-black/[0.08]" />

            {allowGuestComments && Boolean(rawHtml) && (
              <button
                type="button"
                onClick={() => setPinMode((v) => !v)}
                title={
                  pinMode ? '点击画布中任意元素插图钉，或再次点击退出' : '点击画布元素添加批注图钉'
                }
                className={`inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-[6px] px-2.5 text-[12px] transition ${
                  pinMode
                    ? 'border border-[#181715] bg-[#181715] font-medium text-white'
                    : 'border border-black/[0.1] bg-white text-[#3d3c37] hover:border-black/[0.24]'
                }`}
              >
                <MessageCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{pinMode ? '退出插图钉' : '画布插图钉'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setCommentsOpen((v) => !v)}
              title={commentsOpen ? '收起批注面板' : '展开批注面板'}
              aria-label={commentsOpen ? '收起批注面板' : '展开批注面板'}
              aria-pressed={commentsOpen}
              className={`hidden h-7 items-center gap-1 whitespace-nowrap rounded-[6px] border px-2 text-[12px] transition lg:inline-flex ${
                commentsOpen
                  ? 'border-black/[0.12] bg-[#f4f3ef] font-medium text-[#181715]'
                  : 'border-black/[0.1] bg-white text-[#3d3c37] hover:border-black/[0.24]'
              }`}
            >
              {commentsOpen ? (
                <PanelRightClose className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <PanelRightOpen className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>批注</span>
              {project.comments.length > 0 && (
                <span className="rounded-full bg-black/[0.08] px-1.5 font-mono text-[10.5px] leading-[16px] text-[#181715]">
                  {project.comments.length}
                </span>
              )}
            </button>

            <div className="flex shrink-0 items-center gap-1.5">
              <ThemeSwitcher variant="surface" />
              <LanguageSwitcher variant="surface" />
            </div>
          </div>
        </header>

        {missingNotice && (
          <div className="flex shrink-0 items-center justify-between gap-2 rounded-[8px] border border-amber-200 bg-amber-50 px-3.5 py-2 text-[12px] text-amber-900">
            <span>{t(missingNotice)}</span>
            <button
              type="button"
              onClick={() => setMissingNotice(null)}
              className="rounded p-0.5 text-amber-700 hover:bg-amber-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <div
          className={`flex flex-col gap-3 lg:flex-1 lg:flex-row ${
            viewport === 'desktop' ? 'lg:min-h-[520px]' : 'lg:min-h-[640px]'
          }`}
        >
          <div
            ref={shareStageRef}
            data-share-stage="true"
            className={`relative flex w-full shrink-0 items-center justify-center overflow-hidden rounded-[12px] border border-black/[0.08] transition-colors duration-200 lg:h-full lg:min-h-0 lg:min-w-0 lg:flex-1 ${
              viewport === 'desktop'
                ? 'h-[72dvh] min-h-[460px] sm:h-[78dvh]'
                : 'h-[72dvh] min-h-[520px] sm:h-[78dvh] sm:min-h-[600px]'
            } ${
              shareEffectiveDark
                ? 'bg-[#1b1b19] bg-[radial-gradient(rgba(255,255,255,0.06)_1px,transparent_1px)] [background-size:16px_16px]'
                : 'od-share-stage-light bg-[#eae8e1] bg-[radial-gradient(rgba(24,23,21,0.075)_1px,transparent_1px)] [background-size:16px_16px]'
            } ${
              viewport === 'desktop'
                ? 'p-[5px] sm:p-2.5 lg:p-3.5'
                : 'p-[5px] sm:p-3.5 lg:px-6 lg:py-3.5'
            }`}
          >
            <div
              data-share-device-shell={viewport}
              className={`relative mx-auto flex h-full w-full flex-col transition-[max-width,max-height,border-radius,padding,box-shadow] duration-200 ${
                viewport === 'mobile'
                  ? `max-h-[846px] max-w-[392px] overflow-hidden rounded-[6px] border sm:max-h-[856px] sm:max-w-[402px] sm:overflow-visible sm:rounded-[20px] sm:p-[5px] ${
                      shareEffectiveDark
                        ? 'border-white/[0.16] sm:border-white/[0.18] sm:bg-[#2a2926] sm:shadow-[0_22px_52px_-14px_rgba(0,0,0,0.62),0_4px_14px_-2px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.12)]'
                        : 'border-black/[0.13] sm:border-black/[0.2] sm:bg-[#2c2b28] sm:shadow-[0_22px_52px_-14px_rgba(24,23,21,0.24),0_4px_14px_-2px_rgba(24,23,21,0.09),inset_0_1px_0_rgba(255,255,255,0.14)]'
                    }`
                  : viewport === 'tablet'
                    ? `max-h-[1026px] max-w-[770px] overflow-hidden rounded-[6px] border sm:max-h-[1036px] sm:max-w-[780px] sm:overflow-visible sm:rounded-[18px] sm:p-[5px] ${
                        shareEffectiveDark
                          ? 'border-white/[0.16] sm:border-white/[0.18] sm:bg-[#2a2926] sm:shadow-[0_20px_48px_-14px_rgba(0,0,0,0.58),0_4px_14px_-2px_rgba(0,0,0,0.32),inset_0_1px_0_rgba(255,255,255,0.11)]'
                          : 'border-black/[0.13] sm:border-black/[0.2] sm:bg-[#2c2b28] sm:shadow-[0_20px_48px_-14px_rgba(24,23,21,0.22),0_4px_14px_-2px_rgba(24,23,21,0.08),inset_0_1px_0_rgba(255,255,255,0.12)]'
                      }`
                    : `max-w-full overflow-hidden rounded-[6px] border sm:rounded-[10px] ${
                        shareEffectiveDark
                          ? 'border-white/[0.12] bg-[#181816] shadow-[0_20px_50px_-14px_rgba(0,0,0,0.48)]'
                          : 'border-black/[0.11] bg-white shadow-[0_18px_44px_-14px_rgba(24,23,21,0.16),0_2px_8px_rgba(24,23,21,0.05)]'
                      }`
              }`}
            >
              {viewport === 'desktop' && Boolean(rawHtml) && (
                <div
                  aria-hidden="true"
                  className={`hidden h-[26px] shrink-0 select-none items-center justify-between border-b px-3 sm:flex ${
                    shareEffectiveDark
                      ? 'border-white/[0.08] bg-[#1f1f1c] text-white/45'
                      : 'border-black/[0.06] bg-[#f8f7f4] text-[#8a8880]'
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-current opacity-25" />
                    <span className="h-2 w-2 rounded-full bg-current opacity-25" />
                    <span className="h-2 w-2 rounded-full bg-current opacity-25" />
                  </div>
                  <div className="max-w-[65%] truncate font-mono text-[10.5px]">
                    <RawText>
                      {titleByPath.get(activeFile)
                        ? `${titleByPath.get(activeFile)} · /${activeFile}`
                        : `/${activeFile}`}
                    </RawText>
                  </div>
                  <div className="w-8" />
                </div>
              )}

              <div
                ref={shareFrameRef}
                data-share-viewport={viewport}
                className={`relative h-full min-h-0 w-full flex-1 overflow-hidden border-0 ${shareSurfaceBgClass} ${
                  viewport === 'mobile'
                    ? 'sm:rounded-[14px]'
                    : viewport === 'tablet'
                      ? 'sm:rounded-[12px]'
                      : 'rounded-none'
                }`}
              >
              {!rawHtml ? (
                <div className="grid h-full place-items-center bg-[#faf9f6] px-6 text-center">
                  <div className="space-y-1">
                    <div className="text-[14px] font-medium text-[#181715]">暂无原型页面</div>
                    {allowGuestComments && (
                      <p className="text-[12px] text-[#8a8880]">可在右侧提交建议</p>
                    )}
                  </div>
                </div>
              ) : (
              <iframe
                key={`${project.id}-${activeFile}-${shareEnvRev}-${project.productGraph.prototypeConfig?.allowExternalAssets ? 'ext1' : 'ext0'}`}
                ref={iframeRef}
                title="Public Shared Prototype"
                srcDoc={sharedSrcDoc}
                sandbox="allow-scripts allow-forms allow-pointer-lock"
                allow="fullscreen"
                className={`block h-full w-full rounded-[inherit] border-0 ${shareSurfaceBgClass}`}
                onLoad={(e) => {
                  const win = e.currentTarget.contentWindow || iframeRef.current?.contentWindow;
                  if (!win) return;
                  const dsOverride = isPrototypeDesignSystemOverridden(project);
                  const info = resolveEffectiveThemePolarity(
                    project.productGraph.tweaks,
                    tokensCss,
                    themePolarityRef.current
                  );
                  const vars = buildExplicitTweaksVars(
                    project.productGraph.tweaks,
                    tokensCss,
                    themePolarityRef.current,
                    { designSystemOverride: dsOverride }
                  );
                  win.postMessage({ type: 'HIDESIGN_STORE_SYNC', store: sharedStoreRef.current }, '*');
                  win.postMessage(
                    {
                      type: 'HIDESIGN_NAV_PARAMS',
                      query: navParamsRef.current.query,
                      hash: navParamsRef.current.hash,
                    },
                    '*'
                  );
                  win.postMessage(
                    {
                      type: 'HIDESIGN_SET_THEME',
                      polarity: themePolarityRef.current,
                      effectivePolarity: info.effectivePolarity,
                      designSystemOverride: dsOverride,
                    },
                    '*'
                  );
                  win.postMessage({ type: 'HIDESIGN_UPDATE_TOKENS', cssVars: vars }, '*');
                  win.postMessage({ type: 'HIDESIGN_SET_LOCALE', locale: localeRef.current }, '*');
                  win.postMessage({ type: 'HIDESIGN_SET_STATE', mode: viewStateRef.current }, '*');
                  win.postMessage({ type: 'HIDESIGN_COMMENT_MODE', enabled: pinMode }, '*');
                  win.postMessage(
                    { type: 'HIDESIGN_ANCHOR_TRACKING', enabled: needsAnchorTrackingRef.current },
                    '*'
                  );
                  if (needsAnchorTrackingRef.current) {
                    win.postMessage({ type: 'HIDESIGN_SYNC_ANCHORS', filePath: activeFile }, '*');
                  }
                  const queuedScroll = pendingShareAnchorScrollRef.current;
                  if (queuedScroll && queuedScroll.filePath === activeFile) {
                    pendingShareAnchorScrollRef.current = null;
                    if (Date.now() <= queuedScroll.expiresAt) {
                      win.postMessage(
                        {
                          type: 'HIDESIGN_SCROLL_TO_ANCHOR',
                          filePath: activeFile,
                          elementId: queuedScroll.elementId,
                          selector: queuedScroll.selector,
                          yPct: queuedScroll.yPct,
                          behavior: 'instant',
                        },
                        '*'
                      );
                    }
                  }
                }}
              />
              )}

              {/* DOM-anchored guest pin badges (locked inside device frame; popovers float outside frame below) */}
              {showPins && rawHtml && (
                <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
                {resolvedSharePins.map(({ cmt, idx, leftStyle, topStyle, offscreen }) => {
                  const isOpen = activePinId === cmt.id;
                  return (
                    <div
                      key={cmt.id}
                      style={{ left: leftStyle, top: topStyle, opacity: offscreen ? 0.25 : 1 }}
                      className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 transition-opacity duration-150"
                    >
                      <button
                        type="button"
                        data-comment-pin="true"
                        onClick={() => {
                          setPendingPin(null);
                          if (isOpen) {
                            setActivePinId(null);
                          } else {
                            setActivePinId(cmt.id);
                            if (offscreen) {
                              scrollShareIframeToComment(cmt, 'smooth', false);
                            }
                          }
                        }}
                        className={`grid h-6 w-6 place-items-center rounded-full border-2 border-white font-mono text-[10.5px] font-semibold shadow-[0_2px_8px_rgba(24,23,21,0.22)] ${
                          cmt.status === 'resolved_by_agent'
                            ? 'bg-[#b8b5ad] text-white'
                            : isOpen
                              ? 'bg-[#181715] text-white ring-2 ring-[#181715]/25'
                              : 'bg-[#181715] text-white'
                        }`}
                      >
                        {idx + 1}
                      </button>
                    </div>
                  );
                })}

                {pendingPin && resolvedSharePendingPin && (
                  <div
                    aria-hidden="true"
                    style={{
                      left: resolvedSharePendingPin.leftStyle,
                      top: resolvedSharePendingPin.topStyle,
                      opacity: resolvedSharePendingPin.offscreen ? 0.25 : 1,
                    }}
                    className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 transition-opacity duration-100"
                  >
                    <span
                      data-comment-pin="true"
                      className="grid h-5 w-5 place-items-center rounded-full border-2 border-white bg-[#181715] text-[10px] font-semibold text-white shadow-md ring-4 ring-[#181715]/15"
                    >
                      +
                    </span>
                  </div>
                )}
                </div>
              )}
              </div>
            </div>

            {/* Floating Guest Pin Detail & Composer Popovers (escaped from 390px/768px overflow-hidden frame) */}
            {showPins && rawHtml && activeSharePinEntry && (
              <FloatingStagePopover
                anchor={{
                  x: shareStageMetrics.frameOffset.left + activeSharePinEntry.pinX,
                  y: shareStageMetrics.frameOffset.top + activeSharePinEntry.pinY,
                  width: 24,
                  height: 24,
                }}
                stageSize={shareStageMetrics.stageSize}
                frameOffset={shareStageMetrics.frameOffset}
                estimatedWidth={240}
                estimatedHeight={152}
                preferredPlacement="side"
                gap={12}
                margin={12}
                ready={shareStageMetrics.measured}
                dataPopoverKind="share-pin-detail"
                className="w-60 rounded-[9px] border border-black/[0.12] bg-white p-3 text-[12px] shadow-[0_14px_36px_rgba(24,23,21,0.14)]"
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[#181715]">
                    <RawText>{formatCollaboratorDisplayName(activeSharePinEntry.cmt.author, locale)}</RawText>
                  </span>
                  <button
                    type="button"
                    onClick={() => setActivePinId(null)}
                    className="text-[#8a8880] hover:text-[#181715]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] text-[#8a8880]">
                  <RawText>{formatCommentElementLabel(activeSharePinEntry.cmt.elementLabel, locale)}</RawText>
                </div>
                <p className="mt-1.5 rounded-[6px] bg-[#faf9f6] p-2 text-[#181715]">
                  <RawText>{activeSharePinEntry.cmt.body}</RawText>
                </p>
              </FloatingStagePopover>
            )}

            {showPins && rawHtml && pendingPin && resolvedSharePendingPin && (
              <FloatingStagePopover
                anchor={{
                  x: shareStageMetrics.frameOffset.left + resolvedSharePendingPin.x,
                  y: shareStageMetrics.frameOffset.top + resolvedSharePendingPin.y,
                  width: 20,
                  height: 20,
                }}
                stageSize={shareStageMetrics.stageSize}
                frameOffset={shareStageMetrics.frameOffset}
                estimatedWidth={288}
                estimatedHeight={204}
                preferredPlacement="side"
                gap={12}
                margin={12}
                ready={shareStageMetrics.measured}
                dataPopoverKind="share-pin-composer"
                className="w-72 rounded-[10px] border border-black/[0.18] bg-white p-3 text-[12px] shadow-[0_14px_36px_rgba(24,23,21,0.14)]"
              >
                {localizeNode(
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void postComment({
                        text: commentText,
                        ...pendingPin,
                      });
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-[10.5px] text-[#68665f]">
                        <RawText>{pendingPin.elementLabel}</RawText>
                      </span>
                      <button
                        type="button"
                        onClick={() => setPendingPin(null)}
                        className="text-[#8a8880] hover:text-[#181715]"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <input
                      value={author}
                      onChange={(e) => setAuthor(e.target.value)}
                      placeholder="你的称呼（选填）"
                      className="mt-2 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-2.5 py-1 text-[12px] outline-none focus:border-black/[0.28] focus:bg-white"
                    />
                    <textarea
                      autoFocus
                      rows={2}
                      value={commentText}
                      onChange={(e) => setCommentText(e.target.value)}
                      placeholder="针对该元素留下评审建议..."
                      className="mt-1.5 w-full resize-none rounded-[7px] border border-black/[0.1] bg-[#faf9f6] p-2 text-[12px] outline-none focus:border-black/[0.28] focus:bg-white"
                    />
                    {submitError && (
                      <div className="mt-1.5 rounded-[6px] border border-red-200 bg-red-50 px-2 py-1 text-[11px] text-red-700">
                        {t(submitError)}
                      </div>
                    )}
                    <div className="mt-2 flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setPendingPin(null);
                          setSubmitError(null);
                        }}
                        className="rounded-[6px] px-2.5 py-1 text-[11px] whitespace-nowrap text-[#68665f] hover:bg-black/[0.04]"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        disabled={submitting || !commentText.trim()}
                        className="inline-flex items-center gap-1 rounded-[6px] bg-[#181715] px-3 py-1 text-[11px] font-medium whitespace-nowrap text-white hover:bg-[#2e2c29] disabled:opacity-40"
                      >
                        <Send className="h-3 w-3" /> 保存图钉
                      </button>
                    </div>
                  </form>
                )}
              </FloatingStagePopover>
            )}
          </div>

          <aside
            className={`flex min-h-0 flex-col overflow-hidden rounded-[12px] border border-black/[0.08] bg-white p-3.5 lg:h-full lg:w-[304px] lg:shrink-0 xl:w-[320px] ${
              commentsOpen ? 'lg:flex' : 'lg:hidden'
            }`}
          >
            <div className="flex items-center justify-between border-b border-black/[0.06] pb-2.5 text-[12.5px] font-medium text-[#181715]">
              <span className="inline-flex items-center gap-1.5">
                <MessageSquarePlus className="h-3.5 w-3.5 text-[#57554e]" />
                <span>访客批注 ({project.comments.length})</span>
                <InfoTip
                  size="xs"
                  align="end"
                  label="批注方式说明"
                  content="点击顶栏「画布插图钉」定位具体元素，或在下方提交整页反馈。"
                />
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowPins((v) => !v)}
                  className="text-[11px] font-normal text-[#8a8880] hover:text-[#181715]"
                >
                  {showPins ? '隐藏图钉' : '显示图钉'}
                </button>
                <button
                  type="button"
                  onClick={() => setCommentsOpen(false)}
                  title="收起批注面板"
                  aria-label="收起批注面板"
                  className="hidden rounded-[5px] p-1 text-[#8a8880] hover:bg-black/[0.05] hover:text-[#181715] lg:inline-flex"
                >
                  <PanelRightClose className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="thin-scroll -mx-1 my-2 flex-1 space-y-3 overflow-y-auto p-1 text-[12px]">
              {project.comments.length === 0 ? (
                <div className="rounded-[8px] border border-dashed border-black/[0.1] p-4 text-center text-[11.5px] text-[#8a8880]">
                  暂无批注
                </div>
              ) : (
                <>
                  {screenComments.length > 0 && (
                    <div className="space-y-1.5">
                      {project.productGraph.screens.length > 1 && (
                        <div className="text-[10.5px] font-medium text-[#8a8880]">
                          {isEn ? (
                            <>
                              Current screen (<RawText>{titleByPath.get(activeFile) || activeFile}</RawText> ·{' '}
                              {screenComments.length})
                            </>
                          ) : (
                            <>
                              当前页（<RawText>{titleByPath.get(activeFile) || activeFile}</RawText> ·{' '}
                              {screenComments.length}）
                            </>
                          )}
                        </div>
                      )}
                      {screenComments.map((c) => (
                        <div
                          key={c.id}
                          onClick={() => {
                            setPendingPin(null);
                            setShowPins(true);
                            setActivePinId(c.id);
                            scrollShareIframeToComment(c, 'smooth', false);
                          }}
                          className="cursor-pointer rounded-[8px] border border-black/[0.07] bg-[#faf9f6] p-2.5 transition-colors [contain:layout_style_paint] hover:border-black/[0.2]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-[#181715]">
                              <RawText>{formatCollaboratorDisplayName(c.author, locale)}</RawText>
                            </span>
                            <span className="font-mono text-[10px] text-[#8a8880]">
                              <RawText>{titleByPath.get(c.filePath) || c.filePath}</RawText>
                            </span>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[10px] text-[#8e8c84]">
                            <RawText>{formatCommentElementLabel(c.elementLabel, locale)}</RawText>
                          </div>
                          <p className="mt-1 text-[#3d3c37]"><RawText>{c.body}</RawText></p>
                        </div>
                      ))}
                    </div>
                  )}

                  {otherScreenComments.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[10.5px] font-medium text-[#8a8880]">
                        其他页面（{otherScreenComments.length} · 点击跳转）
                      </div>
                      {otherScreenComments.map((c) => (
                        <div
                          key={c.id}
                          onClick={() => {
                            const switching = Boolean(
                              c.filePath && c.filePath !== activeFile && project.files[c.filePath]
                            );
                            if (switching && c.filePath) {
                              navigateToScreen(c.filePath);
                            }
                            setShowPins(true);
                            setActivePinId(c.id);
                            scrollShareIframeToComment(c, switching ? 'instant' : 'smooth', switching);
                          }}
                          className="cursor-pointer rounded-[8px] border border-dashed border-black/[0.09] bg-white p-2.5 transition-colors [contain:layout_style_paint] hover:border-black/[0.22] hover:bg-[#faf9f6]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-[#181715]">
                              <RawText>{formatCollaboratorDisplayName(c.author, locale)}</RawText>
                            </span>
                            <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] text-[#57554e]">
                              <RawText>{titleByPath.get(c.filePath) || c.filePath}</RawText>
                            </span>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[10px] text-[#8e8c84]">
                            <RawText>{formatCommentElementLabel(c.elementLabel, locale)}</RawText>
                          </div>
                          <p className="mt-1 text-[#3d3c37]"><RawText>{c.body}</RawText></p>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>

            {isPinnedSnapshot && (
              <div className="mb-2 rounded-[6px] border border-black/[0.08] bg-[#faf9f6] px-2.5 py-1 text-[10.5px] text-[#57554e]">
                {t('当前展示为锁定历史版本快照')}
              </div>
            )}

            {allowGuestComments ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void postComment({ text: commentText });
                }}
                className="space-y-2 border-t border-black/[0.06] pt-3"
              >
                <input
                  value={author}
                  onChange={(e) => setAuthor(e.target.value)}
                  placeholder="你的称呼"
                  className="w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-1.5 text-[12px] outline-none focus:border-black/[0.28] focus:bg-white"
                />
                <textarea
                  rows={3}
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  placeholder="写下针对当前页面的修改意见..."
                  className="w-full resize-none rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 text-[12px] outline-none focus:border-black/[0.28] focus:bg-white"
                />
                {submitError && (
                  <div className="rounded-[6px] border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700">
                    {t(submitError)}
                  </div>
                )}
                <button
                  type="submit"
                  disabled={submitting || !commentText.trim()}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] bg-[#181715] py-2 text-[12px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-40"
                >
                  <Send className="h-3.5 w-3.5" /> {submitting ? '提交中...' : '提交评审批注'}
                </button>
              </form>
            ) : (
              <div className="border-t border-black/[0.06] pt-3 text-center text-[11.5px] text-[#8a8880]">
                {t('该分享链接已关闭访客批注')}
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
