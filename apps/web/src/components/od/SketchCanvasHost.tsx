'use client';

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LayoutTemplate, Smartphone, Square, Trash2 } from 'lucide-react';
import {
  countSemanticSketchElementsFromArray,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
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
  /** Workspace & project Stage 2 `stencil` wireframe resources bridged into Excalidraw's native Library drawer */
  stencilResources?: readonly WorkspaceResourceRecord[];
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

const NAMED_CSS_BG_COLORS: Record<string, [number, number, number]> = {
  transparent: [255, 255, 255],
  white: [255, 255, 255],
  black: [0, 0, 0],
  ivory: [255, 255, 240],
  snow: [255, 250, 250],
  floralwhite: [255, 250, 240],
  oldlace: [253, 245, 230],
  linen: [250, 240, 230],
  seashell: [255, 245, 238],
  ghostwhite: [248, 248, 255],
  whitesmoke: [245, 245, 245],
  beige: [245, 245, 220],
  cornsilk: [255, 248, 220],
  lemonchiffon: [255, 250, 205],
  aliceblue: [240, 248, 255],
  azure: [240, 255, 255],
  mintcream: [245, 255, 250],
  honeydew: [240, 255, 240],
  lavenderblush: [255, 240, 245],
  mistyrose: [255, 228, 225],
  papayawhip: [255, 239, 213],
  antiquewhite: [250, 235, 215],
  lightyellow: [255, 255, 224],
  lightcyan: [224, 255, 255],
};

function parseCssAlphaValue(token: string | undefined): number | null {
  if (!token) return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('%')) {
    const pct = Number(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : null;
}

function hslToRgbChannels(hDeg: number, sPct: number, lPct: number): [number, number, number] {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = Math.max(0, Math.min(1, sPct / 100));
  const l = Math.max(0, Math.min(1, lPct / 100));
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (tInput: number) => {
    let t = tInput;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [
    Math.round(hue2rgb(h + 1 / 3) * 255),
    Math.round(hue2rgb(h) * 255),
    Math.round(hue2rgb(h - 1 / 3) * 255),
  ];
}

function parseCssColorToChannels(raw: string): [number, number, number] | null {
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  if (Object.prototype.hasOwnProperty.call(NAMED_CSS_BG_COLORS, clean)) {
    return NAMED_CSS_BG_COLORS[clean];
  }
  if (clean.startsWith('#')) {
    const hex = clean.slice(1);
    if ((hex.length === 3 || hex.length === 4) && /^[0-9a-f]+$/.test(hex)) {
      if (hex.length === 4 && parseInt(hex[3] + hex[3], 16) === 0) {
        return [255, 255, 255];
      }
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
      ];
    }
    if ((hex.length === 6 || hex.length === 8) && /^[0-9a-f]+$/.test(hex)) {
      if (hex.length === 8 && parseInt(hex.slice(6, 8), 16) === 0) {
        return [255, 255, 255];
      }
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
      ];
    }
    return null;
  }
  const rgbFn = /^rgba?\(\s*([^)]+)\s*\)$/.exec(clean);
  if (rgbFn) {
    const body = rgbFn[1];
    const [channelsPart, slashAlpha] = body.split('/');
    const parts = channelsPart.includes(',')
      ? channelsPart.split(',').map((s) => s.trim())
      : channelsPart.trim().split(/\s+/);
    if (parts.length >= 3) {
      const alpha = parseCssAlphaValue(slashAlpha ?? parts[3]);
      if (alpha === 0) return [255, 255, 255];
      const parseRgbChan = (tok: string): number => {
        if (tok.endsWith('%')) {
          const pct = Number(tok.slice(0, -1));
          return Number.isFinite(pct) ? (pct / 100) * 255 : NaN;
        }
        return Number(tok);
      };
      const r = parseRgbChan(parts[0]);
      const g = parseRgbChan(parts[1]);
      const b = parseRgbChan(parts[2]);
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
  const hslFn = /^hsla?\(\s*([^)]+)\s*\)$/.exec(clean);
  if (hslFn) {
    const body = hslFn[1];
    const [channelsPart, slashAlpha] = body.split('/');
    const parts = channelsPart.includes(',')
      ? channelsPart.split(',').map((s) => s.trim())
      : channelsPart.trim().split(/\s+/);
    if (parts.length >= 3 && parts[1].endsWith('%') && parts[2].endsWith('%')) {
      const alpha = parseCssAlphaValue(slashAlpha ?? parts[3]);
      if (alpha === 0) return [255, 255, 255];
      let hRaw = parts[0];
      let hFactor = 1;
      if (hRaw.endsWith('turn')) {
        hRaw = hRaw.slice(0, -4);
        hFactor = 360;
      } else if (hRaw.endsWith('grad')) {
        hRaw = hRaw.slice(0, -4);
        hFactor = 0.9;
      } else if (hRaw.endsWith('rad')) {
        hRaw = hRaw.slice(0, -3);
        hFactor = 180 / Math.PI;
      } else if (hRaw.endsWith('deg')) {
        hRaw = hRaw.slice(0, -3);
      }
      const h = Number(hRaw) * hFactor;
      const s = Number(parts[1].slice(0, -1));
      const l = Number(parts[2].slice(0, -1));
      if (Number.isFinite(h) && Number.isFinite(s) && Number.isFinite(l)) {
        return hslToRgbChannels(h, s, l);
      }
    }
    return null;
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
  const rgb = typeof lightColor === 'string' ? parseCssColorToChannels(lightColor) : null;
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

interface ExcalidrawToggleThemeAction {
  name?: string;
  perform?: (
    elements: unknown,
    appState: Record<string, unknown>,
    value: unknown,
    app: unknown
  ) => { appState?: { theme?: string } } | null | undefined;
  [key: string]: unknown;
}

interface ExcalidrawActionManagerLike {
  actions?: Record<string, ExcalidrawToggleThemeAction | undefined>;
  executeAction?: (action: ExcalidrawToggleThemeAction | null | undefined, source?: string, value?: unknown) => void;
  __hidesignThemeActionPatched?: boolean;
}

interface ExcalidrawLibraryAdapterLike {
  updateLibrary?: (opts: {
    libraryItems: Blob | unknown[];
    merge?: boolean;
    prompt?: boolean;
    openLibraryMenu?: boolean;
    defaultStatus?: 'published' | 'unpublished';
  }) => Promise<unknown>;
}

interface ExcalidrawThemeableStateNode {
  state?: { theme?: string; selectedElementIds?: Record<string, boolean> };
  scene?: unknown;
  library?: ExcalidrawLibraryAdapterLike;
  actionManager?: ExcalidrawActionManagerLike;
  setState?: (
    updater:
      | Record<string, unknown>
      | ((prevState: Record<string, unknown>, props: unknown) => Record<string, unknown> | null),
    callback?: () => void
  ) => void;
  __hidesignPinnedTheme?: ResolvedStudioTheme;
  __hidesignThemeSetStatePatched?: boolean;
  __hidesignOnUserToggleTheme?: ((nextTheme: ResolvedStudioTheme) => void) | undefined;
  __hidesignStencilLibrarySig?: string;
}

/**
 * Bridges workspace & project `stencil` (`.excalidrawlib`) resources into a mounted Excalidraw
 * instance's native Library drawer (`stateNode.library.updateLibrary`) via React Fiber without
 * modifying `HiDesignSketchCanvas.tsx` or `excalidraw-perf-patches.cjs`.
 */
export async function syncLiveExcalidrawStencilLibrary(
  root: HTMLElement | null,
  stencils: readonly WorkspaceResourceRecord[] | undefined
): Promise<boolean> {
  if (!root || !stencils || stencils.length === 0) return false;
  const container = (root.querySelector('.excalidraw-container') ??
    root.querySelector('.excalidraw')) as (HTMLElement & Record<string, unknown>) | null;
  if (!container) return false;
  const fiberKey = Object.keys(container).find((k) => k.startsWith('__reactFiber$'));
  if (!fiberKey) return false;

  let fiber = container[fiberKey] as
    | {
        return?: unknown;
        stateNode?: ExcalidrawThemeableStateNode | null;
      }
    | null
    | undefined;

  let targetNode: ExcalidrawThemeableStateNode | null = null;
  for (let hop = 0; hop < 12 && fiber; hop += 1) {
    const sn = fiber.stateNode;
    if (sn && typeof sn === 'object' && typeof sn.library?.updateLibrary === 'function') {
      targetNode = sn;
      break;
    }
    fiber = fiber.return as typeof fiber;
  }
  if (!targetNode?.library?.updateLibrary) return false;

  const sig = stencils.map((s) => `${s.id}:${s.sha256}`).join('|');
  if (targetNode.__hidesignStencilLibrarySig === sig) return true;

  const mergedItems: Array<Record<string, unknown>> = [];
  for (const st of stencils) {
    if (st.kind !== 'stencil' || st.deprecated) continue;
    let rawJson = st.inlinePreviewText || '';
    if (!rawJson && typeof fetch === 'function') {
      try {
        const res = await fetch(`/api/resources/${encodeURIComponent(st.id)}?content=1`);
        if (res.ok) {
          const body = (await res.json()) as { textContent?: string };
          rawJson = typeof body.textContent === 'string' ? body.textContent : '';
        }
      } catch {
        // skip unreachable stencil
      }
    }
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as {
        libraryItems?: Array<Record<string, unknown>>;
        library?: unknown[];
      };
      const items = Array.isArray(parsed.libraryItems) ? parsed.libraryItems : [];
      items.forEach((item, idx) => {
        if (item && typeof item === 'object' && Array.isArray(item.elements)) {
          mergedItems.push({
            ...item,
            id: `hd-stencil-${st.id}-${idx}`,
            status: 'published',
            name:
              typeof item.name === 'string' && item.name.trim()
                ? item.name.trim()
                : `${st.name}${items.length > 1 ? ` #${idx + 1}` : ''}`,
          });
        }
      });
    } catch {
      // skip malformed stencil JSON
    }
  }

  if (mergedItems.length === 0) {
    targetNode.__hidesignStencilLibrarySig = sig;
    return false;
  }

  const libDoc = JSON.stringify({
    type: 'excalidrawlib',
    version: 2,
    source: 'https://hidesign.local',
    libraryItems: mergedItems,
  });
  const blob = new Blob([libDoc], { type: 'application/vnd.excalidrawlib+json' });
  await targetNode.library.updateLibrary({
    libraryItems: blob,
    merge: true,
    prompt: false,
    defaultStatus: 'published',
  });
  targetNode.__hidesignStencilLibrarySig = sig;
  return true;
}

/**
 * Synchronizes Studio's resolved theme (`'dark' | 'light'`) into a mounted Excalidraw
 * `.excalidraw-container` via its React Fiber `stateNode` without touching `HiDesignSketchCanvas.tsx`,
 * guards `stateNode.setState` so internal `initializeScene()` / `api.updateScene({ appState })`
 * calls (which default `theme` to `'light'` when `<Excalidraw theme={undefined}>`) never clobber dark mode,
 * and bridges Excalidraw's built-in `toggleTheme` action (`MainMenu`, `Alt+Shift+D`, `CommandPalette`)
 * back to Studio's global theme controller so user clicks inside Excalidraw stay 100% functional.
 */
export function syncLiveExcalidrawTheme(
  root: HTMLElement | null,
  theme: ResolvedStudioTheme,
  onUserToggleTheme?: (nextTheme: ResolvedStudioTheme) => void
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
      stateNode.__hidesignOnUserToggleTheme = onUserToggleTheme;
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

      const am = stateNode.actionManager;
      if (am && typeof am === 'object' && !am.__hidesignThemeActionPatched) {
        am.__hidesignThemeActionPatched = true;
        let inExecuteToggle = false;
        const commitUserThemeChoice = (nextTheme: ResolvedStudioTheme) => {
          stateNode.__hidesignPinnedTheme = nextTheme;
          container.classList?.toggle?.('theme--dark', nextTheme === 'dark');
          stateNode.__hidesignOnUserToggleTheme?.(nextTheme);
        };
        if (typeof am.executeAction === 'function') {
          const origExecute = am.executeAction.bind(am);
          am.executeAction = (action, source, value) => {
            if (action && action.name === 'toggleTheme') {
              const nextTheme: ResolvedStudioTheme =
                value === 'dark' || value === 'light'
                  ? value
                  : stateNode.state?.theme === 'dark'
                    ? 'light'
                    : 'dark';
              stateNode.__hidesignPinnedTheme = nextTheme;
              inExecuteToggle = true;
              try {
                origExecute(action, source, value);
              } finally {
                inExecuteToggle = false;
              }
              commitUserThemeChoice(nextTheme);
              return;
            }
            origExecute(action, source, value);
          };
        }
        const origToggleAction = am.actions?.toggleTheme;
        if (
          am.actions &&
          origToggleAction &&
          typeof origToggleAction.perform === 'function'
        ) {
          const origPerform = origToggleAction.perform;
          am.actions.toggleTheme = {
            ...origToggleAction,
            perform: (elements, appState, value, app) => {
              const res = origPerform(elements, appState, value, app);
              if (!inExecuteToggle) {
                const rawNext = res?.appState?.theme;
                const nextTheme: ResolvedStudioTheme =
                  rawNext === 'dark' || rawNext === 'light'
                    ? rawNext
                    : stateNode.state?.theme === 'dark'
                      ? 'light'
                      : 'dark';
                commitUserThemeChoice(nextTheme);
              }
              return res;
            },
          };
        }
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
  stencilResources,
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
  const { resolvedTheme, setThemeMode } = useStudioTheme();
  const resolvedThemeRef = useRef(resolvedTheme);
  resolvedThemeRef.current = resolvedTheme;
  const handleExcalidrawUserToggleTheme = useCallback(
    (nextTheme: ResolvedStudioTheme) => {
      setThemeMode(nextTheme);
    },
    [setThemeMode]
  );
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
  const cleanScene = useMemo(() => stripEphemeralThemeFromSketchScene(scene), [scene]);
  const hostBgColor = resolveSketchBgColor(cleanScene.appState);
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
      syncLiveExcalidrawTheme(
        liveCanvasWrapperRef.current,
        resolvedThemeRef.current,
        handleExcalidrawUserToggleTheme
      );
      if (!onReadyExporterRef.current) return;
      onReadyExporterRef.current({
        ...handle,
        getLatestScene: () => stripEphemeralThemeFromSketchScene(handle.getLatestScene()),
        applyRemoteSketchOps: (delta) => {
          let cleanDelta = delta;
          if (
            delta.appStateVisual &&
            typeof delta.appStateVisual === 'object' &&
            'theme' in delta.appStateVisual
          ) {
            const restVisual = { ...delta.appStateVisual };
            delete restVisual.theme;
            cleanDelta = { ...delta, appStateVisual: restVisual };
          }
          const updated = handle.applyRemoteSketchOps(cleanDelta);
          return updated ? stripEphemeralThemeFromSketchScene(updated) : null;
        },
      });
    },
    [handleExcalidrawUserToggleTheme]
  );

  useIsomorphicLayoutEffect(() => {
    const wrapper = liveCanvasWrapperRef.current;
    if (!wrapper || !CanvasComp || deferCanvasMount) return;
    if (syncLiveExcalidrawTheme(wrapper, resolvedTheme, handleExcalidrawUserToggleTheme)) {
      return undefined;
    }
    if (typeof MutationObserver === 'undefined') return undefined;
    const mo = new MutationObserver(() => {
      if (syncLiveExcalidrawTheme(wrapper, resolvedTheme, handleExcalidrawUserToggleTheme)) {
        mo.disconnect();
      }
    });
    mo.observe(wrapper, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [CanvasComp, deferCanvasMount, resolvedTheme, handleExcalidrawUserToggleTheme, projectId]);

  useEffect(() => {
    const wrapper = liveCanvasWrapperRef.current;
    if (!wrapper || !CanvasComp || deferCanvasMount || !stencilResources || stencilResources.length === 0) {
      return undefined;
    }
    let cancelled = false;
    const trySync = () => {
      if (cancelled) return;
      void syncLiveExcalidrawStencilLibrary(wrapper, stencilResources).catch(() => undefined);
    };
    trySync();
    const timer = window.setTimeout(trySync, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [CanvasComp, deferCanvasMount, stencilResources, projectId]);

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
          scene={cleanScene}
          sceneRevision={sceneRevision}
          onSceneChange={onSceneChange ? handleCleanSceneChange : undefined}
          onSave={onSave ? handleCleanSave : undefined}
          onRemoteSketchApplied={onRemoteSketchApplied ? handleCleanRemoteSketchApplied : undefined}
          onReadyExporter={handleCleanReadyExporter}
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
