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
      vars['--tint'] =
        resolveCssVarFromMap(activeDsMap['--tint'], activeDsMap) ||
        `color-mix(in srgb, ${accent} 11%, ${bg})`;
      vars['--selected'] =
        resolveCssVarFromMap(activeDsMap['--selected'], activeDsMap) ||
        `color-mix(in srgb, ${accent} 12%, ${bg})`;
      vars['--accent-soft'] =
        resolveCssVarFromMap(activeDsMap['--accent-soft'], activeDsMap) ||
        `color-mix(in srgb, ${accent} 12%, ${bg})`;
      vars['--accent-subtle'] =
        resolveCssVarFromMap(activeDsMap['--accent-subtle'], activeDsMap) ||
        `color-mix(in srgb, ${accent} 10%, ${bg})`;
      vars['--accent-bg'] =
        resolveCssVarFromMap(activeDsMap['--accent-bg'], activeDsMap) ||
        `color-mix(in srgb, ${accent} 12%, ${bg})`;
      vars['--accent-tint'] =
        resolveCssVarFromMap(activeDsMap['--accent-tint'], activeDsMap) || vars['--tint'];
      vars['--accent-line'] =
        resolveCssVarFromMap(activeDsMap['--accent-line'], activeDsMap) ||
        `color-mix(in srgb, ${accent} 34%, ${border})`;
      vars['--deep'] =
        resolveCssVarFromMap(activeDsMap['--deep'], activeDsMap) || vars['--accent-active'];
      vars['--press'] =
        resolveCssVarFromMap(activeDsMap['--press'], activeDsMap) || vars['--accent-active'];
      vars['--pressed'] =
        resolveCssVarFromMap(activeDsMap['--pressed'], activeDsMap) || vars['--accent-active'];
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
      vars['--tint'] = `color-mix(in srgb, ${adapted.accent} 11%, ${canvasBg})`;
      vars['--selected'] = `color-mix(in srgb, ${adapted.accent} 12%, ${canvasBg})`;
      vars['--accent-soft'] = `color-mix(in srgb, ${adapted.accent} 12%, ${canvasBg})`;
      vars['--accent-subtle'] = `color-mix(in srgb, ${adapted.accent} 10%, ${canvasBg})`;
      vars['--accent-bg'] = `color-mix(in srgb, ${adapted.accent} 12%, ${canvasBg})`;
      vars['--accent-tint'] = vars['--tint'];
      vars['--accent-line'] = `color-mix(in srgb, ${adapted.accent} 34%, ${baseBorder})`;
      vars['--deep'] = vars['--accent-active'];
      vars['--press'] = vars['--accent-active'];
      vars['--pressed'] = vars['--accent-active'];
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
          vars['--tint'] = `color-mix(in srgb, ${adapted.accent} 11%, ${canvasBg})`;
          vars['--selected'] = `color-mix(in srgb, ${adapted.accent} 12%, ${canvasBg})`;
          vars['--accent-soft'] = `color-mix(in srgb, ${adapted.accent} 12%, ${canvasBg})`;
          vars['--accent-subtle'] = `color-mix(in srgb, ${adapted.accent} 10%, ${canvasBg})`;
          vars['--accent-bg'] = `color-mix(in srgb, ${adapted.accent} 12%, ${canvasBg})`;
          vars['--accent-tint'] = vars['--tint'];
          vars['--accent-line'] = `color-mix(in srgb, ${adapted.accent} 34%, ${baseBorder})`;
          vars['--deep'] = vars['--accent-active'];
          vars['--press'] = vars['--accent-active'];
          vars['--pressed'] = vars['--accent-active'];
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
}

export function getHtmlThemeAttributes(
  tweaks?: Partial<DesignTweaks> | null,
  tokensCss?: string | null,
  overridePolarity?: ThemePolarity,
  options?: BuildExplicitTweaksOptions
): HtmlThemeAttributeSync {
  const info = resolveEffectiveThemePolarity(tweaks, tokensCss, overridePolarity);
  if (!info.isOverridingPolarity && !options?.designSystemOverride) {
    return {
      dataTheme: null,
      dataMode: null,
      hasDarkClass: info.dsIsNativeDark,
      colorScheme: null,
      effectivePolarity: info.effectivePolarity,
      isOverridingPolarity: false,
    };
  }
  return {
    dataTheme: info.effectivePolarity,
    dataMode: info.effectivePolarity,
    hasDarkClass: info.effectivePolarity === 'dark',
    colorScheme: info.effectivePolarity,
    effectivePolarity: info.effectivePolarity,
    isOverridingPolarity: info.isOverridingPolarity || Boolean(options?.designSystemOverride),
  };
}
