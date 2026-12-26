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

export const SketchCanvasHost: React.FC<SketchCanvasHostProps> = React.memo(({
  projectId,
  previewRevision,
  deferCanvasMount = false,
  summaryElementCount,
  onSelectedElementIdsChange,
  onReadySelectionReader,
  scene,
  sceneRevision = '',
  onSave,
  saving = false,
  readOnly = false,
  ...restProps
}) => {
  const { localizeNode } = useI18n();
  const [CanvasComp, setCanvasComp] = useState<SketchCanvasComponent | null>(() =>
    clientHydrated ? cachedSketchCanvas : null
  );
  const shellHostRef = useRef<HTMLDivElement | null>(null);
  const liveCanvasWrapperRef = useRef<HTMLDivElement | null>(null);
  const lastSelectionSigRef = useRef<string>('');
  const onSelectedChangeRef = useRef(onSelectedElementIdsChange);
  onSelectedChangeRef.current = onSelectedElementIdsChange;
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
      <div ref={liveCanvasWrapperRef} className="h-full w-full">
        <CanvasComp
          scene={scene}
          sceneRevision={sceneRevision}
          onSave={onSave}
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
  const hostBgColor = resolveSketchBgColor(scene.appState);

  return localizeNode(
    <div
      className="relative isolate flex h-full w-full flex-col overflow-clip rounded-[8px] border border-black/[0.08] bg-white"
      style={{ contain: 'layout style paint', overscrollBehavior: 'none' }}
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
