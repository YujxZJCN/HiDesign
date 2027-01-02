'use client';

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Eye,
  Home,
  Link2Off,
  Maximize2,
  Minus,
  Monitor,
  MousePointerClick,
  Plus,
  RotateCcw,
  Smartphone,
  Tablet,
  Wand2,
} from 'lucide-react';
import {
  analyzePrototypeFlowGraph,
  getTweaksThemePolarity,
  isPrototypeDesignSystemOverridden,
  resolveEffectiveThemePolarity,
  type DesignTweaks,
  type ProjectRecord,
  type PrototypeFlowEdge,
  type PrototypeFlowGraph,
  type PrototypeFlowNode,
  type PrototypeFlowViewportPreset,
  type PrototypeViewState,
  type ThemePolarity,
  type WorkspaceBrandAssetRecord,
} from '@hidesign/shared';
import type { PreInlinedResourceEntry } from '@hidesign/open-design-kit/preview-runtime';
import { buildExplicitTweaksCss } from '../../lib/exporters';
import {
  isParentFontCacheHydrating,
  prewarmWebFontsForHtml,
} from '../../lib/parentFontCache';
import {
  buildPrototypeThumbnailSrcDoc,
  buildThumbnailLiveEnvSyncPayload,
  isDarkHtmlSrcDoc,
} from '../../lib/thumbnailScale';
import { RawText, useI18n } from '../../lib/i18n';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface PrototypeFlowCanvasProps {
  project: ProjectRecord;
  activeFilePath: string;
  tokensCss: string;
  brandFontCss?: string;
  brandAssets?: readonly WorkspaceBrandAssetRecord[];
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  tokensPending?: boolean;
  tweaks?: DesignTweaks;
  themePolarity?: ThemePolarity;
  viewState?: PrototypeViewState;
  viewportPreset?: PrototypeFlowViewportPreset;
  initialStore?: Record<string, unknown>;
  canWriteProject?: boolean;
  isLiveModel?: boolean;
  agentBusy?: boolean;
  active?: boolean;
  safeInsets?: { left?: number; right?: number };
  suspendGlobalShortcuts?: boolean;
  onSelectScreen: (filePath: string, openDirectEdit?: boolean) => void;
  onCreateBrokenLinkScreen?: (
    targetFilePath: string,
    fromFilePath: string,
    generateWithAi: boolean
  ) => void;
  onExitFlowCanvas?: () => void;
}

const MIN_ZOOM = 0.22;
const MAX_ZOOM = 1.6;
const MAX_AUTO_FIT_ZOOM = 1.05;
const CARD_HEADER_HEIGHT = 38;
const FLOW_SESSION_CACHE_LIMIT = 24;
const MAX_CONCURRENT_FLOW_OOPIFS = 16;

export type RoutedFlowEdgeKind =
  | 'vertical-adjacent'
  | 'vertical-bypass'
  | 'top-arch'
  | 'bottom-arch'
  | 'horizontal-direct';

export interface RoutedFlowEdge {
  edge: PrototypeFlowEdge;
  kind: RoutedFlowEdgeKind;
  corridorSpanX: number;
  pathD: string;
  startX: number;
  startY: number;
  labelX: number;
  labelY: number;
  isReturn: boolean;
  boundsMinX: number;
  boundsMaxX: number;
  boundsMinY: number;
  boundsMaxY: number;
  archCeilingY?: number;
  archFloorY?: number;
}

interface FlowScopeSession {
  zoom: number;
  pan: { x: number; y: number };
  customPositions: Record<string, { x: number; y: number }>;
  userAdjustedCamera: boolean;
  containerW: number;
  containerH: number;
  lastActiveFilePath: string;
}

const flowSessionCache = new Map<string, FlowScopeSession>();

function saveFlowScopeSession(scopeKey: string, session: FlowScopeSession): void {
  if (flowSessionCache.has(scopeKey)) {
    flowSessionCache.delete(scopeKey);
  } else if (flowSessionCache.size >= FLOW_SESSION_CACHE_LIMIT) {
    const oldest = flowSessionCache.keys().next().value;
    if (oldest !== undefined) flowSessionCache.delete(oldest);
  }
  flowSessionCache.set(scopeKey, session);
}

export interface PrewarmFlowCanvasOptions {
  project: ProjectRecord;
  tokensCss: string;
  brandFontCss?: string;
  brandAssets?: readonly WorkspaceBrandAssetRecord[];
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  tokensPending?: boolean;
  tweaks?: DesignTweaks;
  themePolarity?: ThemePolarity;
  viewState?: PrototypeViewState;
  viewportPreset?: PrototypeFlowViewportPreset;
  initialStore?: Record<string, unknown>;
  locale?: 'zh' | 'en';
}

/**
 * Low-priority idle pre-warmer for Stage 3 Normal View: pre-computes the flow graph and populates
 * `buildPrototypeThumbnailSrcDoc` LRU entries 1 screen per idle slice so clicking `全景流` hits
 * warm O(1) caches in <1ms without competing with active user interaction.
 */
export function schedulePrototypeFlowCanvasPrewarm(opts: PrewarmFlowCanvasOptions): () => void {
  if (typeof window === 'undefined') return () => undefined;
  let cancelled = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let idleId: number | null = null;

  const ric = (
    window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    }
  ).requestIdleCallback;
  const cic = (
    window as Window & {
      cancelIdleCallback?: (id: number) => void;
    }
  ).cancelIdleCallback;

  const scheduleStep = (fn: () => void, delayMs: number) => {
    if (cancelled) return;
    timerId = setTimeout(() => {
      timerId = null;
      if (cancelled) return;
      if (typeof ric === 'function') {
        idleId = ric(
          () => {
            idleId = null;
            if (!cancelled) fn();
          },
          { timeout: 600 }
        );
      } else {
        fn();
      }
    }, delayMs);
  };

  scheduleStep(() => {
    const graph = analyzePrototypeFlowGraph(opts.project, {
      viewport: opts.viewportPreset || 'auto',
    });
    const realNodes = graph.nodes.filter((n) => !n.isBrokenGhost);
    if (realNodes.length === 0) return;
    const combinedTokensCss = [opts.tokensCss, opts.brandFontCss || ''].filter(Boolean).join('\n');
    const allowExternalAssets = Boolean(
      opts.project.productGraph.prototypeConfig?.allowExternalAssets
    );
    const effectiveTweaks = opts.tweaks ?? opts.project.productGraph.tweaks;
    const designSystemOverride = isPrototypeDesignSystemOverridden(opts.project);
    const explicitTweaksCss = buildExplicitTweaksCss(
      effectiveTweaks || { densityScale: 1, fontMood: 'design-system', darkMode: false },
      combinedTokensCss,
      opts.themePolarity,
      { designSystemOverride }
    );
    const storeSample =
      opts.initialStore && Object.keys(opts.initialStore).length > 0
        ? JSON.stringify(opts.initialStore)
        : '';

    const runSrcDocWarmPass = () => {
      if (cancelled) return;
      let index = 0;
      const warmNext = () => {
        if (cancelled || index >= realNodes.length) return;
        const node = realNodes[index];
        index += 1;
        const raw = opts.project.files[node.filePath] || '';
        if (raw) {
          buildPrototypeThumbnailSrcDoc({
            html: raw,
            tokensCss: combinedTokensCss,
            tweaks: effectiveTweaks,
            themePolarity: opts.themePolarity,
            viewState: opts.viewState || 'populated',
            filePath: node.filePath,
            initialStore: opts.initialStore,
            brandAssets: opts.brandAssets,
            locale: opts.locale || 'zh',
            allowExternalAssets,
            designSystemOverride,
            renderProfile: 'flow',
            resourceInlineMap: opts.resourceInlineMap,
          });
        }
        if (index < realNodes.length) {
          scheduleStep(warmNext, 24);
        }
      };
      scheduleStep(warmNext, 16);
    };

    // Proactively warm & deduplicate all screen webfont subsets into synchronous parent RAM + CacheStorage first,
    // then populate `buildPrototypeThumbnailSrcDoc` LRU entries with synchronously inlined `@font-face` rules.
    void prewarmWebFontsForHtml(
      realNodes.map((n) => ({
        html: opts.project.files[n.filePath] || '',
        extraCssList: [explicitTweaksCss, combinedTokensCss],
        extraSampleText: storeSample,
      }))
    )
      .catch(() => undefined)
      .then(() => {
        runSrcDocWarmPass();
      });
  }, 160);

  return () => {
    cancelled = true;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (idleId !== null && typeof cic === 'function') {
      cic(idleId);
      idleId = null;
    }
  };
}

function evalCubicMidpoint(p0: number, p1: number, p2: number, p3: number): number {
  return 0.125 * p0 + 0.375 * p1 + 0.375 * p2 + 0.125 * p3;
}

function estimatePillTextPx(text: string): number {
  let px = 0;
  for (let i = 0; i < text.length; i += 1) {
    px += text.charCodeAt(i) > 255 ? 10.6 : 6.4;
  }
  return Math.ceil(px);
}

export function computeRoutedFlowEdges(
  nodes: readonly PrototypeFlowNode[],
  edges: readonly PrototypeFlowEdge[]
): RoutedFlowEdge[] {
  if (edges.length === 0 || nodes.length === 0) return [];
  const nodeById = new Map<string, PrototypeFlowNode>();
  for (const n of nodes) nodeById.set(n.id, n);

  const pairSet = new Set<string>(edges.map((e) => `${e.fromFilePath}->${e.toFilePath}`));

  interface ClassifiedEdge {
    edge: PrototypeFlowEdge;
    from: PrototypeFlowNode;
    to: PrototypeFlowNode;
    kind: RoutedFlowEdgeKind;
    fromCx: number;
    fromCy: number;
    toCx: number;
    toCy: number;
    obstructingNodes: PrototypeFlowNode[];
    fromBlockedSameCol: boolean;
    toBlockedSameCol: boolean;
  }

  const hasSameColumnNeighbor = (
    target: PrototypeFlowNode,
    direction: 'above' | 'below',
    ignoreId: string
  ): boolean => {
    const tCx = target.x + target.width / 2;
    return nodes.some((other) => {
      if (other.id === target.id || other.id === ignoreId) return false;
      const oCx = other.x + other.width / 2;
      if (Math.abs(oCx - tCx) >= Math.min(target.width, other.width) * 0.65) return false;
      if (direction === 'above') {
        return other.y + other.height <= target.y + 24;
      }
      return other.y >= target.y + target.height - 24;
    });
  };

  const classified: ClassifiedEdge[] = [];
  for (const edge of edges) {
    const from = nodeById.get(edge.fromFilePath);
    const to = nodeById.get(edge.toFilePath);
    if (!from || !to) continue;
    const fromCx = from.x + from.width / 2;
    const fromCy = from.y + from.height / 2;
    const toCx = to.x + to.width / 2;
    const toCy = to.y + to.height / 2;
    const minW = Math.min(from.width, to.width);
    const minH = Math.min(from.height, to.height);

    if (Math.abs(toCx - fromCx) < minW * 0.65) {
      // Coincident or overlapping cards (e.g. dragged onto identical coordinates) must loop outside via right bypass,
      // never draw a vertical line backwards through card interiors.
      const verticallyOverlapping =
        Math.abs(toCy - fromCy) < minH * 0.72 ||
        (from.y < to.y + to.height - 8 && from.y + from.height > to.y + 8);
      const minY = Math.min(from.y + from.height, to.y + to.height);
      const maxY = Math.max(from.y, to.y);
      const colLeft = Math.min(from.x, to.x) - 24;
      const colRight = Math.max(from.x + from.width, to.x + to.width) + 24;
      const verticalBlockers = nodes.filter(
        (other) =>
          other.id !== from.id &&
          other.id !== to.id &&
          other.x + other.width > colLeft &&
          other.x < colRight &&
          (verticallyOverlapping
            ? other.y < Math.max(from.y + from.height, to.y + to.height) &&
              other.y + other.height > Math.min(from.y, to.y)
            : other.y + other.height > minY + 8 && other.y < maxY - 8)
      );
      classified.push({
        edge,
        from,
        to,
        kind:
          verticallyOverlapping || verticalBlockers.length > 0
            ? 'vertical-bypass'
            : 'vertical-adjacent',
        fromCx,
        fromCy,
        toCx,
        toCy,
        obstructingNodes: verticalBlockers,
        fromBlockedSameCol: false,
        toBlockedSameCol: false,
      });
      continue;
    }

    const isBack = toCx < fromCx;
    const spanLeft = Math.min(from.x + from.width * 0.25, to.x + to.width * 0.25);
    const spanRight = Math.max(from.x + from.width * 0.75, to.x + to.width * 0.75);
    const approxStartY =
      from.y + CARD_HEADER_HEIGHT + (from.height - CARD_HEADER_HEIGHT) * (isBack ? 0.72 : 0.3);
    const approxEndY =
      to.y + CARD_HEADER_HEIGHT + (to.height - CARD_HEADER_HEIGHT) * (isBack ? 0.72 : 0.3);
    const corridorTop = Math.min(from.y, to.y, approxStartY, approxEndY) - 24;
    const corridorBottom =
      Math.max(from.y + from.height, to.y + to.height, approxStartY, approxEndY) + 24;

    const horizontalBlockers = nodes.filter((other) => {
      if (other.id === from.id || other.id === to.id) return false;
      if (other.x + other.width <= spanLeft + 16 || other.x >= spanRight - 16) return false;
      const ocx = Math.max(
        Math.min(fromCx, toCx),
        Math.min(Math.max(fromCx, toCx), other.x + other.width / 2)
      );
      const denom = toCx - fromCx;
      const t = Math.abs(denom) > 1 ? (ocx - fromCx) / denom : 0.5;
      const lineY = approxStartY + t * (approxEndY - approxStartY);
      return (
        lineY >= other.y - 36 &&
        lineY <= other.y + other.height + 36 &&
        other.y + other.height >= corridorTop &&
        other.y <= corridorBottom
      );
    });

    if (horizontalBlockers.length > 0) {
      const fromAbove = hasSameColumnNeighbor(from, 'above', to.id);
      const fromBelow = hasSameColumnNeighbor(from, 'below', to.id);
      const toAbove = hasSameColumnNeighbor(to, 'above', from.id);
      const toBelow = hasSameColumnNeighbor(to, 'below', from.id);
      const blockedAbove = fromAbove || toAbove;
      const blockedBelow = fromBelow || toBelow;

      // Prefer clear sky (`top-arch`) when a card has a stacked neighbor below it, and clear floor
      // (`bottom-arch`) when a card has a stacked neighbor above it, preventing cross-card collisions.
      let archKind: 'top-arch' | 'bottom-arch';
      if (blockedBelow && !blockedAbove) {
        archKind = 'top-arch';
      } else if (blockedAbove && !blockedBelow) {
        archKind = 'bottom-arch';
      } else {
        archKind = toCx > fromCx ? 'top-arch' : 'bottom-arch';
      }

      classified.push({
        edge,
        from,
        to,
        kind: archKind,
        fromCx,
        fromCy,
        toCx,
        toCy,
        obstructingNodes: horizontalBlockers,
        fromBlockedSameCol: archKind === 'top-arch' ? fromAbove : fromBelow,
        toBlockedSameCol: archKind === 'top-arch' ? toAbove : toBelow,
      });
    } else {
      classified.push({
        edge,
        from,
        to,
        kind: 'horizontal-direct',
        fromCx,
        fromCy,
        toCx,
        toCy,
        obstructingNodes: [],
        fromBlockedSameCol: false,
        toBlockedSameCol: false,
      });
    }
  }

  // Assign concentric lane indices for top-arch, bottom-arch, and vertical-bypass groups
  const topArchLaneById = new Map<string, number>();
  classified
    .filter((c) => c.kind === 'top-arch')
    .sort(
      (a, b) =>
        Math.abs(a.toCx - a.fromCx) - Math.abs(b.toCx - b.fromCx) || a.fromCx - b.fromCx
    )
    .forEach((c, idx) => topArchLaneById.set(c.edge.id, idx));

  const bottomArchLaneById = new Map<string, number>();
  classified
    .filter((c) => c.kind === 'bottom-arch')
    .sort(
      (a, b) =>
        Math.abs(a.fromCx - a.toCx) - Math.abs(b.fromCx - b.toCx) || b.toCx - a.toCx
    )
    .forEach((c, idx) => bottomArchLaneById.set(c.edge.id, idx));

  const bypassLaneById = new Map<string, number>();
  classified
    .filter((c) => c.kind === 'vertical-bypass')
    .sort(
      (a, b) =>
        Math.abs(a.toCy - a.fromCy) - Math.abs(b.toCy - b.fromCy) ||
        a.edge.id.localeCompare(b.edge.id)
    )
    .forEach((c, idx) => bypassLaneById.set(c.edge.id, idx));

  // Distribute side ports cleanly for horizontal-direct edges per (nodeId, side, isReturnBand)
  const portOrderMap = new Map<string, ClassifiedEdge[]>();
  const pushPort = (key: string, item: ClassifiedEdge) => {
    const arr = portOrderMap.get(key) ?? [];
    arr.push(item);
    portOrderMap.set(key, arr);
  };
  for (const c of classified) {
    if (c.kind !== 'horizontal-direct') continue;
    const isBack = c.toCx < c.fromCx;
    const band = isBack ? 'back' : 'fwd';
    pushPort(`${c.from.id}:${isBack ? 'L' : 'R'}:${band}:out`, c);
    pushPort(`${c.to.id}:${isBack ? 'R' : 'L'}:${band}:in`, c);
  }
  for (const [key, arr] of portOrderMap.entries()) {
    const isOut = key.endsWith(':out');
    arr.sort((a, b) => (isOut ? a.toCy - b.toCy : a.fromCy - b.fromCy));
  }
  const resolveSidePortY = (
    node: PrototypeFlowNode,
    side: 'L' | 'R',
    isBack: boolean,
    dir: 'out' | 'in',
    item: ClassifiedEdge
  ): number => {
    const band = isBack ? 'back' : 'fwd';
    const key = `${node.id}:${side}:${band}:${dir}`;
    const list = portOrderMap.get(key) || [item];
    const idx = Math.max(0, list.indexOf(item));
    const count = list.length;
    const minTop = node.y + CARD_HEADER_HEIGHT + 28;
    const maxBot = node.y + node.height - 28;
    const mid = (minTop + maxBot) / 2;
    const bandMin = isBack ? Math.min(maxBot - 16, mid + 18) : minTop;
    const bandMax = isBack ? maxBot : Math.max(minTop + 16, mid - 16);
    const t = (idx + 1) / (count + 1);
    return Math.round(bandMin + (bandMax - bandMin) * t);
  };

  const collectAllSpanNodes = (
    from: PrototypeFlowNode,
    to: PrototypeFlowNode
  ): PrototypeFlowNode[] => {
    const minX = Math.min(from.x, to.x) - 24;
    const maxX = Math.max(from.x + from.width, to.x + to.width) + 24;
    return nodes.filter((n) => n.x + n.width > minX && n.x < maxX);
  };

  const routed: RoutedFlowEdge[] = [];

  for (const c of classified) {
    const {
      edge,
      from,
      to,
      kind,
      fromCx,
      fromCy,
      toCx,
      toCy,
      obstructingNodes,
      fromBlockedSameCol,
      toBlockedSameCol,
    } = c;
    const hasReverse = pairSet.has(`${to.id}->${from.id}`);

    if (kind === 'vertical-adjacent') {
      const goingDown = toCy >= fromCy;
      const xShift = hasReverse ? (goingDown ? -38 : 38) : 0;
      const startX = Math.round(fromCx + xShift);
      const startY = goingDown ? from.y + from.height : from.y;
      const endX = Math.round(toCx + xShift);
      const endY = goingDown ? to.y : to.y + to.height;
      const dy = Math.max(32, Math.abs(endY - startY) * 0.44);
      const c1x = startX;
      const c1y = Math.round(goingDown ? startY + dy : startY - dy);
      const c2x = endX;
      const c2y = Math.round(goingDown ? endY - dy : endY + dy);
      const pathD = `M ${startX} ${startY} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${endX} ${endY}`;
      const labelX = Math.round(evalCubicMidpoint(startX, c1x, c2x, endX));
      const labelY =
        Math.round(evalCubicMidpoint(startY, c1y, c2y, endY)) +
        (hasReverse ? (goingDown ? -10 : 10) : 0);
      routed.push({
        edge,
        kind,
        corridorSpanX: Math.max(from.width, to.width),
        pathD,
        startX,
        startY,
        labelX,
        labelY,
        isReturn: !goingDown && !edge.broken,
        boundsMinX: Math.min(startX, endX) - 80,
        boundsMaxX: Math.max(startX, endX) + 80,
        boundsMinY: Math.min(startY, endY),
        boundsMaxY: Math.max(startY, endY),
      });
      continue;
    }

    if (kind === 'vertical-bypass') {
      const sameSpot = Math.abs(toCy - fromCy) < 28;
      const goingDown = sameSpot ? from.id <= to.id : toCy >= fromCy;
      const lane = bypassLaneById.get(edge.id) ?? 0;
      const allGroup = [from, to, ...obstructingNodes];
      const maxRight = Math.max(...allGroup.map((n) => n.x + n.width));
      const startX = from.x + from.width;
      const endX = to.x + to.width;
      const portSpread = Math.min(0.24, lane * 0.04);
      const startRatio = sameSpot
        ? Math.max(0.18, 0.34 - portSpread)
        : goingDown
          ? 0.62
          : 0.38;
      const endRatio = sameSpot
        ? Math.min(0.86, 0.66 + portSpread)
        : goingDown
          ? 0.38
          : 0.62;
      const startY = Math.round(
        from.y + CARD_HEADER_HEIGHT + (from.height - CARD_HEADER_HEIGHT) * startRatio
      );
      const endY = Math.round(
        to.y + CARD_HEADER_HEIGHT + (to.height - CARD_HEADER_HEIGHT) * endRatio
      );
      const apexX = maxRight + 56 + lane * 34;
      const ctrlX = Math.round((apexX - 0.25 * ((startX + endX) / 2)) / 0.75);
      const c1y = Math.round(startY + (endY - startY) * 0.18);
      const c2y = Math.round(endY - (endY - startY) * 0.18);
      const pathD = `M ${startX} ${startY} C ${ctrlX} ${c1y}, ${ctrlX} ${c2y}, ${endX} ${endY}`;
      const labelX = Math.round(evalCubicMidpoint(startX, ctrlX, ctrlX, endX));
      const labelY = Math.round(evalCubicMidpoint(startY, c1y, c2y, endY));
      routed.push({
        edge,
        kind,
        corridorSpanX: 220,
        pathD,
        startX,
        startY,
        labelX,
        labelY,
        isReturn: !goingDown && !edge.broken,
        boundsMinX: Math.min(startX, endX),
        boundsMaxX: apexX + 88,
        boundsMinY: Math.min(startY, endY) - 18,
        boundsMaxY: Math.max(startY, endY) + 18,
      });
      continue;
    }

    if (kind === 'top-arch') {
      const lane = topArchLaneById.get(edge.id) ?? 0;
      const isBack = toCx < fromCx;
      const spanNodes = collectAllSpanNodes(from, to);
      const minTopY = Math.min(...spanNodes.map((n) => n.y));
      const startX = fromBlockedSameCol
        ? isBack
          ? from.x
          : from.x + from.width
        : Math.round(
            from.x +
              from.width *
                (isBack
                  ? Math.max(0.14, 0.36 - lane * 0.07)
                  : Math.min(0.86, 0.64 + lane * 0.07))
          );
      const startY = fromBlockedSameCol ? from.y + CARD_HEADER_HEIGHT + 24 : from.y;
      const endX = toBlockedSameCol
        ? isBack
          ? to.x + to.width
          : to.x
        : Math.round(
            to.x +
              to.width *
                (isBack
                  ? Math.min(0.86, 0.64 + lane * 0.07)
                  : Math.max(0.14, 0.36 - lane * 0.07))
          );
      const endY = toBlockedSameCol ? to.y + CARD_HEADER_HEIGHT + 24 : to.y;
      const apexY = minTopY - (44 + lane * 32);
      const heightCompensation = Math.round(Math.max(0, Math.max(startY, endY) - minTopY) * 0.28);
      const ctrlY = Math.round((apexY - 0.25 * ((startY + endY) / 2)) / 0.75) - heightCompensation;
      const spanX = endX - startX;
      const c1x = fromBlockedSameCol
        ? Math.round(startX + (isBack ? -44 : 44))
        : Math.round(startX + spanX * 0.05);
      const c2x = toBlockedSameCol
        ? Math.round(endX + (isBack ? 44 : -44))
        : Math.round(endX - spanX * 0.05);
      const pathD = `M ${startX} ${startY} C ${c1x} ${ctrlY}, ${c2x} ${ctrlY}, ${endX} ${endY}`;
      const labelX = Math.round(evalCubicMidpoint(startX, c1x, c2x, endX));
      const labelY = Math.round(evalCubicMidpoint(startY, ctrlY, ctrlY, endY));
      routed.push({
        edge,
        kind,
        corridorSpanX: Math.max(200, Math.abs(endX - startX)),
        pathD,
        startX,
        startY,
        labelX,
        labelY,
        isReturn: isBack && !edge.broken,
        boundsMinX: Math.min(startX, endX, c1x, c2x) - 24,
        boundsMaxX: Math.max(startX, endX, c1x, c2x) + 24,
        boundsMinY: Math.min(apexY, labelY) - 26,
        boundsMaxY: Math.max(startY, endY),
        archCeilingY: minTopY,
      });
      continue;
    }

    if (kind === 'bottom-arch') {
      const lane = bottomArchLaneById.get(edge.id) ?? 0;
      const isBack = toCx < fromCx;
      const spanNodes = collectAllSpanNodes(from, to);
      const maxBottomY = Math.max(...spanNodes.map((n) => n.y + n.height));
      const startX = fromBlockedSameCol
        ? isBack
          ? from.x
          : from.x + from.width
        : Math.round(
            from.x +
              from.width *
                (isBack
                  ? Math.max(0.14, 0.36 - lane * 0.07)
                  : Math.min(0.86, 0.64 + lane * 0.07))
          );
      const startY = fromBlockedSameCol ? from.y + from.height - 24 : from.y + from.height;
      const endX = toBlockedSameCol
        ? isBack
          ? to.x + to.width
          : to.x
        : Math.round(
            to.x +
              to.width *
                (isBack
                  ? Math.min(0.86, 0.64 + lane * 0.07)
                  : Math.max(0.14, 0.36 - lane * 0.07))
          );
      const endY = toBlockedSameCol ? to.y + to.height - 24 : to.y + to.height;
      const apexY = maxBottomY + (44 + lane * 32);
      const heightCompensation = Math.round(
        Math.max(0, maxBottomY - Math.min(startY, endY)) * 0.28
      );
      const ctrlY = Math.round((apexY - 0.25 * ((startY + endY) / 2)) / 0.75) + heightCompensation;
      const spanX = endX - startX;
      const c1x = fromBlockedSameCol
        ? Math.round(startX + (isBack ? -44 : 44))
        : Math.round(startX + spanX * 0.05);
      const c2x = toBlockedSameCol
        ? Math.round(endX + (isBack ? 44 : -44))
        : Math.round(endX - spanX * 0.05);
      const pathD = `M ${startX} ${startY} C ${c1x} ${ctrlY}, ${c2x} ${ctrlY}, ${endX} ${endY}`;
      const labelX = Math.round(evalCubicMidpoint(startX, c1x, c2x, endX));
      const labelY = Math.round(evalCubicMidpoint(startY, ctrlY, ctrlY, endY));
      routed.push({
        edge,
        kind,
        corridorSpanX: Math.max(200, Math.abs(endX - startX)),
        pathD,
        startX,
        startY,
        labelX,
        labelY,
        isReturn: isBack && !edge.broken,
        boundsMinX: Math.min(startX, endX, c1x, c2x) - 24,
        boundsMaxX: Math.max(startX, endX, c1x, c2x) + 24,
        boundsMinY: Math.min(startY, endY),
        boundsMaxY: Math.max(apexY, labelY) + 26,
        archFloorY: maxBottomY,
      });
      continue;
    }

    // horizontal-direct
    const isBack = toCx < fromCx;
    const startX = isBack ? from.x : from.x + from.width;
    const endX = isBack ? to.x + to.width : to.x;
    const startY = resolveSidePortY(from, isBack ? 'L' : 'R', isBack, 'out', c);
    const endY = resolveSidePortY(to, isBack ? 'R' : 'L', isBack, 'in', c);
    const corridorSpan = Math.max(48, Math.abs(endX - startX));
    const dx = Math.max(64, Math.round(corridorSpan * 0.44));
    const c1x = isBack ? startX - dx : startX + dx;
    const c2x = isBack ? endX + dx : endX - dx;
    const pathD = `M ${startX} ${startY} C ${c1x} ${startY}, ${c2x} ${endY}, ${endX} ${endY}`;
    const labelX = Math.round(evalCubicMidpoint(startX, c1x, c2x, endX));
    const labelY = Math.round(evalCubicMidpoint(startY, startY, endY, endY));
    routed.push({
      edge,
      kind,
      corridorSpanX: corridorSpan,
      pathD,
      startX,
      startY,
      labelX,
      labelY,
      isReturn: isBack && !edge.broken,
      boundsMinX: Math.min(startX, endX),
      boundsMaxX: Math.max(startX, endX),
      boundsMinY: Math.min(startY, endY),
      boundsMaxY: Math.max(startY, endY),
    });
  }

  // World-space baseline pill de-collision pass (screen-space zoom-proportional pass further refines at low zoom)
  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = 0; i < routed.length; i += 1) {
      for (let j = i + 1; j < routed.length; j += 1) {
        const a = routed[i];
        const b = routed[j];
        if (Math.abs(a.labelX - b.labelX) < 152 && Math.abs(a.labelY - b.labelY) < 29) {
          const dir = b.labelY > a.labelY || (b.labelY === a.labelY && j > i) ? 1 : -1;
          const shift = Math.ceil((30 - Math.abs(a.labelY - b.labelY)) / 2);
          a.labelY -= dir * shift;
          b.labelY += dir * shift;
          a.boundsMinY = Math.min(a.boundsMinY, a.labelY - 18);
          a.boundsMaxY = Math.max(a.boundsMaxY, a.labelY + 18);
          b.boundsMinY = Math.min(b.boundsMinY, b.labelY - 18);
          b.boundsMaxY = Math.max(b.boundsMaxY, b.labelY + 18);
        }
      }
    }
  }

  return routed;
}

interface FlowCardIframeSurfaceProps {
  filePath: string;
  virtualWidth: number;
  virtualHeight: number;
  scale: number;
  srcDoc: string;
  surfaceBgClass: string;
  hydrated: boolean;
  onBindIframe?: (filePath: string, el: HTMLIFrameElement | null) => void;
  onIframeLoad?: (filePath: string, el: HTMLIFrameElement) => void;
}

const FlowCardIframeSurface: React.FC<FlowCardIframeSurfaceProps> = React.memo(
  ({
    filePath,
    virtualWidth,
    virtualHeight,
    scale,
    srcDoc,
    surfaceBgClass,
    hydrated,
    onBindIframe,
    onIframeLoad,
  }) => {
    const setRef = useCallback(
      (el: HTMLIFrameElement | null) => {
        onBindIframe?.(filePath, el);
      },
      [filePath, onBindIframe]
    );
    const handleLoad = useCallback(
      (e: React.SyntheticEvent<HTMLIFrameElement>) => {
        onIframeLoad?.(filePath, e.currentTarget);
      },
      [filePath, onIframeLoad]
    );
    return (
      <div
        className="pointer-events-none absolute top-0 left-0 origin-top-left"
        style={{
          width: virtualWidth,
          height: virtualHeight,
          transform: `scale(${scale})`,
        }}
      >
        {hydrated && srcDoc ? (
          <iframe
            ref={setRef}
            title={`flow-${filePath}`}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            tabIndex={-1}
            onLoad={handleLoad}
            className={`block h-full w-full border-0 ${surfaceBgClass}`}
          />
        ) : (
          <div className={`h-full w-full ${surfaceBgClass}`} />
        )}
      </div>
    );
  }
);
FlowCardIframeSurface.displayName = 'FlowCardIframeSurface';

export const PrototypeFlowCanvas: React.FC<PrototypeFlowCanvasProps> = ({
  project,
  activeFilePath,
  tokensCss,
  brandFontCss = '',
  brandAssets,
  resourceInlineMap,
  tokensPending = false,
  tweaks,
  themePolarity,
  viewState = 'populated',
  viewportPreset = 'auto',
  initialStore,
  canWriteProject = true,
  isLiveModel = false,
  agentBusy = false,
  active = true,
  safeInsets,
  suspendGlobalShortcuts = false,
  onSelectScreen,
  onCreateBrokenLinkScreen,
  onExitFlowCanvas,
}) => {
  const { isEn, localizeNode } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const safeInsetLeft = Math.max(0, Math.round(safeInsets?.left || 0));
  const safeInsetRight = Math.max(0, Math.round(safeInsets?.right || 0));
  const suspendGlobalShortcutsRef = useRef(suspendGlobalShortcuts);
  suspendGlobalShortcutsRef.current = suspendGlobalShortcuts;

  const graph: PrototypeFlowGraph = useMemo(
    () => analyzePrototypeFlowGraph(project, { viewport: viewportPreset }),
    [project, viewportPreset]
  );

  const screenSignature = useMemo(
    () => graph.nodes.map((n) => `${n.id}:${n.isBrokenGhost ? 1 : 0}`).join('|'),
    [graph.nodes]
  );
  const autoLayoutSignature = useMemo(
    () =>
      graph.nodes
        .map((n) => `${n.id}:${Math.round(n.x)},${Math.round(n.y)}:${n.isBrokenGhost ? 1 : 0}`)
        .join('|'),
    [graph.nodes]
  );
  const currentScopeKey = `${project.id}:${graph.effectiveViewport}:${graph.virtualWidth}:${screenSignature}`;

  const [zoom, setZoom] = useState<number>(() => {
    const saved = flowSessionCache.get(currentScopeKey);
    return saved ? saved.zoom : 0.72;
  });
  const [pan, setPan] = useState<{ x: number; y: number }>(() => {
    const saved = flowSessionCache.get(currentScopeKey);
    return saved ? saved.pan : { x: 32, y: 28 };
  });
  const [customPositionState, setCustomPositionState] = useState<{
    scopeKey: string;
    byNodeId: Record<string, { x: number; y: number }>;
  }>(() => ({
    scopeKey: currentScopeKey,
    byNodeId: flowSessionCache.get(currentScopeKey)?.customPositions || {},
  }));
  const customPositions =
    customPositionState.scopeKey === currentScopeKey ? customPositionState.byNodeId : {};
  const hasCustomNodePositions = Object.keys(customPositions).length > 0;

  const [spacePressed, setSpacePressed] = useState(false);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);

  // Progressive rAF OOPIF hydration on browser mount with bounded concurrent OOPIF pool (16 max):
  // SSR renders all iframes synchronously, while browser mounts active + entry screen on Frame 0
  // (<8ms click response) and remaining screens 2-per-rAF, prioritizing viewport-center proximity
  // when a prototype exceeds 16 screens.
  const realScreenNodes = useMemo(
    () => graph.nodes.filter((n) => !n.isBrokenGhost),
    [graph.nodes]
  );
  const realScreenFilePaths = useMemo(
    () => realScreenNodes.map((n) => n.filePath),
    [realScreenNodes]
  );
  const lastContainerSizeRef = useRef<{ width: number; height: number } | null>(null);
  const [settledCameraAnchor, setSettledCameraAnchor] = useState<{
    zoom: number;
    panX: number;
    panY: number;
  }>(() => ({ zoom, panX: pan.x, panY: pan.y }));
  useEffect(() => {
    if (!active || realScreenFilePaths.length <= MAX_CONCURRENT_FLOW_OOPIFS) return;
    const timer = setTimeout(() => {
      setSettledCameraAnchor((prev) =>
        Math.abs(prev.zoom - zoom) < 0.02 &&
        Math.abs(prev.panX - pan.x) < 24 &&
        Math.abs(prev.panY - pan.y) < 24
          ? prev
          : { zoom, panX: pan.x, panY: pan.y }
      );
    }, 160);
    return () => clearTimeout(timer);
  }, [active, realScreenFilePaths.length, zoom, pan.x, pan.y]);

  const prioritizedScreens = useMemo(() => {
    const entryNode = realScreenNodes.find((n) => n.isEntry);
    const ordered: string[] = [];
    const pushUnique = (fp?: string | null) => {
      if (fp && realScreenFilePaths.includes(fp) && !ordered.includes(fp)) {
        ordered.push(fp);
      }
    };
    pushUnique(activeFilePath);
    if (hoveredNodeId) pushUnique(hoveredNodeId);
    pushUnique(entryNode?.filePath);
    if (realScreenNodes.length <= MAX_CONCURRENT_FLOW_OOPIFS) {
      for (const fp of realScreenFilePaths) pushUnique(fp);
      return ordered;
    }
    const cw = lastContainerSizeRef.current?.width || 1000;
    const ch = lastContainerSizeRef.current?.height || 720;
    const z = Math.max(MIN_ZOOM, settledCameraAnchor.zoom || 0.72);
    const worldCenterX = (cw / 2 - settledCameraAnchor.panX) / z;
    const worldCenterY = (ch / 2 - settledCameraAnchor.panY) / z;
    const byDist = [...realScreenNodes].sort((a, b) => {
      const ca = customPositions[a.id] || a;
      const cb = customPositions[b.id] || b;
      const da = Math.hypot(
        ca.x + a.width / 2 - worldCenterX,
        ca.y + a.height / 2 - worldCenterY
      );
      const db = Math.hypot(
        cb.x + b.width / 2 - worldCenterX,
        cb.y + b.height / 2 - worldCenterY
      );
      return da - db;
    });
    for (const n of byDist) {
      if (ordered.length >= MAX_CONCURRENT_FLOW_OOPIFS) break;
      pushUnique(n.filePath);
    }
    return ordered;
  }, [
    realScreenNodes,
    realScreenFilePaths,
    activeFilePath,
    hoveredNodeId,
    settledCameraAnchor,
    customPositions,
  ]);

  const targetHydratedCount = Math.min(MAX_CONCURRENT_FLOW_OOPIFS, prioritizedScreens.length);
  const [hydratedIframeCount, setHydratedIframeCount] = useState<number>(() => {
    if (typeof window === 'undefined') return targetHydratedCount;
    const win = window as Window & { __odEarlyHydrated?: boolean };
    if (
      !win.__odEarlyHydrated &&
      typeof document !== 'undefined' &&
      document.querySelector(
        '[data-hidesign-flow-canvas="true"], [data-hidesign-flow-canvas-warm="true"]'
      )
    ) {
      return targetHydratedCount;
    }
    return Math.min(2, targetHydratedCount);
  });
  useEffect(() => {
    if (typeof window === 'undefined' || !active) return;
    if (hydratedIframeCount >= targetHydratedCount) return;
    const rafId = window.requestAnimationFrame(() => {
      setHydratedIframeCount((prev) => Math.min(targetHydratedCount, prev + 2));
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [active, hydratedIframeCount, targetHydratedCount]);

  const hydratedScreenSet = useMemo(() => {
    if (
      realScreenFilePaths.length <= MAX_CONCURRENT_FLOW_OOPIFS &&
      hydratedIframeCount >= targetHydratedCount
    ) {
      return null;
    }
    return new Set(
      prioritizedScreens.slice(0, Math.min(hydratedIframeCount, targetHydratedCount))
    );
  }, [realScreenFilePaths.length, hydratedIframeCount, targetHydratedCount, prioritizedScreens]);

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;
  const spacePressedRef = useRef(spacePressed);
  spacePressedRef.current = spacePressed;
  const customPositionsRef = useRef(customPositions);
  customPositionsRef.current = customPositions;
  const activeFilePathRef = useRef(activeFilePath);
  activeFilePathRef.current = activeFilePath;

  const userAdjustedCameraRef = useRef<boolean>(
    Boolean(flowSessionCache.get(currentScopeKey)?.userAdjustedCamera)
  );
  const didInitialCameraResolveRef = useRef(false);
  const suppressClickUntilRef = useRef<number>(0);

  // Coalesce high-frequency 120Hz+ trackpad wheel & pointermove updates to 1 commit per display vsync
  const viewRafRef = useRef<number>(0);
  const pendingCameraRef = useRef<{
    zoom: number;
    pan: { x: number; y: number };
  } | null>(null);
  const pendingNodeDragRef = useRef<{
    scopeKey: string;
    nodeId: string;
    x: number;
    y: number;
  } | null>(null);

  const persistCurrentSession = useCallback(
    (
      nextZoom: number,
      nextPan: { x: number; y: number },
      nextCustomPositions: Record<string, { x: number; y: number }>,
      userAdjusted: boolean
    ) => {
      const measured = lastContainerSizeRef.current;
      const el = containerRef.current;
      const rect = el ? el.getBoundingClientRect() : null;
      const cw = rect && rect.width > 80 ? rect.width : measured?.width || 0;
      const ch = rect && rect.height > 80 ? rect.height : measured?.height || 0;
      if (cw <= 80 || ch <= 80) return;
      saveFlowScopeSession(currentScopeKey, {
        zoom: nextZoom,
        pan: nextPan,
        customPositions: nextCustomPositions,
        userAdjustedCamera: userAdjusted,
        containerW: cw,
        containerH: ch,
        lastActiveFilePath: activeFilePathRef.current,
      });
    },
    [currentScopeKey]
  );

  const flushScheduledFrame = useCallback(() => {
    if (viewRafRef.current && typeof window !== 'undefined') {
      window.cancelAnimationFrame(viewRafRef.current);
      viewRafRef.current = 0;
    }
    const cam = pendingCameraRef.current;
    if (cam) {
      pendingCameraRef.current = null;
      zoomRef.current = cam.zoom;
      panRef.current = cam.pan;
      setZoom(cam.zoom);
      setPan(cam.pan);
    }
    const nd = pendingNodeDragRef.current;
    let latestPositions = customPositionsRef.current;
    if (nd) {
      pendingNodeDragRef.current = null;
      latestPositions = {
        ...(nd.scopeKey === currentScopeKey ? customPositionsRef.current : {}),
        [nd.nodeId]: { x: nd.x, y: nd.y },
      };
      customPositionsRef.current = latestPositions;
      setCustomPositionState({
        scopeKey: nd.scopeKey,
        byNodeId: latestPositions,
      });
    }
    if (cam || nd) {
      persistCurrentSession(
        zoomRef.current,
        panRef.current,
        latestPositions,
        userAdjustedCameraRef.current
      );
    }
  }, [currentScopeKey, persistCurrentSession]);

  const scheduleFrameFlush = useCallback(() => {
    if (typeof window === 'undefined') {
      flushScheduledFrame();
      return;
    }
    if (viewRafRef.current) return;
    viewRafRef.current = window.requestAnimationFrame(() => {
      viewRafRef.current = 0;
      flushScheduledFrame();
    });
  }, [flushScheduledFrame]);

  useEffect(
    () => () => {
      if (viewRafRef.current && typeof window !== 'undefined') {
        window.cancelAnimationFrame(viewRafRef.current);
        viewRafRef.current = 0;
      }
    },
    []
  );

  const commitCameraImmediate = useCallback(
    (nextZoom: number, nextPan: { x: number; y: number }, userAdjusted: boolean) => {
      if (viewRafRef.current && typeof window !== 'undefined') {
        window.cancelAnimationFrame(viewRafRef.current);
        viewRafRef.current = 0;
      }
      pendingCameraRef.current = null;
      userAdjustedCameraRef.current = userAdjusted;
      zoomRef.current = nextZoom;
      panRef.current = nextPan;
      setZoom(nextZoom);
      setPan(nextPan);
      persistCurrentSession(nextZoom, nextPan, customPositionsRef.current, userAdjusted);
    },
    [persistCurrentSession]
  );

  const dragStateRef = useRef<
    | {
        mode: 'pan';
        pointerId: number;
        startClientX: number;
        startClientY: number;
        startPanX: number;
        startPanY: number;
        moved: boolean;
      }
    | {
        mode: 'card-body-pan';
        pointerId: number;
        targetFilePath: string;
        startClientX: number;
        startClientY: number;
        startPanX: number;
        startPanY: number;
        moved: boolean;
      }
    | {
        mode: 'node';
        pointerId: number;
        nodeId: string;
        startClientX: number;
        startClientY: number;
        startNodeX: number;
        startNodeY: number;
        moved: boolean;
      }
    | null
  >(null);

  const resolvedNodes = useMemo(
    () =>
      graph.nodes.map((node) => {
        const custom = customPositions[node.id];
        return custom ? { ...node, x: custom.x, y: custom.y } : node;
      }),
    [graph.nodes, customPositions]
  );
  const resolvedNodesRef = useRef(resolvedNodes);
  resolvedNodesRef.current = resolvedNodes;

  const routedEdges = useMemo(
    () => computeRoutedFlowEdges(resolvedNodes, graph.edges),
    [resolvedNodes, graph.edges]
  );

  const computeFitForBounds = useCallback(
    (
      rectW: number,
      rectH: number,
      nodesToFit: readonly PrototypeFlowNode[],
      edgesToFit: readonly RoutedFlowEdge[]
    ): { zoom: number; pan: { x: number; y: number } } | null => {
      if (nodesToFit.length === 0 || rectW <= 80 || rectH <= 80) return null;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const n of nodesToFit) {
        minX = Math.min(minX, n.x);
        minY = Math.min(minY, n.y);
        maxX = Math.max(maxX, n.x + n.width);
        maxY = Math.max(maxY, n.y + n.height);
      }
      for (const re of edgesToFit) {
        minX = Math.min(minX, re.boundsMinX);
        minY = Math.min(minY, re.boundsMinY);
        maxX = Math.max(maxX, re.boundsMaxX);
        maxY = Math.max(maxY, re.boundsMaxY);
      }
      const contentW = Math.max(280, maxX - minX);
      const contentH = Math.max(220, maxY - minY);
      const padLeft = 36 + safeInsetLeft;
      const padRight = 36 + safeInsetRight;
      const padTop = 58;
      const padBottom = 54;
      const availW = Math.max(120, rectW - padLeft - padRight);
      const availH = Math.max(120, rectH - padTop - padBottom);
      const scaleX = availW / contentW;
      const scaleY = availH / contentH;
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_AUTO_FIT_ZOOM, Math.min(scaleX, scaleY)));
      const nextPanX = Math.round(padLeft + (availW - contentW * nextZoom) / 2 - minX * nextZoom);
      const nextPanY = Math.round(padTop + (availH - contentH * nextZoom) / 2 - minY * nextZoom);
      return { zoom: nextZoom, pan: { x: nextPanX, y: nextPanY } };
    },
    [safeInsetLeft, safeInsetRight]
  );

  const fitAllToViewport = useCallback((): boolean => {
    const el = containerRef.current;
    if (!el || resolvedNodes.length === 0) return false;
    const rect = el.getBoundingClientRect();
    const fit = computeFitForBounds(rect.width, rect.height, resolvedNodes, routedEdges);
    if (!fit) return false;
    lastContainerSizeRef.current = { width: rect.width, height: rect.height };
    commitCameraImmediate(fit.zoom, fit.pan, false);
    return true;
  }, [computeFitForBounds, resolvedNodes, routedEdges, commitCameraImmediate]);

  const fitAllToViewportRef = useRef(fitAllToViewport);
  fitAllToViewportRef.current = fitAllToViewport;

  const resetCustomLayoutAndFit = useCallback(() => {
    dragStateRef.current = null;
    pendingNodeDragRef.current = null;
    customPositionsRef.current = {};
    setCustomPositionState({ scopeKey: currentScopeKey, byNodeId: {} });
    const el = containerRef.current;
    const baseEdges = computeRoutedFlowEdges(graph.nodes, graph.edges);
    if (el) {
      const rect = el.getBoundingClientRect();
      const fit = computeFitForBounds(rect.width, rect.height, graph.nodes, baseEdges);
      if (fit) {
        lastContainerSizeRef.current = { width: rect.width, height: rect.height };
        commitCameraImmediate(fit.zoom, fit.pan, false);
        return;
      }
    }
    userAdjustedCameraRef.current = false;
  }, [currentScopeKey, graph.nodes, graph.edges, computeFitForBounds, commitCameraImmediate]);

  const panNodeIntoViewIfNeeded = useCallback(
    (
      filePath: string,
      rectW: number,
      rectH: number,
      curZ: number,
      curPan: { x: number; y: number }
    ): { x: number; y: number } | null => {
      const targetNode = resolvedNodesRef.current.find(
        (n) => !n.isBrokenGhost && n.filePath === filePath
      );
      if (!targetNode || rectW <= 80 || rectH <= 80) return null;
      const left = curPan.x + targetNode.x * curZ;
      const top = curPan.y + targetNode.y * curZ;
      const right = left + targetNode.width * curZ;
      const bottom = top + targetNode.height * curZ;
      const marginL = 36 + safeInsetLeft;
      const marginR = 36 + safeInsetRight;
      const marginY = 36;
      if (
        left < marginL ||
        top < marginY + 20 ||
        right > rectW - marginR ||
        bottom > rectH - marginY
      ) {
        const visibleCenterX = marginL + Math.max(80, rectW - marginL - marginR) / 2;
        return {
          x: Math.round(visibleCenterX - (targetNode.x + targetNode.width / 2) * curZ),
          y: Math.round(rectH / 2 - (targetNode.y + targetNode.height / 2) * curZ),
        };
      }
      return null;
    },
    [safeInsetLeft, safeInsetRight]
  );

  const touchPointersRef = useRef<Map<number, { clientX: number; clientY: number }>>(new Map());
  const pinchStateRef = useRef<{
    prevMidX: number;
    prevMidY: number;
    prevDist: number;
  } | null>(null);

  // Reset or restore node overrides & camera state synchronously before paint whenever project or effective viewport geometry changes
  const prevScopeKeyRef = useRef(currentScopeKey);
  useIsomorphicLayoutEffect(() => {
    if (prevScopeKeyRef.current === currentScopeKey) return;
    prevScopeKeyRef.current = currentScopeKey;
    dragStateRef.current = null;
    touchPointersRef.current.clear();
    pinchStateRef.current = null;
    pendingCameraRef.current = null;
    pendingNodeDragRef.current = null;
    setSpacePressed(false);
    setHoveredNodeId(null);
    setHoveredEdgeId(null);
    const saved = flowSessionCache.get(currentScopeKey);
    const restoredCustom = saved?.customPositions || {};
    customPositionsRef.current = restoredCustom;
    setCustomPositionState({ scopeKey: currentScopeKey, byNodeId: restoredCustom });
    userAdjustedCameraRef.current = Boolean(saved?.userAdjustedCamera);
    didInitialCameraResolveRef.current = false;
    setHydratedIframeCount(Math.min(2, targetHydratedCount));
  }, [currentScopeKey, targetHydratedCount]);

  // Clear transient hover/gesture states immediately when warm Flow Canvas enters background (`active = false`)
  const wasActiveRef = useRef(active);
  const prevActiveFpRef = useRef(activeFilePath);
  const prevAutoLayoutSigRef = useRef(autoLayoutSignature);
  const prevSafeInsetsKeyRef = useRef(`${safeInsetLeft}:${safeInsetRight}`);

  useIsomorphicLayoutEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      dragStateRef.current = null;
      touchPointersRef.current.clear();
      pinchStateRef.current = null;
      setSpacePressed(false);
      setHoveredNodeId(null);
      setHoveredEdgeId(null);
      return;
    }

    const el = containerRef.current;
    if (!el || resolvedNodes.length === 0) return;

    const resolveInitialCamera = (): boolean => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 80 || rect.height <= 80) return false;
      lastContainerSizeRef.current = { width: rect.width, height: rect.height };
      const saved = flowSessionCache.get(currentScopeKey);
      if (saved && saved.userAdjustedCamera && saved.containerW > 420 && rect.width > 420) {
        const dx = Math.round((rect.width - saved.containerW) / 2);
        const dy = Math.round((rect.height - saved.containerH) / 2);
        let nextPan = { x: saved.pan.x + dx, y: saved.pan.y + dy };
        if (saved.lastActiveFilePath !== activeFilePathRef.current) {
          const broughtIntoView = panNodeIntoViewIfNeeded(
            activeFilePathRef.current,
            rect.width,
            rect.height,
            saved.zoom,
            nextPan
          );
          if (broughtIntoView) nextPan = broughtIntoView;
        }
        commitCameraImmediate(saved.zoom, nextPan, true);
        return true;
      }
      return fitAllToViewportRef.current();
    };

    const justReactivated = !wasActiveRef.current;
    wasActiveRef.current = true;
    const layoutChanged = prevAutoLayoutSigRef.current !== autoLayoutSignature;
    prevAutoLayoutSigRef.current = autoLayoutSignature;
    const insetsKey = `${safeInsetLeft}:${safeInsetRight}`;
    const insetsChanged = prevSafeInsetsKeyRef.current !== insetsKey;
    prevSafeInsetsKeyRef.current = insetsKey;

    if (!didInitialCameraResolveRef.current) {
      if (resolveInitialCamera()) {
        didInitialCameraResolveRef.current = true;
        prevActiveFpRef.current = activeFilePathRef.current;
      }
    } else if (justReactivated) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 80 && rect.height > 80) {
        const prev = lastContainerSizeRef.current;
        lastContainerSizeRef.current = { width: rect.width, height: rect.height };
        if (!userAdjustedCameraRef.current) {
          fitAllToViewportRef.current();
        } else {
          let nextPan = panRef.current;
          if (
            prev &&
            (Math.abs(rect.width - prev.width) >= 2 || Math.abs(rect.height - prev.height) >= 2)
          ) {
            nextPan = {
              x: Math.round(nextPan.x + (rect.width - prev.width) / 2),
              y: Math.round(nextPan.y + (rect.height - prev.height) / 2),
            };
          }
          if (prevActiveFpRef.current !== activeFilePathRef.current) {
            const brought = panNodeIntoViewIfNeeded(
              activeFilePathRef.current,
              rect.width,
              rect.height,
              zoomRef.current,
              nextPan
            );
            if (brought) nextPan = brought;
          }
          commitCameraImmediate(zoomRef.current, nextPan, true);
        }
        prevActiveFpRef.current = activeFilePathRef.current;
      }
    } else if (
      (layoutChanged || insetsChanged) &&
      !userAdjustedCameraRef.current &&
      !hasCustomNodePositions
    ) {
      fitAllToViewportRef.current();
    }

    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const curEl = containerRef.current;
      if (!curEl) return;
      const rect = curEl.getBoundingClientRect();
      if (rect.width <= 80 || rect.height <= 80) return;
      const prev = lastContainerSizeRef.current;
      if (
        didInitialCameraResolveRef.current &&
        prev &&
        Math.abs(rect.width - prev.width) < 2 &&
        Math.abs(rect.height - prev.height) < 2
      ) {
        return;
      }
      lastContainerSizeRef.current = { width: rect.width, height: rect.height };
      const recoveredFromNarrowFrame = Boolean(
        prev && prev.width <= 420 && rect.width > prev.width + 80
      );
      if (
        !didInitialCameraResolveRef.current ||
        !userAdjustedCameraRef.current ||
        recoveredFromNarrowFrame
      ) {
        if (fitAllToViewportRef.current()) {
          didInitialCameraResolveRef.current = true;
        }
      } else if (prev) {
        const curPan = panRef.current;
        commitCameraImmediate(
          zoomRef.current,
          {
            x: Math.round(curPan.x + (rect.width - prev.width) / 2),
            y: Math.round(curPan.y + (rect.height - prev.height) / 2),
          },
          true
        );
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [
    active,
    currentScopeKey,
    resolvedNodes.length,
    autoLayoutSignature,
    safeInsetLeft,
    safeInsetRight,
    hasCustomNodePositions,
    commitCameraImmediate,
    panNodeIntoViewIfNeeded,
  ]);

  // When user clicks a top screen tab while already inside Flow Canvas, bring off-screen selected card into view
  useEffect(() => {
    if (!active) return;
    if (prevActiveFpRef.current === activeFilePath) return;
    prevActiveFpRef.current = activeFilePath;
    if (!didInitialCameraResolveRef.current) return;
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nextPan = panNodeIntoViewIfNeeded(
      activeFilePath,
      rect.width,
      rect.height,
      zoomRef.current,
      panRef.current
    );
    if (nextPan) {
      commitCameraImmediate(zoomRef.current, nextPan, true);
    } else {
      persistCurrentSession(
        zoomRef.current,
        panRef.current,
        customPositionsRef.current,
        userAdjustedCameraRef.current
      );
    }
  }, [active, activeFilePath, panNodeIntoViewIfNeeded, commitCameraImmediate, persistCurrentSession]);

  const svgWorldBounds = useMemo(() => {
    let minX = 0;
    let minY = 0;
    let maxX = 2400;
    let maxY = 1600;
    for (const n of resolvedNodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.width);
      maxY = Math.max(maxY, n.y + n.height);
    }
    for (const re of routedEdges) {
      minX = Math.min(minX, re.boundsMinX);
      minY = Math.min(minY, re.boundsMinY);
      maxX = Math.max(maxX, re.boundsMaxX);
      maxY = Math.max(maxY, re.boundsMaxY);
    }
    const pad = 400;
    const left = Math.floor(minX - pad);
    const top = Math.floor(minY - pad);
    const width = Math.max(1200, Math.ceil(maxX - minX + pad * 2));
    const height = Math.max(900, Math.ceil(maxY - minY + pad * 2));
    return { left, top, width, height };
  }, [resolvedNodes, routedEdges]);

  const zoomToValue = useCallback(
    (targetZ: number) => {
      const el = containerRef.current;
      const curZ = zoomRef.current;
      const nextZ = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(targetZ * 100) / 100));
      if (!el) {
        commitCameraImmediate(nextZ, panRef.current, true);
        return;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        commitCameraImmediate(nextZ, panRef.current, true);
        return;
      }
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const curPan = panRef.current;
      const worldX = (cx - curPan.x) / curZ;
      const worldY = (cy - curPan.y) / curZ;
      commitCameraImmediate(
        nextZ,
        { x: Math.round(cx - worldX * nextZ), y: Math.round(cy - worldY * nextZ) },
        true
      );
    },
    [commitCameraImmediate]
  );

  const stepZoom = useCallback(
    (delta: number) => {
      zoomToValue(zoomRef.current + delta);
    },
    [zoomToValue]
  );

  const focusNodeInCanvas = useCallback(
    (targetFilePath: string) => {
      const el = containerRef.current;
      const targetNode = resolvedNodesRef.current.find((n) => n.filePath === targetFilePath);
      if (!el || !targetNode) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 80 || rect.height <= 80) return;
      const curZ = zoomRef.current;
      const nextZ = curZ < 0.48 ? Math.min(0.72, Math.max(curZ, 0.56)) : curZ;
      commitCameraImmediate(
        nextZ,
        {
          x: Math.round(rect.width / 2 - (targetNode.x + targetNode.width / 2) * nextZ),
          y: Math.round(rect.height / 2 - (targetNode.y + targetNode.height / 2) * nextZ),
        },
        true
      );
      setHoveredNodeId(targetNode.id);
    },
    [commitCameraImmediate]
  );

  // Container-scoped non-passive wheel listener: pinch/Cmd+Wheel zooms around cursor, 2-finger scroll pans (rAF-coalesced)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = el.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;

      userAdjustedCameraRef.current = true;
      const curZ = pendingCameraRef.current ? pendingCameraRef.current.zoom : zoomRef.current;
      const curPan = pendingCameraRef.current ? pendingCameraRef.current.pan : panRef.current;

      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * 0.0045);
        const nextZ = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, curZ * factor));
        const worldX = (localX - curPan.x) / curZ;
        const worldY = (localY - curPan.y) / curZ;
        const nextPan = {
          x: localX - worldX * nextZ,
          y: localY - worldY * nextZ,
        };
        zoomRef.current = nextZ;
        panRef.current = nextPan;
        pendingCameraRef.current = { zoom: nextZ, pan: nextPan };
      } else {
        const nextPan = {
          x: curPan.x - e.deltaX,
          y: curPan.y - e.deltaY,
        };
        panRef.current = nextPan;
        pendingCameraRef.current = { zoom: curZ, pan: nextPan };
      }
      scheduleFrameFlush();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [scheduleFrameFlush]);

  const onExitFlowCanvasRef = useRef(onExitFlowCanvas);
  onExitFlowCanvasRef.current = onExitFlowCanvas;

  // Spacebar drag pan + zoom/fit/exit keyboard shortcuts when active and not focused in an input/editor/modal
  useEffect(() => {
    if (!active) return;
    const isEditableTarget = (t: HTMLElement | null): boolean =>
      Boolean(
        t &&
          (t.tagName === 'INPUT' ||
            t.tagName === 'TEXTAREA' ||
            t.tagName === 'SELECT' ||
            t.isContentEditable ||
            t.closest?.('[contenteditable="true"], .cm-editor'))
      );

    const hasOpenModalOrMenu = (): boolean =>
      Boolean(
        document.querySelector(
          '[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"], [data-hidesign-notifications-popover="true"]'
        )
      );

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || suspendGlobalShortcutsRef.current) return;
      const t = e.target as HTMLElement | null;
      if (e.code === 'Space') {
        if (
          e.metaKey ||
          e.ctrlKey ||
          e.altKey ||
          isEditableTarget(t) ||
          t?.closest?.('button, a, [role="button"], [role="tab"], [role="menuitem"]') ||
          hasOpenModalOrMenu()
        ) {
          return;
        }
        e.preventDefault();
        setSpacePressed(true);
        return;
      }
      if (isEditableTarget(t) || hasOpenModalOrMenu()) return;
      if (e.key === 'Escape' && onExitFlowCanvasRef.current) {
        e.preventDefault();
        onExitFlowCanvasRef.current();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        stepZoom(0.15);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        stepZoom(-0.15);
      } else if (e.key === '0') {
        e.preventDefault();
        fitAllToViewportRef.current();
      } else if (e.key === '1') {
        e.preventDefault();
        zoomToValue(1);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePressed(false);
    };
    const releasePanState = () => {
      setSpacePressed(false);
      touchPointersRef.current.clear();
      pinchStateRef.current = null;
      const activeDrag = dragStateRef.current;
      dragStateRef.current = null;
      if (activeDrag && containerRef.current) {
        try {
          if (containerRef.current.hasPointerCapture(activeDrag.pointerId)) {
            containerRef.current.releasePointerCapture(activeDrag.pointerId);
          }
        } catch {
          // ignore
        }
      }
    };
    const onVisibilityChange = () => {
      if (document.hidden) releasePanState();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releasePanState);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', releasePanState);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [active, stepZoom, zoomToValue]);

  const combinedTokensCss = useMemo(
    () => [tokensCss, brandFontCss].filter(Boolean).join('\n'),
    [tokensCss, brandFontCss]
  );

  const allowExternalAssets = Boolean(project.productGraph.prototypeConfig?.allowExternalAssets);
  const effectiveTweaks = tweaks ?? project.productGraph.tweaks;
  const designSystemOverride = isPrototypeDesignSystemOverridden(project);

  // Keep already-mounted card OOPIF `srcDoc` strings referentially identical across store/tweaks/theme/state/token
  // updates (hot-syncing live changes in 0ms via `HIDESIGN_THUMB_SYNC_ENV` without tearing down or reloading cards!)
  const seededDocsProjectIdRef = useRef<string>(project.id);
  const seededDocsRef = useRef<
    Map<
      string,
      {
        rawHtml: string;
        allowExternalAssets: boolean;
        brandSig: string;
        srcDoc: string;
      }
    >
  >(new Map());
  const flowIframesRef = useRef<Map<string, HTMLIFrameElement>>(new Map());
  if (seededDocsProjectIdRef.current !== project.id) {
    seededDocsProjectIdRef.current = project.id;
    seededDocsRef.current.clear();
  }

  const brandAssetsSig = useMemo(
    () =>
      brandAssets && brandAssets.length > 0
        ? brandAssets.map((a) => `${a.slug}:${a.updatedAt}`).join('|')
        : '',
    [brandAssets]
  );

  const liveEnvRef = useRef({
    files: project.files,
    combinedTokensCss,
    effectiveTweaks,
    themePolarity,
    viewState,
    initialStore,
    locale: (isEn ? 'en' : 'zh') as 'zh' | 'en',
    designSystemOverride,
  });
  liveEnvRef.current = {
    files: project.files,
    combinedTokensCss,
    effectiveTweaks,
    themePolarity,
    viewState,
    initialStore,
    locale: isEn ? 'en' : 'zh',
    designSystemOverride,
  };

  const syncMountedFlowCardEnv = useCallback((filePath: string, el: HTMLIFrameElement | null) => {
    const win = el?.contentWindow;
    if (!win) return;
    const env = liveEnvRef.current;
    const payload = buildThumbnailLiveEnvSyncPayload({
      html: env.files[filePath] || '',
      tokensCss: env.combinedTokensCss,
      tweaks: env.effectiveTweaks,
      themePolarity: env.themePolarity,
      viewState: env.viewState,
      initialStore: env.initialStore,
      locale: env.locale,
      designSystemOverride: env.designSystemOverride,
    });
    try {
      win.postMessage(payload, '*');
    } catch {
      // ignore detached frame
    }
  }, []);

  const handleBindFlowIframe = useCallback(
    (filePath: string, el: HTMLIFrameElement | null) => {
      if (el) {
        flowIframesRef.current.set(filePath, el);
      } else {
        flowIframesRef.current.delete(filePath);
      }
    },
    []
  );

  const handleFlowIframeLoad = useCallback(
    (filePath: string, el: HTMLIFrameElement) => {
      flowIframesRef.current.set(filePath, el);
      syncMountedFlowCardEnv(filePath, el);
    },
    [syncMountedFlowCardEnv]
  );

  const screenPreviewDocs = useMemo(() => {
    const out: Record<string, string> = {};
    const validFilePaths = new Set<string>();
    for (const node of graph.nodes) {
      if (node.isBrokenGhost) continue;
      validFilePaths.add(node.filePath);
      const raw = project.files[node.filePath] || '';
      const nodeBrandSig = raw.includes('brand-asset://') ? brandAssetsSig : '';
      const existing = seededDocsRef.current.get(node.filePath);
      if (
        existing &&
        existing.rawHtml === raw &&
        existing.allowExternalAssets === allowExternalAssets &&
        existing.brandSig === nodeBrandSig
      ) {
        out[node.filePath] = existing.srcDoc;
        continue;
      }
      if (tokensPending) {
        out[node.filePath] = '';
        continue;
      }
      const built = buildPrototypeThumbnailSrcDoc({
        html: raw,
        tokensCss: combinedTokensCss,
        tweaks: effectiveTweaks,
        themePolarity,
        viewState,
        filePath: node.filePath,
        initialStore,
        brandAssets,
        locale: isEn ? 'en' : 'zh',
        allowExternalAssets,
        designSystemOverride,
        renderProfile: 'flow',
        resourceInlineMap,
      });
      const isCardHydrated =
        hydratedScreenSet === null || hydratedScreenSet.has(node.filePath);
      if (
        typeof window !== 'undefined' &&
        built &&
        isCardHydrated &&
        !isParentFontCacheHydrating()
      ) {
        seededDocsRef.current.set(node.filePath, {
          rawHtml: raw,
          allowExternalAssets,
          brandSig: nodeBrandSig,
          srcDoc: built,
        });
      }
      out[node.filePath] = built;
    }
    for (const key of seededDocsRef.current.keys()) {
      if (!validFilePaths.has(key)) {
        seededDocsRef.current.delete(key);
      }
    }
    return out;
  }, [
    graph.nodes,
    project.files,
    tokensPending,
    hydratedScreenSet,
    combinedTokensCss,
    effectiveTweaks,
    themePolarity,
    viewState,
    initialStore,
    brandAssets,
    brandAssetsSig,
    isEn,
    allowExternalAssets,
    designSystemOverride,
  ]);

  useEffect(() => {
    if (tokensPending) return;
    for (const [fp, el] of flowIframesRef.current.entries()) {
      syncMountedFlowCardEnv(fp, el);
    }
  }, [
    tokensPending,
    combinedTokensCss,
    effectiveTweaks,
    themePolarity,
    viewState,
    initialStore,
    isEn,
    designSystemOverride,
    syncMountedFlowCardEnv,
  ]);

  const screenFilePathsKey = realScreenFilePaths.join('|');
  useEffect(() => {
    if (typeof window === 'undefined' || tokensPending || realScreenNodes.length === 0) return;
    const explicitTweaksCss = buildExplicitTweaksCss(
      effectiveTweaks || { densityScale: 1, fontMood: 'design-system', darkMode: false },
      combinedTokensCss,
      themePolarity,
      { designSystemOverride }
    );
    void prewarmWebFontsForHtml(
      realScreenNodes.map((n) => ({
        html: project.files[n.filePath] || '',
        extraCssList: [explicitTweaksCss, combinedTokensCss],
      }))
    );
  }, [
    project.id,
    project.files,
    tokensPending,
    screenFilePathsKey,
    realScreenNodes,
    combinedTokensCss,
    effectiveTweaks,
    themePolarity,
    designSystemOverride,
  ]);

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const targetEl = e.target as HTMLElement | null;

    // Two-finger multi-touch pinch-to-zoom + midpoint pan tracking (container-scoped)
    if (e.pointerType === 'touch') {
      if (
        touchPointersRef.current.size === 0 &&
        targetEl?.closest?.('button, [data-flow-hud="true"], [data-flow-edge-pill="true"]')
      ) {
        return;
      }
      touchPointersRef.current.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic capture failure
      }
      if (touchPointersRef.current.size >= 2) {
        e.preventDefault();
        dragStateRef.current = null;
        flushScheduledFrame();
        const pts = Array.from(touchPointersRef.current.values());
        const p1 = pts[0];
        const p2 = pts[1];
        pinchStateRef.current = {
          prevMidX: (p1.clientX + p2.clientX) / 2,
          prevMidY: (p1.clientY + p2.clientY) / 2,
          prevDist: Math.max(12, Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY)),
        };
        return;
      }
    }

    if (e.button !== 0 && e.button !== 1) return;
    const isSpaceOrMiddlePan = spacePressedRef.current || e.button === 1;

    if (!isSpaceOrMiddlePan) {
      if (
        targetEl?.closest?.(
          'button, [data-flow-hud="true"], [data-flow-edge-pill="true"], [data-flow-card-header="true"]'
        )
      ) {
        return;
      }
      const cardBodyEl = targetEl?.closest?.('[data-flow-card-body]');
      if (cardBodyEl) {
        const fp = cardBodyEl.getAttribute('data-flow-card-body') || '';
        if (fp) {
          dragStateRef.current = {
            mode: 'card-body-pan',
            pointerId: e.pointerId,
            targetFilePath: fp,
            startClientX: e.clientX,
            startClientY: e.clientY,
            startPanX: panRef.current.x,
            startPanY: panRef.current.y,
            moved: false,
          };
          return;
        }
      }
      if (targetEl?.closest?.('[data-flow-card="true"]')) {
        return;
      }
    }

    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic pointer capture failure
    }
    dragStateRef.current = {
      mode: 'pan',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPanX: panRef.current.x,
      startPanY: panRef.current.y,
      moved: isSpaceOrMiddlePan,
    };
  };

  const handleNodeHeaderPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    node: PrototypeFlowNode
  ) => {
    if (e.button !== 0 || spacePressedRef.current) return;
    if ((e.target as HTMLElement | null)?.closest?.('button')) return;
    if (e.pointerType === 'touch' && touchPointersRef.current.size >= 1) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.pointerType === 'touch') {
      touchPointersRef.current.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
    }
    try {
      containerRef.current?.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    dragStateRef.current = {
      mode: 'node',
      pointerId: e.pointerId,
      nodeId: node.id,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startNodeX: node.x,
      startNodeY: node.y,
      moved: false,
    };
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' && touchPointersRef.current.has(e.pointerId)) {
      touchPointersRef.current.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
      if (touchPointersRef.current.size >= 2) {
        const pts = Array.from(touchPointersRef.current.values());
        const p1 = pts[0];
        const p2 = pts[1];
        const midX = (p1.clientX + p2.clientX) / 2;
        const midY = (p1.clientY + p2.clientY) / 2;
        const dist = Math.max(12, Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY));
        const prev = pinchStateRef.current;
        const el = containerRef.current;
        if (prev && el) {
          const rect = el.getBoundingClientRect();
          const curZ = pendingCameraRef.current ? pendingCameraRef.current.zoom : zoomRef.current;
          const curPan = pendingCameraRef.current ? pendingCameraRef.current.pan : panRef.current;
          const prevLocalX = prev.prevMidX - rect.left;
          const prevLocalY = prev.prevMidY - rect.top;
          const curLocalX = midX - rect.left;
          const curLocalY = midY - rect.top;
          const worldX = (prevLocalX - curPan.x) / curZ;
          const worldY = (prevLocalY - curPan.y) / curZ;
          const nextZ = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, curZ * (dist / prev.prevDist)));
          const nextPan = {
            x: curLocalX - worldX * nextZ,
            y: curLocalY - worldY * nextZ,
          };
          userAdjustedCameraRef.current = true;
          zoomRef.current = nextZ;
          panRef.current = nextPan;
          pendingCameraRef.current = { zoom: nextZ, pan: nextPan };
          scheduleFrameFlush();
        }
        pinchStateRef.current = { prevMidX: midX, prevMidY: midY, prevDist: dist };
        return;
      }
    }

    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startClientX;
    const dy = e.clientY - drag.startClientY;

    if (drag.mode === 'card-body-pan') {
      if (!drag.moved) {
        if (Math.hypot(dx, dy) <= 5) return;
        drag.moved = true;
        try {
          containerRef.current?.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      }
      userAdjustedCameraRef.current = true;
      const nextPan = {
        x: drag.startPanX + dx,
        y: drag.startPanY + dy,
      };
      panRef.current = nextPan;
      pendingCameraRef.current = { zoom: zoomRef.current, pan: nextPan };
      scheduleFrameFlush();
      return;
    }

    if (drag.mode === 'pan') {
      if (!drag.moved && Math.hypot(dx, dy) > 3) {
        drag.moved = true;
      }
      userAdjustedCameraRef.current = true;
      const nextPan = {
        x: drag.startPanX + dx,
        y: drag.startPanY + dy,
      };
      panRef.current = nextPan;
      pendingCameraRef.current = { zoom: zoomRef.current, pan: nextPan };
      scheduleFrameFlush();
      return;
    }

    if (!drag.moved && Math.hypot(dx, dy) > 2) {
      drag.moved = true;
    }
    userAdjustedCameraRef.current = true;
    const z = zoomRef.current || 1;
    const nextX = Math.round(drag.startNodeX + dx / z);
    const nextY = Math.round(drag.startNodeY + dy / z);
    pendingNodeDragRef.current = {
      scopeKey: currentScopeKey,
      nodeId: drag.nodeId,
      x: nextX,
      y: nextY,
    };
    scheduleFrameFlush();
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (touchPointersRef.current.has(e.pointerId)) {
      touchPointersRef.current.delete(e.pointerId);
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      if (pinchStateRef.current) {
        flushScheduledFrame();
        suppressClickUntilRef.current = Date.now() + 120;
        if (touchPointersRef.current.size === 1) {
          const [remId, remPt] = Array.from(touchPointersRef.current.entries())[0];
          dragStateRef.current = {
            mode: 'pan',
            pointerId: remId,
            startClientX: remPt.clientX,
            startClientY: remPt.clientY,
            startPanX: panRef.current.x,
            startPanY: panRef.current.y,
            moved: true,
          };
          pinchStateRef.current = null;
        } else if (touchPointersRef.current.size === 0) {
          pinchStateRef.current = null;
        }
        return;
      }
    }

    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragStateRef.current = null;
    flushScheduledFrame();
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    if (drag.moved || spacePressedRef.current) {
      suppressClickUntilRef.current = Date.now() + 80;
    } else if (drag.mode === 'card-body-pan' && e.type === 'pointerup') {
      onSelectScreen(drag.targetFilePath, false);
    }
  };

  const hasFocusFilter = Boolean(hoveredNodeId || hoveredEdgeId);
  const basePillScale = Math.max(0.54, Math.min(1.0, Math.pow(zoom, 0.52)));
  const isCompactPillZoom = zoom < 0.42;

  // Zoom-aware screen-space pill layout & card-safe de-collision (independent of `pan`, so 120fps panning incurs 0ms math!)
  const screenSpacePills = useMemo(() => {
    const horizPadPx = isCompactPillZoom ? 12 : 20;
    const items = routedEdges.map((re) => {
      const {
        edge,
        kind,
        corridorSpanX,
        labelX,
        labelY,
        isReturn,
        archCeilingY,
        archFloorY,
      } = re;
      const labelText = edge.broken
        ? `${isEn ? 'Broken' : '断链'}: ${edge.toFilePath}`
        : edge.triggerLabels[0] || edge.toFilePath;
      const availCorridorScreenPx =
        kind === 'horizontal-direct' ? corridorSpanX * zoom - 6 : Infinity;
      const corridorMaxUnscaledPx =
        kind === 'horizontal-direct'
          ? Math.max(28, Math.min(164, Math.floor(availCorridorScreenPx / basePillScale)))
          : 172;
      const crampedCorridorHidden = kind === 'horizontal-direct' && availCorridorScreenPx < 24;
      const rawContentPx = estimatePillTextPx(labelText) + horizPadPx;
      const estScreenW = Math.min(corridorMaxUnscaledPx, rawContentPx) * basePillScale;
      const estScreenH = 21 * basePillScale;
      return {
        edge,
        kind,
        isReturn,
        labelText,
        corridorMaxUnscaledPx,
        crampedCorridorHidden,
        scaledX: labelX * zoom,
        scaledY: labelY * zoom,
        estScreenW,
        estScreenH,
        archCeilingScreenY: archCeilingY !== undefined ? archCeilingY * zoom : undefined,
        archFloorScreenY: archFloorY !== undefined ? archFloorY * zoom : undefined,
      };
    });

    for (let pass = 0; pass < 4; pass += 1) {
      for (let i = 0; i < items.length; i += 1) {
        for (let j = i + 1; j < items.length; j += 1) {
          const a = items[i];
          const b = items[j];
          const minSepX = (a.estScreenW + b.estScreenW) / 2 + 6;
          const minSepY = Math.max(a.estScreenH, b.estScreenH) + 4;
          const dx = Math.abs(a.scaledX - b.scaledX);
          const dy = Math.abs(a.scaledY - b.scaledY);
          if (dx < minSepX && dy < minSepY) {
            const dir = b.scaledY > a.scaledY || (b.scaledY === a.scaledY && j > i) ? 1 : -1;
            const shift = (minSepY - dy) / 2;
            a.scaledY -= dir * shift;
            b.scaledY += dir * shift;
          }
        }
      }
    }

    // Clamp top-arch and bottom-arch pills outward so de-collision never pushes them onto card tops/bottoms
    for (const item of items) {
      if (item.archCeilingScreenY !== undefined) {
        const maxSafeY = item.archCeilingScreenY - item.estScreenH / 2 - 4;
        if (item.scaledY > maxSafeY) item.scaledY = maxSafeY;
      }
      if (item.archFloorScreenY !== undefined) {
        const minSafeY = item.archFloorScreenY + item.estScreenH / 2 + 4;
        if (item.scaledY < minSafeY) item.scaledY = minSafeY;
      }
    }
    for (let pass = 0; pass < 2; pass += 1) {
      for (let i = 0; i < items.length; i += 1) {
        for (let j = i + 1; j < items.length; j += 1) {
          const a = items[i];
          const b = items[j];
          const minSepX = (a.estScreenW + b.estScreenW) / 2 + 6;
          const minSepY = Math.max(a.estScreenH, b.estScreenH) + 4;
          const dx = Math.abs(a.scaledX - b.scaledX);
          const dy = Math.abs(a.scaledY - b.scaledY);
          if (dx >= minSepX || dy >= minSepY) continue;
          if (a.kind === 'bottom-arch' || b.kind === 'bottom-arch') {
            if (a.scaledY <= b.scaledY) b.scaledY = a.scaledY + minSepY;
            else a.scaledY = b.scaledY + minSepY;
          } else if (a.kind === 'top-arch' || b.kind === 'top-arch') {
            if (a.scaledY >= b.scaledY) b.scaledY = a.scaledY - minSepY;
            else a.scaledY = b.scaledY - minSepY;
          }
        }
      }
    }

    return items;
  }, [routedEdges, zoom, basePillScale, isCompactPillZoom, isEn]);

  return localizeNode(
    <div
      ref={containerRef}
      aria-hidden={!active ? 'true' : undefined}
      data-hidesign-flow-canvas={active ? 'true' : undefined}
      data-hidesign-flow-canvas-warm={!active ? 'true' : undefined}
      data-flow-effective-viewport={active ? graph.effectiveViewport : undefined}
      onPointerDown={handleCanvasPointerDown}
      onPointerMove={handleCanvasPointerMove}
      onPointerUp={handleCanvasPointerUp}
      onPointerCancel={handleCanvasPointerUp}
      onClickCapture={(e) => {
        if (Date.now() < suppressClickUntilRef.current) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      style={{
        touchAction: 'none',
        overscrollBehavior: 'contain',
        backgroundImage:
          'radial-gradient(var(--studio-flow-dot, rgba(24, 23, 21, 0.12)) 1px, transparent 1px)',
        backgroundSize: `${Math.max(12, Math.round(22 * zoom))}px ${Math.max(
          12,
          Math.round(22 * zoom)
        )}px`,
        backgroundPosition: `${Math.round(pan.x)}px ${Math.round(pan.y)}px`,
      }}
      className={
        active
          ? `relative h-full w-full min-h-0 flex-1 overflow-hidden bg-[#f6f5f2] select-none ${
              spacePressed ? 'cursor-grab active:cursor-grabbing' : 'cursor-default'
            }`
          : 'hidden'
      }
    >
      {/* Transformed World Plane (SVG Connectors & Broken-Link Ghost Cards) */}
      <div
        data-flow-world="true"
        style={{
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          transformOrigin: '0 0',
        }}
        className="pointer-events-none absolute top-0 left-0"
      >
        {/* Cross-Page SVG Navigation & Broken-Link Connectors Layer (dynamically bounded for negative/wide coordinates) */}
        <svg
          style={{
            left: svgWorldBounds.left,
            top: svgWorldBounds.top,
          }}
          width={svgWorldBounds.width}
          height={svgWorldBounds.height}
          viewBox={`${svgWorldBounds.left} ${svgWorldBounds.top} ${svgWorldBounds.width} ${svgWorldBounds.height}`}
          className="pointer-events-none absolute overflow-visible"
        >
          <defs>
            <marker
              id="hd-flow-arrow-valid"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--studio-flow-edge, #181715)" />
            </marker>
            <marker
              id="hd-flow-arrow-return"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--studio-flow-edge-return, #6e6b63)" />
            </marker>
            <marker
              id="hd-flow-arrow-broken"
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="var(--studio-flow-edge-broken, #c2410c)" />
            </marker>
          </defs>

          {routedEdges.map((re) => {
            const { edge, pathD, startX, startY, isReturn } = re;
            const isHighlighted =
              hoveredEdgeId === edge.id ||
              (hoveredNodeId !== null &&
                (edge.fromFilePath === hoveredNodeId || edge.toFilePath === hoveredNodeId));
            const isDimmed = hasFocusFilter && !isHighlighted;

            const strokeColor = edge.broken
              ? 'var(--studio-flow-edge-broken, #c2410c)'
              : isReturn
                ? 'var(--studio-flow-edge-return, #6e6b63)'
                : 'var(--studio-flow-edge, #181715)';
            const baseOpacity = edge.broken ? 0.94 : isReturn ? 0.56 : 0.78;
            const strokeOpacity = isHighlighted ? 1 : isDimmed ? 0.16 : baseOpacity;
            const strokeWidth = edge.broken
              ? isHighlighted
                ? 2.5
                : 2.2
              : isHighlighted
                ? 2.35
                : isReturn
                  ? 1.45
                  : 1.8;
            const dashArray = edge.broken ? '7 5' : isReturn ? '5 4' : undefined;
            const markerUrl = edge.broken
              ? 'url(#hd-flow-arrow-broken)'
              : isReturn && !isHighlighted
                ? 'url(#hd-flow-arrow-return)'
                : 'url(#hd-flow-arrow-valid)';

            return (
              <g
                key={edge.id}
                data-flow-edge={edge.id}
                data-flow-edge-broken={edge.broken ? 'true' : 'false'}
                data-flow-edge-return={isReturn ? 'true' : 'false'}
                style={{ transition: 'opacity 140ms ease' }}
                opacity={isDimmed ? 0.25 : 1}
              >
                <path
                  d={pathD}
                  fill="none"
                  stroke={
                    isHighlighted && isReturn && !edge.broken
                      ? 'var(--studio-flow-edge, #181715)'
                      : strokeColor
                  }
                  strokeWidth={strokeWidth}
                  strokeDasharray={dashArray}
                  strokeOpacity={isDimmed ? 0.65 : strokeOpacity}
                  markerEnd={markerUrl}
                />
                <circle
                  cx={startX}
                  cy={startY}
                  r={isHighlighted ? 4 : 3.2}
                  fill={
                    isHighlighted && isReturn && !edge.broken
                      ? 'var(--studio-flow-edge, #181715)'
                      : strokeColor
                  }
                  fillOpacity={isDimmed ? 0.5 : 0.9}
                />
              </g>
            );
          })}
        </svg>

        {/* Broken-Link Ghost Nodes (pure DOM, safe inside scaled world plane) */}
        {resolvedNodes.map((node) => {
          if (!node.isBrokenGhost) return null;
          const sourceEdge = graph.edges.find(
            (ed) => ed.broken && ed.toFilePath === node.filePath
          );
          const fromFp = sourceEdge?.fromFilePath || activeFilePath;
          return (
            <div
              key={`ghost:${node.id}`}
              data-flow-card={active ? 'true' : undefined}
              data-flow-broken-node={active ? node.filePath : undefined}
              onMouseEnter={() => setHoveredNodeId(node.id)}
              onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
              style={{
                left: node.x,
                top: node.y,
                width: node.width,
                minHeight: node.height,
              }}
              className="pointer-events-auto absolute flex flex-col justify-between rounded-[12px] border-2 border-dashed border-orange-400/90 bg-orange-50/90 p-4 shadow-[0_10px_26px_rgba(194,65,12,0.08)]"
            >
              <div>
                <div
                  data-flow-card-header="true"
                  onPointerDown={(e) => handleNodeHeaderPointerDown(e, node)}
                  className="flex cursor-grab items-center justify-between gap-2 active:cursor-grabbing"
                >
                  <span className="inline-flex items-center gap-1.5 rounded-[5px] bg-orange-600 px-2 py-0.5 text-[10.5px] font-medium text-white">
                    <Link2Off className="h-3 w-3" />
                    <span>断链缺失目标</span>
                  </span>
                  <span className="font-mono text-[11px] text-orange-900">
                    <RawText>{node.filePath}</RawText>
                  </span>
                </div>
                <p className="mt-2.5 text-[12px] leading-relaxed text-orange-950">
                  {isEn ? (
                    <>
                      Referenced by{' '}
                      <code className="font-mono">
                        <RawText>{fromFp}</RawText>
                      </code>
                      , but{' '}
                      <code className="font-mono">
                        <RawText>{node.filePath}</RawText>
                      </code>{' '}
                      has not been created yet.
                    </>
                  ) : (
                    <>
                      被页面{' '}
                      <code className="font-mono">
                        <RawText>{fromFp}</RawText>
                      </code>{' '}
                      跳转引用，但尚未创建{' '}
                      <code className="font-mono">
                        <RawText>{node.filePath}</RawText>
                      </code>
                      。
                    </>
                  )}
                </p>
              </div>

              {canWriteProject && onCreateBrokenLinkScreen && (
                <div className="mt-3 flex items-center gap-2">
                  <button
                    type="button"
                    disabled={agentBusy}
                    onClick={() => onCreateBrokenLinkScreen(node.filePath, fromFp, false)}
                    className="inline-flex flex-1 items-center justify-center gap-1 rounded-[7px] border border-orange-300 bg-white py-1.5 text-[11.5px] font-medium text-orange-950 hover:bg-orange-100/60 disabled:opacity-45"
                  >
                    <Plus className="h-3.5 w-3.5" /> 建空白页
                  </button>
                  {isLiveModel && (
                    <button
                      type="button"
                      disabled={agentBusy}
                      onClick={() => onCreateBrokenLinkScreen(node.filePath, fromFp, true)}
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded-[7px] border border-transparent bg-[#181715] py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-45"
                    >
                      <Wand2 className="h-3.5 w-3.5" /> AI 补全此页
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Screen Viewport Cards Layer: positioned in screen space with ZERO ancestor scale()
          above sandboxed OOPIF iframes (preventing Chromium Viz nested-scale OOPIF viewport clipping!) */}
      <div className="pointer-events-none absolute inset-0">
        {resolvedNodes.map((node) => {
          if (node.isBrokenGhost) return null;
          const isSelected = node.filePath === activeFilePath;
          const isHovered = hoveredNodeId === node.id;
          const screenX = pan.x + node.x * zoom;
          const screenY = pan.y + node.y * zoom;
          const scaledW = node.width * zoom;
          const scaledH = node.height * zoom;
          const scaledHeaderH = Math.round(Math.max(22, CARD_HEADER_HEIGHT * zoom));
          const headerContentScale = Math.max(0.64, Math.min(1, Math.pow(zoom, 0.62)));
          const headerInnerW = Math.round(scaledW / headerContentScale);
          const headerInnerH = Math.round(scaledHeaderH / headerContentScale);
          const inlineHeaderActions = zoom >= 0.76;
          const showHeaderActions = inlineHeaderActions || isHovered;
          const scaledRadius = Math.max(6, Math.round(12 * zoom));
          const singleIframeScale = (node.width * zoom) / node.virtualWidth;
          const nodeDoc = screenPreviewDocs[node.filePath] || '';
          const nodeRawHtml = project.files[node.filePath] || '';
          const effectiveCardPol =
            themePolarity ??
            (effectiveTweaks ? getTweaksThemePolarity(effectiveTweaks) : 'auto');
          const isDarkCardSurface =
            resolveEffectiveThemePolarity(
              effectiveTweaks || { densityScale: 1, fontMood: 'design-system', darkMode: false },
              combinedTokensCss,
              effectiveCardPol
            ).effectivePolarity === 'dark' ||
            (!designSystemOverride &&
              effectiveCardPol !== 'light' &&
              (isDarkHtmlSrcDoc(nodeDoc) || isDarkHtmlSrcDoc(nodeRawHtml)));
          const nodeSurfaceBg = isDarkCardSurface
            ? 'od-proto-surface-dark'
            : 'od-proto-surface-light';
          const isHydrated = hydratedScreenSet === null || hydratedScreenSet.has(node.filePath);

          return (
            <div
              key={node.id}
              data-flow-card={active ? 'true' : undefined}
              data-flow-screen={active ? node.filePath : undefined}
              onMouseEnter={() => setHoveredNodeId(node.id)}
              onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
              style={{
                left: 0,
                top: 0,
                width: scaledW,
                height: scaledH,
                borderRadius: scaledRadius,
                transform: `translate3d(${screenX}px, ${screenY}px, 0)`,
              }}
              className={`pointer-events-auto absolute flex flex-col overflow-hidden border bg-white transition-shadow ${
                isSelected
                  ? 'border-[#181715] ring-2 ring-[#181715]/15 shadow-[0_14px_34px_rgba(24,23,21,0.14)]'
                  : isHovered
                    ? 'border-black/[0.32] shadow-[0_12px_28px_rgba(24,23,21,0.12)]'
                    : 'border-black/[0.12] shadow-[0_8px_22px_rgba(24,23,21,0.08)]'
              }`}
            >
              <div
                style={{ height: scaledHeaderH }}
                className="relative shrink-0 overflow-hidden border-b border-black/[0.07] bg-[#faf9f6]"
              >
                <div
                  data-flow-card-header="true"
                  onPointerDown={(e) => handleNodeHeaderPointerDown(e, node)}
                  onDoubleClick={() => onSelectScreen(node.filePath, false)}
                  style={{
                    width: headerInnerW,
                    height: headerInnerH,
                    transform: `scale(${headerContentScale})`,
                    transformOrigin: '0 0',
                  }}
                  className="relative flex cursor-grab items-center justify-between gap-1.5 px-2.5 active:cursor-grabbing"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className="shrink-0 rounded bg-black/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#3d3c37]">
                      {node.code}
                    </span>
                    {node.isEntry && (
                      <span
                        className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[#181715] px-1.5 py-0.5 text-[10px] font-medium text-white"
                        title="项目主入口页面"
                      >
                        <Home className="h-2.5 w-2.5" /> 入口
                      </span>
                    )}
                    <span
                      data-i18n-raw="true"
                      className="min-w-0 flex-1 truncate text-[12px] font-medium text-[#181715]"
                      title={`${node.title} (${node.filePath})`}
                    >
                      <RawText>{node.title}</RawText>
                    </span>
                    {node.brokenOutgoingCount > 0 && (
                      <span
                        className="inline-flex shrink-0 items-center gap-0.5 rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-medium text-orange-800"
                        title={`${node.brokenOutgoingCount} 处断链跳转`}
                      >
                        <AlertTriangle className="h-2.5 w-2.5" />
                        {node.brokenOutgoingCount}
                      </span>
                    )}
                  </div>

                  <div
                    className={`${
                      inlineHeaderActions
                        ? 'flex shrink-0 items-center gap-1'
                        : ' absolute inset-y-0 right-1.5 flex items-center gap-1 bg-gradient-to-l from-[#faf9f6] via-[#faf9f6] via-80% to-transparent pl-5'
                    } transition-opacity duration-100 focus-within:pointer-events-auto focus-within:opacity-100 ${
                      showHeaderActions ? 'opacity-100' : 'pointer-events-none opacity-0'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectScreen(node.filePath, false)}
                      className="inline-flex items-center gap-1 rounded-[5px] border border-black/[0.1] bg-white px-1.5 py-0.5 text-[10.5px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                      title="退出全景画布并聚焦预览此页"
                    >
                      <Eye className="h-3 w-3" /> 聚焦
                    </button>
                    {canWriteProject && (
                      <button
                        type="button"
                        onClick={() => onSelectScreen(node.filePath, true)}
                        className="inline-flex items-center gap-1 rounded-[5px] border border-transparent bg-[#181715] px-1.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-[#2e2c29]"
                        title="进入此页可视化直改模式"
                      >
                        <MousePointerClick className="h-3 w-3" /> 直改
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Single-Transform Live Sandboxed Screen Viewport (click to focus, drag >5px to pan) */}
              <div
                data-flow-card-body={node.filePath}
                className={`relative flex-1 overflow-hidden ${
                  spacePressed ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
                } ${nodeSurfaceBg}`}
              >
                <FlowCardIframeSurface
                  filePath={node.filePath}
                  virtualWidth={node.virtualWidth}
                  virtualHeight={node.virtualHeight}
                  scale={singleIframeScale}
                  srcDoc={nodeDoc}
                  surfaceBgClass={nodeSurfaceBg}
                  hydrated={isHydrated}
                  onBindIframe={handleBindFlowIframe}
                  onIframeLoad={handleFlowIframeLoad}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Highlighted Incident Connectors Top Overlay (visible even if user dragged cards across edges) */}
      {hasFocusFilter && (
        <div
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            transformOrigin: '0 0',
          }}
          className="pointer-events-none absolute top-0 left-0 z-[9]"
        >
          <svg
            style={{
              left: svgWorldBounds.left,
              top: svgWorldBounds.top,
            }}
            width={svgWorldBounds.width}
            height={svgWorldBounds.height}
            viewBox={`${svgWorldBounds.left} ${svgWorldBounds.top} ${svgWorldBounds.width} ${svgWorldBounds.height}`}
            className="pointer-events-none absolute overflow-visible"
          >
            {routedEdges.map((re) => {
              const { edge, pathD, startX, startY, isReturn } = re;
              const isHighlighted =
                hoveredEdgeId === edge.id ||
                (hoveredNodeId !== null &&
                  (edge.fromFilePath === hoveredNodeId || edge.toFilePath === hoveredNodeId));
              if (!isHighlighted) return null;
              const strokeColor = edge.broken
                ? 'var(--studio-flow-edge-broken, #c2410c)'
                : 'var(--studio-flow-edge, #181715)';
              const dashArray = edge.broken ? '7 5' : isReturn ? '5 4' : undefined;
              const markerUrl = edge.broken
                ? 'url(#hd-flow-arrow-broken)'
                : 'url(#hd-flow-arrow-valid)';
              return (
                <g key={`hl:${edge.id}`}>
                  <path
                    d={pathD}
                    fill="none"
                    stroke={strokeColor}
                    strokeWidth={edge.broken ? 2.5 : 2.35}
                    strokeDasharray={dashArray}
                    markerEnd={markerUrl}
                  />
                  <circle cx={startX} cy={startY} r={4} fill={strokeColor} />
                </g>
              );
            })}
          </svg>
        </div>
      )}

      {/* Crisp Screen-Space Edge Label Pills Layer (corridor-aware, card-safe decollided, clickable to pan to target) */}
      <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
        {screenSpacePills.map((pill) => {
          const {
            edge,
            isReturn,
            labelText,
            corridorMaxUnscaledPx,
            crampedCorridorHidden,
            scaledX,
            scaledY,
          } = pill;
          const isHighlighted =
            hoveredEdgeId === edge.id ||
            (hoveredNodeId !== null &&
              (edge.fromFilePath === hoveredNodeId || edge.toFilePath === hoveredNodeId));
          if (crampedCorridorHidden && !isHighlighted) return null;
          const isDimmed = hasFocusFilter && !isHighlighted;
          const effectivePillScale = isHighlighted ? Math.max(0.92, basePillScale) : basePillScale;
          const maxPillWidth = isHighlighted ? 236 : corridorMaxUnscaledPx;
          const pillPaddingClass = isCompactPillZoom && !isHighlighted ? 'px-1.5' : 'px-2.5';
          const screenLabelX = pan.x + scaledX;
          const screenLabelY = pan.y + scaledY;

          return (
            <div
              key={`pill:${edge.id}`}
              style={{
                left: 0,
                top: 0,
                transform: `translate3d(${screenLabelX}px, ${screenLabelY}px, 0) translate(-50%, -50%) scale(${effectivePillScale})`,
                opacity: isDimmed ? 0.22 : 1,
                zIndex: isHighlighted ? 3 : 1,
              }}
              className="pointer-events-none absolute transition-opacity duration-150"
            >
              <span
                data-flow-edge-pill={active ? 'true' : undefined}
                data-i18n-raw="true"
                onMouseEnter={() => setHoveredEdgeId(edge.id)}
                onMouseLeave={() => setHoveredEdgeId((prev) => (prev === edge.id ? null : prev))}
                onClick={() => focusNodeInCanvas(edge.toFilePath)}
                style={{ maxWidth: maxPillWidth }}
                title={`${edge.fromFilePath} → ${edge.toFilePath}: ${labelText}`}
                className={`pointer-events-auto inline-block cursor-pointer truncate rounded-full border ${pillPaddingClass} py-0.5 font-mono text-[10.5px] leading-snug shadow-xs transition ${
                  edge.broken
                    ? 'border-orange-300 bg-orange-50 font-medium text-orange-900'
                    : isHighlighted
                      ? 'border-[#181715] bg-white font-medium text-[#181715] shadow-sm'
                      : isReturn
                        ? 'border-black/[0.11] bg-[#faf9f6]/95 text-[#64625b]'
                        : 'border-black/[0.15] bg-white/95 text-[#252421]'
                }`}
              >
                <RawText>{labelText}</RawText>
              </span>
            </div>
          );
        })}
      </div>

      {/* Top-Left Legend & Flow Summary Pill (shifts clear of floating left File Explorer drawer) */}
      <div
        data-flow-hud="true"
        style={{ left: 12 + safeInsetLeft }}
        className="absolute top-3 z-20 flex flex-wrap items-center gap-2.5 rounded-[8px] border border-black/[0.1] bg-white/95 px-3 py-1.5 text-[11px] text-[#3d3c37] shadow-[0_4px_14px_rgba(24,23,21,0.08)]"
      >
        <span className="font-medium text-[#181715]">
          {isEn
            ? `Flow Canvas · ${project.productGraph.screens.length} Screens`
            : `多页交互流画布 · ${project.productGraph.screens.length} 页`}
        </span>
        <span className="inline-flex items-center gap-1 rounded bg-black/[0.045] px-1.5 py-0.5 font-mono text-[10px] text-[#57554e]">
          {graph.effectiveViewport === 'mobile' ? (
            <Smartphone className="h-2.5 w-2.5 shrink-0" />
          ) : graph.effectiveViewport === 'tablet' ? (
            <Tablet className="h-2.5 w-2.5 shrink-0" />
          ) : (
            <Monitor className="h-2.5 w-2.5 shrink-0" />
          )}
          <RawText>{`${graph.virtualWidth}×${graph.virtualHeight}`}</RawText>
        </span>
        <span className="inline-flex items-center gap-1 text-[#68665f]">
          <span className="inline-block h-0.5 w-3.5 bg-[#181715]" />
          <span>跳转连线 ({graph.edges.filter((e) => !e.broken).length})</span>
        </span>
        {graph.brokenLinkCount > 0 && (
          <span className="inline-flex items-center gap-1 font-medium text-orange-800">
            <span className="inline-block h-0.5 w-3.5 border-t-2 border-dashed border-orange-600" />
            <span>断链高亮 ({graph.brokenLinkCount})</span>
          </span>
        )}
      </div>

      {/* Bottom-Right Container-Scoped Pan/Zoom Controls (shifts clear of floating right Tweaks drawer) */}
      <div
        data-flow-hud="true"
        style={{ right: 12 + safeInsetRight }}
        className="absolute bottom-3 z-20 inline-flex items-center gap-1 rounded-[9px] border border-black/[0.12] bg-white/95 p-1 text-[11.5px] shadow-[0_6px_18px_rgba(24,23,21,0.1)]"
      >
        <button
          type="button"
          onClick={() => stepZoom(-0.15)}
          className="grid h-6 w-6 place-items-center rounded-[5px] text-[#3d3c37] hover:bg-black/[0.05]"
          title="缩小画布"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => zoomToValue(1)}
          className="min-w-[46px] rounded-[5px] px-1.5 py-0.5 font-mono text-[11px] text-[#181715] hover:bg-black/[0.05]"
          title="重置 100% 缩放"
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          onClick={() => stepZoom(0.15)}
          className="grid h-6 w-6 place-items-center rounded-[5px] text-[#3d3c37] hover:bg-black/[0.05]"
          title="放大画布"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
        {hasCustomNodePositions && (
          <>
            <span className="mx-0.5 h-3.5 w-px bg-black/[0.1]" />
            <button
              type="button"
              onClick={resetCustomLayoutAndFit}
              className="inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[11px] text-[#3d3c37] hover:bg-black/[0.05] hover:text-[#181715]"
              title="恢复默认自动排列并适配全景"
            >
              <RotateCcw className="h-3 w-3" /> 重置布局
            </button>
          </>
        )}
        <span className="mx-0.5 h-3.5 w-px bg-black/[0.1]" />
        <button
          type="button"
          onClick={() => {
            fitAllToViewport();
          }}
          className="inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[11px] font-medium text-[#181715] hover:bg-black/[0.05]"
          title="缩放适配全部页面"
        >
          <Maximize2 className="h-3 w-3" /> 适配全景
        </button>
      </div>
    </div>
  );
};

export default PrototypeFlowCanvas;
