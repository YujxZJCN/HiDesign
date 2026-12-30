export type StudioThemeMode = 'system' | 'light' | 'dark';
export type ResolvedStudioTheme = 'light' | 'dark';

export const DEFAULT_STUDIO_THEME_MODE: StudioThemeMode = 'system';
export const DEFAULT_RESOLVED_STUDIO_THEME: ResolvedStudioTheme = 'light';
export const STUDIO_THEME_STORAGE_KEY = 'hidesign_studio_theme';
export const STUDIO_THEME_COOKIE_NAME = 'hidesign_studio_theme';
export const STUDIO_THEME_RESOLVED_COOKIE_NAME = 'hidesign_studio_theme_resolved';
export const STUDIO_THEME_CHANGE_EVENT = 'hidesign:studio-theme-change';

export function normalizeStudioThemeMode(raw?: unknown): StudioThemeMode {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'dark' || trimmed === 'light' || trimmed === 'system') {
      return trimmed;
    }
  }
  return DEFAULT_STUDIO_THEME_MODE;
}

export function normalizeResolvedStudioTheme(raw?: unknown): ResolvedStudioTheme | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'dark' || trimmed === 'light') {
      return trimmed;
    }
  }
  return null;
}

export function resolveStudioTheme(
  mode: StudioThemeMode,
  systemPrefersDark: boolean
): ResolvedStudioTheme {
  if (mode === 'dark') return 'dark';
  if (mode === 'light') return 'light';
  return systemPrefersDark ? 'dark' : 'light';
}

export function parseCookieHeaderStudioTheme(cookieHeader?: string | null): {
  mode: StudioThemeMode;
  resolved: ResolvedStudioTheme | null;
} {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return { mode: DEFAULT_STUDIO_THEME_MODE, resolved: null };
  }
  let rawMode: StudioThemeMode | null = null;
  let rawResolved: ResolvedStudioTheme | null = null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx < 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!val) continue;
    try {
      const decoded = decodeURIComponent(val).trim().toLowerCase();
      if (key === STUDIO_THEME_COOKIE_NAME) {
        if (decoded === 'dark' || decoded === 'light' || decoded === 'system') {
          rawMode = decoded;
        }
      } else if (key === STUDIO_THEME_RESOLVED_COOKIE_NAME) {
        if (decoded === 'dark' || decoded === 'light') {
          rawResolved = decoded;
        }
      }
    } catch {
      // ignore malformed cookie segments
    }
  }
  const mode = rawMode ?? DEFAULT_STUDIO_THEME_MODE;
  const resolved =
    mode === 'dark' ? 'dark' : mode === 'light' ? 'light' : rawResolved;
  return { mode, resolved };
}

/**
 * Synchronous blocking `<head>` snippet executed before CSS/body first paint so the browser
 * resolves `data-studio-theme`, `data-studio-theme-mode`, and `color-scheme` on `<html>` at
 * frame 0 with zero FOUC across hard refreshes, system-dark OS preferences, and SPA routes.
 */
export function buildStudioThemePrepaintScript(): string {
  return (
    "try{var tm=null;try{tm=localStorage.getItem('hidesign_studio_theme');}catch(_){}" +
    "if(tm!=='light'&&tm!=='dark'&&tm!=='system'){try{var mc=document.cookie.match(/(?:^|;\\s*)hidesign_studio_theme=([^;]+)/);" +
    "if(mc){var cv=decodeURIComponent(mc[1]).trim().toLowerCase();if(cv==='light'||cv==='dark'||cv==='system')tm=cv;}}catch(_){}}" +
    "if(tm!=='light'&&tm!=='dark'&&tm!=='system')tm='system';" +
    "var sysDark=false;try{sysDark=Boolean(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches);}catch(_){}" +
    "var tr=tm==='dark'?'dark':tm==='light'?'light':(sysDark?'dark':'light');" +
    "var de=document.documentElement;de.setAttribute('data-studio-theme',tr);de.setAttribute('data-studio-theme-mode',tm);de.style.colorScheme=tr;" +
    "try{document.cookie='hidesign_studio_theme_resolved='+tr+'; path=/; max-age=31536000; SameSite=Lax';}catch(_){}}catch(_){}"
  );
}

/**
 * Maps canonical `@hidesign/shared` `getBranchColor()` hex values to theme-adaptive CSS custom
 * properties (with exact light-mode hex fallbacks) so commit-graph rails, dots, and branch pills
 * remain WCAG AA legible in both Light and Dark Studio modes without mutating shared data hashes.
 */
const BRANCH_COLOR_VAR_MAP: Readonly<Record<string, string>> = {
  '#181715': 'var(--branch-main, #181715)',
  '#15803d': 'var(--branch-sketch, #15803d)',
  '#2f5d8a': 'var(--branch-manual, #2f5d8a)',
  '#8a8880': 'var(--branch-backup, #8a8880)',
  '#b84a27': 'var(--branch-fork-0, #b84a27)',
  '#0f766e': 'var(--branch-fork-2, #0f766e)',
  '#a16207': 'var(--branch-fork-3, #a16207)',
  '#6b4c35': 'var(--branch-fork-4, #6b4c35)',
  '#3f6212': 'var(--branch-fork-5, #3f6212)',
};

export function resolveBranchUiColor(rawHex: string): string {
  const key = rawHex.trim().toLowerCase();
  return BRANCH_COLOR_VAR_MAP[key] || rawHex;
}

export function buildBranchTintBackground(rawHex: string): string {
  const uiColor = resolveBranchUiColor(rawHex);
  return `color-mix(in srgb, ${uiColor} var(--branch-pill-alpha, 10%), transparent)`;
}
