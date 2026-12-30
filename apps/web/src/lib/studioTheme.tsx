'use client';

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  buildBranchTintBackground,
  buildStudioThemePrepaintScript,
  DEFAULT_RESOLVED_STUDIO_THEME,
  DEFAULT_STUDIO_THEME_MODE,
  normalizeResolvedStudioTheme,
  normalizeStudioThemeMode,
  parseCookieHeaderStudioTheme,
  resolveBranchUiColor,
  resolveStudioTheme,
  STUDIO_THEME_CHANGE_EVENT,
  STUDIO_THEME_COOKIE_NAME,
  STUDIO_THEME_RESOLVED_COOKIE_NAME,
  STUDIO_THEME_STORAGE_KEY,
  type ResolvedStudioTheme,
  type StudioThemeMode,
} from './studioThemeShared';

export {
  buildBranchTintBackground,
  buildStudioThemePrepaintScript,
  DEFAULT_RESOLVED_STUDIO_THEME,
  DEFAULT_STUDIO_THEME_MODE,
  normalizeResolvedStudioTheme,
  normalizeStudioThemeMode,
  parseCookieHeaderStudioTheme,
  resolveBranchUiColor,
  resolveStudioTheme,
  STUDIO_THEME_CHANGE_EVENT,
  STUDIO_THEME_COOKIE_NAME,
  STUDIO_THEME_RESOLVED_COOKIE_NAME,
  STUDIO_THEME_STORAGE_KEY,
  type ResolvedStudioTheme,
  type StudioThemeMode,
};

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function readSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches === true;
  } catch {
    return false;
  }
}

export function readPersistedStudioThemeMode(): StudioThemeMode | null {
  if (typeof window === 'undefined') return null;
  try {
    if (typeof window.localStorage?.getItem === 'function') {
      const stored = window.localStorage.getItem(STUDIO_THEME_STORAGE_KEY);
      if (stored === 'light' || stored === 'dark' || stored === 'system') {
        return stored;
      }
    }
  } catch {
    // ignore storage restrictions
  }
  try {
    const parsed = parseCookieHeaderStudioTheme(document.cookie);
    if (
      document.cookie.includes(`${STUDIO_THEME_COOKIE_NAME}=`) &&
      (parsed.mode === 'light' || parsed.mode === 'dark' || parsed.mode === 'system')
    ) {
      return parsed.mode;
    }
  } catch {
    // ignore cookie restrictions
  }
  return null;
}

export function applyStudioThemeToDocument(
  mode: StudioThemeMode,
  resolved: ResolvedStudioTheme,
  persistMode = true
): void {
  if (typeof window === 'undefined') return;
  if (persistMode) {
    try {
      if (typeof window.localStorage?.setItem === 'function') {
        window.localStorage.setItem(STUDIO_THEME_STORAGE_KEY, mode);
      }
    } catch {
      // ignore
    }
    try {
      document.cookie = `${STUDIO_THEME_COOKIE_NAME}=${encodeURIComponent(mode)}; path=/; max-age=31536000; SameSite=Lax`;
    } catch {
      // ignore
    }
  }
  try {
    document.cookie = `${STUDIO_THEME_RESOLVED_COOKIE_NAME}=${encodeURIComponent(resolved)}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {
    // ignore
  }
  try {
    document.documentElement.setAttribute('data-studio-theme', resolved);
    document.documentElement.setAttribute('data-studio-theme-mode', mode);
    document.documentElement.style.colorScheme = resolved;
  } catch {
    // ignore
  }
}

export interface StudioThemeContextValue {
  mode: StudioThemeMode;
  resolvedTheme: ResolvedStudioTheme;
  isDark: boolean;
  setThemeMode: (next: StudioThemeMode) => void;
  toggleTheme: () => void;
}

const DEFAULT_STUDIO_THEME_CONTEXT: StudioThemeContextValue = {
  mode: DEFAULT_STUDIO_THEME_MODE,
  resolvedTheme: DEFAULT_RESOLVED_STUDIO_THEME,
  isDark: false,
  setThemeMode: () => {},
  toggleTheme: () => {},
};

export const StudioThemeContext = createContext<StudioThemeContextValue>(
  DEFAULT_STUDIO_THEME_CONTEXT
);

export interface StudioThemeProviderProps {
  /** Explicit controlled/test theme mode */
  initialMode?: StudioThemeMode;
  /** Explicit controlled/test resolved theme */
  initialResolvedTheme?: ResolvedStudioTheme;
  /** Non-locking SSR initial mode read from request cookies in RootLayout */
  serverMode?: StudioThemeMode;
  /** Non-locking SSR initial resolved theme read from request cookies in RootLayout */
  serverResolvedTheme?: ResolvedStudioTheme;
  children: React.ReactNode;
}

export const StudioThemeProvider: React.FC<StudioThemeProviderProps> = ({
  initialMode,
  initialResolvedTheme,
  serverMode,
  serverResolvedTheme,
  children,
}) => {
  const selfDispatchingRef = useRef(false);
  const [mode, setModeState] = useState<StudioThemeMode>(() =>
    normalizeStudioThemeMode(initialMode ?? serverMode ?? DEFAULT_STUDIO_THEME_MODE)
  );
  const [resolvedTheme, setResolvedThemeState] = useState<ResolvedStudioTheme>(() => {
    if (initialResolvedTheme) return initialResolvedTheme;
    const effectiveMode = normalizeStudioThemeMode(
      initialMode ?? serverMode ?? DEFAULT_STUDIO_THEME_MODE
    );
    if (effectiveMode === 'dark') return 'dark';
    if (effectiveMode === 'light') return 'light';
    return serverResolvedTheme ?? DEFAULT_RESOLVED_STUDIO_THEME;
  });

  const modeRef = useRef<StudioThemeMode>(mode);
  modeRef.current = mode;
  const resolvedRef = useRef<ResolvedStudioTheme>(resolvedTheme);
  resolvedRef.current = resolvedTheme;

  useEffect(() => {
    if (initialMode !== undefined) {
      const nextMode = normalizeStudioThemeMode(initialMode);
      const nextResolved =
        initialResolvedTheme ?? resolveStudioTheme(nextMode, readSystemPrefersDark());
      setModeState(nextMode);
      setResolvedThemeState(nextResolved);
    } else if (initialResolvedTheme !== undefined) {
      setResolvedThemeState(initialResolvedTheme);
    }
  }, [initialMode, initialResolvedTheme]);

  // Hydrate persisted mode & OS prefers-color-scheme synchronously before browser paint
  useIsomorphicLayoutEffect(() => {
    if (initialMode !== undefined) {
      const nextMode = normalizeStudioThemeMode(initialMode);
      const nextResolved =
        initialResolvedTheme ?? resolveStudioTheme(nextMode, readSystemPrefersDark());
      applyStudioThemeToDocument(nextMode, nextResolved, true);
      setModeState(nextMode);
      setResolvedThemeState(nextResolved);
      return;
    }
    const persisted = readPersistedStudioThemeMode();
    const targetMode = persisted ?? modeRef.current;
    const targetResolved = resolveStudioTheme(targetMode, readSystemPrefersDark());
    applyStudioThemeToDocument(targetMode, targetResolved, persisted !== null);
    if (targetMode !== modeRef.current) {
      setModeState(targetMode);
    }
    if (targetResolved !== resolvedRef.current) {
      setResolvedThemeState(targetResolved);
    }
  }, []);

  // Track live OS prefers-color-scheme switches while mode === 'system'
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    let mql: MediaQueryList | null = null;
    try {
      mql = window.matchMedia('(prefers-color-scheme: dark)');
    } catch {
      return;
    }
    const onSystemChange = (ev: MediaQueryListEvent | MediaQueryList) => {
      if (modeRef.current !== 'system') return;
      const nextResolved: ResolvedStudioTheme = ev.matches ? 'dark' : 'light';
      resolvedRef.current = nextResolved;
      applyStudioThemeToDocument('system', nextResolved, false);
      setResolvedThemeState(nextResolved);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onSystemChange);
      return () => mql?.removeEventListener('change', onSystemChange);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(onSystemChange);
      return () => mql?.removeListener(onSystemChange);
    }
    return undefined;
  }, []);

  const setThemeMode = useCallback((nextRaw: StudioThemeMode) => {
    const nextMode = normalizeStudioThemeMode(nextRaw);
    const nextResolved = resolveStudioTheme(nextMode, readSystemPrefersDark());
    modeRef.current = nextMode;
    resolvedRef.current = nextResolved;
    applyStudioThemeToDocument(nextMode, nextResolved, true);
    setModeState(nextMode);
    setResolvedThemeState(nextResolved);
    if (typeof window !== 'undefined') {
      selfDispatchingRef.current = true;
      try {
        window.dispatchEvent(
          new CustomEvent<StudioThemeMode>(STUDIO_THEME_CHANGE_EVENT, { detail: nextMode })
        );
      } finally {
        selfDispatchingRef.current = false;
      }
    }
  }, []);

  const toggleTheme = useCallback(() => {
    const domAttr =
      typeof document !== 'undefined'
        ? document.documentElement.getAttribute('data-studio-theme')
        : null;
    const currentEffective: ResolvedStudioTheme =
      domAttr === 'dark' || domAttr === 'light' ? domAttr : resolvedRef.current;
    setThemeMode(currentEffective === 'dark' ? 'light' : 'dark');
  }, [setThemeMode]);

  // Cross-tab & multi-portal synchronization
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncIncomingMode = (incomingRaw: unknown) => {
      const nextMode = normalizeStudioThemeMode(incomingRaw);
      const nextResolved = resolveStudioTheme(nextMode, readSystemPrefersDark());
      modeRef.current = nextMode;
      resolvedRef.current = nextResolved;
      applyStudioThemeToDocument(nextMode, nextResolved, false);
      setModeState(nextMode);
      setResolvedThemeState(nextResolved);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === STUDIO_THEME_STORAGE_KEY || e.key === null) {
        syncIncomingMode(e.newValue ?? DEFAULT_STUDIO_THEME_MODE);
      }
    };
    const onCustom = (e: Event) => {
      if (selfDispatchingRef.current) return;
      const detail = (e as CustomEvent<StudioThemeMode>).detail;
      if (detail === 'light' || detail === 'dark' || detail === 'system') {
        syncIncomingMode(detail);
      }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(STUDIO_THEME_CHANGE_EVENT, onCustom);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(STUDIO_THEME_CHANGE_EVENT, onCustom);
    };
  }, []);

  const value = useMemo<StudioThemeContextValue>(
    () => ({
      mode,
      resolvedTheme,
      isDark: resolvedTheme === 'dark',
      setThemeMode,
      toggleTheme,
    }),
    [mode, resolvedTheme, setThemeMode, toggleTheme]
  );

  return <StudioThemeContext.Provider value={value}>{children}</StudioThemeContext.Provider>;
};

export function useStudioTheme(): StudioThemeContextValue {
  return useContext(StudioThemeContext);
}
