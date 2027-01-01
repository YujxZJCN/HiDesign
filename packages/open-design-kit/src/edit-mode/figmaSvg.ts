import type { ManualEditStyles, ManualEditTarget } from './types';

function escapeXml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function resolveCssVarValue(
  raw: string | undefined,
  tokenValues?: Record<string, string>
): string {
  if (!raw) return '';
  let cur = String(raw).trim();
  if (!cur || !/\bvar\(/i.test(cur)) return cur;
  for (let depth = 0; depth < 6; depth += 1) {
    let changed = false;
    cur = cur.replace(
      /var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^()]+(?:\([^()]*\)[^()]*)*))?\)/gi,
      (full, varName: string, inlineFallback?: string) => {
        const bare = varName.replace(/^--/, '');
        const mapped = tokenValues?.[varName] ?? tokenValues?.[bare];
        if (mapped && mapped.trim()) {
          changed = true;
          return mapped.trim();
        }
        if (inlineFallback && inlineFallback.trim()) {
          changed = true;
          return inlineFallback.trim();
        }
        return full;
      }
    );
    if (!changed || !/\bvar\(/i.test(cur)) break;
  }
  return cur.trim();
}

function resolveEffectiveCssProp(
  primaryRaw: string | undefined,
  computedRaw: string | undefined,
  tokenValues?: Record<string, string>
): string {
  const resolvedPrimary = resolveCssVarValue(primaryRaw, tokenValues);
  if (resolvedPrimary && !/\bvar\(/i.test(resolvedPrimary)) {
    return resolvedPrimary;
  }
  const resolvedComputed = resolveCssVarValue(computedRaw, tokenValues);
  if (resolvedComputed && !/\bvar\(/i.test(resolvedComputed)) {
    return resolvedComputed;
  }
  return resolvedPrimary || resolvedComputed || '';
}

function parsePx(raw: string | undefined, fallback = 0): number {
  if (!raw) return fallback;
  const m = String(raw).trim().match(/^(-?\d+(?:\.\d+)?)\s*(px|rem|em)?/i);
  if (!m) return fallback;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return fallback;
  const unit = (m[2] || 'px').toLowerCase();
  return unit === 'rem' || unit === 'em' ? n * 16 : n;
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

function isDangerousSvgUri(rawVal: string | undefined): boolean {
  if (!rawVal) return false;
  const decoded = rawVal
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) =>
      String.fromCodePoint(Math.min(0x10ffff, parseInt(hex, 16) || 0))
    )
    .replace(/&#([0-9]+);?/g, (_m, dec: string) =>
      String.fromCodePoint(Math.min(0x10ffff, parseInt(dec, 10) || 0))
    )
    .replace(/&colon;/gi, ':')
    .replace(/&tab;|&newline;/gi, '')
    .replace(/[\0-\x20]+/g, '')
    .toLowerCase();
  return (
    decoded.startsWith('javascript:') ||
    decoded.startsWith('vbscript:') ||
    decoded.startsWith('data:text/html')
  );
}

const SVG_URI_ATTRS = new Set([
  'href',
  'xlink:href',
  'src',
  'action',
  'formaction',
  'to',
  'from',
  'values',
]);

function sanitizeSvgMarkupFragment(raw: string): string {
  const src = String(raw ?? '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<\/?script\b[^>]*\/?>/gi, '')
    .replace(/<iframe\b[\s\S]*?<\/iframe\s*>/gi, '')
    .replace(/<\/?iframe\b[^>]*\/?>/gi, '');

  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      out += src.slice(i);
      break;
    }
    out += src.slice(i, lt);
    if (src.startsWith('<!--', lt)) {
      const endC = src.indexOf('-->', lt + 4);
      if (endC < 0) break;
      out += src.slice(lt, endC + 3);
      i = endC + 3;
      continue;
    }
    const afterLt = src[lt + 1] || '';
    if (afterLt === '/' || afterLt === '!' || afterLt === '?') {
      const gt = src.indexOf('>', lt + 2);
      if (gt < 0) break;
      out += src.slice(lt, gt + 1);
      i = gt + 1;
      continue;
    }
    const nameMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(src.slice(lt));
    if (!nameMatch) {
      out += '<';
      i = lt + 1;
      continue;
    }
    const tagName = nameMatch[1]!;
    let p = lt + nameMatch[0].length;
    const keptAttrs: string[] = [];
    let selfClose = false;
    while (p < n) {
      while (p < n && /\s/.test(src[p]!)) p += 1;
      if (p >= n) break;
      if (src[p] === '>') {
        p += 1;
        break;
      }
      if (src[p] === '/') {
        let look = p + 1;
        while (look < n && /\s/.test(src[look]!)) look += 1;
        if (src[look] === '>') {
          selfClose = true;
          p = look + 1;
          break;
        }
      }
      const attrStart = p;
      while (p < n && !/[\s=/>"']/.test(src[p]!)) p += 1;
      if (p === attrStart) {
        p += 1;
        continue;
      }
      const attrName = src.slice(attrStart, p);
      const lowerAttr = attrName.toLowerCase();
      let wsAfterName = p;
      while (wsAfterName < n && /\s/.test(src[wsAfterName]!)) wsAfterName += 1;
      let attrVal = '';
      let rawAttrText = attrName;
      if (src[wsAfterName] === '=') {
        p = wsAfterName + 1;
        while (p < n && /\s/.test(src[p]!)) p += 1;
        const q = src[p];
        if (q === '"' || q === "'") {
          const closeQ = src.indexOf(q, p + 1);
          if (closeQ < 0) {
            attrVal = src.slice(p + 1);
            p = n;
          } else {
            attrVal = src.slice(p + 1, closeQ);
            p = closeQ + 1;
          }
          rawAttrText = `${attrName}=${q}${attrVal}${q}`;
        } else {
          const valStart = p;
          while (p < n && !/\s|>/.test(src[p]!)) {
            if (src[p] === '/') {
              let look = p + 1;
              while (look < n && /\s/.test(src[look]!)) look += 1;
              if (src[look] === '>') break;
            }
            p += 1;
          }
          attrVal = src.slice(valStart, p);
          rawAttrText = `${attrName}="${escapeXml(attrVal)}"`;
        }
      }
      if (/^on[a-z0-9_-]/i.test(lowerAttr)) continue;
      if (SVG_URI_ATTRS.has(lowerAttr) && isDangerousSvgUri(attrVal)) continue;
      keptAttrs.push(rawAttrText);
    }
    const attrBlock = keptAttrs.length > 0 ? ` ${keptAttrs.join(' ')}` : '';
    out += `<${tagName}${attrBlock}${selfClose ? ' />' : '>'}`;
    i = p;
  }
  return out;
}

function tryDecodeSvgFromImgSource(
  rawSrc: string,
  resourceVectorLookup?: Readonly<Record<string, string>>
): string | null {
  const trimmed = (rawSrc || '').trim();
  if (!trimmed) return null;

  if (resourceVectorLookup && resourceVectorLookup[trimmed]) {
    const candidate = resourceVectorLookup[trimmed]!.trim();
    if (/<svg\b/i.test(candidate)) return candidate;
  }

  const dataSvgMatch = /^data:image\/svg\+xml(?:;charset=[^;,]+)?(;base64)?,([\s\S]+)$/i.exec(
    trimmed
  );
  if (!dataSvgMatch) return null;
  const isBase64 = Boolean(dataSvgMatch[1]);
  const payload = dataSvgMatch[2] || '';
  try {
    if (isBase64) {
      if (typeof Buffer !== 'undefined') {
        const txt = Buffer.from(payload.replace(/\s+/g, ''), 'base64').toString('utf8');
        return /<svg\b/i.test(txt) ? txt : null;
      }
      if (typeof atob === 'function') {
        const bin = atob(payload.replace(/\s+/g, ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const txt = new TextDecoder().decode(bytes);
        return /<svg\b/i.test(txt) ? txt : null;
      }
    } else {
      const txt = decodeURIComponent(payload);
      return /<svg\b/i.test(txt) ? txt : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Converts a `ManualEditTarget` (plus optional pending inline style edits) into a self-contained,
 * inline-styled `<svg>` vector snippet ready to paste directly (`⌘V` / `Ctrl+V`) into Figma as
 * editable vector frames, rectangles, embedded SVG icons, images, and text layers.
 *
 * When `target` is an `<img>` referencing `res://vector/*`, `res://icon/*` (resolved via
 * `resourceVectorLookup`), or an inline `data:image/svg+xml` URI, automatically strips the `<img>`
 * bitmap shell and expands it into true editable `<svg>` vector paths for Figma.
 */
export function buildFigmaPasteableSvgFromTarget(
  target: ManualEditTarget,
  overrideStyles?: Partial<ManualEditStyles>,
  tokenValues?: Record<string, string>,
  resourceVectorLookup?: Readonly<Record<string, string>>
): string {
  const cs = target.computedSummary;
  const merged = {
    ...target.styles,
    ...(overrideStyles || {}),
  };

  const width = Math.max(
    24,
    Math.round(target.rect?.width || parsePx(resolveCssVarValue(merged.width, tokenValues), 240))
  );
  const height = Math.max(
    24,
    Math.round(target.rect?.height || parsePx(resolveCssVarValue(merged.height, tokenValues), 64))
  );

  const rawBg = resolveEffectiveCssProp(merged.backgroundColor, cs?.backgroundColor, tokenValues);
  const rawBgImage = resolveCssVarValue(
    (merged as Record<string, string | undefined>).backgroundImage || '',
    tokenValues
  );
  const gradStops = (() => {
    const gm = /linear-gradient\(([^)]+)\)/i.exec(rawBgImage);
    if (!gm) return null;
    const colors = gm[1].match(/#[0-9a-f]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\)/gi);
    return colors && colors.length >= 2 ? colors.slice(0, 4) : null;
  })();
  const hasBg = Boolean(gradStops) || (isVisibleColor(rawBg) && !/^var\(/i.test(rawBg));
  const gradId = `hd-grad-${escapeXml(target.id.replace(/[^a-zA-Z0-9_-]/g, '')) || 'bg'}`;
  const bgPaint = gradStops ? `url(#${gradId})` : normalizeSvgPaint(rawBg, '#ffffff');

  const rawBorderColor = resolveEffectiveCssProp(merged.borderColor, cs?.borderColor, tokenValues);
  const borderWidth = Math.max(
    parsePx(resolveCssVarValue(merged.borderTopWidth, tokenValues), 0),
    parsePx(resolveCssVarValue(merged.borderRightWidth, tokenValues), 0),
    parsePx(resolveCssVarValue(merged.borderBottomWidth, tokenValues), 0),
    parsePx(resolveCssVarValue(merged.borderLeftWidth, tokenValues), 0),
    isVisibleColor(rawBorderColor) && !/^var\(/i.test(rawBorderColor) && merged.borderStyle !== 'none'
      ? 1
      : 0
  );
  const hasBorder =
    borderWidth > 0 && isVisibleColor(rawBorderColor) && !/^var\(/i.test(rawBorderColor);
  const borderPaint = normalizeSvgPaint(rawBorderColor, '#d4d3ce');

  const radius = Math.max(
    0,
    Math.min(
      Math.min(width, height) / 2,
      parsePx(resolveEffectiveCssProp(merged.borderRadius, cs?.borderRadius, tokenValues), 0)
    )
  );
  const opacityNum = (() => {
    const rawOp = resolveCssVarValue(merged.opacity, tokenValues);
    if (!rawOp) return 1;
    const n = Number(rawOp);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
  })();

  const textColor = normalizeSvgPaint(
    resolveEffectiveCssProp(merged.color, cs?.color, tokenValues),
    '#181715'
  );
  const fontSize = Math.max(
    9,
    Math.min(96, parsePx(resolveEffectiveCssProp(merged.fontSize, cs?.fontSize, tokenValues), 14))
  );
  const fontWeight =
    resolveEffectiveCssProp(merged.fontWeight, cs?.fontWeight, tokenValues) || '400';
  const rawFontFamily = (
    resolveEffectiveCssProp(merged.fontFamily, cs?.fontFamily, tokenValues) ||
    'Inter, -apple-system, sans-serif'
  )
    .replace(/"/g, "'")
    .trim();
  const fontFamily = /^var\(/i.test(rawFontFamily)
    ? 'Inter, -apple-system, sans-serif'
    : rawFontFamily;

  const padLeft = Math.max(
    8,
    parsePx(
      resolveEffectiveCssProp(merged.paddingLeft || merged.padding, cs?.padding, tokenValues),
      12
    )
  );
  const padTop = Math.max(
    6,
    parsePx(
      resolveEffectiveCssProp(merged.paddingTop || merged.padding, cs?.padding, tokenValues),
      10
    )
  );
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

  // 2. Image content (`<img>`) — expand `res://vector/*`, `res://icon/*`, or `data:image/svg+xml` into true editable `<svg>` vector paths,
  // and resolve raster `res://image/*` / `blob:` sources to self-contained `data:image/...` URIs for Figma!
  const rootOpenTagMatch = /^<img\b[^>]*>/i.exec((target.outerHtml || '').trim());
  const rootImgAttrs = rootOpenTagMatch ? rootOpenTagMatch[0] : target.outerHtml || '';
  const outerSrcMatch = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(rootImgAttrs);
  const liveOuterSrc = (outerSrcMatch?.[1] ?? outerSrcMatch?.[2] ?? '').trim();
  const hdResMatch = /\bdata-hd-res\s*=\s*(?:"(res:\/\/[^"]+)"|'(res:\/\/[^']+)')/i.exec(
    rootImgAttrs
  );
  const hdResUri = (
    hdResMatch?.[1] ||
    hdResMatch?.[2] ||
    (/^res:\/\//i.test(target.fields?.src || '') ? target.fields!.src!.trim() : '')
  ).trim();
  const placeholderGif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const rawFieldSrc = (target.fields?.src || '').trim();
  const hasCustomFieldOverride =
    Boolean(rawFieldSrc) && rawFieldSrc !== hdResUri && !/^blob:/i.test(rawFieldSrc);

  if (target.kind === 'image' || target.tagName.toLowerCase() === 'img') {
    // Prefer explicit user field override first, then live active `data:image/svg+xml` on `<img>` (preserves dark-polarity paired vector variant!), then `res://` lookup
    const vectorSvg =
      (hasCustomFieldOverride && !isDangerousSvgUri(rawFieldSrc)
        ? tryDecodeSvgFromImgSource(rawFieldSrc, resourceVectorLookup)
        : null) ||
      (liveOuterSrc && !isDangerousSvgUri(liveOuterSrc)
        ? tryDecodeSvgFromImgSource(liveOuterSrc)
        : null) ||
      (hdResUri && !isDangerousSvgUri(hdResUri)
        ? tryDecodeSvgFromImgSource(hdResUri, resourceVectorLookup)
        : null) ||
      (rawFieldSrc && !isDangerousSvgUri(rawFieldSrc)
        ? tryDecodeSvgFromImgSource(rawFieldSrc, resourceVectorLookup)
        : null);

    if (vectorSvg) {
      const openM = /<svg\b([^>]*)>([\s\S]*?)<\/svg\s*>/i.exec(vectorSvg);
      if (openM) {
        const vbM = /\bviewBox\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(openM[1] || '');
        const vb = vbM?.[1] || vbM?.[2] || `0 0 ${width} ${height}`;
        const innerVectorPaths = sanitizeSvgMarkupFragment(openM[2] || '').replace(
          /currentColor/g,
          textColor
        );
        if (!hasBg && !hasBorder) {
          return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${escapeXml(
            vb
          )}" fill="none">${innerVectorPaths}</svg>`;
        }
        layers.push(
          `    <svg x="0" y="0" width="${width}" height="${height}" viewBox="${escapeXml(
            vb
          )}" fill="none">${innerVectorPaths}</svg>`
        );
      }
    } else {
      const mappedRasterDataUri =
        (hdResUri && resourceVectorLookup?.[hdResUri]?.startsWith('data:image/')
          ? resourceVectorLookup[hdResUri]
          : undefined) ||
        (rawFieldSrc && resourceVectorLookup?.[rawFieldSrc]?.startsWith('data:image/')
          ? resourceVectorLookup[rawFieldSrc]
          : undefined);
      const candidateRasterSrc =
        (hasCustomFieldOverride && !/^res:\/\//i.test(rawFieldSrc) ? rawFieldSrc : '') ||
        mappedRasterDataUri ||
        (liveOuterSrc &&
        liveOuterSrc !== placeholderGif &&
        !/^(?:blob:|res:\/\/)/i.test(liveOuterSrc)
          ? liveOuterSrc
          : '') ||
        (rawFieldSrc && !/^(?:blob:|res:\/\/)/i.test(rawFieldSrc) ? rawFieldSrc : '') ||
        hdResUri ||
        rawFieldSrc;
      const safeImgSrc =
        candidateRasterSrc && !isDangerousSvgUri(candidateRasterSrc) ? candidateRasterSrc : '';
      if (safeImgSrc) {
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
    }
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
