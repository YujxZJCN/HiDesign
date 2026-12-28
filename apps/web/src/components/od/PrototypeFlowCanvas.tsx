'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  Smartphone,
  Tablet,
  Wand2,
} from 'lucide-react';
import {
  analyzePrototypeFlowGraph,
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
import { buildPrototypeThumbnailSrcDoc } from '../../lib/thumbnailScale';
import { RawText, useI18n } from '../../lib/i18n';

export interface PrototypeFlowCanvasProps {
  project: ProjectRecord;
  activeFilePath: string;
  tokensCss: string;
  brandFontCss?: string;
  brandAssets?: readonly WorkspaceBrandAssetRecord[];
  tweaks?: DesignTweaks;
  themePolarity?: ThemePolarity;
  viewState?: PrototypeViewState;
  viewportPreset?: PrototypeFlowViewportPreset;
  initialStore?: Record<string, unknown>;
  canWriteProject?: boolean;
  isLiveModel?: boolean;
  agentBusy?: boolean;
  onSelectScreen: (filePath: string, openDirectEdit?: boolean) => void;
  onCreateBrokenLinkScreen?: (
    targetFilePath: string,
    fromFilePath: string,
    generateWithAi: boolean
  ) => void;
}

const MIN_ZOOM = 0.22;
const MAX_ZOOM = 1.6;
const CARD_HEADER_HEIGHT = 38;

interface RoutedFlowEdge {
  edge: PrototypeFlowEdge;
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
}

function evalCubicMidpoint(p0: number, p1: number, p2: number, p3: number): number {
  return 0.125 * p0 + 0.375 * p1 + 0.375 * p2 + 0.125 * p3;
}

function computeRoutedFlowEdges(
  nodes: readonly PrototypeFlowNode[],
  edges: readonly PrototypeFlowEdge[]
): RoutedFlowEdge[] {
  if (edges.length === 0 || nodes.length === 0) return [];
  const nodeById = new Map<string, PrototypeFlowNode>();
  for (const n of nodes) nodeById.set(n.id, n);

  const pairSet = new Set<string>(edges.map((e) => `${e.fromFilePath}->${e.toFilePath}`));

  type EdgeKind =
    | 'vertical-adjacent'
    | 'vertical-bypass'
    | 'top-arch'
    | 'bottom-arch'
    | 'horizontal-direct';

  interface ClassifiedEdge {
    edge: PrototypeFlowEdge;
    from: PrototypeFlowNode;
    to: PrototypeFlowNode;
    kind: EdgeKind;
    fromCx: number;
    fromCy: number;
    toCx: number;
    toCy: number;
    obstructingNodes: PrototypeFlowNode[];
  }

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

    if (Math.abs(toCx - fromCx) < minW * 0.65) {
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
          other.y + other.height > minY + 8 &&
          other.y < maxY - 8
      );
      classified.push({
        edge,
        from,
        to,
        kind: verticalBlockers.length > 0 ? 'vertical-bypass' : 'vertical-adjacent',
        fromCx,
        fromCy,
        toCx,
        toCy,
        obstructingNodes: verticalBlockers,
      });
      continue;
    }

    const leftCx = Math.min(fromCx, toCx);
    const rightCx = Math.max(fromCx, toCx);
    const corridorTop = Math.min(from.y, to.y) - 16;
    const corridorBottom = Math.max(from.y + from.height, to.y + to.height) + 16;
    const horizontalBlockers = nodes.filter((other) => {
      if (other.id === from.id || other.id === to.id) return false;
      const ocx = other.x + other.width / 2;
      if (ocx <= leftCx + 48 || ocx >= rightCx - 48) return false;
      // Check if card overlaps the linear Y interpolation corridor between from and to
      const t = (ocx - fromCx) / (toCx - fromCx);
      const lineY = fromCy + t * (toCy - fromCy);
      return (
        lineY >= other.y - 44 &&
        lineY <= other.y + other.height + 44 &&
        other.y + other.height >= corridorTop &&
        other.y <= corridorBottom
      );
    });

    if (horizontalBlockers.length > 0) {
      classified.push({
        edge,
        from,
        to,
        kind: toCx > fromCx ? 'top-arch' : 'bottom-arch',
        fromCx,
        fromCy,
        toCx,
        toCy,
        obstructingNodes: horizontalBlockers,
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
      });
    }
  }

  // Assign concentric lane indices for top-arch, bottom-arch, and vertical-bypass groups
  const topArchLaneById = new Map<string, number>();
  classified
    .filter((c) => c.kind === 'top-arch')
    .sort((a, b) => a.toCx - a.fromCx - (b.toCx - b.fromCx) || a.fromCx - b.fromCx)
    .forEach((c, idx) => topArchLaneById.set(c.edge.id, idx));

  const bottomArchLaneById = new Map<string, number>();
  classified
    .filter((c) => c.kind === 'bottom-arch')
    .sort((a, b) => a.fromCx - a.toCx - (b.fromCx - b.toCx) || b.toCx - a.toCx)
    .forEach((c, idx) => bottomArchLaneById.set(c.edge.id, idx));

  const bypassLaneById = new Map<string, number>();
  classified
    .filter((c) => c.kind === 'vertical-bypass')
    .sort((a, b) => Math.abs(a.toCy - a.fromCy) - Math.abs(b.toCy - b.fromCy))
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

  const routed: RoutedFlowEdge[] = [];

  for (const c of classified) {
    const { edge, from, to, kind, fromCx, fromCy, toCx, toCy, obstructingNodes } = c;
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
        pathD,
        startX,
        startY,
        labelX,
        labelY,
        isReturn: !goingDown && !edge.broken,
        boundsMinX: Math.min(startX, endX) - 72,
        boundsMaxX: Math.max(startX, endX) + 72,
        boundsMinY: Math.min(startY, endY),
        boundsMaxY: Math.max(startY, endY),
      });
      continue;
    }

    if (kind === 'vertical-bypass') {
      const goingDown = toCy >= fromCy;
      const lane = bypassLaneById.get(edge.id) ?? 0;
      const allGroup = [from, to, ...obstructingNodes];
      const maxRight = Math.max(...allGroup.map((n) => n.x + n.width));
      const startX = from.x + from.width;
      const endX = to.x + to.width;
      const startY = Math.round(from.y + CARD_HEADER_HEIGHT + (from.height - CARD_HEADER_HEIGHT) * (goingDown ? 0.62 : 0.38));
      const endY = Math.round(to.y + CARD_HEADER_HEIGHT + (to.height - CARD_HEADER_HEIGHT) * (goingDown ? 0.38 : 0.62));
      const apexX = maxRight + 56 + lane * 34;
      const ctrlX = Math.round((apexX - 0.25 * ((startX + endX) / 2)) / 0.75);
      const c1y = Math.round(startY + (endY - startY) * 0.18);
      const c2y = Math.round(endY - (endY - startY) * 0.18);
      const pathD = `M ${startX} ${startY} C ${ctrlX} ${c1y}, ${ctrlX} ${c2y}, ${endX} ${endY}`;
      const labelX = Math.round(evalCubicMidpoint(startX, ctrlX, ctrlX, endX));
      const labelY = Math.round(evalCubicMidpoint(startY, c1y, c2y, endY));
      routed.push({
        edge,
        pathD,
        startX,
        startY,
        labelX,
        labelY,
        isReturn: !goingDown && !edge.broken,
        boundsMinX: Math.min(startX, endX),
        boundsMaxX: apexX + 84,
        boundsMinY: Math.min(startY, endY),
        boundsMaxY: Math.max(startY, endY),
      });
      continue;
    }

    if (kind === 'top-arch') {
      const lane = topArchLaneById.get(edge.id) ?? 0;
      const allGroup = [from, to, ...obstructingNodes];
      const minTopY = Math.min(...allGroup.map((n) => n.y));
      const startX = Math.round(from.x + from.width * Math.min(0.86, 0.64 + lane * 0.08));
      const startY = from.y;
      const endX = Math.round(to.x + to.width * Math.max(0.14, 0.36 - lane * 0.08));
      const endY = to.y;
      const apexY = minTopY - (42 + lane * 30);
      const ctrlY = Math.round((apexY - 0.25 * ((startY + endY) / 2)) / 0.75);
      const spanX = endX - startX;
      const c1x = Math.round(startX + spanX * 0.15);
      const c2x = Math.round(endX - spanX * 0.15);
      const pathD = `M ${startX} ${startY} C ${c1x} ${ctrlY}, ${c2x} ${ctrlY}, ${endX} ${endY}`;
      const labelX = Math.round(evalCubicMidpoint(startX, c1x, c2x, endX));
      const labelY = Math.round(evalCubicMidpoint(startY, ctrlY, ctrlY, endY));
      routed.push({
        edge,
        pathD,
        startX,
        startY,
        labelX,
        labelY,
        isReturn: false,
        boundsMinX: Math.min(startX, endX),
        boundsMaxX: Math.max(startX, endX),
        boundsMinY: apexY - 22,
        boundsMaxY: Math.max(startY, endY),
      });
      continue;
    }

    if (kind === 'bottom-arch') {
      const lane = bottomArchLaneById.get(edge.id) ?? 0;
      const allGroup = [from, to, ...obstructingNodes];
      const maxBottomY = Math.max(...allGroup.map((n) => n.y + n.height));
      const startX = Math.round(from.x + from.width * Math.max(0.14, 0.36 - lane * 0.08));
      const startY = from.y + from.height;
      const endX = Math.round(to.x + to.width * Math.min(0.86, 0.64 + lane * 0.08));
      const endY = to.y + to.height;
      const apexY = maxBottomY + (42 + lane * 30);
      const ctrlY = Math.round((apexY - 0.25 * ((startY + endY) / 2)) / 0.75);
      const spanX = startX - endX;
      const c1x = Math.round(startX - spanX * 0.15);
      const c2x = Math.round(endX + spanX * 0.15);
      const pathD = `M ${startX} ${startY} C ${c1x} ${ctrlY}, ${c2x} ${ctrlY}, ${endX} ${endY}`;
      const labelX = Math.round(evalCubicMidpoint(startX, c1x, c2x, endX));
      const labelY = Math.round(evalCubicMidpoint(startY, ctrlY, ctrlY, endY));
      routed.push({
        edge,
        pathD,
        startX,
        startY,
        labelX,
        labelY,
        isReturn: !edge.broken,
        boundsMinX: Math.min(startX, endX),
        boundsMaxX: Math.max(startX, endX),
        boundsMinY: Math.min(startY, endY),
        boundsMaxY: apexY + 22,
      });
      continue;
    }

    // horizontal-direct
    const isBack = toCx < fromCx;
    const startX = isBack ? from.x : from.x + from.width;
    const endX = isBack ? to.x + to.width : to.x;
    const startY = resolveSidePortY(from, isBack ? 'L' : 'R', isBack, 'out', c);
    const endY = resolveSidePortY(to, isBack ? 'R' : 'L', isBack, 'in', c);
    const dx = Math.max(64, Math.round(Math.abs(endX - startX) * 0.44));
    const c1x = isBack ? startX - dx : startX + dx;
    const c2x = isBack ? endX + dx : endX - dx;
    const pathD = `M ${startX} ${startY} C ${c1x} ${startY}, ${c2x} ${endY}, ${endX} ${endY}`;
    const labelX = Math.round(evalCubicMidpoint(startX, c1x, c2x, endX));
    const labelY = Math.round(evalCubicMidpoint(startY, startY, endY, endY));
    routed.push({
      edge,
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

  // Deterministic label pill de-collision pass so adjacent edge pills never overlap
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = 0; i < routed.length; i += 1) {
      for (let j = i + 1; j < routed.length; j += 1) {
        const a = routed[i];
        const b = routed[j];
        if (Math.abs(a.labelX - b.labelX) < 132 && Math.abs(a.labelY - b.labelY) < 23) {
          const dir = b.labelY >= a.labelY ? 1 : -1;
          const shift = Math.ceil((24 - Math.abs(a.labelY - b.labelY)) / 2);
          a.labelY -= dir * shift;
          b.labelY += dir * shift;
          a.boundsMinY = Math.min(a.boundsMinY, a.labelY - 14);
          a.boundsMaxY = Math.max(a.boundsMaxY, a.labelY + 14);
          b.boundsMinY = Math.min(b.boundsMinY, b.labelY - 14);
          b.boundsMaxY = Math.max(b.boundsMaxY, b.labelY + 14);
        }
      }
    }
  }

  return routed;
}

export const PrototypeFlowCanvas: React.FC<PrototypeFlowCanvasProps> = ({
  project,
  activeFilePath,
  tokensCss,
  brandFontCss = '',
  brandAssets,
  tweaks,
  themePolarity,
  viewState = 'populated',
  viewportPreset = 'auto',
  initialStore,
  canWriteProject = true,
  isLiveModel = false,
  agentBusy = false,
  onSelectScreen,
  onCreateBrokenLinkScreen,
}) => {
  const { isEn, localizeNode } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const graph: PrototypeFlowGraph = useMemo(
    () => analyzePrototypeFlowGraph(project, { viewport: viewportPreset }),
    [project, viewportPreset]
  );

  const [zoom, setZoom] = useState<number>(0.72);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 32, y: 28 });
  const [customPositionState, setCustomPositionState] = useState<{
    scopeKey: string;
    byNodeId: Record<string, { x: number; y: number }>;
  }>(() => ({
    scopeKey: `${project.id}:${graph.effectiveViewport}:${graph.virtualWidth}`,
    byNodeId: {},
  }));
  const currentScopeKey = `${project.id}:${graph.effectiveViewport}:${graph.virtualWidth}`;
  const customPositions =
    customPositionState.scopeKey === currentScopeKey ? customPositionState.byNodeId : {};
  const [spacePressed, setSpacePressed] = useState(false);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);

  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const panRef = useRef(pan);
  panRef.current = pan;

  const dragStateRef = useRef<
    | {
        mode: 'pan';
        pointerId: number;
        startClientX: number;
        startClientY: number;
        startPanX: number;
        startPanY: number;
      }
    | {
        mode: 'node';
        pointerId: number;
        nodeId: string;
        startClientX: number;
        startClientY: number;
        startNodeX: number;
        startNodeY: number;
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

  const routedEdges = useMemo(
    () => computeRoutedFlowEdges(resolvedNodes, graph.edges),
    [resolvedNodes, graph.edges]
  );

  const fitAllToViewport = useCallback((): boolean => {
    const el = containerRef.current;
    if (!el || resolvedNodes.length === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 40 || rect.height <= 40) return false;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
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
    const contentW = Math.max(300, maxX - minX);
    const contentH = Math.max(240, maxY - minY);
    const padX = 56;
    const padTop = 62;
    const padBottom = 62;
    const availW = Math.max(120, rect.width - padX * 2);
    const availH = Math.max(120, rect.height - padTop - padBottom);
    const scaleX = availW / contentW;
    const scaleY = availH / contentH;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(1.05, Math.min(scaleX, scaleY)));
    const nextPanX = Math.round(padX + (availW - contentW * nextZoom) / 2 - minX * nextZoom);
    const nextPanY = Math.round(padTop + (availH - contentH * nextZoom) / 2 - minY * nextZoom);
    setZoom(nextZoom);
    setPan({ x: nextPanX, y: nextPanY });
    return true;
  }, [resolvedNodes, routedEdges]);

  // Reset node overrides & camera fit state whenever project or effective viewport geometry changes
  const prevScopeKeyRef = useRef(currentScopeKey);
  const didInitialFitRef = useRef(false);
  useEffect(() => {
    if (prevScopeKeyRef.current === currentScopeKey) return;
    prevScopeKeyRef.current = currentScopeKey;
    dragStateRef.current = null;
    setSpacePressed(false);
    setHoveredNodeId(null);
    setHoveredEdgeId(null);
    setCustomPositionState({ scopeKey: currentScopeKey, byNodeId: {} });
    didInitialFitRef.current = false;
  }, [currentScopeKey]);

  // Fit on initial mount (and retry via ResizeObserver if container starts at 0x0)
  useEffect(() => {
    if (didInitialFitRef.current || resolvedNodes.length === 0) return;
    if (fitAllToViewport()) {
      didInitialFitRef.current = true;
      return;
    }
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (!didInitialFitRef.current && fitAllToViewport()) {
        didInitialFitRef.current = true;
        ro.disconnect();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitAllToViewport, resolvedNodes.length, currentScopeKey]);

  // Container-scoped non-passive wheel listener: pinch/Cmd+Wheel zooms around cursor, 2-finger scroll pans
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = el.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;

      if (e.ctrlKey || e.metaKey) {
        const curZ = zoomRef.current;
        const factor = Math.exp(-e.deltaY * 0.0045);
        const nextZ = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, curZ * factor));
        const curPan = panRef.current;
        const worldX = (localX - curPan.x) / curZ;
        const worldY = (localY - curPan.y) / curZ;
        setZoom(nextZ);
        setPan({
          x: localX - worldX * nextZ,
          y: localY - worldY * nextZ,
        });
      } else {
        setPan((prev) => ({
          x: prev.x - e.deltaX,
          y: prev.y - e.deltaY,
        }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Container-scoped Spacebar drag pan when canvas has focus or hover, releasing cleanly on window blur
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        const t = e.target as HTMLElement | null;
        if (
          t &&
          (t.tagName === 'INPUT' ||
            t.tagName === 'TEXTAREA' ||
            t.tagName === 'SELECT' ||
            t.tagName === 'BUTTON' ||
            t.isContentEditable)
        ) {
          return;
        }
        setSpacePressed(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePressed(false);
    };
    const releasePanState = () => {
      setSpacePressed(false);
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
  }, []);

  const combinedTokensCss = useMemo(
    () => [tokensCss, brandFontCss].filter(Boolean).join('\n'),
    [tokensCss, brandFontCss]
  );

  const allowExternalAssets = Boolean(project.productGraph.prototypeConfig?.allowExternalAssets);
  const effectiveTweaks = tweaks ?? project.productGraph.tweaks;

  const screenPreviewDocs = useMemo(() => {
    const out: Record<string, string> = {};
    for (const node of graph.nodes) {
      if (node.isBrokenGhost) continue;
      const raw = project.files[node.filePath] || '';
      out[node.filePath] = buildPrototypeThumbnailSrcDoc({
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
      });
    }
    return out;
  }, [
    graph.nodes,
    project.files,
    combinedTokensCss,
    effectiveTweaks,
    themePolarity,
    viewState,
    initialStore,
    brandAssets,
    isEn,
    allowExternalAssets,
  ]);

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    const targetEl = e.target as HTMLElement | null;
    if (
      e.button === 0 &&
      !spacePressed &&
      targetEl?.closest?.('[data-flow-card="true"], [data-flow-hud="true"], [data-flow-edge-pill="true"]')
    ) {
      return;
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
    };
  };

  const handleNodeHeaderPointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    node: PrototypeFlowNode
  ) => {
    if (e.button !== 0 || spacePressed) return;
    if ((e.target as HTMLElement | null)?.closest?.('button')) return;
    e.preventDefault();
    e.stopPropagation();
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
    };
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    if (drag.mode === 'pan') {
      setPan({
        x: drag.startPanX + (e.clientX - drag.startClientX),
        y: drag.startPanY + (e.clientY - drag.startClientY),
      });
    } else {
      const z = zoomRef.current || 1;
      const nextX = Math.round(drag.startNodeX + (e.clientX - drag.startClientX) / z);
      const nextY = Math.round(drag.startNodeY + (e.clientY - drag.startClientY) / z);
      setCustomPositionState((prev) => ({
        scopeKey: currentScopeKey,
        byNodeId: {
          ...(prev.scopeKey === currentScopeKey ? prev.byNodeId : {}),
          [drag.nodeId]: { x: nextX, y: nextY },
        },
      }));
    }
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragStateRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
  };

  const stepZoom = (delta: number) => {
    const el = containerRef.current;
    const curZ = zoomRef.current;
    const nextZ = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round((curZ + delta) * 100) / 100));
    if (!el) {
      setZoom(nextZ);
      return;
    }
    const rect = el.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const curPan = panRef.current;
    const worldX = (cx - curPan.x) / curZ;
    const worldY = (cy - curPan.y) / curZ;
    setZoom(nextZ);
    setPan({ x: cx - worldX * nextZ, y: cy - worldY * nextZ });
  };

  const hasFocusFilter = Boolean(hoveredNodeId || hoveredEdgeId);

  return localizeNode(
    <div
      ref={containerRef}
      data-hidesign-flow-canvas="true"
      data-flow-effective-viewport={graph.effectiveViewport}
      onPointerDown={handleCanvasPointerDown}
      onPointerMove={handleCanvasPointerMove}
      onPointerUp={handleCanvasPointerUp}
      onPointerCancel={handleCanvasPointerUp}
      style={{
        touchAction: 'none',
        overscrollBehavior: 'contain',
        backgroundImage: 'radial-gradient(rgba(24, 23, 21, 0.12) 1px, transparent 1px)',
        backgroundSize: `${Math.max(12, Math.round(22 * zoom))}px ${Math.max(
          12,
          Math.round(22 * zoom)
        )}px`,
        backgroundPosition: `${Math.round(pan.x)}px ${Math.round(pan.y)}px`,
      }}
      className={`relative h-full w-full min-h-0 flex-1 overflow-hidden bg-[#f6f5f2] select-none ${
        spacePressed ? 'cursor-grab active:cursor-grabbing' : 'cursor-default'
      }`}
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
        {/* Cross-Page SVG Navigation & Broken-Link Connectors Layer */}
        <svg
          width="4000"
          height="3000"
          className="pointer-events-none absolute top-0 left-0 overflow-visible"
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
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#181715" />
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
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#6e6b63" />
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
              <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#c2410c" />
            </marker>
          </defs>

          {routedEdges.map((re) => {
            const { edge, pathD, startX, startY, labelX, labelY, isReturn } = re;
            const isHighlighted =
              hoveredEdgeId === edge.id ||
              (hoveredNodeId !== null &&
                (edge.fromFilePath === hoveredNodeId || edge.toFilePath === hoveredNodeId));
            const isDimmed = hasFocusFilter && !isHighlighted;

            const strokeColor = edge.broken ? '#c2410c' : isReturn ? '#6e6b63' : '#181715';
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

            const labelText = edge.broken
              ? `${isEn ? 'Broken' : '断链'}: ${edge.toFilePath}`
              : edge.triggerLabels[0] || edge.toFilePath;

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
                  stroke={isHighlighted && isReturn && !edge.broken ? '#181715' : strokeColor}
                  strokeWidth={strokeWidth}
                  strokeDasharray={dashArray}
                  strokeOpacity={isDimmed ? 0.65 : strokeOpacity}
                  markerEnd={markerUrl}
                />
                <circle
                  cx={startX}
                  cy={startY}
                  r={isHighlighted ? 4 : 3.2}
                  fill={isHighlighted && isReturn && !edge.broken ? '#181715' : strokeColor}
                  fillOpacity={isDimmed ? 0.5 : 0.9}
                />
                <foreignObject
                  x={labelX - 88}
                  y={labelY - 12}
                  width="176"
                  height="24"
                  className="overflow-visible"
                >
                  <div className="flex justify-center">
                    <span
                      data-flow-edge-pill="true"
                      data-i18n-raw="true"
                      onMouseEnter={() => setHoveredEdgeId(edge.id)}
                      onMouseLeave={() =>
                        setHoveredEdgeId((prev) => (prev === edge.id ? null : prev))
                      }
                      title={`${edge.fromFilePath} → ${edge.toFilePath}: ${labelText}`}
                      className={`pointer-events-auto max-w-[172px] truncate rounded-full border px-2 py-0.5 font-mono text-[10px] shadow-xs transition ${
                        edge.broken
                          ? 'border-orange-300 bg-orange-50 font-medium text-orange-900'
                          : isHighlighted
                            ? 'border-[#181715] bg-white font-medium text-[#181715] shadow-sm'
                            : isReturn
                              ? 'border-black/[0.09] bg-[#faf9f6]/95 text-[#68665f]'
                              : 'border-black/[0.14] bg-white/95 text-[#2e2c29]'
                      }`}
                    >
                      <RawText>{labelText}</RawText>
                    </span>
                  </div>
                </foreignObject>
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
              data-flow-card="true"
              data-flow-broken-node={node.filePath}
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
                      Referenced by <code className="font-mono"><RawText>{fromFp}</RawText></code>,
                      but <code className="font-mono"><RawText>{node.filePath}</RawText></code> has
                      not been created yet.
                    </>
                  ) : (
                    <>
                      被页面 <code className="font-mono"><RawText>{fromFp}</RawText></code> 跳转引用，但尚未创建{' '}
                      <code className="font-mono"><RawText>{node.filePath}</RawText></code>。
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
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded-[7px] bg-[#181715] py-1.5 text-[11.5px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-45"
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
          const scaledHeaderH = CARD_HEADER_HEIGHT * zoom;
          const scaledRadius = Math.max(6, Math.round(12 * zoom));
          const singleIframeScale = (node.width * zoom) / node.virtualWidth;

          return (
            <div
              key={node.id}
              data-flow-card="true"
              data-flow-screen={node.filePath}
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
                  onPointerDown={(e) => handleNodeHeaderPointerDown(e, node)}
                  onDoubleClick={() => onSelectScreen(node.filePath, false)}
                  style={{
                    width: node.width,
                    height: CARD_HEADER_HEIGHT,
                    transform: `scale(${zoom})`,
                    transformOrigin: '0 0',
                  }}
                  className="flex cursor-grab items-center justify-between gap-2 px-2.5 active:cursor-grabbing"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="rounded bg-black/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#3d3c37]">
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
                      className="truncate text-[12px] font-medium text-[#181715]"
                      title={`${node.title} (${node.filePath})`}
                    >
                      <RawText>{node.title}</RawText>
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {node.brokenOutgoingCount > 0 && (
                      <span
                        className="inline-flex items-center gap-0.5 rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-medium text-orange-800"
                        title={`${node.brokenOutgoingCount} 处断链跳转`}
                      >
                        <AlertTriangle className="h-2.5 w-2.5" />
                        {node.brokenOutgoingCount}
                      </span>
                    )}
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
                        className="inline-flex items-center gap-1 rounded-[5px] bg-[#181715] px-1.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-[#2e2c29]"
                        title="进入此页可视化直改模式"
                      >
                        <MousePointerClick className="h-3 w-3" /> 直改
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Single-Transform Live Sandboxed Screen Viewport (zero nested CSS scale on OOPIF) */}
              <div
                onClick={() => onSelectScreen(node.filePath, false)}
                className="relative flex-1 cursor-pointer overflow-hidden bg-white"
              >
                <div
                  className="pointer-events-none absolute top-0 left-0 origin-top-left"
                  style={{
                    width: node.virtualWidth,
                    height: node.virtualHeight,
                    transform: `scale(${singleIframeScale})`,
                  }}
                >
                  <iframe
                    title={`flow-${node.filePath}`}
                    sandbox="allow-scripts"
                    srcDoc={screenPreviewDocs[node.filePath] || ''}
                    tabIndex={-1}
                    className="block h-full w-full border-0 bg-white"
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Top-Left Legend & Flow Summary Pill */}
      <div
        data-flow-hud="true"
        className="absolute top-3 left-3 z-20 flex flex-wrap items-center gap-2.5 rounded-[8px] border border-black/[0.1] bg-white/95 px-3 py-1.5 text-[11px] text-[#3d3c37] shadow-[0_4px_14px_rgba(24,23,21,0.08)]"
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

      {/* Bottom-Right Container-Scoped Pan/Zoom Controls */}
      <div
        data-flow-hud="true"
        className="absolute right-3 bottom-3 z-20 inline-flex items-center gap-1 rounded-[8px] border border-black/[0.12] bg-white/95 p-1 text-[11.5px] shadow-[0_6px_18px_rgba(24,23,21,0.1)]"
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
          onClick={() => setZoom(1)}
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
