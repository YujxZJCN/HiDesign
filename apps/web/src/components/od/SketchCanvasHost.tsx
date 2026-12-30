'use client';

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LayoutTemplate, Smartphone, Square, Trash2 } from 'lucide-react';
import { countSemanticSketchElementsFromArray } from '@hidesign/shared';
import type { HiDesignSketchCanvasProps } from '@hidesign/open-design-kit/sketch-canvas';
import {
  applySketchPreviewStyle,
  buildSketchBackdropToken,
  clearSketchPreviewStyle,
  encodeSketchCanvasForPreviewAsync,
  readMatchingSketchPreview,
  writeSketchPreviewCache,
} from '../../lib/sketchPreviewCache';
import { useI18n } from '../../lib/i18n';
import { useStudioTheme, type ResolvedStudioTheme } from '../../lib/studioTheme';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type SketchCanvasComponent = React.ComponentType<HiDesignSketchCanvasProps>;

let cachedSketchCanvas: SketchCanvasComponent | null = null;
let sketchCanvasLoadPromise: Promise<SketchCanvasComponent> | null = null;
let clientHydrated = false;

export function preloadSketchCanvasModule(): Promise<SketchCanvasComponent> | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { EXCALIDRAW_ASSET_PATH?: string };
  if (!win.EXCALIDRAW_ASSET_PATH) {
    win.EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/';
  }
  if (cachedSketchCanvas) return Promise.resolve(cachedSketchCanvas);
  if (!sketchCanvasLoadPromise) {
    sketchCanvasLoadPromise = import('@hidesign/open-design-kit/sketch-canvas')
      .then((mod) => {
        cachedSketchCanvas = mod.HiDesignSketchCanvas;
        return mod.HiDesignSketchCanvas;
      })
      .catch((err) => {
        sketchCanvasLoadPromise = null;
        throw err;
      });
  }
  return sketchCanvasLoadPromise;
}

export interface SketchCanvasHostProps
  extends Omit<
    HiDesignSketchCanvasProps,
    | 'backdropProjectId'
    | 'backdropRevision'
    | 'backdropToken'
    | 'onFittedCanvasReady'
    | 'onViewportReadyChange'
  > {
  projectId: string;
  /** Hydration-invariant semantic revision key so SSR raw skeletons and hydrated scenes share the same preview cache entry */
  previewRevision?: string;
  /** Keeps the lightweight static host shell mounted while an unhydrated listSummaryOnly stub hydrates */
  deferCanvasMount?: boolean;
  /** Semantic element count fallback from summary metadata when sketchSceneJson was omitted on non-sketch summary shells */
  summaryElementCount?: number;
  /** Fires after passive pointerup / keyup when the Excalidraw canvas selection set changes */
  onSelectedElementIdsChange?: (selectedIds: string[]) => void;
  /** Exposes synchronous live Excalidraw selectedElementIds reader for chat/tidy invocations */
  onReadySelectionReader?: (reader: (() => string[]) | null) => void;
}

/**
 * Reads live non-deleted `selectedElementIds` from a mounted Excalidraw `.excalidraw-container`
 * without touching `HiDesignSketchCanvas.tsx` or attaching continuous gesture listeners.
 */
export function readLiveExcalidrawSelectedElementIds(root: HTMLElement | null): string[] {
  if (!root) return [];
  const container = root.querySelector('.excalidraw-container') as
    | (HTMLElement & Record<string, unknown>)
    | null;
  if (!container) return [];
  const fiberKey = Object.keys(container).find((k) => k.startsWith('__reactFiber$'));
  if (!fiberKey) return [];

  let fiber = container[fiberKey] as
    | {
        return?: unknown;
        stateNode?: {
          state?: { selectedElementIds?: Record<string, boolean> };
          scene?: { getNonDeletedElements?: () => Array<{ id?: string; isDeleted?: boolean }> };
        };
      }
    | null
    | undefined;

  for (let hop = 0; hop < 8 && fiber; hop += 1) {
    const stateNode = fiber.stateNode;
    const rawSel = stateNode?.state?.selectedElementIds;
    if (rawSel && typeof rawSel === 'object') {
      const picked = Object.keys(rawSel).filter((id) => Boolean(id && rawSel[id]));
      if (picked.length === 0) return [];
      const liveEls = stateNode?.scene?.getNonDeletedElements?.();
      if (Array.isArray(liveEls)) {
        const liveIds = new Set(
          liveEls
            .filter((el) => el && !el.isDeleted && typeof el.id === 'string')
            .map((el) => String(el.id))
        );
        return picked.filter((id) => liveIds.has(id));
      }
      return picked;
    }
    fiber = fiber.return as typeof fiber;
  }
  return [];
}

function resolveSketchBgColor(appState: Record<string, unknown> | null | undefined): string {
  const raw = appState?.viewBackgroundColor;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '#ffffff';
}

function parseCssHexOrRgbToChannels(raw: string): [number, number, number] | null {
  const clean = raw.trim().toLowerCase();
  if (clean.startsWith('#')) {
    const hex = clean.slice(1);
    if ((hex.length === 3 || hex.length === 4) && /^[0-9a-f]+$/.test(hex)) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
      ];
    }
    if ((hex.length === 6 || hex.length === 8) && /^[0-9a-f]+$/.test(hex)) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
      ];
    }
    return null;
  }
  const rgbMatch = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/.exec(clean);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [
        Math.max(0, Math.min(255, r)),
        Math.max(0, Math.min(255, g)),
        Math.max(0, Math.min(255, b)),
      ];
    }
  }
  return null;
}

/**
 * Computes the exact post-filter RGB hex produced by Excalidraw 0.18.1's dark canvas CSS filter
 * (`invert(93%) hue-rotate(180deg)`) on `viewBackgroundColor`, so the pre-hydration & pre-ready
 * `[data-hidesign-sketch-host="true"]` ground matches the live dark canvas to the single RGB unit
 * with zero white flash across cold loads, refreshes, and template switches.
 */
export function computeExcalidrawDarkHostBgColor(lightColor: string | null | undefined): string {
  const rgb = typeof lightColor === 'string' ? parseCssHexOrRgbToChannels(lightColor) : null;
  if (!rgb) return '#121212';
  const c0 = 0.93 - 0.86 * (rgb[0] / 255);
  const c1 = 0.93 - 0.86 * (rgb[1] / 255);
  const c2 = 0.93 - 0.86 * (rgb[2] / 255);
  const clampByte = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * 255)))
      .toString(16)
      .padStart(2, '0');
  const r = clampByte(-0.574 * c0 + 1.43 * c1 + 0.144 * c2);
  const g = clampByte(0.426 * c0 + 0.43 * c1 + 0.144 * c2);
  const b = clampByte(0.426 * c0 + 1.43 * c1 - 0.856 * c2);
  return `#${r}${g}${b}`;
}

function stripEphemeralThemeFromSketchScene<T extends HiDesignSketchCanvasProps['scene']>(
  scene: T
): T {
  const appState = scene?.appState;
  if (!appState || typeof appState !== 'object' || !('theme' in appState)) {
    return scene;
  }
  const restAppState = { ...appState };
  delete restAppState.theme;
  return {
    ...scene,
    appState: restAppState,
  };
}

interface ExcalidrawThemeableStateNode {
  state?: { theme?: string; selectedElementIds?: Record<string, boolean> };
  scene?: unknown;
  setState?: (
    updater:
      | Record<string, unknown>
      | ((prevState: Record<string, unknown>, props: unknown) => Record<string, unknown> | null),
    callback?: () => void
  ) => void;
  __hidesignPinnedTheme?: ResolvedStudioTheme;
  __hidesignThemeSetStatePatched?: boolean;
}

/**
 * Synchronizes Studio's resolved theme (`'dark' | 'light'`) into a mounted Excalidraw
 * `.excalidraw-container` via its React Fiber `stateNode` without touching `HiDesignSketchCanvas.tsx`,
 * and guards `stateNode.setState` so internal `initializeScene()` / `api.updateScene({ appState })`
 * calls (which default `theme` to `'light'` when `<Excalidraw theme={undefined}>`) never clobber dark mode.
 */
export function syncLiveExcalidrawTheme(
  root: HTMLElement | null,
  theme: ResolvedStudioTheme
): boolean {
  if (!root) return false;
  const targetTheme: ResolvedStudioTheme = theme === 'dark' ? 'dark' : 'light';
  const container = (root.querySelector('.excalidraw-container') ??
    root.querySelector('.excalidraw')) as (HTMLElement & Record<string, unknown>) | null;
  if (!container) return false;

  container.classList?.toggle?.('theme--dark', targetTheme === 'dark');

  const fiberKey = Object.keys(container).find((k) => k.startsWith('__reactFiber$'));
  if (!fiberKey) return false;

  let fiber = container[fiberKey] as
    | {
        return?: unknown;
        stateNode?: ExcalidrawThemeableStateNode | null;
      }
    | null
    | undefined;

  for (let hop = 0; hop < 12 && fiber; hop += 1) {
    const stateNode = fiber.stateNode;
    if (
      stateNode &&
      typeof stateNode === 'object' &&
      typeof stateNode.setState === 'function' &&
      stateNode.state &&
      typeof stateNode.state === 'object' &&
      ('theme' in stateNode.state ||
        'selectedElementIds' in stateNode.state ||
        Boolean(stateNode.scene))
    ) {
      stateNode.__hidesignPinnedTheme = targetTheme;
      if (!stateNode.__hidesignThemeSetStatePatched) {
        const origSetState = stateNode.setState.bind(stateNode);
        stateNode.__hidesignThemeSetStatePatched = true;
        stateNode.setState = (updater, callback) => {
          const pinned = stateNode.__hidesignPinnedTheme;
          if (!pinned) {
            origSetState(updater, callback);
            return;
          }
          if (typeof updater === 'function') {
            origSetState((prevState, props) => {
              const next = updater(prevState, props);
              if (!next || typeof next !== 'object') return next;
              if ('theme' in next && next.theme !== pinned) {
                return { ...next, theme: pinned };
              }
              return next;
            }, callback);
            return;
          }
          if (updater && typeof updater === 'object' && 'theme' in updater && updater.theme !== pinned) {
            origSetState({ ...updater, theme: pinned }, callback);
            return;
          }
          origSetState(updater, callback);
        };
      }

      if (stateNode.state.theme !== targetTheme) {
        stateNode.setState({ theme: targetTheme });
      }
      return true;
    }
    fiber = fiber.return as typeof fiber;
  }

  return false;
}

export const SketchCanvasHost: React.FC<SketchCanvasHostProps> = React.memo(({
  projectId,
  previewRevision,
  deferCanvasMount = false,
  summaryElementCount,
  onSelectedElementIdsChange,
  onReadySelectionReader,
  scene,
  sceneRevision = '',
  onSceneChange,
  onSave,
  onRemoteSketchApplied,
  onReadyExporter,
  saving = false,
  readOnly = false,
  ...restProps
}) => {
  const { localizeNode } = useI18n();
  const { resolvedTheme } = useStudioTheme();
  const [CanvasComp, setCanvasComp] = useState<SketchCanvasComponent | null>(() =>
    clientHydrated ? cachedSketchCanvas : null
  );
  const shellHostRef = useRef<HTMLDivElement | null>(null);
  const liveCanvasWrapperRef = useRef<HTMLDivElement | null>(null);
  const lastSelectionSigRef = useRef<string>('');
  const onSelectedChangeRef = useRef(onSelectedElementIdsChange);
  onSelectedChangeRef.current = onSelectedElementIdsChange;
  const onSceneChangeRef = useRef(onSceneChange);
  onSceneChangeRef.current = onSceneChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onRemoteSketchAppliedRef = useRef(onRemoteSketchApplied);
  onRemoteSketchAppliedRef.current = onRemoteSketchApplied;
  const onReadyExporterRef = useRef(onReadyExporter);
  onReadyExporterRef.current = onReadyExporter;
  const hostBgColor = resolveSketchBgColor(scene.appState);
  const darkHostBgColor = useMemo(
    () => computeExcalidrawDarkHostBgColor(hostBgColor),
    [hostBgColor]
  );
  const hostThemeVarsStyle = useMemo(
    () => ({ '--od-sketch-dark-host-bg': darkHostBgColor }) as React.CSSProperties,
    [darkHostBgColor]
  );
  const mountedRef = useRef(true);
  const previewEncodeSeqRef = useRef(0);
  const effectivePreviewRev = previewRevision || sceneRevision;
  const latestPreviewMetaRef = useRef({
    projectId,
    effectivePreviewRev,
    sceneRevision,
  });
  if (
    latestPreviewMetaRef.current.projectId !== projectId ||
    latestPreviewMetaRef.current.effectivePreviewRev !== effectivePreviewRev
  ) {
    previewEncodeSeqRef.current += 1;
  }
  latestPreviewMetaRef.current = {
    projectId,
    effectivePreviewRev,
    sceneRevision,
  };
  const backdropToken = useMemo(
    () => buildSketchBackdropToken(projectId, effectivePreviewRev),
    [projectId, effectivePreviewRev]
  );

  // Sync any matching cached preview for SPA stage transitions (where the SSR inline script does not re-run)
  useIsomorphicLayoutEffect(() => {
    const backdropEl =
      shellHostRef.current?.querySelector('[data-hidesign-sketch-backdrop="true"]') ||
      document.querySelector(
        `[data-hidesign-sketch-backdrop="true"][data-sketch-token="${backdropToken}"]`
      );
    if (!backdropEl) return;
    const rect = backdropEl.getBoundingClientRect();
    const matched = readMatchingSketchPreview(projectId, effectivePreviewRev, {
      width: rect.width,
      height: rect.height,
    });
    if (matched) {
      applySketchPreviewStyle(backdropToken, matched.dataUrl);
    }
  }, [projectId, effectivePreviewRev, backdropToken]);

  useEffect(() => {
    clientHydrated = true;
    let cancelled = false;
    if (cachedSketchCanvas) {
      setCanvasComp((prev: SketchCanvasComponent | null) => prev ?? cachedSketchCanvas);
      return () => {
        cancelled = true;
      };
    }
    const loader = preloadSketchCanvasModule();
    loader?.then((Comp) => {
      if (!cancelled) {
        setCanvasComp(() => Comp);
      }
    }).catch(() => {
      // keep shell visible if chunk fails transiently
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewEncodeSeqRef.current += 1;
      clearSketchPreviewStyle();
    };
  }, []);

  const handleViewportReadyChange = useCallback((ready: boolean) => {
    if (ready) {
      clearSketchPreviewStyle();
    }
  }, []);

  const handleFittedCanvasReady = useCallback(
    (info: {
      canvas: HTMLCanvasElement;
      hostRect: { width: number; height: number };
      bgColor: string;
      revision: string;
    }) => {
      const capturedMeta = latestPreviewMetaRef.current;
      const targetRev =
        capturedMeta.effectivePreviewRev || info.revision || capturedMeta.sceneRevision;
      const targetProjectId = capturedMeta.projectId;
      const hostRect = { width: info.hostRect.width, height: info.hostRect.height };
      const bgColor = info.bgColor;
      const encodeSeq = ++previewEncodeSeqRef.current;
      void encodeSketchCanvasForPreviewAsync(info.canvas, hostRect).then((dataUrl) => {
        if (!mountedRef.current || !dataUrl || previewEncodeSeqRef.current !== encodeSeq) return;
        writeSketchPreviewCache({
          projectId: targetProjectId,
          rev: targetRev,
          w: Math.round(hostRect.width),
          h: Math.round(hostRect.height),
          bg: bgColor,
          dataUrl,
        });
      });
    },
    []
  );

  const readSelectionNow = useCallback((): string[] => {
    return readLiveExcalidrawSelectedElementIds(liveCanvasWrapperRef.current);
  }, []);

  useEffect(() => {
    if (!onReadySelectionReader) return;
    if (CanvasComp && !deferCanvasMount) {
      onReadySelectionReader(readSelectionNow);
      return () => onReadySelectionReader(null);
    }
    onReadySelectionReader(null);
    return undefined;
  }, [CanvasComp, deferCanvasMount, onReadySelectionReader, readSelectionNow]);

  const handleCleanSceneChange = useCallback(
    (
      nextScene: HiDesignSketchCanvasProps['scene'],
      meta?: { isInitialSync?: boolean }
    ) => {
      onSceneChangeRef.current?.(stripEphemeralThemeFromSketchScene(nextScene), meta);
    },
    []
  );

  const handleCleanSave = useCallback(
    (
      nextScene: HiDesignSketchCanvasProps['scene'],
      opts?: { auto?: boolean; keepalive?: boolean; replaceAll?: boolean }
    ) => {
      return onSaveRef.current?.(stripEphemeralThemeFromSketchScene(nextScene), opts);
    },
    []
  );

  const handleCleanRemoteSketchApplied = useCallback(
    (
      nextScene: HiDesignSketchCanvasProps['scene'],
      opts?: { replaceAll?: boolean }
    ) => {
      onRemoteSketchAppliedRef.current?.(stripEphemeralThemeFromSketchScene(nextScene), opts);
    },
    []
  );

  const handleCleanReadyExporter = useCallback(
    (handle: Parameters<NonNullable<HiDesignSketchCanvasProps['onReadyExporter']>>[0]) => {
      if (!handle) {
        onReadyExporterRef.current?.(null);
        return;
      }
      onReadyExporterRef.current?.({
        ...handle,
        getLatestScene: () => stripEphemeralThemeFromSketchScene(handle.getLatestScene()),
        applyRemoteSketchOps: (delta) => {
          const updated = handle.applyRemoteSketchOps(delta);
          return updated ? stripEphemeralThemeFromSketchScene(updated) : null;
        },
      });
    },
    []
  );

  useIsomorphicLayoutEffect(() => {
    const wrapper = liveCanvasWrapperRef.current;
    if (!wrapper || !CanvasComp || deferCanvasMount) return;
    if (syncLiveExcalidrawTheme(wrapper, resolvedTheme)) {
      return undefined;
    }
    if (typeof MutationObserver === 'undefined') return undefined;
    const mo = new MutationObserver(() => {
      if (syncLiveExcalidrawTheme(wrapper, resolvedTheme)) {
        mo.disconnect();
      }
    });
    mo.observe(wrapper, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [CanvasComp, deferCanvasMount, resolvedTheme, projectId]);

  useEffect(() => {
    const wrapper = liveCanvasWrapperRef.current;
    if (!wrapper || !CanvasComp || deferCanvasMount) return;
    let rafId = 0;
    const syncSelectionAfterCommit = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (!mountedRef.current) return;
        const ids = readLiveExcalidrawSelectedElementIds(wrapper);
        const sig = [...ids].sort().join(',');
        if (sig !== lastSelectionSigRef.current) {
          lastSelectionSigRef.current = sig;
          onSelectedChangeRef.current?.(ids);
        }
      });
    };
    wrapper.addEventListener('pointerup', syncSelectionAfterCommit, { passive: true });
    wrapper.addEventListener('keyup', syncSelectionAfterCommit, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      wrapper.removeEventListener('pointerup', syncSelectionAfterCommit);
      wrapper.removeEventListener('keyup', syncSelectionAfterCommit);
    };
  }, [CanvasComp, deferCanvasMount, projectId]);

  if (CanvasComp && !deferCanvasMount) {
    return (
      <div ref={liveCanvasWrapperRef} className="h-full w-full" style={hostThemeVarsStyle}>
        <CanvasComp
          scene={scene}
          sceneRevision={sceneRevision}
          onSceneChange={onSceneChange ? handleCleanSceneChange : undefined}
          onSave={onSave ? handleCleanSave : undefined}
          onRemoteSketchApplied={onRemoteSketchApplied ? handleCleanRemoteSketchApplied : undefined}
          onReadyExporter={onReadyExporter ? handleCleanReadyExporter : undefined}
          saving={saving}
          readOnly={readOnly}
          backdropProjectId={projectId}
          backdropRevision={effectivePreviewRev}
          backdropToken={backdropToken}
          onFittedCanvasReady={handleFittedCanvasReady}
          onViewportReadyChange={handleViewportReadyChange}
          {...restProps}
        />
      </div>
    );
  }

  const liveElementCount = countSemanticSketchElementsFromArray(scene.elements);
  const elementCount =
    liveElementCount > 0 ? liveElementCount : (summaryElementCount ?? 0);
  const hasContent = elementCount > 0;

  return localizeNode(
    <div
      className="relative isolate flex h-full w-full flex-col overflow-clip rounded-[8px] border border-black/[0.08] bg-white"
      style={{ ...hostThemeVarsStyle, contain: 'layout style paint', overscrollBehavior: 'none' }}
    >
      <div
        data-hidesign-top-region="sketch-stamp-bar"
        className="z-10 flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-[#fafaf9] px-3 py-1.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 font-mono text-[11px] whitespace-nowrap text-[#8e8d87]">
            草图画布 ({elementCount})
          </span>
          {readOnly ? (
            <span className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[10.5px] whitespace-nowrap text-[#57554e]">
              只读预览
            </span>
          ) : (
            <>
              <button
                type="button"
                disabled
                className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.09] bg-white px-2 py-1 text-[11px] whitespace-nowrap text-[#3d3d3a]"
              >
                <LayoutTemplate className="h-3.5 w-3.5" /> 桌面框架
              </button>
              <button
                type="button"
                disabled
                className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.09] bg-white px-2 py-1 text-[11px] whitespace-nowrap text-[#3d3d3a]"
              >
                <Smartphone className="h-3.5 w-3.5" /> 移动框架
              </button>
              <button
                type="button"
                disabled
                className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.09] bg-white px-2 py-1 text-[11px] whitespace-nowrap text-[#3d3d3a]"
              >
                <Square className="h-3.5 w-3.5" /> 双栏布局
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {!readOnly && hasContent && (
            <button
              type="button"
              disabled
              className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.09] bg-white px-2.5 py-1 text-[11px] whitespace-nowrap text-[#666560]"
            >
              <Trash2 className="h-3 w-3" /> 清空
            </button>
          )}
          {!readOnly && onSave && (
            <button
              type="button"
              disabled
              className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-black/[0.09] bg-white px-2.5 py-1 text-[11px] font-medium whitespace-nowrap text-[#3d3d3a]"
            >
              {saving ? '保存中...' : '保存草图快照'}
            </button>
          )}
        </div>
      </div>

      <div
        ref={shellHostRef}
        className="relative flex-1 min-h-[300px] overflow-clip"
        data-hidesign-sketch-host="true"
        style={{ backgroundColor: hostBgColor, contain: 'layout style paint', overscrollBehavior: 'none' }}
      >
        <div
          aria-hidden="true"
          data-hidesign-sketch-backdrop="true"
          data-sketch-project-id={projectId}
          data-sketch-rev={effectivePreviewRev}
          data-sketch-token={backdropToken}
          className="pointer-events-none absolute inset-0"
        />
      </div>
    </div>
  );
});
SketchCanvasHost.displayName = 'SketchCanvasHost';
