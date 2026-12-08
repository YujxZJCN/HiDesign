'use client';

/**
 * Adapted from nexu-io/open-design apps/web/src/components/SketchEditor.tsx (Apache-2.0).
 * Wraps @excalidraw/excalidraw with HiDesign's wireframe quick-stamps, debounced cloud
 * auto-save, external Agent wireframe injection sync, and one-click PNG export into Vision → HTML.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  CaptureUpdateAction,
  Excalidraw,
  convertToExcalidrawElements,
  exportToBlob,
  getCommonBounds,
  getNonDeletedElements,
  reconcileElements,
  restoreElements,
} from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import type {
  AppState,
  BinaryFiles,
  Collaborator,
  ExcalidrawImperativeAPI,
  SocketId,
} from '@excalidraw/excalidraw/types';
import { ArrowRight, Check, LayoutTemplate, Loader2, Smartphone, Square, Trash2 } from 'lucide-react';
import { useKitLocale, type KitUiLocale } from '../i18n';
import {
  DEFAULT_SKETCH_ACTIVE_TOOL,
  emptySketchScene,
  isExcalidrawInteracting,
  sanitizeExcalidrawAppState,
  type ExcalidrawSketchScene,
} from './sketch-model';
import { readDefaultSketchToolColor } from './sketch-colors';
import {
  computeInitialFittedViewport,
  guardExcalidrawStaticCanvasBackingStore,
  snapViewportDimensionsForDpr,
  type SketchBounds,
  type SketchViewportDimensions,
  type SketchViewportState,
} from './sketch-viewport';
import { createSketchRightClickController } from './sketch-right-click';
import {
  areSelectedElementIdsEqual,
  buildSlimSketchElementPatch,
  computeExcalidrawCollaboratorSyncKey,
  computeNonSlimSketchElementSignature,
  computePeerCursorExcalidrawSignature,
  createPostGestureCollabFlushScheduler,
  expandIncomingSketchElementsAgainstLocal,
  filterActivePeerSelectedElementIds,
  getWheelGestureRemainingMs,
  handleSketchLostPointerCapture,
  haveReconciledElementsChanged,
  isSlimSketchElementPatch,
  mergePendingRemoteSketchElements,
  normalizeOutgoingSketchPointerButton,
  peerNeedsExcalidrawSync,
  projectSketchCursorToViewport,
  shouldReleasePointerGestureFromButtons,
  shouldStartSketchPointerGesture,
  SKETCH_REMOTE_SELECTION_STALE_MS,
  type PostGestureCollabFlushScheduler,
  type SketchCollabCursorStore,
  type SketchCollaboratorSyncPeer,
} from './sketch-collab-cursors';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type ExcalidrawApiWithNonce = ExcalidrawImperativeAPI & {
  getSceneNonce?: () => number;
};

/**
 * Configures local self-hosted Excalidraw font assets (`EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/'`,
 * eliminating public `https://esm.sh` `.woff2` fetches and late font-arrival document reflows) and
 * disables Excalidraw's secondary canvas-effect rAF hop (`EXCALIDRAW_THROTTLE_RENDER = false`) so
 * Static/Interactive/NewElement canvases paint within the SAME VSync commit.
 */
function ensureExcalidrawRenderThrottling(): void {
  if (typeof window === 'undefined') return;
  const win = window as unknown as {
    EXCALIDRAW_THROTTLE_RENDER?: boolean;
    EXCALIDRAW_ASSET_PATH?: string;
  };
  if (!win.EXCALIDRAW_ASSET_PATH) {
    win.EXCALIDRAW_ASSET_PATH = '/excalidraw-assets/';
  }
  if (win.EXCALIDRAW_THROTTLE_RENDER !== false) {
    win.EXCALIDRAW_THROTTLE_RENDER = false;
  }
}

interface MemoizedExcalidrawSurfaceProps {
  excalidrawAPI: (api: ExcalidrawImperativeAPI) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  initialData: () => any;
  onChange: (elements: readonly unknown[], appState: AppState, files: BinaryFiles) => void;
  isCollaborating: boolean;
  onPointerUpdate?: (payload: {
    pointer: { x: number; y: number; tool: 'pointer' | 'laser' };
    button: 'down' | 'up';
  }) => void;
  viewModeEnabled: boolean;
  langCode: 'zh-CN' | 'en';
}

const MemoizedExcalidrawSurface: React.FC<MemoizedExcalidrawSurfaceProps> = React.memo(
  ({
    excalidrawAPI,
    initialData,
    onChange,
    isCollaborating,
    onPointerUpdate,
    viewModeEnabled,
    langCode,
  }) => (
    <Excalidraw
      excalidrawAPI={excalidrawAPI}
      initialData={initialData}
      onChange={onChange}
      isCollaborating={isCollaborating}
      onPointerUpdate={onPointerUpdate}
      viewModeEnabled={viewModeEnabled}
      langCode={langCode}
      UIOptions={STATIC_UI_OPTIONS}
    />
  )
);
MemoizedExcalidrawSurface.displayName = 'MemoizedExcalidrawSurface';

export interface SketchCollaboratorInput {
  clientId: string;
  userId: string;
  userName: string;
  avatarUrl?: string;
  color: { background: string; stroke: string };
  pointer?: { x: number; y: number; tool: 'pointer' | 'laser' };
  button?: 'up' | 'down';
  selectedElementIds?: Record<string, true>;
}

export interface HiDesignSketchCanvasHandle {
  exportSketchPng: () => Promise<{ pngBase64: string; elementCount: number } | null>;
  getLatestScene: () => ExcalidrawSketchScene;
  markClean: () => void;
  flushAutoSave: () => Promise<void>;
  applyRemoteSketchOps: (delta: {
    elements: unknown[];
    appStateVisual?: Record<string, unknown>;
    replaceAll?: boolean;
    /** When true, coalesces high-frequency streaming ops into a single rAF updateScene per frame */
    batchFrame?: boolean;
  }) => ExcalidrawSketchScene | null;
}

export interface HiDesignSketchCanvasProps {
  scene: ExcalidrawSketchScene;
  /** Increment or change when external Agent/version-restore updates `scene` */
  sceneRevision?: string;
  onSceneChange?: (scene: ExcalidrawSketchScene, meta?: { isInitialSync?: boolean }) => void;
  onSave?: (
    scene: ExcalidrawSketchScene,
    opts?: { auto?: boolean; keepalive?: boolean; replaceAll?: boolean }
  ) => Promise<void> | void;
  onSendSketchToAgent?: (payload: { pngBase64: string; elementCount: number }) => Promise<void> | void;
  /** Hide inline stage-advance button when the host studio renders a unified bottom action bar */
  hideSendToAgentButton?: boolean;
  /** Exposes imperative PNG export + latest scene getter safely through next/dynamic */
  onReadyExporter?: (handle: HiDesignSketchCanvasHandle | null) => void;
  /** Optional backdrop correlation attributes rendered while Excalidraw boots behind the pre-ready veil */
  backdropProjectId?: string;
  backdropRevision?: string;
  backdropToken?: string;
  /** Called once Excalidraw has painted the initial/external fitted static canvas */
  onFittedCanvasReady?: (info: {
    canvas: HTMLCanvasElement;
    hostRect: { width: number; height: number };
    bgColor: string;
    revision: string;
  }) => void;
  /** Called whenever canvasViewportReady flips so host shells can clear any pre-paint backdrop CSS */
  onViewportReadyChange?: (ready: boolean) => void;
  saving?: boolean;
  sendingToAgent?: boolean;
  /** Enables Excalidraw viewModeEnabled and hides mutating sketch controls (for read-only viewers) */
  readOnly?: boolean;
  locale?: KitUiLocale;
  /** Real-time multi-user collaboration indicators & CRDT hooks */
  isCollaborating?: boolean;
  collaborators?: SketchCollaboratorInput[];
  /** External high-frequency cursor store so 20Hz remote cursor updates never re-render React trees */
  collabCursorStore?: SketchCollabCursorStore;
  onPointerUpdate?: (
    payload: {
      pointer: { x: number; y: number; tool: 'pointer' | 'laser' };
      button: 'down' | 'up';
      selectedElementIds?: Record<string, true>;
    } | null
  ) => void;
  onLiveElementsDelta?: (delta: { elements: unknown[]; replaceAll?: boolean }) => boolean | void;
  /** Invoked when remote CRDT ops (including deferred post-drag flushes) reconcile onto the canvas */
  onRemoteSketchApplied?: (
    scene: ExcalidrawSketchScene,
    opts?: { replaceAll?: boolean }
  ) => void;
}

function filterLiveElements(elements: readonly unknown[]): unknown[] {
  if (!Array.isArray(elements)) return [];
  return elements.filter(
    (el) => Boolean(el && typeof el === 'object' && !(el as { isDeleted?: boolean }).isDeleted)
  );
}

function countLiveElements(elements: readonly unknown[]): number {
  let count = 0;
  for (const el of filterLiveElements(elements)) {
    const rec = el as {
      type?: string;
      containerId?: string | null;
      text?: string;
      originalText?: string;
      label?: string | { text?: string };
    };
    const rawType = String(rec.type || 'rectangle').toLowerCase();
    if (rawType === 'text') {
      if (rec.containerId) continue;
      const rawTxt =
        typeof rec.originalText === 'string'
          ? rec.originalText
          : typeof rec.text === 'string'
            ? rec.text
            : typeof rec.label === 'string'
              ? rec.label
              : rec.label?.text || '';
      if (!rawTxt.trim()) continue;
    }
    count += 1;
  }
  return count;
}

/**
 * Zero-allocation 64-bit dual hash over live elements' `(id, version)`.
 * Identical across both `computeElementsSignature` and `computeLiveElementSignature` without
 * allocating per-element strings or intermediate arrays on every drag pointermove frame.
 */
function computeLiveElementSignature(elements: readonly unknown[]): string {
  if (!Array.isArray(elements) || elements.length === 0) return '';
  let liveCount = 0;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < elements.length; i += 1) {
    const raw = elements[i];
    if (!raw || typeof raw !== 'object') continue;
    const el = raw as { isDeleted?: boolean; version?: number; versionNonce?: number; id?: string };
    if (el.isDeleted) continue;
    liveCount += 1;
    const id = typeof el.id === 'string' ? el.id : '';
    for (let j = 0; j < id.length; j += 1) {
      const ch = id.charCodeAt(j);
      h1 = Math.imul(h1 ^ ch, 0x01000193);
      h2 = Math.imul(h2 ^ (ch + j), 0x85ebca6b);
    }
    const ver = typeof el.version === 'number' ? el.version | 0 : 0;
    const nonce = typeof el.versionNonce === 'number' ? el.versionNonce | 0 : 0;
    h1 = Math.imul(h1 ^ ver, 0x01000193);
    h2 = Math.imul(h2 ^ (ver + liveCount), 0xc2b2ae35);
    h1 = Math.imul(h1 ^ nonce, 0x01000193);
    h2 = Math.imul(h2 ^ (nonce ^ liveCount), 0xc2b2ae35);
    // Separator mix so boundaries between adjacent elements cannot collide
    h1 = Math.imul(h1 ^ 0x7c, 0x01000193);
    h2 = Math.imul(h2 ^ 0x7c, 0x85ebca6b);
  }
  if (liveCount === 0) return '';
  return `${liveCount}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function computeElementsSignature(elements: readonly unknown[]): string {
  return computeLiveElementSignature(elements);
}

const STATIC_UI_OPTIONS = {
  canvasActions: {
    loadScene: false,
    saveToActiveFile: false,
    export: { saveFileToDisk: true },
  },
} as const;

function isHydratedExcalidrawElement(el: Record<string, unknown>): boolean {
  if (typeof el.id !== 'string' || !el.id) return false;
  if (typeof el.versionNonce !== 'number') return false;
  if ((el.type === 'arrow' || el.type === 'line') && !Array.isArray(el.points)) {
    return false;
  }
  return true;
}

function hasRawSkeletonElements(rawElements: readonly unknown[]): boolean {
  if (!Array.isArray(rawElements) || rawElements.length === 0) return false;
  return rawElements.some((el) => {
    if (!el || typeof el !== 'object') return false;
    const rec = el as Record<string, unknown>;
    if (typeof rec.type !== 'string' || rec.isDeleted) return false;
    return !isHydratedExcalidrawElement(rec);
  });
}

function extractCanvasVisualAppState(
  raw: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') {
    return { viewBackgroundColor: '#ffffff', gridModeEnabled: false };
  }
  const out: Record<string, unknown> = {
    viewBackgroundColor:
      typeof raw.viewBackgroundColor === 'string' && raw.viewBackgroundColor.trim()
        ? raw.viewBackgroundColor.trim()
        : '#ffffff',
    gridModeEnabled: typeof raw.gridModeEnabled === 'boolean' ? raw.gridModeEnabled : false,
  };
  if (typeof raw.gridSize === 'number' && Number.isFinite(raw.gridSize) && raw.gridSize > 0) {
    out.gridSize = raw.gridSize;
  }
  if (typeof raw.gridStep === 'number' && Number.isFinite(raw.gridStep) && raw.gridStep > 0) {
    out.gridStep = raw.gridStep;
  }
  if (typeof raw.currentItemRoughness === 'number' && Number.isFinite(raw.currentItemRoughness)) {
    out.currentItemRoughness = raw.currentItemRoughness;
  }
  if (typeof raw.currentItemStrokeWidth === 'number' && Number.isFinite(raw.currentItemStrokeWidth)) {
    out.currentItemStrokeWidth = raw.currentItemStrokeWidth;
  }
  if (
    raw.currentItemFillStyle === 'solid' ||
    raw.currentItemFillStyle === 'hachure' ||
    raw.currentItemFillStyle === 'cross-hatch' ||
    raw.currentItemFillStyle === 'zigzag'
  ) {
    out.currentItemFillStyle = raw.currentItemFillStyle;
  }
  if (typeof raw.currentItemFontFamily === 'number' && Number.isFinite(raw.currentItemFontFamily)) {
    out.currentItemFontFamily = raw.currentItemFontFamily;
  }
  return out;
}

function computeVisualAppStateSignature(
  raw: Record<string, unknown> | null | undefined
): string {
  const visual = extractCanvasVisualAppState(raw);
  return `${String(visual.viewBackgroundColor)}|${visual.gridModeEnabled ? '1' : '0'}|${String(visual.gridSize ?? '')}|${String(visual.gridStep ?? '')}`;
}

function retainLivePlusRecentTombstones(elements: readonly unknown[]): unknown[] {
  if (!Array.isArray(elements)) return [];
  const live: unknown[] = [];
  const tombstones: Array<{ el: unknown; updated: number }> = [];
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    const rec = el as { isDeleted?: boolean; updated?: number };
    if (rec.isDeleted) {
      tombstones.push({ el, updated: typeof rec.updated === 'number' ? rec.updated : 0 });
    } else {
      live.push(el);
    }
  }
  if (tombstones.length === 0) return live;
  tombstones.sort((a, b) => b.updated - a.updated);
  return [...live, ...tombstones.slice(0, 160).map((t) => t.el)];
}

interface CollabElementVersionEntry {
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  x: number;
  y: number;
  nonSlimSig: string;
}

function computeChangedElementsForCollab(
  prevMap: Map<string, CollabElementVersionEntry>,
  currentElements: readonly unknown[]
): Array<{ element: Record<string, unknown>; wasKnown: boolean; canUseSlim: boolean }> {
  const changed: Array<{
    element: Record<string, unknown>;
    wasKnown: boolean;
    canUseSlim: boolean;
  }> = [];
  for (let i = 0; i < currentElements.length; i += 1) {
    const raw = currentElements[i];
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown> & {
      id?: string;
      version?: number;
      versionNonce?: number;
      isDeleted?: boolean;
      x?: number;
      y?: number;
    };
    if (typeof rec.id !== 'string' || !rec.id) continue;
    const version = typeof rec.version === 'number' ? rec.version : 0;
    const versionNonce = typeof rec.versionNonce === 'number' ? rec.versionNonce : 0;
    const isDeleted = Boolean(rec.isDeleted);
    const x = typeof rec.x === 'number' ? rec.x : 0;
    const y = typeof rec.y === 'number' ? rec.y : 0;
    const prev = prevMap.get(rec.id);
    if (!prev) {
      changed.push({ element: rec, wasKnown: false, canUseSlim: false });
      prevMap.set(rec.id, {
        version,
        versionNonce,
        isDeleted,
        x,
        y,
        nonSlimSig: computeNonSlimSketchElementSignature(rec),
      });
    } else if (
      prev.version !== version ||
      prev.versionNonce !== versionNonce ||
      prev.isDeleted !== isDeleted ||
      prev.x !== x ||
      prev.y !== y
    ) {
      const nextNonSlimSig = computeNonSlimSketchElementSignature(rec);
      const canUseSlim = prev.nonSlimSig === nextNonSlimSig;
      changed.push({ element: rec, wasKnown: true, canUseSlim });
      prev.version = version;
      prev.versionNonce = versionNonce;
      prev.isDeleted = isDeleted;
      prev.x = x;
      prev.y = y;
      prev.nonSlimSig = nextNonSlimSig;
    }
  }
  return changed;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

interface RemoteCursorDomNode {
  root: HTMLDivElement;
  ring: HTMLSpanElement;
  arrowPath: SVGPathElement;
  badge: HTMLSpanElement;
  userName: string;
  strokeColor: string;
  bgColor: string;
  buttonDown: boolean;
  outOfBounds: boolean;
  sceneX: number;
  sceneY: number;
  lastTransform: string;
}

function formatCursorTranslate3d(x: number, y: number): string {
  // Snap to 0.5px (1 physical pixel on 2x Retina Safari) to eliminate subpixel jitter & resampling
  const sx = Math.round(x * 2) / 2;
  const sy = Math.round(y * 2) / 2;
  return `translate3d(${sx}px, ${sy}px, 0)`;
}

function createRemoteCursorDomNode(
  clientId: string,
  userName: string,
  strokeColor: string,
  bgColor: string
): RemoteCursorDomNode {
  const root = document.createElement('div');
  root.setAttribute('data-hidesign-sketch-cursor', clientId);
  root.style.position = 'absolute';
  root.style.left = '0';
  root.style.top = '0';
  root.style.pointerEvents = 'none';
  root.style.willChange = 'transform';
  root.style.transform = 'translate3d(-9999px, -9999px, 0)';
  root.style.opacity = '1';

  const ring = document.createElement('span');
  ring.style.position = 'absolute';
  ring.style.left = '-11px';
  ring.style.top = '-11px';
  ring.style.width = '22px';
  ring.style.height = '22px';
  ring.style.borderRadius = '9999px';
  ring.style.border = `1.5px solid ${strokeColor}`;
  ring.style.boxShadow = '0 0 0 2px rgba(255,255,255,0.65)';
  ring.style.display = 'none';
  root.appendChild(ring);

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '18');
  svg.setAttribute('viewBox', '0 0 15 18');
  svg.setAttribute('fill', 'none');
  svg.style.display = 'block';
  svg.style.overflow = 'visible';

  const arrowPath = document.createElementNS(SVG_NS, 'path');
  arrowPath.setAttribute('d', 'M1 1L1 15L5 10.2L12 9.2L1 1Z');
  arrowPath.setAttribute('fill', strokeColor);
  arrowPath.setAttribute('stroke', '#ffffff');
  arrowPath.setAttribute('stroke-width', '2');
  arrowPath.setAttribute('stroke-linejoin', 'round');
  arrowPath.setAttribute('paint-order', 'stroke');
  svg.appendChild(arrowPath);
  root.appendChild(svg);

  const badge = document.createElement('span');
  badge.textContent = userName;
  badge.style.position = 'absolute';
  badge.style.left = '7px';
  badge.style.top = '15px';
  badge.style.padding = '2px 6px';
  badge.style.borderRadius = '7px';
  badge.style.fontSize = '11px';
  badge.style.fontWeight = '600';
  badge.style.lineHeight = '1.2';
  badge.style.whiteSpace = 'nowrap';
  badge.style.backgroundColor = bgColor;
  badge.style.color = '#1e1e1e';
  badge.style.border = '1px solid #ffffff';
  badge.style.boxShadow = '0 1px 2px rgba(0,0,0,0.12)';
  badge.style.display = userName ? 'inline-block' : 'none';
  root.appendChild(badge);

  return {
    root,
    ring,
    arrowPath,
    badge,
    userName,
    strokeColor,
    bgColor,
    buttonDown: false,
    outOfBounds: false,
    sceneX: 0,
    sceneY: 0,
    lastTransform: '',
  };
}

function buildElementVersionMap(
  elements: readonly unknown[]
): Map<string, CollabElementVersionEntry> {
  const map = new Map<string, CollabElementVersionEntry>();
  for (const raw of elements) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown> & {
      id?: string;
      version?: number;
      versionNonce?: number;
      isDeleted?: boolean;
      x?: number;
      y?: number;
    };
    if (typeof rec.id !== 'string' || !rec.id) continue;
    map.set(rec.id, {
      version: typeof rec.version === 'number' ? rec.version : 0,
      versionNonce: typeof rec.versionNonce === 'number' ? rec.versionNonce : 0,
      isDeleted: Boolean(rec.isDeleted),
      x: typeof rec.x === 'number' ? rec.x : 0,
      y: typeof rec.y === 'number' ? rec.y : 0,
      nonSlimSig: computeNonSlimSketchElementSignature(rec),
    });
  }
  return map;
}

/**
 * Safely converts simplified Excalidraw element skeletons (e.g., authored by the cloud Agent
 * without `versionNonce` or linear `points`) into fully hydrated Excalidraw elements so
 * Excalidraw NEVER throws `Cannot read properties of undefined (reading 'length')` on boot.
 * Preserves already-hydrated elements intact and reconciles fractional indices via
 * `restoreElements` so incremental `mode="append"` never collides on indices or triggers
 * spurious version bumps inside `api.updateScene`.
 */
function hydrateSketchElements(
  rawElements: unknown[],
  appState?: Record<string, unknown> | null
): unknown[] {
  if (!Array.isArray(rawElements) || rawElements.length === 0) return [];
  const validRaw = rawElements.filter(
    (el): el is Record<string, unknown> =>
      Boolean(el && typeof el === 'object' && typeof (el as Record<string, unknown>).type === 'string')
  );
  if (validRaw.length === 0) return [];

  if (!hasRawSkeletonElements(validRaw)) return validRaw;

  const defaultFontFamily =
    typeof appState?.currentItemFontFamily === 'number' && Number.isFinite(appState.currentItemFontFamily)
      ? appState.currentItemFontFamily
      : undefined;

  const alreadyHydrated: Record<string, unknown>[] = [];
  const rawSkeletons: Record<string, unknown>[] = [];
  const seenIds = new Set<string>();
  for (const el of validRaw) {
    if (isHydratedExcalidrawElement(el)) {
      alreadyHydrated.push(el);
      if (typeof el.id === 'string' && el.id) {
        seenIds.add(el.id);
      }
    } else {
      rawSkeletons.push(el);
    }
  }

  const sanitizedSkeletons = rawSkeletons.map((el) => {
    const copy: Record<string, unknown> = { ...el };
    if (typeof copy.id === 'string' && copy.id.trim()) {
      const trimmedId = copy.id.trim();
      if (seenIds.has(trimmedId)) {
        delete copy.id;
      } else {
        copy.id = trimmedId;
        seenIds.add(trimmedId);
      }
    } else {
      delete copy.id;
    }
    if ((copy.type === 'arrow' || copy.type === 'line') && !Array.isArray(copy.points)) {
      const dx = typeof copy.width === 'number' && Number.isFinite(copy.width) ? copy.width : 80;
      const dy = typeof copy.height === 'number' && Number.isFinite(copy.height) ? copy.height : 0;
      copy.width = Math.abs(dx);
      copy.height = Math.abs(dy);
      copy.points = [
        [0, 0],
        [dx, dy],
      ];
    }
    if (typeof copy.label === 'string') {
      copy.label = { text: copy.label };
    }
    if (copy.label && typeof copy.label === 'object') {
      const labelObj: Record<string, unknown> = { ...(copy.label as Record<string, unknown>) };
      if (defaultFontFamily !== undefined && labelObj.fontFamily === undefined) {
        labelObj.fontFamily = defaultFontFamily;
      }
      if (typeof labelObj.id === 'string' && labelObj.id.trim()) {
        const trimmedLabelId = labelObj.id.trim();
        if (seenIds.has(trimmedLabelId)) {
          delete labelObj.id;
        } else {
          labelObj.id = trimmedLabelId;
          seenIds.add(trimmedLabelId);
        }
      } else if (typeof copy.id === 'string' && copy.id) {
        const deterministicLabelId = `${copy.id}__label`;
        if (!seenIds.has(deterministicLabelId)) {
          labelObj.id = deterministicLabelId;
          seenIds.add(deterministicLabelId);
        } else {
          delete labelObj.id;
        }
      }
      copy.label = labelObj;
    } else if (defaultFontFamily !== undefined && copy.type === 'text' && copy.fontFamily === undefined) {
      copy.fontFamily = defaultFontFamily;
    }
    return copy;
  });

  let converted: unknown[] = [];
  try {
    // Preserve explicit skeleton IDs (`regenerateIds: false`) so CRDT merges & multi-tab hydration
    // upgrade raw AI skeletons in-place instead of duplicating elements under random nanoids!
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    converted = convertToExcalidrawElements(sanitizedSkeletons as any, {
      regenerateIds: false,
    }) as unknown[];
  } catch {
    // Last-resort fallback: filter out linear arrows/lines that failed conversion
    try {
      const safeShapes = sanitizedSkeletons.filter(
        (el) => el.type !== 'arrow' && el.type !== 'line'
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      converted = convertToExcalidrawElements(safeShapes as any, {
        regenerateIds: false,
      }) as unknown[];
    } catch {
      converted = [];
    }
  }

  const combined = [...alreadyHydrated, ...converted];
  if (alreadyHydrated.length > 0 && converted.length > 0) {
    try {
      // Reconcile duplicate fractional indices ("a0", "a1", ...) between pre-existing hydrated
      // elements and freshly converted skeletons BEFORE updateScene / initialData.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return restoreElements(combined as any, null) as unknown[];
    } catch {
      return combined;
    }
  }
  return combined;
}

function computeExcalidrawElementBounds(elements: readonly unknown[]): SketchBounds | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const live = getNonDeletedElements(elements as any);
    if (!live.length) return null;
    const bounds = getCommonBounds(live);
    if (
      Array.isArray(bounds) &&
      bounds.length === 4 &&
      bounds.every((n) => typeof n === 'number' && Number.isFinite(n))
    ) {
      return [bounds[0], bounds[1], bounds[2], bounds[3]];
    }
  } catch {
    // Fall back to pure geometric bounds estimator in sketch-viewport.ts
  }
  return null;
}

export const HiDesignSketchCanvas: React.FC<HiDesignSketchCanvasProps> = React.memo(({
  scene,
  sceneRevision,
  onSceneChange,
  onSave,
  onSendSketchToAgent,
  hideSendToAgentButton = false,
  onReadyExporter,
  backdropProjectId,
  backdropRevision,
  backdropToken,
  onFittedCanvasReady,
  onViewportReadyChange,
  saving = false,
  sendingToAgent = false,
  readOnly = false,
  locale: localeProp,
  isCollaborating = false,
  collaborators,
  collabCursorStore,
  onPointerUpdate,
  onLiveElementsDelta,
  onRemoteSketchApplied,
}) => {
  ensureExcalidrawRenderThrottling();
  const { isEn, tx } = useKitLocale(localeProp);
  const isEnRef = useRef(isEn);
  isEnRef.current = isEn;
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const sketchRootRef = useRef<HTMLDivElement | null>(null);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const snappedCanvasWrapperRef = useRef<HTMLDivElement | null>(null);
  const remoteCursorsLayerRef = useRef<HTMLDivElement | null>(null);
  const remoteCursorNodesRef = useRef<Map<string, RemoteCursorDomNode>>(new Map());
  const remoteCursorRafRef = useRef<number>(0);
  const lastScrollViewportRef = useRef<{ scrollX: number; scrollY: number; zoom: number } | null>(
    null
  );
  const apiScrollUnsubRef = useRef<(() => void) | null>(null);
  const lastSnappedSizeRef = useRef<SketchViewportDimensions | null>(null);
  const rightClickController = useMemo(() => createSketchRightClickController(), []);
  const lastExternalRevRef = useRef<string | undefined>(sceneRevision);
  const resolvedInitialRevRef = useRef<string | undefined>(undefined);
  const isSceneReadyRef = useRef(false);
  const needsViewportFitRef = useRef(false);
  const initialFittedViewportRef = useRef<SketchViewportState | null>(null);
  const hasLiveFittedElementsRef = useRef(false);
  const userEditedSinceFitRef = useRef(false);
  const pendingExternalSceneRef = useRef<{ scene: ExcalidrawSketchScene; rev: string } | null>(null);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sceneSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const pendingRawSceneRef = useRef<{
    elements: readonly unknown[];
    rawAppState: Record<string, unknown>;
    files: Record<string, unknown>;
    appliedDeferredFit: SketchViewportState | null;
  } | null>(null);
  const dirtyRef = useRef(false);
  const isInteractingRef = useRef(false);
  const pointerDownActiveRef = useRef(false);
  const safariPinchActiveRef = useRef(false);
  const lastWheelAtRef = useRef(0);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const hasRemoteCollaborators = Boolean(
    isCollaborating || (collaborators && collaborators.length > 0)
  );
  const hasRemoteCollaboratorsRef = useRef(hasRemoteCollaborators);
  hasRemoteCollaboratorsRef.current = hasRemoteCollaborators;
  const prevHasRemoteCollaboratorsRef = useRef(false);
  const collaboratorsRef = useRef<SketchCollaboratorInput[] | undefined>(collaborators);
  collaboratorsRef.current = collaborators;
  const collabCursorStoreRef = useRef<SketchCollabCursorStore | undefined>(collabCursorStore);
  collabCursorStoreRef.current = collabCursorStore;
  const prevHadExcalidrawCollaboratorsRef = useRef(false);
  const excalidrawSyncedPeerIdsRef = useRef<Set<string>>(new Set());
  const lastObservedCursorPeerSigRef = useRef<Map<string, string>>(new Map());
  const cursorPeersDirtyRef = useRef(true);
  const lastExcalidrawCollabSyncKeyRef = useRef<string>('');
  const pendingExcalidrawCollabSyncRef = useRef(false);
  const onSceneChangeRef = useRef(onSceneChange);
  const onSaveRef = useRef(onSave);
  const onFittedCanvasReadyRef = useRef(onFittedCanvasReady);
  const onViewportReadyChangeRef = useRef(onViewportReadyChange);
  const onPointerUpdateRef = useRef(onPointerUpdate);
  const onLiveElementsDeltaRef = useRef(onLiveElementsDelta);
  const onRemoteSketchAppliedRef = useRef(onRemoteSketchApplied);
  onSceneChangeRef.current = onSceneChange;
  onSaveRef.current = onSave;
  onFittedCanvasReadyRef.current = onFittedCanvasReady;
  onViewportReadyChangeRef.current = onViewportReadyChange;
  onPointerUpdateRef.current = onPointerUpdate;
  onLiveElementsDeltaRef.current = onLiveElementsDelta;
  onRemoteSketchAppliedRef.current = onRemoteSketchApplied;
  const lastCollabVersionMapRef = useRef(buildElementVersionMap(scene.elements || []));
  const collabBroadcastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const collabBroadcastRetryCountRef = useRef(0);
  const lastCollabBatchSizeRef = useRef(0);
  const pendingCollabElementsRef = useRef<Map<string, unknown>>(new Map());
  const pendingCollabScanElementsRef = useRef<readonly unknown[] | null>(null);
  const pendingCollabScanGesturingRef = useRef<boolean>(false);
  const slimmedCollabElementIdsRef = useRef<Set<string>>(new Set());
  const staleSelectionExpiryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastElementsArrayRef = useRef<readonly unknown[] | null>(null);
  const lastSceneNonceRef = useRef<number | null>(null);
  const lastWindowCheckedEventRef = useRef<Event | null>(null);
  const pendingRemoteElementsRef = useRef<Map<string, Record<string, unknown>>>(new Map());
  const pendingRemoteAppStateVisualRef = useRef<Record<string, unknown> | undefined>(undefined);
  const remoteOpsFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remoteOpsRafRef = useRef<number | null>(null);
  const remoteHostSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRemoteHostSyncRef = useRef(false);
  const postGestureFlushActionsRef = useRef<{
    flushCollabDeltaBroadcast: (opts?: { fullReconcile?: boolean }) => void;
    flushPendingRemoteOps: () => void;
    syncExcalidrawCollaborators: () => void;
  }>({
    flushCollabDeltaBroadcast: () => {},
    flushPendingRemoteOps: () => {},
    syncExcalidrawCollaborators: () => {},
  });
  const postGestureFlushSchedulerRef = useRef<PostGestureCollabFlushScheduler | null>(null);
  const lastOutgoingPointerSentAtRef = useRef(0);
  const lastOutgoingPointerCoordsRef = useRef<{ x: number; y: number; tool: 'pointer' | 'laser' } | null>(
    null
  );
  const lastOutgoingButtonRef = useRef<'up' | 'down' | null>(null);
  const lastSentSelectedIdsRef = useRef<Record<string, true> | null>(null);
  const lastSentCursorActiveRef = useRef(false);
  const pendingOutgoingPointerRef = useRef<{
    pointer: { x: number; y: number; tool: 'pointer' | 'laser' };
    button: 'down' | 'up';
  } | null>(null);
  const outgoingPointerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRemoteCursorPaintRef = useRef<(markPeersDirty?: boolean) => void>(() => {});
  const applyingRemoteOpsRef = useRef(false);

  // Hydrate initial elements once per mounted canvas instance so Agent skeletons boot cleanly
  const initialMountState = useMemo(() => {
    const raw = Array.isArray(scene.elements) ? scene.elements : [];
    const wasRawSkeleton = hasRawSkeletonElements(raw);
    const hydrated = hydrateSketchElements(raw, scene.appState);
    return {
      wasRawSkeleton,
      hydrated,
      initialSig: wasRawSkeleton ? '' : computeElementsSignature(hydrated),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const initialHydratedElements = initialMountState.hydrated;
  const latestSceneRef = useRef<ExcalidrawSketchScene>({
    ...scene,
    elements: initialHydratedElements,
  });
  const lastSignatureRef = useRef<string>(initialMountState.initialSig);
  const lastVisualAppStateSigRef = useRef<string>(computeVisualAppStateSignature(scene.appState));
  // True ONLY when an unhydrated AI skeleton needs its one-time initial hydration sync back to host state.
  // Empty canvases start with false so the user's VERY FIRST stroke always triggers auto-save!
  const pendingInitialHydrationRef = useRef<boolean>(initialMountState.wasRawSkeleton);
  const allowInitialHydrationRecaptureRef = useRef<boolean>(initialMountState.wasRawSkeleton);

  const [elementCount, setElementCount] = useState<number>(() =>
    countLiveElements(initialHydratedElements)
  );
  const [canvasViewportReady, setCanvasViewportReady] = useState(false);
  const canvasViewportReadyRef = useRef(false);
  canvasViewportReadyRef.current = canvasViewportReady;
  const [fittedCaptureEpoch, setFittedCaptureEpoch] = useState(0);
  const [autoSaveState, setAutoSaveState] = useState<'idle' | 'dirty' | 'saving' | 'saved'>('idle');
  const [exportingPng, setExportingPng] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const applySnappedCanvasDimensions = useCallback(
    (rawWidth: number, rawHeight: number): SketchViewportDimensions | null => {
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const snapped = snapViewportDimensionsForDpr(rawWidth, rawHeight, dpr);
      const wrapper = snappedCanvasWrapperRef.current;
      if (!snapped || !wrapper) return snapped;
      const prev = lastSnappedSizeRef.current;
      if (!prev || prev.width !== snapped.width || prev.height !== snapped.height) {
        lastSnappedSizeRef.current = snapped;
        wrapper.style.width = `${snapped.width}px`;
        wrapper.style.height = `${snapped.height}px`;
        if (remoteCursorNodesRef.current.size > 0 || cursorPeersDirtyRef.current) {
          scheduleRemoteCursorPaintRef.current(false);
        }
      }
      return snapped;
    },
    []
  );

  // Snap inner Excalidraw host to exact DPR-aligned integer CSS pixels BEFORE Excalidraw's
  // initial `updateDOMRect` runs so StaticCanvas never sees a fractional `height * dpr` mismatch.
  useIsomorphicLayoutEffect(() => {
    const host = canvasHostRef.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      applySnappedCanvasDimensions(rect.width, rect.height);
    }
  }, [applySnappedCanvasDimensions]);

  const measureCanvasViewport = useCallback((): SketchViewportDimensions | null => {
    const host = canvasHostRef.current;
    const container =
      (host?.querySelector('.excalidraw-container') as HTMLElement | null) ??
      (host?.querySelector('.excalidraw') as HTMLElement | null) ??
      snappedCanvasWrapperRef.current ??
      host;
    if (container) {
      const rect = container.getBoundingClientRect();
      if (
        Number.isFinite(rect.width) &&
        Number.isFinite(rect.height) &&
        rect.width > 0 &&
        rect.height > 0
      ) {
        return { width: rect.width, height: rect.height };
      }
      // Host exists in DOM but is currently hidden (e.g. display: none on mobile chat tab)
      return null;
    }
    const apiState = apiRef.current?.getAppState();
    if (
      apiState &&
      Number.isFinite(apiState.width) &&
      Number.isFinite(apiState.height) &&
      apiState.width > 0 &&
      apiState.height > 0
    ) {
      return { width: apiState.width, height: apiState.height };
    }
    return null;
  }, []);

  const fitVisibleCanvasIfNeeded = useCallback(
    (explicitViewport?: SketchViewportDimensions | null): SketchViewportState | null => {
      if (!needsViewportFitRef.current) return null;
      const api = apiRef.current;
      if (!api) return null;
      const appState = api.getAppState();
      if (appState?.isLoading) return null;
      // Prefer measuring `.excalidraw-container` directly for exact parity with Excalidraw's
      // `updateDOMRect`, falling back to the ResizeObserver `explicitViewport`.
      const measured = measureCanvasViewport();
      const viewport =
        measured ??
        (explicitViewport &&
        Number.isFinite(explicitViewport.width) &&
        Number.isFinite(explicitViewport.height) &&
        explicitViewport.width > 0 &&
        explicitViewport.height > 0
          ? explicitViewport
          : null);
      if (!viewport) return null;
      needsViewportFitRef.current = false;
      const liveElements = api.getSceneElements().filter((el) => !el.isDeleted);
      if (liveElements.length === 0) {
        initialFittedViewportRef.current = null;
        hasLiveFittedElementsRef.current = false;
        userEditedSinceFitRef.current = false;
        setCanvasViewportReady(true);
        return null;
      }
      const fitted = computeInitialFittedViewport(liveElements, viewport, {
        getBounds: computeExcalidrawElementBounds,
      });
      if (!fitted) {
        initialFittedViewportRef.current = null;
        hasLiveFittedElementsRef.current = true;
        setCanvasViewportReady(true);
        return null;
      }
      initialFittedViewportRef.current = fitted;
      hasLiveFittedElementsRef.current = true;
      userEditedSinceFitRef.current = false;
      api.updateScene({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        appState: fitted as any,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      latestSceneRef.current = {
        ...latestSceneRef.current,
        appState: sanitizeExcalidrawAppState({
          ...(latestSceneRef.current.appState || {}),
          ...fitted,
        }),
      };
      setFittedCaptureEpoch((n) => n + 1);
      return fitted;
    },
    [measureCanvasViewport]
  );

  // Keep inner Excalidraw host DPR-snapped on resize / DPR change, and fit once on first reveal if mounted hidden.
  useEffect(() => {
    const host = canvasHostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    let pendingW = 0;
    let pendingH = 0;
    const flushSnap = () => {
      rafId = 0;
      if (pendingW > 0 && pendingH > 0) {
        const snapped = applySnappedCanvasDimensions(pendingW, pendingH);
        if (needsViewportFitRef.current) {
          fitVisibleCanvasIfNeeded(snapped ?? { width: pendingW, height: pendingH });
        }
      }
    };
    const ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const width = entry?.contentRect?.width ?? 0;
      const height = entry?.contentRect?.height ?? 0;
      if (width <= 0 || height <= 0) return;
      pendingW = width;
      pendingH = height;
      // Reveal from hidden 0x0 or first snap runs synchronously; ongoing split-pane drags coalesce in rAF
      if (!lastSnappedSizeRef.current || needsViewportFitRef.current) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        flushSnap();
      } else if (!rafId) {
        rafId = requestAnimationFrame(flushSnap);
      }
    });
    ro.observe(host);

    const onWindowResize = () => {
      const rect = host.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        pendingW = rect.width;
        pendingH = rect.height;
        if (!rafId) rafId = requestAnimationFrame(flushSnap);
      }
    };
    window.addEventListener('resize', onWindowResize);

    // Re-snap if browser moves across monitors with different devicePixelRatio or user zooms browser
    let dprMql: MediaQueryList | null = null;
    const bindDprWatcher = () => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
      if (dprMql) {
        dprMql.removeEventListener?.('change', onDprChange);
      }
      dprMql = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      dprMql.addEventListener?.('change', onDprChange);
    };
    const onDprChange = () => {
      onWindowResize();
      bindDprWatcher();
    };
    bindDprWatcher();

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('resize', onWindowResize);
      dprMql?.removeEventListener?.('change', onDprChange);
    };
  }, [applySnappedCanvasDimensions, fitVisibleCanvasIfNeeded]);

  // Guard Excalidraw's StaticCanvas and InteractiveCanvas against per-frame backing-store reallocation
  // at fractional browser zoom levels (e.g. 67%/80%/90%/110%/133%) in Chromium and Safari.
  useEffect(() => {
    const wrapper = snappedCanvasWrapperRef.current;
    if (!wrapper) return;
    const cleanups: Array<() => void> = [];
    const scanAndGuard = (root: ParentNode) => {
      const canvases = root.querySelectorAll('canvas.excalidraw__canvas');
      for (let i = 0; i < canvases.length; i += 1) {
        const canvas = canvases[i] as HTMLCanvasElement;
        cleanups.push(guardExcalidrawStaticCanvasBackingStore(canvas));
      }
    };
    scanAndGuard(wrapper);
    if (typeof MutationObserver === 'undefined') {
      return () => {
        for (const fn of cleanups) fn();
      };
    }
    const mo = new MutationObserver((mutations) => {
      for (let i = 0; i < mutations.length; i += 1) {
        const added = mutations[i].addedNodes;
        for (let j = 0; j < added.length; j += 1) {
          const node = added[j];
          if (!(node instanceof Element)) continue;
          if (
            node.tagName === 'CANVAS' &&
            node.classList.contains('excalidraw__canvas')
          ) {
            cleanups.push(guardExcalidrawStaticCanvasBackingStore(node as HTMLCanvasElement));
          } else if (node.firstElementChild) {
            scanAndGuard(node);
          }
        }
      }
    });
    mo.observe(wrapper, { childList: true, subtree: true });
    return () => {
      mo.disconnect();
      for (const fn of cleanups) fn();
    };
  }, []);

  // Function-form initialData runs inside Excalidraw's initializeScene AFTER updateDOMRect measures
  // the real container size and BEFORE the first canvas paint, eliminating the zoom=1 / stale-zoom flash.
  const resolveInitialData = useCallback(() => {
    const queuedExternal = pendingExternalSceneRef.current;
    let activeScene = scene;
    let activeElements = initialHydratedElements;
    let resolvedRev = sceneRevision;

    if (queuedExternal) {
      const rawQueued = Array.isArray(queuedExternal.scene.elements)
        ? queuedExternal.scene.elements
        : [];
      const wasQueuedRaw = hasRawSkeletonElements(rawQueued);
      activeElements = hydrateSketchElements(rawQueued, queuedExternal.scene.appState);
      activeScene = queuedExternal.scene;
      resolvedRev = queuedExternal.rev;
      pendingInitialHydrationRef.current = wasQueuedRaw;
      allowInitialHydrationRecaptureRef.current = wasQueuedRaw;
      lastSignatureRef.current = wasQueuedRaw ? '' : computeElementsSignature(activeElements);
      lastVisualAppStateSigRef.current = computeVisualAppStateSignature(
        queuedExternal.scene.appState
      );
      setElementCount(countLiveElements(activeElements));
    }

    resolvedInitialRevRef.current = resolvedRev;

    const liveElements = filterLiveElements(activeElements);
    const hasLiveElements = liveElements.length > 0;
    const savedAppState = (activeScene.appState || {}) as Record<string, unknown>;
    const visualOverrides = extractCanvasVisualAppState(savedAppState);
    const viewport = measureCanvasViewport();
    const fittedViewport =
      hasLiveElements && viewport
        ? computeInitialFittedViewport(liveElements, viewport, {
            getBounds: computeExcalidrawElementBounds,
          })
        : null;

    // Defer fitting ONLY when the container is actually hidden (0x0) and ResizeObserver can observe reveal.
    const deferViewportFit =
      hasLiveElements && !viewport && typeof ResizeObserver !== 'undefined';
    needsViewportFitRef.current = deferViewportFit;
    initialFittedViewportRef.current = fittedViewport;
    hasLiveFittedElementsRef.current = hasLiveElements;
    userEditedSinceFitRef.current = false;

    const nextAppState: Record<string, unknown> = {
      ...savedAppState,
      activeTool: { ...DEFAULT_SKETCH_ACTIVE_TOOL },
      currentItemStrokeColor: readDefaultSketchToolColor(),
      gridSize:
        typeof savedAppState.gridSize === 'number' && Number.isFinite(savedAppState.gridSize)
          ? savedAppState.gridSize
          : 20,
      ...visualOverrides,
      ...(fittedViewport ?? {}),
    };

    if (deferViewportFit) {
      delete nextAppState.zoom;
      delete nextAppState.scrollX;
      delete nextAppState.scrollY;
    }

    latestSceneRef.current = {
      ...activeScene,
      elements: activeElements,
      appState: sanitizeExcalidrawAppState(nextAppState),
    };

    return {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      elements: activeElements as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      appState: nextAppState as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      files: (activeScene.files || {}) as any,
    };
    // Intentionally captured once per mounted canvas instance
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyExternalScene = useCallback(
    (api: ExcalidrawImperativeAPI, incoming: ExcalidrawSketchScene) => {
      const rawArr = Array.isArray(incoming.elements) ? incoming.elements : [];
      const wasRawSkeleton = hasRawSkeletonElements(rawArr);
      const elements = hydrateSketchElements(rawArr, incoming.appState);
      const liveElements = filterLiveElements(elements);
      const hasLiveElements = liveElements.length > 0;
      const visualAppState = extractCanvasVisualAppState(incoming.appState);
      const viewport = measureCanvasViewport();
      const fittedViewport =
        hasLiveElements && viewport
          ? computeInitialFittedViewport(liveElements, viewport, {
              getBounds: computeExcalidrawElementBounds,
            })
          : null;
      const deferViewportFit =
        hasLiveElements && !viewport && typeof ResizeObserver !== 'undefined';
      needsViewportFitRef.current = deferViewportFit;
      initialFittedViewportRef.current = fittedViewport;
      hasLiveFittedElementsRef.current = hasLiveElements;
      userEditedSinceFitRef.current = false;
      if (deferViewportFit) {
        setCanvasViewportReady(false);
      }
      pendingInitialHydrationRef.current = false;
      api.updateScene({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        elements: elements as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        appState: { ...visualAppState, ...(fittedViewport ?? {}) } as any,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      // Read canonical post-sync elements AFTER updateScene so any fractional-index normalization
      // version bumps are already reflected in `lastSignatureRef` and `hydratedScene`.
      const liveSynced = api.getSceneElements().filter((el) => !el.isDeleted);
      const canonicalElements =
        liveSynced.length > 0 || liveElements.length === 0
          ? (liveSynced as unknown[])
          : liveElements;
      lastSignatureRef.current = computeElementsSignature(canonicalElements);
      lastElementsArrayRef.current = api.getSceneElementsIncludingDeleted();
      lastSceneNonceRef.current =
        (api as ExcalidrawApiWithNonce).getSceneNonce?.() ?? null;
      lastCollabVersionMapRef.current = buildElementVersionMap(canonicalElements);
      pendingCollabScanElementsRef.current = null;
      pendingCollabElementsRef.current.clear();
      slimmedCollabElementIdsRef.current.clear();
      allowInitialHydrationRecaptureRef.current = Boolean(wasRawSkeleton && !readOnlyRef.current);
      pendingRemoteElementsRef.current.clear();
      pendingRemoteAppStateVisualRef.current = undefined;
      if (remoteOpsFlushTimerRef.current) {
        clearTimeout(remoteOpsFlushTimerRef.current);
        remoteOpsFlushTimerRef.current = null;
      }
      if (remoteOpsRafRef.current !== null) {
        cancelAnimationFrame(remoteOpsRafRef.current);
        remoteOpsRafRef.current = null;
      }
      if (remoteHostSyncTimerRef.current) {
        clearTimeout(remoteHostSyncTimerRef.current);
        remoteHostSyncTimerRef.current = null;
      }
      pendingRemoteHostSyncRef.current = false;
      if (!pendingExcalidrawCollabSyncRef.current) {
        postGestureFlushSchedulerRef.current?.cancel();
      }
      lastVisualAppStateSigRef.current = computeVisualAppStateSignature(visualAppState);
      if (remoteCursorNodesRef.current.size > 0 || cursorPeersDirtyRef.current) {
        scheduleRemoteCursorPaintRef.current(false);
      }
      const hydratedScene: ExcalidrawSketchScene = {
        ...incoming,
        elements: canonicalElements,
        appState: {
          ...(incoming.appState || {}),
          ...visualAppState,
          ...(fittedViewport ?? {}),
        },
      };
      latestSceneRef.current = hydratedScene;
      pendingRawSceneRef.current = null;
      if (sceneSyncTimerRef.current) {
        clearTimeout(sceneSyncTimerRef.current);
        sceneSyncTimerRef.current = null;
      }
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      dirtyRef.current = false;
      setAutoSaveState('idle');
      setElementCount(countLiveElements(canonicalElements));
      if (!deferViewportFit) {
        setFittedCaptureEpoch((n) => n + 1);
      }
      if (wasRawSkeleton && !readOnlyRef.current) {
        onSceneChangeRef.current?.(hydratedScene, { isInitialSync: true });
      }
    },
    [measureCanvasViewport]
  );

  // Apply external scene updates (e.g., Agent wireframe generation or Version Restore)
  // while ignoring echoed updates from our own local drawing strokes so viewport zoom/pan never jumps.
  useEffect(() => {
    if (!sceneRevision || sceneRevision === lastExternalRevRef.current) return;
    lastExternalRevRef.current = sceneRevision;
    const api = apiRef.current;
    const ready = Boolean(api && (isSceneReadyRef.current || !api.getAppState().isLoading));
    if (!api || !ready) {
      // Always supersede any older queued scene while Excalidraw is still booting,
      // even if this revision reverts back to the initial scene signature.
      pendingExternalSceneRef.current = { scene, rev: sceneRevision };
      return;
    }
    const rawArr = Array.isArray(scene.elements) ? scene.elements : [];
    const hasRawSkeleton = hasRawSkeletonElements(rawArr);
    const incomingSig = computeElementsSignature(rawArr);
    const incomingVisualSig = computeVisualAppStateSignature(scene.appState);
    if (
      !pendingExternalSceneRef.current &&
      !hasRawSkeleton &&
      incomingSig === lastSignatureRef.current &&
      incomingVisualSig === lastVisualAppStateSigRef.current
    ) {
      if (allowInitialHydrationRecaptureRef.current && !userEditedSinceFitRef.current) {
        allowInitialHydrationRecaptureRef.current = false;
        setFittedCaptureEpoch((n) => n + 1);
      }
      return;
    }
    pendingExternalSceneRef.current = null;
    applyExternalScene(api, scene);
  }, [sceneRevision, scene, applyExternalScene]);

  useEffect(() => {
    onViewportReadyChangeRef.current?.(canvasViewportReady);
  }, [canvasViewportReady]);

  const isUserGesturingNow = useCallback((): boolean => {
    if (isInteractingRef.current || pointerDownActiveRef.current || safariPinchActiveRef.current) {
      return true;
    }
    if (getWheelGestureRemainingMs(Date.now(), lastWheelAtRef.current) > 0) return true;
    const api = apiRef.current;
    if (api && isExcalidrawInteracting(api.getAppState() as unknown as Record<string, unknown>)) {
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    if (!canvasViewportReady || !onFittedCanvasReadyRef.current) return;
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    let fontsDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    let gestureRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let idleHandle: number | null = null;
    let idleFallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const clearScheduledIdleCapture = () => {
      if (gestureRetryTimer !== null) {
        clearTimeout(gestureRetryTimer);
        gestureRetryTimer = null;
      }
      if (idleFallbackTimer !== null) {
        clearTimeout(idleFallbackTimer);
        idleFallbackTimer = null;
      }
      if (
        idleHandle !== null &&
        typeof window !== 'undefined' &&
        typeof (window as unknown as { cancelIdleCallback?: (id: number) => void })
          .cancelIdleCallback === 'function'
      ) {
        (window as unknown as { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(
          idleHandle
        );
      }
      idleHandle = null;
    };

    const isStillAtInitialViewport = (): boolean => {
      const api = apiRef.current;
      if (!api) return false;
      const appState = api.getAppState();
      if (appState?.isLoading) return false;
      const expected = initialFittedViewportRef.current;
      if (expected) {
        const curZoom = appState?.zoom?.value;
        if (typeof curZoom !== 'number' || Math.abs(curZoom - expected.zoom.value) > 1e-4) {
          return false;
        }
        if (
          Math.abs((appState.scrollX ?? 0) - expected.scrollX) > 1.5 ||
          Math.abs((appState.scrollY ?? 0) - expected.scrollY) > 1.5
        ) {
          return false;
        }
        return true;
      }
      if (!hasLiveFittedElementsRef.current) {
        const curZoom = appState?.zoom?.value ?? 1;
        return (
          Math.abs(curZoom - 1) <= 1e-4 &&
          Math.abs(appState.scrollX ?? 0) <= 1.5 &&
          Math.abs(appState.scrollY ?? 0) <= 1.5
        );
      }
      return false;
    };

    const runIdleCapture = () => {
      idleHandle = null;
      idleFallbackTimer = null;
      gestureRetryTimer = null;
      if (cancelled || !isStillAtInitialViewport()) return;
      if (isUserGesturingNow()) {
        gestureRetryTimer = setTimeout(runIdleCapture, 300);
        return;
      }
      const host = canvasHostRef.current;
      const canvas = host?.querySelector(
        'canvas.excalidraw__canvas.static'
      ) as HTMLCanvasElement | null;
      if (!host || !canvas || canvas.width <= 0 || canvas.height <= 0) return;
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const rev =
        backdropRevision || lastExternalRevRef.current || resolvedInitialRevRef.current || '';
      if (!rev) return;
      onFittedCanvasReadyRef.current?.({
        canvas,
        hostRect: { width: rect.width, height: rect.height },
        bgColor: String(
          extractCanvasVisualAppState(latestSceneRef.current.appState).viewBackgroundColor ||
            '#ffffff'
        ),
        revision: rev,
      });
    };

    const scheduleIdleCapture = () => {
      clearScheduledIdleCapture();
      if (cancelled) return;
      const ric =
        typeof window !== 'undefined'
          ? (
              window as unknown as {
                requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
              }
            ).requestIdleCallback
          : undefined;
      if (typeof ric === 'function') {
        idleHandle = ric(runIdleCapture, { timeout: 1500 });
      } else {
        idleFallbackTimer = setTimeout(runIdleCapture, 180);
      }
    };

    const captureAfterPaint = () => {
      if (cancelled) return;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      clearScheduledIdleCapture();
      raf1 = requestAnimationFrame(() => {
        if (cancelled) return;
        raf2 = requestAnimationFrame(() => {
          if (cancelled || !isStillAtInitialViewport()) return;
          scheduleIdleCapture();
        });
      });
    };

    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    if (fonts?.ready) {
      void fonts.ready.then(() => captureAfterPaint());
    } else {
      captureAfterPaint();
    }
    const onFontsDone = () => {
      if (cancelled) return;
      if (fontsDebounceTimer !== null) {
        clearTimeout(fontsDebounceTimer);
      }
      fontsDebounceTimer = setTimeout(() => {
        fontsDebounceTimer = null;
        captureAfterPaint();
      }, 280);
    };
    fonts?.addEventListener?.('loadingdone', onFontsDone);

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (fontsDebounceTimer !== null) {
        clearTimeout(fontsDebounceTimer);
        fontsDebounceTimer = null;
      }
      clearScheduledIdleCapture();
      fonts?.removeEventListener?.('loadingdone', onFontsDone);
    };
  }, [backdropRevision, canvasViewportReady, fittedCaptureEpoch, isUserGesturingNow]);

  const buildPendingSceneSnapshot = useCallback(
    (pending: NonNullable<typeof pendingRawSceneRef.current>): ExcalidrawSketchScene => {
      const retained = retainLivePlusRecentTombstones(pending.elements);
      const sanitizedAppState = sanitizeExcalidrawAppState(
        pending.appliedDeferredFit
          ? { ...pending.rawAppState, ...pending.appliedDeferredFit }
          : pending.rawAppState
      );
      return {
        elements: retained,
        appState: sanitizedAppState,
        files: pending.files,
      };
    },
    []
  );

  // Pure read of the latest scene (including any un-flushed pending drag/edit frame)
  // without cancelling pending host-sync or auto-save timers.
  const readLatestScene = useCallback((): ExcalidrawSketchScene => {
    const pending = pendingRawSceneRef.current;
    if (!pending) return latestSceneRef.current;
    return buildPendingSceneSnapshot(pending);
  }, [buildPendingSceneSnapshot]);

  const materializePendingScene = useCallback((): ExcalidrawSketchScene => {
    if (sceneSyncTimerRef.current) {
      clearTimeout(sceneSyncTimerRef.current);
      sceneSyncTimerRef.current = null;
    }
    const pending = pendingRawSceneRef.current;
    if (!pending) return latestSceneRef.current;
    pendingRawSceneRef.current = null;
    const nextScene = buildPendingSceneSnapshot(pending);
    lastVisualAppStateSigRef.current = computeVisualAppStateSignature(nextScene.appState);
    latestSceneRef.current = nextScene;
    if (mountedRef.current) {
      setElementCount(countLiveElements(nextScene.elements));
    }
    return nextScene;
  }, [buildPendingSceneSnapshot]);

  const scheduleSavedBadgeClear = useCallback(() => {
    if (savedBadgeTimerRef.current) {
      clearTimeout(savedBadgeTimerRef.current);
      savedBadgeTimerRef.current = null;
    }
    const clearWhenIdle = () => {
      savedBadgeTimerRef.current = null;
      if (!mountedRef.current) return;
      if (isUserGesturingNow()) {
        savedBadgeTimerRef.current = setTimeout(clearWhenIdle, 350);
        return;
      }
      setAutoSaveState((curr) => (curr === 'saved' ? 'idle' : curr));
    };
    savedBadgeTimerRef.current = setTimeout(clearWhenIdle, 2000);
  }, [isUserGesturingNow]);

  const hasPendingPostGestureCollabWork = useCallback((): boolean => {
    const hasPendingLocalCollab =
      hasRemoteCollaboratorsRef.current &&
      !readOnlyRef.current &&
      Boolean(onLiveElementsDeltaRef.current) &&
      (pendingCollabScanElementsRef.current !== null ||
        pendingCollabElementsRef.current.size > 0 ||
        slimmedCollabElementIdsRef.current.size > 0);
    return (
      hasPendingLocalCollab ||
      pendingRemoteElementsRef.current.size > 0 ||
      Boolean(pendingRemoteAppStateVisualRef.current) ||
      pendingExcalidrawCollabSyncRef.current
    );
  }, []);

  const getPostGestureFlushScheduler = useCallback((): PostGestureCollabFlushScheduler => {
    if (!postGestureFlushSchedulerRef.current) {
      postGestureFlushSchedulerRef.current = createPostGestureCollabFlushScheduler({
        readState: () => {
          const api = apiRef.current;
          const excalidrawInteracting =
            isInteractingRef.current ||
            Boolean(
              api &&
                isExcalidrawInteracting(api.getAppState() as unknown as Record<string, unknown>)
            );
          return {
            mounted: mountedRef.current,
            lastWheelAt: lastWheelAtRef.current,
            pointerDownActive: pointerDownActiveRef.current,
            safariPinchActive: safariPinchActiveRef.current,
            excalidrawInteracting,
            hasPendingWork: hasPendingPostGestureCollabWork(),
          };
        },
        onFlush: () => {
          if (hasRemoteCollaboratorsRef.current && !readOnlyRef.current) {
            postGestureFlushActionsRef.current.flushCollabDeltaBroadcast({ fullReconcile: true });
          }
          if (
            pendingRemoteElementsRef.current.size > 0 ||
            pendingRemoteAppStateVisualRef.current
          ) {
            postGestureFlushActionsRef.current.flushPendingRemoteOps();
          }
          if (pendingExcalidrawCollabSyncRef.current) {
            postGestureFlushActionsRef.current.syncExcalidrawCollaborators();
          }
        },
      });
    }
    return postGestureFlushSchedulerRef.current;
  }, [hasPendingPostGestureCollabWork]);

  const scheduleAutoSave = useCallback(
    (nextScene: ExcalidrawSketchScene, opts?: { replaceAll?: boolean }) => {
      if (readOnlyRef.current || !onSaveRef.current) return;
      dirtyRef.current = true;
      if (mountedRef.current) {
        setAutoSaveState((curr) => (curr === 'dirty' ? curr : 'dirty'));
      }
      if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
      const markSavedWhenIdle = () => {
        if (!mountedRef.current || dirtyRef.current) return;
        if (isUserGesturingNow()) {
          if (savedBadgeTimerRef.current) {
            clearTimeout(savedBadgeTimerRef.current);
          }
          savedBadgeTimerRef.current = setTimeout(markSavedWhenIdle, 300);
          return;
        }
        setAutoSaveState('saved');
        scheduleSavedBadgeClear();
      };
      const runAutoSave = async () => {
        autoSaveTimerRef.current = null;
        if (readOnlyRef.current) return;
        // Never interrupt an active drag, hand-pan, or wheel zoom/scroll burst with auto-save
        // JSON serialization and host React state updates; defer cleanly until the gesture ends.
        if (!opts?.replaceAll && isUserGesturingNow()) {
          autoSaveTimerRef.current = setTimeout(runAutoSave, 240);
          return;
        }
        dirtyRef.current = false;
        if (mountedRef.current) setAutoSaveState('saving');
        try {
          const sceneToSave = pendingRawSceneRef.current
            ? materializePendingScene()
            : opts?.replaceAll
              ? nextScene
              : latestSceneRef.current;
          await onSaveRef.current?.(sceneToSave, {
            auto: true,
            ...(opts?.replaceAll ? { replaceAll: true } : {}),
          });
          markSavedWhenIdle();
        } catch {
          dirtyRef.current = true;
          if (mountedRef.current) setAutoSaveState('dirty');
        }
      };
      autoSaveTimerRef.current = setTimeout(runAutoSave, opts?.replaceAll ? 250 : 1100);
    },
    [isUserGesturingNow, materializePendingScene, scheduleSavedBadgeClear]
  );

  const flushPendingSceneSync = useCallback(
    (opts?: { scheduleSave?: boolean; notifyHost?: boolean }) => {
      if (readOnlyRef.current || !pendingRawSceneRef.current) return;
      const nextScene = materializePendingScene();
      if (opts?.notifyHost !== false) {
        onSceneChangeRef.current?.(nextScene, { isInitialSync: false });
      }
      if (opts?.scheduleSave !== false) {
        scheduleAutoSave(nextScene);
      }
    },
    [materializePendingScene, scheduleAutoSave]
  );

  const flushDirtySketch = useCallback(async (keepalive = false) => {
    if (sceneSyncTimerRef.current) {
      clearTimeout(sceneSyncTimerRef.current);
      sceneSyncTimerRef.current = null;
    }
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (remoteHostSyncTimerRef.current) {
      clearTimeout(remoteHostSyncTimerRef.current);
      remoteHostSyncTimerRef.current = null;
    }
    if (pendingRemoteHostSyncRef.current && !pendingRawSceneRef.current) {
      pendingRemoteHostSyncRef.current = false;
      onRemoteSketchAppliedRef.current?.(latestSceneRef.current, { replaceAll: false });
    }
    if (readOnlyRef.current) {
      pendingRawSceneRef.current = null;
      dirtyRef.current = false;
      return;
    }
    if (pendingRawSceneRef.current) {
      pendingRemoteHostSyncRef.current = false;
      const nextScene = materializePendingScene();
      if (!keepalive || !onSaveRef.current) {
        onSceneChangeRef.current?.(nextScene, { isInitialSync: false });
      }
    }
    if (dirtyRef.current) {
      dirtyRef.current = false;
      if (mountedRef.current) setAutoSaveState('saving');
      try {
        await onSaveRef.current?.(latestSceneRef.current, { auto: true, keepalive });
        if (mountedRef.current) setAutoSaveState('saved');
      } catch {
        dirtyRef.current = true;
        if (mountedRef.current) setAutoSaveState('dirty');
      }
    }
  }, [materializePendingScene]);

  // Clear transient write timers/state immediately if permissions switch to read-only
  useEffect(() => {
    if (!readOnly) return;
    if (sceneSyncTimerRef.current) {
      clearTimeout(sceneSyncTimerRef.current);
      sceneSyncTimerRef.current = null;
    }
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    pendingRawSceneRef.current = null;
    dirtyRef.current = false;
    setAutoSaveState('idle');
    setConfirmClear(false);
  }, [readOnly]);

  // Flush any pending dirty sketch edits on unmount OR pagehide/refresh so strokes are never dropped
  useEffect(() => {
    mountedRef.current = true;
    const onPageHide = () => {
      void flushDirtySketch(true);
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      mountedRef.current = false;
      if (savedBadgeTimerRef.current) {
        clearTimeout(savedBadgeTimerRef.current);
        savedBadgeTimerRef.current = null;
      }
      if (collabBroadcastTimerRef.current) {
        clearTimeout(collabBroadcastTimerRef.current);
        collabBroadcastTimerRef.current = null;
      }
      if (remoteOpsFlushTimerRef.current) {
        clearTimeout(remoteOpsFlushTimerRef.current);
        remoteOpsFlushTimerRef.current = null;
      }
      if (remoteOpsRafRef.current !== null) {
        cancelAnimationFrame(remoteOpsRafRef.current);
        remoteOpsRafRef.current = null;
      }
      if (remoteHostSyncTimerRef.current) {
        clearTimeout(remoteHostSyncTimerRef.current);
        remoteHostSyncTimerRef.current = null;
      }
      postGestureFlushSchedulerRef.current?.cancel();
      if (staleSelectionExpiryTimerRef.current) {
        clearTimeout(staleSelectionExpiryTimerRef.current);
        staleSelectionExpiryTimerRef.current = null;
      }
      if (outgoingPointerTimerRef.current) {
        clearTimeout(outgoingPointerTimerRef.current);
        outgoingPointerTimerRef.current = null;
      }
      pendingOutgoingPointerRef.current = null;
      if (remoteCursorRafRef.current) {
        cancelAnimationFrame(remoteCursorRafRef.current);
        remoteCursorRafRef.current = 0;
      }
      if (apiScrollUnsubRef.current) {
        apiScrollUnsubRef.current();
        apiScrollUnsubRef.current = null;
      }
      pendingCollabElementsRef.current.clear();
      pendingCollabScanElementsRef.current = null;
      slimmedCollabElementIdsRef.current.clear();
      pendingRemoteElementsRef.current.clear();
      pendingRemoteAppStateVisualRef.current = undefined;
      for (const node of remoteCursorNodesRef.current.values()) {
        node.root.remove();
      }
      remoteCursorNodesRef.current.clear();
      if (lastSentCursorActiveRef.current) {
        lastSentCursorActiveRef.current = false;
        onPointerUpdateRef.current?.(null);
      }
      window.removeEventListener('pagehide', onPageHide);
      void flushDirtySketch(true);
    };
  }, [flushDirtySketch]);

  const harvestPendingLocalCollabScan = useCallback((forceFullElements = false) => {
    const scanned = pendingCollabScanElementsRef.current;
    if (!scanned) return;
    const useSlim = !forceFullElements && pendingCollabScanGesturingRef.current;
    pendingCollabScanElementsRef.current = null;
    pendingCollabScanGesturingRef.current = false;
    const changed = computeChangedElementsForCollab(lastCollabVersionMapRef.current, scanned);
    for (let i = 0; i < changed.length; i += 1) {
      const { element, wasKnown, canUseSlim } = changed[i];
      const id = element.id;
      if (typeof id === 'string' && id) {
        const existingPending = pendingCollabElementsRef.current.get(id);
        const hasPendingFull =
          existingPending !== undefined && !isSlimSketchElementPatch(existingPending);
        if (useSlim && wasKnown && canUseSlim && !hasPendingFull) {
          pendingCollabElementsRef.current.set(id, buildSlimSketchElementPatch(element));
          slimmedCollabElementIdsRef.current.add(id);
        } else {
          pendingCollabElementsRef.current.set(id, element);
          slimmedCollabElementIdsRef.current.delete(id);
        }
      }
    }
  }, []);

  const flushCollabDeltaBroadcast = useCallback(
    (opts?: { fullReconcile?: boolean }) => {
      if (collabBroadcastTimerRef.current) {
        clearTimeout(collabBroadcastTimerRef.current);
        collabBroadcastTimerRef.current = null;
      }
      if (!onLiveElementsDeltaRef.current || readOnlyRef.current) {
        pendingCollabScanElementsRef.current = null;
        pendingCollabScanGesturingRef.current = false;
        pendingCollabElementsRef.current.clear();
        slimmedCollabElementIdsRef.current.clear();
        collabBroadcastRetryCountRef.current = 0;
        return;
      }
      harvestPendingLocalCollabScan(Boolean(opts?.fullReconcile));
      if (opts?.fullReconcile && slimmedCollabElementIdsRef.current.size > 0) {
        const sourceElements =
          apiRef.current?.getSceneElementsIncludingDeleted() ?? latestSceneRef.current.elements;
        if (Array.isArray(sourceElements)) {
          for (let i = 0; i < sourceElements.length; i += 1) {
            const raw = sourceElements[i];
            if (!raw || typeof raw !== 'object') continue;
            const id = (raw as { id?: string }).id;
            if (typeof id === 'string' && slimmedCollabElementIdsRef.current.has(id)) {
              pendingCollabElementsRef.current.set(id, raw);
            }
          }
        }
        slimmedCollabElementIdsRef.current.clear();
      }
      if (pendingCollabElementsRef.current.size === 0) return;
      const batch = Array.from(pendingCollabElementsRef.current.values());
      lastCollabBatchSizeRef.current = batch.length;
      pendingCollabElementsRef.current.clear();
      const sent = onLiveElementsDeltaRef.current({ elements: batch });
      if (sent === false) {
        // WebSocket send buffer congested or temporarily offline — retain unsent elements and
        // retry with bounded exponential backoff (avoiding an infinite 80ms timer spin offline).
        for (let i = 0; i < batch.length; i += 1) {
          const el = batch[i];
          const id = (el as { id?: string })?.id;
          if (typeof id === 'string' && id) {
            pendingCollabElementsRef.current.set(id, el);
          }
        }
        const attempt = collabBroadcastRetryCountRef.current;
        if (attempt < 5 && !collabBroadcastTimerRef.current && mountedRef.current) {
          collabBroadcastRetryCountRef.current = attempt + 1;
          const retryDelayMs = Math.min(640, 80 * (1 << Math.min(attempt, 3)));
          collabBroadcastTimerRef.current = setTimeout(() => {
            collabBroadcastTimerRef.current = null;
            flushCollabDeltaBroadcast(opts);
          }, retryDelayMs);
        }
      } else {
        collabBroadcastRetryCountRef.current = 0;
      }
    },
    [harvestPendingLocalCollabScan]
  );

  const scheduleCollabDeltaBroadcast = useCallback(
    (elements: readonly unknown[], gesturing: boolean) => {
      if (!onLiveElementsDeltaRef.current || readOnlyRef.current) return;
      const hadUnscannedElements = pendingCollabScanElementsRef.current !== null;
      pendingCollabScanElementsRef.current = elements;
      pendingCollabScanGesturingRef.current = hadUnscannedElements
        ? pendingCollabScanGesturingRef.current && gesturing
        : gesturing;
      collabBroadcastRetryCountRef.current = 0;
      if (collabBroadcastTimerRef.current) return;
      const delayMs = gesturing ? (lastCollabBatchSizeRef.current > 20 ? 110 : 75) : 25;
      collabBroadcastTimerRef.current = setTimeout(() => {
        collabBroadcastTimerRef.current = null;
        flushCollabDeltaBroadcast();
      }, delayMs);
    },
    [flushCollabDeltaBroadcast]
  );

  const resolveEffectiveSketchCollaborators = useCallback((): SketchCollaboratorSyncPeer[] => {
    const localizePeerName = (raw: string | undefined): string => {
      const str = raw || '';
      if (!str || !isEnRef.current) return str;
      const t = str.trim();
      if (t === '本地工作室' || t === '本地用户' || t === '已解锁工作区') return 'Local User';
      if (t === '本地协作者') return 'Local Collaborator';
      if (t === '本地访客') return 'Local Guest';
      if (t === '匿名用户' || t === '匿名访客' || t === '访客') return 'Guest';
      if (t === '评审访客') return 'Guest Reviewer';
      if (t === '协作成员' || t === '协作者') return 'Collaborator';
      if (t === '成员') return 'Member';
      return str;
    };
    const basePeers = collaboratorsRef.current || [];
    const storeSnapshot = collabCursorStoreRef.current?.getSnapshot();
    if (!storeSnapshot) {
      return basePeers.map((p) =>
        p && p.userName ? { ...p, userName: localizePeerName(p.userName) } : p
      );
    }
    const merged: SketchCollaboratorSyncPeer[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < basePeers.length; i += 1) {
      const peer = basePeers[i];
      if (!peer || !peer.clientId) continue;
      seen.add(peer.clientId);
      const live = storeSnapshot.get(peer.clientId);
      const liveSketchCursor =
        live && live.stage === 'sketch' && live.cursor && live.cursor.kind === 'sketch'
          ? (live.cursor as { x: number; y: number; tool: 'pointer' | 'laser'; button: 'up' | 'down' })
          : undefined;
      const pointer = liveSketchCursor
        ? { x: liveSketchCursor.x, y: liveSketchCursor.y, tool: liveSketchCursor.tool }
        : live
          ? undefined
          : peer.pointer;
      const button = liveSketchCursor ? liveSketchCursor.button : live ? 'up' : peer.button;
      const selectedElementIds =
        live && live.stage === 'sketch'
          ? live.selectedElementIds
          : live
            ? undefined
            : peer.selectedElementIds;
      merged.push({
        clientId: peer.clientId,
        userId: peer.userId,
        userName: localizePeerName(live?.userName || peer.userName),
        avatarUrl: peer.avatarUrl,
        color: live?.color || peer.color,
        ...(pointer ? { pointer } : {}),
        ...(button ? { button } : {}),
        ...(selectedElementIds ? { selectedElementIds } : {}),
        ...(typeof live?.updatedAt === 'number' ? { updatedAt: live.updatedAt } : {}),
      });
    }
    for (const [cid, live] of storeSnapshot.entries()) {
      if (seen.has(cid) || live.stage !== 'sketch') continue;
      const liveSketchCursor =
        live.cursor && live.cursor.kind === 'sketch'
          ? (live.cursor as { x: number; y: number; tool: 'pointer' | 'laser'; button: 'up' | 'down' })
          : undefined;
      merged.push({
        clientId: cid,
        userId: live.userId,
        userName: localizePeerName(live.userName),
        color: live.color,
        ...(liveSketchCursor
          ? {
              pointer: {
                x: liveSketchCursor.x,
                y: liveSketchCursor.y,
                tool: liveSketchCursor.tool,
              },
              button: liveSketchCursor.button,
            }
          : {}),
        ...(live.selectedElementIds ? { selectedElementIds: live.selectedElementIds } : {}),
        ...(typeof live.updatedAt === 'number' ? { updatedAt: live.updatedAt } : {}),
      });
    }
    return merged;
  }, []);

  const paintRemoteCursorsOverlay = useCallback(() => {
    remoteCursorRafRef.current = 0;
    const layer = remoteCursorsLayerRef.current;
    if (!layer) return;
    const nodes = remoteCursorNodesRef.current;
    const peersDirty = cursorPeersDirtyRef.current;

    // Fast path for viewport-only pan/zoom (`api.onScrollChange`): zero peer-list merges,
    // zero Set/Array allocations, and zero `api.getAppState()` calls on every pan frame!
    if (!peersDirty) {
      if (nodes.size === 0) return;
      const vp = lastScrollViewportRef.current;
      const sz = lastSnappedSizeRef.current;
      let scrollX = vp?.scrollX;
      let scrollY = vp?.scrollY;
      let zoom = vp?.zoom;
      let width = sz?.width;
      let height = sz?.height;
      if (
        typeof scrollX !== 'number' ||
        typeof scrollY !== 'number' ||
        typeof zoom !== 'number' ||
        zoom <= 0 ||
        typeof width !== 'number' ||
        width <= 0 ||
        typeof height !== 'number' ||
        height <= 0
      ) {
        const appState = apiRef.current?.getAppState();
        scrollX = typeof appState?.scrollX === 'number' ? appState.scrollX : 0;
        scrollY = typeof appState?.scrollY === 'number' ? appState.scrollY : 0;
        zoom = typeof appState?.zoom?.value === 'number' && appState.zoom.value > 0 ? appState.zoom.value : 1;
        width = typeof appState?.width === 'number' && appState.width > 0 ? appState.width : 0;
        height = typeof appState?.height === 'number' && appState.height > 0 ? appState.height : 0;
      }
      if (width <= 0 || height <= 0) return;
      for (const node of nodes.values()) {
        const projected = projectSketchCursorToViewport(
          { x: node.sceneX, y: node.sceneY },
          { scrollX, scrollY, zoom, width, height }
        );
        if (!projected) continue;
        if (node.outOfBounds !== projected.outOfBounds) {
          node.outOfBounds = projected.outOfBounds;
          node.root.style.opacity = projected.outOfBounds ? '0.32' : '1';
          node.badge.style.display =
            !projected.outOfBounds && node.userName ? 'inline-block' : 'none';
        }
        const transform = formatCursorTranslate3d(projected.x, projected.y);
        if (node.lastTransform !== transform) {
          node.lastTransform = transform;
          node.root.style.transform = transform;
        }
      }
      return;
    }

    cursorPeersDirtyRef.current = false;
    const api = apiRef.current;
    const appState = api?.getAppState();
    const scrollX =
      typeof appState?.scrollX === 'number'
        ? appState.scrollX
        : (lastScrollViewportRef.current?.scrollX ?? 0);
    const scrollY =
      typeof appState?.scrollY === 'number'
        ? appState.scrollY
        : (lastScrollViewportRef.current?.scrollY ?? 0);
    const zoom =
      typeof appState?.zoom?.value === 'number' && appState.zoom.value > 0
        ? appState.zoom.value
        : (lastScrollViewportRef.current?.zoom ?? 1);
    const width =
      typeof appState?.width === 'number' && appState.width > 0
        ? appState.width
        : (lastSnappedSizeRef.current?.width ?? 0);
    const height =
      typeof appState?.height === 'number' && appState.height > 0
        ? appState.height
        : (lastSnappedSizeRef.current?.height ?? 0);

    const peers = resolveEffectiveSketchCollaborators();
    const activeIds = new Set<string>();

    if (width > 0 && height > 0) {
      for (let i = 0; i < peers.length; i += 1) {
        const peer = peers[i];
        if (!peer || !peer.clientId || !peer.pointer) continue;
        const projected = projectSketchCursorToViewport(peer.pointer, {
          scrollX,
          scrollY,
          zoom,
          width,
          height,
        });
        if (!projected) continue;
        activeIds.add(peer.clientId);
        let node = nodes.get(peer.clientId);
        const strokeColor = peer.color?.stroke || '#1d4ed8';
        const bgColor = peer.color?.background || '#dbeafe';
        if (!node) {
          node = createRemoteCursorDomNode(peer.clientId, peer.userName || '', strokeColor, bgColor);
          nodes.set(peer.clientId, node);
          layer.appendChild(node.root);
        }
        node.sceneX = peer.pointer.x;
        node.sceneY = peer.pointer.y;
        let badgeVisibilityDirty = false;
        if (node.userName !== (peer.userName || '')) {
          node.userName = peer.userName || '';
          node.badge.textContent = node.userName;
          badgeVisibilityDirty = true;
        }
        if (node.strokeColor !== strokeColor) {
          node.strokeColor = strokeColor;
          node.arrowPath.setAttribute('fill', strokeColor);
          node.ring.style.borderColor = strokeColor;
        }
        if (node.bgColor !== bgColor) {
          node.bgColor = bgColor;
          node.badge.style.backgroundColor = bgColor;
        }
        const buttonDown = peer.button === 'down';
        if (node.buttonDown !== buttonDown) {
          node.buttonDown = buttonDown;
          node.ring.style.display = buttonDown ? 'block' : 'none';
        }
        if (node.outOfBounds !== projected.outOfBounds) {
          node.outOfBounds = projected.outOfBounds;
          node.root.style.opacity = projected.outOfBounds ? '0.32' : '1';
          badgeVisibilityDirty = true;
        }
        if (badgeVisibilityDirty) {
          node.badge.style.display =
            !node.outOfBounds && node.userName ? 'inline-block' : 'none';
        }
        const transform = formatCursorTranslate3d(projected.x, projected.y);
        if (node.lastTransform !== transform) {
          node.lastTransform = transform;
          node.root.style.transform = transform;
        }
      }
    }

    for (const [cid, node] of Array.from(nodes.entries())) {
      if (!activeIds.has(cid)) {
        node.root.remove();
        nodes.delete(cid);
      }
    }
  }, [resolveEffectiveSketchCollaborators]);

  const scheduleRemoteCursorOverlayPaint = useCallback(
    (markPeersDirty = true) => {
      if (markPeersDirty) {
        cursorPeersDirtyRef.current = true;
      }
      if (typeof window === 'undefined' || !mountedRef.current) return;
      if (remoteCursorRafRef.current) return;
      remoteCursorRafRef.current = window.requestAnimationFrame(paintRemoteCursorsOverlay);
    },
    [paintRemoteCursorsOverlay]
  );
  scheduleRemoteCursorPaintRef.current = scheduleRemoteCursorOverlayPaint;

  // Initialize local delta tracking cleanly whenever collaboration transitions solo -> multi-user
  useEffect(() => {
    const wasCollaborating = prevHasRemoteCollaboratorsRef.current;
    prevHasRemoteCollaboratorsRef.current = hasRemoteCollaborators;
    if (!wasCollaborating && hasRemoteCollaborators) {
      const api = apiRef.current;
      if (api) {
        lastCollabVersionMapRef.current = buildElementVersionMap(
          api.getSceneElementsIncludingDeleted()
        );
      }
      lastSentSelectedIdsRef.current = null;
      collabBroadcastRetryCountRef.current = 0;
    }
  }, [hasRemoteCollaborators]);

  const syncExcalidrawCollaborators = useCallback(
    (opts?: { deferIfGesturing?: boolean }) => {
      const api = apiRef.current;
      if (!api) return;
      const peerList = resolveEffectiveSketchCollaborators();
      if (peerList.length === 0 && !prevHadExcalidrawCollaboratorsRef.current) {
        if (staleSelectionExpiryTimerRef.current) {
          clearTimeout(staleSelectionExpiryTimerRef.current);
          staleSelectionExpiryTimerRef.current = null;
        }
        return;
      }
      const now = Date.now();
      let existingElementIds: Set<string> | null = null;
      const hasAnyPeerSelection = peerList.some(
        (peer) => Boolean(peer?.selectedElementIds && Object.keys(peer.selectedElementIds).length > 0)
      );
      if (hasAnyPeerSelection) {
        existingElementIds = new Set<string>();
        const liveSceneElements = api.getSceneElements();
        for (let i = 0; i < liveSceneElements.length; i += 1) {
          const el = liveSceneElements[i];
          if (el && !el.isDeleted && typeof el.id === 'string') {
            existingElementIds.add(el.id);
          }
        }
      }
      const filterOpts = {
        now,
        staleSelectionMs: SKETCH_REMOTE_SELECTION_STALE_MS,
        existingElementIds,
      };
      const nextSyncKey = computeExcalidrawCollaboratorSyncKey(peerList, filterOpts);
      const refreshObservedCursorPeerSigs = () => {
        const nextSigMap = new Map<string, string>();
        const storeSnap = collabCursorStoreRef.current?.getSnapshot();
        if (storeSnap) {
          for (const [cid, rec] of storeSnap.entries()) {
            const sig = computePeerCursorExcalidrawSignature(
              rec,
              now,
              SKETCH_REMOTE_SELECTION_STALE_MS
            );
            if (sig) {
              nextSigMap.set(cid, sig);
            }
          }
        }
        lastObservedCursorPeerSigRef.current = nextSigMap;
      };
      if (nextSyncKey === lastExcalidrawCollabSyncKeyRef.current) {
        refreshObservedCursorPeerSigs();
        pendingExcalidrawCollabSyncRef.current = false;
        return;
      }
      // Never collide with an active local Safari drag/pan/pinch/wheel gesture via
      // `api.updateScene({ collaborators })` — GPU DOM cursors remain live at 0 React cost
      // and Excalidraw selection outlines / laser trails sync immediately on gesture end.
      if (opts?.deferIfGesturing && isUserGesturingNow()) {
        pendingExcalidrawCollabSyncRef.current = true;
        getPostGestureFlushScheduler().schedule({ preserveExisting: true });
        return;
      }

      if (staleSelectionExpiryTimerRef.current) {
        clearTimeout(staleSelectionExpiryTimerRef.current);
        staleSelectionExpiryTimerRef.current = null;
      }
      let nextSelectionExpiryInMs = Infinity;
      const map = new Map<SocketId, Collaborator>();
      const syncedIds = new Set<string>();
      for (let i = 0; i < peerList.length; i += 1) {
        const peer = peerList[i];
        if (!peerNeedsExcalidrawSync(peer, filterOpts)) continue;
        const activeSelectedIds = filterActivePeerSelectedElementIds(peer, filterOpts);
        if (
          activeSelectedIds &&
          typeof peer.updatedAt === 'number' &&
          Number.isFinite(peer.updatedAt) &&
          peer.updatedAt > 0
        ) {
          const remaining = SKETCH_REMOTE_SELECTION_STALE_MS - (now - peer.updatedAt);
          if (remaining > 0 && remaining < nextSelectionExpiryInMs) {
            nextSelectionExpiryInMs = remaining;
          }
        }
        // Normal pointer cursors are rendered in the GPU-composited DOM overlay so Excalidraw's
        // InteractiveCanvas NEVER runs per-frame CoreText measureText/fillText in Safari.
        // Only peers with remote selection outlines or active laser pointers enter Excalidraw's
        // map (without `username` so Excalidraw's duplicate follow-mode UserList never mounts).
        const laserPointer =
          peer.pointer && peer.pointer.tool === 'laser'
            ? { ...peer.pointer, renderCursor: false }
            : undefined;
        syncedIds.add(peer.clientId);
        map.set(peer.clientId as SocketId, {
          id: peer.userId,
          socketId: peer.clientId as SocketId,
          color: peer.color,
          button: peer.button || 'up',
          ...(laserPointer ? { pointer: laserPointer } : {}),
          ...(activeSelectedIds ? { selectedElementIds: activeSelectedIds } : {}),
        });
      }
      prevHadExcalidrawCollaboratorsRef.current = map.size > 0;
      excalidrawSyncedPeerIdsRef.current = syncedIds;
      lastExcalidrawCollabSyncKeyRef.current = nextSyncKey;
      refreshObservedCursorPeerSigs();
      pendingExcalidrawCollabSyncRef.current = false;
      api.updateScene({
        collaborators: map,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      if (Number.isFinite(nextSelectionExpiryInMs) && mountedRef.current) {
        staleSelectionExpiryTimerRef.current = setTimeout(() => {
          staleSelectionExpiryTimerRef.current = null;
          if (mountedRef.current) {
            syncExcalidrawCollaborators({ deferIfGesturing: true });
          }
        }, Math.max(100, Math.ceil(nextSelectionExpiryInMs) + 50));
      }
    },
    [getPostGestureFlushScheduler, isUserGesturingNow, resolveEffectiveSketchCollaborators]
  );

  const scheduleRemoteHostSync = useCallback(
    (delayMs = 450) => {
      pendingRemoteHostSyncRef.current = true;
      if (remoteHostSyncTimerRef.current) {
        clearTimeout(remoteHostSyncTimerRef.current);
      }
      const runRemoteHostSync = () => {
        remoteHostSyncTimerRef.current = null;
        if (!mountedRef.current || !pendingRemoteHostSyncRef.current) return;
        // Never trigger full-app React re-render or JSON serialization during an active Safari gesture
        if (isUserGesturingNow()) {
          remoteHostSyncTimerRef.current = setTimeout(runRemoteHostSync, 200);
          return;
        }
        // If local user edited after the remote op, `schedulePostDragSync` will publish the
        // combined scene via `onSceneChange` — never overwrite it with an older snapshot.
        if (pendingRawSceneRef.current) {
          pendingRemoteHostSyncRef.current = false;
          return;
        }
        pendingRemoteHostSyncRef.current = false;
        onRemoteSketchAppliedRef.current?.(latestSceneRef.current, { replaceAll: false });
      };
      remoteHostSyncTimerRef.current = setTimeout(runRemoteHostSync, delayMs);
    },
    [isUserGesturingNow]
  );

  const applyRemoteSketchOpsNow = useCallback(
    (delta: {
      elements: unknown[];
      appStateVisual?: Record<string, unknown>;
      replaceAll?: boolean;
    }): ExcalidrawSketchScene | null => {
      const api = apiRef.current;
      if (!api) return null;
      // Preserve any un-scanned local edits before resetting `lastCollabVersionMapRef`
      if (!delta.replaceAll) {
        harvestPendingLocalCollabScan();
      } else {
        pendingCollabScanElementsRef.current = null;
        pendingCollabScanGesturingRef.current = false;
        pendingCollabElementsRef.current.clear();
        slimmedCollabElementIdsRef.current.clear();
        pendingRemoteElementsRef.current.clear();
        pendingRemoteAppStateVisualRef.current = undefined;
        if (remoteOpsFlushTimerRef.current) {
          clearTimeout(remoteOpsFlushTimerRef.current);
          remoteOpsFlushTimerRef.current = null;
        }
        if (remoteOpsRafRef.current !== null) {
          cancelAnimationFrame(remoteOpsRafRef.current);
          remoteOpsRafRef.current = null;
        }
        if (remoteHostSyncTimerRef.current) {
          clearTimeout(remoteHostSyncTimerRef.current);
          remoteHostSyncTimerRef.current = null;
        }
        pendingRemoteHostSyncRef.current = false;
      }
      applyingRemoteOpsRef.current = true;
      try {
        const appState = api.getAppState();
        const incomingVisualSig = delta.appStateVisual
          ? computeVisualAppStateSignature(delta.appStateVisual)
          : null;
        const visualChanged = Boolean(
          delta.appStateVisual && incomingVisualSig !== lastVisualAppStateSigRef.current
        );
        let nextElements: unknown[];
        if (delta.replaceAll) {
          const hydrated = hydrateSketchElements(delta.elements || [], delta.appStateVisual || null);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          api.updateScene({
            elements: hydrated as any,
            ...(delta.appStateVisual ? { appState: delta.appStateVisual as any } : {}),
            captureUpdate: CaptureUpdateAction.NEVER,
          });
          nextElements = api.getSceneElementsIncludingDeleted() as unknown[];
        } else {
          const localAll = api.getSceneElementsIncludingDeleted();
          const localMap = new Map<string, Record<string, unknown>>();
          for (let i = 0; i < localAll.length; i += 1) {
            const el = localAll[i] as unknown as Record<string, unknown> | null;
            if (el && typeof el.id === 'string' && el.id) {
              localMap.set(el.id, el);
            }
          }
          const expandedIncoming = expandIncomingSketchElementsAgainstLocal(
            delta.elements || [],
            localMap
          );
          const hydratedRemote = hydrateSketchElements(
            expandedIncoming,
            delta.appStateVisual || null
          );
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const reconciled = reconcileElements(localAll as any, hydratedRemote as any, appState);
          const elementsChanged = haveReconciledElementsChanged(localAll, reconciled);
          if (!elementsChanged && !visualChanged) {
            return latestSceneRef.current;
          }
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          api.updateScene({
            ...(elementsChanged ? { elements: reconciled } : {}),
            ...(visualChanged && delta.appStateVisual
              ? { appState: extractCanvasVisualAppState(delta.appStateVisual) as any }
              : {}),
            captureUpdate: CaptureUpdateAction.NEVER,
          });
          // Read canonical post-updateScene elements so any syncInvalidIndices adjustments stay
          // aligned with `lastSignatureRef` and never echo back as local edits.
          nextElements = api.getSceneElementsIncludingDeleted() as unknown[];
        }
        const persistedElements = retainLivePlusRecentTombstones(nextElements);
        userEditedSinceFitRef.current = true;
        lastSignatureRef.current = computeLiveElementSignature(persistedElements);
        lastElementsArrayRef.current = nextElements;
        lastSceneNonceRef.current =
          (api as ExcalidrawApiWithNonce).getSceneNonce?.() ?? null;
        lastCollabVersionMapRef.current = buildElementVersionMap(persistedElements);
        // Keep any queued local pending scene aligned with reconciled remote elements so
        // deferred `flushPendingSceneSync` NEVER overwrites remote additions/drags!
        if (delta.replaceAll) {
          pendingRawSceneRef.current = null;
          if (sceneSyncTimerRef.current) {
            clearTimeout(sceneSyncTimerRef.current);
            sceneSyncTimerRef.current = null;
          }
          if (autoSaveTimerRef.current) {
            clearTimeout(autoSaveTimerRef.current);
            autoSaveTimerRef.current = null;
          }
          dirtyRef.current = false;
        } else if (pendingRawSceneRef.current) {
          pendingRawSceneRef.current = {
            ...pendingRawSceneRef.current,
            elements: persistedElements,
          };
        }
        const nextAppState =
          delta.replaceAll || visualChanged
            ? sanitizeExcalidrawAppState(api.getAppState() as unknown as Record<string, unknown>)
            : latestSceneRef.current.appState;
        if (delta.replaceAll || visualChanged) {
          lastVisualAppStateSigRef.current = computeVisualAppStateSignature(nextAppState);
        }
        const updatedScene: ExcalidrawSketchScene = {
          elements: persistedElements,
          appState: nextAppState,
          files: api.getFiles() as unknown as Record<string, unknown>,
        };
        latestSceneRef.current = updatedScene;
        const nextCount = countLiveElements(persistedElements);
        setElementCount((prev) => (prev === nextCount ? prev : nextCount));
        if (delta.replaceAll) {
          onRemoteSketchAppliedRef.current?.(updatedScene, { replaceAll: true });
        } else if (!pendingRawSceneRef.current) {
          // Debounce host React state serialization while also checking `isUserGesturingNow()`
          // so a delayed host sync NEVER fires mid-drag or sends a stale snapshot!
          scheduleRemoteHostSync(450);
        }
        return updatedScene;
      } catch {
        return null;
      } finally {
        applyingRemoteOpsRef.current = false;
      }
    },
    [harvestPendingLocalCollabScan, scheduleRemoteHostSync]
  );

  const flushPendingRemoteOps = useCallback(() => {
    if (remoteOpsFlushTimerRef.current) {
      clearTimeout(remoteOpsFlushTimerRef.current);
      remoteOpsFlushTimerRef.current = null;
    }
    if (remoteOpsRafRef.current !== null) {
      cancelAnimationFrame(remoteOpsRafRef.current);
      remoteOpsRafRef.current = null;
    }
    const hasElements = pendingRemoteElementsRef.current.size > 0;
    const visual = pendingRemoteAppStateVisualRef.current;
    if (!hasElements && !visual) return;
    const elements = Array.from(pendingRemoteElementsRef.current.values());
    pendingRemoteElementsRef.current.clear();
    pendingRemoteAppStateVisualRef.current = undefined;
    applyRemoteSketchOpsNow({
      elements,
      ...(visual ? { appStateVisual: visual } : {}),
    });
  }, [applyRemoteSketchOpsNow]);

  postGestureFlushActionsRef.current = {
    flushCollabDeltaBroadcast,
    flushPendingRemoteOps,
    syncExcalidrawCollaborators,
  };

  const applyRemoteSketchOps = useCallback(
    (delta: {
      elements: unknown[];
      appStateVisual?: Record<string, unknown>;
      replaceAll?: boolean;
      batchFrame?: boolean;
    }): ExcalidrawSketchScene | null => {
      if (!apiRef.current) return null;
      if (delta.replaceAll) {
        return applyRemoteSketchOpsNow(delta);
      }
      // Never collide with an active local drag, hand-pan, wheel scroll, or Safari pinch-zoom
      // (which trips Excalidraw 0.18's throttleRAF trailing-frame stall): merge incoming CRDT
      // elements into a pending buffer and flush cleanly as soon as the gesture ends!
      if (isUserGesturingNow()) {
        if (Array.isArray(delta.elements) && delta.elements.length > 0) {
          mergePendingRemoteSketchElements(pendingRemoteElementsRef.current, delta.elements);
        }
        if (delta.appStateVisual) {
          pendingRemoteAppStateVisualRef.current = {
            ...(pendingRemoteAppStateVisualRef.current || {}),
            ...delta.appStateVisual,
          };
        }
        if (!remoteOpsFlushTimerRef.current) {
          const scheduleDeferredFlush = () => {
            remoteOpsFlushTimerRef.current = null;
            if (!mountedRef.current) return;
            if (isUserGesturingNow()) {
              remoteOpsFlushTimerRef.current = setTimeout(scheduleDeferredFlush, 160);
              return;
            }
            flushPendingRemoteOps();
          };
          remoteOpsFlushTimerRef.current = setTimeout(scheduleDeferredFlush, 240);
        }
        return null;
      }
      // Coalesce concurrent multi-drawer streaming `sketch_ops` into at most ONE Excalidraw
      // `api.updateScene` per animation frame instead of thrashing React/Canvas per WS packet!
      // When the tab is hidden (`document.visibilityState === 'hidden'`), browsers pause rAF —
      // fall back to a 250ms timer so remote ops never starve in background tabs.
      if (delta.batchFrame && typeof requestAnimationFrame === 'function') {
        if (Array.isArray(delta.elements) && delta.elements.length > 0) {
          mergePendingRemoteSketchElements(pendingRemoteElementsRef.current, delta.elements);
        }
        if (delta.appStateVisual) {
          pendingRemoteAppStateVisualRef.current = {
            ...(pendingRemoteAppStateVisualRef.current || {}),
            ...delta.appStateVisual,
          };
        }
        const isTabHidden =
          typeof document !== 'undefined' && document.visibilityState === 'hidden';
        if (isTabHidden) {
          if (!remoteOpsFlushTimerRef.current) {
            remoteOpsFlushTimerRef.current = setTimeout(() => {
              remoteOpsFlushTimerRef.current = null;
              if (!mountedRef.current) return;
              if (!isUserGesturingNow()) {
                flushPendingRemoteOps();
              }
            }, 250);
          }
          return null;
        }
        if (remoteOpsRafRef.current === null) {
          remoteOpsRafRef.current = requestAnimationFrame(() => {
            remoteOpsRafRef.current = null;
            if (!mountedRef.current) return;
            if (isUserGesturingNow()) {
              if (!remoteOpsFlushTimerRef.current) {
                const scheduleDeferredFlush = () => {
                  remoteOpsFlushTimerRef.current = null;
                  if (!mountedRef.current) return;
                  if (isUserGesturingNow()) {
                    remoteOpsFlushTimerRef.current = setTimeout(scheduleDeferredFlush, 160);
                    return;
                  }
                  flushPendingRemoteOps();
                };
                remoteOpsFlushTimerRef.current = setTimeout(scheduleDeferredFlush, 240);
              }
              return;
            }
            flushPendingRemoteOps();
          });
        }
        return null;
      }
      // Synchronous immediate reconcile (e.g. authoritative `project_sync`): fold any queued rAF
      // streaming deltas so nothing is dropped or applied out of order.
      if (remoteOpsRafRef.current !== null) {
        cancelAnimationFrame(remoteOpsRafRef.current);
        remoteOpsRafRef.current = null;
      }
      if (pendingRemoteElementsRef.current.size > 0 || pendingRemoteAppStateVisualRef.current) {
        if (Array.isArray(delta.elements) && delta.elements.length > 0) {
          mergePendingRemoteSketchElements(pendingRemoteElementsRef.current, delta.elements);
        }
        const mergedElements = Array.from(pendingRemoteElementsRef.current.values());
        const mergedVisual =
          pendingRemoteAppStateVisualRef.current || delta.appStateVisual
            ? {
                ...(pendingRemoteAppStateVisualRef.current || {}),
                ...(delta.appStateVisual || {}),
              }
            : undefined;
        pendingRemoteElementsRef.current.clear();
        pendingRemoteAppStateVisualRef.current = undefined;
        return applyRemoteSketchOpsNow({
          elements: mergedElements,
          ...(mergedVisual ? { appStateVisual: mergedVisual } : {}),
        });
      }
      return applyRemoteSketchOpsNow(delta);
    },
    [applyRemoteSketchOpsNow, flushPendingRemoteOps, isUserGesturingNow]
  );

  // Flush any background-tab queued remote sketch ops immediately when the tab becomes visible again
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && !isUserGesturingNow()) {
        flushPendingRemoteOps();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [flushPendingRemoteOps, isUserGesturingNow]);

  // Sync presence/selection/laser changes into Excalidraw AND repaint the GPU cursor overlay.
  // Normal 20Hz pointer moves bypass React completely via `collabCursorStore`.
  useEffect(() => {
    lastSentSelectedIdsRef.current = null;
    syncExcalidrawCollaborators({ deferIfGesturing: true });
    scheduleRemoteCursorOverlayPaint(true);
  }, [collaborators, canvasViewportReady, syncExcalidrawCollaborators, scheduleRemoteCursorOverlayPaint]);

  useEffect(() => {
    if (!collabCursorStore) return;
    const unsubscribe = collabCursorStore.subscribe((changedClientId) => {
      if (changedClientId) {
        const entry = collabCursorStore.getSnapshot().get(changedClientId);
        // Ignore Stage 3 prototype-only cursor bursts so they never trigger Stage 2 rAF or sync keys
        if (
          entry &&
          entry.stage !== 'sketch' &&
          !remoteCursorNodesRef.current.has(changedClientId) &&
          !excalidrawSyncedPeerIdsRef.current.has(changedClientId)
        ) {
          return;
        }
        scheduleRemoteCursorOverlayPaint(true);
        // Fast path: normal 20Hz pointer moves without laser or non-empty selection from peers
        // not currently synced into Excalidraw can NEVER alter Excalidraw's collaborator map,
        // and peers holding a static selection skip O(N) `syncExcalidrawCollaborators` when
        // their per-peer selection/laser/color signature is unchanged.
        const isSynced = excalidrawSyncedPeerIdsRef.current.has(changedClientId);
        const hasLaser =
          entry?.stage === 'sketch' &&
          entry.cursor?.kind === 'sketch' &&
          'tool' in entry.cursor &&
          entry.cursor.tool === 'laser';
        const hasSelection = Boolean(
          entry?.selectedElementIds && Object.keys(entry.selectedElementIds).length > 0
        );
        if (isSynced || hasLaser || hasSelection) {
          const nextPeerSig = computePeerCursorExcalidrawSignature(
            entry,
            Date.now(),
            SKETCH_REMOTE_SELECTION_STALE_MS
          );
          const prevPeerSig = lastObservedCursorPeerSigRef.current.get(changedClientId) ?? '';
          if (
            nextPeerSig !== prevPeerSig ||
            (!nextPeerSig && isSynced) ||
            pendingExcalidrawCollabSyncRef.current
          ) {
            syncExcalidrawCollaborators({ deferIfGesturing: true });
          }
        }
        return;
      }
      scheduleRemoteCursorOverlayPaint(true);
      syncExcalidrawCollaborators({ deferIfGesturing: true });
    });
    scheduleRemoteCursorOverlayPaint(true);
    syncExcalidrawCollaborators({ deferIfGesturing: true });
    return unsubscribe;
  }, [collabCursorStore, scheduleRemoteCursorOverlayPaint, syncExcalidrawCollaborators]);

  const schedulePostDragSync = useCallback(
    (delayMs = 180) => {
      if (sceneSyncTimerRef.current) {
        clearTimeout(sceneSyncTimerRef.current);
        sceneSyncTimerRef.current = null;
      }
      const runSync = () => {
        sceneSyncTimerRef.current = null;
        if (readOnlyRef.current || !pendingRawSceneRef.current) return;
        if (isUserGesturingNow()) {
          sceneSyncTimerRef.current = setTimeout(runSync, 180);
          return;
        }
        flushPendingSceneSync();
      };
      sceneSyncTimerRef.current = setTimeout(runSync, delayMs);
    },
    [flushPendingSceneSync, isUserGesturingNow]
  );

  // Track active pointer-down, wheel & Safari pinch gestures inside the canvas host so background
  // sync / auto-save / remote reconcile timers never fire mid-pan/zoom/drag, clear local remote
  // cursor on leave/blur, and flush deferred collaboration queues cleanly on gesture end.
  useEffect(() => {
    const host = canvasHostRef.current;
    const activeTouchPointerIds = new Set<number>();
    let touchCursorClearTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelTouchCursorClearTimer = () => {
      if (touchCursorClearTimer) {
        clearTimeout(touchCursorClearTimer);
        touchCursorClearTimer = null;
      }
    };
    const cancelPendingOutgoingPointer = () => {
      if (outgoingPointerTimerRef.current) {
        clearTimeout(outgoingPointerTimerRef.current);
        outgoingPointerTimerRef.current = null;
      }
      pendingOutgoingPointerRef.current = null;
    };
    const clearLocalCursorIfActive = () => {
      cancelTouchCursorClearTimer();
      cancelPendingOutgoingPointer();
      if (lastSentCursorActiveRef.current && hasRemoteCollaboratorsRef.current) {
        lastSentCursorActiveRef.current = false;
        lastOutgoingPointerCoordsRef.current = null;
        lastOutgoingButtonRef.current = null;
        onPointerUpdateRef.current?.(null);
      }
    };
    const onHostPointerDown = (event: PointerEvent) => {
      cancelTouchCursorClearTimer();
      if (event.pointerType === 'touch' || event.pointerType === 'pen') {
        activeTouchPointerIds.add(event.pointerId);
      }
      if (
        shouldStartSketchPointerGesture({
          button: event.button,
          targetIsCanvas: event.target instanceof HTMLCanvasElement,
          targetIsTextArea: event.target instanceof HTMLTextAreaElement,
        })
      ) {
        pointerDownActiveRef.current = true;
      }
    };
    const onHostPointerLeave = () => {
      if (!pointerDownActiveRef.current) {
        clearLocalCursorIfActive();
      }
    };
    const onHostWheel = () => {
      lastWheelAtRef.current = Date.now();
    };
    const onHostGestureStart = () => {
      safariPinchActiveRef.current = true;
      lastWheelAtRef.current = Date.now();
    };
    const onHostGestureChange = () => {
      safariPinchActiveRef.current = true;
      lastWheelAtRef.current = Date.now();
    };
    const onHostGestureEnd = () => {
      if (!safariPinchActiveRef.current) return;
      safariPinchActiveRef.current = false;
      lastWheelAtRef.current = Date.now();
      getPostGestureFlushScheduler().schedule();
    };
    const onPointerGestureEnd = (event?: PointerEvent) => {
      if (event && (event.pointerType === 'touch' || event.pointerType === 'pen')) {
        activeTouchPointerIds.delete(event.pointerId);
        // Multi-touch safety: if another touch finger is still down (e.g. 2-finger pinch/pan),
        // keep pointerDownActiveRef active until the last finger lifts.
        if (activeTouchPointerIds.size > 0) {
          return;
        }
        cancelTouchCursorClearTimer();
        // Defer past Excalidraw's synchronous bubble-phase `onPointerMove.flush()` on window `pointerup`
        // so lifting a finger or Apple Pencil on iPad/iPhone never leaves a frozen ghost cursor.
        touchCursorClearTimer = setTimeout(() => {
          touchCursorClearTimer = null;
          if (activeTouchPointerIds.size === 0) {
            clearLocalCursorIfActive();
          }
        }, 0);
      }
      const wasGesturing = pointerDownActiveRef.current || isInteractingRef.current;
      pointerDownActiveRef.current = false;
      if (isInteractingRef.current) {
        isInteractingRef.current = false;
      }
      // Defer collaboration flushes past one macrotask (and any active wheel/pinch settle window)
      // so Excalidraw's own bubble-phase window `pointerup` finishes `onPointerMove.flush()` FIRST.
      if (wasGesturing || hasPendingPostGestureCollabWork()) {
        getPostGestureFlushScheduler().schedule({ fromGestureEndEvent: wasGesturing });
      }
      if (!pendingRawSceneRef.current || readOnlyRef.current) return;
      if (!sceneSyncTimerRef.current) {
        schedulePostDragSync(180);
      }
    };
    // Browser-authoritative off-window-pointerup self-healing via PointerEvent.buttons
    // (`(event.buttons & 5) === 0`): stays active throughout Hand/Space+drag/Middle-mouse pan
    // without misreading Excalidraw's `cursorButton === 'up'`, yet self-heals immediately on
    // hover or lostpointercapture if a button was released outside the window without firing blur.
    const onWindowPointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' || (event.pointerType === 'pen' && event.buttons === 0)) {
        cancelTouchCursorClearTimer();
      }
      if (
        activeTouchPointerIds.size === 0 &&
        shouldReleasePointerGestureFromButtons(pointerDownActiveRef.current, event.buttons)
      ) {
        onPointerGestureEnd();
      }
    };
    const onWindowLostPointerCapture = (event: PointerEvent) => {
      const { shouldReleaseGesture } = handleSketchLostPointerCapture({
        pointerDownActive: pointerDownActiveRef.current,
        activeTouchPointerIds,
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        buttons: event.buttons,
      });
      if (shouldReleaseGesture) {
        onPointerGestureEnd(event);
      }
    };
    const onWindowBlur = () => {
      safariPinchActiveRef.current = false;
      activeTouchPointerIds.clear();
      onPointerGestureEnd();
      clearLocalCursorIfActive();
    };
    // Capture phase ensures middle-click pan starting on Excalidraw's inline `HTMLTextAreaElement`
    // (whose `onpointerdown` calls `stopPropagation()`) is still observed before target phase.
    host?.addEventListener('pointerdown', onHostPointerDown, { capture: true, passive: true });
    host?.addEventListener('pointerleave', onHostPointerLeave, { passive: true });
    host?.addEventListener('wheel', onHostWheel, { passive: true });
    host?.addEventListener('gesturestart', onHostGestureStart, { passive: true });
    host?.addEventListener('gesturechange', onHostGestureChange, { passive: true });
    window.addEventListener('gestureend', onHostGestureEnd, { capture: true, passive: true });
    window.addEventListener('pointermove', onWindowPointerMove, { capture: true, passive: true });
    window.addEventListener('lostpointercapture', onWindowLostPointerCapture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('pointerup', onPointerGestureEnd, { capture: true, passive: true });
    window.addEventListener('pointercancel', onPointerGestureEnd, { capture: true, passive: true });
    window.addEventListener('blur', onWindowBlur);
    return () => {
      host?.removeEventListener('pointerdown', onHostPointerDown, true);
      host?.removeEventListener('pointerleave', onHostPointerLeave);
      host?.removeEventListener('wheel', onHostWheel);
      host?.removeEventListener('gesturestart', onHostGestureStart);
      host?.removeEventListener('gesturechange', onHostGestureChange);
      window.removeEventListener('gestureend', onHostGestureEnd, true);
      window.removeEventListener('pointermove', onWindowPointerMove, true);
      window.removeEventListener('lostpointercapture', onWindowLostPointerCapture, true);
      window.removeEventListener('pointerup', onPointerGestureEnd, true);
      window.removeEventListener('pointercancel', onPointerGestureEnd, true);
      window.removeEventListener('blur', onWindowBlur);
      cancelTouchCursorClearTimer();
    };
  }, [
    getPostGestureFlushScheduler,
    hasPendingPostGestureCollabWork,
    schedulePostDragSync,
  ]);

  const handleApiRef = useCallback(
    (api: ExcalidrawImperativeAPI) => {
      if (apiRef.current === api) return;
      if (apiScrollUnsubRef.current) {
        apiScrollUnsubRef.current();
        apiScrollUnsubRef.current = null;
      }
      apiRef.current = api;
      if (typeof api.onScrollChange === 'function') {
        apiScrollUnsubRef.current = api.onScrollChange((scrollX, scrollY, zoom) => {
          lastScrollViewportRef.current = {
            scrollX,
            scrollY,
            zoom: typeof zoom?.value === 'number' && zoom.value > 0 ? zoom.value : 1,
          };
          // Only schedule an overlay reposition rAF when at least one remote cursor is actually visible
          if (remoteCursorNodesRef.current.size > 0) {
            scheduleRemoteCursorPaintRef.current(false);
          }
        });
      }
      syncExcalidrawCollaborators();
      scheduleRemoteCursorPaintRef.current(true);
    },
    [syncExcalidrawCollaborators]
  );

  const emitOutgoingPointer = useCallback(
    (payload: {
      pointer: { x: number; y: number; tool: 'pointer' | 'laser' };
      button: 'down' | 'up';
    }) => {
      if (!hasRemoteCollaboratorsRef.current || !onPointerUpdateRef.current) return;
      const buttonChanged = payload.button !== lastOutgoingButtonRef.current;
      const appState = apiRef.current?.getAppState();
      const selected = (appState?.selectedElementIds || {}) as Record<string, true>;
      const selectionChanged =
        lastSentSelectedIdsRef.current === null ||
        !areSelectedElementIdsEqual(selected, lastSentSelectedIdsRef.current);
      const prevCoords = lastOutgoingPointerCoordsRef.current;
      if (
        !buttonChanged &&
        !selectionChanged &&
        prevCoords &&
        prevCoords.tool === payload.pointer.tool &&
        Math.abs(payload.pointer.x - prevCoords.x) < 0.5 &&
        Math.abs(payload.pointer.y - prevCoords.y) < 0.5
      ) {
        return;
      }
      lastOutgoingPointerSentAtRef.current = Date.now();
      lastOutgoingButtonRef.current = payload.button;
      lastOutgoingPointerCoordsRef.current = {
        x: payload.pointer.x,
        y: payload.pointer.y,
        tool: payload.pointer.tool,
      };
      lastSentCursorActiveRef.current = true;
      if (selectionChanged) {
        lastSentSelectedIdsRef.current = { ...selected };
      }
      onPointerUpdateRef.current({
        pointer: payload.pointer,
        button: payload.button,
        ...(selectionChanged ? { selectedElementIds: selected } : {}),
      });
    },
    []
  );

  const handlePointerUpdateInternal = useCallback(
    (payload: {
      pointer: { x: number; y: number; tool: 'pointer' | 'laser' };
      button: 'down' | 'up';
    }) => {
      if (!hasRemoteCollaboratorsRef.current || !onPointerUpdateRef.current) return;
      const now = Date.now();
      const gesturing = pointerDownActiveRef.current || isInteractingRef.current;
      const normalizedButton = normalizeOutgoingSketchPointerButton(
        pointerDownActiveRef.current,
        payload.button,
        payload.pointer.tool
      );
      const outgoingPayload =
        normalizedButton === payload.button
          ? payload
          : { pointer: payload.pointer, button: normalizedButton };
      const buttonChanged = normalizedButton !== lastOutgoingButtonRef.current;
      const minIntervalMs =
        outgoingPayload.pointer.tool === 'laser' ? 35 : gesturing ? 90 : 65;
      const elapsed = now - lastOutgoingPointerSentAtRef.current;
      // Short-circuit high-frequency raw pointermove bursts BEFORE calling getAppState() or
      // allocating objects, while scheduling one trailing flush so the cursor's final resting
      // position always lands accurately on teammates' screens!
      if (!buttonChanged && elapsed < minIntervalMs) {
        pendingOutgoingPointerRef.current = outgoingPayload;
        if (!outgoingPointerTimerRef.current && mountedRef.current) {
          outgoingPointerTimerRef.current = setTimeout(() => {
            outgoingPointerTimerRef.current = null;
            const pending = pendingOutgoingPointerRef.current;
            pendingOutgoingPointerRef.current = null;
            if (pending && mountedRef.current) {
              emitOutgoingPointer(pending);
            }
          }, Math.max(10, minIntervalMs - elapsed));
        }
        return;
      }
      if (outgoingPointerTimerRef.current) {
        clearTimeout(outgoingPointerTimerRef.current);
        outgoingPointerTimerRef.current = null;
      }
      pendingOutgoingPointerRef.current = null;
      emitOutgoingPointer(outgoingPayload);
    },
    [emitOutgoingPointer]
  );

  const handleChange = useCallback(
    (elements: readonly unknown[], appState: AppState, files: BinaryFiles) => {
      let appliedDeferredFit: SketchViewportState | null = null;
      if (!appState.isLoading) {
        isSceneReadyRef.current = true;
        const queued = pendingExternalSceneRef.current;
        if (queued) {
          pendingExternalSceneRef.current = null;
          if (queued.rev !== resolvedInitialRevRef.current && apiRef.current) {
            applyExternalScene(apiRef.current, queued.scene);
            return;
          }
        }
        if (needsViewportFitRef.current) {
          appliedDeferredFit = fitVisibleCanvasIfNeeded();
        }
        if (!appliedDeferredFit && !needsViewportFitRef.current && !canvasViewportReadyRef.current) {
          canvasViewportReadyRef.current = true;
          setCanvasViewportReady(true);
        }
      }

      if (appState.contextMenu) {
        apiRef.current?.updateScene({
          appState: { contextMenu: null },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      }

      if (readOnlyRef.current || applyingRemoteOpsRef.current) return;

      const rawAppState = appState as unknown as Record<string, unknown>;
      const isInteracting = isExcalidrawInteracting(rawAppState);
      isInteractingRef.current = isInteracting;
      const currentSceneNonce = (apiRef.current as ExcalidrawApiWithNonce | null)?.getSceneNonce?.();
      if (
        !pendingInitialHydrationRef.current &&
        elements === lastElementsArrayRef.current &&
        typeof currentSceneNonce === 'number' &&
        currentSceneNonce === lastSceneNonceRef.current
      ) {
        if (
          pendingRawSceneRef.current &&
          !isInteracting &&
          !pointerDownActiveRef.current &&
          !sceneSyncTimerRef.current
        ) {
          schedulePostDragSync(180);
        }
        return;
      }
      lastElementsArrayRef.current = elements;
      if (typeof currentSceneNonce === 'number') {
        lastSceneNonceRef.current = currentSceneNonce;
      }
      const signature = computeLiveElementSignature(elements);
      if (
        pendingRawSceneRef.current &&
        !isInteracting &&
        !pointerDownActiveRef.current &&
        signature === lastSignatureRef.current &&
        !sceneSyncTimerRef.current
      ) {
        schedulePostDragSync(180);
      }
      if (signature === lastSignatureRef.current) return;

      const isInitialSync = pendingInitialHydrationRef.current;
      pendingInitialHydrationRef.current = false;
      lastSignatureRef.current = signature;

      if (hasRemoteCollaboratorsRef.current && onLiveElementsDeltaRef.current && !isInitialSync) {
        scheduleCollabDeltaBroadcast(elements, isInteracting || pointerDownActiveRef.current);
      }

      if (isInitialSync) {
        const retainedElements = retainLivePlusRecentTombstones(elements);
        pendingRawSceneRef.current = null;
        if (sceneSyncTimerRef.current) {
          clearTimeout(sceneSyncTimerRef.current);
          sceneSyncTimerRef.current = null;
        }
        const sanitizedAppState = sanitizeExcalidrawAppState(
          appliedDeferredFit ? { ...rawAppState, ...appliedDeferredFit } : rawAppState
        );
        lastVisualAppStateSigRef.current = computeVisualAppStateSignature(sanitizedAppState);
        lastCollabVersionMapRef.current = buildElementVersionMap(retainedElements);
        const nextScene: ExcalidrawSketchScene = {
          elements: retainedElements,
          appState: sanitizedAppState,
          files: files as unknown as Record<string, unknown>,
        };
        latestSceneRef.current = nextScene;
        setElementCount(countLiveElements(retainedElements));
        onSceneChangeRef.current?.(nextScene, { isInitialSync: true });
        return;
      }

      // Local edit supersedes any pending debounced remote host sync so a stale remote snapshot
      // can NEVER flush mid-drag and trigger `applyExternalScene` against our active edit!
      if (remoteHostSyncTimerRef.current) {
        clearTimeout(remoteHostSyncTimerRef.current);
        remoteHostSyncTimerRef.current = null;
      }
      pendingRemoteHostSyncRef.current = false;

      userEditedSinceFitRef.current = true;
      dirtyRef.current = true;
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      pendingRawSceneRef.current = {
        elements,
        rawAppState,
        files: files as unknown as Record<string, unknown>,
        appliedDeferredFit,
      };

      // During an active continuous pointer drag/resize/rotate/draw gesture, perform ZERO React
      // state updates and ZERO mid-drag host-sync timers so every drag frame stays 100% stutter-free.
      if (isInteracting || pointerDownActiveRef.current) {
        if (sceneSyncTimerRef.current) {
          clearTimeout(sceneSyncTimerRef.current);
          sceneSyncTimerRef.current = null;
        }
        return;
      }

      if (onSaveRef.current) {
        setAutoSaveState((curr) => (curr === 'dirty' ? curr : 'dirty'));
      }
      setElementCount(countLiveElements(elements));

      schedulePostDragSync(180);
    },
    [
      applyExternalScene,
      fitVisibleCanvasIfNeeded,
      scheduleCollabDeltaBroadcast,
      schedulePostDragSync,
    ]
  );

  const insertWireframeStamp = (kind: 'desktop' | 'mobile' | 'card-grid') => {
    if (readOnlyRef.current) return;
    const api = apiRef.current;
    if (!api) return;
    needsViewportFitRef.current = false;
    userEditedSinceFitRef.current = true;
    initialFittedViewportRef.current = null;
    setCanvasViewportReady(true);
    const existingAll = retainLivePlusRecentTombstones(api.getSceneElementsIncludingDeleted());
    const existing = filterLiveElements(existingAll);
    const offsetX = 110 + (existing.length % 4) * 40;
    const offsetY = 70 + (existing.length % 3) * 30;

    const skeletons =
      kind === 'mobile'
        ? [
            { type: 'rectangle', x: offsetX, y: offsetY, width: 290, height: 540, roundness: { type: 3 }, strokeColor: '#1e1e1e', backgroundColor: '#ffffff', fillStyle: 'solid' },
            { type: 'rectangle', x: offsetX + 16, y: offsetY + 20, width: 258, height: 42, strokeColor: '#404040', backgroundColor: '#f5f5f4', fillStyle: 'solid', label: { text: tx('顶部栏 / 标题', 'Top Bar / Title') } },
            { type: 'rectangle', x: offsetX + 16, y: offsetY + 78, width: 258, height: 130, strokeColor: '#404040', label: { text: tx('主视觉 / 核心卡片', 'Hero / Primary Card') } },
            { type: 'rectangle', x: offsetX + 16, y: offsetY + 226, width: 258, height: 220, strokeColor: '#737373', label: { text: tx('内容列表 / 交互区', 'Content List / Main Area') } },
            { type: 'rectangle', x: offsetX + 16, y: offsetY + 464, width: 258, height: 52, strokeColor: '#404040', backgroundColor: '#fafaf9', fillStyle: 'solid', label: { text: tx('底部导航', 'Bottom Nav') } },
          ]
        : kind === 'card-grid'
          ? [
              { type: 'rectangle', x: offsetX, y: offsetY, width: 240, height: 420, strokeColor: '#1e1e1e', backgroundColor: '#f8f8f7', fillStyle: 'solid', label: { text: tx('主列表栏', 'Master List') } },
              { type: 'rectangle', x: offsetX + 256, y: offsetY, width: 420, height: 420, strokeColor: '#1e1e1e', backgroundColor: '#ffffff', fillStyle: 'solid', label: { text: tx('右侧详情与操作区', 'Detail & Actions Pane') } },
            ]
          : [
              { type: 'rectangle', x: offsetX, y: offsetY, width: 720, height: 460, roundness: { type: 3 }, strokeColor: '#1e1e1e', backgroundColor: '#ffffff', fillStyle: 'solid' },
              { type: 'rectangle', x: offsetX, y: offsetY, width: 168, height: 460, strokeColor: '#525252', backgroundColor: '#f8f8f7', fillStyle: 'solid', label: { text: tx('侧边导航', 'Sidebar Nav') } },
              { type: 'rectangle', x: offsetX + 188, y: offsetY + 22, width: 510, height: 46, strokeColor: '#525252', label: { text: tx('顶栏筛选与主操作', 'Filter & Actions Bar') } },
              { type: 'rectangle', x: offsetX + 188, y: offsetY + 84, width: 510, height: 352, strokeColor: '#737373', label: { text: tx('核心内容与交互区', 'Main Content Area') } },
            ];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const converted = convertToExcalidrawElements(skeletons as any);
    const mergedRaw =
      existingAll.length > 0
        ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (restoreElements([...existingAll, ...converted] as any, null) as typeof converted)
        : converted;
    api.updateScene({ elements: mergedRaw });
    const merged = retainLivePlusRecentTombstones(api.getSceneElementsIncludingDeleted());
    api.scrollToContent(converted, { fitToContent: false });
    const sanitizedAppState = sanitizeExcalidrawAppState(
      api.getAppState() as unknown as Record<string, unknown>
    );
    const nextScene: ExcalidrawSketchScene = {
      elements: merged,
      appState: sanitizedAppState,
      files: api.getFiles() as unknown as Record<string, unknown>,
    };
    lastSignatureRef.current = computeElementsSignature(merged);
    lastElementsArrayRef.current = api.getSceneElementsIncludingDeleted();
    lastSceneNonceRef.current = (api as ExcalidrawApiWithNonce).getSceneNonce?.() ?? null;
    lastVisualAppStateSigRef.current = computeVisualAppStateSignature(sanitizedAppState);
    pendingCollabScanElementsRef.current = null;
    pendingCollabScanGesturingRef.current = false;
    const stampChanged = computeChangedElementsForCollab(lastCollabVersionMapRef.current, merged);
    if (stampChanged.length > 0) {
      onLiveElementsDeltaRef.current?.({
        elements: stampChanged.map((item) => item.element),
      });
    }
    if (remoteCursorNodesRef.current.size > 0) {
      scheduleRemoteCursorPaintRef.current(false);
    }
    if (remoteHostSyncTimerRef.current) {
      clearTimeout(remoteHostSyncTimerRef.current);
      remoteHostSyncTimerRef.current = null;
    }
    pendingRemoteHostSyncRef.current = false;
    pendingRawSceneRef.current = null;
    if (sceneSyncTimerRef.current) {
      clearTimeout(sceneSyncTimerRef.current);
      sceneSyncTimerRef.current = null;
    }
    latestSceneRef.current = nextScene;
    setElementCount(countLiveElements(merged));
    onSceneChangeRef.current?.(nextScene, { isInitialSync: false });
    scheduleAutoSave(nextScene);
  };

  const handleSaveNow = useCallback(async () => {
    if (readOnlyRef.current || !onSaveRef.current) return;
    if (sceneSyncTimerRef.current) {
      clearTimeout(sceneSyncTimerRef.current);
      sceneSyncTimerRef.current = null;
    }
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (pendingRawSceneRef.current) {
      const nextScene = materializePendingScene();
      onSceneChangeRef.current?.(nextScene, { isInitialSync: false });
    }
    dirtyRef.current = false;
    if (mountedRef.current) setAutoSaveState('saving');
    try {
      await onSaveRef.current(latestSceneRef.current, { auto: false });
      if (mountedRef.current) {
        setAutoSaveState('saved');
        scheduleSavedBadgeClear();
      }
    } catch {
      dirtyRef.current = true;
      if (mountedRef.current) setAutoSaveState('dirty');
    }
  }, [materializePendingScene, scheduleSavedBadgeClear]);

  // Intercept secondary-button / macOS Ctrl+Click / contextmenu events on `window` in capture
  // phase (registered on mount BEFORE Excalidraw's lazy textWysiwyg window capture listener)
  // so right-clicks inside the sketch canvas never close or corrupt inline text editing, while
  // tracking pointerId/button so chorded drags (left down -> right down -> left up -> right up)
  // still deliver pointerup and finish cleanly.
  useEffect(() => {
    const isInsideSketchRoot = (target: EventTarget | null): boolean => {
      const root = sketchRootRef.current;
      return Boolean(root && target instanceof Node && root.contains(target));
    };

    const onWindowContextMenuCapture = (event: MouseEvent) => {
      if (!isInsideSketchRoot(event.target)) return;
      lastWindowCheckedEventRef.current = event;
      rightClickController.handleContextMenu(event, { stopImmediate: true });
    };
    const onWindowPointerDownCapture = (event: PointerEvent) => {
      if (!isInsideSketchRoot(event.target)) return;
      lastWindowCheckedEventRef.current = event;
      rightClickController.handlePointerDown(event, { stopImmediate: true });
    };
    const onWindowPointerUpCapture = (event: PointerEvent) => {
      if (!isInsideSketchRoot(event.target)) return;
      lastWindowCheckedEventRef.current = event;
      rightClickController.handlePointerUp(event, { stopImmediate: true });
    };
    const onWindowPointerCancelCapture = (event: PointerEvent) => {
      if (!isInsideSketchRoot(event.target)) return;
      lastWindowCheckedEventRef.current = event;
      rightClickController.handlePointerCancel(event, { stopImmediate: true });
    };
    const onWindowMouseDownCapture = (event: MouseEvent) => {
      if (!isInsideSketchRoot(event.target)) return;
      lastWindowCheckedEventRef.current = event;
      rightClickController.handleMouseDown(event, { stopImmediate: true });
    };
    const onWindowMouseUpCapture = (event: MouseEvent) => {
      if (!isInsideSketchRoot(event.target)) return;
      lastWindowCheckedEventRef.current = event;
      rightClickController.handleMouseUp(event, { stopImmediate: true });
    };
    const onWindowAuxClickCapture = (event: MouseEvent) => {
      if (!isInsideSketchRoot(event.target)) return;
      lastWindowCheckedEventRef.current = event;
      rightClickController.handleAuxClick(event, { stopImmediate: true });
    };

    // Clean up tracked state if a blocked secondary gesture is released outside the sketch root
    const onWindowPointerEndBubble = (event: PointerEvent) => {
      rightClickController.releaseTrackedPointer(event.pointerId);
    };
    const onWindowMouseUpBubble = (event: MouseEvent) => {
      rightClickController.releaseTrackedMouseButton(event.button);
    };
    const onWindowBlur = () => {
      rightClickController.reset();
    };

    window.addEventListener('contextmenu', onWindowContextMenuCapture, true);
    window.addEventListener('pointerdown', onWindowPointerDownCapture, true);
    window.addEventListener('pointerup', onWindowPointerUpCapture, true);
    window.addEventListener('pointercancel', onWindowPointerCancelCapture, true);
    window.addEventListener('mousedown', onWindowMouseDownCapture, true);
    window.addEventListener('mouseup', onWindowMouseUpCapture, true);
    window.addEventListener('auxclick', onWindowAuxClickCapture, true);
    window.addEventListener('pointerup', onWindowPointerEndBubble, false);
    window.addEventListener('pointercancel', onWindowPointerEndBubble, false);
    window.addEventListener('mouseup', onWindowMouseUpBubble, false);
    window.addEventListener('blur', onWindowBlur);

    return () => {
      window.removeEventListener('contextmenu', onWindowContextMenuCapture, true);
      window.removeEventListener('pointerdown', onWindowPointerDownCapture, true);
      window.removeEventListener('pointerup', onWindowPointerUpCapture, true);
      window.removeEventListener('pointercancel', onWindowPointerCancelCapture, true);
      window.removeEventListener('mousedown', onWindowMouseDownCapture, true);
      window.removeEventListener('mouseup', onWindowMouseUpCapture, true);
      window.removeEventListener('auxclick', onWindowAuxClickCapture, true);
      window.removeEventListener('pointerup', onWindowPointerEndBubble, false);
      window.removeEventListener('pointercancel', onWindowPointerEndBubble, false);
      window.removeEventListener('mouseup', onWindowMouseUpBubble, false);
      window.removeEventListener('blur', onWindowBlur);
      rightClickController.reset();
    };
  }, [rightClickController]);

  // React capture handlers also cover Excalidraw React portals (e.g. .excalidraw-modal-container on document.body)
  // while skipping events inside `sketchRootRef` already inspected by the window capture listeners above.
  const handleSketchContextMenuCapture = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.nativeEvent === lastWindowCheckedEventRef.current) return;
      rightClickController.handleContextMenu(event);
    },
    [rightClickController]
  );
  const handleSketchPointerDownCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.nativeEvent === lastWindowCheckedEventRef.current) return;
      rightClickController.handlePointerDown(event);
    },
    [rightClickController]
  );
  const handleSketchPointerUpCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.nativeEvent === lastWindowCheckedEventRef.current) return;
      rightClickController.handlePointerUp(event);
    },
    [rightClickController]
  );
  const handleSketchPointerCancelCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.nativeEvent === lastWindowCheckedEventRef.current) return;
      rightClickController.handlePointerCancel(event);
    },
    [rightClickController]
  );
  const handleSketchMouseDownCapture = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.nativeEvent === lastWindowCheckedEventRef.current) return;
      rightClickController.handleMouseDown(event);
    },
    [rightClickController]
  );
  const handleSketchMouseUpCapture = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.nativeEvent === lastWindowCheckedEventRef.current) return;
      rightClickController.handleMouseUp(event);
    },
    [rightClickController]
  );
  const handleSketchAuxClickCapture = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.nativeEvent === lastWindowCheckedEventRef.current) return;
      rightClickController.handleAuxClick(event);
    },
    [rightClickController]
  );

  // Cmd/Ctrl+S shortcut inside Sketch stage
  useEffect(() => {
    if (readOnly) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSaveNow();
      } else if (e.key === 'Escape') {
        setConfirmClear(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [readOnly, handleSaveNow]);

  const exportSketchPng = useCallback(async (): Promise<{
    pngBase64: string;
    elementCount: number;
  } | null> => {
    const api = apiRef.current;
    if (!api) return null;
    const elements = api.getSceneElements().filter((el) => !el.isDeleted);
    if (!elements.length) return null;
    const blob = await exportToBlob({
      elements,
      appState: {
        ...api.getAppState(),
        exportWithDarkMode: false,
        exportBackground: true,
      },
      files: api.getFiles(),
      mimeType: 'image/png',
    });

    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to encode sketch PNG'));
      reader.readAsDataURL(blob);
    });
    return { pngBase64: base64, elementCount: countLiveElements(elements) };
  }, []);

  useEffect(() => {
    if (!onReadyExporter) return;
    onReadyExporter({
      exportSketchPng,
      getLatestScene: () => readLatestScene(),
      markClean: () => {
        if (sceneSyncTimerRef.current) {
          clearTimeout(sceneSyncTimerRef.current);
          sceneSyncTimerRef.current = null;
        }
        pendingRawSceneRef.current = null;
        if (autoSaveTimerRef.current) {
          clearTimeout(autoSaveTimerRef.current);
          autoSaveTimerRef.current = null;
        }
        dirtyRef.current = false;
      },
      flushAutoSave: () => flushDirtySketch(false),
      applyRemoteSketchOps,
    });
    return () => onReadyExporter(null);
  }, [onReadyExporter, exportSketchPng, flushDirtySketch, readLatestScene, applyRemoteSketchOps]);

  const handleExportToAgent = async () => {
    if (!onSendSketchToAgent || exportingPng || sendingToAgent) return;
    flushPendingSceneSync({ scheduleSave: false });
    setExportingPng(true);
    try {
      const exported = await exportSketchPng();
      if (!exported) return;
      // Clear local PNG encoding spinner before awaiting the cloud Agent stream so label flips to "AI 转换原型中..."
      setExportingPng(false);
      await onSendSketchToAgent(exported);
    } finally {
      setExportingPng(false);
    }
  };

  const handleClear = () => {
    if (readOnlyRef.current) return;
    const api = apiRef.current;
    if (!api) return;
    needsViewportFitRef.current = false;
    userEditedSinceFitRef.current = true;
    initialFittedViewportRef.current = null;
    hasLiveFittedElementsRef.current = false;
    setCanvasViewportReady(true);
    const empty = emptySketchScene();
    const emptyVisual = extractCanvasVisualAppState(empty.appState);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    api.updateScene({ elements: [], appState: emptyVisual as any });
    pendingRawSceneRef.current = null;
    if (sceneSyncTimerRef.current) {
      clearTimeout(sceneSyncTimerRef.current);
      sceneSyncTimerRef.current = null;
    }
    latestSceneRef.current = empty;
    lastSignatureRef.current = '';
    lastElementsArrayRef.current = api.getSceneElementsIncludingDeleted();
    lastSceneNonceRef.current = (api as ExcalidrawApiWithNonce).getSceneNonce?.() ?? null;
    lastCollabVersionMapRef.current = new Map();
    pendingCollabScanElementsRef.current = null;
    pendingCollabScanGesturingRef.current = false;
    pendingCollabElementsRef.current.clear();
    slimmedCollabElementIdsRef.current.clear();
    pendingRemoteElementsRef.current.clear();
    pendingRemoteAppStateVisualRef.current = undefined;
    if (remoteOpsFlushTimerRef.current) {
      clearTimeout(remoteOpsFlushTimerRef.current);
      remoteOpsFlushTimerRef.current = null;
    }
    if (remoteOpsRafRef.current !== null) {
      cancelAnimationFrame(remoteOpsRafRef.current);
      remoteOpsRafRef.current = null;
    }
    if (remoteHostSyncTimerRef.current) {
      clearTimeout(remoteHostSyncTimerRef.current);
      remoteHostSyncTimerRef.current = null;
    }
    pendingRemoteHostSyncRef.current = false;
    lastVisualAppStateSigRef.current = computeVisualAppStateSignature(emptyVisual);
    pendingInitialHydrationRef.current = false;
    setElementCount(0);
    setConfirmClear(false);
    onLiveElementsDeltaRef.current?.({ elements: [], replaceAll: true });
    onSceneChangeRef.current?.(empty, { isInitialSync: false });
    scheduleAutoSave(empty, { replaceAll: true });
  };

  const hasContent = elementCount > 0;
  const hostBgColor = String(
    extractCanvasVisualAppState(scene.appState).viewBackgroundColor || '#ffffff'
  );

  return (
    <div
      ref={sketchRootRef}
      className="relative isolate flex h-full w-full flex-col overflow-clip rounded-[8px] border border-black/[0.08] bg-white"
      style={{ contain: 'layout style paint', overscrollBehavior: 'none' }}
      onContextMenuCapture={handleSketchContextMenuCapture}
      onPointerDownCapture={handleSketchPointerDownCapture}
      onPointerUpCapture={handleSketchPointerUpCapture}
      onPointerCancelCapture={handleSketchPointerCancelCapture}
      onMouseDownCapture={handleSketchMouseDownCapture}
      onMouseUpCapture={handleSketchMouseUpCapture}
      onAuxClickCapture={handleSketchAuxClickCapture}
    >
      {/* Quiet Wireframe Stamp Bar */}
      <div
        data-hidesign-top-region="sketch-stamp-bar"
        className="z-10 flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-[#fafaf9] px-3 py-1.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 whitespace-nowrap font-mono text-[11px] text-[#8e8d87]">
            {tx(`草图画布 (${elementCount})`, `Sketch Canvas (${elementCount})`)}
          </span>
          {readOnly ? (
            <span className="whitespace-nowrap rounded bg-black/[0.06] px-1.5 py-0.5 text-[10.5px] text-[#57554e]">
              {tx('只读预览', 'Read-only')}
            </span>
          ) : (
            <>
              <button
                type="button"
                onClick={() => insertWireframeStamp('desktop')}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.09] bg-white px-2 py-1 text-[11px] text-[#3d3d3a] hover:border-black/[0.25] hover:text-[#141413]"
              >
                <LayoutTemplate className="h-3.5 w-3.5" /> {tx('桌面框架', 'Desktop Frame')}
              </button>
              <button
                type="button"
                onClick={() => insertWireframeStamp('mobile')}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.09] bg-white px-2 py-1 text-[11px] text-[#3d3d3a] hover:border-black/[0.25] hover:text-[#141413]"
              >
                <Smartphone className="h-3.5 w-3.5" /> {tx('移动框架', 'Mobile Frame')}
              </button>
              <button
                type="button"
                onClick={() => insertWireframeStamp('card-grid')}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.09] bg-white px-2 py-1 text-[11px] text-[#3d3d3a] hover:border-black/[0.25] hover:text-[#141413]"
              >
                <Square className="h-3.5 w-3.5" /> {tx('双栏布局', 'Split Layout')}
              </button>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!readOnly && autoSaveState !== 'idle' && (
            <span className="whitespace-nowrap text-[11px] text-[#8e8d87]">
              {autoSaveState === 'dirty'
                ? tx('待自动保存', 'Unsaved')
                : autoSaveState === 'saving'
                  ? tx('保存中...', 'Saving...')
                  : tx('已自动保存', 'Auto-saved')}
            </span>
          )}
          {!readOnly && hasContent && !confirmClear && (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.09] bg-white px-2.5 py-1 text-[11px] text-[#666560] hover:border-red-300 hover:text-red-600"
            >
              <Trash2 className="h-3 w-3" /> {tx('清空', 'Clear')}
            </button>
          )}
          {!readOnly && hasContent && confirmClear && (
            <div className="inline-flex items-center gap-1 whitespace-nowrap rounded-[6px] border border-red-200 bg-red-50 px-2 py-0.5 text-[11px]">
              <span className="text-red-700">{tx('确认清空画布？', 'Clear canvas?')}</span>
              <button
                type="button"
                onClick={handleClear}
                className="rounded bg-red-600 px-1.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-red-700"
              >
                {tx('确定', 'Clear')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="rounded px-1 py-0.5 text-[10.5px] text-[#666560] hover:bg-black/[0.05]"
              >
                {tx('取消', 'Cancel')}
              </button>
            </div>
          )}
          {!readOnly && onSave && (
            <button
              type="button"
              onClick={handleSaveNow}
              disabled={saving || autoSaveState === 'saving'}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.09] bg-white px-2.5 py-1 text-[11px] font-medium text-[#3d3d3a] hover:border-black/[0.25]"
            >
              {autoSaveState === 'saved' ? (
                <>
                  <Check className="h-3 w-3 text-[#15803d]" /> {tx('已存快照', 'Snapshot Saved')}
                </>
              ) : saving ? (
                tx('保存中...', 'Saving...')
              ) : (
                tx('保存草图快照', 'Save Snapshot')
              )}
            </button>
          )}
          {!readOnly && !hideSendToAgentButton && onSendSketchToAgent && (
            <button
              type="button"
              onClick={handleExportToAgent}
              disabled={!hasContent || sendingToAgent || exportingPng}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[6px] bg-[#141413] px-3 py-1 text-[11.5px] font-medium text-white transition hover:bg-[#2b2b28] disabled:opacity-40"
            >
              {(sendingToAgent || exportingPng) && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>
                {exportingPng
                  ? tx('导出草图中...', 'Exporting...')
                  : sendingToAgent
                    ? tx('转换原型中...', 'Converting...')
                    : tx('转为可交互原型', 'Build Prototype')}
              </span>
              {!sendingToAgent && !exportingPng && <ArrowRight className="h-3 w-3" />}
            </button>
          )}
        </div>
      </div>

      {/* Real Excalidraw Infinite Canvas */}
      <div
        ref={canvasHostRef}
        className="relative flex-1 min-h-[300px] overflow-clip"
        data-hidesign-sketch-host="true"
        style={{ backgroundColor: hostBgColor, contain: 'layout style paint', overscrollBehavior: 'none' }}
      >
        {!canvasViewportReady && backdropToken && (
          <div
            aria-hidden="true"
            data-hidesign-sketch-backdrop="true"
            data-sketch-project-id={backdropProjectId || ''}
            data-sketch-rev={backdropRevision || sceneRevision || ''}
            data-sketch-token={backdropToken}
            className="pointer-events-none absolute inset-0"
          />
        )}
        <div
          ref={snappedCanvasWrapperRef}
          className="relative h-full w-full"
          style={{
            opacity: canvasViewportReady ? 1 : 0,
            pointerEvents: canvasViewportReady ? 'auto' : 'none',
          }}
        >
          <MemoizedExcalidrawSurface
            excalidrawAPI={handleApiRef}
            initialData={resolveInitialData}
            onChange={handleChange}
            isCollaborating={hasRemoteCollaborators}
            onPointerUpdate={
              hasRemoteCollaborators && onPointerUpdate ? handlePointerUpdateInternal : undefined
            }
            viewModeEnabled={readOnly}
            langCode={isEn ? 'en' : 'zh-CN'}
          />
          <div
            ref={remoteCursorsLayerRef}
            aria-hidden="true"
            data-hidesign-sketch-cursors="true"
            className="pointer-events-none absolute inset-0 z-[3] overflow-clip"
            style={{ contain: 'layout style' }}
          />
        </div>
      </div>
    </div>
  );
});
HiDesignSketchCanvas.displayName = 'HiDesignSketchCanvas';
