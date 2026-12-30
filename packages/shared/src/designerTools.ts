import type {
  DesignTweaks,
  ProductGraph,
  ProjectRecord,
  UiLocale,
  WorkspaceBrandAssetRecord,
} from './indexBrowser';
import {
  normalizeProjectScreens,
  resolveEntryScreenFilePath,
  scanPrototypeScreenLinks,
} from './prototypeScreens';
import { resolveWireframeConfig, type WireframeLayoutConfig } from './wireframeConfig';

// ============================================================================
// 1. W3C DTCG 2025.10 Design Tokens Exporter & Semantic Token Swatch Extractor
// ============================================================================

export type DtcgTokenType =
  | 'color'
  | 'dimension'
  | 'fontFamily'
  | 'fontWeight'
  | 'duration'
  | 'shadow'
  | 'number'
  | 'string';

export interface DtcgTokenNode {
  $value: string | number | string[];
  $type: DtcgTokenType;
  $description?: string;
  $extensions?: {
    'com.hidesign': {
      cssVariable: string;
      modes?: {
        dark?: string | number | string[];
      };
    };
  };
}

export interface SemanticCssColorToken {
  cssVar: string; // e.g. "--accent"
  varExpr: string; // e.g. "var(--accent)"
  rawValue: string;
  resolvedHex: string; // 6-digit hex for swatch preview
  category: 'accent' | 'background' | 'foreground' | 'border' | 'other';
}

export interface SemanticCssTokensPalette {
  colors: SemanticCssColorToken[];
  radii: Array<{ cssVar: string; varExpr: string; rawValue: string }>;
  fonts: Array<{ cssVar: string; varExpr: string; rawValue: string }>;
}

interface ParsedCssVarsMap {
  light: Map<string, string>;
  dark: Map<string, string>;
}

function stripCssComments(css: string): string {
  return (css || '').replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractDeclarationsIntoMap(blockBody: string, target: Map<string, string>): void {
  const declRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+);?/g;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(blockBody)) !== null) {
    const name = m[1].trim();
    const val = m[2].replace(/\s+/g, ' ').trim();
    if (name && val) {
      target.set(name, val);
    }
  }
}

export function parseCssTokenThemes(tokensCss: string): ParsedCssVarsMap {
  const light = new Map<string, string>();
  const dark = new Map<string, string>();
  const cleaned = stripCssComments(tokensCss || '');
  if (!cleaned.trim()) return { light, dark };

  // Scan top-level and @media blocks
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(cleaned)) !== null) {
    const selector = m[1].trim().toLowerCase();
    const body = m[2];
    const isDarkSelector =
      selector.includes('dark') ||
      selector.includes('[data-theme="dark"]') ||
      selector.includes("[data-theme='dark']") ||
      selector.includes('[data-mode="dark"]');
    if (isDarkSelector) {
      extractDeclarationsIntoMap(body, dark);
    } else if (
      selector.includes(':root') ||
      selector.includes('html') ||
      selector.includes('body') ||
      selector.includes('[data-theme="light"]')
    ) {
      extractDeclarationsIntoMap(body, light);
    }
  }

  // Fallback if bare declarations without selector braces were supplied
  if (light.size === 0 && dark.size === 0) {
    extractDeclarationsIntoMap(cleaned, light);
  } else if (light.size === 0 && dark.size > 0) {
    for (const [k, v] of dark.entries()) light.set(k, v);
  }

  return { light, dark };
}

function resolveCssVarAliasChain(
  rawVal: string,
  map: Map<string, string>,
  fallbackMap?: Map<string, string>
): string {
  let cur = rawVal.trim();
  const visited = new Set<string>();
  for (let depth = 0; depth < 6; depth += 1) {
    const aliasMatch = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/.exec(cur);
    if (!aliasMatch) break;
    const refName = aliasMatch[1];
    if (visited.has(refName)) break;
    visited.add(refName);
    const next = map.get(refName) ?? fallbackMap?.get(refName) ?? aliasMatch[2]?.trim();
    if (!next) break;
    cur = next.trim();
  }
  return cur;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function hslToHex(h: number, sPct: number, lPct: number): string {
  const s = Math.max(0, Math.min(100, sPct)) / 100;
  const l = Math.max(0, Math.min(100, lPct)) / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hp >= 0 && hp < 1) [r1, g1, b1] = [c, x, 0];
  else if (hp < 2) [r1, g1, b1] = [x, c, 0];
  else if (hp < 3) [r1, g1, b1] = [0, c, x];
  else if (hp < 4) [r1, g1, b1] = [0, x, c];
  else if (hp < 5) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const m = l - c / 2;
  const hex = (v: number) => clampByte((v + m) * 255).toString(16).padStart(2, '0');
  return `#${hex(r1)}${hex(g1)}${hex(b1)}`;
}

/**
 * Converts common CSS color literals (`#rgb`, `#rrggbb`, `rgb()`, `rgba()`, `hsl()`, named basics)
 * into a 6-digit `#rrggbb` preview hex, or returns `null` if not a recognizable color value.
 */
export function parseCssColorToHex(raw: string): string | null {
  const val = (raw || '').trim().toLowerCase();
  if (!val || val === 'transparent' || val === 'none' || val === 'inherit' || val === 'currentcolor') {
    return null;
  }
  if (/^#[0-9a-f]{6}$/i.test(val)) return val;
  if (/^#[0-9a-f]{8}$/i.test(val)) return val.slice(0, 7);
  if (/^#[0-9a-f]{3,4}$/i.test(val)) {
    return `#${val[1]}${val[1]}${val[2]}${val[2]}${val[3]}${val[3]}`;
  }
  const rgbMatch = val.match(
    /^rgba?\(\s*([\d.]+)(%?)\s*(?:,|\s)\s*([\d.]+)(%?)\s*(?:,|\s)\s*([\d.]+)(%?)/
  );
  if (rgbMatch) {
    const r = rgbMatch[2] === '%' ? (Number(rgbMatch[1]) * 255) / 100 : Number(rgbMatch[1]);
    const g = rgbMatch[4] === '%' ? (Number(rgbMatch[3]) * 255) / 100 : Number(rgbMatch[3]);
    const b = rgbMatch[6] === '%' ? (Number(rgbMatch[5]) * 255) / 100 : Number(rgbMatch[5]);
    if ([r, g, b].every(Number.isFinite)) {
      const hex = (n: number) => clampByte(n).toString(16).padStart(2, '0');
      return `#${hex(r)}${hex(g)}${hex(b)}`;
    }
  }
  const hslMatch = val.match(/^hsla?\(\s*(-?[\d.]+)(?:deg)?\s*(?:,|\s)\s*([\d.]+)%\s*(?:,|\s)\s*([\d.]+)%/);
  if (hslMatch) {
    const h = Number(hslMatch[1]);
    const s = Number(hslMatch[2]);
    const l = Number(hslMatch[3]);
    if ([h, s, l].every(Number.isFinite)) {
      return hslToHex(h, s, l);
    }
  }
  const named: Record<string, string> = {
    white: '#ffffff',
    black: '#000000',
  };
  return named[val] || null;
}

function classifyDtcgGroupAndKey(cssVar: string, type: DtcgTokenType): { group: string; key: string } {
  const bare = cssVar.replace(/^--+/, '').trim() || 'token';
  if (type === 'color') return { group: 'color', key: bare };
  if (type === 'fontFamily' || type === 'fontWeight' || /^font-|^leading-|^tracking-/i.test(bare)) {
    return { group: 'typography', key: bare };
  }
  if (/^radius/i.test(bare)) return { group: 'radius', key: bare };
  if (/^shadow/i.test(bare)) return { group: 'shadow', key: bare };
  if (type === 'dimension') return { group: 'dimension', key: bare };
  if (type === 'duration') return { group: 'motion', key: bare };
  return { group: 'other', key: bare };
}

function inferDtcgTokenTypeAndValue(
  cssVar: string,
  rawVal: string,
  resolvedVal: string,
  tokenPathByVar: Map<string, string>
): { $type: DtcgTokenType; $value: string | number | string[] } {
  const trimmed = rawVal.trim();
  const lowerName = cssVar.toLowerCase();

  // Preserve W3C DTCG alias syntax `{group.key}` when the token directly aliases another known CSS variable
  const directVarMatch = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*\)$/.exec(trimmed);
  const aliasPath = directVarMatch ? tokenPathByVar.get(directVarMatch[1]) : undefined;

  const hex = parseCssColorToHex(resolvedVal);
  const looksLikeColorExpr =
    Boolean(hex) ||
    /^(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix)\(/i.test(resolvedVal);
  if (looksLikeColorExpr) {
    return {
      $type: 'color',
      $value: aliasPath ? `{${aliasPath}}` : hex || resolvedVal,
    };
  }

  if (lowerName.includes('font') && !lowerName.includes('size') && !lowerName.includes('weight')) {
    const families = resolvedVal
      .split(',')
      .map((f) => f.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);
    return {
      $type: 'fontFamily',
      $value: aliasPath ? `{${aliasPath}}` : families.length > 1 ? families : families[0] || resolvedVal,
    };
  }

  if (
    (lowerName.includes('weight') || lowerName.includes('fw')) &&
    /^(?:[1-9]00|normal|bold|medium|semibold)$/i.test(resolvedVal)
  ) {
    const num = Number(resolvedVal);
    return {
      $type: 'fontWeight',
      $value: aliasPath ? `{${aliasPath}}` : Number.isFinite(num) ? num : resolvedVal,
    };
  }

  if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em)$/i.test(resolvedVal)) {
    return {
      $type: 'dimension',
      $value: aliasPath ? `{${aliasPath}}` : resolvedVal,
    };
  }

  if (/^(?:\d+(?:\.\d+)?|\.\d+)(?:ms|s)$/i.test(resolvedVal)) {
    return {
      $type: 'duration',
      $value: aliasPath ? `{${aliasPath}}` : resolvedVal,
    };
  }

  if (lowerName.includes('shadow')) {
    return {
      $type: 'shadow',
      $value: aliasPath ? `{${aliasPath}}` : resolvedVal,
    };
  }

  if (/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(resolvedVal)) {
    return {
      $type: 'number',
      $value: aliasPath ? `{${aliasPath}}` : Number(resolvedVal),
    };
  }

  return {
    $type: 'string',
    $value: aliasPath ? `{${aliasPath}}` : resolvedVal,
  };
}

export interface BuildW3cDtcgTokensOptions {
  tokensCss: string;
  designSystemSlug?: string;
  designSystemName?: string;
  tweaks?: Partial<DesignTweaks>;
}

/**
 * Exports active Design System CSS variables (`tokens.css` + optional `tweaks`) into a
 * standards-compliant W3C Design Tokens Community Group (`.tokens.json`) document.
 */
export function buildW3cDtcgTokensDocument(
  opts: BuildW3cDtcgTokensOptions
): Record<string, unknown> {
  const themes = parseCssTokenThemes(opts.tokensCss || '');
  if (opts.tweaks?.accentColor && /^#[0-9a-f]{3,8}$/i.test(opts.tweaks.accentColor.trim())) {
    themes.light.set('--accent', opts.tweaks.accentColor.trim());
  }
  if (typeof opts.tweaks?.radiusPx === 'number' && Number.isFinite(opts.tweaks.radiusPx)) {
    const pxVal = `${Math.max(0, Math.round(opts.tweaks.radiusPx))}px`;
    themes.light.set('--radius', pxVal);
    for (const k of Array.from(themes.light.keys())) {
      if (/^--radius(?:-md|-base)?$/i.test(k)) {
        themes.light.set(k, pxVal);
      }
    }
  }

  // Pass 1: determine preliminary types & group paths so `var(--other)` references serialize as `{group.key}`
  const prelimTypes = new Map<string, { group: string; key: string; resolvedLight: string }>();
  const tokenPathByVar = new Map<string, string>();

  for (const [cssVar, rawLight] of themes.light.entries()) {
    const resolvedLight = resolveCssVarAliasChain(rawLight, themes.light);
    const probe = inferDtcgTokenTypeAndValue(cssVar, resolvedLight, resolvedLight, new Map());
    const { group, key } = classifyDtcgGroupAndKey(cssVar, probe.$type);
    prelimTypes.set(cssVar, { group, key, resolvedLight });
    tokenPathByVar.set(cssVar, `${group}.${key}`);
  }

  const groups: Record<string, Record<string, DtcgTokenNode>> = {};

  for (const [cssVar, rawLight] of themes.light.entries()) {
    const meta = prelimTypes.get(cssVar)!;
    const typed = inferDtcgTokenTypeAndValue(
      cssVar,
      rawLight,
      meta.resolvedLight,
      tokenPathByVar
    );

    let darkModeVal: string | number | string[] | undefined;
    const rawDark = themes.dark.get(cssVar);
    if (rawDark !== undefined) {
      const resolvedDark = resolveCssVarAliasChain(rawDark, themes.dark, themes.light);
      const darkTyped = inferDtcgTokenTypeAndValue(
        cssVar,
        rawDark,
        resolvedDark,
        tokenPathByVar
      );
      if (JSON.stringify(darkTyped.$value) !== JSON.stringify(typed.$value)) {
        darkModeVal = darkTyped.$value;
      }
    }

    if (!groups[meta.group]) groups[meta.group] = {};
    groups[meta.group][meta.key] = {
      $value: typed.$value,
      $type: typed.$type,
      $extensions: {
        'com.hidesign': {
          cssVariable: cssVar,
          ...(darkModeVal !== undefined ? { modes: { dark: darkModeVal } } : {}),
        },
      },
    };
  }

  return {
    $schema: 'https://www.designtokens.org/schemas/2025.10/format.json',
    $description: `HiDesign W3C DTCG Design Tokens${
      opts.designSystemName || opts.designSystemSlug
        ? ` — ${opts.designSystemName || opts.designSystemSlug}`
        : ''
    }`,
    ...groups,
  };
}

export function buildW3cDtcgTokensJson(opts: BuildW3cDtcgTokensOptions): string {
  return JSON.stringify(buildW3cDtcgTokensDocument(opts), null, 2);
}

/**
 * Extracts semantic Design System CSS variable swatches from `tokens.css` so Direct Edit
 * (`ManualEditPanel`) can bind `var(--accent)`, `var(--surface)`, `var(--fg)`, `var(--border)`, etc.
 * with one click instead of hardcoding raw `#hex` literals.
 */
export function extractSemanticCssTokens(
  tokensCss: string,
  preferDark = false
): SemanticCssTokensPalette {
  const themes = parseCssTokenThemes(tokensCss || '');
  const activeMap =
    preferDark && themes.dark.size > 0
      ? new Map([...themes.light.entries(), ...themes.dark.entries()])
      : themes.light;

  const colors: SemanticCssColorToken[] = [];
  const radii: Array<{ cssVar: string; varExpr: string; rawValue: string }> = [];
  const fonts: Array<{ cssVar: string; varExpr: string; rawValue: string }> = [];

  const classifyColorCat = (name: string): SemanticCssColorToken['category'] => {
    const lower = name.toLowerCase();
    if (lower.includes('accent') || lower.includes('primary') || lower.includes('brand')) {
      return 'accent';
    }
    if (
      lower === '--bg' ||
      lower.includes('-bg') ||
      lower.includes('surface') ||
      lower.includes('card') ||
      lower.includes('canvas') ||
      lower.includes('paper')
    ) {
      return 'background';
    }
    if (
      lower === '--fg' ||
      lower === '--ink' ||
      lower.includes('text') ||
      lower.includes('muted') ||
      lower.includes('fg-') ||
      lower.includes('ink-')
    ) {
      return 'foreground';
    }
    if (lower.includes('border') || lower.includes('line') || lower.includes('stroke')) {
      return 'border';
    }
    return 'other';
  };

  const priorityOrder = [
    '--accent',
    '--accent-on',
    '--primary',
    '--fg',
    '--ink',
    '--text',
    '--muted',
    '--text-muted',
    '--bg',
    '--surface',
    '--card',
    '--surface-2',
    '--border',
    '--border-strong',
  ];

  const seenColors = new Set<string>();
  const tryPushColor = (cssVar: string, rawValue: string) => {
    if (seenColors.has(cssVar)) return;
    const resolved = resolveCssVarAliasChain(rawValue, activeMap, themes.light);
    const hex = parseCssColorToHex(resolved);
    if (!hex) return;
    seenColors.add(cssVar);
    colors.push({
      cssVar,
      varExpr: `var(${cssVar})`,
      rawValue,
      resolvedHex: hex,
      category: classifyColorCat(cssVar),
    });
  };

  for (const key of priorityOrder) {
    const val = activeMap.get(key);
    if (val) tryPushColor(key, val);
  }
  for (const [cssVar, rawVal] of activeMap.entries()) {
    const lower = cssVar.toLowerCase();
    if (colors.length < 18) {
      tryPushColor(cssVar, rawVal);
    }
    if (lower.includes('radius') && radii.length < 8) {
      const resolved = resolveCssVarAliasChain(rawVal, activeMap, themes.light);
      if (/^\d+(?:\.\d+)?(?:px|rem|em|%)$/i.test(resolved)) {
        radii.push({ cssVar, varExpr: `var(${cssVar})`, rawValue: resolved });
      }
    }
    if (
      lower.includes('font') &&
      !lower.includes('size') &&
      !lower.includes('weight') &&
      fonts.length < 6
    ) {
      const resolved = resolveCssVarAliasChain(rawVal, activeMap, themes.light);
      if (resolved) {
        fonts.push({ cssVar, varExpr: `var(${cssVar})`, rawValue: resolved });
      }
    }
  }

  return { colors, radii, fonts };
}

// ============================================================================
// 2. Design System `components.html` Insertable Component Extractor
// ============================================================================

export interface InsertableDsComponent {
  id: string;
  label: string;
  enLabel: string;
  category: 'action' | 'surface' | 'input' | 'badge' | 'feedback';
  html: string;
}

function sanitizeComponentSnippetHtml(rawHtml: string): string {
  return (rawHtml || '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<\/?script\b[^>]*\/?>/gi, '')
    .replace(
      /(\s+|\/|["'])on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|(?:[^\s/>]|\/(?!\s*>))+)/gi,
      (_m, lead: string) => (lead === '"' || lead === "'" ? lead : ' ')
    )
    .replace(/\bdata-od-id\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .trim();
}

interface SpecimenStyleRuleMaps {
  byTag: Map<string, Map<string, string>>;
  byClass: Map<string, Map<string, string>>;
}

function parseInlineCssDecls(rawBlock: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const part of rawBlock.split(';')) {
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).replace(/\s+/g, ' ').trim();
    if (!prop || !val || prop.startsWith('--')) continue;
    out.push([prop, val]);
  }
  return out;
}

function parseSpecimenSimpleStyleRules(rawHtml: string): SpecimenStyleRuleMaps {
  const byTag = new Map<string, Map<string, string>>();
  const byClass = new Map<string, Map<string, string>>();
  if (!rawHtml) return { byTag, byClass };

  const styleChunks: string[] = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = styleRe.exec(rawHtml)) !== null) {
    if (sm[1]) styleChunks.push(sm[1]);
  }
  if (styleChunks.length === 0) return { byTag, byClass };

  // Strip comments and nested @media/@keyframes blocks so base component rules remain clean
  const css = stripCssComments(styleChunks.join('\n')).replace(
    /@(?:media|keyframes|supports)\b[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gi,
    ''
  );
  const ignoredLayoutTags = new Set(['html', 'body', 'main', 'section']);
  const ruleRe = /([^{}]+)\{([^{}]+)\}/g;
  let rm: RegExpExecArray | null;
  while ((rm = ruleRe.exec(css)) !== null) {
    const rawSelectors = rm[1].trim();
    if (!rawSelectors || rawSelectors.startsWith('@')) continue;
    const decls = parseInlineCssDecls(rm[2]);
    if (decls.length === 0) continue;
    for (const selPart of rawSelectors.split(',')) {
      const sel = selPart.trim();
      if (!sel || /[:>+~\s[\]]/.test(sel)) continue;
      if (/^\.[a-zA-Z0-9_-]+$/.test(sel)) {
        const cls = sel.slice(1);
        const map = byClass.get(cls) ?? new Map<string, string>();
        for (const [k, v] of decls) map.set(k, v);
        byClass.set(cls, map);
      } else if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(sel)) {
        const tag = sel.toLowerCase();
        if (ignoredLayoutTags.has(tag)) continue;
        const map = byTag.get(tag) ?? new Map<string, string>();
        for (const [k, v] of decls) map.set(k, v);
        byTag.set(tag, map);
      }
    }
  }
  return { byTag, byClass };
}

function inlineSpecimenStylesIntoSnippet(
  snippetHtml: string,
  rules: SpecimenStyleRuleMaps
): string {
  if (!snippetHtml) return snippetHtml;
  const openTagRe = /<([a-zA-Z][a-zA-Z0-9-]*)(\s(?:[^>"']|"[^"]*"|'[^']*')*)?\s*(\/?)>/g;
  return snippetHtml.replace(
    openTagRe,
    (fullTag, rawTagName: string, rawAttrs = '', selfClose = '') => {
      const tagLower = rawTagName.toLowerCase();
      const mergedStyles = new Map<string, string>();

      const tagDecls = rules.byTag.get(tagLower);
      if (tagDecls) {
        for (const [k, v] of tagDecls.entries()) mergedStyles.set(k, v);
      }

      const classMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(rawAttrs);
      const classList = (classMatch?.[1] ?? classMatch?.[2] ?? '')
        .split(/\s+/)
        .filter(Boolean);
      for (const cls of classList) {
        const clsDecls = rules.byClass.get(cls);
        if (clsDecls) {
          for (const [k, v] of clsDecls.entries()) mergedStyles.set(k, v);
        }
      }

      const styleMatch = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(rawAttrs);
      const existingStyleRaw = styleMatch?.[1] ?? styleMatch?.[2] ?? '';
      if (existingStyleRaw) {
        for (const [k, v] of parseInlineCssDecls(existingStyleRaw)) {
          mergedStyles.set(k, v);
        }
      }

      let nextAttrs = rawAttrs;
      if (tagLower === 'button') {
        if (/\btype\s*=\s*(?:"submit"|'submit'|submit\b)/i.test(nextAttrs)) {
          nextAttrs = nextAttrs.replace(
            /\btype\s*=\s*(?:"submit"|'submit'|submit\b)/i,
            'type="button"'
          );
        } else if (!/\btype\s*=/i.test(nextAttrs)) {
          nextAttrs = ` type="button"${nextAttrs}`;
        }
      }

      if (mergedStyles.size === 0) {
        return nextAttrs === rawAttrs
          ? fullTag
          : `<${rawTagName}${nextAttrs}${selfClose ? ' /' : ''}>`;
      }

      const serializedStyle = Array.from(mergedStyles.entries())
        .map(([k, v]) => `${k}: ${v.replace(/"/g, "'")}`)
        .join('; ');
      const attrsWithoutStyle = nextAttrs.replace(
        /\s*\bstyle\s*=\s*(?:"[^"]*"|'[^']*')/gi,
        ''
      );
      return `<${rawTagName}${attrsWithoutStyle} style="${serializedStyle}"${
        selfClose ? ' /' : ''
      }>`;
    }
  );
}

/**
 * Extracts standard reusable UI components from the active Design System's `components.html`
 * (inlining specimen `<style>` token rules so dropped snippets render self-contained on any screen,
 * and appending CSS-token-driven semantic primitives so every Design System works out of the box).
 */
export function extractInsertableDsComponents(
  componentsHtml?: string,
  locale: UiLocale = 'zh'
): InsertableDsComponent[] {
  const extracted: InsertableDsComponent[] = [];
  const cleaned = sanitizeComponentSnippetHtml(componentsHtml || '');

  if (cleaned) {
    const specimenRules = parseSpecimenSimpleStyleRules(componentsHtml || '');
    // 1. Extract explicit `[data-component="..."]` blocks when authored in components.html
    const explicitRe =
      /<([a-z0-9]+)\b([^>]*\bdata-component\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*)>([\s\S]*?)<\/\1>/gi;
    let m: RegExpExecArray | null;
    while ((m = explicitRe.exec(cleaned)) !== null && extracted.length < 8) {
      const compName = (m[3] || m[4] || '').trim();
      const snippet = inlineSpecimenStylesIntoSnippet(
        sanitizeComponentSnippetHtml(m[0]),
        specimenRules
      );
      if (compName && snippet && snippet.length <= 3200) {
        extracted.push({
          id: `ds-comp-${extracted.length + 1}`,
          label: compName,
          enLabel: compName,
          category: 'surface',
          html: snippet,
        });
      }
    }

    // 2. Extract first clean `<button>` from specimen if no explicit components were tagged
    if (extracted.length === 0) {
      const btnMatch = /<button\b[^>]*>[\s\S]{1,240}?<\/button>/i.exec(cleaned);
      if (btnMatch) {
        extracted.push({
          id: 'ds-specimen-button',
          label: '规范样板按钮',
          enLabel: 'Specimen Button',
          category: 'action',
          html: inlineSpecimenStylesIntoSnippet(
            sanitizeComponentSnippetHtml(btnMatch[0]),
            specimenRules
          ),
        });
      }
    }
  }

  const standardPrimitives: InsertableDsComponent[] = [
    {
      id: 'std-primary-btn',
      label: '主操作按钮',
      enLabel: 'Primary Action Button',
      category: 'action',
      html: `<button type="button" style="display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:10px 18px;border-radius:var(--radius, 8px);border:1px solid transparent;background:var(--accent, #181715);color:var(--accent-on, #ffffff);font-family:var(--font-body, inherit);font-size:14px;font-weight:500;cursor:pointer;">${
        locale === 'en' ? 'Primary Action' : '立即执行'
      }</button>`,
    },
    {
      id: 'std-secondary-btn',
      label: '次级描边按钮',
      enLabel: 'Secondary Outline Button',
      category: 'action',
      html: `<button type="button" style="display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:10px 16px;border-radius:var(--radius, 8px);border:1px solid var(--border, rgba(24,23,21,0.14));background:var(--surface, #ffffff);color:var(--fg, var(--ink, #181715));font-family:var(--font-body, inherit);font-size:14px;font-weight:500;cursor:pointer;">${
        locale === 'en' ? 'Secondary Action' : '次要操作'
      }</button>`,
    },
    {
      id: 'std-status-badge',
      label: '状态徽标',
      enLabel: 'Status Badge',
      category: 'badge',
      html: `<span style="display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;border:1px solid var(--border, rgba(24,23,21,0.12));background:var(--surface, #f4f3ef);color:var(--fg, var(--ink, #181715));font-size:12px;font-weight:500;">${
        locale === 'en' ? 'Active Status' : '运行正常'
      }</span>`,
    },
    {
      id: 'std-metric-card',
      label: '规范卡片容器',
      enLabel: 'Token Surface Card',
      category: 'surface',
      html: `<div style="display:flex;flex-direction:column;gap:8px;padding:20px;border-radius:var(--radius, 12px);border:1px solid var(--border, rgba(24,23,21,0.1));background:var(--surface, #ffffff);color:var(--fg, var(--ink, #181715));"><div style="font-size:12px;color:var(--muted, #68665f);">${
        locale === 'en' ? 'Metric Title' : '指标概览'
      }</div><div style="font-size:24px;font-weight:600;letter-spacing:-0.02em;">1,284</div><div style="font-size:13px;color:var(--muted, #68665f);">${
        locale === 'en' ? 'Synced with active design tokens' : '自动跟随当前设计规范变量'
      }</div></div>`,
    },
    {
      id: 'std-input-field',
      label: '带标签输入框',
      enLabel: 'Labeled Input Field',
      category: 'input',
      html: `<label style="display:flex;flex-direction:column;gap:6px;font-size:13px;color:var(--fg, var(--ink, #181715));"><span>${
        locale === 'en' ? 'Field Label' : '字段标题'
      }</span><input type="text" placeholder="${
        locale === 'en' ? 'Enter value...' : '请输入内容...'
      }" style="height:38px;padding:0 12px;border-radius:var(--radius, 8px);border:1px solid var(--border, rgba(24,23,21,0.16));background:var(--bg, #ffffff);color:var(--fg, var(--ink, #181715));font-size:14px;outline:none;" /></label>`,
    },
    {
      id: 'std-callout-banner',
      label: '提示横幅',
      enLabel: 'Info Callout Banner',
      category: 'feedback',
      html: `<div role="status" style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-radius:var(--radius, 10px);border:1px solid var(--border, rgba(24,23,21,0.12));background:var(--surface, #faf9f6);color:var(--fg, var(--ink, #181715));font-size:13px;"><span>${
        locale === 'en' ? 'System notice styled with semantic tokens.' : '使用设计规范语义变量排版的提示信息条。'
      }</span></div>`,
    },
  ];

  return [...extracted, ...standardPrimitives];
}

// ============================================================================
// 3. Workspace Brand Font `@font-face` CSS Builder
// ============================================================================

export function buildBrandAssetsFontFaceCss(
  assets: readonly WorkspaceBrandAssetRecord[] | undefined
): string {
  if (!assets || assets.length === 0) return '';
  const fontRules: string[] = [];
  for (const asset of assets) {
    if (asset.kind !== 'font' || !asset.dataUrl.startsWith('data:')) continue;
    const family = (asset.fontFamily || asset.name || '')
      .replace(/["'\\;\r\n{}]/g, '')
      .trim();
    if (!family) continue;
    const weight = (asset.fontWeight || '100 900').replace(/[^a-zA-Z0-9\s-]/g, '').trim() || '400';
    const style = asset.fontStyle === 'italic' ? 'italic' : 'normal';
    const safeUrl = asset.dataUrl.replace(/["'()\s]/g, '');
    const mimeHint = `${asset.mimeType || ''} ${safeUrl.slice(0, 40)}`.toLowerCase();
    const cssFormat =
      mimeHint.includes('font/otf') || mimeHint.includes('opentype')
        ? 'opentype'
        : mimeHint.includes('font/ttf') || mimeHint.includes('truetype') || mimeHint.includes('font/sfnt')
          ? 'truetype'
          : mimeHint.includes('font/woff') && !mimeHint.includes('woff2')
            ? 'woff'
            : 'woff2';
    fontRules.push(
      `@font-face { font-family: "${family}"; src: url("${safeUrl}") format("${cssFormat}"); font-weight: ${weight}; font-style: ${style}; font-display: block; }`
    );
  }
  return fontRules.join('\n');
}

/**
 * Formats workspace brand assets (custom `.woff2` fonts, logos, illustrations) into a concise,
 * Base64-free prompt block for Stage 3 AI prototype generation & editing.
 */
export function formatBrandAssetsForAgentPrompt(
  assets: readonly WorkspaceBrandAssetRecord[] | undefined
): string {
  if (!assets || assets.length === 0) return '';
  const fonts = assets.filter((a) => a.kind === 'font');
  const media = assets.filter((a) => a.kind === 'logo' || a.kind === 'image');
  if (fonts.length === 0 && media.length === 0) return '';

  const lines: string[] = [
    'Workspace Brand Assets Library (available across preview, share & exports):',
  ];
  if (fonts.length > 0) {
    lines.push(
      '- Custom Brand Fonts (.woff2 @font-face already preloaded in tokens stylesheet — reference directly via CSS `font-family`):',
      ...fonts.slice(0, 12).map((f) => {
        const fam = (f.fontFamily || f.name || '').replace(/["'\\;\r\n{}]/g, '').trim();
        const wt = (f.fontWeight || '400').trim();
        return `  * "${fam}" (weight: ${wt}, style: ${f.fontStyle || 'normal'}) -> font-family: "${fam}", sans-serif;`;
      })
    );
  }
  if (media.length > 0) {
    lines.push(
      '- Brand Logos & Illustrations (use exact `brand-asset://<id>` in `<img src="brand-asset://<id>" alt="..." />`; runtime resolves it to the verified inline Data URL automatically without Base64 bloat):',
      ...media
        .slice(0, 20)
        .map(
          (m) =>
            `  * [${m.kind.toUpperCase()}] "${m.name}" (${m.mimeType}) -> src="brand-asset://${m.id}"`
        )
    );
  }
  return lines.join('\n');
}

/**
 * Replaces exact workspace brand media `dataUrl` substrings in HTML with compact
 * `brand-asset://<id>` tokens before feeding HTML to the LLM prompt or `read_html`,
 * preventing Base64 payloads from consuming context tokens or triggering 48KB truncation.
 */
export function dehydrateBrandAssetDataUrlsForPrompt(
  html: string,
  assets: readonly WorkspaceBrandAssetRecord[] | undefined
): string {
  if (!html || !assets || assets.length === 0) return html;
  const mediaAssets = assets
    .filter((a) => a.kind !== 'font' && Boolean(a.id && a.dataUrl && a.dataUrl.length >= 48))
    .sort((a, b) => b.dataUrl.length - a.dataUrl.length);
  if (mediaAssets.length === 0) return html;
  let out = html;
  for (const asset of mediaAssets) {
    if (out.includes(asset.dataUrl)) {
      out = out.split(asset.dataUrl).join(`brand-asset://${asset.id}`);
    }
  }
  return out;
}

/**
 * Resolves virtual `brand-asset://<id>` (or `brand-asset://<slug>`) tokens emitted by the Agent
 * back into verified workspace `dataUrl` values before persisting prototype HTML.
 */
export function rehydrateBrandAssetUrisInHtml(
  html: string,
  assets: readonly WorkspaceBrandAssetRecord[] | undefined
): string {
  if (!html || !assets || assets.length === 0 || !html.includes('brand-asset://')) {
    return html;
  }
  const byKey = new Map<string, string>();
  for (const asset of assets) {
    if (asset.kind === 'font' || !asset.dataUrl) continue;
    byKey.set(asset.id, asset.dataUrl);
    byKey.set(asset.id.toLowerCase(), asset.dataUrl);
    if (asset.slug) {
      byKey.set(asset.slug, asset.dataUrl);
      byKey.set(asset.slug.toLowerCase(), asset.dataUrl);
    }
  }
  if (byKey.size === 0) return html;
  return html.replace(/brand-asset:\/\/([a-zA-Z0-9._-]+)/g, (full, key: string) => {
    return byKey.get(key) ?? byKey.get(key.toLowerCase()) ?? full;
  });
}

// ============================================================================
// 4. Stage 3 Multi-Page Flow Canvas Topology & Broken-Link Analyzer
// ============================================================================

export type PrototypeFlowViewportPreset = 'auto' | 'desktop' | 'tablet' | 'mobile';

export interface PrototypeNaturalViewportInfo {
  device: 'desktop' | 'mobile';
  shellMaxWidthPx?: number;
  virtualWidth: number;
  virtualHeight: number;
}

export interface PrototypeFlowNode {
  id: string; // filePath
  filePath: string;
  code: string;
  title: string;
  route: string;
  isEntry: boolean;
  isBrokenGhost: boolean;
  outgoingCount: number;
  incomingCount: number;
  brokenOutgoingCount: number;
  x: number;
  y: number;
  width: number;
  height: number;
  virtualWidth: number;
  virtualHeight: number;
}

export interface PrototypeFlowEdge {
  id: string;
  fromFilePath: string;
  toFilePath: string;
  broken: boolean;
  sources: Array<
    | 'href'
    | 'anchor-href'
    | 'data-nav-target'
    | 'form-action'
    | 'hidesign-nav-go'
    | 'script'
  >;
  triggerLabels: string[];
}

export interface PrototypeFlowGraph {
  nodes: PrototypeFlowNode[];
  edges: PrototypeFlowEdge[];
  brokenLinkCount: number;
  effectiveViewport: 'desktop' | 'tablet' | 'mobile';
  virtualWidth: number;
  virtualHeight: number;
}

interface BodyElementSignature {
  tag: string;
  id: string;
  classes: Set<string>;
  inlineStyle: string;
}

function inspectBodyRootCandidates(html: string): {
  candidates: BodyElementSignature[];
  hasResponsiveTailwindExpansion: boolean;
} {
  const withoutRaw = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  const hasResponsiveTailwindExpansion =
    /\b(?:sm|md|lg|xl|2xl):(?:max-w-(?:2xl|3xl|4xl|5xl|6xl|7xl|full|screen|none)|grid-cols-(?:[2-9]|1[0-2])|w-(?:64|72|80|96))\b/.test(
      withoutRaw
    );

  const candidates: BodyElementSignature[] = [];
  const parseAttrs = (tag: string, attrs: string): BodyElementSignature => {
    const idMatch = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const classMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const styleMatch = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const id = (idMatch?.[1] ?? idMatch?.[2] ?? idMatch?.[3] ?? '').trim();
    const rawCls = (classMatch?.[1] ?? classMatch?.[2] ?? classMatch?.[3] ?? '').trim();
    const inlineStyle = (styleMatch?.[1] ?? styleMatch?.[2] ?? '').trim();
    const classes = new Set(rawCls ? rawCls.split(/\s+/).filter(Boolean) : []);
    return { tag, id, classes, inlineStyle };
  };

  const bodyOpenMatch = /<body\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*)/i.exec(withoutRaw);
  if (bodyOpenMatch) {
    candidates.push(parseAttrs('body', bodyOpenMatch[1] || ''));
  }
  const scan = bodyOpenMatch ? bodyOpenMatch[2] : withoutRaw;
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  const skipTags = new Set([
    'script',
    'style',
    'link',
    'meta',
    'noscript',
    'template',
    'dialog',
    'aside',
    'nav',
    'svg',
    'path',
    'circle',
    'rect',
    'line',
    'polyline',
    'polygon',
    'g',
    'defs',
    'audio',
    'video',
    'a',
    'button',
    'span',
    'strong',
    'small',
    'img',
  ]);
  let m: RegExpExecArray | null;
  let collectedLayoutRoots = 0;
  while ((m = tagRe.exec(scan)) !== null && collectedLayoutRoots < 4) {
    const tag = (m[1] || '').toLowerCase();
    const attrs = m[2] || '';
    if (skipTags.has(tag)) continue;
    if (/\bhidden\b/i.test(attrs) || /\baria-hidden\s*=\s*(?:"true"|'true')/i.test(attrs)) {
      continue;
    }
    const parsed = parseAttrs(tag, attrs);
    candidates.push(parsed);
    if (tag === 'div' || tag === 'main' || tag === 'section' || tag === 'article' || tag === 'form') {
      collectedLayoutRoots += 1;
    }
  }
  return { candidates, hasResponsiveTailwindExpansion };
}

function selectorMatchesSingleElement(
  clean: string,
  el: BodyElementSignature
): boolean {
  if (clean === 'body' || clean === 'html') return true;
  if (clean.startsWith('#')) {
    return Boolean(el.id && clean.slice(1) === el.id);
  }
  if (clean.startsWith('.')) {
    const clsNames = clean.split('.').filter(Boolean);
    return clsNames.length > 0 && clsNames.every((c) => el.classes.has(c));
  }
  const tagAndRest = /^([a-zA-Z][a-zA-Z0-9-]*)([.#].+)?$/.exec(clean);
  if (tagAndRest && tagAndRest[1].toLowerCase() === el.tag) {
    const rest = tagAndRest[2] || '';
    if (!rest) {
      return el.tag === 'main' || el.tag === 'body';
    }
    if (rest.startsWith('#') && el.id === rest.slice(1)) return true;
    if (rest.startsWith('.')) {
      const clsNames = rest.split('.').filter(Boolean);
      return clsNames.length > 0 && clsNames.every((c) => el.classes.has(c));
    }
  }
  return false;
}

function selectorMatchesBodyOrRootCandidates(
  rawSelectorGroup: string,
  candidates: readonly BodyElementSignature[]
): boolean {
  const selectors = rawSelectorGroup
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sel of selectors) {
    const clean = sel.replace(/:+[a-zA-Z0-9_-]+(?:\([^)]*\))?/g, '').trim();
    if (!clean) continue;
    if (/[\s>+~]/.test(clean)) {
      const parts = clean.split(/\s*>\s*|\s+/).filter(Boolean);
      if (parts.length === 2 && (parts[0] === 'html' || parts[0] === 'body')) {
        if (selectorMatchesBodyOrRootCandidates(parts[1], candidates)) return true;
      }
      continue;
    }
    if (clean === 'body' || clean === 'html') return true;
    for (const el of candidates) {
      if (selectorMatchesSingleElement(clean, el)) return true;
    }
  }
  return false;
}

function splitTopLevelCssCommaArgs(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseCssLengthToPx(
  rawExpr: string,
  rootVars: ReadonlyMap<string, number>
): number | undefined {
  const expr = rawExpr.replace(/!important\b/gi, '').trim();
  if (!expr) return undefined;

  const varMatch = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*(.+))?\)$/.exec(expr);
  if (varMatch) {
    const fromRoot = rootVars.get(varMatch[1]);
    if (fromRoot !== undefined) return fromRoot;
    if (varMatch[2]) return parseCssLengthToPx(varMatch[2], rootVars);
    return undefined;
  }

  const clampMatch = /^clamp\((.+)\)$/i.exec(expr);
  if (clampMatch) {
    const parts = splitTopLevelCssCommaArgs(clampMatch[1]);
    if (parts.length >= 3) {
      const maxPart = parts[2];
      if (!/%|vw|dvw|svw/i.test(maxPart)) {
        const maxVal = parseCssLengthToPx(maxPart, rootVars);
        if (maxVal !== undefined && maxVal > 0) return maxVal;
      }
    }
    return undefined;
  }

  const minMatch = /^min\((.+)\)$/i.exec(expr);
  if (minMatch) {
    const parts = splitTopLevelCssCommaArgs(minMatch[1]);
    let finiteMin: number | undefined;
    for (const part of parts) {
      if (/%|vw|dvw|svw/i.test(part)) continue;
      const val = parseCssLengthToPx(part, rootVars);
      if (val !== undefined && val > 0) {
        finiteMin = finiteMin === undefined ? val : Math.min(finiteMin, val);
      }
    }
    return finiteMin;
  }

  const direct = /^(\d+(?:\.\d+)?)\s*(px|rem|em)$/i.exec(expr);
  if (!direct) return undefined;
  const num = Number(direct[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const unit = direct[2].toLowerCase();
  return unit === 'px' ? num : num * 16;
}

function detectTailwindMobileShellWidthPx(
  candidates: readonly BodyElementSignature[]
): number | undefined {
  const twScale: Record<string, number> = {
    'max-w-xs': 320,
    'max-w-sm': 384,
    'max-w-md': 448,
    'max-w-lg': 512,
  };
  let best: number | undefined;
  for (const el of candidates) {
    for (const cls of el.classes) {
      if (cls in twScale) {
        const px = twScale[cls];
        best = best === undefined ? px : Math.max(best, px);
        continue;
      }
      const arbMax = /^max-w-\[(\d+(?:\.\d+)?)(px|rem)\]$/i.exec(cls);
      if (arbMax) {
        const px = arbMax[2].toLowerCase() === 'rem' ? Number(arbMax[1]) * 16 : Number(arbMax[1]);
        if (px >= 280 && px <= 600) {
          best = best === undefined ? px : Math.max(best, px);
        }
        continue;
      }
      const arbFixed = /^w-\[(\d+(?:\.\d+)?)(px|rem)\]$/i.exec(cls);
      if (arbFixed && (el.classes.has('mx-auto') || el.tag === 'body')) {
        const px =
          arbFixed[2].toLowerCase() === 'rem' ? Number(arbFixed[1]) * 16 : Number(arbFixed[1]);
        if (px >= 300 && px <= 560) {
          best = best === undefined ? px : Math.max(best, px);
        }
      }
    }
  }
  return best;
}

function stripConditionalCssAtBlocks(css: string): string {
  let out = '';
  let i = 0;
  while (i < css.length) {
    if (css[i] === '@') {
      const headMatch = /^@([a-zA-Z-]+)\b[^{;]*([;{])/i.exec(css.slice(i));
      if (headMatch) {
        const atName = (headMatch[1] || '').toLowerCase();
        const term = headMatch[2];
        const termIdx = i + headMatch[0].length - 1;
        if (term === '{') {
          const closeIdx = findBalancedBraceEnd(css, termIdx);
          if (closeIdx < 0) break;
          if (atName === 'layer') {
            out += '\n' + stripConditionalCssAtBlocks(css.slice(termIdx + 1, closeIdx)) + '\n';
          }
          i = closeIdx + 1;
          continue;
        }
        i = termIdx + 1;
        continue;
      }
    }
    out += css[i];
    i += 1;
  }
  return out;
}

export type PrototypeNaturalViewportInput = Pick<
  ProjectRecord,
  'files' | 'productGraph' | 'activeScreenFilePath' | 'listSummaryOnly'
>;

function inspectSingleScreenViewportSignals(sampleHtml: string): {
  hasWideDesktopLayout: boolean;
  narrowShellPx?: number;
} {
  const styleBlocks: string[] = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let sm: RegExpExecArray | null;
  while ((sm = styleRe.exec(sampleHtml)) !== null) {
    styleBlocks.push(sm[1] || '');
  }
  const css = stripCssComments(styleBlocks.join('\n'));
  // Responsive desktop expansion breakpoints (px or rem/em) indicate a wide-capable web layout
  const hasDesktopMinWidthMedia =
    /@media[^{]*\(\s*min-width\s*:\s*(\d+(?:\.\d+)?)\s*(px|rem|em)\s*\)/gi;
  let mm: RegExpExecArray | null;
  while ((mm = hasDesktopMinWidthMedia.exec(css)) !== null) {
    const unit = (mm[2] || 'px').toLowerCase();
    const px = unit === 'px' ? Number(mm[1]) : Number(mm[1]) * 16;
    if (px >= 700) {
      return { hasWideDesktopLayout: true };
    }
  }

  const { candidates, hasResponsiveTailwindExpansion } = inspectBodyRootCandidates(sampleHtml);
  if (hasResponsiveTailwindExpansion) {
    return { hasWideDesktopLayout: true };
  }

  // Strip @media / @keyframes / @supports nested blocks (while unwrapping @layer) to inspect base layout rules cleanly
  const topLevelCss = stripConditionalCssAtBlocks(css);
  const rootVars = new Map<string, number>();
  const varRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+)/g;
  let vmMatch: RegExpExecArray | null;
  while ((vmMatch = varRe.exec(topLevelCss)) !== null) {
    const pxVal = parseCssLengthToPx(vmMatch[2] || '', rootVars);
    if (pxVal !== undefined) {
      rootVars.set(vmMatch[1], pxVal);
    }
  }

  let detectedNarrowShellPx: number | undefined;
  const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
  let rm: RegExpExecArray | null;
  while ((rm = ruleRe.exec(topLevelCss)) !== null) {
    const selector = (rm[1] || '').trim();
    const decls = rm[2] || '';
    const isOverlayPos = /\bposition\s*:\s*(?:fixed|absolute)\b/i.test(decls);
    const wMatch = /(?:^|;|\s)width\s*:\s*([^;{}]+)/i.exec(decls);
    if (wMatch && !isOverlayPos) {
      const wPx = parseCssLengthToPx(wMatch[1] || '', rootVars);
      if (wPx !== undefined && Number.isFinite(wPx) && wPx >= 680) {
        return { hasWideDesktopLayout: true };
      }
    }
    const mwMatch = /(?:^|;|\s)max-width\s*:\s*([^;{}]+)/i.exec(decls);
    if (!mwMatch) continue;
    const px = parseCssLengthToPx(mwMatch[1] || '', rootVars);
    if (px === undefined || !Number.isFinite(px) || px <= 0) continue;
    if (px >= 680 && !isOverlayPos) {
      return { hasWideDesktopLayout: true };
    }
    if (
      px >= 280 &&
      px <= 600 &&
      !isOverlayPos &&
      selectorMatchesBodyOrRootCandidates(selector, candidates)
    ) {
      detectedNarrowShellPx =
        detectedNarrowShellPx === undefined ? px : Math.max(detectedNarrowShellPx, px);
    }
  }

  // Also inspect inline style="max-width: ..." / style="width: ..." on <body> and root layout candidates
  for (const el of candidates) {
    if (!el.inlineStyle) continue;
    const isOverlayPos = /\bposition\s*:\s*(?:fixed|absolute)\b/i.test(el.inlineStyle);
    if (isOverlayPos) continue;
    const inlineW = /(?:^|;|\s)width\s*:\s*([^;]+)/i.exec(el.inlineStyle);
    if (inlineW) {
      const wPx = parseCssLengthToPx(inlineW[1] || '', rootVars);
      if (wPx !== undefined && Number.isFinite(wPx) && wPx >= 680) {
        return { hasWideDesktopLayout: true };
      }
    }
    const inlineMw = /(?:^|;|\s)max-width\s*:\s*([^;]+)/i.exec(el.inlineStyle);
    if (inlineMw) {
      const mwPx = parseCssLengthToPx(inlineMw[1] || '', rootVars);
      if (mwPx !== undefined && Number.isFinite(mwPx)) {
        if (mwPx >= 680) {
          return { hasWideDesktopLayout: true };
        }
        if (mwPx >= 280 && mwPx <= 600) {
          detectedNarrowShellPx =
            detectedNarrowShellPx === undefined ? mwPx : Math.max(detectedNarrowShellPx, mwPx);
        }
      }
    }
  }

  return {
    hasWideDesktopLayout: false,
    narrowShellPx: detectedNarrowShellPx ?? detectTailwindMobileShellWidthPx(candidates),
  };
}

/**
 * Detects whether a prototype project naturally targets a narrow mobile portrait shell
 * (via explicit template/wireframe device settings, inline CSS such as `body { max-width: 480px }`,
 * `.shell { max-width: min(100%, 30rem) }`, CSS variables, or mobile-only Tailwind shell utilities
 * `<div class="max-w-md mx-auto">`) vs a wide desktop viewport.
 */
export function detectPrototypeNaturalViewport(
  rawProject: PrototypeNaturalViewportInput
): PrototypeNaturalViewportInfo {
  const wf = resolveWireframeConfig(
    rawProject.productGraph?.wireframeTemplateSlug || 'wireframe-sketch',
    rawProject.productGraph?.wireframeConfig
  );
  if (wf.requestedDevice === 'desktop') {
    return { device: 'desktop', virtualWidth: 1280, virtualHeight: 830 };
  }

  const protoSlug = (rawProject.productGraph?.prototypeTemplateSlug || '').toLowerCase();
  const explicitMobile = wf.effectiveDevice === 'mobile' || protoSlug.includes('mobile');

  const files = rawProject.files || {};
  const entryFp = resolveEntryScreenFilePath(rawProject);
  const sampleHtml =
    files[entryFp] ||
    Object.values(files).find((v) => typeof v === 'string' && v.trim().length > 0) ||
    '';

  const makeMobileResult = (rawPx: number): PrototypeNaturalViewportInfo => {
    const virtualWidth = Math.round(Math.max(390, Math.min(560, rawPx)));
    const cardW = virtualWidth <= 420 ? 296 : 312;
    const cardH = virtualWidth <= 420 ? 576 : 524;
    const virtualHeight = Math.ceil(((cardH - 38) * virtualWidth) / cardW);
    return {
      device: 'mobile',
      shellMaxWidthPx: virtualWidth,
      virtualWidth,
      virtualHeight,
    };
  };

  if (sampleHtml) {
    const entrySignals = inspectSingleScreenViewportSignals(sampleHtml);
    if (!entrySignals.hasWideDesktopLayout && entrySignals.narrowShellPx !== undefined) {
      if (!explicitMobile) {
        for (const [fp, siblingHtml] of Object.entries(files)) {
          if (fp === entryFp || typeof siblingHtml !== 'string' || !siblingHtml.trim()) continue;
          if (inspectSingleScreenViewportSignals(siblingHtml).hasWideDesktopLayout) {
            return { device: 'desktop', virtualWidth: 1280, virtualHeight: 830 };
          }
        }
      }
      return makeMobileResult(entrySignals.narrowShellPx);
    }
  }

  if (explicitMobile) {
    return {
      device: 'mobile',
      virtualWidth: 390,
      virtualHeight: 709,
    };
  }

  return { device: 'desktop', virtualWidth: 1280, virtualHeight: 830 };
}

/**
 * Maps a project's resolved wireframe target device and natural HTML shell layout to the initial
 * Stage 3 / Public Share preview viewport preset so mobile-targeted prototypes (including
 * `device: 'auto'` projects built as mobile portrait shells) open directly in the 390px mobile frame.
 */
export function resolveInitialPrototypeViewport(
  templateSlug?: string | null,
  config?: WireframeLayoutConfig | null,
  project?: Partial<PrototypeNaturalViewportInput> | null
): 'desktop' | 'mobile' {
  const resolved = resolveWireframeConfig(templateSlug || 'wireframe-sketch', config);
  if (resolved.effectiveDevice === 'mobile') return 'mobile';
  if (resolved.requestedDevice === 'desktop') return 'desktop';
  if (project?.files && Object.keys(project.files).length > 0) {
    return detectPrototypeNaturalViewport({
      files: project.files,
      activeScreenFilePath: project.activeScreenFilePath || 'index.html',
      listSummaryOnly: project.listSummaryOnly,
      productGraph: {
        ...(project.productGraph || ({} as ProductGraph)),
        wireframeTemplateSlug:
          templateSlug ?? project.productGraph?.wireframeTemplateSlug ?? 'wireframe-sketch',
        wireframeConfig: config ?? project.productGraph?.wireframeConfig,
      },
    }).device;
  }
  return 'desktop';
}

/**
 * Detects whether an HTML screen is a fullscreen / stage-dominant `<canvas>` or WebGL game
 * (including CDN engines like Phaser, PixiJS, Three.js, Babylon.js, Kaboom/Kaplay, p5.js
 * that mount `<canvas>` dynamically at runtime, while excluding embedded Chart.js / ECharts
 * data-visualization widgets inside regular document layouts).
 */
export function isFullscreenOrCanvasGamePrototypeHtml(rawHtml: string): boolean {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) return false;
  const noComments = rawHtml.replace(/<!--[\s\S]*?(?:-->|$)/g, '');

  const scriptTags: Array<{ attrs: string; body: string }> = [];
  const styleBlocks: string[] = [];
  const scriptRe = /<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)(?:<\/script\s*>|$)/gi;
  let sm: RegExpExecArray | null;
  while ((sm = scriptRe.exec(noComments)) !== null) {
    scriptTags.push({ attrs: sm[1] || '', body: sm[2] || '' });
  }
  const styleRe = /<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)(?:<\/style\s*>|$)/gi;
  let stm: RegExpExecArray | null;
  while ((stm = styleRe.exec(noComments)) !== null) {
    styleBlocks.push(stm[1] || '');
  }

  const allScriptAttrs = scriptTags.map((s) => s.attrs).join('\n');
  const allScriptCode = scriptTags.map((s) => s.body).join('\n');
  const css = stripCssComments(styleBlocks.join('\n'));
  const topLevelCss = stripConditionalCssAtBlocks(css);
  const markupOnly = noComments
    .replace(/<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/script\s*>|$)/gi, ' ')
    .replace(/<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?(?:<\/style\s*>|$)/gi, ' ');

  // 1. Known 2D/3D/WebGL/physics game engine CDN imports, importmaps, or runtime constructors
  const hasEngineCdnOrImportMap =
    /(?:\/|["'@])(?:phaser(?:\.min|\.esm)?\.m?js|phaser@\d|pixi(?:\.js|js)?(?:\.min)?\.m?js|pixi\.js@\d|pixijs\.download|three(?:\.module|\.min|\.core)?\.m?js|three@\d|esm\.sh\/three|babylon(?:\.max)?\.js|babylonjs|kaboom|kaplay|playcanvas|excalibur|matter(?:\.min)?\.js|matter-js|planck(?:\.min)?\.js|p5(?:\.min)?\.js|konva(?:\.min)?\.js|kontra(?:\.min)?\.m?js|easeljs|createjs|melonjs|littlejs|rot(?:\.min)?\.js)\b/i.test(
      `${allScriptAttrs}\n${allScriptCode}`
    );
  const hasEngineRuntimeCall =
    /\bnew\s+Phaser\.Game\s*\(|\bPhaser\.(?:AUTO|CANVAS|WEBGL|Scene)\b|\bnew\s+PIXI\.Application\s*\(|\bPIXI\.Application\b|\bnew\s+THREE\.(?:WebGL1?Renderer|WebGPURenderer|Scene|PerspectiveCamera|OrthographicCamera)\s*\(|\bnew\s+BABYLON\.Engine\s*\(|\b(?:kaboom|kaplay)\s*\(|\bcreateCanvas\s*\(\s*(?:windowWidth|\d{3,})|\bMatter\.(?:Engine|Render|World|Bodies)\b|\bnew\s+p5\s*\(|\bnew\s+Konva\.Stage\s*\(|\bkontra\.(?:init|GameLoop)\s*\(|\bnew\s+createjs\.Stage\s*\(/i.test(
      allScriptCode
    );
  const hasWebGlOrPointerLock =
    /\.getContext\s*\(\s*['"](?:webgl2?|experimental-webgl|webgpu)['"]|\.requestPointerLock\s*\(|navigator\.getGamepads\s*\(/i.test(
      allScriptCode
    );
  if (hasEngineCdnOrImportMap || hasEngineRuntimeCall || hasWebGlOrPointerLock) {
    return true;
  }

  // 2. Check for static <canvas> or dynamic document.createElement('canvas')
  const canvasTags = Array.from(markupOnly.matchAll(/<canvas\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)).map(
    (m) => m[1] || ''
  );
  const hasDynamicCanvas =
    /createElement\s*\(\s*['"]canvas['"]\s*\)|\bnew\s+OffscreenCanvas\s*\(/i.test(allScriptCode);
  if (canvasTags.length === 0 && !hasDynamicCanvas) {
    return false;
  }

  // Exclude pure charting libraries when no game engine / fullscreen canvas stage is present
  const isChartOnly =
    /\bnew\s+Chart\s*\(|\becharts\.init\s*\(|\bnew\s+ApexCharts\s*\(/i.test(allScriptCode) &&
    !/\brequestAnimationFrame\s*\(/i.test(allScriptCode);
  if (isChartOnly) {
    return false;
  }

  // Check fullscreen / viewport-filling canvas CSS or window.innerWidth/innerHeight sizing
  const hasWindowSizedCanvasJs =
    /\.width\s*=\s*(?:window\.)?innerWidth\b[\s\S]{0,160}\.height\s*=\s*(?:window\.)?innerHeight\b|\.height\s*=\s*(?:window\.)?innerHeight\b[\s\S]{0,160}\.width\s*=\s*(?:window\.)?innerWidth\b/i.test(
      allScriptCode
    );
  if (hasWindowSizedCanvasJs) {
    return true;
  }

  let hasFullscreenCanvasCss = false;
  let hasRootOverflowHidden = false;
  const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
  let rm: RegExpExecArray | null;
  while ((rm = ruleRe.exec(topLevelCss)) !== null) {
    const sel = (rm[1] || '').trim();
    const decls = rm[2] || '';
    if (/(?:^|,|\s)(?:html|body)(?:\s|,|$)/i.test(sel) && /\boverflow\s*:\s*hidden\b/i.test(decls)) {
      hasRootOverflowHidden = true;
    }
    if (/(?:^|,|\s)(?:canvas|#game[a-z0-9_-]*|\.game[a-z0-9_-]*)(?:\s|,|:|$)/i.test(sel)) {
      const fullViewportDims =
        /\bwidth\s*:\s*100(?:vw|%)\b/i.test(decls) &&
        /\bheight\s*:\s*100(?:d?vh|svh|%)\b/i.test(decls);
      const fixedFullBleed =
        /\bposition\s*:\s*(?:fixed|absolute)\b/i.test(decls) &&
        (/\binset\s*:\s*0(?:px)?\b/i.test(decls) ||
          (/\btop\s*:\s*0\b/i.test(decls) &&
            /\bleft\s*:\s*0\b/i.test(decls) &&
            (/\bright\s*:\s*0\b/i.test(decls) || /\bwidth\s*:\s*100(?:vw|%)\b/i.test(decls)) &&
            (/\bbottom\s*:\s*0\b/i.test(decls) || /\bheight\s*:\s*100(?:d?vh|%)\b/i.test(decls))));
      if (fullViewportDims || fixedFullBleed) {
        hasFullscreenCanvasCss = true;
      }
    }
  }
  for (const attrs of canvasTags) {
    const styleM = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const inlineStyle = styleM?.[1] ?? styleM?.[2] ?? '';
    const clsM = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const cls = clsM?.[1] ?? clsM?.[2] ?? '';
    if (
      (/\bwidth\s*:\s*100vw\b/i.test(inlineStyle) && /\bheight\s*:\s*100d?vh\b/i.test(inlineStyle)) ||
      (/\binset-0\b/.test(cls) && /\b(?:fixed|absolute)\b/.test(cls)) ||
      (/\bw-screen\b/.test(cls) && /\bh-(?:screen|dvh)\b/.test(cls))
    ) {
      hasFullscreenCanvasCss = true;
    }
  }
  if (hasFullscreenCanvasCss) {
    return true;
  }

  // Check fixed-stage / board game canvas (<canvas width="800" height="600">, <canvas width="400" height="400">, or game id/class) + loop / input / locked viewport
  let hasStageSizedCanvas = false;
  let hasCompactPlayableCanvas = false;
  let hasGameNamedCanvas = false;
  for (const attrs of canvasTags) {
    const wm = /\bwidth\s*=\s*["']?(\d+)(?:px)?["']?/i.exec(attrs);
    const hm = /\bheight\s*=\s*["']?(\d+)(?:px)?["']?/i.exec(attrs);
    const w = wm ? Number(wm[1]) : 0;
    const h = hm ? Number(hm[1]) : 0;
    if (w >= 480 && h >= 270) {
      hasStageSizedCanvas = true;
    }
    if (w >= 280 && h >= 240) {
      hasCompactPlayableCanvas = true;
    }
    if (/\b(?:id|class)\s*=\s*["'][^"']*(?:game|arena|board|stage|viewport|arcade)[^"']*["']/i.test(attrs)) {
      hasGameNamedCanvas = true;
    }
  }

  const hasRafLoop = /\brequestAnimationFrame\s*\(/i.test(allScriptCode);
  const hasGameControlOrStateSignals =
    /addEventListener\s*\(\s*['"](?:keydown|keyup)['"]|\b(?:ArrowLeft|ArrowRight|ArrowUp|ArrowDown|KeyW|KeyA|KeyS|KeyD)\b|\b(?:gameLoop|gameState|gameOver|highScore|requestFullscreen|webkitRequestFullscreen|player|enemies|projectiles|sprites|collision|snake|tetris|board|gridSize|tileSize)\b/i.test(
      allScriptCode
    );
  const has2dRenderAndTimerOrInput =
    /\.getContext\s*\(\s*['"]2d['"]/.test(allScriptCode) &&
    /\.clearRect\s*\(/.test(allScriptCode) &&
    (/\b(?:setInterval|setTimeout)\s*\(/.test(allScriptCode) ||
      hasGameControlOrStateSignals ||
      /addEventListener\s*\(\s*['"](?:pointerdown|mousedown|click|touchstart)['"]/.test(
        allScriptCode
      ));
  const hasHeavyDocumentTablesOrForms = /<table\b/i.test(markupOnly);

  if (
    !hasHeavyDocumentTablesOrForms &&
    ((hasStageSizedCanvas && (hasRafLoop || hasRootOverflowHidden || hasGameControlOrStateSignals)) ||
      (hasCompactPlayableCanvas && (hasRafLoop || hasGameControlOrStateSignals || has2dRenderAndTimerOrInput)) ||
      (hasRootOverflowHidden && hasRafLoop) ||
      (hasGameNamedCanvas && (hasRafLoop || hasGameControlOrStateSignals || has2dRenderAndTimerOrInput)))
  ) {
    return true;
  }

  return false;
}

function classifyDesktopViewportSignals(
  rawProject: PrototypeNaturalViewportInput,
  filePath?: string
): { hardDesktop: boolean; softDesktop: boolean } {
  const wf = resolveWireframeConfig(
    rawProject.productGraph?.wireframeTemplateSlug || 'wireframe-sketch',
    rawProject.productGraph?.wireframeConfig
  );
  if (wf.requestedDevice === 'desktop' || wf.effectiveDevice === 'desktop') {
    return { hardDesktop: true, softDesktop: false };
  }
  const protoSlug = (rawProject.productGraph?.prototypeTemplateSlug || '').toLowerCase();
  if (wf.effectiveDevice === 'mobile' || protoSlug.includes('mobile')) {
    return { hardDesktop: false, softDesktop: false };
  }

  const files = rawProject.files || {};
  const entryFp = resolveEntryScreenFilePath(rawProject);
  const targetFp = filePath && files[filePath] ? filePath : entryFp;
  const html =
    files[targetFp] ||
    Object.values(files).find((v) => typeof v === 'string' && v.trim().length > 0) ||
    '';

  if (html) {
    // Evaluate targetFp's own mobile-shell signals rather than letting another screen's mobile shell contaminate targetFp
    const targetSignals = inspectSingleScreenViewportSignals(html);
    if (!targetSignals.hasWideDesktopLayout && targetSignals.narrowShellPx !== undefined) {
      return { hardDesktop: false, softDesktop: false };
    }

    const noComments = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    // 1. Explicit numeric desktop <meta name="viewport" content="width=1280">
    const vpMetaRe = /<meta\b[^>]*\bname\s*=\s*["']viewport["'][^>]*>/gi;
    let vpm: RegExpExecArray | null;
    while ((vpm = vpMetaRe.exec(noComments)) !== null) {
      const contentM = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(vpm[0]);
      const content = contentM?.[1] ?? contentM?.[2] ?? '';
      if (content && !/\bwidth\s*=\s*device-width\b/i.test(content)) {
        const numW = /\bwidth\s*=\s*(\d{3,5})\b/i.exec(content);
        if (numW && Number(numW[1]) >= 768) {
          return { hardDesktop: true, softDesktop: false };
        }
      }
    }

    const styleBlocks: string[] = [];
    const styleRe = /<style\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)(?:<\/style\s*>|$)/gi;
    let sm: RegExpExecArray | null;
    while ((sm = styleRe.exec(noComments)) !== null) {
      styleBlocks.push(sm[1] || '');
    }
    const css = stripCssComments(styleBlocks.join('\n'));
    const topLevelCss = stripConditionalCssAtBlocks(css);

    // Check whether the page authors responsive mobile breakpoints (max-width <= 768px) or mobile-first Tailwind responsive expansion
    let hasMobileMaxWidthMedia = false;
    const maxMediaRe = /@media[^{]*\(\s*max-width\s*:\s*(\d+(?:\.\d+)?)\s*(px|rem|em)\s*\)/gi;
    let mwm: RegExpExecArray | null;
    while ((mwm = maxMediaRe.exec(css)) !== null) {
      const unit = (mwm[2] || 'px').toLowerCase();
      const px = unit === 'px' ? Number(mwm[1]) : Number(mwm[1]) * 16;
      if (px > 0 && px <= 768) {
        hasMobileMaxWidthMedia = true;
        break;
      }
    }
    const { candidates, hasResponsiveTailwindExpansion } = inspectBodyRootCandidates(noComments);
    let hasMinWidthDesktopMedia = false;
    const minMediaRe = /@media[^{]*\(\s*min-width\s*:\s*(\d+(?:\.\d+)?)\s*(px|rem|em)\s*\)/gi;
    let minM: RegExpExecArray | null;
    while ((minM = minMediaRe.exec(css)) !== null) {
      const unit = (minM[2] || 'px').toLowerCase();
      const px = unit === 'px' ? Number(minM[1]) : Number(minM[1]) * 16;
      if (px > 0 && px <= 1024) {
        hasMinWidthDesktopMedia = true;
        break;
      }
    }
    const hasResponsiveMobileRules =
      hasMobileMaxWidthMedia || hasResponsiveTailwindExpansion || hasMinWidthDesktopMedia;

    // 2. Inspect top-level CSS rules for explicit desktop min-width lock, viewport-locked desktop workbench, or un-collapsed multi-pane desktop layout
    const rootVars = new Map<string, number>();
    const varRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+)/g;
    let vmMatch: RegExpExecArray | null;
    while ((vmMatch = varRe.exec(topLevelCss)) !== null) {
      const pxVal = parseCssLengthToPx(vmMatch[2] || '', rootVars);
      if (pxVal !== undefined) rootVars.set(vmMatch[1], pxVal);
    }

    let hasViewportLockedWorkbench = false;
    let hasUncollapsedWideDesktopRule = false;
    const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
    let rm: RegExpExecArray | null;
    while ((rm = ruleRe.exec(topLevelCss)) !== null) {
      const sel = (rm[1] || '').trim();
      const decls = rm[2] || '';
      const isOverlayPos = /\bposition\s*:\s*(?:fixed|absolute)\b/i.test(decls);
      const isRootOrShell =
        /(?:^|,|\s)(?:html|body|main|#app|#root)(?:\s|,|$)/i.test(sel) ||
        selectorMatchesBodyOrRootCandidates(sel, candidates);

      if (!isOverlayPos && isRootOrShell) {
        const minW = /(?:^|;|\s)min-width\s*:\s*([^;{}]+)/i.exec(decls);
        if (minW) {
          const minPx = parseCssLengthToPx(minW[1] || '', rootVars);
          if (minPx !== undefined && minPx >= 680) {
            return { hardDesktop: true, softDesktop: false };
          }
        }
        const fixedW = /(?:^|;|\s)width\s*:\s*([^;{}]+)/i.exec(decls);
        if (fixedW) {
          const wPx = parseCssLengthToPx(fixedW[1] || '', rootVars);
          if (wPx !== undefined && wPx >= 768) {
            return { hardDesktop: true, softDesktop: false };
          }
        }
      }

      if (
        /(?:^|,|\s)(?:html|body|#app|#root)(?:\s|,|$)/i.test(sel) &&
        /\boverflow\s*:\s*hidden\b/i.test(decls) &&
        /\b(?:height|min-height)\s*:\s*100(?:d?vh|svh|%)\b/i.test(decls)
      ) {
        hasViewportLockedWorkbench = true;
      }

      if (!isOverlayPos && !hasResponsiveMobileRules) {
        const gridColsM = /(?:^|;|\s)grid-template-columns\s*:\s*([^;{}]+)/i.exec(decls);
        if (gridColsM) {
          const rawCols = (gridColsM[1] || '').trim();
          const repeatM = /\brepeat\s*\(\s*(\d+)\s*,/i.exec(rawCols);
          if (repeatM && Number(repeatM[1]) >= 3) {
            hasUncollapsedWideDesktopRule = true;
          } else if (!/\bauto-(?:fit|fill)\b/i.test(rawCols)) {
            const topTracks = rawCols
              .replace(/\([^)]*\)/g, '1fr')
              .split(/\s+/)
              .filter(Boolean);
            if (topTracks.length >= 3) {
              hasUncollapsedWideDesktopRule = true;
            } else if (topTracks.length === 2) {
              // 2-column desktop sidebar + main shell (e.g. `260px 1fr` or `1fr 320px`) vs mobile 2-up (`1fr 1fr`)
              for (const tr of topTracks) {
                const trPx = parseCssLengthToPx(tr, rootVars);
                if (trPx !== undefined && trPx >= 180) {
                  hasUncollapsedWideDesktopRule = true;
                  break;
                }
              }
            }
          }
        }
      }
    }

    for (const el of candidates) {
      if (!el.inlineStyle || /\bposition\s*:\s*(?:fixed|absolute)\b/i.test(el.inlineStyle)) {
        continue;
      }
      const inlineMinW = /(?:^|;|\s)min-width\s*:\s*([^;]+)/i.exec(el.inlineStyle);
      if (inlineMinW) {
        const minPx = parseCssLengthToPx(inlineMinW[1] || '', rootVars);
        if (minPx !== undefined && minPx >= 680) return { hardDesktop: true, softDesktop: false };
      }
      const inlineFixedW = /(?:^|;|\s)width\s*:\s*([^;]+)/i.exec(el.inlineStyle);
      if (inlineFixedW) {
        const wPx = parseCssLengthToPx(inlineFixedW[1] || '', rootVars);
        if (wPx !== undefined && wPx >= 768) return { hardDesktop: true, softDesktop: false };
      }
    }

    if (hasViewportLockedWorkbench && !hasResponsiveMobileRules) {
      return { hardDesktop: true, softDesktop: false };
    }
    if (hasUncollapsedWideDesktopRule && !hasResponsiveMobileRules) {
      return { hardDesktop: false, softDesktop: true };
    }
  }

  // 3. Explicit desktop-only / PC-only / big-screen brief or screen metadata (without mobile/responsive dual intent)
  const targetScreen = (rawProject.productGraph?.screens || []).find((s) => s.filePath === targetFp);
  const contextText = [
    rawProject.productGraph?.brief || '',
    targetScreen?.title || '',
    targetScreen?.purpose || '',
  ].join(' ');
  const hasExplicitDesktopIntent =
    /(?:桌面端|PC\s*端|电脑端|桌面版|桌面工作台|桌面应用|大屏(?:数据|看板|驾驶舱|可视化|监控)|Web\s*端?后台|\bdesktop[-\s]*(?:first|only|app|workbench|ide|cockpit)\b|\bpc\s+(?:game|only|app)\b|桌面游戏|网页游戏)/i.test(
      contextText
    );
  const hasMobileOrResponsiveIntent =
    /(?:移动端|手机端?|小程序|H5|双端|多端|跨端|响应式|自适应手机|\bmobile\b|\bresponsive\b|\bios\b|\bandroid\b)/i.test(
      contextText
    );
  if (hasExplicitDesktopIntent && !hasMobileOrResponsiveIntent) {
    return { hardDesktop: true, softDesktop: false };
  }

  return { hardDesktop: false, softDesktop: false };
}

/**
 * Detects whether a prototype project / target screen prioritizes a wide desktop viewport
 * (via explicit `wireframeConfig.device = 'desktop'`, desktop-locked `<meta name="viewport">`,
 * non-responsive base CSS `min-width` / fixed desktop shell / viewport-locked desktop workbench,
 * uncollapsed desktop multi-pane / fixed-sidebar grid, or explicit desktop-only brief intent).
 */
export function isDesktopFirstPrototypeViewport(
  rawProject: PrototypeNaturalViewportInput,
  filePath?: string
): boolean {
  const res = classifyDesktopViewportSignals(rawProject, filePath);
  return res.hardDesktop || res.softDesktop;
}

/**
 * Determines whether the post-generation hidden `390x844` narrow-screen mobile overflow self-healing
 * probe should run on `filePath`. Skips the 390px rewrite probe when:
 * - the screen is a fullscreen / stage-dominant `<canvas>` or WebGL game (`Phaser`, `PixiJS`, `Three.js`, etc.), or
 * - the project / screen has an explicit desktop-first viewport lock (`hardDesktop`), or
 * - the screen uses a desktop-first multi-pane / fixed-sidebar layout (`softDesktop`) unless the live preview is explicitly set to `mobile`.
 */
export function shouldRunMobile390FirstFrameProbe(
  rawProject: PrototypeNaturalViewportInput,
  filePath?: string,
  opts?: { activeViewport?: 'desktop' | 'tablet' | 'mobile' }
): boolean {
  const files = rawProject.files || {};
  const entryFp = resolveEntryScreenFilePath(rawProject);
  const targetFp = filePath && files[filePath] ? filePath : entryFp;
  const html = files[targetFp] || '';
  if (!html.trim()) return false;

  // Never force a 390px narrow-screen layout rewrite on fullscreen / engine <canvas> games
  if (isFullscreenOrCanvasGamePrototypeHtml(html)) {
    return false;
  }

  const desktopSignals = classifyDesktopViewportSignals(rawProject, targetFp);
  if (desktopSignals.hardDesktop) {
    return false;
  }

  if (opts?.activeViewport === 'mobile') {
    return true;
  }

  if (desktopSignals.softDesktop) {
    return false;
  }

  return true;
}

export interface EditTargetHotkeyCaptureCandidate {
  tagName?: string | null;
  attributes?: Record<string, string> | null;
  capturesHotkeys?: boolean;
  ancestors?: ReadonlyArray<{
    tagName?: string | null;
    attributes?: Record<string, string> | null;
    capturesHotkeys?: boolean;
  }> | null;
}

/**
 * Returns `true` when a Direct Edit target represents a `<canvas>` or an element opted into
 * `[data-hidesign-hotkey-capture="true"]` (including descendants inside such a capture subtree).
 */
export function isEditTargetCanvasOrHotkeyCapture(
  target: EditTargetHotkeyCaptureCandidate | null | undefined
): boolean {
  if (!target) return false;
  if (target.capturesHotkeys) return true;
  if ((target.tagName || '').toUpperCase() === 'CANVAS') return true;
  const captureAttr = target.attributes?.['data-hidesign-hotkey-capture'];
  if (typeof captureAttr === 'string' && captureAttr.trim().toLowerCase() === 'true') {
    return true;
  }
  if (Array.isArray(target.ancestors)) {
    for (const anc of target.ancestors) {
      if (!anc) continue;
      if (anc.capturesHotkeys) return true;
      if ((anc.tagName || '').toUpperCase() === 'CANVAS') return true;
      const ancCaptureAttr = anc.attributes?.['data-hidesign-hotkey-capture'];
      if (typeof ancCaptureAttr === 'string' && ancCaptureAttr.trim().toLowerCase() === 'true') {
        return true;
      }
    }
  }
  return false;
}

export interface HostPrototypeHistoryHotkeyGuardInput {
  defaultPrevented?: boolean;
  editMode: boolean;
  deckMode?: boolean;
  flowCanvasMode?: boolean;
  drawOverlayOpen?: boolean;
  hasOpenModalDialog?: boolean;
  hasPointerLockOrFullscreen?: boolean;
  inManualEditPanel?: boolean;
  inEditableField?: boolean;
  isNonTextInput?: boolean;
  targetTagName?: string | null;
  activeElementTagName?: string | null;
  targetInsideCanvas?: boolean;
  activeElementInsideCanvas?: boolean;
  isCanvasGameHtml?: boolean;
  /** Currently selected Direct Edit target (or its tag/capture metadata) inside the preview iframe. */
  selectedEditTarget?: EditTargetHotkeyCaptureCandidate | null;
  selectedEditTargetTagName?: string | null;
  selectedEditTargetCapturesHotkeys?: boolean;
  /**
   * Whether the latest pointer/selection interaction inside the preview iframe is focused on
   * `<canvas>` / `[data-hidesign-hotkey-capture="true"]` (`true`), on non-canvas HUD/DOM (`false`),
   * or unknown/uninitialized (`undefined`).
   */
  iframeCanvasFocused?: boolean;
}

/**
 * Determines whether the host workspace window's prototype HTML Undo/Redo/Delete/Duplicate
 * shortcut handlers (`Cmd/Ctrl+Z`, `Cmd/Ctrl+Shift+Z`, `Cmd/Ctrl+Y`, `Cmd/Ctrl+D`, `Delete`/`Backspace`)
 * must yield instead of mutating prototype source HTML.
 */
export function shouldSuppressHostPrototypeHistoryHotkey(
  input: HostPrototypeHistoryHotkeyGuardInput
): boolean {
  if (input.defaultPrevented) return true;
  if (input.deckMode || input.flowCanvasMode || input.drawOverlayOpen) return true;
  if (input.hasPointerLockOrFullscreen) return true;
  if (input.hasOpenModalDialog && !input.inManualEditPanel) return true;
  if (input.inEditableField && !input.isNonTextInput && !input.inManualEditPanel) return true;
  if (input.targetInsideCanvas || input.activeElementInsideCanvas) return true;
  const tTag = (input.targetTagName || '').toUpperCase();
  const aTag = (input.activeElementTagName || '').toUpperCase();
  if (tTag === 'CANVAS' || aTag === 'CANVAS') return true;

  const selTag = (
    input.selectedEditTargetTagName ??
    input.selectedEditTarget?.tagName ??
    ''
  ).toUpperCase();
  const isSelectedCanvasOrCapture =
    Boolean(input.selectedEditTargetCapturesHotkeys) ||
    selTag === 'CANVAS' ||
    isEditTargetCanvasOrHotkeyCapture(input.selectedEditTarget);
  if (input.editMode && isSelectedCanvasOrCapture && !input.inManualEditPanel) return true;

  if (tTag === 'IFRAME' || aTag === 'IFRAME') {
    if (!input.editMode) return true;
    if (input.iframeCanvasFocused === true || isSelectedCanvasOrCapture) return true;
    if (input.isCanvasGameHtml) {
      const hasSelectedNonCanvasTarget =
        (Boolean(selTag) || Boolean(input.selectedEditTarget)) && !isSelectedCanvasOrCapture;
      if (!hasSelectedNonCanvasTarget && input.iframeCanvasFocused !== false) {
        return true;
      }
    }
  }
  return false;
}

function findBalancedBraceEnd(code: string, openBraceIdx: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openBraceIdx; i < code.length; i += 1) {
    const ch = code[i];
    const next = code[i + 1];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = code.indexOf('\n', i + 2);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const endComment = code.indexOf('*/', i + 2);
      if (endComment < 0) return -1;
      i = endComment + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface ScopedTemplateAnalysis {
  isSharedDispatchTemplate: boolean;
  scopedHtml: string;
  scopedScript: string;
  activeBranchCode: string;
  markupWithoutScripts: string;
}

/**
 * Isolates the active page's JS render branch when a multi-page prototype shares a unified
 * `<script>` across screens via `const page = "home" | "checkout" | ...` + a page dispatch table
 * (e.g. `{ home: renderHome, checkout: renderCheckout }[page]` or `const views = { home: () => ... }`).
 * Leaves normal single-page scripts completely untouched (`isSharedDispatchTemplate: false`).
 */
function isolateActivePageSharedTemplate(html: string): ScopedTemplateAnalysis {
  const markupWithoutScripts = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  const scriptBlocks: Array<{ full: string; open: string; body: string; close: string }> = [];
  const scriptRe = /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi;
  let sm: RegExpExecArray | null;
  while ((sm = scriptRe.exec(html)) !== null) {
    scriptBlocks.push({
      full: sm[0],
      open: sm[1] || '<script>',
      body: sm[2] || '',
      close: sm[3] || '</script>',
    });
  }
  if (scriptBlocks.length === 0) {
    return {
      isSharedDispatchTemplate: false,
      scopedHtml: html,
      scopedScript: '',
      activeBranchCode: '',
      markupWithoutScripts,
    };
  }

  let isSharedDispatchTemplate = false;
  let activeBranchCode = '';
  const nextScripts: string[] = [];
  let scopedHtml = html;

  for (const sb of scriptBlocks) {
    let body = sb.body;
    const pageVarMatch =
      /(?:^|[;\n\r{])\s*(?:const|let|var)\s+(page|currentPage|pageKey|screenKey|activePage)\s*=\s*(?:"([a-zA-Z0-9_-]+)"|'([a-zA-Z0-9_-]+)')/.exec(
        body
      );
    if (!pageVarMatch) {
      nextScripts.push(body);
      continue;
    }
    const pageKey = pageVarMatch[2] ?? pageVarMatch[3] ?? '';
    if (!pageKey) {
      nextScripts.push(body);
      continue;
    }

    // 1. Named function dispatch table: `{ home: renderHome, checkout: renderCheckout, ... }[page]`
    const fnMapRe = /\{([^{}]{12,600})\}\s*\[\s*[a-zA-Z0-9_$]+\s*\]/g;
    let fm: RegExpExecArray | null;
    const inactiveFnNames = new Set<string>();
    let activeFnName = '';
    while ((fm = fnMapRe.exec(body)) !== null) {
      const entries = Array.from(
        (fm[1] || '').matchAll(
          /(?:["']?([a-zA-Z0-9_-]+)["']?)\s*:\s*([a-zA-Z_$][a-zA-Z0-9_$]*)/g
        )
      );
      if (entries.length >= 2 && entries.some((e) => e[1] === pageKey)) {
        isSharedDispatchTemplate = true;
        for (const e of entries) {
          if (e[1] === pageKey) activeFnName = e[2];
        }
        for (const e of entries) {
          if (e[1] !== pageKey && e[2] !== activeFnName) {
            inactiveFnNames.add(e[2]);
          }
        }
      }
    }

    if (activeFnName) {
      const activeDeclRe = new RegExp(`\\bfunction\\s+${activeFnName}\\s*\\([^)]*\\)\\s*\\{`);
      const adm = activeDeclRe.exec(body);
      if (adm) {
        const braceStart = body.indexOf('{', adm.index);
        const braceEnd = braceStart >= 0 ? findBalancedBraceEnd(body, braceStart) : -1;
        if (braceEnd > braceStart) {
          activeBranchCode += `\n${body.slice(adm.index, braceEnd + 1)}`;
        }
      }
    }

    for (const fnName of inactiveFnNames) {
      const declRe = new RegExp(`\\bfunction\\s+${fnName}\\s*\\([^)]*\\)\\s*\\{`);
      const dm = declRe.exec(body);
      if (!dm) continue;
      const braceStart = body.indexOf('{', dm.index);
      const braceEnd = braceStart >= 0 ? findBalancedBraceEnd(body, braceStart) : -1;
      if (braceEnd > braceStart) {
        body = `${body.slice(0, dm.index)}${body.slice(braceEnd + 1)}`;
      }
    }

    // 2. Object literal inline render map: `const views = { home: () => ..., checkout: () => ... }`
    const objStartRe =
      /\b(?:const|let|var)\s+[a-zA-Z_$][a-zA-Z0-9_$]*\s*=\s*\{/g;
    let om: RegExpExecArray | null;
    while ((om = objStartRe.exec(body)) !== null) {
      const braceStart = body.indexOf('{', om.index);
      const braceEnd = braceStart >= 0 ? findBalancedBraceEnd(body, braceStart) : -1;
      if (braceEnd <= braceStart) continue;
      const inner = body.slice(braceStart + 1, braceEnd);
      // Split top-level object properties by comma at depth 0
      const props: Array<{ key: string; start: number; end: number; text: string }> = [];
      let dBrace = 0;
      let dParen = 0;
      let dBracket = 0;
      let quote: string | null = null;
      let segStart = 0;
      const pushProp = (endIdx: number) => {
        const rawProp = inner.slice(segStart, endIdx);
        const km = /^\s*(?:["']?([a-zA-Z0-9_-]+)["']?)\s*:\s*(?:\(|function\b|[a-zA-Z_$]+\s*=>)/.exec(
          rawProp
        );
        if (km) {
          props.push({ key: km[1], start: segStart, end: endIdx, text: rawProp });
        }
      };
      for (let i = 0; i < inner.length; i += 1) {
        const ch = inner[i];
        if (quote) {
          if (ch === '\\') {
            i += 1;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
          continue;
        }
        if (ch === '{') dBrace += 1;
        else if (ch === '}') dBrace -= 1;
        else if (ch === '(') dParen += 1;
        else if (ch === ')') dParen -= 1;
        else if (ch === '[') dBracket += 1;
        else if (ch === ']') dBracket -= 1;
        else if (ch === ',' && dBrace === 0 && dParen === 0 && dBracket === 0) {
          pushProp(i);
          segStart = i + 1;
        }
      }
      pushProp(inner.length);

      if (props.length >= 2 && props.some((p) => p.key === pageKey)) {
        isSharedDispatchTemplate = true;
        const activeProp = props.find((p) => p.key === pageKey);
        if (activeProp) {
          activeBranchCode += `\n${activeProp.text}`;
          const nextInner = activeProp.text;
          body = `${body.slice(0, braceStart + 1)}${nextInner}${body.slice(braceEnd)}`;
          objStartRe.lastIndex = braceStart + 2 + nextInner.length;
        }
      }
    }

    nextScripts.push(body);
    if (body !== sb.body) {
      scopedHtml = scopedHtml.replace(sb.full, `${sb.open}${body}${sb.close}`);
    }
  }

  return {
    isSharedDispatchTemplate,
    scopedHtml,
    scopedScript: nextScripts.join('\n'),
    activeBranchCode,
    markupWithoutScripts,
  };
}

function isTargetReachableOnScreen(
  fromHtml: string,
  targetFilePath: string,
  scoped: ScopedTemplateAnalysis
): boolean {
  if (!scoped.isSharedDispatchTemplate) return true;

  const baseNoExt = targetFilePath.replace(/\.html$/i, '');
  const matchesTarget = (raw: string): boolean => {
    const clean = raw.trim().split('#')[0].split('?')[0].replace(/^\.?\/+/, '');
    return clean === targetFilePath || clean === baseNoExt || `${clean}.html` === targetFilePath;
  };

  // 1. Check non-hidden static tags in markup
  const staticTagRe =
    /<([a-z0-9-]+)\b([^>]*?(?:\bdata-nav-target|\bhref|\baction|\bformaction)\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*)>/gi;
  const hiddenBridgeIds: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = staticTagRe.exec(scoped.markupWithoutScripts)) !== null) {
    const targetVal = m[3] ?? m[4] ?? '';
    if (!matchesTarget(targetVal)) continue;
    const attrs = m[2] || '';
    const isHidden = /(?:^|\s)hidden(?:\s|=|$)/i.test(attrs);
    if (!isHidden) return true;
    const idMatch = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/i.exec(attrs);
    const id = (idMatch?.[1] ?? idMatch?.[2] ?? idMatch?.[3] ?? '').trim();
    if (id) hiddenBridgeIds.push(id);
  }

  // 2. Check active-page JS string references to targetFilePath (e.g. nav('checkout.html', ...) or HiDesignNav.go('...'))
  const escapedFp = targetFilePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const activeJsTargetRe = new RegExp(`["'\`](?:\\.?\\/+)?${escapedFp}(?:[?#][^"'\`]*)?["'\`]`, 'i');
  const branchOrScript = scoped.activeBranchCode || scoped.scopedScript;
  if (activeJsTargetRe.test(branchOrScript)) {
    return true;
  }

  // 3. If target ONLY exists on a static `hidden` bridge element (e.g. <button id="paid-route" hidden>),
  //    verify whether the bridge ID is reachable from an attribute/action emitted by this page's active branch!
  if (hiddenBridgeIds.length === 0) {
    return activeJsTargetRe.test(scoped.scopedScript);
  }

  const activeSurface = `${scoped.markupWithoutScripts}\n${scoped.activeBranchCode}`;
  for (const bridgeId of hiddenBridgeIds) {
    const escId = bridgeId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const idRefRe = new RegExp(`(?:\\$|getElementById|querySelector)\\s*\\(\\s*["'\`]#?${escId}["'\`]\\s*\\)`);
    const refMatch = idRefRe.exec(scoped.scopedScript);
    if (!refMatch) continue;

    // Collect ONLY true enclosing open-brace block headers containing refMatch.index
    // so closed sibling `if (...) { ... }` blocks above never pollute gate detection.
    const openBlockStarts: number[] = [];
    let quote: string | null = null;
    for (let i = 0; i < refMatch.index; i += 1) {
      const ch = scoped.scopedScript[i];
      const next = scoped.scopedScript[i + 1];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && next === '/') {
        const nl = scoped.scopedScript.indexOf('\n', i + 2);
        if (nl < 0) break;
        i = nl;
        continue;
      }
      if (ch === '/' && next === '*') {
        const endC = scoped.scopedScript.indexOf('*/', i + 2);
        if (endC < 0) break;
        i = endC + 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '{') openBlockStarts.push(i);
      else if (ch === '}' && openBlockStarts.length > 0) openBlockStarts.pop();
    }
    const enclosingHeaders = openBlockStarts
      .map((braceIdx) => scoped.scopedScript.slice(Math.max(0, braceIdx - 140), braceIdx))
      .join('\n');

    const attrGates = Array.from(
      enclosingHeaders.matchAll(/hasAttribute\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)/g)
    );
    if (attrGates.length > 0) {
      const nearestAttr = attrGates[attrGates.length - 1][1];
      if (activeSurface.includes(nearestAttr)) return true;
      continue;
    }
    const actionGates = Array.from(
      enclosingHeaders.matchAll(/\bname\s*===\s*["']([a-zA-Z0-9_-]+)["']/g)
    );
    if (actionGates.length > 0) {
      const actionName = actionGates[actionGates.length - 1][1];
      // Direct action in active branch, or dialog action where openPayment/showModal is triggered by active branch
      const actionInActive = new RegExp(`["'\`]${actionName}["'\`]`).test(scoped.activeBranchCode);
      if (actionInActive) return true;
      // Check if action lives in a shared <dialog> whose opener function is called from an action emitted by activeBranchCode
      if (scoped.markupWithoutScripts.includes(`data-action="${actionName}"`)) {
        let openerName = '';
        const fnDeclRe = /\bfunction\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\([^)]*\)\s*\{/g;
        let fdm: RegExpExecArray | null;
        while ((fdm = fnDeclRe.exec(scoped.scopedScript)) !== null) {
          const bStart = scoped.scopedScript.indexOf('{', fdm.index);
          const bEnd = bStart >= 0 ? findBalancedBraceEnd(scoped.scopedScript, bStart) : -1;
          if (bEnd > bStart && /\.showModal\s*\(/.test(scoped.scopedScript.slice(bStart, bEnd + 1))) {
            openerName = fdm[1];
            break;
          }
        }
        if (openerName) {
          const openerCallRe = new RegExp(
            `name\\s*===\\s*["']([a-zA-Z0-9_-]+)["'][\\s\\S]{0,180}\\b${openerName}\\s*\\(`,
            'g'
          );
          let ocm: RegExpExecArray | null;
          let openerReachable = false;
          while ((ocm = openerCallRe.exec(scoped.scopedScript)) !== null) {
            const triggerAction = ocm[1];
            if (new RegExp(`["'\`]${triggerAction}["'\`]`).test(scoped.activeBranchCode)) {
              openerReachable = true;
              break;
            }
          }
          if (openerReachable) return true;
          continue;
        }
      }
    }
    return true;
  }

  return false;
}

function extractNavTriggerLabelsFromSource(html: string, targetFilePath: string): string[] {
  if (!html) return [];
  const baseNoExt = targetFilePath.replace(/\.html$/i, '');
  const matchesTarget = (raw: string): boolean => {
    const clean = raw.trim().split('#')[0].split('?')[0].replace(/^\.?\/+/, '');
    return clean === targetFilePath || clean === baseNoExt || `${clean}.html` === targetFilePath;
  };
  const visibleLabels: string[] = [];
  const hiddenLabels: string[] = [];
  const seenVisible = new Set<string>();
  const seenHidden = new Set<string>();
  const extractConciseTriggerText = (innerHtml: string, attrs = ''): string => {
    const cleanedInner = (innerHtml || '').replace(
      /<(?:script|style|svg)\b[\s\S]*?<\/(?:script|style|svg)\s*>/gi,
      ' '
    );
    const fullText = cleanedInner
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (fullText.length > 16 && /<[a-z]/i.test(cleanedInner)) {
      const headingMatch =
        /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(cleanedInner) ||
        /<(?:span|div|strong|b|p)\b[^>]*\bclass\s*=\s*(?:"[^"]*\b(?:title|name|heading|cta|btn|action|more)\b[^"]*"|'[^']*\b(?:title|name|heading|cta|btn|action|more)\b[^']*')[^>]*>([\s\S]*?)<\/(?:span|div|strong|b|p)>/i.exec(
          cleanedInner
        ) ||
        /<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/i.exec(cleanedInner);
      if (headingMatch?.[1]) {
        const headingText = headingMatch[1]
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (headingText.length >= 2 && headingText.length <= 22) {
          return headingText;
        }
      }

      const chunks = cleanedInner
        .split(/<[^>]+>/g)
        .map((c) => c.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      if (chunks.length >= 3) {
        for (let idx = 0; idx < chunks.length; idx += 1) {
          const cur = chunks[idx];
          if (cur.length < 2) continue;
          const next = chunks[idx + 1] || '';
          const next2 = chunks[idx + 2] || '';
          const combinedTwo = `${cur}${next}`.replace(/\s+/g, '');
          if (next2 && next2.replace(/\s+/g, '') === combinedTwo && next2.length <= 22) {
            return next2;
          }
          if (
            next &&
            cur.length <= 3 &&
            next.length <= 22 &&
            next.replace(/\s+/g, '').startsWith(cur.replace(/\s+/g, ''))
          ) {
            return next;
          }
          if (cur.length <= 22) {
            return cur;
          }
        }
      }
    }

    if (fullText) {
      return fullText.slice(0, 24);
    }

    if (attrs) {
      const ariaMatch = /\b(?:aria-label|title)\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
      const fallbackAttr = (ariaMatch?.[1] ?? ariaMatch?.[2] ?? '').replace(/\s+/g, ' ').trim();
      if (fallbackAttr) return fallbackAttr.slice(0, 24);
    }
    return '';
  };

  const pushLabel = (
    innerHtml: string,
    isHiddenTag: boolean,
    preferFront = false,
    attrs = ''
  ) => {
    const text = extractConciseTriggerText(innerHtml, attrs);
    if (!text) return;
    const key = text.toLowerCase();
    if (isHiddenTag) {
      if (!seenHidden.has(key)) {
        seenHidden.add(key);
        hiddenLabels.push(text);
      }
    } else if (!seenVisible.has(key)) {
      seenVisible.add(key);
      if (preferFront) visibleLabels.unshift(text);
      else visibleLabels.push(text);
    }
  };
  const tagRe =
    /<(a|button|[a-z0-9-]+)\b([^>]*?(?:\bdata-nav-target|\bhref)\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*)>([\s\S]*?)<\/\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null && visibleLabels.length < 4) {
    if (matchesTarget(m[3] ?? m[4] ?? '')) {
      const attrs = m[2] || '';
      const isHidden = /(?:^|\s)hidden(?:\s|=|$)/i.test(attrs);
      pushLabel(m[5] || '', isHidden, false, attrs);
    }
  }
  if (visibleLabels.length < 3) {
    const navGoTagRe =
      /<(a|button|[a-z0-9-]+)\b([^>]*?\bonclick\s*=\s*(?:"[^"]*?HiDesignNav(?:\?\.|\.)go\(\s*'([^']*)'[^"]*"|'[^']*?HiDesignNav(?:\?\.|\.)go\(\s*"([^"]*)"[^']*')[^>]*)>([\s\S]*?)<\/\1>/gi;
    while ((m = navGoTagRe.exec(html)) !== null && visibleLabels.length < 4) {
      if (matchesTarget(m[3] ?? m[4] ?? '')) {
        const attrs = m[2] || '';
        const isHidden = /(?:^|\s)hidden(?:\s|=|$)/i.test(attrs);
        pushLabel(m[5] || '', isHidden, false, attrs);
      }
    }
  }
  const navHelperRe =
    /\b(?:nav|go|navigate|linkTo)\s*\(\s*(?:"([^"]*)"|'([^']*)')\s*,\s*([^)\n]+)/gi;
  while ((m = navHelperRe.exec(html)) !== null) {
    if (matchesTarget(m[1] ?? m[2] ?? '')) {
      const restArgs = m[3] || '';
      // Split first label expression from optional class/id trailing arguments at top-level comma
      let commaIdx = restArgs.length;
      let quote: string | null = null;
      for (let i = 0; i < restArgs.length; i += 1) {
        const ch = restArgs[i];
        if (quote) {
          if (ch === '\\') i += 1;
          else if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') quote = ch;
        else if (ch === ',') {
          commaIdx = i;
          break;
        }
      }
      const labelExpr = restArgs.slice(0, commaIdx);
      const trailingArgs = restArgs.slice(commaIdx);
      const strMatches = Array.from(labelExpr.matchAll(/(?:"([^"\n]{1,28})"|'([^'\n]{1,28})')/g));
      const candidate =
        strMatches.length > 0
          ? strMatches[strMatches.length - 1][1] ?? strMatches[strMatches.length - 1][2] ?? ''
          : '';
      if (candidate && !/\.html?$/i.test(candidate)) {
        const isPrimaryDefaultCta =
          /\bgo-[a-z0-9_-]+/i.test(trailingArgs) ||
          (/[›→]/.test(candidate) && !/^继续/.test(candidate));
        pushLabel(candidate, false, isPrimaryDefaultCta);
      }
    }
  }

  const merged = visibleLabels.slice(0, 2);
  for (const h of hiddenLabels) {
    if (merged.length >= 2) break;
    if (!seenVisible.has(h.toLowerCase())) {
      merged.push(h);
    }
  }
  return merged;
}

function extractNavTriggerLabels(
  html: string,
  targetFilePath: string,
  scoped?: ScopedTemplateAnalysis
): string[] {
  if (!html) return [];
  if (scoped?.isSharedDispatchTemplate) {
    const fromScoped = extractNavTriggerLabelsFromSource(scoped.scopedHtml, targetFilePath);
    if (fromScoped.length > 0) return fromScoped;
  }
  return extractNavTriggerLabelsFromSource(html, targetFilePath);
}

/**
 * Computes a deterministic multi-column topological layout + cross-screen navigation & broken-link
 * edge graph for the Stage 3 infinite pan/zoom Flow Canvas.
 */
export function analyzePrototypeFlowGraph(
  rawProject: ProjectRecord,
  options?: { viewport?: PrototypeFlowViewportPreset }
): PrototypeFlowGraph {
  const project = normalizeProjectScreens(rawProject);
  const entryFp = resolveEntryScreenFilePath(project);
  const scan = scanPrototypeScreenLinks(project.files);

  const requestedVp = options?.viewport || 'auto';
  const natural = detectPrototypeNaturalViewport(project);
  const effectiveViewport: 'desktop' | 'tablet' | 'mobile' =
    requestedVp === 'auto' ? natural.device : requestedVp;

  const HEADER_H = 38;
  let CARD_W = 420;
  let CARD_H = 310;
  let virtualWidth = 1280;
  let virtualHeight = 830;

  if (effectiveViewport === 'tablet') {
    CARD_W = 360;
    CARD_H = 468;
    virtualWidth = 768;
    virtualHeight = Math.ceil(((CARD_H - HEADER_H) * virtualWidth) / CARD_W);
  } else if (effectiveViewport === 'mobile') {
    virtualWidth = requestedVp === 'mobile' ? 390 : natural.virtualWidth;
    CARD_W = virtualWidth <= 420 ? 296 : 312;
    CARD_H = virtualWidth <= 420 ? 576 : 524;
    virtualHeight = Math.ceil(((CARD_H - HEADER_H) * virtualWidth) / CARD_W);
  }

  const GHOST_H = 196;
  const COL_GAP = effectiveViewport === 'mobile' ? 160 : 180;
  const ROW_GAP = 72;

  const screens = project.productGraph.screens;
  const screenByFp = new Map(screens.map((s) => [s.filePath, s]));
  const scopedByFp = new Map<string, ScopedTemplateAnalysis>();
  for (const scr of screens) {
    scopedByFp.set(scr.filePath, isolateActivePageSharedTemplate(project.files[scr.filePath] || ''));
  }

  // Filter dormant shared-template hidden bridge targets per screen while keeping all active & broken links intact
  const effectiveOutgoingByFp = new Map<string, string[]>();
  const effectiveIncomingByFp = new Map<string, Set<string>>();
  for (const scr of screens) {
    effectiveIncomingByFp.set(scr.filePath, new Set<string>());
  }
  for (const scr of screens) {
    const fromHtml = project.files[scr.filePath] || '';
    const scoped = scopedByFp.get(scr.filePath)!;
    const rawTargets = scan.outgoingByFile[scr.filePath] || [];
    const filtered: string[] = [];
    for (const targetFp of rawTargets) {
      if (!screenByFp.has(targetFp) || targetFp === scr.filePath) continue;
      if (!isTargetReachableOnScreen(fromHtml, targetFp, scoped)) continue;
      filtered.push(targetFp);
      effectiveIncomingByFp.get(targetFp)?.add(scr.filePath);
    }
    effectiveOutgoingByFp.set(scr.filePath, filtered);
  }

  // Collect ghost nodes for broken targets
  const ghostTargets = new Map<string, { incomingFrom: Set<string> }>();
  for (const bl of scan.brokenLinks) {
    const cur = ghostTargets.get(bl.targetFilePath) ?? { incomingFrom: new Set<string>() };
    cur.incomingFrom.add(bl.fromFilePath);
    ghostTargets.set(bl.targetFilePath, cur);
  }

  // BFS column depth starting from entry screen so left-to-right flow reads naturally
  const depthByFp = new Map<string, number>();
  const queue: string[] = [];
  if (screenByFp.has(entryFp)) {
    depthByFp.set(entryFp, 0);
    queue.push(entryFp);
  }
  while (queue.length > 0) {
    const curr = queue.shift()!;
    const currDepth = depthByFp.get(curr) ?? 0;
    for (const next of effectiveOutgoingByFp.get(curr) || []) {
      if (!depthByFp.has(next) && screenByFp.has(next)) {
        depthByFp.set(next, Math.min(5, currDepth + 1));
        queue.push(next);
      }
    }
  }

  // Disconnected screens placed cleanly in columns after entry
  let fallbackCol = depthByFp.size > 0 ? 1 : 0;
  for (const scr of screens) {
    if (!depthByFp.has(scr.filePath)) {
      depthByFp.set(scr.filePath, Math.min(5, fallbackCol));
      fallbackCol = (fallbackCol % 3) + 1;
    }
  }

  // Unfold forward DAG progressions along declared screen order (`entry` < `02` < `03` < `04`...)
  // so header shortcuts (e.g. `01 -> 04` alongside `01 -> 02 -> 03 -> 04`) never trap `04` to the
  // left of `03`, while keeping true hub-and-spoke leaf siblings stacked cleanly in the same column.
  const orderedForwardScreens = [
    ...screens.filter((s) => s.filePath === entryFp),
    ...screens.filter((s) => s.filePath !== entryFp),
  ];
  const orderRankByFp = new Map<string, number>();
  orderedForwardScreens.forEach((s, idx) => orderRankByFp.set(s.filePath, idx));

  for (const uScr of orderedForwardScreens) {
    const u = uScr.filePath;
    const uRank = orderRankByFp.get(u) ?? 0;
    const uCol = depthByFp.get(u) ?? 0;
    for (const v of effectiveOutgoingByFp.get(u) || []) {
      const vRank = orderRankByFp.get(v) ?? 0;
      if (vRank <= uRank) continue;
      const prevVCol = depthByFp.get(v) ?? 0;
      if (uCol + 1 > prevVCol) {
        depthByFp.set(v, Math.min(5, uCol + 1));
      }
    }
  }

  // Ensure any non-entry screen whose ONLY incoming parents now sit at or to the right of its initial
  // column advances to `minParentCol + 1` (e.g. `library (col 3) -> show` places `show` at col 4).
  for (const scr of orderedForwardScreens) {
    if (scr.filePath === entryFp) continue;
    const inc = Array.from(effectiveIncomingByFp.get(scr.filePath) || []);
    if (inc.length === 0) continue;
    const curCol = depthByFp.get(scr.filePath) ?? 1;
    const minParentCol = Math.min(...inc.map((p) => depthByFp.get(p) ?? 0));
    if (minParentCol >= curCol) {
      depthByFp.set(scr.filePath, Math.min(5, minParentCol + 1));
    }
  }

  // Group real screens by column, wrapping any tall overflow columns cleanly
  const maxRealRowsPerCol = effectiveViewport === 'desktop' ? 3 : 2;
  const rawScreenCols = new Map<number, string[]>();
  for (const scr of screens) {
    const c = depthByFp.get(scr.filePath) ?? 0;
    const list = rawScreenCols.get(c) ?? [];
    list.push(scr.filePath);
    rawScreenCols.set(c, list);
  }

  const columns = new Map<number, string[]>();
  let nextLogicalCol = 0;
  for (const origCol of Array.from(rawScreenCols.keys()).sort((a, b) => a - b)) {
    const fps = rawScreenCols.get(origCol) || [];
    const startCol = Math.max(nextLogicalCol, origCol);
    for (let i = 0; i < fps.length; i += 1) {
      const targetCol = startCol + Math.floor(i / maxRealRowsPerCol);
      const list = columns.get(targetCol) ?? [];
      list.push(fps[i]);
      columns.set(targetCol, list);
      depthByFp.set(fps[i], targetCol);
      nextLogicalCol = Math.max(nextLogicalCol, targetCol + 1);
    }
  }

  for (const [ghostFp, info] of ghostTargets.entries()) {
    let maxParentCol = 0;
    for (const parentFp of info.incomingFrom) {
      maxParentCol = Math.max(maxParentCol, depthByFp.get(parentFp) ?? 0);
    }
    const gCol = Math.min(7, maxParentCol + 1);
    const list = columns.get(gCol) ?? [];
    list.push(ghostFp);
    columns.set(gCol, list);
  }

  const nodeHeightOf = (id: string): number => (ghostTargets.has(id) ? GHOST_H : CARD_H);
  const sortedCols = Array.from(columns.keys()).sort((a, b) => a - b);
  const colTotalHeights = new Map<number, number>();
  let maxColHeight = 0;
  for (const colIdx of sortedCols) {
    const ids = columns.get(colIdx) || [];
    const totalH =
      ids.reduce((acc, id) => acc + nodeHeightOf(id), 0) + Math.max(0, ids.length - 1) * ROW_GAP;
    colTotalHeights.set(colIdx, totalH);
    maxColHeight = Math.max(maxColHeight, totalH);
  }

  const BASE_PAD_X = 72;
  const BASE_PAD_Y = 128;
  const positionById = new Map<string, { x: number; y: number }>();
  sortedCols.forEach((colIdx, visualColOffset) => {
    const ids = columns.get(colIdx) || [];
    const x = BASE_PAD_X + visualColOffset * (CARD_W + COL_GAP);
    const colH = colTotalHeights.get(colIdx) ?? CARD_H;
    let curY = BASE_PAD_Y + Math.round((maxColHeight - colH) / 2);
    for (const id of ids) {
      positionById.set(id, { x, y: curY });
      curY += nodeHeightOf(id) + ROW_GAP;
    }
  });

  const collectEdgeSources = (
    fromFp: string,
    toFp: string,
    fallback: PrototypeFlowEdge['sources'][number]
  ): PrototypeFlowEdge['sources'] => {
    const set = new Set<PrototypeFlowEdge['sources'][number]>();
    for (const lnk of scan.links) {
      if (lnk.fromFilePath === fromFp && lnk.targetFilePath === toFp) {
        set.add(lnk.source);
      }
    }
    return set.size > 0 ? Array.from(set) : [fallback];
  };

  const edges: PrototypeFlowEdge[] = [];
  for (const scr of screens) {
    const fromHtml = project.files[scr.filePath] || '';
    const scoped = scopedByFp.get(scr.filePath);
    for (const targetFp of effectiveOutgoingByFp.get(scr.filePath) || []) {
      if (!screenByFp.has(targetFp) || targetFp === scr.filePath) continue;
      edges.push({
        id: `${scr.filePath}->${targetFp}`,
        fromFilePath: scr.filePath,
        toFilePath: targetFp,
        broken: false,
        sources: collectEdgeSources(scr.filePath, targetFp, 'data-nav-target'),
        triggerLabels: extractNavTriggerLabels(fromHtml, targetFp, scoped),
      });
    }
  }
  for (const bl of scan.brokenLinks) {
    const fromHtml = project.files[bl.fromFilePath] || '';
    const scoped = scopedByFp.get(bl.fromFilePath);
    edges.push({
      id: `broken:${bl.fromFilePath}->${bl.targetFilePath}`,
      fromFilePath: bl.fromFilePath,
      toFilePath: bl.targetFilePath,
      broken: true,
      sources: collectEdgeSources(bl.fromFilePath, bl.targetFilePath, bl.source),
      triggerLabels: extractNavTriggerLabels(fromHtml, bl.targetFilePath, scoped),
    });
  }

  const nodes: PrototypeFlowNode[] = [
    ...screens.map((scr) => {
      const pos = positionById.get(scr.filePath) ?? { x: BASE_PAD_X, y: BASE_PAD_Y };
      const brokenOutgoingCount = scan.brokenLinks.filter(
        (b) => b.fromFilePath === scr.filePath
      ).length;
      const crossPageOutgoingCount = (effectiveOutgoingByFp.get(scr.filePath) || []).length;
      return {
        id: scr.filePath,
        filePath: scr.filePath,
        code: scr.code,
        title: scr.title || scr.filePath.replace(/\.html$/i, ''),
        route: scr.route,
        isEntry: scr.filePath === entryFp,
        isBrokenGhost: false,
        outgoingCount: crossPageOutgoingCount,
        incomingCount: (effectiveIncomingByFp.get(scr.filePath)?.size ?? 0),
        brokenOutgoingCount,
        x: pos.x,
        y: pos.y,
        width: CARD_W,
        height: CARD_H,
        virtualWidth,
        virtualHeight,
      };
    }),
    ...Array.from(ghostTargets.entries()).map(([ghostFp, info], idx) => {
      const pos = positionById.get(ghostFp) ?? {
        x: BASE_PAD_X + CARD_W + COL_GAP,
        y: BASE_PAD_Y,
      };
      return {
        id: ghostFp,
        filePath: ghostFp,
        code: `!${idx + 1}`,
        title: ghostFp.replace(/\.html$/i, ''),
        route: `/${ghostFp.replace(/\.html$/i, '')}`,
        isEntry: false,
        isBrokenGhost: true,
        outgoingCount: 0,
        incomingCount: info.incomingFrom.size,
        brokenOutgoingCount: 0,
        x: pos.x,
        y: pos.y,
        width: CARD_W,
        height: GHOST_H,
        virtualWidth,
        virtualHeight,
      };
    }),
  ];

  return {
    nodes,
    edges,
    brokenLinkCount: scan.brokenLinks.length,
    effectiveViewport,
    virtualWidth,
    virtualHeight,
  };
}
