'use client';

import React from 'react';
import {
  getSketchItemCenter,
  wrapSketchLabelLines,
  type NormalizedSketchItem,
} from '@hidesign/shared';
import {
  computeSketchLabelSurfaceLuminance,
  guardSketchLabelColorContrast,
} from '../../lib/sketchSvgColor';

function resolveSketchLabelFill(
  s: NormalizedSketchItem,
  opts: {
    stroke: string;
    fill: string;
    fillOpacity?: number;
    preserveStyle?: boolean;
    forceLabelColor?: string;
    backdropShapes?: readonly NormalizedSketchItem[];
    shapeIndex?: number;
  }
): string {
  if (opts.forceLabelColor) return opts.forceLabelColor;
  const candidate = s.labelColor || opts.stroke;
  const bgLum = computeSketchLabelSurfaceLuminance(s, opts);
  return guardSketchLabelColorContrast(s, candidate, bgLum);
}

function getPolylineTangentAngle(
  pts: Array<[number, number]>,
  at: 'start' | 'end'
): number {
  if (pts.length < 2) return 0;
  if (at === 'end') {
    const end = pts[pts.length - 1];
    for (let i = pts.length - 2; i >= 0; i -= 1) {
      const dx = end[0] - pts[i][0];
      const dy = end[1] - pts[i][1];
      if (Math.hypot(dx, dy) > 0.5) {
        return Math.atan2(dy, dx);
      }
    }
    return 0;
  }
  const start = pts[0];
  for (let i = 1; i < pts.length; i += 1) {
    const dx = start[0] - pts[i][0];
    const dy = start[1] - pts[i][1];
    if (Math.hypot(dx, dy) > 0.5) {
      return Math.atan2(dy, dx);
    }
  }
  return Math.PI;
}

function getPolylineArcMidpoint(pts: Array<[number, number]>): [number, number] {
  if (pts.length === 0) return [0, 0];
  if (pts.length === 1) return pts[0];
  let totalLen = 0;
  const segLens: number[] = [];
  for (let i = 1; i < pts.length; i += 1) {
    const len = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    segLens.push(len);
    totalLen += len;
  }
  if (totalLen <= 0.1) {
    const a = pts[0];
    const b = pts[pts.length - 1];
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  }
  const half = totalLen / 2;
  let acc = 0;
  for (let i = 0; i < segLens.length; i += 1) {
    const len = segLens[i];
    if (acc + len >= half && len > 0) {
      const t = (half - acc) / len;
      const p0 = pts[i];
      const p1 = pts[i + 1];
      return [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t];
    }
    acc += len;
  }
  return pts[pts.length - 1];
}

function renderSketchArrowhead(
  tipX: number,
  tipY: number,
  angle: number,
  headType: string | null | undefined,
  stroke: string,
  opacity: number,
  sw: number,
  key: string
): React.ReactNode {
  if (!headType || headType === 'none') return null;
  const headLen = Math.max(8.5, Math.min(13, sw * 4.5));
  if (headType === 'dot' || headType === 'circle' || headType === 'circle_outline') {
    return (
      <circle
        key={key}
        cx={tipX}
        cy={tipY}
        r={Math.max(3.5, sw * 1.8)}
        fill={headType === 'circle_outline' ? '#ffffff' : stroke}
        fillOpacity={opacity}
        stroke={stroke}
        strokeWidth={sw}
        strokeOpacity={opacity}
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  if (headType === 'bar') {
    const perp = angle + Math.PI / 2;
    const half = headLen * 0.55;
    return (
      <line
        key={key}
        x1={tipX - half * Math.cos(perp)}
        y1={tipY - half * Math.sin(perp)}
        x2={tipX + half * Math.cos(perp)}
        y2={tipY + half * Math.sin(perp)}
        stroke={stroke}
        strokeWidth={sw}
        strokeOpacity={opacity}
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  if (headType === 'diamond' || headType === 'diamond_outline') {
    const midX = tipX - headLen * 0.65 * Math.cos(angle);
    const midY = tipY - headLen * 0.65 * Math.sin(angle);
    const backX = tipX - headLen * 1.3 * Math.cos(angle);
    const backY = tipY - headLen * 1.3 * Math.sin(angle);
    const perp = angle + Math.PI / 2;
    const half = headLen * 0.42;
    const side1X = midX + half * Math.cos(perp);
    const side1Y = midY + half * Math.sin(perp);
    const side2X = midX - half * Math.cos(perp);
    const side2Y = midY - half * Math.sin(perp);
    return (
      <polygon
        key={key}
        points={`${tipX.toFixed(1)},${tipY.toFixed(1)} ${side1X.toFixed(1)},${side1Y.toFixed(1)} ${backX.toFixed(1)},${backY.toFixed(1)} ${side2X.toFixed(1)},${side2Y.toFixed(1)}`}
        fill={headType === 'diamond_outline' ? '#ffffff' : stroke}
        fillOpacity={opacity}
        stroke={stroke}
        strokeWidth={sw}
        strokeOpacity={opacity}
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  const spread = Math.PI / 6.5;
  const ax1 = tipX - headLen * Math.cos(angle - spread);
  const ay1 = tipY - headLen * Math.sin(angle - spread);
  const ax2 = tipX - headLen * Math.cos(angle + spread);
  const ay2 = tipY - headLen * Math.sin(angle + spread);
  if (headType === 'triangle_outline') {
    return (
      <polygon
        key={key}
        points={`${tipX.toFixed(1)},${tipY.toFixed(1)} ${ax1.toFixed(1)},${ay1.toFixed(1)} ${ax2.toFixed(1)},${ay2.toFixed(1)}`}
        fill="#ffffff"
        fillOpacity={opacity}
        stroke={stroke}
        strokeWidth={sw}
        strokeOpacity={opacity}
        vectorEffect="non-scaling-stroke"
      />
    );
  }
  return (
    <polygon
      key={key}
      points={`${tipX.toFixed(1)},${tipY.toFixed(1)} ${ax1.toFixed(1)},${ay1.toFixed(1)} ${ax2.toFixed(1)},${ay2.toFixed(1)}`}
      fill={stroke}
      fillOpacity={opacity}
    />
  );
}

export const SketchSvgPatternDefs: React.FC<{ prefix: string }> = React.memo(({ prefix }) => (
  <defs>
    <pattern
      id={`${prefix}-hachure`}
      width={10}
      height={10}
      patternUnits="userSpaceOnUse"
      patternTransform="rotate(45)"
    >
      <line x1={0} y1={0} x2={0} y2={10} stroke="rgba(24,23,21,0.12)" strokeWidth={1.2} />
    </pattern>
    <pattern
      id={`${prefix}-cross`}
      width={10}
      height={10}
      patternUnits="userSpaceOnUse"
      patternTransform="rotate(45)"
    >
      <line x1={0} y1={0} x2={0} y2={10} stroke="rgba(24,23,21,0.11)" strokeWidth={1.1} />
      <line x1={0} y1={0} x2={10} y2={0} stroke="rgba(24,23,21,0.11)" strokeWidth={1.1} />
    </pattern>
  </defs>
));
SketchSvgPatternDefs.displayName = 'SketchSvgPatternDefs';

export function renderSketchShapeSvg(
  s: NormalizedSketchItem,
  opts: {
    key: string;
    svgPrefix: string;
    stroke: string;
    fill: string;
    fillOpacity?: number;
    strokeOpacity?: number;
    labelOpacity?: number;
    dashed?: boolean;
    strokeWidth?: number;
    forceLabelColor?: string;
    preserveStyle?: boolean;
    textBoxHighlight?: boolean;
    backdropShapes?: readonly NormalizedSketchItem[];
    shapeIndex?: number;
    onHover?: () => void;
    onLeave?: () => void;
  }
) {
  const strokeLower = (opts.stroke || '').trim().toLowerCase();
  const isTransparentStroke = strokeLower === 'transparent' || strokeLower === 'none';
  const effectiveStroke = isTransparentStroke ? 'none' : opts.stroke;
  const sw = opts.strokeWidth ?? (opts.preserveStyle ? s.strokeWidth ?? 1.5 : 1.4);
  const strokeOpacity = opts.strokeOpacity ?? 0.9;
  const labelOpacity = opts.labelOpacity ?? strokeOpacity;
  const dash = opts.dashed
    ? '6 4'
    : s.strokeStyle === 'dotted'
      ? '2 3.5'
      : s.strokeStyle === 'dashed' || s.dashed
        ? '6 4'
        : undefined;
  const groupOpacity =
    s.opacity !== undefined && s.opacity < 1 ? Math.max(0.05, s.opacity) : undefined;
  const rotateTransform =
    s.angle && Math.abs(s.angle) >= 0.005
      ? (() => {
          const { cx, cy } =
            s.kind === 'text'
              ? { cx: s.x + s.w / 2, cy: s.y + s.h / 2 }
              : getSketchItemCenter(s);
          return `rotate(${((s.angle * 180) / Math.PI).toFixed(2)} ${cx} ${cy})`;
        })()
      : undefined;
  const hasVisibleLabel =
    s.kind === 'text' || (s.kind !== 'freedraw' && Boolean(s.rawLabel || s.label));
  const resolvedLabelColor = hasVisibleLabel
    ? resolveSketchLabelFill(s, {
        stroke: opts.stroke,
        fill: opts.fill,
        fillOpacity: opts.fillOpacity,
        preserveStyle: opts.preserveStyle,
        forceLabelColor: opts.forceLabelColor,
        backdropShapes: opts.backdropShapes,
        shapeIndex: opts.shapeIndex,
      })
    : opts.forceLabelColor || s.labelColor || opts.stroke;

  if (s.kind === 'line' || s.kind === 'arrow') {
    const pts: Array<[number, number]> =
      s.points && s.points.length >= 2
        ? s.points
        : [
            [s.x, s.y],
            [s.x2 ?? s.x, s.y2 ?? s.y],
          ];
    const polyStr = pts.map(([px, py]) => `${px},${py}`).join(' ');
    const startPt = pts[0];
    const endPt = pts[pts.length - 1];
    const endHead =
      s.kind === 'arrow' ? (s.endArrowhead === undefined ? 'arrow' : s.endArrowhead) : null;
    const startHead = s.kind === 'arrow' ? s.startArrowhead ?? null : null;
    const [midX, midY] = getPolylineArcMidpoint(pts);
    const arrowText = s.rawLabel || s.label;
    const arrowFontSize = Math.max(10, Math.min(18, s.fontSize ?? 14));
    const arrowLines = arrowText ? wrapSketchLabelLines(arrowText, 240, arrowFontSize, 4) : [];
    const arrowLineH = arrowFontSize * 1.25;

    return (
      <g
        key={opts.key}
        opacity={groupOpacity}
        transform={rotateTransform}
        onMouseEnter={opts.onHover}
        onMouseLeave={opts.onLeave}
      >
        <polyline
          points={polyStr}
          fill="none"
          stroke="transparent"
          strokeWidth={12}
          vectorEffect="non-scaling-stroke"
        />
        <polyline
          points={polyStr}
          fill="none"
          stroke={effectiveStroke}
          strokeWidth={isTransparentStroke ? 0 : sw + 0.25}
          strokeOpacity={strokeOpacity}
          strokeDasharray={dash}
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
        {endHead &&
          !isTransparentStroke &&
          renderSketchArrowhead(
            endPt[0],
            endPt[1],
            getPolylineTangentAngle(pts, 'end'),
            endHead,
            opts.stroke,
            strokeOpacity,
            sw + 0.25,
            `${opts.key}-eh`
          )}
        {startHead &&
          !isTransparentStroke &&
          renderSketchArrowhead(
            startPt[0],
            startPt[1],
            getPolylineTangentAngle(pts, 'start'),
            startHead,
            opts.stroke,
            strokeOpacity,
            sw + 0.25,
            `${opts.key}-sh`
          )}
        {arrowLines.length > 0 && (
          <text
            x={midX}
            y={midY - 6 - (arrowLines.length - 1) * arrowLineH}
            textAnchor="middle"
            fill={resolvedLabelColor}
            fillOpacity={labelOpacity}
            stroke="#fcfbf9"
            strokeWidth={3.2}
            paintOrder="stroke"
            fontSize={arrowFontSize}
            fontFamily="MiSans, PingFang SC, system-ui, sans-serif"
          >
            {arrowLines.map((ln, li) => (
              <tspan key={li} x={midX} dy={li === 0 ? 0 : arrowLineH}>
                {ln}
              </tspan>
            ))}
          </text>
        )}
      </g>
    );
  }

  if (s.kind === 'freedraw') {
    const pts = s.points;
    return (
      <g
        key={opts.key}
        opacity={groupOpacity}
        transform={rotateTransform}
        onMouseEnter={opts.onHover}
        onMouseLeave={opts.onLeave}
      >
        {pts && pts.length >= 2 ? (
          <>
            <polyline
              points={pts.map(([px, py]) => `${px},${py}`).join(' ')}
              fill="none"
              stroke="transparent"
              strokeWidth={12}
              vectorEffect="non-scaling-stroke"
            />
            <polyline
              points={pts.map(([px, py]) => `${px},${py}`).join(' ')}
              fill="none"
              stroke={effectiveStroke}
              strokeWidth={isTransparentStroke ? 0 : sw + 0.4}
              strokeOpacity={strokeOpacity}
              strokeDasharray={dash}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </>
        ) : pts && pts.length === 1 ? (
          <circle
            cx={pts[0][0]}
            cy={pts[0][1]}
            r={Math.max(1.8, sw)}
            fill={effectiveStroke}
            fillOpacity={strokeOpacity}
          />
        ) : (
          <rect
            x={s.x}
            y={s.y}
            width={s.w}
            height={s.h}
            rx={4}
            fill="none"
            stroke={effectiveStroke}
            strokeWidth={isTransparentStroke ? 0 : sw}
            strokeOpacity={strokeOpacity}
            strokeDasharray="4 3"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </g>
    );
  }

  if (s.kind === 'text') {
    const fs = Math.max(9, s.fontSize ?? 20);
    const align = s.textAlign || 'left';
    const textAnchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
    const textX =
      align === 'center'
        ? s.textAnchorX ?? s.x + s.w / 2
        : align === 'right'
          ? s.textAnchorX ?? s.x + s.w
          : s.x;
    const rawLines = (s.rawLabel || s.label).split('\n');
    const lineHeight = fs * 1.25;
    const firstY = s.y + fs * 0.92;
    return (
      <g
        key={opts.key}
        opacity={groupOpacity}
        transform={rotateTransform}
        onMouseEnter={opts.onHover}
        onMouseLeave={opts.onLeave}
      >
        {opts.textBoxHighlight ? (
          <rect
            x={s.x - 3}
            y={s.y - 2}
            width={Math.max(12, s.w + 6)}
            height={Math.max(12, s.h + 4)}
            rx={3}
            fill={opts.fill}
            fillOpacity={opts.fillOpacity ?? 0.25}
            stroke={opts.stroke}
            strokeOpacity={strokeOpacity * 0.85}
            strokeDasharray={dash}
            strokeWidth={1.1}
            vectorEffect="non-scaling-stroke"
          />
        ) : (
          <rect
            x={s.x - 2}
            y={s.y - 2}
            width={Math.max(12, s.w + 4)}
            height={Math.max(12, s.h + 4)}
            fill="transparent"
            stroke="none"
          />
        )}
        <text
          x={textX}
          y={firstY}
          textAnchor={textAnchor}
          fill={resolvedLabelColor}
          fillOpacity={labelOpacity}
          fontSize={fs}
          fontFamily="MiSans, PingFang SC, system-ui, sans-serif"
        >
          {rawLines.map((ln, li) => (
            <tspan key={li} x={textX} dy={li === 0 ? 0 : lineHeight}>
              {ln}
            </tspan>
          ))}
        </text>
      </g>
    );
  }

  const isTransparentFill = opts.fill === 'none' || opts.fillOpacity === 0;
  const isHatchFill =
    !isTransparentFill &&
    Boolean(opts.preserveStyle) &&
    (s.fillStyle === 'hachure' || s.fillStyle === 'cross-hatch');
  const effectiveFillOpacity = isTransparentFill
    ? 0
    : isHatchFill
      ? Math.min(opts.fillOpacity ?? 1, 0.45)
      : opts.fillOpacity ?? 1;
  const hatchPatternId =
    s.fillStyle === 'cross-hatch'
      ? `${opts.svgPrefix}-cross`
      : `${opts.svgPrefix}-hachure`;
  const rx = s.roundness
    ? Math.min(20, Math.round(Math.min(s.w, s.h) * 0.22 * 10) / 10)
    : 0;
  const diamondPts = `${s.x + s.w / 2},${s.y} ${s.x + s.w},${s.y + s.h / 2} ${s.x + s.w / 2},${s.y + s.h} ${s.x},${s.y + s.h / 2}`;

  const shapeEl =
    s.kind === 'ellipse' ? (
      <>
        <ellipse
          cx={s.x + s.w / 2}
          cy={s.y + s.h / 2}
          rx={s.w / 2}
          ry={s.h / 2}
          fill={isTransparentFill ? 'none' : opts.fill}
          fillOpacity={effectiveFillOpacity}
          stroke={effectiveStroke}
          strokeWidth={isTransparentStroke ? 0 : sw}
          strokeOpacity={strokeOpacity}
          strokeDasharray={dash}
          vectorEffect="non-scaling-stroke"
        />
        {isHatchFill && (
          <ellipse
            cx={s.x + s.w / 2}
            cy={s.y + s.h / 2}
            rx={s.w / 2}
            ry={s.h / 2}
            fill={`url(#${hatchPatternId})`}
            stroke="none"
            pointerEvents="none"
          />
        )}
      </>
    ) : s.kind === 'diamond' ? (
      <>
        <polygon
          points={diamondPts}
          fill={isTransparentFill ? 'none' : opts.fill}
          fillOpacity={effectiveFillOpacity}
          stroke={effectiveStroke}
          strokeWidth={isTransparentStroke ? 0 : sw}
          strokeOpacity={strokeOpacity}
          strokeDasharray={dash}
          vectorEffect="non-scaling-stroke"
        />
        {isHatchFill && (
          <polygon
            points={diamondPts}
            fill={`url(#${hatchPatternId})`}
            stroke="none"
            pointerEvents="none"
          />
        )}
      </>
    ) : (
      <>
        <rect
          x={s.x}
          y={s.y}
          width={s.w}
          height={s.h}
          rx={rx}
          fill={isTransparentFill ? 'none' : opts.fill}
          fillOpacity={effectiveFillOpacity}
          stroke={effectiveStroke}
          strokeWidth={isTransparentStroke ? 0 : sw}
          strokeOpacity={strokeOpacity}
          strokeDasharray={dash}
          vectorEffect="non-scaling-stroke"
        />
        {isHatchFill && (
          <rect
            x={s.x}
            y={s.y}
            width={s.w}
            height={s.h}
            rx={rx}
            fill={`url(#${hatchPatternId})`}
            stroke="none"
            pointerEvents="none"
          />
        )}
      </>
    );

  const labelText = s.rawLabel || s.label;
  let labelNode: React.ReactNode = null;
  if (labelText && s.w >= 8 && s.h >= 8) {
    const align = s.textAlign || 'center';
    const vAlign = s.verticalAlign || 'middle';
    const needsCornerClearance =
      s.kind === 'rect' && Boolean(s.roundness) && vAlign !== 'middle' && s.w >= 160 && s.h >= 60;
    const padX =
      s.kind === 'rect'
        ? needsCornerClearance
          ? 10
          : Math.min(5, Math.max(2, Math.floor(s.w * 0.05)))
        : s.kind === 'ellipse'
          ? Math.min(10, Math.max(3, Math.round(s.w * 0.08)))
          : Math.round(s.w * 0.2);
    const padY =
      s.kind === 'rect'
        ? needsCornerClearance
          ? 8
          : Math.min(5, Math.max(2, Math.floor(s.h * 0.1)))
        : s.kind === 'ellipse'
          ? Math.min(8, Math.max(2, Math.round(s.h * 0.08)))
          : Math.round(s.h * 0.2);
    const innerW = Math.max(8, s.w - padX * 2);
    const innerH = Math.max(8, s.h - padY * 2);
    const baseFont = s.fontSize ?? 20;
    const fs = Math.min(baseFont, Math.max(8, Math.floor(innerH * 0.85)));
    const lineHeight = fs * 1.25;
    const maxLines = Math.max(1, Math.floor((innerH + 1) / lineHeight));
    const wrappedLines = wrapSketchLabelLines(labelText, innerW, fs, maxLines);
    const textAnchor = align === 'left' ? 'start' : align === 'right' ? 'end' : 'middle';
    const textX =
      align === 'left'
        ? s.x + padX
        : align === 'right'
          ? s.x + s.w - padX
          : s.x + s.w / 2;
    const blockH = wrappedLines.length * lineHeight;
    const firstY =
      vAlign === 'top'
        ? s.y + padY + fs * 0.92
        : vAlign === 'bottom'
          ? s.y + s.h - padY - blockH + fs * 0.92
          : s.y + (s.h - blockH) / 2 + fs * 0.96;
    const clipId = `${opts.svgPrefix}-cp-${opts.key.replace(/[^a-zA-Z0-9_-]/g, '')}`;

    labelNode = (
      <>
        <clipPath id={clipId}>
          {s.kind === 'ellipse' ? (
            <ellipse
              cx={s.x + s.w / 2}
              cy={s.y + s.h / 2}
              rx={Math.max(1, s.w / 2 - 1)}
              ry={Math.max(1, s.h / 2 - 1)}
            />
          ) : s.kind === 'diamond' ? (
            <polygon points={diamondPts} />
          ) : (
            <rect
              x={s.x + 1}
              y={s.y + 1}
              width={Math.max(1, s.w - 2)}
              height={Math.max(1, s.h - 2)}
              rx={Math.max(0, rx - 1)}
            />
          )}
        </clipPath>
        <g clipPath={`url(#${clipId})`}>
          <text
            x={textX}
            y={firstY}
            textAnchor={textAnchor}
            fill={resolvedLabelColor}
            fillOpacity={labelOpacity}
            fontSize={fs}
            fontFamily="MiSans, PingFang SC, system-ui, sans-serif"
          >
            {wrappedLines.map((ln, li) => (
              <tspan key={li} x={textX} dy={li === 0 ? 0 : lineHeight}>
                {ln}
              </tspan>
            ))}
          </text>
        </g>
      </>
    );
  }

  return (
    <g
      key={opts.key}
      opacity={groupOpacity}
      transform={rotateTransform}
      onMouseEnter={opts.onHover}
      onMouseLeave={opts.onLeave}
    >
      {shapeEl}
      {labelNode}
    </g>
  );
}
