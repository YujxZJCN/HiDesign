'use client';

import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isLegacyMobileFlowSlug, resolveWireframeConfig } from '@hidesign/shared';
import { isTriggerClippedByAncestors, type InfoTipRect } from '../../lib/infoTipLayout';
import {
  computeWireframePreviewLayout,
  getWireframeStyleSpec,
  type WireframePreviewLayoutResult,
} from '../../lib/wireframeStyleMeta';
import { claimFloatingEscapeSlot } from './InfoTip';
import { useI18n } from '../../lib/i18n';

export interface WireframeTemplateOption {
  id: string;
  name?: string;
}

export interface WireframeStyleSelectorProps {
  templates: readonly WireframeTemplateOption[];
  activeSlug: string;
  onSelect: (slug: string) => void;
  disabled?: boolean;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const PREVIEW_CARD_WIDTH = 308;
const HOVER_CLOSE_DELAY_MS = 95;
const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const SANS_FONT = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif';

function collectClippingAncestorRects(el: HTMLElement): InfoTipRect[] {
  const rects: InfoTipRect[] = [];
  let node = el.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const cs = window.getComputedStyle(node);
    const clipX =
      cs.overflowX === 'auto' ||
      cs.overflowX === 'scroll' ||
      cs.overflowX === 'hidden' ||
      cs.overflowX === 'clip';
    const clipY =
      cs.overflowY === 'auto' ||
      cs.overflowY === 'scroll' ||
      cs.overflowY === 'hidden' ||
      cs.overflowY === 'clip';
    if (clipX || clipY) {
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        rects.push({ left: r.left, top: r.top, width: r.width, height: r.height });
      }
    }
    node = node.parentElement;
  }
  return rects;
}

/**
 * Crisp inline SVG specimen illustrating the unmistakable visual grammar of each
 * pure visual wireframe style (Sketch whiteboard vs Greybox blueprint vs Annotated spec).
 */
export const WireframeStyleSpecimenSvg: React.FC<{ styleId: string }> = ({ styleId: rawStyleId }) => {
  const { isEn, tx } = useI18n();
  const trimmedStyleId = String(rawStyleId || '').trim().toLowerCase();
  const styleId = isLegacyMobileFlowSlug(trimmedStyleId) ? 'wireframe-greybox' : trimmedStyleId;
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, '');

  if (styleId === 'wireframe-sketch') {
    const gridId = `wf-sketch-grid-${uid}`;
    const hatchId = `wf-sketch-hatch-${uid}`;
    return (
      <svg
        viewBox="0 0 280 168"
        className="block h-full w-full select-none"
        role="img"
        aria-label={tx('手绘线框样例预览', 'Hand-drawn wireframe specimen')}
      >
        <defs>
          <pattern id={gridId} width="14" height="14" patternUnits="userSpaceOnUse">
            <path d="M 14 0 L 0 0 0 14" fill="none" stroke="#e9dfc7" strokeWidth="0.8" />
          </pattern>
          <pattern
            id={hatchId}
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(42)"
          >
            <line x1="0" y1="0" x2="0" y2="5" stroke="#3f3930" strokeWidth="1.2" />
          </pattern>
        </defs>

        {/* Graph-paper surface */}
        <rect width="280" height="168" fill="#fbf6ec" />
        <rect width="280" height="168" fill={`url(#${gridId})`} />

        {/* Sketched variant tabs with yellow highlighter swipe */}
        <g>
          <rect
            x="14"
            y="8"
            width="44"
            height="13"
            rx="2.5"
            fill="#fbf6ec"
            stroke="#6e6659"
            strokeWidth="1"
            strokeDasharray="3 1.5"
            transform="rotate(-0.6 36 14)"
          />
          <rect x="19" y="12.5" width="5" height="4.5" fill="none" stroke="#6e6659" strokeWidth="1" />
          <line x1="27" y1="14.8" x2="51" y2="14.4" stroke="#6e6659" strokeWidth="1.2" strokeLinecap="round" />

          {/* Active tab with highlighter swipe */}
          <rect
            x="63"
            y="10.5"
            width={isEn ? '66' : '62'}
            height="9.5"
            rx="2"
            fill="#f9d27c"
            opacity="0.9"
            transform="rotate(-1.2 94 15)"
          />
          <rect x="68" y="12.5" width="5" height="4.5" fill="#2b2620" />
          <text
            x="77"
            y="17.5"
            fontSize={isEn ? '7.4' : '8.2'}
            fontWeight="600"
            fill="#2b2620"
            fontFamily={SANS_FONT}
          >
            {tx('方案 B · 概览', 'Opt B · Overview')}
          </text>

          <rect
            x="131"
            y="8"
            width="42"
            height="13"
            rx="2.5"
            fill="#fbf6ec"
            stroke="#8a8172"
            strokeWidth="1"
            transform="rotate(0.5 152 14)"
          />
          <line x1="138" y1="14.5" x2="165" y2="14.8" stroke="#8a8172" strokeWidth="1.2" strokeLinecap="round" />
        </g>

        {/* Hand-drawn whiteboard frame shadow + organic marker outline */}
        <path
          d="M 17 31 Q 145 29.5 268 31.5 Q 270 95 268 159 Q 142 160.5 16.5 158.5 Q 15 95 17 31 Z"
          fill="#2b2620"
          opacity="0.1"
        />
        <path
          d="M 13 27 Q 142 25.5 265 27.5 Q 266.5 92 264.5 156 Q 138 157.5 13.5 155.5 Q 12 91 13 27 Z"
          fill="#f7f1e3"
          stroke="#2b2620"
          strokeWidth="1.6"
          strokeLinejoin="round"
        />

        {/* Sketched browser bar */}
        <path
          d="M 22 39 Q 140 37.8 256 39.2"
          fill="none"
          stroke="#574f44"
          strokeWidth="1"
          strokeLinecap="round"
        />
        <circle cx="25" cy="33.5" r="2" fill="none" stroke="#4d473d" strokeWidth="1" />
        <circle cx="32" cy="33.3" r="2" fill="none" stroke="#4d473d" strokeWidth="1" />
        <circle cx="39" cy="33.6" r="2" fill="none" stroke="#4d473d" strokeWidth="1" />
        <path
          d="M 48 33.8 Q 92 32.8 148 33.9"
          fill="none"
          stroke="#7b7264"
          strokeWidth="1.2"
          strokeLinecap="round"
        />

        {/* Sketched sidebar nav */}
        <path d="M 22 49 Q 42 48 56 49.5" fill="none" stroke="#2b2620" strokeWidth="1.8" strokeLinecap="round" />
        <rect
          x="20"
          y="57"
          width="48"
          height="11"
          rx="2"
          fill="#f9d27c"
          opacity="0.72"
          transform="rotate(-1.2 44 62)"
        />
        <rect x="23" y="60" width="5" height="5" fill="none" stroke="#2b2620" strokeWidth="1.1" />
        <path d="M 32 62.5 Q 48 61.8 63 62.8" fill="none" stroke="#2b2620" strokeWidth="1.3" strokeLinecap="round" />

        {[75, 89, 103, 117].map((y, idx) => (
          <g key={y}>
            <rect x="23" y={y} width="5" height="5" fill="none" stroke="#665e52" strokeWidth="1" />
            <path
              d={`M 32 ${y + 2.5} Q 45 ${y + (idx % 2 === 0 ? 1.8 : 3.2)} ${54 + (idx % 3) * 4} ${y + 2.6}`}
              fill="none"
              stroke="#665e52"
              strokeWidth="1.1"
              strokeLinecap="round"
            />
          </g>
        ))}

        {/* 3 slightly tilted KPI sketch tiles */}
        <g transform="rotate(-0.9 104 66)">
          <rect x="78" y="47" width="54" height="36" rx="4" fill="#fbf6ec" stroke="#4d473d" strokeWidth="1.2" />
          <line x1="84" y1="54" x2="108" y2="53.6" stroke="#857b6d" strokeWidth="1.3" strokeLinecap="round" />
          <text x="84" y="72" fontSize="14.5" fontWeight="700" fill="#d8482b" fontFamily="Georgia, serif">
            128
          </text>
          <line x1="84" y1="77.5" x2="115" y2="77" stroke="#9e9484" strokeWidth="1" strokeLinecap="round" />
        </g>

        <g transform="rotate(0.7 166 66)">
          <rect x="139" y="47" width="54" height="36" rx="4" fill="#fbf6ec" stroke="#4d473d" strokeWidth="1.2" />
          <line x1="145" y1="54" x2="173" y2="54.4" stroke="#857b6d" strokeWidth="1.3" strokeLinecap="round" />
          <text x="145" y="72" fontSize="14.5" fontWeight="700" fill="#2b2620" fontFamily="Georgia, serif">
            62%
          </text>
          <line x1="145" y1="77.5" x2="176" y2="77.8" stroke="#9e9484" strokeWidth="1" strokeLinecap="round" />
        </g>

        <g transform="rotate(-0.5 227 66)">
          <rect x="200" y="47" width="54" height="36" rx="4" fill="#fbf6ec" stroke="#4d473d" strokeWidth="1.2" />
          <line x1="206" y1="54" x2="232" y2="53.5" stroke="#857b6d" strokeWidth="1.3" strokeLinecap="round" />
          <text x="206" y="72" fontSize="14.5" fontWeight="700" fill="#356585" fontFamily="Georgia, serif">
            14
          </text>
          <line x1="206" y1="77.5" x2="235" y2="77.2" stroke="#9e9484" strokeWidth="1" strokeLinecap="round" />
        </g>

        {/* Bottom-left scribbled line chart */}
        <rect x="78" y="90" width="96" height="58" rx="4" fill="#fbf6ec" stroke="#4d473d" strokeWidth="1.2" />
        <circle cx="86" cy="98" r="2.2" fill="#d8482b" />
        <line x1="92" y1="98" x2="128" y2="97.6" stroke="#6e6659" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M 86 108 L 86 140 L 166 140" fill="none" stroke="#5c5448" strokeWidth="1.1" strokeLinecap="round" />
        <path
          d="M 89 133 Q 104 123 116 127 T 142 114 T 163 107"
          fill="none"
          stroke="#d8482b"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
        <circle cx="104" cy="126.5" r="2.2" fill="#d8482b" />
        <circle cx="128" cy="122" r="2.2" fill="#d8482b" />
        <circle cx="148" cy="112" r="2.2" fill="#d8482b" />
        <circle cx="163" cy="107" r="2.2" fill="#d8482b" />

        {/* Bottom-right hatched bar chart */}
        <rect x="180" y="90" width="74" height="58" rx="4" fill="#fbf6ec" stroke="#4d473d" strokeWidth="1.2" />
        <line x1="187" y1="140" x2="247" y2="140" stroke="#5c5448" strokeWidth="1.1" strokeLinecap="round" />
        <rect x="191" y="121" width="10" height="19" fill={`url(#${hatchId})`} stroke="#2b2620" strokeWidth="1" />
        <rect x="206" y="111" width="10" height="29" fill={`url(#${hatchId})`} stroke="#2b2620" strokeWidth="1" />
        <rect x="221" y="117" width="10" height="23" fill={`url(#${hatchId})`} stroke="#2b2620" strokeWidth="1" />
        <rect x="236" y="103" width="10" height="37" fill={`url(#${hatchId})`} stroke="#2b2620" strokeWidth="1" />

        {/* Pinned sticky-note annotation at top-right */}
        <g transform="rotate(3.2 232 24)">
          <rect x="198" y="9" width="70" height="33" rx="1.5" fill="#2b2620" opacity="0.14" transform="translate(2, 2.5)" />
          <rect x="198" y="9" width="70" height="33" rx="1.5" fill="#fff19a" stroke="#d9c66c" strokeWidth="0.8" />
          <rect
            x="221"
            y="5.5"
            width="24"
            height="6.5"
            fill="#2b2620"
            opacity="0.16"
            transform="rotate(-4 233 9)"
          />
          <text x="205" y="23" fontSize="8" fontWeight="600" fill="#2b2620" fontFamily={SANS_FONT}>
            {tx('便利贴批注', 'Sticky Note')}
          </text>
          <path d="M 205 29.5 Q 232 28.5 259 29.8" fill="none" stroke="#665e52" strokeWidth="1" strokeLinecap="round" />
          <path d="M 205 35 Q 224 34.4 244 35.2" fill="none" stroke="#665e52" strokeWidth="1" strokeLinecap="round" />
        </g>
      </svg>
    );
  }

  if (styleId === 'wireframe-greybox') {
    const hatchId = `wf-grey-hatch-${uid}`;
    return (
      <svg
        viewBox="0 0 280 168"
        className="block h-full w-full select-none"
        role="img"
        aria-label={tx('灰盒结构样例预览', 'Greybox blueprint specimen')}
      >
        <defs>
          <pattern
            id={hatchId}
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line x1="0" y1="0" x2="0" y2="5" stroke="#c8c8d0" strokeWidth="1.4" />
          </pattern>
        </defs>

        {/* Cool neutral blueprint canvas */}
        <rect width="280" height="168" fill="#f5f5f7" />

        {/* App bar */}
        <rect x="10" y="10" width="260" height="20" rx="3" fill="#ffffff" stroke="#c9c9cf" strokeWidth="1" />
        <rect x="16" y="15" width="32" height="10" rx="2" fill="#ceced5" />
        <rect x="58" y="18" width="22" height="4" rx="1.5" fill="#dadadf" />
        <rect x="86" y="18" width="28" height="4" rx="1.5" fill="#dadadf" />
        <rect x="120" y="18" width="18" height="4" rx="1.5" fill="#dadadf" />
        <rect x="144" y="18" width="24" height="4" rx="1.5" fill="#dadadf" />
        <circle cx="258" cy="20" r="5.5" fill="#d4d4da" stroke="#c2c2c9" strokeWidth="0.9" />

        {/* Left sidebar */}
        <rect x="10" y="36" width="54" height="122" rx="3" fill="#ffffff" stroke="#c9c9cf" strokeWidth="1" />
        {/* Active inverted nav item */}
        <rect x="14" y="41" width="46" height="13" rx="2.5" fill="#1c1b1a" />
        <rect x="18" y="44.5" width="6" height="6" rx="1" fill="#46464a" />
        <rect x="27" y="46" width="26" height="3" rx="1" fill="#bdbdc4" />
        {/* Inactive nav rows */}
        {[58, 73, 88].map((y) => (
          <g key={y}>
            <rect x="18" y={y} width="6" height="6" rx="1" fill="#e3e3e7" stroke="#ccccd3" strokeWidth="0.8" />
            <rect x="27" y={y + 1.5} width="26" height="3" rx="1" fill="#d4d4da" />
          </g>
        ))}
        <line x1="15" y1="103" x2="59" y2="103" stroke="#e4e4e8" strokeWidth="1" />
        {[111, 126].map((y) => (
          <g key={y}>
            <rect x="18" y={y} width="6" height="6" rx="1" fill="#e3e3e7" stroke="#ccccd3" strokeWidth="0.8" />
            <rect x="27" y={y + 1.5} width="22" height="3" rx="1" fill="#dadadf" />
          </g>
        ))}

        {/* 4-up KPI greybox row */}
        {[70, 121.5, 173, 224.5].map((x) => (
          <g key={x}>
            <rect x={x} y="36" width="45.5" height="27" rx="3" fill="#ffffff" stroke="#c9c9cf" strokeWidth="1" />
            <rect x={x + 5.5} y="41" width="20" height="3" rx="1" fill="#dadadf" />
            <rect x={x + 5.5} y="47" width="30" height="8" rx="1.5" fill="#d0d0d7" />
            <rect x={x + 5.5} y="57.5" width="16" height="2.5" rx="1" fill="#e4e4e9" />
          </g>
        ))}

        {/* Schematic chart panel */}
        <rect x="70" y="69" width="200" height="44" rx="3" fill="#ffffff" stroke="#c9c9cf" strokeWidth="1" />
        <rect x="77" y="75" width="46" height="4" rx="1.5" fill="#d0d0d7" />
        {/* Restrained blueprint redline spec tag */}
        <rect x="218" y="73" width="45" height="10" rx="2" fill="#eff5ff" stroke="#2f6df0" strokeWidth="0.7" strokeDasharray="2 1.5" />
        <text
          x="240.5"
          y="80.2"
          textAnchor="middle"
          fontSize="6.5"
          fontWeight="600"
          fill="#2f6df0"
          fontFamily={MONO_FONT}
        >
          12-col
        </text>

        <line x1="78" y1="93" x2="262" y2="93" stroke="#ededf0" strokeWidth="0.8" />
        <line x1="78" y1="107" x2="262" y2="107" stroke="#1c1b1a" strokeWidth="1" />
        {[
          { x: 86, h: 10, hatch: false },
          { x: 112, h: 15, hatch: true },
          { x: 138, h: 12, hatch: false },
          { x: 164, h: 18, hatch: true },
          { x: 190, h: 13, hatch: false },
          { x: 216, h: 19, hatch: true },
          { x: 242, h: 11, hatch: false },
        ].map((bar) => (
          <rect
            key={bar.x}
            x={bar.x}
            y={107 - bar.h}
            width="16"
            height={bar.h}
            fill={bar.hatch ? `url(#${hatchId})` : '#e3e3e7'}
            stroke="#c5c5cc"
            strokeWidth="0.8"
          />
        ))}
        <polyline
          points="94,99 120,93 146,96 172,90 198,95 224,89 250,97"
          fill="none"
          stroke="#1c1b1a"
          strokeWidth="1.1"
          strokeDasharray="3 2"
        />

        {/* Table / list panel with crisp diagonal-X image placeholders */}
        <rect x="70" y="118" width="200" height="40" rx="3" fill="#ffffff" stroke="#c9c9cf" strokeWidth="1" />
        <rect x="77" y="123" width="18" height="3" rx="1" fill="#c9c9d1" />
        <rect x="103" y="123" width="38" height="3" rx="1" fill="#c9c9d1" />
        <rect x="174" y="123" width="28" height="3" rx="1" fill="#c9c9d1" />
        <rect x="242" y="123" width="20" height="3" rx="1" fill="#c9c9d1" />
        <line x1="76" y1="129" x2="264" y2="129" stroke="#e4e4e9" strokeWidth="0.9" />

        {[132, 144.5].map((y, idx) => (
          <g key={y}>
            {/* Image placeholder with diagonal X */}
            <rect x="77" y={y} width="18" height="10" rx="1.5" fill="#e5e5e9" stroke="#bebec6" strokeWidth="0.9" />
            <line x1="77.5" y1={y + 0.5} x2="94.5" y2={y + 9.5} stroke="#b0b0b9" strokeWidth="0.8" />
            <line x1="94.5" y1={y + 0.5} x2="77.5" y2={y + 9.5} stroke="#b0b0b9" strokeWidth="0.8" />
            {/* Lorem bars */}
            <rect x="103" y={y + 2.5} width={idx === 0 ? 54 : 62} height="4.5" rx="1.5" fill="#d0d0d7" />
            <rect x="174" y={y + 3} width={idx === 0 ? 44 : 34} height="3.5" rx="1.5" fill="#e1e1e6" />
            <rect x="241" y={y + 1.5} width="22" height="7" rx="3.5" fill="#e8e8ec" stroke="#ccccd3" strokeWidth="0.8" />
          </g>
        ))}

        {/* Blueprint gutter redline indicator between KPI 1 & KPI 2 */}
        <line x1="118.5" y1="38" x2="118.5" y2="61" stroke="#2f6df0" strokeWidth="0.7" strokeDasharray="2 1.5" opacity="0.75" />
        <line x1="116" y1="38" x2="121" y2="38" stroke="#2f6df0" strokeWidth="0.7" opacity="0.75" />
        <line x1="116" y1="61" x2="121" y2="61" stroke="#2f6df0" strokeWidth="0.7" opacity="0.75" />
      </svg>
    );
  }

  if (styleId === 'wireframe-annotated') {
    const specRows = isEn
      ? [
          { n: '1', title: 'Sticky Header', w1: 52, w2: 36, y: 24 },
          { n: '2', title: 'Hero Split', w1: 56, w2: 44, y: 57 },
          { n: '3', title: '3-Col Cards', w1: 48, w2: 40, y: 90 },
          { n: '4', title: 'Footer Grid', w1: 50, w2: 32, y: 123 },
        ]
      : [
          { n: '1', title: '吸顶导航', w1: 52, w2: 36, y: 24 },
          { n: '2', title: '首屏主视觉', w1: 56, w2: 44, y: 57 },
          { n: '3', title: '三栏特性卡', w1: 48, w2: 40, y: 90 },
          { n: '4', title: '多列页脚', w1: 50, w2: 32, y: 123 },
        ];
    return (
      <svg
        viewBox="0 0 280 168"
        className="block h-full w-full select-none"
        role="img"
        aria-label={tx('标注线框样例预览', 'Annotated wireframe specimen')}
      >
        <rect width="280" height="168" fill="#f6f6f7" />

        {/* LEFT: Browser-framed flat greybox page */}
        <rect x="10" y="10" width="162" height="148" rx="5" fill="#ffffff" stroke="#1c1b1a" strokeWidth="1.2" />
        {/* Browser chrome header */}
        <path
          d="M 10 15 Q 10 10 15 10 L 167 10 Q 172 10 172 15 L 172 23 L 10 23 Z"
          fill="#e6e6eb"
          stroke="#1c1b1a"
          strokeWidth="1.2"
        />
        <circle cx="18" cy="16.5" r="2" fill="#ffffff" stroke="#1c1b1a" strokeWidth="0.9" />
        <circle cx="24.5" cy="16.5" r="2" fill="#ffffff" stroke="#1c1b1a" strokeWidth="0.9" />
        <circle cx="31" cy="16.5" r="2" fill="#ffffff" stroke="#1c1b1a" strokeWidth="0.9" />
        <rect x="39" y="13.5" width="124" height="6" rx="3" fill="#ffffff" stroke="#c8c8cf" strokeWidth="0.8" />

        {/* Section 1: Top Nav */}
        <rect x="28" y="29" width="22" height="6" rx="1.5" fill="#cfd0d7" stroke="#1c1b1a" strokeWidth="0.7" />
        <rect x="57" y="30.5" width="16" height="3" rx="1" fill="#d8d8df" />
        <rect x="78" y="30.5" width="16" height="3" rx="1" fill="#d8d8df" />
        <rect x="99" y="30.5" width="16" height="3" rx="1" fill="#d8d8df" />
        <rect x="140" y="28.5" width="24" height="7" rx="2" fill="#e3e3e8" stroke="#1c1b1a" strokeWidth="0.8" />
        <line x1="11" y1="40" x2="171" y2="40" stroke="#c9c9cf" strokeWidth="0.9" strokeDasharray="3 2" />

        {/* Section 2: Hero Split */}
        <rect x="28" y="47" width="60" height="7" rx="1.5" fill="#d0d0d7" />
        <rect x="28" y="57" width="44" height="6" rx="1.5" fill="#d8d8df" />
        <rect x="28" y="66" width="54" height="3.5" rx="1" fill="#e4e4e9" />
        <rect x="28" y="73" width="26" height="8" rx="2" fill="#d4d4db" stroke="#1c1b1a" strokeWidth="0.8" />
        <rect x="58" y="73" width="24" height="8" rx="2" fill="#ffffff" stroke="#1c1b1a" strokeWidth="0.8" />
        {/* Hero Image placeholder with X */}
        <rect x="100" y="46" width="64" height="35" rx="3" fill="#e5e5ea" stroke="#1c1b1a" strokeWidth="0.9" />
        <line x1="101" y1="47" x2="163" y2="80" stroke="#575652" strokeWidth="0.8" />
        <line x1="163" y1="47" x2="101" y2="80" stroke="#575652" strokeWidth="0.8" />
        <line x1="11" y1="86" x2="171" y2="86" stroke="#c9c9cf" strokeWidth="0.9" strokeDasharray="3 2" />

        {/* Section 3: 3-up feature grid */}
        {[28, 75, 122].map((x) => (
          <g key={x}>
            <rect x={x} y="92" width="42" height="32" rx="3" fill="#f7f7f9" stroke="#c9c9cf" strokeWidth="0.9" />
            <rect x={x + 5} y="96.5" width="9" height="9" rx="2" fill="#d4d4db" stroke="#1c1b1a" strokeWidth="0.7" />
            <rect x={x + 5} y="109" width="26" height="3.5" rx="1" fill="#cfd0d7" />
            <rect x={x + 5} y="115" width="32" height="2.8" rx="1" fill="#e1e1e7" />
          </g>
        ))}
        <line x1="11" y1="129" x2="171" y2="129" stroke="#c9c9cf" strokeWidth="0.9" strokeDasharray="3 2" />

        {/* Section 4: Footer */}
        <path
          d="M 11 130 L 171 130 L 171 153 Q 171 157 167 157 L 15 157 Q 11 157 11 153 Z"
          fill="#ececf0"
        />
        {[28, 63, 98, 133].map((x) => (
          <g key={x}>
            <rect x={x} y="135" width="22" height="4" rx="1" fill="#c8c8d0" />
            <rect x={x} y="142" width="26" height="3" rx="1" fill="#ffffff" />
            <rect x={x} y="147.5" width="18" height="3" rx="1" fill="#ffffff" />
          </g>
        ))}

        {/* Numbered coral redline pins on canvas */}
        {[
          { n: '1', cy: 32 },
          { n: '2', cy: 52 },
          { n: '3', cy: 98 },
          { n: '4', cy: 141 },
        ].map((pin) => (
          <g key={pin.n}>
            <circle cx="18" cy={pin.cy} r="5.8" fill="#d8482b" />
            <text
              x="18"
              y={pin.cy + 2.7}
              textAnchor="middle"
              fontSize="7.5"
              fontWeight="700"
              fill="#ffffff"
              fontFamily={MONO_FONT}
            >
              {pin.n}
            </text>
          </g>
        ))}

        {/* RIGHT: Dedicated Annotations / Spec Panel */}
        <rect x="180" y="10" width="90" height="148" rx="5" fill="#ffffff" stroke="#1c1b1a" strokeWidth="1.2" />
        <path
          d="M 180 15 Q 180 10 185 10 L 265 10 Q 270 10 270 15 L 270 23 L 180 23 Z"
          fill="#e6e6eb"
          stroke="#1c1b1a"
          strokeWidth="1.2"
        />
        <text x="187" y="19.3" fontSize="8" fontWeight="700" fill="#1c1b1a" fontFamily={SANS_FONT}>
          {tx('标注说明 SPEC', 'SPEC NOTES')}
        </text>

        {specRows.map((row, idx) => (
          <g key={row.n}>
            {idx > 0 && <line x1="181" y1={row.y} x2="269" y2={row.y} stroke="#e3e3e8" strokeWidth="0.9" />}
            <circle cx="191.5" cy={row.y + 13} r="5.4" fill="#fff5f2" stroke="#d8482b" strokeWidth="1.1" />
            <text
              x="191.5"
              y={row.y + 15.6}
              textAnchor="middle"
              fontSize="7.2"
              fontWeight="700"
              fill="#d8482b"
              fontFamily={MONO_FONT}
            >
              {row.n}
            </text>
            <text x="201" y={row.y + 13.5} fontSize="7.8" fontWeight="600" fill="#1c1b1a" fontFamily={SANS_FONT}>
              {row.title}
            </text>
            <rect x="201" y={row.y + 17.5} width={row.w1} height="3" rx="1" fill="#d4d4dc" />
            <rect x="201" y={row.y + 23} width={row.w2} height="2.8" rx="1" fill="#e6e6ec" />
          </g>
        ))}
      </svg>
    );
  }

  // Graceful fallback wireframe specimen for custom/unknown wireframe template ids
  return (
    <svg
      viewBox="0 0 280 168"
      className="block h-full w-full select-none"
      role="img"
      aria-label={tx('线框样例预览', 'Wireframe specimen')}
    >
      <rect width="280" height="168" fill="#f7f7f8" />
      <rect x="14" y="14" width="252" height="140" rx="5" fill="#ffffff" stroke="#c9c9cf" strokeWidth="1.2" />
      <rect x="24" y="24" width="232" height="18" rx="3" fill="#ededf0" />
      <rect x="24" y="50" width="70" height="94" rx="3" fill="#f2f2f5" stroke="#dcdce2" strokeWidth="1" />
      <rect x="102" y="50" width="154" height="44" rx="3" fill="#f2f2f5" stroke="#dcdce2" strokeWidth="1" />
      <rect x="102" y="102" width="73" height="42" rx="3" fill="#f2f2f5" stroke="#dcdce2" strokeWidth="1" />
      <rect x="183" y="102" width="73" height="42" rx="3" fill="#f2f2f5" stroke="#dcdce2" strokeWidth="1" />
    </svg>
  );
};

function isSamePreviewLayout(
  prev: WireframePreviewLayoutResult | null,
  next: WireframePreviewLayoutResult
): boolean {
  if (!prev) return false;
  return (
    prev.left === next.left &&
    prev.top === next.top &&
    prev.side === next.side &&
    prev.maxWidth === next.maxWidth &&
    prev.arrowLeft === next.arrowLeft &&
    prev.compact === next.compact &&
    prev.hideFooter === next.hideFooter &&
    prev.specimenMaxHeight === next.specimenMaxHeight &&
    prev.maxHeight === next.maxHeight &&
    prev.showCaret === next.showCaret
  );
}

const KEYBOARD_NAV_KEYS = new Set([
  'Tab',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
]);

/**
 * Wireframe style pill bar with instant, viewport-clamped hover & keyboard-focus
 * specimen preview cards so users can immediately see the difference between styles.
 */
export const WireframeStyleSelector: React.FC<WireframeStyleSelectorProps> = ({
  templates,
  activeSlug,
  onSelect,
  disabled = false,
}) => {
  const { locale, tx } = useI18n();
  const previewTooltipId = useId();
  const buttonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyboardModalityRef = useRef(false);

  const [hoveredSlug, setHoveredSlug] = useState<string | null>(null);
  const [focusedSlug, setFocusedSlug] = useState<string | null>(null);
  const [layout, setLayout] = useState<WireframePreviewLayoutResult | null>(null);

  const visibleTemplates = useMemo(
    () => templates.filter((t) => !isLegacyMobileFlowSlug(t.id)),
    [templates]
  );
  const normalizedActiveSlug = resolveWireframeConfig(activeSlug || '').styleSlug.trim().toLowerCase();
  const previewSlug = hoveredSlug ?? focusedSlug;
  const open = previewSlug !== null;
  const previewTemplate = previewSlug
    ? visibleTemplates.find((t) => t.id === previewSlug) || { id: previewSlug }
    : null;
  const previewSpec = previewTemplate
    ? getWireframeStyleSpec(previewTemplate.id, previewTemplate.name, locale)
    : null;
  const isPreviewActive =
    previewTemplate !== null && previewTemplate.id.trim().toLowerCase() === normalizedActiveSlug;

  const cancelPendingClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const dismissAll = useCallback(() => {
    cancelPendingClose();
    setHoveredSlug(null);
    setFocusedSlug(null);
  }, [cancelPendingClose]);

  const scheduleHoverClose = useCallback(() => {
    cancelPendingClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setHoveredSlug(null);
    }, HOVER_CLOSE_DELAY_MS);
  }, [cancelPendingClose]);

  useEffect(() => {
    return () => {
      cancelPendingClose();
    };
  }, [cancelPendingClose]);

  // Dismiss if the currently previewed template disappears from the list
  useEffect(() => {
    if (previewSlug && !visibleTemplates.some((t) => t.id === previewSlug)) {
      dismissAll();
    }
  }, [previewSlug, visibleTemplates, dismissAll]);

  // Track keyboard vs pointer interaction modality globally so mouse clicks, touch taps
  // (even with delayed iOS focus events), and window refocus never lock the card open.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey && !e.ctrlKey && !e.altKey && KEYBOARD_NAV_KEYS.has(e.key)) {
        keyboardModalityRef.current = true;
      }
    };
    const onPointerActivity = () => {
      keyboardModalityRef.current = false;
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', onPointerActivity, true);
    window.addEventListener('mousedown', onPointerActivity, true);
    window.addEventListener('touchstart', onPointerActivity, { capture: true, passive: true });
    window.addEventListener('blur', onPointerActivity);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', onPointerActivity, true);
      window.removeEventListener('mousedown', onPointerActivity, true);
      window.removeEventListener('touchstart', onPointerActivity, true);
      window.removeEventListener('blur', onPointerActivity);
    };
  }, []);

  // Coordinate mutual exclusion with InfoTip, shared early Escape slot, outside clicks
  // (including Excalidraw canvas preventDefault presses), shortcut chords, and window blur.
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const releaseEscapeSlot = claimFloatingEscapeSlot(previewTooltipId, dismissAll);
    window.dispatchEvent(new CustomEvent('hidesign-infotip-open', { detail: previewTooltipId }));

    const onOtherOpen = (e: Event) => {
      const otherId = (e as CustomEvent<string>).detail;
      if (otherId && otherId !== previewTooltipId) {
        dismissAll();
      }
    };
    const onShortcutKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key !== 'Meta' && e.key !== 'Control') {
        dismissAll();
      }
    };
    const onOutsidePointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      const insidePill = Object.values(buttonRefs.current).some(
        (btn) => btn !== null && btn.contains(target)
      );
      if (!insidePill) {
        dismissAll();
      }
    };
    const onWindowBlur = () => dismissAll();

    window.addEventListener('hidesign-infotip-open', onOtherOpen);
    window.addEventListener('keydown', onShortcutKeyDown, true);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    document.addEventListener('touchstart', onOutsidePointerDown, { capture: true, passive: true });
    return () => {
      releaseEscapeSlot();
      window.removeEventListener('hidesign-infotip-open', onOtherOpen);
      window.removeEventListener('keydown', onShortcutKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
      document.removeEventListener('touchstart', onOutsidePointerDown, true);
    };
  }, [open, previewTooltipId, dismissAll]);

  const updatePosition = useCallback(() => {
    if (!previewSlug || typeof window === 'undefined') return;
    const triggerEl = buttonRefs.current[previewSlug];
    const popoverEl = popoverRef.current;
    if (!triggerEl || !popoverEl) return;

    const triggerRect = triggerEl.getBoundingClientRect();
    if (triggerRect.width === 0 && triggerRect.height === 0) {
      dismissAll();
      return;
    }

    const simpleRect: InfoTipRect = {
      left: triggerRect.left,
      top: triggerRect.top,
      width: triggerRect.width,
      height: triggerRect.height,
    };

    if (
      triggerRect.bottom < 0 ||
      triggerRect.top > window.innerHeight ||
      triggerRect.right < 0 ||
      triggerRect.left > window.innerWidth ||
      isTriggerClippedByAncestors(simpleRect, collectClippingAncestorRects(triggerEl))
    ) {
      dismissAll();
      return;
    }

    const popRect = popoverEl.getBoundingClientRect();
    const next = computeWireframePreviewLayout({
      trigger: simpleRect,
      popover: {
        width: popRect.width || Math.min(PREVIEW_CARD_WIDTH, window.innerWidth - 24),
        height: popRect.height || 292,
      },
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      gap: 8,
      maxWidth: PREVIEW_CARD_WIDTH,
    });
    setLayout((prev) => (isSamePreviewLayout(prev, next) ? prev : next));
  }, [previewSlug, dismissAll]);

  useIsomorphicLayoutEffect(() => {
    if (!open || !previewSlug) {
      setLayout(null);
      return;
    }
    updatePosition();

    let rafId: number | null = window.requestAnimationFrame(() => {
      rafId = null;
      updatePosition();
    });
    const scheduleUpdate = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updatePosition();
      });
    };

    window.addEventListener('resize', scheduleUpdate);
    window.addEventListener('scroll', scheduleUpdate, true);

    const triggerEl = buttonRefs.current[previewSlug];
    const popoverEl = popoverRef.current;

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(scheduleUpdate);
      if (popoverEl) ro.observe(popoverEl);
      let node: HTMLElement | null = triggerEl;
      for (let depth = 0; node && depth < 4 && node !== document.body && node !== document.documentElement; depth++) {
        ro.observe(node);
        node = node.parentElement;
      }
    }

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && triggerEl) {
      mo = new MutationObserver(scheduleUpdate);
      let node: HTMLElement | null = triggerEl.parentElement;
      for (let depth = 0; node && depth < 3 && node !== document.body && node !== document.documentElement; depth++) {
        mo.observe(node, { childList: true, attributes: true, attributeFilter: ['class', 'style'] });
        node = node.parentElement;
      }
    }

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', scheduleUpdate);
      window.removeEventListener('scroll', scheduleUpdate, true);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [open, previewSlug, updatePosition]);

  return (
    <>
      {visibleTemplates.map((tpl) => {
        const active = tpl.id.trim().toLowerCase() === normalizedActiveSlug;
        const spec = getWireframeStyleSpec(tpl.id, tpl.name, locale);
        const isPreviewed = previewSlug === tpl.id;
        return (
          <button
            key={tpl.id}
            ref={(el) => {
              if (el) {
                buttonRefs.current[tpl.id] = el;
              } else {
                delete buttonRefs.current[tpl.id];
              }
            }}
            type="button"
            disabled={disabled}
            data-hidesign-wireframe-style={tpl.id}
            aria-pressed={active}
            aria-describedby={isPreviewed ? previewTooltipId : undefined}
            onPointerEnter={(e) => {
              if (e.pointerType === 'touch') return;
              cancelPendingClose();
              setFocusedSlug(null);
              setHoveredSlug(tpl.id);
            }}
            onPointerLeave={(e) => {
              if (e.pointerType === 'touch') return;
              scheduleHoverClose();
            }}
            onPointerDown={() => {
              keyboardModalityRef.current = false;
            }}
            onFocus={(e) => {
              if (!keyboardModalityRef.current) return;
              let isKeyboardFocus = true;
              try {
                if (typeof e.currentTarget.matches === 'function') {
                  isKeyboardFocus = e.currentTarget.matches(':focus-visible');
                }
              } catch {
                isKeyboardFocus = true;
              }
              if (isKeyboardFocus) {
                cancelPendingClose();
                setHoveredSlug(null);
                setFocusedSlug(tpl.id);
              }
            }}
            onBlur={() => {
              setFocusedSlug((curr) => (curr === tpl.id ? null : curr));
            }}
            onClick={() => {
              if (!disabled) onSelect(tpl.id);
            }}
            className={`inline-flex h-7 items-center rounded-[6px] px-2 text-[11.5px] whitespace-nowrap transition focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-black/25 disabled:cursor-not-allowed disabled:opacity-60 ${
              active
                ? 'bg-[#141413] font-medium text-white'
                : 'cursor-pointer text-[#666560] hover:bg-black/[0.04] hover:text-[#141413] disabled:hover:bg-transparent disabled:hover:text-[#666560]'
            }`}
          >
            {spec.label}
          </button>
        );
      })}

      {open &&
        previewSpec &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            id={previewTooltipId}
            role="tooltip"
            data-hidesign-wireframe-preview={previewSpec.id}
            style={{
              position: 'fixed',
              left: layout ? layout.left : 0,
              top: layout ? layout.top : 0,
              width:
                layout?.maxWidth ??
                (typeof window !== 'undefined'
                  ? Math.max(120, Math.min(PREVIEW_CARD_WIDTH, window.innerWidth - 24))
                  : PREVIEW_CARD_WIDTH),
              visibility: layout ? 'visible' : 'hidden',
            }}
            className={`pointer-events-none z-[45] rounded-[10px] border border-black/[0.12] bg-white text-left font-sans text-[#2b2b28] shadow-[0_14px_34px_-8px_rgba(24,23,21,0.18),0_2px_8px_rgba(24,23,21,0.06)] ${
              layout?.compact ? 'p-2' : 'p-2.5'
            }`}
          >
            {layout && layout.showCaret && (
              <span
                aria-hidden="true"
                style={{ left: layout.arrowLeft - 4 }}
                className={`pointer-events-none absolute h-2 w-2 rotate-45 border-black/[0.12] bg-white ${
                  layout.side === 'bottom'
                    ? '-top-[5px] border-t border-l'
                    : '-bottom-[5px] border-r border-b'
                }`}
              />
            )}

            <div
              style={
                layout?.maxHeight
                  ? { maxHeight: Math.max(80, layout.maxHeight - (layout.compact ? 16 : 20)) }
                  : undefined
              }
              className={layout?.maxHeight ? 'overflow-hidden' : undefined}
            >
              {/* Header */}
              <div className={`${layout?.compact ? 'mb-1.5' : 'mb-2'} flex items-center justify-between gap-2`}>
                <div className="flex min-w-0 items-baseline gap-1.5">
                  <span className="text-[12.5px] font-semibold text-[#181715]">
                    {previewSpec.label}
                  </span>
                  <span className="truncate text-[11px] text-[#8e8d87]">
                    {previewSpec.subtitle}
                  </span>
                </div>
                {isPreviewActive ? (
                  <span className="shrink-0 whitespace-nowrap rounded-full bg-[#141413] px-1.5 py-0.5 text-[10px] font-medium text-white">
                    {tx('当前样式', 'Active')}
                  </span>
                ) : disabled ? (
                  <span className="shrink-0 whitespace-nowrap text-[10.5px] text-[#8e8d87]">
                    {tx('只读', 'Read-only')}
                  </span>
                ) : (
                  <span className="shrink-0 whitespace-nowrap text-[10.5px] text-[#8e8d87]">
                    {tx('点击切换', 'Click to apply')}
                  </span>
                )}
              </div>

              {/* Visual Specimen Preview */}
              <div
                aria-hidden="true"
                data-hidesign-wireframe-specimen="true"
                style={layout?.specimenMaxHeight ? { height: layout.specimenMaxHeight } : undefined}
                className={
                  layout?.specimenMaxHeight
                    ? 'flex w-full justify-center overflow-hidden rounded-[7px] border border-black/[0.08] bg-[#f5f4f0]'
                    : 'aspect-[280/168] w-full overflow-hidden rounded-[7px] border border-black/[0.08] bg-[#fafaf9]'
                }
              >
                <div
                  style={
                    layout?.specimenMaxHeight
                      ? { height: '100%', aspectRatio: '280 / 168' }
                      : undefined
                  }
                  className={layout?.specimenMaxHeight ? 'max-w-full overflow-hidden' : 'h-full w-full'}
                >
                  <WireframeStyleSpecimenSvg styleId={previewSpec.id} />
                </div>
              </div>

              {/* Concise Description & Distinguishing Traits */}
              <div className={layout?.compact ? 'mt-1.5 space-y-1' : 'mt-2 space-y-1.5'}>
                <p className="text-[11.5px] leading-[1.48] text-[#4a4944]">
                  {previewSpec.summary}
                </p>
                <div className="flex flex-wrap items-center gap-1">
                  {previewSpec.highlights.map((tag) => (
                    <span
                      key={tag}
                      className="rounded-[4px] bg-[#f4f4f1] px-1.5 py-0.5 text-[10.5px] text-[#575652]"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
                {!layout?.hideFooter && (
                  <div className="border-t border-black/[0.06] pt-1.5 text-[10.5px] text-[#7a7972]">
                    {tx('适合：', 'Best for: ')}{previewSpec.bestFor}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
