import type { ManualEditStyles, ManualEditTarget } from './types';

function escapeXml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parsePx(raw: string | undefined, fallback = 0): number {
  if (!raw) return fallback;
  const m = String(raw).trim().match(/^(-?\d+(?:\.\d+)?)/);
  if (!m) return fallback;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : fallback;
}

function isVisibleColor(raw: string | undefined): boolean {
  if (!raw) return false;
  const t = raw.trim().toLowerCase();
  if (!t || t === 'transparent' || t === 'none') return false;
  if (/^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/.test(t)) return false;
  if (/^#[0-9a-f]{8}$/i.test(t) && t.slice(7, 9) === '00') return false;
  return true;
}

function normalizeSvgPaint(raw: string | undefined, fallback: string): string {
  if (!isVisibleColor(raw)) return fallback;
  const trimmed = raw!.trim();
  // Strip unresolved CSS var() wrappers down to fallback or sensible ink if pasted standalone into Figma
  const varFallbackMatch = /^var\(\s*--[a-zA-Z0-9_-]+\s*,\s*([^)]+)\)$/.exec(trimmed);
  if (varFallbackMatch) {
    return varFallbackMatch[1].trim();
  }
  if (/^var\(/i.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function wrapTextLines(text: string, maxCharsPerLine: number): string[] {
  const clean = (text || '').replace(/\r\n?/g, '\n').trim();
  if (!clean) return [];
  const cap = Math.max(8, maxCharsPerLine);
  const out: string[] = [];
  for (const para of clean.split('\n')) {
    const words = para.trim();
    if (!words) continue;
    if (words.length <= cap) {
      out.push(words);
      continue;
    }
    let cur = '';
    for (const ch of words) {
      const weight = ch.charCodeAt(0) > 0x7f ? 1.8 : 1;
      const curWeight = Array.from(cur).reduce(
        (acc, c) => acc + (c.charCodeAt(0) > 0x7f ? 1.8 : 1),
        0
      );
      if (curWeight + weight > cap && cur.length > 0) {
        const lastSpace = cur.lastIndexOf(' ');
        if (lastSpace > Math.floor(cur.length * 0.4)) {
          out.push(cur.slice(0, lastSpace).trim());
          cur = `${cur.slice(lastSpace + 1)}${ch}`.trimStart();
        } else {
          out.push(cur.trim());
          cur = ch.trimStart();
        }
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    if (out.length >= 12) break;
  }
  return out.slice(0, 12);
}

function sanitizeSvgMarkupFragment(raw: string): string {
  return String(raw ?? '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<\/?script\b[^>]*\/?>/gi, '')
    .replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi, '')
    .replace(
      /\s+(?:xlink:)?href\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|\s*javascript:[^\s/>]+)/gi,
      ''
    );
}

/**
 * Converts a `ManualEditTarget` (plus optional pending inline style edits) into a self-contained,
 * inline-styled `<svg>` vector snippet ready to paste directly (`⌘V` / `Ctrl+V`) into Figma as
 * editable vector frames, rectangles, embedded SVG icons, images, and text layers.
 */
export function buildFigmaPasteableSvgFromTarget(
  target: ManualEditTarget,
  overrideStyles?: Partial<ManualEditStyles>
): string {
  const cs = target.computedSummary;
  const merged = {
    ...target.styles,
    ...(overrideStyles || {}),
  };

  const width = Math.max(24, Math.round(target.rect?.width || parsePx(merged.width, 240)));
  const height = Math.max(24, Math.round(target.rect?.height || parsePx(merged.height, 64)));

  const rawBg = merged.backgroundColor || cs?.backgroundColor || '';
  const rawBgImage = (merged as Record<string, string | undefined>).backgroundImage || '';
  const gradStops = (() => {
    const gm = /linear-gradient\(([^)]+)\)/i.exec(rawBgImage);
    if (!gm) return null;
    const colors = gm[1].match(/#[0-9a-f]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\)/gi);
    return colors && colors.length >= 2 ? colors.slice(0, 4) : null;
  })();
  const hasBg = Boolean(gradStops) || isVisibleColor(rawBg);
  const gradId = `hd-grad-${escapeXml(target.id.replace(/[^a-zA-Z0-9_-]/g, '')) || 'bg'}`;
  const bgPaint = gradStops ? `url(#${gradId})` : normalizeSvgPaint(rawBg, '#ffffff');

  const rawBorderColor = merged.borderColor || cs?.borderColor || '';
  const borderWidth = Math.max(
    parsePx(merged.borderTopWidth, 0),
    parsePx(merged.borderRightWidth, 0),
    parsePx(merged.borderBottomWidth, 0),
    parsePx(merged.borderLeftWidth, 0),
    isVisibleColor(rawBorderColor) && merged.borderStyle !== 'none' ? 1 : 0
  );
  const hasBorder = borderWidth > 0 && isVisibleColor(rawBorderColor);
  const borderPaint = normalizeSvgPaint(rawBorderColor, '#d4d3ce');

  const radius = Math.max(
    0,
    Math.min(
      Math.min(width, height) / 2,
      parsePx(merged.borderRadius || cs?.borderRadius, 0)
    )
  );
  const opacityNum = (() => {
    const rawOp = merged.opacity;
    if (!rawOp) return 1;
    const n = Number(rawOp);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
  })();

  const textColor = normalizeSvgPaint(merged.color || cs?.color, '#181715');
  const fontSize = Math.max(9, Math.min(96, parsePx(merged.fontSize || cs?.fontSize, 14)));
  const fontWeight = (merged.fontWeight || cs?.fontWeight || '400').trim() || '400';
  const rawFontFamily = (merged.fontFamily || cs?.fontFamily || 'Inter, -apple-system, sans-serif')
    .replace(/"/g, "'")
    .trim();
  const fontFamily = /^var\(/i.test(rawFontFamily)
    ? 'Inter, -apple-system, sans-serif'
    : rawFontFamily;

  const padLeft = Math.max(8, parsePx(merged.paddingLeft || merged.padding || cs?.padding, 12));
  const padTop = Math.max(6, parsePx(merged.paddingTop || merged.padding || cs?.padding, 10));
  const textAlign = (merged.textAlign || 'left').toLowerCase();

  // If the selected target itself is an inline `<svg>`, normalize and emit it directly with inline paint
  if (target.tagName.toLowerCase() === 'svg' && /<svg\b/i.test(target.outerHtml || '')) {
    let rawSvg = sanitizeSvgMarkupFragment(target.outerHtml.trim()).replace(
      /\sdata-od-(?:id|edit-selected|edit-touch-draggable|runtime-id|source-path|label|edit)\s*=\s*(?:"[^"]*"|'[^']*')/gi,
      ''
    );
    const rootTagMatch = /^<svg\b[^>]*>/i.exec(rawSvg);
    const rootOpenTag = rootTagMatch ? rootTagMatch[0] : '';
    if (!/\bxmlns\s*=/i.test(rootOpenTag)) {
      rawSvg = rawSvg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    }
    const hasRootWidth = /\bwidth\s*=/i.test(rootOpenTag);
    const hasRootHeight = /\bheight\s*=/i.test(rootOpenTag);
    if (!hasRootWidth && !hasRootHeight) {
      rawSvg = rawSvg.replace(/^<svg\b/i, `<svg width="${width}" height="${height}"`);
    } else if (!hasRootWidth) {
      rawSvg = rawSvg.replace(/^<svg\b/i, `<svg width="${width}"`);
    } else if (!hasRootHeight) {
      rawSvg = rawSvg.replace(/^<svg\b/i, `<svg height="${height}"`);
    }
    return rawSvg.replace(/currentColor/g, textColor);
  }

  const layers: string[] = [];
  const frameId = escapeXml((target.label || target.tagName || 'Layer').slice(0, 64));

  if (gradStops) {
    const stopsXml = gradStops
      .map((c, idx) => {
        const pct = Math.round((idx / Math.max(1, gradStops.length - 1)) * 100);
        return `<stop offset="${pct}%" stop-color="${escapeXml(c)}" />`;
      })
      .join('');
    layers.push(
      `    <defs><linearGradient id="${gradId}" x1="0%" y1="0%" x2="100%" y2="100%">${stopsXml}</linearGradient></defs>`
    );
  }

  // 1. Background & border rectangle
  if (hasBg || hasBorder) {
    const inset = hasBorder ? borderWidth / 2 : 0;
    const rectW = Math.max(1, width - inset * 2);
    const rectH = Math.max(1, height - inset * 2);
    layers.push(
      `    <rect x="${inset}" y="${inset}" width="${rectW}" height="${rectH}" rx="${radius}" ry="${radius}" fill="${
        hasBg ? escapeXml(bgPaint) : 'none'
      }"${
        hasBorder
          ? ` stroke="${escapeXml(borderPaint)}" stroke-width="${borderWidth}"`
          : ''
      } />`
    );
  }

  // 2. Image content (`<img>`)
  const imgSrc = target.fields?.src;
  const safeImgSrc = imgSrc && !/^\s*javascript:/i.test(imgSrc) ? imgSrc : '';
  if ((target.kind === 'image' || target.tagName.toLowerCase() === 'img') && safeImgSrc) {
    const clipId = `figma-clip-${escapeXml(target.id.replace(/[^a-zA-Z0-9_-]/g, '')) || 'img'}`;
    if (radius > 0) {
      layers.unshift(
        `    <defs><clipPath id="${clipId}"><rect x="0" y="0" width="${width}" height="${height}" rx="${radius}" ry="${radius}" /></clipPath></defs>`
      );
    }
    layers.push(
      `    <image href="${escapeXml(safeImgSrc)}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="xMidYMid slice"${
        radius > 0 ? ` clip-path="url(#${clipId})"` : ''
      } />`
    );
  }

  // 3. Embedded child `<svg>` icon if present inside outerHtml (e.g., icon button / badge)
  let iconOffsetLeft = 0;
  const embeddedSvgMatch =
    target.tagName.toLowerCase() !== 'svg'
      ? /<svg\b([^>]*)>([\s\S]*?)<\/svg>/i.exec(target.outerHtml || '')
      : null;
  if (embeddedSvgMatch) {
    const svgAttrs = embeddedSvgMatch[1] || '';
    const vbMatch = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(svgAttrs);
    const viewBox = vbMatch?.[1] || vbMatch?.[2] || '0 0 24 24';
    const iconSize = Math.round(Math.min(20, Math.max(14, fontSize * 1.15)));
    const iconY = Math.max(4, Math.round((height - iconSize) / 2));
    const innerPaths = sanitizeSvgMarkupFragment(embeddedSvgMatch[2]).replace(
      /currentColor/g,
      textColor
    );
    layers.push(
      `    <svg x="${padLeft}" y="${iconY}" width="${iconSize}" height="${iconSize}" viewBox="${escapeXml(
        viewBox
      )}" fill="none" stroke="${escapeXml(textColor)}">${innerPaths}</svg>`
    );
    iconOffsetLeft = iconSize + 8;
  }

  // 4. Text layer(s)
  const displayStr =
    target.fields?.text?.trim() ||
    target.text?.trim() ||
    target.fields?.placeholder?.trim() ||
    '';
  if (displayStr) {
    const availW = Math.max(40, width - padLeft * 2 - iconOffsetLeft);
    const approxChars = Math.max(8, Math.floor(availW / Math.max(6, fontSize * 0.58)));
    const lines = wrapTextLines(displayStr, approxChars);
    const lineHeightPx = Math.round(fontSize * 1.42);
    const totalTextH = lines.length * lineHeightPx;
    const startY =
      lines.length === 1
        ? Math.round(height / 2 + fontSize * 0.35)
        : Math.max(padTop + fontSize, Math.round((height - totalTextH) / 2 + fontSize * 0.85));
    const anchor =
      textAlign === 'center' ? 'middle' : textAlign === 'right' ? 'end' : 'start';
    const textX =
      textAlign === 'center'
        ? Math.round(width / 2 + iconOffsetLeft / 2)
        : textAlign === 'right'
          ? Math.max(padLeft, width - padLeft)
          : padLeft + iconOffsetLeft;

    lines.forEach((line, idx) => {
      const y = startY + idx * lineHeightPx;
      if (y <= height + fontSize) {
        layers.push(
          `    <text x="${textX}" y="${y}" fill="${escapeXml(
            textColor
          )}" font-family="${escapeXml(
            fontFamily
          )}" font-size="${fontSize}" font-weight="${escapeXml(
            fontWeight
          )}" text-anchor="${anchor}">${escapeXml(line)}</text>`
        );
      }
    });
  }

  // Ensure non-empty fallback frame if an empty transparent container was copied
  if (layers.length === 0) {
    layers.push(
      `    <rect x="0.5" y="0.5" width="${Math.max(1, width - 1)}" height="${Math.max(
        1,
        height - 1
      )}" rx="${radius}" ry="${radius}" fill="none" stroke="#d4d3ce" stroke-dasharray="4 3" />`
    );
  }

  const groupOpacity = opacityNum < 1 ? ` opacity="${opacityNum}"` : '';

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" fill="none">`,
    `  <g id="${frameId}"${groupOpacity}>`,
    ...layers,
    `  </g>`,
    `</svg>`,
  ].join('\n');
}
