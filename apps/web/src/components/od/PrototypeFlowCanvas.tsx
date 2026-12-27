'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Eye,
  Home,
  Link2Off,
  Maximize2,
  Minus,
  MousePointerClick,
  Plus,
  Wand2,
} from 'lucide-react';
import {
  analyzePrototypeFlowGraph,
  type ProjectRecord,
  type PrototypeFlowGraph,
  type PrototypeFlowNode,
} from '@hidesign/shared';
import { buildStandaloneInlinedHtml } from '../../lib/exporters';
import { RawText, useI18n } from '../../lib/i18n';

export interface PrototypeFlowCanvasProps {
  project: ProjectRecord;
  activeFilePath: string;
  tokensCss: string;
  brandFontCss?: string;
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

export const PrototypeFlowCanvas: React.FC<PrototypeFlowCanvasProps> = ({
  project,
  activeFilePath,
  tokensCss,
  brandFontCss = '',
  canWriteProject = true,
  isLiveModel = false,
  agentBusy = false,
  onSelectScreen,
  onCreateBrokenLinkScreen,
}) => {
  const { isEn, localizeNode } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const graph: PrototypeFlowGraph = useMemo(() => analyzePrototypeFlowGraph(project), [project]);

  const [zoom, setZoom] = useState<number>(0.72);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 32, y: 28 });
  const [customPositionState, setCustomPositionState] = useState<{
    projectId: string;
    byNodeId: Record<string, { x: number; y: number }>;
  }>(() => ({ projectId: project.id, byNodeId: {} }));
  const customPositions =
    customPositionState.projectId === project.id ? customPositionState.byNodeId : {};
  const [spacePressed, setSpacePressed] = useState(false);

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

  const nodeById = useMemo(() => {
    const map = new Map<string, PrototypeFlowNode>();
    for (const n of resolvedNodes) map.set(n.id, n);
    return map;
  }, [resolvedNodes]);

  const fitAllToViewport = useCallback(() => {
    const el = containerRef.current;
    if (!el || resolvedNodes.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 40 || rect.height <= 40) return;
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
    const contentW = Math.max(300, maxX - minX);
    const contentH = Math.max(240, maxY - minY);
    const pad = 64;
    const scaleX = (rect.width - pad * 2) / contentW;
    const scaleY = (rect.height - pad * 2) / contentH;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(1.05, Math.min(scaleX, scaleY)));
    const nextPanX = Math.round((rect.width - contentW * nextZoom) / 2 - minX * nextZoom);
    const nextPanY = Math.round((rect.height - contentH * nextZoom) / 2 - minY * nextZoom);
    setZoom(nextZoom);
    setPan({ x: nextPanX, y: nextPanY });
  }, [resolvedNodes]);

  // Reset node overrides & camera fit state whenever active project changes
  const prevProjectIdRef = useRef(project.id);
  const didInitialFitRef = useRef(false);
  useEffect(() => {
    if (prevProjectIdRef.current === project.id) return;
    prevProjectIdRef.current = project.id;
    dragStateRef.current = null;
    setSpacePressed(false);
    setCustomPositionState({ projectId: project.id, byNodeId: {} });
    setZoom(0.72);
    setPan({ x: 32, y: 28 });
    didInitialFitRef.current = false;
  }, [project.id]);

  // Fit on initial mount (and after switching projects)
  useEffect(() => {
    if (didInitialFitRef.current || resolvedNodes.length === 0) return;
    didInitialFitRef.current = true;
    fitAllToViewport();
  }, [fitAllToViewport, resolvedNodes.length, project.id]);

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

  const screenPreviewDocs = useMemo(() => {
    const out: Record<string, string> = {};
    for (const node of graph.nodes) {
      if (node.isBrokenGhost) continue;
      const raw = (project.files[node.filePath] || '').replace(
        /<script\b[\s\S]*?<\/script>/gi,
        ''
      );
      out[node.filePath] = buildStandaloneInlinedHtml(
        raw,
        combinedTokensCss,
        project.productGraph.tweaks
      );
    }
    return out;
  }, [graph.nodes, project.files, combinedTokensCss, project.productGraph.tweaks]);

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    const targetEl = e.target as HTMLElement | null;
    if (
      e.button === 0 &&
      !spacePressed &&
      targetEl?.closest?.('[data-flow-card="true"], [data-flow-hud="true"]')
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
        projectId: project.id,
        byNodeId: {
          ...(prev.projectId === project.id ? prev.byNodeId : {}),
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

  return localizeNode(
    <div
      ref={containerRef}
      data-hidesign-flow-canvas="true"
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
      {/* Transformed World Plane */}
      <div
        data-flow-world="true"
        style={{
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          transformOrigin: '0 0',
        }}
        className="absolute top-0 left-0"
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

          {graph.edges.map((edge, idx) => {
            const fromNode = nodeById.get(edge.fromFilePath);
            const toNode = nodeById.get(edge.toFilePath);
            if (!fromNode || !toNode) return null;

            const isBackwards = toNode.x <= fromNode.x;
            const startX = isBackwards ? fromNode.x : fromNode.x + fromNode.width;
            const startY = fromNode.y + Math.min(fromNode.height - 36, 86 + (idx % 3) * 28);
            const endX = isBackwards ? toNode.x + toNode.width : toNode.x;
            const endY = toNode.y + Math.min(toNode.height - 36, 72 + (idx % 3) * 24);

            const dx = Math.max(76, Math.abs(endX - startX) * 0.46);
            const c1x = isBackwards ? startX - dx : startX + dx;
            const c2x = isBackwards ? endX + dx : endX - dx;
            const pathD = `M ${startX} ${startY} C ${c1x} ${startY}, ${c2x} ${endY}, ${endX} ${endY}`;
            const midX = Math.round((startX + c1x + c2x + endX) / 4);
            const midY = Math.round((startY + endY) / 2);
            const labelText = edge.broken
              ? `${isEn ? 'Broken' : '断链'}: ${edge.toFilePath}`
              : edge.triggerLabels[0] || edge.toFilePath;

            return (
              <g
                key={edge.id}
                data-flow-edge={edge.id}
                data-flow-edge-broken={edge.broken ? 'true' : 'false'}
              >
                <path
                  d={pathD}
                  fill="none"
                  stroke={edge.broken ? '#c2410c' : '#181715'}
                  strokeWidth={edge.broken ? 2.2 : 1.75}
                  strokeDasharray={edge.broken ? '7 5' : undefined}
                  strokeOpacity={edge.broken ? 0.92 : 0.72}
                  markerEnd={
                    edge.broken ? 'url(#hd-flow-arrow-broken)' : 'url(#hd-flow-arrow-valid)'
                  }
                />
                <circle
                  cx={startX}
                  cy={startY}
                  r="3.5"
                  fill={edge.broken ? '#c2410c' : '#181715'}
                />
                <foreignObject
                  x={midX - 84}
                  y={midY - 12}
                  width="168"
                  height="24"
                  className="overflow-visible"
                >
                  <div className="flex justify-center">
                    <span
                      data-i18n-raw="true"
                      className={`max-w-[164px] truncate rounded-full border px-2 py-0.5 font-mono text-[10px] shadow-xs ${
                        edge.broken
                          ? 'border-orange-300 bg-orange-50 font-medium text-orange-900'
                          : 'border-black/[0.12] bg-white/95 text-[#3d3c37]'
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

        {/* Screen Viewport Nodes & Broken-Link Ghost Nodes */}
        {resolvedNodes.map((node) => {
          if (node.isBrokenGhost) {
            const sourceEdge = graph.edges.find(
              (ed) => ed.broken && ed.toFilePath === node.filePath
            );
            const fromFp = sourceEdge?.fromFilePath || activeFilePath;
            return (
              <div
                key={`ghost:${node.id}`}
                data-flow-card="true"
                data-flow-broken-node={node.filePath}
                style={{
                  left: node.x,
                  top: node.y,
                  width: node.width,
                  minHeight: node.height,
                }}
                className="absolute flex flex-col justify-between rounded-[12px] border-2 border-dashed border-orange-400/90 bg-orange-50/90 p-4 shadow-[0_10px_26px_rgba(194,65,12,0.08)]"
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
          }

          const isSelected = node.filePath === activeFilePath;
          return (
            <div
              key={node.id}
              data-flow-card="true"
              data-flow-screen={node.filePath}
              style={{
                left: node.x,
                top: node.y,
                width: node.width,
                height: node.height,
              }}
              className={`absolute flex flex-col overflow-hidden rounded-[12px] border bg-white transition-shadow ${
                isSelected
                  ? 'border-[#181715] ring-2 ring-[#181715]/15 shadow-[0_14px_34px_rgba(24,23,21,0.14)]'
                  : 'border-black/[0.12] shadow-[0_8px_22px_rgba(24,23,21,0.08)] hover:border-black/[0.28]'
              }`}
            >
              <div
                onPointerDown={(e) => handleNodeHeaderPointerDown(e, node)}
                onDoubleClick={() => onSelectScreen(node.filePath, false)}
                className="flex cursor-grab items-center justify-between gap-2 border-b border-black/[0.07] bg-[#faf9f6] px-3 py-2 active:cursor-grabbing"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="rounded bg-black/[0.07] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#3d3c37]">
                    {node.code}
                  </span>
                  {node.isEntry && (
                    <span
                      className="inline-flex items-center gap-0.5 rounded bg-[#181715] px-1.5 py-0.5 text-[10px] font-medium text-white"
                      title="项目主入口页面"
                    >
                      <Home className="h-2.5 w-2.5" /> 入口
                    </span>
                  )}
                  <span
                    data-i18n-raw="true"
                    className="truncate text-[12.5px] font-medium text-[#181715]"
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
                    className="inline-flex items-center gap-1 rounded-[5px] border border-black/[0.1] bg-white px-2 py-0.5 text-[10.5px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
                    title="退出全景画布并聚焦预览此页"
                  >
                    <Eye className="h-3 w-3" /> 聚焦
                  </button>
                  {canWriteProject && (
                    <button
                      type="button"
                      onClick={() => onSelectScreen(node.filePath, true)}
                      className="inline-flex items-center gap-1 rounded-[5px] bg-[#181715] px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-[#2e2c29]"
                      title="进入此页可视化直改模式"
                    >
                      <MousePointerClick className="h-3 w-3" /> 直改
                    </button>
                  )}
                </div>
              </div>

              {/* Scaled Live Screen Viewport */}
              <div
                onClick={() => onSelectScreen(node.filePath, false)}
                className="relative flex-1 cursor-pointer overflow-hidden bg-white"
              >
                <iframe
                  title={`flow-${node.filePath}`}
                  sandbox=""
                  srcDoc={screenPreviewDocs[node.filePath] || ''}
                  tabIndex={-1}
                  style={{
                    width: 1280,
                    height: 830,
                    transform: `scale(${node.width / 1280})`,
                    transformOrigin: '0 0',
                  }}
                  className="pointer-events-none absolute top-0 left-0 border-0"
                />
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
          onClick={fitAllToViewport}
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
