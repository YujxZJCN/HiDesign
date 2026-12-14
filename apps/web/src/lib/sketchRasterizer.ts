import React from 'react';
import type { ContextChipRef, StageMode, StageSyncSource } from '@hidesign/shared';
import { buildSketchThumbnailPreview } from './thumbnailScale';
import { renderSketchShapeSvg, SketchSvgPatternDefs } from '../components/od/VersionVisualStage';

const SVG_ATTR_NAME_MAP: Record<string, string> = {
  className: 'class',
  strokeWidth: 'stroke-width',
  strokeOpacity: 'stroke-opacity',
  strokeDasharray: 'stroke-dasharray',
  strokeDashoffset: 'stroke-dashoffset',
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  strokeMiterlimit: 'stroke-miterlimit',
  fillOpacity: 'fill-opacity',
  fillRule: 'fill-rule',
  clipRule: 'clip-rule',
  clipPath: 'clip-path',
  patternUnits: 'patternUnits',
  patternTransform: 'patternTransform',
  preserveAspectRatio: 'preserveAspectRatio',
  viewBox: 'viewBox',
  vectorEffect: 'vector-effect',
  textAnchor: 'text-anchor',
  dominantBaseline: 'dominant-baseline',
  alignmentBaseline: 'alignment-baseline',
  paintOrder: 'paint-order',
  fontSize: 'font-size',
  fontFamily: 'font-family',
  fontWeight: 'font-weight',
  fontStyle: 'font-style',
  letterSpacing: 'letter-spacing',
  textDecoration: 'text-decoration',
};

function escapeXmlText(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlAttr(val: string): string {
  return escapeXmlText(val).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function serializeStyleObject(style: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, rawVal] of Object.entries(style)) {
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    const cssKey = key.startsWith('--')
      ? key
      : key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
    parts.push(`${cssKey}:${String(rawVal)}`);
  }
  return parts.join(';');
}

/**
 * Pure zero-dependency React SVG tree -> standalone XML string serializer.
 * Reuses `SketchSvgPatternDefs` and `renderSketchShapeSvg` 1:1 without pulling
 * `react-dom/server` into the Next.js client bundle or touching Excalidraw's live canvas.
 */
export function serializeReactSvgToXml(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') {
    return escapeXmlText(String(node));
  }
  if (Array.isArray(node)) {
    return node.map(serializeReactSvgToXml).join('');
  }
  if (!React.isValidElement(node)) return '';

  const element = node as React.ReactElement<Record<string, unknown>>;
  if (element.type === React.Fragment) {
    return serializeReactSvgToXml(element.props.children as React.ReactNode);
  }

  // Unwrap React.memo / functional SVG helper components (e.g. SketchSvgPatternDefs)
  if (typeof element.type === 'function') {
    const fn = element.type as (props: Record<string, unknown>) => React.ReactNode;
    return serializeReactSvgToXml(fn(element.props));
  }
  if (
    typeof element.type === 'object' &&
    element.type !== null &&
    'type' in (element.type as unknown as Record<string, unknown>)
  ) {
    const innerFn = (element.type as unknown as { type?: unknown }).type;
    if (typeof innerFn === 'function') {
      return serializeReactSvgToXml(
        (innerFn as (props: Record<string, unknown>) => React.ReactNode)(element.props)
      );
    }
  }

  if (typeof element.type !== 'string') return '';

  const tag = element.type;
  const attrs: string[] = [];
  for (const [propName, propVal] of Object.entries(element.props || {})) {
    if (
      propName === 'children' ||
      propName === 'key' ||
      propName === 'ref' ||
      propVal === undefined ||
      propVal === null ||
      propVal === false ||
      typeof propVal === 'function'
    ) {
      continue;
    }
    if (propName === 'style' && typeof propVal === 'object') {
      const css = serializeStyleObject(propVal as Record<string, unknown>);
      if (css) attrs.push(`style="${escapeXmlAttr(css)}"`);
      continue;
    }
    const xmlAttr = SVG_ATTR_NAME_MAP[propName] || propName;
    const strVal = propVal === true ? '' : String(propVal);
    attrs.push(`${xmlAttr}="${escapeXmlAttr(strVal)}"`);
  }

  const innerXml = serializeReactSvgToXml(element.props?.children as React.ReactNode);
  const openAttrs = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
  return innerXml ? `<${tag}${openAttrs}>${innerXml}</${tag}>` : `<${tag}${openAttrs}/>`;
}

export interface StandaloneSketchSvgResult {
  svgMarkup: string;
  width: number;
  height: number;
  elementCount: number;
}

export function buildStandaloneSketchSvgMarkup(
  sketchSceneJson?: string,
  opts?: { maxDimension?: number; svgPrefix?: string }
): StandaloneSketchSvgResult | null {
  const preview = buildSketchThumbnailPreview(sketchSceneJson);
  if (!preview || preview.shapes.length === 0) return null;

  const vbParts = preview.viewBox
    .trim()
    .split(/\s+/)
    .map((v) => Number(v));
  const vbX = Number.isFinite(vbParts[0]) ? vbParts[0] : 0;
  const vbY = Number.isFinite(vbParts[1]) ? vbParts[1] : 0;
  const vbW = Number.isFinite(vbParts[2]) && vbParts[2] > 0 ? vbParts[2] : 960;
  const vbH = Number.isFinite(vbParts[3]) && vbParts[3] > 0 ? vbParts[3] : 600;

  const maxDim = Math.max(320, Math.min(2048, opts?.maxDimension ?? 1280));
  const aspect = vbW / vbH;
  let outW: number;
  let outH: number;
  if (aspect >= 1) {
    outW = Math.round(Math.min(maxDim, Math.max(640, vbW)));
    outH = Math.max(240, Math.round(outW / aspect));
  } else {
    outH = Math.round(Math.min(maxDim, Math.max(640, vbH)));
    outW = Math.max(240, Math.round(outH * aspect));
  }

  const svgPrefix = (opts?.svgPrefix || 'hdsk').replace(/[^a-zA-Z0-9_-]/g, '') || 'hdsk';
  const tree = React.createElement(
    'svg',
    {
      xmlns: 'http://www.w3.org/2000/svg',
      width: outW,
      height: outH,
      viewBox: `${vbX} ${vbY} ${vbW} ${vbH}`,
    },
    React.createElement(SketchSvgPatternDefs, { prefix: svgPrefix }),
    React.createElement('rect', {
      x: vbX,
      y: vbY,
      width: vbW,
      height: vbH,
      fill: '#fcfbf9',
    }),
    ...preview.shapes.map((s, idx) =>
      renderSketchShapeSvg(s, {
        key: `r-${s.key}-${idx}`,
        svgPrefix,
        stroke: s.stroke,
        fill: s.fill,
        fillOpacity: s.fill === 'none' ? 0 : 1,
        strokeOpacity: 0.94,
        strokeWidth: Math.max(1.1, Math.min(2.4, s.strokeWidth ?? 1.6)),
        preserveStyle: true,
        backdropShapes: preview.shapes,
        shapeIndex: idx,
      })
    )
  );

  return {
    svgMarkup: serializeReactSvgToXml(tree),
    width: outW,
    height: outH,
    elementCount: preview.elementCount,
  };
}

/**
 * Determines whether an outgoing Agent request lacks `sketchPngBase64` yet involves
 * the project's Stage 2 wireframe / Apple Pencil strokes (Stage 3 "Generate from wireframe",
 * cross-stage proposal handoff, `@Sketch` context chip, or Stage 2 conversation).
 */
export function shouldAutoRasterizeSketchForRun(input: {
  existingSketchPngBase64?: string;
  sketchSceneJson?: string;
  stage: StageMode;
  syncSource?: StageSyncSource;
  contextRefs?: readonly ContextChipRef[];
  hasPrototypeFiles: boolean;
  sketchStaleFromIdea?: boolean;
}): boolean {
  if (input.existingSketchPngBase64 && input.existingSketchPngBase64.trim().length > 0) {
    return false;
  }
  const hasExplicitSketchChip = Boolean(input.contextRefs?.some((r) => r.kind === 'sketch'));
  const needsSketchVisual =
    hasExplicitSketchChip ||
    input.stage === 'sketch' ||
    (input.stage === 'prototype' &&
      (input.syncSource === 'sketch' ||
        input.syncSource === 'idea-and-sketch' ||
        input.syncSource === 'initial' ||
        (!input.hasPrototypeFiles && input.syncSource !== 'idea' && !input.sketchStaleFromIdea)));

  if (!needsSketchVisual) return false;
  return buildSketchThumbnailPreview(input.sketchSceneJson) !== null;
}

/**
 * Rasterizes a persisted Excalidraw scene JSON into a PNG Data URL on demand right before
 * dispatching an AI request. Never touches the live Excalidraw canvas and degrades safely
 * to `undefined` on timeout or non-browser environments.
 */
export function rasterizeSketchSceneToPngDataUrl(
  sketchSceneJson?: string,
  opts?: { maxDimension?: number; timeoutMs?: number }
): Promise<string | undefined> {
  const built = buildStandaloneSketchSvgMarkup(sketchSceneJson, {
    maxDimension: opts?.maxDimension,
  });
  if (
    !built ||
    typeof document === 'undefined' ||
    typeof Image === 'undefined'
  ) {
    return Promise.resolve(undefined);
  }

  const timeoutMs = Math.max(80, opts?.timeoutMs ?? 900);
  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const finish = (val: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = built.width;
          canvas.height = built.height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            finish(undefined);
            return;
          }
          ctx.fillStyle = '#fcfbf9';
          ctx.fillRect(0, 0, built.width, built.height);
          ctx.drawImage(img, 0, 0, built.width, built.height);
          finish(canvas.toDataURL('image/png'));
        } catch {
          finish(undefined);
        }
      };
      img.onerror = () => finish(undefined);
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(built.svgMarkup)}`;
    } catch {
      finish(undefined);
    }
  });
}
