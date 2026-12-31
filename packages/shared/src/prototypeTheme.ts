import type { DesignTweaks, PrototypeViewState, ThemePolarity } from './index';
import {
  computeContrastOnColor,
  computeContrastRatio,
  isDarkHexColor,
  isValidCssColorInput,
  normalizeToHex6,
  parseTokensCssVars,
  sanitizeCssColor,
} from './designSystemTokens';

export const PROTOTYPE_VIEW_STATES: readonly PrototypeViewState[] = [
  'populated',
  'empty',
  'loading',
  'error',
] as const;

export const THEME_POLARITIES: readonly ThemePolarity[] = ['auto', 'light', 'dark'] as const;

/**
 * Exhaustive list of CSS custom properties managed by the unified tweaks + theme polarity engine.
 * Consumed by both host preview sync and iframe runtime (`inject.ts`) so clearing/resetting
 * overrides restores Design System defaults cleanly with zero stale vars.
 */
export const MANAGED_PREVIEW_TOKEN_KEYS: readonly string[] = [
  '--bg',
  '--surface',
  '--surface-warm',
  '--surface-subtle',
  '--fg',
  '--fg-2',
  '--ink',
  '--muted',
  '--meta',
  '--border',
  '--border-soft',
  '--elev-ring',
  '--elev-raised',
  '--focus-ring',
  '--accent',
  '--accent-on',
  '--accent-hover',
  '--accent-active',
  '--accent-ink',
  '--radius',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--pad-scale',
  '--font',
  '--font-body',
  '--font-display',
  '--font-sans',
  '--font-heading',
  '--font-sign',
  '--font-mono',
  '--mono',
] as const;

export function normalizePrototypeViewState(raw?: string | null): PrototypeViewState {
  if (raw === 'empty' || raw === 'loading' || raw === 'error' || raw === 'populated') {
    return raw;
  }
  return 'populated';
}

export function normalizeThemePolarity(
  raw?: string | null,
  fallbackDarkMode?: boolean
): ThemePolarity {
  if (raw === 'auto' || raw === 'light' || raw === 'dark') {
    return raw;
  }
  return fallbackDarkMode ? 'dark' : 'auto';
}

export function getTweaksThemePolarity(tweaks?: Partial<DesignTweaks> | null): ThemePolarity {
  if (!tweaks) return 'auto';
  if (
    tweaks.themePolarity === 'auto' ||
    tweaks.themePolarity === 'light' ||
    tweaks.themePolarity === 'dark'
  ) {
    return tweaks.themePolarity;
  }
  return tweaks.darkMode ? 'dark' : 'auto';
}

export const DEFAULT_DESIGN_TWEAKS: Readonly<DesignTweaks> = Object.freeze({
  densityScale: 1,
  fontMood: 'design-system',
  darkMode: false,
  themePolarity: 'auto',
});

export interface DesignTweaksPatch {
  accentColor?: string | null;
  radiusPx?: number | null;
  densityScale?: number;
  fontMood?: DesignTweaks['fontMood'];
  customFontDisplay?: string | null;
  customFontDisplayUri?: string | null;
  customFontBody?: string | null;
  customFontBodyUri?: string | null;
  darkMode?: boolean;
  themePolarity?: ThemePolarity | null;
  [extraKey: string]: unknown;
}

const VALID_TWEAK_FONT_MOODS = new Set<DesignTweaks['fontMood']>([
  'design-system',
  'sans',
  'editorial',
  'mono',
  'rounded',
  'artistic',
]);

/**
 * Applies a partial or full `DesignTweaks` patch onto `existing` while cleanly deleting optional
 * override keys (`accentColor`, `radiusPx`, `themePolarity`) whenever they are reset to
 * `undefined`, `null`, or `''` — ensuring in-memory React state, JSON wire serialization, and
 * persisted storage never diverge or resurrect cleared tweaks.
 */
export function applyDesignTweaksPatch(
  existing: Partial<DesignTweaks> | undefined | null,
  patch: DesignTweaksPatch | undefined | null,
  opts?: { replaceOptionalIfOmitted?: boolean }
): DesignTweaks {
  const baseObj =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  const patchObj =
    patch && typeof patch === 'object' && !Array.isArray(patch)
      ? (patch as Record<string, unknown>)
      : {};

  const out: Record<string, unknown> = opts?.replaceOptionalIfOmitted
    ? { ...patchObj }
    : { ...baseObj, ...patchObj };

  for (const [k, v] of Object.entries(out)) {
    if (v === undefined) {
      delete out[k];
    }
  }

  // accentColor (optional non-empty string)
  if ('accentColor' in patchObj) {
    const raw = patchObj.accentColor;
    if (typeof raw === 'string' && raw.trim()) {
      out.accentColor = raw.trim();
    } else {
      delete out.accentColor;
    }
  } else if (opts?.replaceOptionalIfOmitted) {
    delete out.accentColor;
  } else if (typeof out.accentColor === 'string') {
    const trimmed = out.accentColor.trim();
    if (trimmed) out.accentColor = trimmed;
    else delete out.accentColor;
  } else {
    delete out.accentColor;
  }

  // radiusPx (optional finite number)
  if ('radiusPx' in patchObj) {
    const raw = patchObj.radiusPx;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      out.radiusPx = raw;
    } else {
      delete out.radiusPx;
    }
  } else if (opts?.replaceOptionalIfOmitted) {
    delete out.radiusPx;
  } else if (!(typeof out.radiusPx === 'number' && Number.isFinite(out.radiusPx))) {
    delete out.radiusPx;
  }

  // densityScale (required finite number, defaults to 1)
  if (typeof patchObj.densityScale === 'number' && Number.isFinite(patchObj.densityScale)) {
    out.densityScale = patchObj.densityScale;
  } else if (typeof baseObj.densityScale === 'number' && Number.isFinite(baseObj.densityScale)) {
    out.densityScale = baseObj.densityScale;
  } else {
    out.densityScale = 1;
  }

  // fontMood (required enum, defaults to 'design-system')
  if (
    typeof patchObj.fontMood === 'string' &&
    VALID_TWEAK_FONT_MOODS.has(patchObj.fontMood as DesignTweaks['fontMood'])
  ) {
    out.fontMood = patchObj.fontMood;
  } else if (
    typeof baseObj.fontMood === 'string' &&
    VALID_TWEAK_FONT_MOODS.has(baseObj.fontMood as DesignTweaks['fontMood'])
  ) {
    out.fontMood = baseObj.fontMood;
  } else {
    out.fontMood = 'design-system';
  }

  // Optional custom Resource Library font bindings (`customFontDisplay`, `customFontBody`, and URIs)
  for (const fontKey of [
    'customFontDisplay',
    'customFontDisplayUri',
    'customFontBody',
    'customFontBodyUri',
  ] as const) {
    if (fontKey in patchObj) {
      const raw = patchObj[fontKey];
      const cleaned =
        typeof raw === 'string'
          ? raw.replace(/["'\\;\r\n{}]/g, '').trim().slice(0, 96)
          : '';
      if (cleaned) {
        out[fontKey] = cleaned;
      } else {
        delete out[fontKey];
      }
    } else if (opts?.replaceOptionalIfOmitted) {
      delete out[fontKey];
    } else if (typeof out[fontKey] === 'string') {
      const cleaned = String(out[fontKey])
        .replace(/["'\\;\r\n{}]/g, '')
        .trim()
        .slice(0, 96);
      if (cleaned) {
        out[fontKey] = cleaned;
      } else {
        delete out[fontKey];
      }
    } else {
      delete out[fontKey];
    }
  }

  // themePolarity (optional 'auto' | 'light' | 'dark') & darkMode (required boolean)
  if ('themePolarity' in patchObj) {
    const rawPol = patchObj.themePolarity;
    if (rawPol === 'auto' || rawPol === 'light' || rawPol === 'dark') {
      out.themePolarity = rawPol;
    } else {
      delete out.themePolarity;
    }
  } else if (opts?.replaceOptionalIfOmitted) {
    delete out.themePolarity;
  } else if (
    out.themePolarity !== 'auto' &&
    out.themePolarity !== 'light' &&
    out.themePolarity !== 'dark'
  ) {
    delete out.themePolarity;
  }

  if (typeof patchObj.darkMode === 'boolean') {
    out.darkMode = patchObj.darkMode;
    if (!('themePolarity' in patchObj)) {
      if (patchObj.darkMode && out.themePolarity !== 'dark') {
        out.themePolarity = 'dark';
      } else if (!patchObj.darkMode && out.themePolarity === 'dark') {
        out.themePolarity = 'auto';
      }
    }
  } else if (
    'themePolarity' in patchObj &&
    (patchObj.themePolarity === 'auto' ||
      patchObj.themePolarity === 'light' ||
      patchObj.themePolarity === 'dark')
  ) {
    out.darkMode = patchObj.themePolarity === 'dark';
  } else if (typeof baseObj.darkMode === 'boolean') {
    out.darkMode = baseObj.darkMode;
  } else {
    out.darkMode = out.themePolarity === 'dark';
  }

  return out as unknown as DesignTweaks;
}

export function withThemePolarity(tweaks: DesignTweaks, polarity: ThemePolarity): DesignTweaks {
  return applyDesignTweaksPatch(tweaks, {
    themePolarity: polarity,
    darkMode: polarity === 'dark',
  });
}

function resolveCssVarFromMap(
  rawValue: string | undefined,
  vars: Record<string, string>,
  depth = 0
): string | undefined {
  if (!rawValue) return undefined;
  const trimmed = rawValue.trim();
  if (depth > 4 || !trimmed.includes('var(')) return trimmed;
  const match = trimmed.match(/^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^)]+))?\)$/i);
  if (!match) return trimmed;
  const target = vars[match[1].toLowerCase()];
  if (target) return resolveCssVarFromMap(target, vars, depth + 1);
  return match[2]?.trim();
}

/**
 * Extracts CSS custom properties from explicit dark-mode selector blocks inside a Design System's
 * `tokens.css` (e.g. `[data-theme="dark"], [data-mode="dark"] { ... }` in Cloudflare Kumo).
 */
export function parseNativeDarkRuleVars(tokensCss: string | undefined): Record<string, string> {
  if (!tokensCss) return {};
  const out: Record<string, string> = {};
  const stripped = tokensCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const re =
    /(?:^|[}\s])([^\{\}]*(?:\[data-(?:theme|mode)\s*=\s*["']?dark["']?\]|\.dark\b)[^\{\}]*)\{([^}]*)\}/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const body = m[2];
    const declRe = /(--[a-z0-9-]+)\s*:\s*([^;]+)(?:;|$)/gi;
    let d: RegExpExecArray | null;
    while ((d = declRe.exec(body)) !== null) {
      const k = d[1].toLowerCase();
      const v = d[2].trim();
      if (v) out[k] = v;
    }
  }
  return out;
}

export function isDesignSystemNativeDark(tokensCss?: string | null): boolean {
  if (!tokensCss) return false;
  const vars = parseTokensCssVars(tokensCss);
  const bgRaw = resolveCssVarFromMap(vars['--bg'] || vars['--surface'], vars);
  if (!bgRaw) return false;
  return isDarkHexColor(bgRaw);
}

export interface EffectiveThemePolarityInfo {
  /** Requested user polarity setting: auto | light | dark */
  polarity: ThemePolarity;
  /** Whether the active Design System's native `:root` canvas is dark */
  dsIsNativeDark: boolean;
  /** Effective rendered polarity: light | dark */
  effectivePolarity: 'light' | 'dark';
  /** True when user explicitly forced light or dark (emits explicit override CSS) */
  isOverridingPolarity: boolean;
}

export function resolveEffectiveThemePolarity(
  tweaks?: Partial<DesignTweaks> | null,
  tokensCss?: string | null,
  overridePolarity?: ThemePolarity
): EffectiveThemePolarityInfo {
  const polarity = overridePolarity ?? getTweaksThemePolarity(tweaks);
  const dsIsNativeDark = isDesignSystemNativeDark(tokensCss);
  const effectivePolarity: 'light' | 'dark' =
    polarity === 'auto' ? (dsIsNativeDark ? 'dark' : 'light') : polarity;
  return {
    polarity,
    dsIsNativeDark,
    effectivePolarity,
    isOverridingPolarity: polarity === 'light' || polarity === 'dark',
  };
}

function hex6ToRgb(hex6: string): [number, number, number] {
  const h = hex6.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function rgbToHex6(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return `#${clamp(r).toString(16).padStart(2, '0')}${clamp(g).toString(16).padStart(2, '0')}${clamp(b).toString(16).padStart(2, '0')}`;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

function hslToHex6(hDeg: number, sFrac: number, lFrac: number): string {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = Math.max(0, Math.min(1, sFrac));
  const l = Math.max(0, Math.min(1, lFrac));
  if (s === 0) {
    const v = Math.round(l * 255);
    return rgbToHex6(v, v, v);
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return rgbToHex6(
    hue2rgb(h + 1 / 3) * 255,
    hue2rgb(h) * 255,
    hue2rgb(h - 1 / 3) * 255
  );
}

/**
 * Ensures an accent color remains legible on dark surfaces (WCAG >= 4.5:1) by lifting dark
 * accents (e.g. charcoal #181715 or deep navy) while preserving brand hue.
 */
export function adaptAccentForPolarity(
  rawAccent: string,
  targetPolarity: 'light' | 'dark',
  canvasBg: string
): { accent: string; accentOn: '#111111' | '#ffffff'; adjusted: boolean } {
  const safeAccent = isValidCssColorInput(rawAccent) ? rawAccent.trim() : '';
  if (!safeAccent) {
    const fallback = targetPolarity === 'dark' ? '#60a5fa' : '#2563eb';
    return { accent: fallback, accentOn: computeContrastOnColor(fallback), adjusted: false };
  }
  const ratio = computeContrastRatio(safeAccent, canvasBg);
  const minRatio = targetPolarity === 'dark' ? 4.2 : 3.4;
  if (ratio !== null && ratio >= minRatio) {
    return {
      accent: safeAccent,
      accentOn: computeContrastOnColor(safeAccent),
      adjusted: false,
    };
  }

  const hex6 = normalizeToHex6(safeAccent, targetPolarity === 'dark' ? '#60a5fa' : '#2563eb');
  const [r, g, b] = hex6ToRgb(hex6);
  const [h, s, l] = rgbToHsl(r, g, b);

  // Near-achromatic accent (e.g. near-black brand ink used as accent) flips cleanly across polarity
  if (s < 0.1) {
    const flipped = targetPolarity === 'dark' ? '#f2f2f4' : '#18181b';
    return {
      accent: flipped,
      accentOn: computeContrastOnColor(flipped),
      adjusted: true,
    };
  }

  if (targetPolarity === 'dark') {
    let nextL = Math.max(l, 0.56);
    const nextS = Math.min(0.92, Math.max(s, 0.52));
    let candidate = hslToHex6(h, nextS, nextL);
    for (let step = 0; step < 12; step += 1) {
      const rNow = computeContrastRatio(candidate, canvasBg);
      if (rNow !== null && rNow >= 4.5) break;
      nextL = Math.min(0.86, nextL + 0.04);
      candidate = hslToHex6(h, nextS, nextL);
    }
    return {
      accent: candidate,
      accentOn: computeContrastOnColor(candidate),
      adjusted: true,
    };
  }

  // Light polarity: darken overly neon/bright accents (e.g. ClickHouse #faff69, Spotify/Shopify neon)
  let nextL = Math.min(l, 0.44);
  const nextS = Math.min(0.9, Math.max(s * 0.92, 0.48));
  let candidate = hslToHex6(h, nextS, nextL);
  for (let step = 0; step < 12; step += 1) {
    const rNow = computeContrastRatio(candidate, canvasBg);
    if (rNow !== null && rNow >= 4.5) break;
    nextL = Math.max(0.22, nextL - 0.04);
    candidate = hslToHex6(h, nextS, nextL);
  }
  return {
    accent: candidate,
    accentOn: computeContrastOnColor(candidate),
    adjusted: true,
  };
}

function buildDarkPolarityTokens(
  dsVars: Record<string, string>,
  nativeDarkVars: Record<string, string>,
  dsIsNativeDark: boolean
): Record<string, string> {
  const hasNativeDarkBlock = Object.keys(nativeDarkVars).length >= 3;
  const pick = (key: string, fallback: string): string => {
    if (hasNativeDarkBlock && nativeDarkVars[key]) {
      return resolveCssVarFromMap(nativeDarkVars[key], { ...dsVars, ...nativeDarkVars }) || fallback;
    }
    if (dsIsNativeDark && dsVars[key]) {
      return resolveCssVarFromMap(dsVars[key], dsVars) || fallback;
    }
    return fallback;
  };

  // Detect warm neutral light themes (e.g. Claude / Editorial / Cursor / Brutalism) to keep subtle warmth in dark mode
  const rawBg = resolveCssVarFromMap(dsVars['--bg'], dsVars);
  let isWarmLight = false;
  if (!dsIsNativeDark && rawBg && isValidCssColorInput(rawBg)) {
    const [r, g, b] = hex6ToRgb(normalizeToHex6(rawBg, '#ffffff'));
    if (r - b >= 8 && g >= b) isWarmLight = true;
  }

  const bg = pick('--bg', isWarmLight ? '#161513' : '#121316');
  const surface = pick('--surface', isWarmLight ? '#1e1d1a' : '#1a1b20');
  const surfaceWarm = pick('--surface-warm', isWarmLight ? '#262420' : '#21232a');
  const surfaceSubtle = pick(
    '--surface-subtle',
    hasNativeDarkBlock && nativeDarkVars['--surface-warm']
      ? surfaceWarm
      : isWarmLight
        ? '#23211d'
        : '#1f2127'
  );
  const fg = pick('--fg', isWarmLight ? '#f4f3ef' : '#f4f4f6');
  const fg2 = pick('--fg-2', isWarmLight ? '#d8d6cf' : '#d4d6dc');
  const muted = pick('--muted', isWarmLight ? '#a6a39a' : '#9ca3af');
  const meta = pick('--meta', isWarmLight ? '#8c8980' : '#7d8594');
  const border = pick('--border', 'rgba(255, 255, 255, 0.14)');
  const borderSoft = pick('--border-soft', 'rgba(255, 255, 255, 0.08)');
  const elevRing = pick('--elev-ring', `0 0 0 1px ${border}`);
  const elevRaised = pick(
    '--elev-raised',
    '0 1px 2px rgba(0, 0, 0, 0.36), 0 8px 24px rgba(0, 0, 0, 0.42)'
  );

  return {
    '--bg': bg,
    '--surface': surface,
    '--surface-warm': surfaceWarm,
    '--surface-subtle': surfaceSubtle,
    '--fg': fg,
    '--fg-2': fg2,
    '--ink': fg,
    '--muted': muted,
    '--meta': meta,
    '--border': border,
    '--border-soft': borderSoft,
    '--elev-ring': elevRing,
    '--elev-raised': elevRaised,
  };
}

function buildLightPolarityTokens(
  dsVars: Record<string, string>,
  dsIsNativeDark: boolean
): Record<string, string> {
  const pick = (key: string, fallback: string): string => {
    if (!dsIsNativeDark && dsVars[key]) {
      return resolveCssVarFromMap(dsVars[key], dsVars) || fallback;
    }
    return fallback;
  };

  const bg = pick('--bg', '#ffffff');
  const surface = pick('--surface', '#f7f7f8');
  const surfaceWarm = pick('--surface-warm', '#f1f1f4');
  const surfaceSubtle = pick('--surface-subtle', '#eceef2');
  const fg = pick('--fg', '#141518');
  const fg2 = pick('--fg-2', '#2c2f36');
  const muted = pick('--muted', '#636874');
  const meta = pick('--meta', '#7c8290');
  const border = pick('--border', 'rgba(20, 21, 24, 0.12)');
  const borderSoft = pick('--border-soft', 'rgba(20, 21, 24, 0.06)');
  const elevRing = pick('--elev-ring', `0 0 0 1px ${border}`);
  const elevRaised = pick(
    '--elev-raised',
    '0 1px 2px rgba(15, 23, 42, 0.05), 0 8px 24px rgba(15, 23, 42, 0.07)'
  );

  return {
    '--bg': bg,
    '--surface': surface,
    '--surface-warm': surfaceWarm,
    '--surface-subtle': surfaceSubtle,
    '--fg': fg,
    '--fg-2': fg2,
    '--ink': fg,
    '--muted': muted,
    '--meta': meta,
    '--border': border,
    '--border-soft': borderSoft,
    '--elev-ring': elevRing,
    '--elev-raised': elevRaised,
  };
}

export interface BuildExplicitTweaksOptions {
  /**
   * Set `true` when the project's active Design System was switched (or the active Custom Design
   * System was edited) AFTER the existing Stage 3 prototype HTML screens were generated.
   * Emits the active Design System's resolved `:root` tokens + cross-prototype semantic aliases
   * into the post-author override layer so switching Design Systems immediately updates colors,
   * surfaces, borders, radii, typography, and `color-scheme` without clobbering un-switched screens.
   */
  designSystemOverride?: boolean;
}

/**
 * Computes a WCAG AA text-legible (>= 4.5:1 against `canvasBg`) accent ink color while preserving
 * brand hue — used for `--accent-ink` / `--brand-ink` / `--primary-ink` and remapped accent text
 * tokens (such as Duolingo `--green` or Ant `--blue`) when switching Design Systems.
 */
export function computeContrastSafeAccentInk(
  rawAccent: string,
  targetPolarity: 'light' | 'dark',
  canvasBg: string
): string {
  const safeAccent = isValidCssColorInput(rawAccent) ? rawAccent.trim() : '';
  const safeBg = isValidCssColorInput(canvasBg)
    ? canvasBg.trim()
    : targetPolarity === 'dark'
      ? '#121316'
      : '#ffffff';
  if (!safeAccent) {
    return targetPolarity === 'dark' ? '#60a5fa' : '#2563eb';
  }
  const ratio = computeContrastRatio(safeAccent, safeBg);
  if (ratio !== null && ratio >= 4.5) {
    return safeAccent;
  }

  const hex6 = normalizeToHex6(safeAccent, targetPolarity === 'dark' ? '#60a5fa' : '#2563eb');
  const [r, g, b] = hex6ToRgb(hex6);
  const [h, s, l] = rgbToHsl(r, g, b);

  if (s < 0.1) {
    return targetPolarity === 'dark' ? '#f2f2f4' : '#18181b';
  }

  if (targetPolarity === 'dark') {
    let nextL = Math.max(l, 0.56);
    const nextS = Math.min(0.92, Math.max(s, 0.5));
    let candidate = hslToHex6(h, nextS, nextL);
    for (let step = 0; step < 14; step += 1) {
      const rNow = computeContrastRatio(candidate, safeBg);
      if (rNow !== null && rNow >= 4.6) break;
      nextL = Math.min(0.88, nextL + 0.035);
      candidate = hslToHex6(h, nextS, nextL);
    }
    return candidate;
  }

  let nextL = Math.min(l, 0.44);
  const nextS = Math.min(0.9, Math.max(s * 0.94, 0.46));
  let candidate = hslToHex6(h, nextS, nextL);
  for (let step = 0; step < 14; step += 1) {
    const rNow = computeContrastRatio(candidate, safeBg);
    if (rNow !== null && rNow >= 4.6) break;
    nextL = Math.max(0.18, nextL - 0.035);
    candidate = hslToHex6(h, nextS, nextL);
  }
  return candidate;
}

function populateDsOverrideAccentAliases(
  vars: Record<string, string>,
  activeDsMap: Record<string, string>,
  accent: string,
  canvasBg: string,
  baseBorder: string,
  effectivePolarity: 'light' | 'dark',
  useDsTokensWherePresent: boolean
): void {
  const pickDs = (key: string): string | undefined =>
    useDsTokensWherePresent ? resolveCssVarFromMap(activeDsMap[key], activeDsMap) : undefined;

  const rawDsAccentInk = pickDs('--accent-ink');
  const dsAccentInkRatio =
    rawDsAccentInk && isValidCssColorInput(rawDsAccentInk)
      ? computeContrastRatio(rawDsAccentInk, canvasBg)
      : null;
  const accentInk =
    rawDsAccentInk && dsAccentInkRatio !== null && dsAccentInkRatio >= 4.5
      ? rawDsAccentInk
      : computeContrastSafeAccentInk(accent, effectivePolarity, canvasBg);

  vars['--accent-ink'] = accentInk;
  vars['--accent-fg'] = pickDs('--accent-fg') || accentInk;
  vars['--accent-text'] = pickDs('--accent-text') || accentInk;
  vars['--accent-strong'] = pickDs('--accent-strong') || accentInk;

  vars['--tint'] = pickDs('--tint') || `color-mix(in srgb, ${accent} 11%, ${canvasBg})`;
  vars['--selected'] = pickDs('--selected') || `color-mix(in srgb, ${accent} 12%, ${canvasBg})`;
  vars['--accent-soft'] =
    pickDs('--accent-soft') || `color-mix(in srgb, ${accent} 12%, ${canvasBg})`;
  vars['--accent-subtle'] =
    pickDs('--accent-subtle') || `color-mix(in srgb, ${accent} 10%, ${canvasBg})`;
  vars['--accent-bg'] = pickDs('--accent-bg') || `color-mix(in srgb, ${accent} 12%, ${canvasBg})`;
  vars['--accent-tint'] = pickDs('--accent-tint') || vars['--tint'];
  vars['--accent-line'] =
    pickDs('--accent-line') || `color-mix(in srgb, ${accent} 34%, ${baseBorder})`;
  vars['--accent-border'] = pickDs('--accent-border') || vars['--accent-line'];
  vars['--deep'] = pickDs('--deep') || vars['--accent-active'];
  vars['--press'] = pickDs('--press') || vars['--accent-active'];
  vars['--pressed'] = pickDs('--pressed') || vars['--accent-active'];

  vars['--brand'] = pickDs('--brand') || accent;
  vars['--brand-color'] = pickDs('--brand-color') || accent;
  vars['--brand-on'] = pickDs('--brand-on') || vars['--accent-on'];
  vars['--brand-ink'] = pickDs('--brand-ink') || accentInk;
  vars['--brand-fg'] = pickDs('--brand-fg') || accentInk;
  vars['--brand-text'] = pickDs('--brand-text') || accentInk;
  vars['--brand-hover'] = pickDs('--brand-hover') || vars['--accent-hover'];
  vars['--brand-active'] = pickDs('--brand-active') || vars['--accent-active'];
  vars['--brand-tint'] = pickDs('--brand-tint') || vars['--tint'];
  vars['--brand-soft'] = pickDs('--brand-soft') || vars['--accent-soft'];
  vars['--brand-bg'] = pickDs('--brand-bg') || vars['--accent-bg'];
  vars['--brand-border'] = pickDs('--brand-border') || vars['--accent-line'];

  vars['--primary'] = pickDs('--primary') || accent;
  vars['--primary-color'] = pickDs('--primary-color') || accent;
  vars['--primary-on'] = pickDs('--primary-on') || vars['--accent-on'];
  vars['--primary-ink'] = pickDs('--primary-ink') || accentInk;
  vars['--primary-fg'] = pickDs('--primary-fg') || accentInk;
  vars['--primary-text'] = pickDs('--primary-text') || accentInk;
  vars['--primary-hover'] = pickDs('--primary-hover') || vars['--accent-hover'];
  vars['--primary-active'] = pickDs('--primary-active') || vars['--accent-active'];
  vars['--primary-tint'] = pickDs('--primary-tint') || vars['--tint'];
  vars['--primary-soft'] = pickDs('--primary-soft') || vars['--accent-soft'];
  vars['--primary-bg'] = pickDs('--primary-bg') || vars['--accent-bg'];
  vars['--primary-border'] = pickDs('--primary-border') || vars['--accent-line'];

  vars['--on-accent'] = pickDs('--on-accent') || vars['--accent-on'];
  vars['--on-brand'] = pickDs('--on-brand') || vars['--accent-on'];
  vars['--on-primary'] = pickDs('--on-primary') || vars['--accent-on'];
  vars['--wash'] = pickDs('--wash') || vars['--tint'];
}

const STANDARD_SPACE_SCALE_BASE_PX: ReadonlyArray<readonly [string, number]> = [
  ['--space-1', 4],
  ['--space-2', 8],
  ['--space-3', 12],
  ['--space-4', 16],
  ['--space-5', 20],
  ['--space-6', 24],
  ['--space-8', 32],
  ['--space-12', 48],
];

/**
 * Single source of truth computing explicit CSS custom property overrides for Tweaks + Theme Polarity
 * (plus post-generation Design System hot-swap overrides when `options.designSystemOverride` is true).
 * Returns `{}` when tweaks are untouched defaults, polarity is `auto`, and `designSystemOverride` is falsy.
 */
export function buildExplicitTweaksVars(
  tweaks: DesignTweaks | undefined | null,
  tokensCss?: string | null,
  overridePolarity?: ThemePolarity,
  options?: BuildExplicitTweaksOptions
): Record<string, string> {
  const safeTweaks: DesignTweaks = tweaks || {
    densityScale: 1,
    fontMood: 'design-system',
    darkMode: false,
  };
  const info = resolveEffectiveThemePolarity(safeTweaks, tokensCss, overridePolarity);
  const dsVars = tokensCss ? parseTokensCssVars(tokensCss) : {};
  const nativeDarkVars = tokensCss ? parseNativeDarkRuleVars(tokensCss) : {};
  const dsOverride = Boolean(options?.designSystemOverride && Object.keys(dsVars).length > 0);
  const activeDsMap: Record<string, string> =
    info.effectivePolarity === 'dark' && !info.dsIsNativeDark && Object.keys(nativeDarkVars).length > 0
      ? { ...dsVars, ...nativeDarkVars }
      : dsVars;
  const vars: Record<string, string> = {};

  if (dsOverride) {
    for (const [k, rawVal] of Object.entries(activeDsMap)) {
      if (!k.startsWith('--')) continue;
      const resolved = resolveCssVarFromMap(rawVal, activeDsMap);
      vars[k] = resolved || rawVal;
    }

    const bg =
      resolveCssVarFromMap(activeDsMap['--bg'], activeDsMap) ||
      (info.effectivePolarity === 'dark' ? '#121316' : '#ffffff');
    const surface = resolveCssVarFromMap(activeDsMap['--surface'], activeDsMap) || bg;
    const fg =
      resolveCssVarFromMap(activeDsMap['--fg'] || activeDsMap['--ink'], activeDsMap) ||
      (info.effectivePolarity === 'dark' ? '#f4f4f6' : '#141518');
    const muted =
      resolveCssVarFromMap(activeDsMap['--muted'], activeDsMap) ||
      (info.effectivePolarity === 'dark' ? '#a1a3ab' : '#5f626d');
    const border =
      resolveCssVarFromMap(activeDsMap['--border'], activeDsMap) ||
      (info.effectivePolarity === 'dark' ? 'rgba(255, 255, 255, 0.12)' : 'rgba(20, 21, 24, 0.11)');

    vars['--bg'] = bg;
    vars['--surface'] = surface;
    vars['--surface-warm'] =
      resolveCssVarFromMap(activeDsMap['--surface-warm'], activeDsMap) || surface;
    vars['--surface-subtle'] =
      resolveCssVarFromMap(activeDsMap['--surface-subtle'], activeDsMap) ||
      `color-mix(in srgb, ${surface}, ${fg} 4%)`;
    vars['--surface-2'] =
      resolveCssVarFromMap(activeDsMap['--surface-2'], activeDsMap) || vars['--surface-warm'];
    vars['--surface-3'] =
      resolveCssVarFromMap(activeDsMap['--surface-3'], activeDsMap) || vars['--surface-subtle'];
    vars['--hover'] =
      resolveCssVarFromMap(activeDsMap['--hover'], activeDsMap) ||
      `color-mix(in srgb, ${surface}, ${fg} 6%)`;
    vars['--hover-strong'] =
      resolveCssVarFromMap(activeDsMap['--hover-strong'], activeDsMap) ||
      `color-mix(in srgb, ${surface}, ${fg} 10%)`;
    vars['--off'] =
      resolveCssVarFromMap(activeDsMap['--off'], activeDsMap) || vars['--surface-subtle'];
    vars['--fg'] = fg;
    vars['--fg-2'] =
      resolveCssVarFromMap(activeDsMap['--fg-2'], activeDsMap) ||
      `color-mix(in srgb, ${fg} 84%, ${bg})`;
    vars['--ink'] = resolveCssVarFromMap(activeDsMap['--ink'], activeDsMap) || fg;
    vars['--muted'] = muted;
    vars['--meta'] =
      resolveCssVarFromMap(activeDsMap['--meta'], activeDsMap) ||
      `color-mix(in srgb, ${muted} 82%, ${bg})`;
    vars['--faint'] =
      resolveCssVarFromMap(activeDsMap['--faint'], activeDsMap) ||
      `color-mix(in srgb, ${muted} 72%, ${bg})`;
    vars['--border'] = border;
    vars['--border-soft'] =
      resolveCssVarFromMap(activeDsMap['--border-soft'], activeDsMap) ||
      `color-mix(in srgb, ${border} 65%, transparent)`;
    vars['--border-strong'] =
      resolveCssVarFromMap(activeDsMap['--border-strong'], activeDsMap) ||
      `color-mix(in srgb, ${fg} 20%, ${border})`;
    vars['--hair'] =
      resolveCssVarFromMap(activeDsMap['--hair'], activeDsMap) || vars['--border-soft'];
    vars['--hair-2'] =
      resolveCssVarFromMap(activeDsMap['--hair-2'], activeDsMap) || border;
    vars['--elev-ring'] =
      resolveCssVarFromMap(activeDsMap['--elev-ring'], activeDsMap) || `0 0 0 1px ${border}`;

    const accent = resolveCssVarFromMap(activeDsMap['--accent'], activeDsMap);
    if (accent) {
      vars['--accent'] = accent;
      vars['--accent-on'] =
        resolveCssVarFromMap(activeDsMap['--accent-on'], activeDsMap) ||
        (isValidCssColorInput(accent)
          ? computeContrastOnColor(accent)
          : info.effectivePolarity === 'dark'
            ? '#141518'
            : '#ffffff');
      vars['--accent-hover'] =
        resolveCssVarFromMap(activeDsMap['--accent-hover'], activeDsMap) ||
        `color-mix(in srgb, ${accent}, ${info.effectivePolarity === 'dark' ? 'white 12%' : 'black 10%'})`;
      vars['--accent-active'] =
        resolveCssVarFromMap(activeDsMap['--accent-active'], activeDsMap) ||
        `color-mix(in srgb, ${accent}, ${info.effectivePolarity === 'dark' ? 'white 20%' : 'black 16%'})`;
      vars['--focus-ring'] =
        resolveCssVarFromMap(activeDsMap['--focus-ring'], activeDsMap) ||
        `0 0 0 2px color-mix(in srgb, ${accent}, transparent 55%)`;
      populateDsOverrideAccentAliases(
        vars,
        activeDsMap,
        accent,
        bg,
        border,
        info.effectivePolarity,
        true
      );
    }

    const radiusSm = resolveCssVarFromMap(activeDsMap['--radius-sm'], activeDsMap);
    if (radiusSm) {
      vars['--radius-sm'] = radiusSm;
      vars['--r-sm'] = resolveCssVarFromMap(activeDsMap['--r-sm'], activeDsMap) || radiusSm;
    }
    const radiusMd = resolveCssVarFromMap(
      activeDsMap['--radius-md'] || activeDsMap['--radius'],
      activeDsMap
    );
    if (radiusMd) {
      vars['--radius-md'] = radiusMd;
      vars['--radius'] = resolveCssVarFromMap(activeDsMap['--radius'], activeDsMap) || radiusMd;
      vars['--r-md'] = resolveCssVarFromMap(activeDsMap['--r-md'], activeDsMap) || radiusMd;
      vars['--r-card'] = resolveCssVarFromMap(activeDsMap['--r-card'], activeDsMap) || radiusMd;
    }
    const radiusLg = resolveCssVarFromMap(activeDsMap['--radius-lg'], activeDsMap);
    if (radiusLg) {
      vars['--radius-lg'] = radiusLg;
      vars['--r-lg'] = resolveCssVarFromMap(activeDsMap['--r-lg'], activeDsMap) || radiusLg;
    }
    const radiusPill = resolveCssVarFromMap(activeDsMap['--radius-pill'], activeDsMap);
    if (radiusPill) {
      vars['--radius-pill'] = radiusPill;
      vars['--r-pill'] = resolveCssVarFromMap(activeDsMap['--r-pill'], activeDsMap) || radiusPill;
    }
    const fontBody = resolveCssVarFromMap(
      activeDsMap['--font-body'] || activeDsMap['--font-sans'] || activeDsMap['--font'],
      activeDsMap
    );
    if (fontBody) {
      vars['--font-body'] = fontBody;
      vars['--font'] = resolveCssVarFromMap(activeDsMap['--font'], activeDsMap) || fontBody;
      vars['--font-sans'] =
        resolveCssVarFromMap(activeDsMap['--font-sans'], activeDsMap) || fontBody;
    }
    const fontDisplay =
      resolveCssVarFromMap(
        activeDsMap['--font-display'] || activeDsMap['--font-heading'],
        activeDsMap
      ) || fontBody;
    if (fontDisplay) {
      vars['--font-display'] = fontDisplay;
      vars['--font-heading'] =
        resolveCssVarFromMap(activeDsMap['--font-heading'], activeDsMap) || fontDisplay;
      const dsFontSign = resolveCssVarFromMap(activeDsMap['--font-sign'], activeDsMap);
      if (dsFontSign) {
        vars['--font-sign'] = dsFontSign;
      }
    }
    const fontMono = resolveCssVarFromMap(
      activeDsMap['--font-mono'] || activeDsMap['--mono'],
      activeDsMap
    );
    if (fontMono) {
      vars['--font-mono'] = fontMono;
      vars['--mono'] = resolveCssVarFromMap(activeDsMap['--mono'], activeDsMap) || fontMono;
    }
  }

  if (info.isOverridingPolarity) {
    const palette =
      info.effectivePolarity === 'dark'
        ? buildDarkPolarityTokens(dsVars, nativeDarkVars, info.dsIsNativeDark)
        : buildLightPolarityTokens(dsVars, info.dsIsNativeDark);
    Object.assign(vars, palette);
    if (dsOverride) {
      vars['--surface-2'] = vars['--surface-warm'];
      vars['--surface-3'] = vars['--surface-subtle'];
      vars['--hover'] = `color-mix(in srgb, ${vars['--surface']}, ${vars['--fg']} 6%)`;
      vars['--hover-strong'] = `color-mix(in srgb, ${vars['--surface']}, ${vars['--fg']} 10%)`;
      vars['--off'] = vars['--surface-subtle'];
      vars['--faint'] = `color-mix(in srgb, ${vars['--muted']} 72%, ${vars['--bg']})`;
      vars['--border-strong'] = `color-mix(in srgb, ${vars['--fg']} 20%, ${vars['--border']})`;
      vars['--hair'] = vars['--border-soft'];
      vars['--hair-2'] = vars['--border'];
    }
  }

  // Ensure semantic status tokens copied from a switched Design System (e.g. Claude `--warn: #eab308`
  // or `--success: #17a34a`) meet WCAG AA (>= 4.5:1) against the effective canvas `--bg` when prototypes
  // use `color: var(--warn)` / `color: var(--success)` for text status labels.
  if (dsOverride && vars['--bg'] && isValidCssColorInput(vars['--bg'])) {
    for (const statusKey of [
      '--ok',
      '--success',
      '--warn',
      '--warning',
      '--danger',
      '--error',
      '--info',
    ]) {
      const rawStatus = vars[statusKey];
      if (
        rawStatus &&
        isValidCssColorInput(rawStatus) &&
        (computeContrastRatio(rawStatus, vars['--bg']) ?? 21) < 4.5
      ) {
        vars[statusKey] = computeContrastSafeAccentInk(
          rawStatus,
          info.effectivePolarity,
          vars['--bg']
        );
      }
    }
  }

  // Accent: explicit user accentColor OR polarity contrast adaptation of DS accent
  const explicitAccent = safeTweaks.accentColor?.trim();
  const dsAccentRaw = resolveCssVarFromMap(
    (info.effectivePolarity === 'dark' && nativeDarkVars['--accent']) || dsVars['--accent'],
    { ...dsVars, ...(info.effectivePolarity === 'dark' ? nativeDarkVars : {}) }
  );

  if (explicitAccent) {
    const safeColor = sanitizeCssColor(explicitAccent, '#2563eb');
    const canvasBg =
      vars['--bg'] ||
      resolveCssVarFromMap(dsVars['--bg'], dsVars) ||
      (info.effectivePolarity === 'dark' ? '#121316' : '#ffffff');
    const adapted = info.isOverridingPolarity
      ? adaptAccentForPolarity(safeColor, info.effectivePolarity, canvasBg)
      : { accent: safeColor, accentOn: computeContrastOnColor(safeColor), adjusted: false };
    vars['--accent'] = adapted.accent;
    vars['--accent-on'] = adapted.accentOn;
    vars['--accent-hover'] = `color-mix(in srgb, ${adapted.accent}, ${
      info.effectivePolarity === 'dark' ? 'white 12%' : 'black 10%'
    })`;
    vars['--accent-active'] = `color-mix(in srgb, ${adapted.accent}, ${
      info.effectivePolarity === 'dark' ? 'white 20%' : 'black 16%'
    })`;
    vars['--focus-ring'] = `0 0 0 2px color-mix(in srgb, ${adapted.accent}, transparent 55%)`;
    if (dsOverride) {
      const baseBorder = vars['--border'] || 'rgba(20, 21, 24, 0.12)';
      populateDsOverrideAccentAliases(
        vars,
        activeDsMap,
        adapted.accent,
        canvasBg,
        baseBorder,
        info.effectivePolarity,
        false
      );
    }
  } else if (info.isOverridingPolarity) {
    const canvasBg = vars['--bg'] || (info.effectivePolarity === 'dark' ? '#121316' : '#ffffff');
    const hasNativeDarkBlock = Object.keys(nativeDarkVars).length >= 3;
    const nativeDarkFocusRing =
      info.effectivePolarity === 'dark' && hasNativeDarkBlock && nativeDarkVars['--focus-ring']
        ? resolveCssVarFromMap(nativeDarkVars['--focus-ring'], { ...dsVars, ...nativeDarkVars })
        : null;
    if (dsAccentRaw && isValidCssColorInput(dsAccentRaw)) {
      const adapted = adaptAccentForPolarity(dsAccentRaw, info.effectivePolarity, canvasBg);
      if (adapted.adjusted || info.effectivePolarity === 'dark' || info.dsIsNativeDark || dsOverride) {
        vars['--accent'] = adapted.accent;
        vars['--accent-on'] = adapted.accentOn;
        vars['--accent-hover'] = `color-mix(in srgb, ${adapted.accent}, ${
          info.effectivePolarity === 'dark' ? 'white 12%' : 'black 10%'
        })`;
        vars['--accent-active'] = `color-mix(in srgb, ${adapted.accent}, ${
          info.effectivePolarity === 'dark' ? 'white 20%' : 'black 16%'
        })`;
        if (dsOverride) {
          const baseBorder = vars['--border'] || 'rgba(20, 21, 24, 0.12)';
          populateDsOverrideAccentAliases(
            vars,
            activeDsMap,
            adapted.accent,
            canvasBg,
            baseBorder,
            info.effectivePolarity,
            false
          );
        }
      }
      vars['--focus-ring'] =
        nativeDarkFocusRing || `0 0 0 2px color-mix(in srgb, ${adapted.accent}, transparent 55%)`;
    } else if (nativeDarkFocusRing) {
      vars['--focus-ring'] = nativeDarkFocusRing;
    } else {
      vars['--focus-ring'] =
        info.effectivePolarity === 'dark'
          ? '0 0 0 2px rgba(244, 244, 246, 0.35)'
          : '0 0 0 2px rgba(20, 21, 24, 0.25)';
    }
  }

  if (typeof safeTweaks.radiusPx === 'number' && Number.isFinite(safeTweaks.radiusPx)) {
    const r = Math.max(0, Math.min(32, Math.round(safeTweaks.radiusPx)));
    vars['--radius'] = `${r}px`;
    vars['--radius-sm'] = `${Math.max(0, r - 2)}px`;
    vars['--radius-md'] = `${r}px`;
    vars['--radius-lg'] = `${r + 4}px`;
    vars['--r-sm'] = vars['--radius-sm'];
    vars['--r-md'] = vars['--radius-md'];
    vars['--r-card'] = vars['--radius-md'];
    vars['--r-lg'] = vars['--radius-lg'];
  }

  if (typeof safeTweaks.densityScale === 'number' && safeTweaks.densityScale !== 1) {
    const scale = Math.max(0.7, Math.min(1.5, safeTweaks.densityScale));
    vars['--pad-scale'] = String(safeTweaks.densityScale);
    for (const [spaceKey, basePx] of STANDARD_SPACE_SCALE_BASE_PX) {
      const dsRaw = activeDsMap[spaceKey];
      const parsedBase = dsRaw ? Number.parseFloat(dsRaw) : Number.NaN;
      const effectiveBase = Number.isFinite(parsedBase) && parsedBase > 0 ? parsedBase : basePx;
      vars[spaceKey] = `${Math.max(1, Math.round(effectiveBase * scale))}px`;
    }
  }

  if (safeTweaks.fontMood && safeTweaks.fontMood !== 'design-system') {
    // Always place Latin typefaces BEFORE CJK typefaces so CJK fonts' built-in ASCII glyphs
    // never hijack English words or numerals, and provide cross-platform macOS/Windows/Linux CJK fallbacks.
    if (safeTweaks.fontMood === 'editorial') {
      const displayStack =
        '"Source Serif 4", Georgia, "Noto Serif SC", "Songti SC", "STSong", SimSun, serif';
      const bodyStack =
        '"Source Serif 4", Georgia, "Noto Serif SC", "Songti SC", "STSong", SimSun, serif';
      vars['--font'] = bodyStack;
      vars['--font-display'] = displayStack;
      vars['--font-heading'] = displayStack;
      vars['--font-sign'] = displayStack;
      vars['--font-body'] = bodyStack;
      vars['--font-sans'] = bodyStack;
    } else if (safeTweaks.fontMood === 'mono') {
      const monoStack =
        '"JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "PingFang SC", "Microsoft YaHei", monospace';
      vars['--font'] = monoStack;
      vars['--font-display'] = monoStack;
      vars['--font-heading'] = monoStack;
      vars['--font-sign'] = monoStack;
      vars['--font-body'] = monoStack;
      vars['--font-sans'] = monoStack;
      vars['--font-mono'] = monoStack;
      vars['--mono'] = monoStack;
    } else if (safeTweaks.fontMood === 'rounded') {
      const displayStack =
        'Nunito, "ZCOOL KuaiLe", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
      const bodyStack =
        'Nunito, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
      vars['--font'] = bodyStack;
      vars['--font-display'] = displayStack;
      vars['--font-heading'] = displayStack;
      vars['--font-sign'] = displayStack;
      vars['--font-body'] = bodyStack;
      vars['--font-sans'] = bodyStack;
    } else if (safeTweaks.fontMood === 'artistic') {
      const displayStack =
        'Fraunces, "ZCOOL XiaoWei", "Kaiti SC", STKaiti, KaiTi, Georgia, serif';
      const bodyStack =
        'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
      vars['--font'] = bodyStack;
      vars['--font-display'] = displayStack;
      vars['--font-heading'] = displayStack;
      vars['--font-sign'] = displayStack;
      vars['--font-body'] = bodyStack;
      vars['--font-sans'] = bodyStack;
    } else {
      const sansStack =
        'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif';
      vars['--font'] = sansStack;
      vars['--font-display'] = sansStack;
      vars['--font-heading'] = sansStack;
      vars['--font-sign'] = sansStack;
      vars['--font-body'] = sansStack;
      vars['--font-sans'] = sansStack;
    }
  }

  const customDisplay = safeTweaks.customFontDisplay
    ?.replace(/["'\\;\r\n{}]/g, '')
    .trim();
  if (customDisplay) {
    const stack = `"${customDisplay}", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif`;
    vars['--font-display'] = stack;
    vars['--font-heading'] = stack;
    vars['--font-sign'] = stack;
  }

  const customBody = safeTweaks.customFontBody
    ?.replace(/["'\\;\r\n{}]/g, '')
    .trim();
  if (customBody) {
    const stack = `"${customBody}", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif`;
    vars['--font-body'] = stack;
    vars['--font'] = stack;
    vars['--font-sans'] = stack;
  }

  return vars;
}

/**
 * Serializes explicit Tweaks + Theme Polarity overrides into a CSS string for injection into
 * `<style id="hidesign-user-tweaks">`. Returns `''` when tweaks are untouched defaults and
 * polarity is `auto` (so Design System + prototype `<style>` stay 100% unmodified).
 */
export function buildExplicitTweaksCss(
  tweaks: DesignTweaks | undefined | null,
  tokensCss?: string | null,
  overridePolarity?: ThemePolarity,
  options?: BuildExplicitTweaksOptions
): string {
  const vars = buildExplicitTweaksVars(tweaks, tokensCss, overridePolarity, options);
  const info = resolveEffectiveThemePolarity(tweaks, tokensCss, overridePolarity);
  const entries = Object.entries(vars);
  const emitColorScheme =
    info.isOverridingPolarity || Boolean(options?.designSystemOverride && entries.length > 0);
  if (entries.length === 0 && !emitColorScheme) {
    return '';
  }

  const decls = entries.map(([k, v]) => `${k}:${v}`).join(';');
  const colorScheme = emitColorScheme ? `;color-scheme:${info.effectivePolarity}` : '';
  const rootRule = `:root{${decls}${colorScheme};}`;

  if (!emitColorScheme) {
    return rootRule;
  }

  // Ensure body & root inherit overridden canvas/ink even if prototype relied on browser default bg
  return `${rootRule}html,body{color-scheme:${info.effectivePolarity};}`;
}

export interface HtmlThemeAttributeSync {
  dataTheme: 'light' | 'dark' | null;
  dataMode: 'light' | 'dark' | null;
  hasDarkClass: boolean;
  colorScheme: 'light' | 'dark' | null;
  effectivePolarity: 'light' | 'dark';
  isOverridingPolarity: boolean;
  designSystemOverride: boolean;
}

export function getHtmlThemeAttributes(
  tweaks?: Partial<DesignTweaks> | null,
  tokensCss?: string | null,
  overridePolarity?: ThemePolarity,
  options?: BuildExplicitTweaksOptions
): HtmlThemeAttributeSync {
  const info = resolveEffectiveThemePolarity(tweaks, tokensCss, overridePolarity);
  const dsOverride = Boolean(options?.designSystemOverride);
  if (!info.isOverridingPolarity && !dsOverride) {
    return {
      dataTheme: null,
      dataMode: null,
      hasDarkClass: info.dsIsNativeDark,
      colorScheme: null,
      effectivePolarity: info.effectivePolarity,
      isOverridingPolarity: false,
      designSystemOverride: false,
    };
  }
  return {
    dataTheme: info.effectivePolarity,
    dataMode: info.effectivePolarity,
    hasDarkClass: info.effectivePolarity === 'dark',
    colorScheme: info.effectivePolarity,
    effectivePolarity: info.effectivePolarity,
    isOverridingPolarity: info.isOverridingPolarity || dsOverride,
    designSystemOverride: dsOverride,
  };
}

// ============================================================================
// Post-Generation Prototype Design System Override Harmonizer
// ============================================================================
//
// Real-world generated prototypes often define custom `:root` brand/surface tokens
// (e.g. Duolingo `--green: #326205`, Ant `--blue: #095cce` / `--bluewash: #eaf3ff`,
// Claude `--white: #fff` / `--sand: #ebe8de` / `--peach: #f9e7dc`) as well as
// hardcoded accent borders/hovers (`#9dd56c`, `#b9dca2`, `#89e219`), neutral heading
// inks (`h1 { color: #292929 }`, `.time { color: #292929 }`), and tactile shadows
// (`box-shadow: 0 4px 0 #d7d7d7`).
//
// `buildPrototypeDesignSystemCompatCss` analyzes the prototype's own `<style>` blocks
// without mutating author markup and emits zero-specificity-bump `:where([data-hidesign-ds-override="true"])`
// rules that ONLY activate while a post-generation Design System switch/override is active
// (and automatically deactivate in 0ms when returning to the baseline Design System).

interface ParsedCompatColor {
  r: number;
  g: number;
  b: number;
  a: number;
  h: number;
  s: number;
  l: number;
  chroma: number;
  hex6: string;
}

function isNearNeutralCompatColor(c: ParsedCompatColor, maxSat = 0.2): boolean {
  return c.chroma <= 0.085 || (c.s <= maxSat && c.chroma <= 0.15);
}

const SKIP_ROOT_COMPAT_REMAP_KEYS = new Set<string>([
  ...MANAGED_PREVIEW_TOKEN_KEYS,
  '--surface-2',
  '--surface-3',
  '--hover',
  '--hover-strong',
  '--off',
  '--faint',
  '--border-strong',
  '--hair',
  '--hair-2',
  '--accent-fg',
  '--accent-text',
  '--accent-strong',
  '--tint',
  '--selected',
  '--accent-soft',
  '--accent-subtle',
  '--accent-bg',
  '--accent-tint',
  '--accent-line',
  '--accent-border',
  '--deep',
  '--press',
  '--pressed',
  '--brand',
  '--brand-color',
  '--brand-on',
  '--brand-ink',
  '--brand-fg',
  '--brand-text',
  '--brand-hover',
  '--brand-active',
  '--brand-tint',
  '--brand-soft',
  '--brand-bg',
  '--brand-border',
  '--primary',
  '--primary-color',
  '--primary-on',
  '--primary-ink',
  '--primary-fg',
  '--primary-text',
  '--primary-hover',
  '--primary-active',
  '--primary-tint',
  '--primary-soft',
  '--primary-bg',
  '--primary-border',
  '--on-accent',
  '--on-brand',
  '--on-primary',
  '--wash',
  '--radius-pill',
  '--r-sm',
  '--r-md',
  '--r-card',
  '--r-lg',
  '--r-pill',
]);

function hueDistanceDeg(h1: number, h2: number): number {
  const diff = Math.abs(h1 - h2) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function oklabToSrgbCompat(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  const toByte = (lin: number) => {
    const clamped = Math.max(0, Math.min(1, lin));
    const gamma =
      clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, gamma)) * 255);
  };
  return [toByte(rLin), toByte(gLin), toByte(bLin)];
}

function parseCompatCssColor(raw: string | undefined): ParsedCompatColor | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 96) return null;

  const build = (r: number, g: number, b: number, a: number): ParsedCompatColor => {
    const cr = Math.max(0, Math.min(255, Math.round(r)));
    const cg = Math.max(0, Math.min(255, Math.round(g)));
    const cb = Math.max(0, Math.min(255, Math.round(b)));
    const ca = Math.max(0, Math.min(1, a));
    const [h, s, l] = rgbToHsl(cr, cg, cb);
    const chroma = (Math.max(cr, cg, cb) - Math.min(cr, cg, cb)) / 255;
    return {
      r: cr,
      g: cg,
      b: cb,
      a: ca,
      h,
      s,
      l,
      chroma,
      hex6: rgbToHex6(cr, cg, cb),
    };
  };

  const lower = trimmed.toLowerCase();
  if (lower === 'white') return build(255, 255, 255, 1);
  if (lower === 'black') return build(0, 0, 0, 1);

  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (!/^[0-9a-f]{3,8}$/i.test(hex)) return null;
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return build(r, g, b, a);
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return build(r, g, b, a);
    }
    return null;
  }

  const rgbMatch = trimmed.match(/^rgba?\(\s*([^()]+)\s*\)$/i);
  if (rgbMatch) {
    const inner = rgbMatch[1].trim();
    const slashSplit = inner.split('/');
    if (slashSplit.length > 2) return null;
    const chanTokens = slashSplit[0].includes(',')
      ? slashSplit[0].split(',').map((t) => t.trim()).filter(Boolean)
      : slashSplit[0].trim().split(/\s+/).filter(Boolean);
    if (chanTokens.length < 3 || chanTokens.length > 4) return null;
    const parseChan = (tok: string): number | null => {
      const m = tok.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/);
      if (!m) return null;
      const n = Number(m[1]);
      if (!Number.isFinite(n)) return null;
      return m[2] === '%' ? (n / 100) * 255 : n;
    };
    const parseAlpha = (tok: string): number | null => {
      const m = tok.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/);
      if (!m) return null;
      const n = Number(m[1]);
      if (!Number.isFinite(n)) return null;
      return m[2] === '%' ? n / 100 : n;
    };
    const r = parseChan(chanTokens[0]);
    const g = parseChan(chanTokens[1]);
    const b = parseChan(chanTokens[2]);
    if (r === null || g === null || b === null) return null;
    let a: number | null = 1;
    if (slashSplit.length === 2) {
      a = parseAlpha(slashSplit[1].trim());
    } else if (chanTokens.length === 4) {
      a = parseAlpha(chanTokens[3]);
    }
    if (a === null) return null;
    return build(r, g, b, a);
  }

  const hslMatch = trimmed.match(/^hsla?\(\s*([^()]+)\s*\)$/i);
  if (hslMatch) {
    const inner = hslMatch[1].trim();
    const slashSplit = inner.split('/');
    if (slashSplit.length > 2) return null;
    const chanTokens = slashSplit[0].includes(',')
      ? slashSplit[0].split(',').map((t) => t.trim()).filter(Boolean)
      : slashSplit[0].trim().split(/\s+/).filter(Boolean);
    if (chanTokens.length < 3 || chanTokens.length > 4) return null;
    const hm = chanTokens[0].match(/^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i);
    const sm = chanTokens[1].match(/^([+-]?(?:\d+\.?\d*|\.\d+))%$/);
    const lm = chanTokens[2].match(/^([+-]?(?:\d+\.?\d*|\.\d+))%$/);
    if (!hm || !sm || !lm) return null;
    let hDeg = Number(hm[1]);
    const unit = (hm[2] || 'deg').toLowerCase();
    if (unit === 'rad') hDeg = (hDeg * 180) / Math.PI;
    else if (unit === 'grad') hDeg *= 0.9;
    else if (unit === 'turn') hDeg *= 360;
    const s = Math.max(0, Math.min(1, Number(sm[1]) / 100));
    const l = Math.max(0, Math.min(1, Number(lm[1]) / 100));
    let a = 1;
    const rawAlpha = slashSplit.length === 2 ? slashSplit[1].trim() : chanTokens[3];
    if (rawAlpha !== undefined) {
      const am = rawAlpha.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/);
      if (!am) return null;
      a = am[2] === '%' ? Number(am[1]) / 100 : Number(am[1]);
    }
    const hex6 = hslToHex6(hDeg, s, l);
    const [r, g, b] = hex6ToRgb(hex6);
    return build(r, g, b, a);
  }

  const okMatch = trimmed.match(/^(oklch|oklab)\(\s*([^()]+)\s*\)$/i);
  if (okMatch) {
    const fn = okMatch[1].toLowerCase();
    const inner = okMatch[2].trim();
    if (inner.includes(',')) return null;
    const slashSplit = inner.split('/');
    if (slashSplit.length > 2) return null;
    const chanTokens = slashSplit[0].trim().split(/\s+/).filter(Boolean);
    if (chanTokens.length !== 3) return null;
    const parseNumPct = (tok: string, pctScale: number): number | null => {
      if (tok.toLowerCase() === 'none') return 0;
      const m = tok.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/);
      if (!m) return null;
      const n = Number(m[1]);
      if (!Number.isFinite(n)) return null;
      return m[2] === '%' ? (n / 100) * pctScale : n;
    };
    const L = parseNumPct(chanTokens[0], 1);
    if (L === null) return null;
    let aLab = 0;
    let bLab = 0;
    if (fn === 'oklch') {
      const C = parseNumPct(chanTokens[1], 0.4);
      if (C === null || C < 0) return null;
      let hDeg = 0;
      if (chanTokens[2].toLowerCase() !== 'none') {
        const hm = chanTokens[2].match(/^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i);
        if (!hm) return null;
        hDeg = Number(hm[1]);
        const unit = (hm[2] || 'deg').toLowerCase();
        if (unit === 'rad') hDeg = (hDeg * 180) / Math.PI;
        else if (unit === 'grad') hDeg *= 0.9;
        else if (unit === 'turn') hDeg *= 360;
      }
      const rad = (hDeg * Math.PI) / 180;
      aLab = C * Math.cos(rad);
      bLab = C * Math.sin(rad);
    } else {
      const parsedA = parseNumPct(chanTokens[1], 0.4);
      const parsedB = parseNumPct(chanTokens[2], 0.4);
      if (parsedA === null || parsedB === null) return null;
      aLab = parsedA;
      bLab = parsedB;
    }
    let alpha = 1;
    if (slashSplit.length === 2) {
      const parsedAlpha = parseNumPct(slashSplit[1].trim(), 1);
      if (parsedAlpha === null) return null;
      alpha = parsedAlpha;
    }
    const [r, g, b] = oklabToSrgbCompat(Math.max(0, Math.min(1, L)), aLab, bLab);
    return build(r, g, b, alpha);
  }

  return null;
}

function extractAuthorStyleBlocksFromHtmlOrCss(source: string): string[] {
  if (!source || !source.trim()) return [];
  if (/<style\b/i.test(source)) {
    const blocks: string[] = [];
    const len = source.length;
    let i = 0;
    while (i < len) {
      if (source.startsWith('<!--', i)) {
        const endComment = source.indexOf('-->', i + 4);
        i = endComment >= 0 ? endComment + 3 : len;
        continue;
      }
      if (source[i] === '<') {
        const rest = source.slice(i);
        const rawSkip = rest.match(/^<(script|textarea|title)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i);
        if (rawSkip) {
          const tag = rawSkip[1].toLowerCase();
          const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
          const afterOpen = i + rawSkip[0].length;
          const closeMatch = closeRe.exec(source.slice(afterOpen));
          i = closeMatch ? afterOpen + closeMatch.index + closeMatch[0].length : len;
          continue;
        }
        const styleOpen = rest.match(/^<style\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/i);
        if (styleOpen) {
          const attrs = styleOpen[1] || '';
          const afterOpen = i + styleOpen[0].length;
          const closeMatch = /<\/style\s*>/i.exec(source.slice(afterOpen));
          const content = closeMatch
            ? source.slice(afterOpen, afterOpen + closeMatch.index)
            : source.slice(afterOpen);
          i = closeMatch ? afterOpen + closeMatch.index + closeMatch[0].length : len;
          const isShim =
            /\bdata-od-sandbox-shim\b/i.test(attrs) ||
            /\bid\s*=\s*["']?hidesign-(?:design-tokens|user-tweaks|ds-compat|token-aliases|thumb-layout|thumb-state-css|thumb-extra-css)\b/i.test(
              attrs
            );
          if (!isShim && content.trim()) {
            blocks.push(content);
          }
          continue;
        }
      }
      i += 1;
    }
    return blocks;
  }
  if (/^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype|[a-z])/i.test(source)) {
    return [];
  }
  return [source];
}

function stripCssCommentsSafe(css: string): string {
  let out = '';
  let i = 0;
  const len = css.length;
  let quote: '"' | "'" | null = null;
  while (i < len) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += css[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      out += ' ';
      i = end >= 0 ? end + 2 : len;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

interface ParsedCssBlock {
  prelude: string;
  body: string;
}

function parseTopLevelCssBlocks(css: string): ParsedCssBlock[] {
  const blocks: ParsedCssBlock[] = [];
  let i = 0;
  const len = css.length;
  let start = 0;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < len) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (ch === ';' && parenDepth === 0 && bracketDepth === 0) {
      // Top-level @import / @charset / @layer statement without braces
      start = i + 1;
      i += 1;
      continue;
    }
    if (ch === '{' && parenDepth === 0 && bracketDepth === 0) {
      const prelude = css.slice(start, i).trim();
      let depth = 1;
      let j = i + 1;
      let innerQuote: '"' | "'" | null = null;
      while (j < len && depth > 0) {
        const c = css[j];
        if (innerQuote) {
          if (c === '\\' && j + 1 < len) {
            j += 2;
            continue;
          }
          if (c === innerQuote) innerQuote = null;
          j += 1;
          continue;
        }
        if (c === '"' || c === "'") {
          innerQuote = c;
          j += 1;
          continue;
        }
        if (c === '{') depth += 1;
        else if (c === '}') depth -= 1;
        j += 1;
      }
      const bodyEnd = depth === 0 ? j - 1 : len;
      const body = css.slice(i + 1, bodyEnd);
      if (prelude) {
        blocks.push({ prelude, body });
      }
      i = j;
      start = j;
      continue;
    }
    i += 1;
  }
  return blocks;
}

interface ParsedCssDecl {
  prop: string;
  val: string;
  important: boolean;
}

function parseRuleBodyAndNested(body: string): {
  decls: ParsedCssDecl[];
  nestedBlocks: ParsedCssBlock[];
} {
  const decls: ParsedCssDecl[] = [];
  const nestedBlocks: ParsedCssBlock[] = [];
  let i = 0;
  const len = body.length;
  let chunkStart = 0;
  let nestedPrelude = '';
  let nestedBodyStart = 0;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let braceDepth = 0;

  const pushChunk = (rawChunk: string) => {
    const trimmed = rawChunk.trim();
    if (!trimmed) return;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) return;
    const prop = trimmed.slice(0, colonIdx).trim();
    if (!/^(?:--[a-zA-Z0-9_-]+|-?[a-zA-Z][a-zA-Z0-9-]*)$/.test(prop)) return;
    let val = trimmed.slice(colonIdx + 1).trim();
    if (!val) return;
    let important = false;
    if (/!\s*important\s*$/i.test(val)) {
      important = true;
      val = val.replace(/!\s*important\s*$/i, '').trim();
    }
    if (!val) return;
    decls.push({ prop: prop.toLowerCase(), val, important });
  };

  while (i < len) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (braceDepth === 0) {
        nestedPrelude = body.slice(chunkStart, i).trim();
        nestedBodyStart = i + 1;
      }
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
        if (braceDepth === 0) {
          if (nestedPrelude) {
            nestedBlocks.push({
              prelude: nestedPrelude,
              body: body.slice(nestedBodyStart, i),
            });
          }
          nestedPrelude = '';
          chunkStart = i + 1;
        }
      }
      i += 1;
      continue;
    }
    if (braceDepth > 0) {
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (ch === ';' && parenDepth === 0) {
      pushChunk(body.slice(chunkStart, i));
      chunkStart = i + 1;
    }
    i += 1;
  }
  if (braceDepth === 0 && chunkStart < len) {
    pushChunk(body.slice(chunkStart));
  }
  return { decls, nestedBlocks };
}

function parseRuleDeclarationsOnly(body: string): ParsedCssDecl[] {
  return parseRuleBodyAndNested(body).decls;
}

function combineNestedSelectors(parentList: string, childList: string): string {
  const parents = splitTopLevelSelectors(parentList);
  const children = splitTopLevelSelectors(childList);
  const combined: string[] = [];
  for (const p of parents) {
    const pWrap = /[\s>+~]/.test(p) ? `:is(${p})` : p;
    for (const c of children) {
      if (c.includes('&')) {
        combined.push(c.replace(/&/g, pWrap));
      } else {
        combined.push(`${pWrap} ${c}`);
      }
    }
  }
  return combined.join(', ');
}

function splitTopLevelSelectors(selectorList: string): string[] {
  const parts: string[] = [];
  let i = 0;
  const len = selectorList.length;
  let start = 0;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < len) {
    const ch = selectorList[i];
    if (quote) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const part = selectorList.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
    i += 1;
  }
  const tail = selectorList.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function scopeSelectorForDsOverride(
  selectorList: string,
  themeFilter?: 'light' | 'dark'
): string {
  const attr = themeFilter
    ? `[data-hidesign-ds-override="true"][data-theme="${themeFilter}"]`
    : '[data-hidesign-ds-override="true"]';
  const zeroGate = `:where(${attr})`;
  const parts = splitTopLevelSelectors(selectorList);
  const scoped: string[] = [];

  for (const s of parts) {
    if (/^:root(?=$|[\s.#:[])/i.test(s)) {
      scoped.push(`${s}${zeroGate}`);
      if (s === ':root') {
        scoped.push(
          themeFilter
            ? `[data-hidesign-ds-override="true"]:where([data-theme="${themeFilter}"])`
            : attr
        );
      } else {
        scoped.push(`${zeroGate}${s.slice(5)}`);
      }
    } else if (/^html(?=$|[\s.#:[])/i.test(s)) {
      scoped.push(`${s}${zeroGate}`, s.replace(/^html/i, `html:where(:has(${attr}))`));
    } else if (/^body(?=$|[\s.#:[])/i.test(s)) {
      scoped.push(
        `${zeroGate} ${s}`,
        `${s}${zeroGate}`,
        s.replace(/^body/i, `body:where(:has(${attr}))`)
      );
    } else {
      scoped.push(`${zeroGate} ${s}`);
    }
  }
  return scoped.join(', ');
}

function replaceCompositeColorsSafe(
  rawVal: string,
  mapper: (c: ParsedCompatColor, rawToken: string) => string | null
): string | null {
  let out = '';
  let changed = false;
  let i = 0;
  const len = rawVal.length;
  let quote: '"' | "'" | null = null;

  while (i < len) {
    const ch = rawVal[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += rawVal[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    const rest = rawVal.slice(i);
    // Skip url(...) and var(...) intact
    const skipFn = rest.match(/^(?:url|var)\s*\(/i);
    if (skipFn) {
      let depth = 1;
      let j = i + skipFn[0].length;
      let fnQuote: '"' | "'" | null = null;
      while (j < len && depth > 0) {
        const c = rawVal[j];
        if (fnQuote) {
          if (c === '\\' && j + 1 < len) {
            j += 2;
            continue;
          }
          if (c === fnQuote) fnQuote = null;
          j += 1;
          continue;
        }
        if (c === '"' || c === "'") fnQuote = c;
        else if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        j += 1;
      }
      out += rawVal.slice(i, j);
      i = j;
      continue;
    }

    // Functional rgb/rgba/hsl/hsla/oklch/oklab
    const colorFn = rest.match(/^(?:rgba?|hsla?|oklch|oklab)\(\s*[^()]+\s*\)/i);
    if (colorFn && (i === 0 || !/[a-zA-Z0-9_-]/.test(rawVal[i - 1]))) {
      const token = colorFn[0];
      const parsed = parseCompatCssColor(token);
      const mapped = parsed ? mapper(parsed, token) : null;
      if (mapped) {
        out += mapped;
        changed = true;
      } else {
        out += token;
      }
      i += token.length;
      continue;
    }

    // Hex token
    if (ch === '#' && (i === 0 || !/[a-zA-Z0-9_-]/.test(rawVal[i - 1]))) {
      const hm = rest.match(/^#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F_-])/);
      if (hm) {
        const token = hm[0];
        const parsed = parseCompatCssColor(token);
        const mapped = parsed ? mapper(parsed, token) : null;
        if (mapped) {
          out += mapped;
          changed = true;
        } else {
          out += token;
        }
        i += token.length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return changed ? out : null;
}

function formatDeclValue(val: string, important: boolean): string {
  return important ? `${val} !important` : val;
}

const ROOT_DARK_THEME_SELECTOR_RE =
  /(?:\[data-(?:theme|mode)\s*=\s*["']?dark["']?\]|(?:^|[\s>+~])(?:(?:html|:root|body)\.dark(?=$|[\s>+~:[.#])|\.dark(?=$|[\s>+~:])))/i;
const ROOT_LIGHT_THEME_SELECTOR_RE =
  /(?:\[data-(?:theme|mode)\s*=\s*["']?light["']?\]|(?:^|[\s>+~])(?:(?:html|:root|body)\.light(?=$|[\s>+~:[.#])|\.light(?=$|[\s>+~:])))/i;

function isOppositeThemeOnlySelector(selector: string, oppositePolarity: 'light' | 'dark'): boolean {
  const parts = splitTopLevelSelectors(selector);
  if (parts.length === 0) return false;
  return parts.every((part) =>
    oppositePolarity === 'dark'
      ? ROOT_DARK_THEME_SELECTOR_RE.test(part)
      : ROOT_LIGHT_THEME_SELECTOR_RE.test(part)
  );
}

function normalizeSelectorKey(sel: string): string {
  return sel.replace(/\s+/g, ' ').trim();
}

function isStrictDescendantSelectorOf(selectorList: string, prefixes: ReadonlySet<string>): boolean {
  if (prefixes.size === 0) return false;
  const parts = splitTopLevelSelectors(selectorList);
  if (parts.length === 0) return false;
  return parts.every((rawPart) => {
    const part = normalizeSelectorKey(rawPart);
    for (const pfx of prefixes) {
      if (
        part.length > pfx.length &&
        part.startsWith(pfx) &&
        (part[pfx.length] === ' ' || part[pfx.length] === '>')
      ) {
        return true;
      }
    }
    return false;
  });
}

/**
 * Analyzes an HTML prototype's `<style>` blocks (or raw CSS string) and emits a non-destructive
 * compatibility stylesheet gated by `[data-hidesign-ds-override="true"]` (with `:where(...)`
 * zero-specificity wrappers so the prototype's original selector hierarchy stays intact).
 *
 * When `designSystemOverride` is inactive (`[data-hidesign-ds-override="true"]` absent),
 * zero rules in the returned stylesheet match.
 */
export function buildPrototypeDesignSystemCompatCss(sourceHtmlOrCss: string): string {
  const blocks = extractAuthorStyleBlocksFromHtmlOrCss(sourceHtmlOrCss);
  if (blocks.length === 0) return '';
  const combinedCss = stripCssCommentsSafe(blocks.join('\n'));
  if (!combinedCss.trim()) return '';

  const topBlocks = parseTopLevelCssBlocks(combinedCss);
  if (topBlocks.length === 0) return '';

  // 1. Collect baseline `:root` / `html` custom properties (outside explicit dark-override selectors)
  const protoRootVars: Record<string, string> = {};
  const collectRootVars = (items: ParsedCssBlock[]) => {
    for (const item of items) {
      if (item.prelude.startsWith('@')) {
        if (/^@(?:media|supports|layer|container)\b/i.test(item.prelude) && !/prefers-color-scheme\s*:\s*dark/i.test(item.prelude)) {
          collectRootVars(parseTopLevelCssBlocks(item.body));
        }
        continue;
      }
      const selParts = splitTopLevelSelectors(item.prelude);
      const hasBaseRoot = selParts.some(
        (s) => (s === ':root' || s === 'html') && !ROOT_DARK_THEME_SELECTOR_RE.test(s)
      );
      if (!hasBaseRoot) continue;
      for (const d of parseRuleDeclarationsOnly(item.body)) {
        if (d.prop.startsWith('--')) {
          protoRootVars[d.prop] = d.val;
        }
      }
    }
  };
  collectRootVars(topBlocks);

  const protoBgRaw = resolveCssVarFromMap(
    protoRootVars['--bg'] || protoRootVars['--surface'],
    protoRootVars
  );
  const protoBgColor = parseCompatCssColor(protoBgRaw);
  const protoPolarity: 'light' | 'dark' =
    protoBgColor && isDarkHexColor(protoBgColor.hex6) ? 'dark' : 'light';
  const oppositePolarity: 'light' | 'dark' = protoPolarity === 'light' ? 'dark' : 'light';

  const protoAccentRaw = resolveCssVarFromMap(
    protoRootVars['--accent'] || protoRootVars['--brand'] || protoRootVars['--primary'],
    protoRootVars
  );
  const protoAccentColor = parseCompatCssColor(protoAccentRaw);
  const hasChromaticAccent = Boolean(
    protoAccentColor && protoAccentColor.a >= 0.5 && protoAccentColor.s >= 0.16
  );

  // Pre-collect surface container selectors (`background: var(--accent)`, `background: var(--fg)`,
  // and explicit opaque dark sections inside light prototypes such as `body.desk` / `.phone--dark`)
  // so descendant text rules harmonize against their true ancestor surface.
  const accentSurfacePrefixes = new Set<string>();
  const fgSurfacePrefixes = new Set<string>();
  const darkSurfacePrefixes = new Set<string>();
  const explicitBgTailCompounds = new Set<string>();
  let hasExplicitDarkBodyCanvas = false;

  const collectSurfaceContexts = (items: ParsedCssBlock[]) => {
    for (const item of items) {
      const prelude = item.prelude.trim();
      if (!prelude) continue;
      if (prelude.startsWith('@')) {
        if (/^@(?:-webkit-)?keyframes\b|^@font-face\b|^@property\b|^@page\b/i.test(prelude)) {
          continue;
        }
        if (/^@(?:media|supports|layer|container)\b/i.test(prelude)) {
          collectSurfaceContexts(parseTopLevelCssBlocks(item.body));
        }
        continue;
      }
      if (prelude === ':root' || isOppositeThemeOnlySelector(prelude, oppositePolarity)) {
        continue;
      }
      const { decls, nestedBlocks } = parseRuleBodyAndNested(item.body);
      let bgDecl: ParsedCssDecl | null = null;
      for (const d of decls) {
        if (d.prop === 'background' || d.prop === 'background-color') bgDecl = d;
      }
      if (bgDecl) {
        const bgValTrimmed = bgDecl.val.trim().toLowerCase();
        const hasNonTransparentBg =
          bgValTrimmed !== 'none' &&
          bgValTrimmed !== 'transparent' &&
          bgValTrimmed !== 'inherit' &&
          bgValTrimmed !== 'initial' &&
          bgValTrimmed !== 'unset';
        const bgC = parseCompatCssColor(bgDecl.val);
        const isAccentBg =
          /var\(\s*--(?:accent|brand|primary)\b/i.test(bgDecl.val) ||
          Boolean(
            hasChromaticAccent &&
              bgC &&
              bgC.a >= 0.5 &&
              bgC.s >= 0.18 &&
              hueDistanceDeg(bgC.h, protoAccentColor!.h) <= 26 &&
              ((protoPolarity === 'light' && bgC.l < 0.86) ||
                (protoPolarity === 'dark' && bgC.l > 0.22))
          );
        const isFgBg = /var\(\s*--(?:fg|ink)\b/i.test(bgDecl.val);
        const isExplicitDarkSection =
          protoPolarity === 'light' && Boolean(bgC && bgC.a >= 0.8 && bgC.l <= 0.22);

        for (const rawPart of splitTopLevelSelectors(prelude)) {
          const norm = normalizeSelectorKey(rawPart);
          if (!norm) continue;
          if (isAccentBg) accentSurfacePrefixes.add(norm);
          if (isFgBg) fgSurfacePrefixes.add(norm);
          if (isExplicitDarkSection) {
            darkSurfacePrefixes.add(norm);
            if (/^body(?:\.[a-zA-Z0-9_-]+)+$/i.test(norm) && !ROOT_DARK_THEME_SELECTOR_RE.test(norm)) {
              hasExplicitDarkBodyCanvas = true;
            }
          }
          if (hasNonTransparentBg && (!bgC || bgC.a >= 0.25)) {
            const tokens = norm.split(/[\s>+~]+/).filter(Boolean);
            const tail = tokens[tokens.length - 1] || '';
            if (
              /^(?:[.#][a-zA-Z_][a-zA-Z0-9_-]*)+$/.test(tail) ||
              /^(?:strong|b|em|i|u|ins|del|sub|sup)$/i.test(tail)
            ) {
              explicitBgTailCompounds.add(tail);
            }
          }
        }
      }
      for (const nb of nestedBlocks) {
        if (nb.prelude.startsWith('@')) {
          if (/^@(?:media|supports|layer|container)\b/i.test(nb.prelude)) {
            collectSurfaceContexts([{ prelude, body: nb.body }]);
          }
        } else {
          collectSurfaceContexts([
            { prelude: combineNestedSelectors(prelude, nb.prelude), body: nb.body },
          ]);
        }
      }
    }
  };
  collectSurfaceContexts(topBlocks);

  // Identify explicit semantic status variables (e.g. --ok, --success, --warn, --danger) and their referenced var() targets
  const statusVarKeys = new Set<string>();
  for (const k of Object.keys(protoRootVars)) {
    if (/^--(?:ok|success|warn|warning|danger|error|critical|info)(?:$|[-_])/i.test(k)) {
      statusVarKeys.add(k);
    }
  }
  for (let hop = 0; hop < 3; hop += 1) {
    for (const sk of Array.from(statusVarKeys)) {
      const raw = protoRootVars[sk];
      if (!raw) continue;
      const varRefs = raw.match(/var\(\s*(--[a-zA-Z0-9_-]+)/g) || [];
      for (const ref of varRefs) {
        const m = ref.match(/--[a-zA-Z0-9_-]+/);
        if (m) statusVarKeys.add(m[0].toLowerCase());
      }
    }
  }
  const hueNamedStatusPeers = ['--green', '--red', '--amber', '--yellow', '--orange'].filter(
    (k) => k in protoRootVars
  );
  if (hueNamedStatusPeers.length >= 2) {
    for (const pk of hueNamedStatusPeers) {
      const resolved = resolveCssVarFromMap(protoRootVars[pk], protoRootVars);
      const pc = parseCompatCssColor(resolved);
      if (
        !hasChromaticAccent ||
        !pc ||
        hueDistanceDeg(pc.h, protoAccentColor!.h) > 26
      ) {
        statusVarKeys.add(pk);
      }
    }
  }

  const emittedRules: string[] = [];

  // 2. Harmonize custom `:root` variables not already covered by `buildExplicitTweaksVars`
  const alwaysRootDecls: string[] = [];
  const oppositeRootDecls: string[] = [];

  for (const [k, rawVal] of Object.entries(protoRootVars)) {
    if (SKIP_ROOT_COMPAT_REMAP_KEYS.has(k)) continue;
    const resolved = resolveCssVarFromMap(rawVal, protoRootVars) || rawVal;
    const c = parseCompatCssColor(resolved);
    if (!c) {
      // Elevation/ring shadow custom tokens using dark black rings on light prototypes
      if (
        protoPolarity === 'light' &&
        /(?:ring|shadow|^--e-\d|^--elev)/i.test(k) &&
        /0\s+0\s+0\s+1px\s+(?:rgba?\(\s*0\s*,\s*0\s*,\s*0|#000)/i.test(resolved)
      ) {
        const replaced = resolved.replace(
          /0\s+0\s+0\s+1px\s+(?:rgba?\(\s*0\s*,\s*0\s*,\s*0[^)]*\)|#000(?:000)?[0-9a-fA-F]{0,2})/gi,
          '0 0 0 1px var(--border)'
        );
        if (replaced !== resolved) {
          oppositeRootDecls.push(`${k}:${replaced}`);
        }
      }
      continue;
    }

    if (statusVarKeys.has(k)) {
      if (protoPolarity === 'light' && c.a >= 0.7) {
        if (c.l >= 0.84) {
          const lifted = computeContrastSafeAccentInk(c.hex6, 'dark', '#121316');
          oppositeRootDecls.push(`${k}:color-mix(in srgb, ${lifted} 15%, var(--surface))`);
        } else if ((computeContrastRatio(c.hex6, '#121316') ?? 21) < 4.5) {
          oppositeRootDecls.push(`${k}:${computeContrastSafeAccentInk(c.hex6, 'dark', '#121316')}`);
        }
      } else if (protoPolarity === 'dark' && c.a >= 0.7) {
        if ((computeContrastRatio(c.hex6, '#ffffff') ?? 21) < 4.5) {
          oppositeRootDecls.push(
            `${k}:${computeContrastSafeAccentInk(c.hex6, 'light', '#ffffff')}`
          );
        }
      }
      continue;
    }

    // Baseline-accent-derived custom `:root` variables (e.g. Duolingo `--green: #326205`, Ant `--blue: #095cce` / `--bluewash`, Claude `--peach`)
    if (
      hasChromaticAccent &&
      c.chroma >= 0.03 &&
      c.s >= 0.14 &&
      hueDistanceDeg(c.h, protoAccentColor!.h) <= 26
    ) {
      if (
        c.a < 0.28 ||
        (protoPolarity === 'light' && c.l >= 0.85) ||
        (protoPolarity === 'dark' && c.l <= 0.24)
      ) {
        alwaysRootDecls.push(`${k}:var(--tint)`);
      } else if (
        (protoPolarity === 'light' && c.l >= 0.6) ||
        (protoPolarity === 'dark' && c.l <= 0.38 && c.a < 0.65) ||
        /(?:line|border|edge|ring|stroke|handle)$/i.test(k)
      ) {
        alwaysRootDecls.push(`${k}:var(--accent-line)`);
      } else {
        alwaysRootDecls.push(`${k}:var(--accent-ink)`);
      }
      continue;
    }

    // Custom neutral surface / border / ink variables on cross-polarity switches (e.g. `--white`, `--sand`, `--blocked-bg`, `--board-bg`, `--quiet`, `--track`, `--tc`)
    if (isNearNeutralCompatColor(c, 0.2) && c.a >= 0.75) {
      if (protoPolarity === 'light') {
        if (c.l >= 0.96) {
          oppositeRootDecls.push(`${k}:var(--surface)`);
        } else if (c.l >= 0.85) {
          oppositeRootDecls.push(
            `${k}:${/(?:border|line|hair|edge|divider)/i.test(k) ? 'var(--border)' : 'var(--surface-subtle)'}`
          );
        } else if (c.l >= 0.72) {
          oppositeRootDecls.push(`${k}:var(--border)`);
        } else if (c.l >= 0.36) {
          oppositeRootDecls.push(`${k}:var(--muted)`);
        } else {
          oppositeRootDecls.push(`${k}:var(--fg)`);
        }
      } else {
        if (c.l <= 0.16) {
          oppositeRootDecls.push(`${k}:var(--surface)`);
        } else if (c.l <= 0.28) {
          oppositeRootDecls.push(`${k}:var(--surface-subtle)`);
        } else if (c.l <= 0.45) {
          oppositeRootDecls.push(`${k}:var(--border)`);
        } else if (c.l < 0.78) {
          oppositeRootDecls.push(`${k}:var(--muted)`);
        } else {
          oppositeRootDecls.push(`${k}:var(--fg)`);
        }
      }
      continue;
    }

    // Standalone dark chromatic ink custom tokens (e.g. `--low: #98440F`, `--mark: #a86610`) without a paired light `*-bg` / base surface token
    if (protoPolarity === 'light' && c.s > 0.2 && c.a >= 0.75 && c.l < 0.48) {
      if (!/(?:-bg|-background|-surface|-wash|-tint|-line|-border)$/i.test(k)) {
        const familyBase = k.replace(/-(?:fg|ink|text)$/i, '');
        const pairedBgRaw =
          (familyBase !== k && protoRootVars[familyBase]) || protoRootVars[`${familyBase}-bg`];
        const pairedBg = parseCompatCssColor(resolveCssVarFromMap(pairedBgRaw, protoRootVars));
        const hasSelfContainedLightSurface = Boolean(pairedBg && pairedBg.a >= 0.7 && pairedBg.l >= 0.75);
        if (!hasSelfContainedLightSurface && (computeContrastRatio(c.hex6, '#121316') ?? 21) < 4.5) {
          oppositeRootDecls.push(`${k}:${computeContrastSafeAccentInk(c.hex6, 'dark', '#121316')}`);
        }
      }
    }
  }

  if (alwaysRootDecls.length > 0) {
    emittedRules.push(`${scopeSelectorForDsOverride(':root')}{${alwaysRootDecls.join(';')};}`);
  }
  if (oppositeRootDecls.length > 0) {
    emittedRules.push(
      `${scopeSelectorForDsOverride(':root', oppositePolarity)}{${oppositeRootDecls.join(';')};}`
    );
  }

  // 3. Harmonize non-`:root` CSS rules (including native nested CSS rules)
  const processBlocks = (items: ParsedCssBlock[]): string[] => {
    const localOut: string[] = [];
    for (const item of items) {
      const prelude = item.prelude.trim();
      if (!prelude) continue;

      if (prelude.startsWith('@')) {
        if (/^@(?:-webkit-)?keyframes\b|^@font-face\b|^@property\b|^@page\b/i.test(prelude)) {
          continue;
        }
        if (/^@(?:media|supports|layer|container)\b/i.test(prelude)) {
          const nested = processBlocks(parseTopLevelCssBlocks(item.body));
          if (nested.length > 0) {
            localOut.push(`${prelude}{${nested.join('')}}`);
          }
        }
        continue;
      }

      if (prelude === ':root') continue;
      if (isOppositeThemeOnlySelector(prelude, oppositePolarity)) continue;

      const { decls, nestedBlocks } = parseRuleBodyAndNested(item.body);

      if (decls.length > 0) {
        const isBackdrop = /::backdrop\b/i.test(prelude);
        const isSelection = /::-?(?:moz-)?selection\b/i.test(prelude);
        const isExplicitErrorWarn = /\b(?:error|danger|warn|warning|alert|critical)\b/i.test(prelude);

        // Locate last background / background-color and color declarations in the rule
        let bgDecl: ParsedCssDecl | null = null;
        let colorDecl: ParsedCssDecl | null = null;
        for (const d of decls) {
          if (d.prop === 'background' || d.prop === 'background-color') bgDecl = d;
          else if (d.prop === 'color') colorDecl = d;
        }

        const bgColor = bgDecl ? parseCompatCssColor(bgDecl.val) : null;
        const fgColor = colorDecl ? parseCompatCssColor(colorDecl.val) : null;

        const isSelfContainedColorPair = Boolean(
          bgColor &&
            fgColor &&
            bgColor.a >= 0.75 &&
            fgColor.a >= 0.75 &&
            (computeContrastRatio(fgColor.hex6, bgColor.hex6) ?? 0) >= 3.2
        );

        const hasAccentVarBg = Boolean(
          bgDecl && /var\(\s*--(?:accent|brand|primary)\b/i.test(bgDecl.val)
        );
        const hasFgVarBg = Boolean(bgDecl && /var\(\s*--(?:fg|ink)\b/i.test(bgDecl.val));
        const hasOpaqueLightBgInRule = Boolean(bgColor && bgColor.a >= 0.7 && bgColor.l >= 0.65);
        const hasOpaqueDarkBgInRule = Boolean(bgColor && bgColor.a >= 0.7 && bgColor.l <= 0.35);
        const hasOpaqueDarkFgInRule = Boolean(fgColor && fgColor.a >= 0.7 && fgColor.l <= 0.45);
        const hasOpaqueLightFgInRule = Boolean(fgColor && fgColor.a >= 0.7 && fgColor.l >= 0.7);
        const isInsideAccentSurface =
          !bgDecl && isStrictDescendantSelectorOf(prelude, accentSurfacePrefixes);
        const isInsideFgSurface =
          !bgDecl && isStrictDescendantSelectorOf(prelude, fgSurfacePrefixes);
        const isInsideExplicitDarkSection =
          hasExplicitDarkBodyCanvas ||
          hasOpaqueDarkBgInRule ||
          isStrictDescendantSelectorOf(prelude, darkSurfacePrefixes);

        const alwaysDecls: Array<[string, string]> = [];
        const oppositeDecls: Array<[string, string]> = [];
        const extraCompanionRules: string[] = [];
        const alwaysPropSet = new Set<string>();

        const pushAlways = (prop: string, val: string) => {
          alwaysPropSet.add(prop);
          alwaysDecls.push([prop, val]);
        };

        // 3a. `background: var(--accent)` paired with hardcoded white/black `color` (or omitted `color` that relied on baseline body `--fg`) -> `var(--accent-on)`
        if (hasAccentVarBg && bgDecl) {
          if (!colorDecl) {
            pushAlways(bgDecl.prop, formatDeclValue(bgDecl.val, bgDecl.important));
            pushAlways('color', 'var(--accent-on)');
            const companionExclusions = [
              'button',
              'a',
              'input',
              'select',
              'textarea',
              'mark',
              'code',
              'kbd',
              '.badge',
              '.pill',
              '.tag',
              '.chip',
              '.btn',
              '.card',
              ...Array.from(explicitBgTailCompounds),
            ].join(', ');
            extraCompanionRules.push(
              `${scopeSelectorForDsOverride(prelude)} :where(p, span, small, div, li, dt, dd, h1, h2, h3, h4, b, strong, em):not(${companionExclusions}){color:var(--accent-on);}`
            );
          } else if (
            fgColor &&
            isNearNeutralCompatColor(fgColor, 0.15) &&
            (fgColor.l >= 0.9 || fgColor.l <= 0.15)
          ) {
            pushAlways(bgDecl.prop, formatDeclValue(bgDecl.val, bgDecl.important));
            pushAlways('color', formatDeclValue('var(--accent-on)', colorDecl.important));
          }
        } else if (isInsideAccentSurface && colorDecl) {
          if (
            (fgColor &&
              isNearNeutralCompatColor(fgColor, 0.2) &&
              (fgColor.l <= 0.28 || fgColor.l >= 0.85)) ||
            /var\(\s*--(?:muted|fg|fg-2|ink|meta)\b/i.test(colorDecl.val)
          ) {
            pushAlways('color', formatDeclValue('var(--accent-on)', colorDecl.important));
          }
        }

        // 3b. `background: var(--fg)` paired with hardcoded `#fff` / `white` / `#000` / `black` (plus descendant counters/icons) -> `var(--bg)` on cross-polarity
        if (hasFgVarBg && bgDecl && colorDecl && fgColor && isNearNeutralCompatColor(fgColor, 0.15)) {
          if (
            (protoPolarity === 'light' && fgColor.l >= 0.85) ||
            (protoPolarity === 'dark' && fgColor.l <= 0.18)
          ) {
            oppositeDecls.push([bgDecl.prop, formatDeclValue(bgDecl.val, bgDecl.important)]);
            oppositeDecls.push(['color', formatDeclValue('var(--bg)', colorDecl.important)]);
          }
        } else if (
          isInsideFgSurface &&
          colorDecl &&
          fgColor &&
          isNearNeutralCompatColor(fgColor, 0.2) &&
          ((protoPolarity === 'light' && fgColor.l >= 0.8) ||
            (protoPolarity === 'dark' && fgColor.l <= 0.22))
        ) {
          const targetFgOnInverted =
            fgColor.a < 0.96
              ? `color-mix(in srgb, var(--bg) ${Math.max(15, Math.round(fgColor.a * 100))}%, transparent)`
              : 'var(--bg)';
          oppositeDecls.push(['color', formatDeclValue(targetFgOnInverted, colorDecl.important)]);
        }

        // 3c. Baseline-accent-derived hardcoded colors (`#9dd56c`, `#b9dca2`, `#89e219`, `#284C3A`, `#f4f8ff`)
        if (hasChromaticAccent && !isExplicitErrorWarn && !isSelfContainedColorPair) {
          const accentH = protoAccentColor!.h;
          for (const d of decls) {
            if (d.prop === 'background' || d.prop === 'background-color') {
              const c = parseCompatCssColor(d.val);
              if (c && c.a >= 0.5 && c.s >= 0.18 && hueDistanceDeg(c.h, accentH) <= 26) {
                const mapped =
                  (protoPolarity === 'light' && c.l >= 0.86) ||
                  (protoPolarity === 'dark' && c.l <= 0.22)
                    ? 'var(--tint)'
                    : /:active\b/i.test(prelude)
                      ? 'var(--accent-active)'
                      : /:hover\b/i.test(prelude)
                        ? 'var(--accent-hover)'
                        : 'var(--accent)';
                pushAlways(d.prop, formatDeclValue(mapped, d.important));
              }
            } else if (d.prop === 'color' && !hasAccentVarBg && !alwaysPropSet.has('color')) {
              const c = parseCompatCssColor(d.val);
              if (c && c.a >= 0.6 && c.s >= 0.18 && hueDistanceDeg(c.h, accentH) <= 26) {
                pushAlways('color', formatDeclValue('var(--accent-ink)', d.important));
              }
            } else if (d.prop === 'border-color' || d.prop === 'outline-color') {
              const c = parseCompatCssColor(d.val);
              if (c && c.a >= 0.4 && c.s >= 0.18 && hueDistanceDeg(c.h, accentH) <= 26) {
                const mapped =
                  (protoPolarity === 'light' && c.l >= 0.55) ||
                  (protoPolarity === 'dark' && c.l <= 0.45)
                    ? 'var(--accent-line)'
                    : 'var(--accent)';
                pushAlways(d.prop, formatDeclValue(mapped, d.important));
              }
            } else if (
              d.prop === 'border' ||
              d.prop === 'border-top' ||
              d.prop === 'border-right' ||
              d.prop === 'border-bottom' ||
              d.prop === 'border-left' ||
              d.prop === 'border-inline' ||
              d.prop === 'border-block' ||
              d.prop === 'outline' ||
              d.prop === 'box-shadow'
            ) {
              const replaced = replaceCompositeColorsSafe(d.val, (c) => {
                if (c.a >= 0.4 && c.s >= 0.18 && hueDistanceDeg(c.h, accentH) <= 26) {
                  return (protoPolarity === 'light' && c.l >= 0.55) ||
                    (protoPolarity === 'dark' && c.l <= 0.45)
                    ? 'var(--accent-line)'
                    : 'var(--accent)';
                }
                return null;
              });
              if (replaced) {
                pushAlways(d.prop, formatDeclValue(replaced, d.important));
              }
            }
          }
        }

        // 3d. Neutral ink, borders, tactile shadows, surfaces & status legibility
        if (!isSelfContainedColorPair && !isSelection) {
          if (protoPolarity === 'light') {
            // Dark neutral heading/body inks without hardcoded light bg (e.g. `h1 { color: #292929 }`, `.time { color: #292929 }`, `.lead { color: #3d3d3a }`)
            if (
              colorDecl &&
              fgColor &&
              fgColor.a >= 0.7 &&
              !alwaysPropSet.has('color') &&
              !hasFgVarBg &&
              !hasAccentVarBg &&
              !isInsideFgSurface &&
              !hasOpaqueLightBgInRule &&
              !isInsideExplicitDarkSection
            ) {
              if (fgColor.s <= 0.18) {
                if (fgColor.l <= 0.22) {
                  pushAlways('color', formatDeclValue('var(--fg)', colorDecl.important));
                } else if (fgColor.l <= 0.26) {
                  pushAlways('color', formatDeclValue('var(--fg-2)', colorDecl.important));
                } else if (fgColor.l <= 0.42) {
                  oppositeDecls.push(['color', formatDeclValue('var(--fg-2)', colorDecl.important)]);
                } else if (fgColor.l < 0.56) {
                  oppositeDecls.push(['color', formatDeclValue('var(--muted)', colorDecl.important)]);
                }
              } else if ((computeContrastRatio(fgColor.hex6, '#121316') ?? 21) < 4.5) {
                // Chromatic dark ink (e.g. `.low { color: #875006 }`, `.error { color: #a02d2d }`) lifts on dark theme
                oppositeDecls.push([
                  'color',
                  formatDeclValue(
                    computeContrastSafeAccentInk(fgColor.hex6, 'dark', '#121316'),
                    colorDecl.important
                  ),
                ]);
              }
            }

            // Light neutral container/hover/translucent backgrounds without dark fg -> adapt on `[data-theme="dark"]`
            if (
              bgDecl &&
              !isBackdrop &&
              !alwaysPropSet.has(bgDecl.prop) &&
              !hasOpaqueDarkFgInRule
            ) {
              if (
                bgColor &&
                bgColor.a >= 0.32 &&
                bgColor.l >= 0.82 &&
                (isNearNeutralCompatColor(bgColor, 0.24) ||
                  (bgColor.a < 0.75 && bgColor.chroma <= 0.14))
              ) {
                const targetBgVar =
                  bgColor.a < 0.75
                    ? `color-mix(in srgb, var(--surface) ${Math.round(bgColor.a * 100)}%, transparent)`
                    : bgColor.l >= 0.96
                      ? 'var(--surface)'
                      : /:hover\b/i.test(prelude)
                        ? 'var(--hover)'
                        : 'var(--surface-subtle)';
                oppositeDecls.push([bgDecl.prop, formatDeclValue(targetBgVar, bgDecl.important)]);
              } else if (/linear-gradient\(/i.test(bgDecl.val)) {
                const replacedGrad = replaceCompositeColorsSafe(bgDecl.val, (c) => {
                  if (
                    c.l >= 0.82 &&
                    (isNearNeutralCompatColor(c, 0.24) || (c.a < 0.75 && c.chroma <= 0.14))
                  ) {
                    if (c.a >= 0.98) return 'var(--bg)';
                    if (c.a >= 0.32) {
                      return `color-mix(in srgb, var(--surface) ${Math.round(c.a * 100)}%, transparent)`;
                    }
                    if (c.s <= 0.1 && c.l >= 0.95 && c.a > 0) {
                      const pct = Math.max(5, Math.min(99, Math.round(c.a * 100)));
                      return `color-mix(in srgb, var(--bg) ${pct}%, transparent)`;
                    }
                  }
                  return null;
                });
                if (replacedGrad) {
                  oppositeDecls.push([bgDecl.prop, formatDeclValue(replacedGrad, bgDecl.important)]);
                }
              }
            }

            // Light neutral borders & tactile solid offset button shadows (`box-shadow: 0 4px 0 #d7d7d7`)
            for (const d of decls) {
              if (alwaysPropSet.has(d.prop)) continue;
              if (d.prop === 'border-color') {
                const c = parseCompatCssColor(d.val);
                if (c && c.a >= 0.5 && c.s <= 0.22 && c.l >= 0.6) {
                  const targetBorder =
                    c.l >= 0.8 ? 'var(--border)' : 'var(--border-strong, var(--border))';
                  pushAlways('border-color', formatDeclValue(targetBorder, d.important));
                }
              } else if (
                d.prop === 'border' ||
                d.prop === 'border-top' ||
                d.prop === 'border-right' ||
                d.prop === 'border-bottom' ||
                d.prop === 'border-left' ||
                d.prop === 'border-inline' ||
                d.prop === 'border-block'
              ) {
                const replaced = replaceCompositeColorsSafe(d.val, (c) =>
                  c.a >= 0.5 && c.s <= 0.22 && c.l >= 0.68 ? 'var(--border)' : null
                );
                if (replaced) {
                  oppositeDecls.push([d.prop, formatDeclValue(replaced, d.important)]);
                }
              } else if (d.prop === 'box-shadow') {
                const replaced = replaceCompositeColorsSafe(d.val, (c) =>
                  c.a >= 0.75 && c.s <= 0.2 && c.l >= 0.65 ? 'var(--border)' : null
                );
                if (replaced) {
                  pushAlways('box-shadow', formatDeclValue(replaced, d.important));
                }
              }
            }
          } else {
            // Dark-authored prototype switched to Light Design System (`[data-theme="light"]`)
            if (
              colorDecl &&
              fgColor &&
              fgColor.a >= 0.7 &&
              !alwaysPropSet.has('color') &&
              !hasFgVarBg &&
              !hasAccentVarBg &&
              !isInsideFgSurface &&
              !hasOpaqueDarkBgInRule &&
              !/\bavatar\b/i.test(prelude)
            ) {
              if (fgColor.s <= 0.18 && fgColor.l >= 0.44) {
                const targetLightInk =
                  fgColor.l >= 0.88
                    ? 'var(--fg)'
                    : fgColor.l >= 0.62
                      ? 'var(--fg-2)'
                      : 'var(--muted)';
                oppositeDecls.push(['color', formatDeclValue(targetLightInk, colorDecl.important)]);
              } else if (fgColor.s > 0.18 && (computeContrastRatio(fgColor.hex6, '#ffffff') ?? 21) < 4.2) {
                oppositeDecls.push([
                  'color',
                  formatDeclValue(
                    computeContrastSafeAccentInk(fgColor.hex6, 'light', '#ffffff'),
                    colorDecl.important
                  ),
                ]);
              }
            }

            if (
              bgDecl &&
              !isBackdrop &&
              !alwaysPropSet.has(bgDecl.prop) &&
              !hasOpaqueLightFgInRule
            ) {
              if (bgColor && bgColor.a >= 0.75 && bgColor.s <= 0.18 && bgColor.l <= 0.26) {
                const targetBgVar =
                  /^(?:html|body)$/i.test(prelude) || bgColor.l <= 0.08
                    ? 'var(--bg)'
                    : bgColor.l <= 0.15
                      ? 'var(--surface)'
                      : 'var(--surface-subtle)';
                oppositeDecls.push([bgDecl.prop, formatDeclValue(targetBgVar, bgDecl.important)]);
              } else if (
                bgColor &&
                bgColor.a > 0.04 &&
                bgColor.a <= 0.25 &&
                bgColor.s <= 0.18 &&
                bgColor.l >= 0.85
              ) {
                oppositeDecls.push([
                  bgDecl.prop,
                  formatDeclValue('var(--surface-subtle)', bgDecl.important),
                ]);
              }
            }

            for (const d of decls) {
              if (alwaysPropSet.has(d.prop)) continue;
              if (
                d.prop === 'border-color' ||
                d.prop === 'border' ||
                d.prop === 'border-top' ||
                d.prop === 'border-right' ||
                d.prop === 'border-bottom' ||
                d.prop === 'border-left' ||
                d.prop === 'border-inline' ||
                d.prop === 'border-block'
              ) {
                const replaced = replaceCompositeColorsSafe(d.val, (c) =>
                  (c.a >= 0.5 && c.s <= 0.18 && c.l <= 0.35) ||
                  (c.a > 0.04 && c.a <= 0.35 && c.s <= 0.18 && c.l >= 0.85)
                    ? 'var(--border)'
                    : null
                );
                if (replaced) {
                  oppositeDecls.push([d.prop, formatDeclValue(replaced, d.important)]);
                }
              }
            }
          }
        }

        if (alwaysDecls.length > 0) {
          const bodyStr = alwaysDecls.map(([p, v]) => `${p}:${v}`).join(';');
          localOut.push(`${scopeSelectorForDsOverride(prelude)}{${bodyStr};}`);
        }
        if (extraCompanionRules.length > 0) {
          localOut.push(...extraCompanionRules);
        }
        if (oppositeDecls.length > 0) {
          const bodyStr = oppositeDecls.map(([p, v]) => `${p}:${v}`).join(';');
          localOut.push(`${scopeSelectorForDsOverride(prelude, oppositePolarity)}{${bodyStr};}`);
        }
      }

      // Flatten native nested CSS blocks (`& .child`, `&:hover`, nested `@media`)
      for (const nb of nestedBlocks) {
        if (nb.prelude.startsWith('@')) {
          if (/^@(?:media|supports|layer|container)\b/i.test(nb.prelude)) {
            const nestedOut = processBlocks([{ prelude, body: nb.body }]);
            if (nestedOut.length > 0) {
              localOut.push(`${nb.prelude}{${nestedOut.join('')}}`);
            }
          }
        } else {
          const flattenedSel = combineNestedSelectors(prelude, nb.prelude);
          if (flattenedSel) {
            localOut.push(...processBlocks([{ prelude: flattenedSel, body: nb.body }]));
          }
        }
      }
    }
    return localOut;
  };

  emittedRules.push(...processBlocks(topBlocks));
  return emittedRules.join('\n');
}

/**
 * Multi-screen bundle variant of `buildPrototypeDesignSystemCompatCss`: analyzes each screen's
 * HTML or extracted CSS individually (preserving per-screen `:root` context) and deduplicates
 * identical rules across screens.
 */
export function buildPrototypeDesignSystemCompatCssForBundle(
  sources: readonly string[]
): string {
  const seen = new Set<string>();
  const rules: string[] = [];
  for (const src of sources) {
    const css = buildPrototypeDesignSystemCompatCss(src);
    if (!css) continue;
    for (const line of css.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      rules.push(trimmed);
    }
  }
  return rules.join('\n');
}
