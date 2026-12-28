import type {
  DesignTweaks,
  ProjectRecord,
  UiLocale,
  WorkspaceBrandAssetRecord,
} from './indexBrowser';
import {
  normalizeProjectScreens,
  resolveEntryScreenFilePath,
  scanPrototypeScreenLinks,
} from './prototypeScreens';
import { resolveWireframeConfig } from './wireframeConfig';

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
    fontRules.push(
      `@font-face { font-family: "${family}"; src: url("${safeUrl}") format("woff2"); font-weight: ${weight}; font-style: ${style}; font-display: swap; }`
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

function inspectFirstBodyRootElement(html: string): {
  tag: string;
  id: string;
  classes: Set<string>;
} | null {
  const withoutRaw = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  const bodyMatch = /<body\b[^>]*>([\s\S]*)/i.exec(withoutRaw);
  const scan = bodyMatch ? bodyMatch[1] : withoutRaw;
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  const skipTags = new Set([
    'script',
    'style',
    'link',
    'meta',
    'noscript',
    'template',
    'dialog',
    'svg',
    'audio',
    'video',
  ]);
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(scan)) !== null) {
    const tag = (m[1] || '').toLowerCase();
    const attrs = m[2] || '';
    if (skipTags.has(tag)) continue;
    if (/\bhidden\b/i.test(attrs)) continue;
    const idMatch = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const classMatch = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const id = (idMatch?.[1] ?? idMatch?.[2] ?? idMatch?.[3] ?? '').trim();
    const rawCls = (classMatch?.[1] ?? classMatch?.[2] ?? classMatch?.[3] ?? '').trim();
    const classes = new Set(rawCls ? rawCls.split(/\s+/).filter(Boolean) : []);
    return { tag, id, classes };
  }
  return null;
}

function selectorMatchesBodyOrFirstRoot(
  rawSelectorGroup: string,
  firstRoot: { tag: string; id: string; classes: Set<string> } | null
): boolean {
  const selectors = rawSelectorGroup
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sel of selectors) {
    const clean = sel.replace(/:+[a-zA-Z0-9_-]+(?:\([^)]*\))?/g, '').trim();
    if (!clean || /[\s>+~]/.test(clean)) {
      // Allow direct `body > .shell` or `html body` forms
      const parts = clean.split(/\s*>\s*|\s+/).filter(Boolean);
      if (parts.length === 2 && (parts[0] === 'html' || parts[0] === 'body')) {
        if (selectorMatchesBodyOrFirstRoot(parts[1], firstRoot)) return true;
      }
      continue;
    }
    if (clean === 'body' || clean === 'html') return true;
    if (!firstRoot) continue;
    if (clean.startsWith('#')) {
      if (firstRoot.id && clean.slice(1) === firstRoot.id) return true;
      continue;
    }
    if (clean.startsWith('.')) {
      const clsNames = clean.split('.').filter(Boolean);
      if (clsNames.length > 0 && clsNames.every((c) => firstRoot.classes.has(c))) return true;
      continue;
    }
    const tagAndRest = /^([a-zA-Z][a-zA-Z0-9-]*)([.#].+)?$/.exec(clean);
    if (tagAndRest && tagAndRest[1].toLowerCase() === firstRoot.tag) {
      const rest = tagAndRest[2] || '';
      if (!rest) {
        if (firstRoot.tag === 'main') return true;
        continue;
      }
      if (rest.startsWith('#') && firstRoot.id === rest.slice(1)) return true;
      if (rest.startsWith('.')) {
        const clsNames = rest.split('.').filter(Boolean);
        if (clsNames.length > 0 && clsNames.every((c) => firstRoot.classes.has(c))) return true;
      }
    }
  }
  return false;
}

/**
 * Detects whether a prototype project naturally targets a narrow mobile portrait shell
 * (via explicit template/wireframe device settings or mobile-only root container CSS such as
 * `body { max-width: 480px }` / `.shell { max-width: 520px; margin: auto }`) vs a wide desktop viewport.
 */
export function detectPrototypeNaturalViewport(
  rawProject: ProjectRecord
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

  if (sampleHtml) {
    const styleBlocks: string[] = [];
    const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
    let sm: RegExpExecArray | null;
    while ((sm = styleRe.exec(sampleHtml)) !== null) {
      styleBlocks.push(sm[1] || '');
    }
    const css = stripCssComments(styleBlocks.join('\n'));
    // Responsive desktop expansion breakpoints indicate a wide-capable web layout
    const hasDesktopMinWidthMedia = /@media[^{]*\(\s*min-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)/gi;
    let hasWideMedia = false;
    let mm: RegExpExecArray | null;
    while ((mm = hasDesktopMinWidthMedia.exec(css)) !== null) {
      if (Number(mm[1]) >= 700) {
        hasWideMedia = true;
        break;
      }
    }

    if (!hasWideMedia) {
      // Strip @media / @keyframes nested blocks so we inspect base root layout rules cleanly
      const topLevelCss = css.replace(/@(?:media|keyframes|supports)\b[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gi, '');
      const firstRoot = inspectFirstBodyRootElement(sampleHtml);
      let hasWideContainerRule = false;
      let detectedNarrowShellPx: number | undefined;

      const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
      let rm: RegExpExecArray | null;
      while ((rm = ruleRe.exec(topLevelCss)) !== null) {
        const selector = (rm[1] || '').trim();
        const decls = rm[2] || '';
        const mwMatch = /(?:^|;|\s)max-width\s*:\s*(\d+(?:\.\d+)?)px\b/i.exec(decls);
        if (!mwMatch) continue;
        const px = Number(mwMatch[1]);
        if (!Number.isFinite(px) || px <= 0) continue;
        const isOverlayPos = /\bposition\s*:\s*(?:fixed|absolute)\b/i.test(decls);
        if (px >= 680 && !isOverlayPos) {
          hasWideContainerRule = true;
          break;
        }
        if (
          px >= 280 &&
          px <= 600 &&
          !isOverlayPos &&
          selectorMatchesBodyOrFirstRoot(selector, firstRoot)
        ) {
          detectedNarrowShellPx =
            detectedNarrowShellPx === undefined ? px : Math.max(detectedNarrowShellPx, px);
        }
      }

      if (!hasWideContainerRule && detectedNarrowShellPx !== undefined) {
        const virtualWidth = Math.round(Math.max(390, Math.min(560, detectedNarrowShellPx)));
        const cardW = virtualWidth <= 420 ? 296 : 312;
        const cardH = virtualWidth <= 420 ? 576 : 524;
        const virtualHeight = Math.ceil(((cardH - 38) * virtualWidth) / cardW);
        return {
          device: 'mobile',
          shellMaxWidthPx: virtualWidth,
          virtualWidth,
          virtualHeight,
        };
      }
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

function extractNavTriggerLabels(html: string, targetFilePath: string): string[] {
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
  const pushLabel = (innerHtml: string, isHiddenTag: boolean) => {
    const text = (innerHtml || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 28);
    if (!text) return;
    const key = text.toLowerCase();
    if (isHiddenTag) {
      if (!seenHidden.has(key)) {
        seenHidden.add(key);
        hiddenLabels.push(text);
      }
    } else if (!seenVisible.has(key)) {
      seenVisible.add(key);
      visibleLabels.push(text);
    }
  };
  const tagRe =
    /<(a|button|[a-z0-9-]+)\b([^>]*?(?:\bdata-nav-target|\bhref)\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*)>([\s\S]*?)<\/\1>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null && visibleLabels.length < 2) {
    if (matchesTarget(m[3] ?? m[4] ?? '')) {
      const attrs = m[2] || '';
      const isHidden = /(?:^|\s)hidden(?:\s|=|$)/i.test(attrs);
      pushLabel(m[5] || '', isHidden);
    }
  }
  if (visibleLabels.length < 2) {
    const navGoTagRe =
      /<(a|button|[a-z0-9-]+)\b([^>]*?\bonclick\s*=\s*(?:"[^"]*?HiDesignNav(?:\?\.|\.)go\(\s*'([^']*)'[^"]*"|'[^']*?HiDesignNav(?:\?\.|\.)go\(\s*"([^"]*)"[^']*')[^>]*)>([\s\S]*?)<\/\1>/gi;
    while ((m = navGoTagRe.exec(html)) !== null && visibleLabels.length < 2) {
      if (matchesTarget(m[3] ?? m[4] ?? '')) {
        const attrs = m[2] || '';
        const isHidden = /(?:^|\s)hidden(?:\s|=|$)/i.test(attrs);
        pushLabel(m[5] || '', isHidden);
      }
    }
  }
  if (visibleLabels.length < 2) {
    const navHelperRe =
      /\b(?:nav|go|navigate|linkTo)\s*\(\s*(?:"([^"]*)"|'([^']*)')\s*,\s*([^,)\n]+)/gi;
    while ((m = navHelperRe.exec(html)) !== null && visibleLabels.length < 2) {
      if (matchesTarget(m[1] ?? m[2] ?? '')) {
        const argExpr = m[3] || '';
        const strMatches = Array.from(argExpr.matchAll(/(?:"([^"\n]{1,28})"|'([^'\n]{1,28})')/g));
        const candidate =
          strMatches.length > 0
            ? strMatches[strMatches.length - 1][1] ?? strMatches[strMatches.length - 1][2] ?? ''
            : '';
        if (candidate && !/\.html?$/i.test(candidate)) {
          pushLabel(candidate, false);
        }
      }
    }
  }
  const merged = [...visibleLabels];
  for (const h of hiddenLabels) {
    if (merged.length >= 2) break;
    if (!seenVisible.has(h.toLowerCase())) {
      merged.push(h);
    }
  }
  return merged;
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
  const COL_GAP = effectiveViewport === 'mobile' ? 148 : 168;
  const ROW_GAP = 72;

  const screens = project.productGraph.screens;
  const screenByFp = new Map(screens.map((s) => [s.filePath, s]));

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
    for (const next of scan.outgoingByFile[curr] || []) {
      if (!depthByFp.has(next) && screenByFp.has(next)) {
        depthByFp.set(next, Math.min(4, currDepth + 1));
        queue.push(next);
      }
    }
  }

  // Disconnected screens placed cleanly in columns after entry
  let fallbackCol = depthByFp.size > 0 ? 1 : 0;
  for (const scr of screens) {
    if (!depthByFp.has(scr.filePath)) {
      depthByFp.set(scr.filePath, Math.min(4, fallbackCol));
      fallbackCol = (fallbackCol % 3) + 1;
    }
  }

  // Unfold forward progressions when >=3 screens collapse into the same BFS column
  // (e.g. shared header nav / tab bar / unified template linking entry directly to all sub-screens)
  const screensByInitialCol = new Map<number, string[]>();
  for (const scr of screens) {
    const c = depthByFp.get(scr.filePath) ?? 0;
    const arr = screensByInitialCol.get(c) ?? [];
    arr.push(scr.filePath);
    screensByInitialCol.set(c, arr);
  }
  for (const [colIdx, colFps] of Array.from(screensByInitialCol.entries()).sort((a, b) => a[0] - b[0])) {
    if (colIdx < 1 || colFps.length < 3) continue;
    const assignedInGroup = new Map<string, number>();
    assignedInGroup.set(colFps[0], colIdx);
    for (let i = 1; i < colFps.length; i += 1) {
      const fp = colFps[i];
      let bestPredCol = -1;
      for (let j = 0; j < i; j += 1) {
        const predFp = colFps[j];
        const predOut = scan.outgoingByFile[predFp] || [];
        if (predOut.includes(fp)) {
          bestPredCol = Math.max(bestPredCol, assignedInGroup.get(predFp) ?? colIdx);
        }
      }
      const nextCol = bestPredCol >= colIdx ? Math.min(6, bestPredCol + 1) : colIdx;
      assignedInGroup.set(fp, nextCol);
      depthByFp.set(fp, nextCol);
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
  const BASE_PAD_Y = 96;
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
    for (const targetFp of scan.outgoingByFile[scr.filePath] || []) {
      if (!screenByFp.has(targetFp) || targetFp === scr.filePath) continue;
      edges.push({
        id: `${scr.filePath}->${targetFp}`,
        fromFilePath: scr.filePath,
        toFilePath: targetFp,
        broken: false,
        sources: collectEdgeSources(scr.filePath, targetFp, 'data-nav-target'),
        triggerLabels: extractNavTriggerLabels(fromHtml, targetFp),
      });
    }
  }
  for (const bl of scan.brokenLinks) {
    const fromHtml = project.files[bl.fromFilePath] || '';
    edges.push({
      id: `broken:${bl.fromFilePath}->${bl.targetFilePath}`,
      fromFilePath: bl.fromFilePath,
      toFilePath: bl.targetFilePath,
      broken: true,
      sources: collectEdgeSources(bl.fromFilePath, bl.targetFilePath, bl.source),
      triggerLabels: extractNavTriggerLabels(fromHtml, bl.targetFilePath),
    });
  }

  const nodes: PrototypeFlowNode[] = [
    ...screens.map((scr) => {
      const pos = positionById.get(scr.filePath) ?? { x: BASE_PAD_X, y: BASE_PAD_Y };
      const brokenOutgoingCount = scan.brokenLinks.filter(
        (b) => b.fromFilePath === scr.filePath
      ).length;
      const crossPageOutgoingCount = (scan.outgoingByFile[scr.filePath] || []).filter(
        (fp) => fp !== scr.filePath
      ).length;
      return {
        id: scr.filePath,
        filePath: scr.filePath,
        code: scr.code,
        title: scr.title || scr.filePath.replace(/\.html$/i, ''),
        route: scr.route,
        isEntry: scr.filePath === entryFp,
        isBrokenGhost: false,
        outgoingCount: crossPageOutgoingCount,
        incomingCount: (scan.incomingByFile[scr.filePath] || []).length,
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
