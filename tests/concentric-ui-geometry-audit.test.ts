import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { findHeadlessBrowserBinary } from '../packages/agent-core/src/websiteBrowserCapture';
import { I18nProvider } from '../apps/web/src/lib/i18n';
import { LanguageSwitcher } from '../apps/web/src/components/od/LanguageSwitcher';

function walkTsxFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.next') || entry.name === 'dist') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsxFiles(full, acc);
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      acc.push(full);
    }
  }
  return acc;
}

function readRootFontSizePx(): number {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'apps/web/app/globals.css'), 'utf8');
  const match = css.match(/html,\s*body\s*\{[^}]*font-size:\s*([0-9.]+)px/);
  return match ? Number(match[1]) : 16;
}

function scanOpeningTagEnd(
  src: string,
  startAfterName: number
): { end: number; selfClosing: boolean } {
  let cur = startAfterName;
  let braceDepth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let selfClosing = false;

  while (cur < src.length) {
    const ch = src[cur];
    if (quote) {
      if (ch === '\\') {
        cur += 2;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (ch === '>' && braceDepth === 0) {
      selfClosing = src[cur - 1] === '/';
      cur += 1;
      break;
    }
    cur += 1;
  }

  return { end: cur, selfClosing };
}

interface JsxNode {
  name: string;
  openTag: string;
  line: number;
  children: JsxNode[];
  parent: JsxNode | null;
}

function parseJsxTree(src: string): JsxNode[] {
  const cleaned = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const nodes: JsxNode[] = [];
  const stack: JsxNode[] = [];
  const tagRe = /<(\/?)([A-Za-z][A-Za-z0-9.]*)(?=[\s/>])/g;
  let m: RegExpExecArray | null;

  while ((m = tagRe.exec(cleaned)) !== null) {
    const prevSlice = cleaned.slice(Math.max(0, m.index - 30), m.index);
    if (!m[1] && /[A-Za-z0-9_]$/.test(prevSlice)) {
      continue;
    }
    const isClose = m[1] === '/';
    const name = m[2];
    if (isClose) {
      const gt = cleaned.indexOf('>', m.index);
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === name) {
          stack.length = i;
          break;
        }
      }
      if (gt >= 0) tagRe.lastIndex = gt + 1;
    } else {
      const { end, selfClosing } = scanOpeningTagEnd(cleaned, m.index + m[0].length);
      const openTag = cleaned.slice(m.index, end);
      const line = cleaned.slice(0, m.index).split('\n').length;
      const node: JsxNode = {
        name,
        openTag,
        line,
        children: [],
        parent: stack[stack.length - 1] || null,
      };
      if (node.parent) node.parent.children.push(node);
      nodes.push(node);
      if (!selfClosing) stack.push(node);
      tagRe.lastIndex = end;
    }
  }

  return nodes;
}

function parseTailwindSizePx(
  openTag: string,
  prefix: string,
  rootFontSizePx: number
): { px: number; raw: string; isArbitraryPx: boolean } | null {
  const re = new RegExp(
    `(?:^|[\\s'"\`])${prefix}-(\\[[0-9.]+(?:px|rem)\\]|px|[0-9]+(?:\\.5)?)(?=[\\s'"\`}]|$)`
  );
  const m = openTag.match(re);
  if (!m) return null;
  const tok = m[1];
  const arbPx = tok.match(/^\[([0-9.]+)px\]$/);
  if (arbPx) return { px: Number(arbPx[1]), raw: `${prefix}-${tok}`, isArbitraryPx: true };
  const arbRem = tok.match(/^\[([0-9.]+)rem\]$/);
  if (arbRem) {
    return {
      px: Number(arbRem[1]) * rootFontSizePx,
      raw: `${prefix}-${tok}`,
      isArbitraryPx: false,
    };
  }
  if (tok === 'px') return { px: 1, raw: `${prefix}-px`, isArbitraryPx: true };
  const num = Number(tok);
  if (Number.isFinite(num)) {
    return {
      px: num * 0.25 * rootFontSizePx,
      raw: `${prefix}-${tok}`,
      isArbitraryPx: false,
    };
  }
  return null;
}

function parseTailwindRadiusPx(
  openTag: string,
  rootFontSizePx: number
): { px: number; raw: string } | null {
  const re =
    /(?:^|[\s'"`])rounded(?:-(\[[0-9.]+(?:px|rem)\]|full|none|xs|sm|md|lg|xl|2xl|3xl))?(?=[\s'"`}]|$)/;
  const m = openTag.match(re);
  if (!m) return null;
  const tok = m[1];
  if (!tok) return { px: 0.25 * rootFontSizePx, raw: 'rounded' };
  if (tok === 'none') return { px: 0, raw: 'rounded-none' };
  if (tok === 'full') return { px: 9999, raw: 'rounded-full' };
  const remScale: Record<string, number> = {
    xs: 0.125,
    sm: 0.25,
    md: 0.375,
    lg: 0.5,
    xl: 0.75,
    '2xl': 1,
    '3xl': 1.5,
  };
  if (remScale[tok]) return { px: remScale[tok] * rootFontSizePx, raw: `rounded-${tok}` };
  const arbPx = tok.match(/^\[([0-9.]+)px\]$/);
  if (arbPx) return { px: Number(arbPx[1]), raw: `rounded-${tok}` };
  const arbRem = tok.match(/^\[([0-9.]+)rem\]$/);
  if (arbRem) return { px: Number(arbRem[1]) * rootFontSizePx, raw: `rounded-${tok}` };
  return null;
}

function parseBorderWidthPx(openTag: string): number {
  if (/(?:^|[\s'"`])border-2(?=[\s'"`}]|$)/.test(openTag)) return 2;
  const arb = openTag.match(/(?:^|[\s'"`])border-\[([0-9.]+)px\](?=[\s'"`}]|$)/);
  if (arb) return Number(arb[1]);
  if (/(?:^|[\s'"`])border(?=[\s'"`}]|$)/.test(openTag)) return 1;
  return 0;
}

function parsePaddingPx(
  openTag: string,
  rootFontSizePx: number
): { top: number; right: number; bottom: number; left: number; hasAny: boolean } {
  const pads = { top: 0, right: 0, bottom: 0, left: 0, hasAny: false };
  const re =
    /(?:^|[\s'"`])(p[xytrbl]?)-(\[[0-9.]+(?:px|rem)\]|px|[0-9]+(?:\.5)?)(?=[\s'"`}]|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(openTag)) !== null) {
    const prop = m[1];
    const tok = m[2];
    let px = 0;
    const arbPx = tok.match(/^\[([0-9.]+)px\]$/);
    const arbRem = tok.match(/^\[([0-9.]+)rem\]$/);
    if (arbPx) px = Number(arbPx[1]);
    else if (arbRem) px = Number(arbRem[1]) * rootFontSizePx;
    else if (tok === 'px') px = 1;
    else if (Number.isFinite(Number(tok))) px = Number(tok) * 0.25 * rootFontSizePx;
    pads.hasAny = true;
    if (prop === 'p') {
      pads.top = px;
      pads.right = px;
      pads.bottom = px;
      pads.left = px;
    } else if (prop === 'px') {
      pads.left = px;
      pads.right = px;
    } else if (prop === 'py') {
      pads.top = px;
      pads.bottom = px;
    } else if (prop === 'pt') {
      pads.top = px;
    } else if (prop === 'pb') {
      pads.bottom = px;
    } else if (prop === 'pl') {
      pads.left = px;
    } else if (prop === 'pr') {
      pads.right = px;
    }
  }
  return pads;
}

interface GeometryScanViolations {
  heightOverflows: string[];
  mixedUnitBadges: string[];
  concentricRadiusMismatches: string[];
  invertedNestedCardRadii: string[];
  samePyBorderHeightSteps: string[];
}

function auditSourceGeometry(
  src: string,
  relLabel: string,
  rootFontSizePx: number
): GeometryScanViolations {
  const heightOverflows: string[] = [];
  const mixedUnitBadges: string[] = [];
  const concentricRadiusMismatches: string[] = [];
  const invertedNestedCardRadii: string[] = [];
  const samePyBorderHeightSteps: string[] = [];

  for (const node of parseJsxTree(src)) {
    const ph = parseTailwindSizePx(node.openTag, 'h', rootFontSizePx);
    const pb = parseBorderWidthPx(node.openTag);
    const pp = parsePaddingPx(node.openTag, rootFontSizePx);
    const pr = parseTailwindRadiusPx(node.openTag, rootFontSizePx);
    const minW = parseTailwindSizePx(node.openTag, 'min-w', rootFontSizePx);

    // 1. Mixed rem height + px min-width on compact circular/capsule badges squashes circles under 13px root
    if (ph && minW && !ph.isArbitraryPx && minW.isArbitraryPx && minW.px <= 40) {
      mixedUnitBadges.push(
        `${relLabel}:${node.line} (${ph.raw}=${ph.px}px vs ${minW.raw}=${minW.px}px)`
      );
    }

    // 2. Fixed-height compact control whose child fixed height exceeds inner cavity
    if (ph && ph.px <= 60) {
      const availH = ph.px - 2 * pb - pp.top - pp.bottom;
      for (const child of node.children) {
        if (/\babsolute\b|\bfixed\b/.test(child.openTag)) continue;
        const ch = parseTailwindSizePx(child.openTag, 'h', rootFontSizePx);
        if (ch && ch.px > availH + 0.05) {
          heightOverflows.push(
            `${relLabel}:${node.line}->${child.line} (parent ${ph.raw}=${ph.px}px avail=${availH}px < child ${ch.raw}=${ch.px}px)`
          );
        }
      }
    }

    // 3. Strict concentric border-radius contract (<= 0.5px tolerance): R_inner ≈ max(0, R_outer - border - pad)
    if (
      pr &&
      pp.hasAny &&
      pr.px < 999 &&
      Math.abs(pp.top - pp.left) <= 0.01 &&
      pp.top > 0 &&
      pp.top <= 5.5
    ) {
      const idealInner = Math.max(0, pr.px - pb - pp.top);
      for (const child of node.children) {
        if (/\babsolute\b|\bfixed\b/.test(child.openTag)) continue;
        if (
          ![
            'button',
            'input',
            'span',
            'div',
            'a',
            'img',
            'p',
            'section',
            'header',
            'footer',
            'textarea',
            'select',
            'form',
            'label',
          ].includes(child.name)
        ) {
          continue;
        }
        const cr = parseTailwindRadiusPx(child.openTag, rootFontSizePx);
        if (!cr || cr.px === 0 || cr.px >= 999) continue;
        const diff = cr.px - idealInner;
        if (Math.abs(diff) > 0.5) {
          concentricRadiusMismatches.push(
            `${relLabel}:${node.line}->${child.line} (outer ${pr.raw}=${pr.px}px border=${pb}px pad=${pp.top}px -> ideal=${idealInner.toFixed(2)}px vs child ${cr.raw}=${cr.px}px, diff=${diff > 0 ? '+' : ''}${diff.toFixed(2)}px)`
          );
        }
      }
    }

    // 4. Asymmetric compact left-cap chips (e.g., p-[2px] pr-1.5 or px-1.5 py-0.5): child corner radius must not exceed max concentric cap
    if (
      pr &&
      pp.hasAny &&
      pr.px < 999 &&
      Math.abs(pp.top - pp.left) > 0.01 &&
      Math.min(pp.top, pp.left) > 0 &&
      Math.max(pp.top, pp.left) <= 6
    ) {
      const maxConcentric = Math.max(0, pr.px - pb - Math.min(pp.top, pp.left));
      for (const child of node.children) {
        if (/\babsolute\b|\bfixed\b/.test(child.openTag)) continue;
        const cr = parseTailwindRadiusPx(child.openTag, rootFontSizePx);
        if (!cr || cr.px === 0 || cr.px >= 999) continue;
        if (cr.px > maxConcentric + 0.5) {
          concentricRadiusMismatches.push(
            `${relLabel}:${node.line}->${child.line} (asymmetric outer ${pr.raw}=${pr.px}px border=${pb}px pad=(${pp.top},${pp.left}) -> maxConcentric=${maxConcentric.toFixed(2)}px < child ${cr.raw}=${cr.px}px)`
          );
        }
      }
    }

    // 5. Inverted nested card radius: compact padded drawer/card must not wrap a child card with a larger border-radius
    if (pr && pr.px >= 5 && pr.px <= 10 && pp.hasAny && pp.top > 0 && pp.top <= 9) {
      for (const child of node.children) {
        if (/\babsolute\b|\bfixed\b/.test(child.openTag)) continue;
        if (!['div', 'section', 'form', 'aside'].includes(child.name)) continue;
        const cr = parseTailwindRadiusPx(child.openTag, rootFontSizePx);
        const cb = parseBorderWidthPx(child.openTag);
        if (cr && cb > 0 && cr.px < 999 && cr.px > pr.px + 0.25) {
          invertedNestedCardRadii.push(
            `${relLabel}:${node.line}->${child.line} (parent ${pr.raw}=${pr.px}px < child ${cr.raw}=${cr.px}px)`
          );
        }
      }
    }

    // 6. Horizontal flex row sibling controls sharing identical py-* where one has border (+2px) and the other has no border
    if (
      (/\bflex\b/.test(node.openTag) || /\binline-flex\b/.test(node.openTag)) &&
      !/\bflex-col\b/.test(node.openTag)
    ) {
      const controls = node.children.filter((c) =>
        ['button', 'a', 'input', 'StudioSelect'].includes(c.name)
      );
      if (controls.length >= 2) {
        const analyzed = controls.map((b) => {
          const hasFixedH =
            /(?:^|[\s'"`])h-(?:\[[0-9.]+px\]|[0-9]+(?:\.5)?)(?=[\s'"`}]|$)/.test(b.openTag);
          const hasBorder =
            /(?:^|[\s'"`])border(?=[\s'"`}]|$)/.test(b.openTag) && !/border-0/.test(b.openTag);
          const pyMatch = b.openTag.match(
            /(?:^|[\s'"`])(p|py)-(\[[0-9.]+px\]|[0-9]+(?:\.5)?)(?=[\s'"`}]|$)/
          );
          const hasBg = /(?:^|[\s'"`])bg-(?!transparent)/.test(b.openTag);
          return {
            b,
            hasFixedH,
            hasBorder,
            py: pyMatch ? `${pyMatch[1]}-${pyMatch[2]}` : null,
            hasBg,
          };
        });
        for (let i = 1; i < analyzed.length; i += 1) {
          const x = analyzed[i - 1];
          const y = analyzed[i];
          if (
            !x.hasFixedH &&
            !y.hasFixedH &&
            (x.hasBg || x.hasBorder) &&
            (y.hasBg || y.hasBorder) &&
            x.hasBorder !== y.hasBorder &&
            x.py &&
            y.py &&
            x.py === y.py
          ) {
            samePyBorderHeightSteps.push(
              `${relLabel}:${node.line} (${x.b.name}:${x.b.line} border=${x.hasBorder} ${x.py} vs ${y.b.name}:${y.b.line} border=${y.hasBorder} ${y.py})`
            );
          }
        }
      }
    }
  }

  return {
    heightOverflows,
    mixedUnitBadges,
    concentricRadiusMismatches,
    invertedNestedCardRadii,
    samePyBorderHeightSteps,
  };
}

test('Repo-wide 13px-root concentric UI geometry audit: zero child height overflow, zero squashed mixed-unit badges, zero 2px sibling border steps, and strict concentric nested radii across all TSX components', () => {
  const rootFontSizePx = readRootFontSizePx();
  assert.equal(rootFontSizePx, 13, 'Expected globals.css root font-size to be 13px');

  const roots = [
    path.resolve(process.cwd(), 'apps/web/src'),
    path.resolve(process.cwd(), 'apps/web/app'),
    path.resolve(process.cwd(), 'packages/open-design-kit/src'),
  ];
  const files = roots
    .flatMap((r) => walkTsxFiles(r))
    .filter((f) => !f.endsWith('HiDesignSketchCanvas.tsx'));

  assert.ok(files.length >= 30, `Expected to scan >= 30 TSX files, got ${files.length}`);

  const allHeightOverflows: string[] = [];
  const allMixedUnitBadges: string[] = [];
  const allConcentricMismatches: string[] = [];
  const allInvertedCardRadii: string[] = [];
  const allSamePyBorderSteps: string[] = [];

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    const res = auditSourceGeometry(src, rel, rootFontSizePx);
    allHeightOverflows.push(...res.heightOverflows);
    allMixedUnitBadges.push(...res.mixedUnitBadges);
    allConcentricMismatches.push(...res.concentricRadiusMismatches);
    allInvertedCardRadii.push(...res.invertedNestedCardRadii);
    allSamePyBorderSteps.push(...res.samePyBorderHeightSteps);
  }

  assert.deepEqual(
    allHeightOverflows,
    [],
    `Found child fixed height overflowing parent cavity under 13px root: ${allHeightOverflows.join('; ')}`
  );
  assert.deepEqual(
    allMixedUnitBadges,
    [],
    `Found mixed rem height + px min-width badge that distorts circles under 13px root: ${allMixedUnitBadges.join('; ')}`
  );
  assert.deepEqual(
    allConcentricMismatches,
    [],
    `Found non-concentric nested border-radius in compact padded container: ${allConcentricMismatches.join('; ')}`
  );
  assert.deepEqual(
    allInvertedCardRadii,
    [],
    `Found child card with border-radius exceeding its parent drawer/card: ${allInvertedCardRadii.join('; ')}`
  );
  assert.deepEqual(
    allSamePyBorderSteps,
    [],
    `Found 2px bordered-vs-borderless sibling control height step: ${allSamePyBorderSteps.join('; ')}`
  );
});

test('Flush native <input type="color"> contract: globals.css strips WebKit/Mozilla swatch-wrapper bevel gaps and all studio color inputs use rounded-[4px]', () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), 'apps/web/app/globals.css'), 'utf8');
  assert.match(css, /input\[type="color"\]:not\(\.excalidraw \*\)/);
  assert.match(css, /::-webkit-color-swatch-wrapper\s*\{\s*padding:\s*0;\s*\}/);
  assert.match(css, /::-webkit-color-swatch\s*\{[^}]*border:\s*none;/);
  assert.match(css, /::-moz-color-swatch\s*\{[^}]*border:\s*none;/);

  const webFiles = [
    ...walkTsxFiles(path.resolve(process.cwd(), 'apps/web/src')),
    ...walkTsxFiles(path.resolve(process.cwd(), 'apps/web/app')),
  ];
  let colorInputsChecked = 0;
  for (const file of webFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    for (const node of parseJsxTree(src)) {
      if (node.name === 'input' && /type="color"/.test(node.openTag)) {
        colorInputsChecked += 1;
        assert.match(
          node.openTag,
          /(?:^|[\s"'`])rounded-\[4px\](?=[\s"'`}]|$)/,
          `Expected <input type="color"> at ${rel}:${node.line} to use rounded-[4px] matching globals.css swatch reset`
        );
      }
    }
  }
  assert.ok(colorInputsChecked >= 6, `Expected >= 6 color inputs, got ${colorInputsChecked}`);
});

test('Audit engine negative self-tests catch pre-fix LanguageSwitcher overflow, squashed NotificationBell badge, non-concentric attachment/segmented controls, inverted drawer card radii, and 2px sibling border height steps', () => {
  const brokenSample = `
    export function BrokenControls() {
      return (
        <div>
          <button className="inline-flex h-7 items-center rounded-[6px] border p-0.5">
            <span className="inline-flex h-[22px] min-w-[22px] rounded-[4px] bg-white">中</span>
          </button>
          <span className="flex h-3.5 min-w-[14px] rounded-full bg-[#b84a27]">3</span>
          <div className="inline-flex rounded-[6px] border p-0.5">
            <button className="rounded-[5px] bg-white px-2 py-0.5">Next.js</button>
          </div>
          <div className="inline-flex rounded-[7px] border p-1 pr-2">
            <img src="x" className="h-6 w-6 rounded-[4px]" />
          </div>
          <aside className="rounded-[8px] border bg-white p-2.5">
            <div className="rounded-[11px] border bg-[#fafaf9] p-1.5">Arch</div>
          </aside>
          <div className="flex items-center gap-2">
            <button className="rounded-[7px] border bg-white px-3 py-1.5">取消</button>
            <button className="rounded-[7px] bg-[#181715] px-3 py-1.5 text-white">保存</button>
          </div>
        </div>
      );
    }
  `;
  const res = auditSourceGeometry(brokenSample, 'BrokenControls.tsx', 13);
  assert.equal(res.heightOverflows.length, 1, 'Must catch 22px child inside 22.75px h-7 button');
  assert.equal(res.mixedUnitBadges.length, 1, 'Must catch h-3.5 (11.375px) + min-w-[14px] oval squash');
  assert.equal(
    res.concentricRadiusMismatches.length,
    3,
    'Must catch pre-fix LanguageSwitcher p-0.5, rounded-[5px] inside rounded-[6px] border p-0.5, AND img rounded-[4px] inside rounded-[7px] border p-1'
  );
  assert.equal(
    res.invertedNestedCardRadii.length,
    1,
    'Must catch rounded-[11px] child card inside rounded-[8px] drawer'
  );
  assert.equal(
    res.samePyBorderHeightSteps.length,
    1,
    'Must catch 2px bordered-vs-borderless sibling button height step'
  );
});

test('LanguageSwitcher SSR bilingual parity & Headless Chromium 2x-Retina computed geometry verification', async () => {
  const zhChromeHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(LanguageSwitcher, { variant: 'chrome' })
    )
  );
  const enSurfaceHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(LanguageSwitcher, { variant: 'surface' })
    )
  );
  const customCompactHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'en' },
      React.createElement(LanguageSwitcher, { variant: 'chrome', className: 'h-6' })
    )
  );
  const customTallHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: 'zh' },
      React.createElement(LanguageSwitcher, { variant: 'surface', className: 'h-8' })
    )
  );

  assert.match(zhChromeHtml, /data-active-locale="zh"/);
  assert.match(zhChromeHtml, /aria-label="切换界面语言为英文 \(Switch to English\)"/);
  assert.match(enSurfaceHtml, /data-active-locale="en"/);
  assert.match(enSurfaceHtml, /aria-label="Switch interface language to Chinese \(切换为中文\)"/);
  assert.equal(zhChromeHtml.includes('h-[22px]'), false);

  const browser = findHeadlessBrowserBinary();
  if (!browser) return;

  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hidesign-concentric-cdp-'));

  let stderrLog = '';
  let resolvedPort = 0;
  const chromeProc = spawn(
    browser.executablePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-proxy-server',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      `--user-data-dir=${profileDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  chromeProc.stderr?.on('data', (chunk: Buffer) => {
    stderrLog += chunk.toString('utf8');
    if (!resolvedPort) {
      const m = stderrLog.match(/DevTools listening on ws:\/\/[^:/]+:(\d+)\//);
      if (m) resolvedPort = Number(m[1]);
    }
  });

  try {
    let wsUrl = '';
    const attachDeadline = Date.now() + 20_000;
    while (Date.now() < attachDeadline) {
      if (resolvedPort > 0) {
        try {
          const list = (await fetch(`http://127.0.0.1:${resolvedPort}/json/list`).then((r) =>
            r.json()
          )) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
          const page = list.find((p) => p.type === 'page');
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry until page target is ready
        }
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.ok(wsUrl, `Failed to attach to Headless Chromium CDP (stderr: ${stderrLog.slice(0, 400)})`);

    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });

    let seq = 0;
    const pending = new Map<
      number,
      { resolve: (v: unknown) => void; reject: (e: Error) => void }
    >();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id && pending.has(msg.id)) {
        const h = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) h.reject(new Error(msg.error.message));
        else h.resolve(msg.result);
      }
    });

    const sendCdp = (method: string, params: Record<string, unknown> = {}) => {
      const id = ++seq;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    };

    // Build minimal faithful 13px-root Tailwind utility harness matching globals.css
    const docHtml = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after { box-sizing: border-box; border: 0 solid transparent; margin: 0; padding: 0; }
  html, body { font-size: 13px; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #f4f3ef; }
  button { font-family: inherit; background: transparent; }
  input[type="color"]:not(.excalidraw *) {
    -webkit-appearance: none; appearance: none; padding: 0;
    border: 1px solid rgba(24, 23, 21, 0.14); border-radius: 4px; background: transparent; overflow: hidden;
  }
  input[type="color"]:not(.excalidraw *)::-webkit-color-swatch-wrapper { padding: 0; }
  input[type="color"]:not(.excalidraw *)::-webkit-color-swatch { border: none; border-radius: 3px; }
  .inline-flex { display: inline-flex; }
  .flex { display: flex; }
  .items-center { align-items: center; }
  .justify-center { justify-content: center; }
  .shrink-0 { flex-shrink: 0; }
  .h-6 { height: calc(0.25rem * 6); }
  .h-7 { height: calc(0.25rem * 7); }
  .h-8 { height: calc(0.25rem * 8); }
  .h-4 { height: calc(0.25rem * 4); }
  .w-4 { width: calc(0.25rem * 4); }
  .h-full { height: 100%; }
  .h-\\[14px\\] { height: 14px; }
  .min-w-\\[14px\\] { min-width: 14px; }
  .min-w-\\[20px\\] { min-width: 20px; }
  .min-w-\\[22px\\] { min-width: 22px; }
  .gap-0\\.5 { gap: calc(0.25rem * 0.5); }
  .p-\\[2px\\] { padding: 2px; }
  .px-1 { padding-inline: calc(0.25rem * 1); }
  .px-1\\.5 { padding-inline: calc(0.25rem * 1.5); }
  .px-2\\.5 { padding-inline: calc(0.25rem * 2.5); }
  .border { border-width: 1px; border-color: rgba(0,0,0,0.08); }
  .rounded-\\[6px\\] { border-radius: 6px; }
  .rounded-\\[4px\\] { border-radius: 4px; }
  .rounded-\\[3px\\] { border-radius: 3px; }
  .rounded-full { border-radius: 9999px; }
  .bg-white { background: #ffffff; }
  .bg-\\[\\#f4f3ef\\] { background: #f4f3ef; }
  .bg-\\[\\#b84a27\\] { background: #b84a27; }
  .bg-black\\/\\[0\\.035\\] { background: rgba(0,0,0,0.035); }
  .text-\\[11px\\] { font-size: 11px; }
  .text-\\[9px\\] { font-size: 9px; }
  .leading-none { line-height: 1; }
  .whitespace-nowrap { white-space: nowrap; }
  .font-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body style="padding:24px;display:flex;align-items:center;gap:12px;">
  <button id="sibling-btn" class="inline-flex h-7 items-center rounded-[6px] border bg-white px-2.5 text-[11px]">首页</button>
  <div id="sw-zh">${zhChromeHtml}</div>
  <div id="sw-en">${enSurfaceHtml}</div>
  <div id="sw-compact">${customCompactHtml}</div>
  <div id="sw-tall">${customTallHtml}</div>
  <button id="btn-cancel" class="inline-flex items-center rounded-[6px] border bg-white px-2.5" style="padding-block:calc(0.25rem * 1.5);font-size:12px;">取消</button>
  <button id="btn-save" class="inline-flex items-center rounded-[6px] border px-2.5" style="border-color:transparent;background:#181715;color:#fff;padding-block:calc(0.25rem * 1.5);font-size:12px;">保存</button>
  <span id="badge-1" class="flex h-[14px] min-w-[14px] items-center justify-center rounded-full bg-[#b84a27] px-1 font-mono text-[9px] leading-none">3</span>
  <span id="badge-99" class="flex h-[14px] min-w-[14px] items-center justify-center rounded-full bg-[#b84a27] px-1 font-mono text-[9px] leading-none">99+</span>
  <input id="color-white" type="color" value="#ffffff" class="h-4 w-4 shrink-0 rounded-[4px]" />
</body>
</html>`;

    await sendCdp('Page.enable');
    await sendCdp('Runtime.enable');
    // Verify across 1x, 1.25x, 1.5x, and 2x deviceScaleFactors (fractional Windows DPI + Retina)
    for (const dpr of [1, 1.25, 1.5, 2]) {
      await sendCdp('Emulation.setDeviceMetricsOverride', {
        width: 960,
        height: 640,
        deviceScaleFactor: dpr,
        mobile: false,
      });
      if (dpr === 1) {
        await sendCdp('Page.navigate', {
          url: `data:text/html;charset=utf-8,${encodeURIComponent(docHtml)}`,
        });
      }
      await new Promise((r) => setTimeout(r, 120));

      const evalRes = (await sendCdp('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const measureSwitcher = (rootSel, activeIdx) => {
            const btn = document.querySelector(rootSel + ' button');
            const seg = btn.querySelectorAll('span')[activeIdx];
            const br = btn.getBoundingClientRect();
            const sr = seg.getBoundingClientRect();
            const bcs = getComputedStyle(btn);
            const scs = getComputedStyle(seg);
            return {
              outerH: br.height,
              segH: sr.height,
              topInset: sr.top - br.top,
              bottomInset: br.bottom - sr.bottom,
              leftInset: sr.left - br.left,
              rightInset: br.right - sr.right,
              outerRadius: parseFloat(bcs.borderRadius),
              innerRadius: parseFloat(scs.borderRadius),
              borderW: parseFloat(bcs.borderTopWidth),
              padW: parseFloat(bcs.paddingTop),
            };
          };
          const sibH = document.getElementById('sibling-btn').getBoundingClientRect().height;
          const cancelH = document.getElementById('btn-cancel').getBoundingClientRect().height;
          const saveH = document.getElementById('btn-save').getBoundingClientRect().height;
          const b1 = document.getElementById('badge-1').getBoundingClientRect();
          const b99 = document.getElementById('badge-99').getBoundingClientRect();
          const colEl = document.getElementById('color-white');
          const colR = colEl.getBoundingClientRect();
          const colCs = getComputedStyle(colEl);
          return {
            sibH,
            cancelH,
            saveH,
            zh: measureSwitcher('#sw-zh', 0),
            en: measureSwitcher('#sw-en', 1),
            compact: measureSwitcher('#sw-compact', 1),
            tall: measureSwitcher('#sw-tall', 0),
            b1: { w: b1.width, h: b1.height },
            b99: { w: b99.width, h: b99.height },
            color: {
              w: colR.width,
              h: colR.height,
              padTop: parseFloat(colCs.paddingTop),
              borderTop: parseFloat(colCs.borderTopWidth),
              radius: parseFloat(colCs.borderRadius),
              overflow: colCs.overflow,
            },
          };
        })()`,
      })) as { result?: { value?: Record<string, any> } };

      const m = evalRes.result?.value;
      assert.ok(m, `Expected browser geometry payload at ${dpr}x DPR`);

      // At fractional DPRs (1.25x, 1.5x), CSS border/padding snap to 1/dpr CSS px increments;
      // top, bottom, and active outer side insets must remain symmetric within <= (1 / dpr) + 0.05 CSS px.
      const stepTol = 1 / dpr + 0.05;
      assert.ok(Math.abs(m.zh.outerH - m.sibH) <= 0.05, `DPR=${dpr}: outerH=${m.zh.outerH} vs sibH=${m.sibH}`);
      assert.ok(Math.abs(m.zh.topInset - m.zh.bottomInset) <= stepTol, `DPR=${dpr}: zh top=${m.zh.topInset} vs bot=${m.zh.bottomInset}`);
      assert.ok(Math.abs(m.zh.leftInset - m.zh.topInset) <= stepTol, `DPR=${dpr}: zh left=${m.zh.leftInset} vs top=${m.zh.topInset}`);
      assert.ok(m.zh.topInset >= 2.2, `DPR=${dpr}: expected >=2.2px top inset (no border overlap), got ${m.zh.topInset}`);

      assert.ok(Math.abs(m.en.topInset - m.en.bottomInset) <= stepTol, `DPR=${dpr}: en top=${m.en.topInset} vs bot=${m.en.bottomInset}`);
      assert.ok(Math.abs(m.en.rightInset - m.en.topInset) <= stepTol, `DPR=${dpr}: en right=${m.en.rightInset} vs top=${m.en.topInset}`);

      // Custom h-6 (19.5px) and h-8 (26px) overrides stretch inner segment via h-full cleanly
      assert.ok(Math.abs(m.compact.topInset - m.compact.bottomInset) <= stepTol, `DPR=${dpr}: h-6 top=${m.compact.topInset} vs bot=${m.compact.bottomInset}`);
      assert.ok(m.compact.topInset >= 2.2, `DPR=${dpr}: h-6 topInset=${m.compact.topInset}`);
      assert.ok(Math.abs(m.tall.topInset - m.tall.bottomInset) <= stepTol, `DPR=${dpr}: h-8 top=${m.tall.topInset} vs bot=${m.tall.bottomInset}`);

      // Paired bordered + border-transparent py-1.5 buttons have 0px height step at every DPR
      assert.ok(Math.abs(m.cancelH - m.saveH) <= 0.05, `DPR=${dpr}: cancelH=${m.cancelH} vs saveH=${m.saveH}`);

      if (dpr === 2) {
        assert.equal(m.zh.outerH, 22.75);
        assert.equal(m.zh.topInset, 3);
        assert.equal(m.zh.bottomInset, 3);
        assert.equal(m.zh.leftInset, 3);
        assert.equal(m.zh.innerRadius, m.zh.outerRadius - m.zh.borderW - m.zh.padW);
        assert.equal(m.compact.outerH, 19.5);
        assert.equal(m.tall.outerH, 26);
        assert.equal(m.tall.segH, 20);
        assert.equal(m.b1.w, 14);
        assert.equal(m.b1.h, 14);
        assert.equal(m.b99.h, 14);
        assert.ok(m.b99.w > 18);
        assert.equal(m.color.w, 13);
        assert.equal(m.color.h, 13);
        assert.equal(m.color.padTop, 0);
        assert.equal(m.color.borderTop, 1);
        assert.equal(m.color.radius, 4);
        assert.ok(
          m.color.overflow === 'hidden' || m.color.overflow === 'clip',
          `Expected color input overflow to clip swatch corners, got ${m.color.overflow}`
        );
      }
    }

    ws.close();
  } finally {
    chromeProc.kill('SIGKILL');
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('ManualEditPanel Quick Actions row buttons share equal h-7 height and shrink-0 flex-basis without min-w-0 label crushing', () => {
  const src = fs.readFileSync(
    path.resolve(process.cwd(), 'apps/web/src/components/od/ManualEditPanel.tsx'),
    'utf8'
  );
  const quickActionsMatch = src.match(/\{\/\*\s*Quick Actions\s*\*\/\}[\s\S]*?(?=\{\/\*\s*Flex\/Grid Flow Sibling Reorder)/);
  assert.ok(quickActionsMatch, 'Expected to locate Quick Actions section in ManualEditPanel.tsx');
  const quickButtons = parseJsxTree(quickActionsMatch[0]).filter((n) => n.name === 'button');
  assert.equal(
    quickButtons.length,
    5,
    `Expected 5 buttons in ManualEditPanel Quick Actions (Quote, Duplicate, SVG, Save to Resources, Delete), got ${quickButtons.length}`
  );
  for (const btn of quickButtons) {
    assert.match(
      btn.openTag,
      /\bh-7\b/,
      `Quick Actions button at line ${btn.line} must carry fixed h-7 height parity: ${btn.openTag}`
    );
    assert.match(
      btn.openTag,
      /\bshrink-0\b/,
      `Quick Actions button at line ${btn.line} must carry shrink-0 so flex-wrap wraps cleanly instead of crushing labels: ${btn.openTag}`
    );
    assert.doesNotMatch(
      btn.openTag,
      /\bmin-w-0\b/,
      `Quick Actions button at line ${btn.line} must not use min-w-0 which crushes "引用到对话" / "Quote in Chat" inside the 300px panel: ${btn.openTag}`
    );
  }
});
