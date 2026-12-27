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
import Link from 'next/link';
import {
  DEFAULT_UI_LOCALE,
  ensureEnglishExactCatalogLoaded,
  isEnglishExactCatalogLoaded,
  normalizeUiLocale,
  parseCookieHeaderLocale,
  translateUiText,
  UI_LOCALE_COOKIE_NAME,
  UI_LOCALE_HEADER_NAME,
  UI_LOCALE_STORAGE_KEY,
  type UiLocale,
} from '@hidesign/shared/i18n';
import { KitLocaleProvider } from '@hidesign/open-design-kit/i18n';

export type { UiLocale };
export {
  DEFAULT_UI_LOCALE,
  normalizeUiLocale,
  translateUiText,
  UI_LOCALE_COOKIE_NAME,
  UI_LOCALE_HEADER_NAME,
  UI_LOCALE_STORAGE_KEY,
};

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const CJK_CHECK_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/;
export const LOCALE_CHANGE_EVENT = 'hidesign:locale-change';

let currentClientLocale: UiLocale = DEFAULT_UI_LOCALE;
let fetchPatched = false;

export function getActiveClientLocale(): UiLocale {
  return currentClientLocale;
}

export function readPersistedBrowserLocale(): UiLocale | null {
  if (typeof window === 'undefined') return null;
  try {
    if (typeof window.localStorage?.getItem === 'function') {
      const stored = window.localStorage.getItem(UI_LOCALE_STORAGE_KEY);
      if (stored === 'en' || stored === 'zh') return stored;
    }
  } catch {
    // ignore storage restrictions
  }
  try {
    const fromCookie = parseCookieHeaderLocale(document.cookie);
    if (fromCookie) return fromCookie;
  } catch {
    // ignore cookie restrictions
  }
  return null;
}

export function persistBrowserLocale(next: UiLocale): void {
  currentClientLocale = next;
  if (typeof window === 'undefined') return;
  try {
    if (typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(UI_LOCALE_STORAGE_KEY, next);
    }
  } catch {
    // ignore
  }
  try {
    document.cookie = `${UI_LOCALE_COOKIE_NAME}=${encodeURIComponent(next)}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {
    // ignore
  }
  try {
    document.documentElement.lang = next === 'en' ? 'en' : 'zh-CN';
    document.documentElement.setAttribute('data-locale', next);
  } catch {
    // ignore
  }
}

function ensureApiFetchLocaleHeader(): void {
  if (typeof window === 'undefined' || fetchPatched || typeof window.fetch !== 'function') return;
  fetchPatched = true;
  const origFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.pathname
            : typeof Request !== 'undefined' && input instanceof Request
              ? input.url
              : '';
      const isSameOriginApi =
        urlStr.startsWith('/api/') ||
        (typeof window.location?.origin === 'string' &&
          urlStr.startsWith(`${window.location.origin}/api/`));
      if (isSameOriginApi) {
        const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
        if (!headers.has(UI_LOCALE_HEADER_NAME)) {
          headers.set(UI_LOCALE_HEADER_NAME, currentClientLocale);
        }
        return origFetch(input, { ...init, headers });
      }
    } catch {
      // fall through to unmodified fetch
    }
    return origFetch(input, init);
  };
}

/**
 * Wraps user-authored strings (`project.name`, `brief`, `chat.content`, `comment.body`, etc.)
 * so `localizeUiNode` never translates user content even if it coincides with a UI label,
 * while emitting zero extra DOM elements or attributes in SSR/client markup.
 */
export const RawText: React.FC<{ children: React.ReactNode }> = ({ children }) => <>{children}</>;
RawText.displayName = 'RawText';

const SKIP_INTRINSIC_TAGS = new Set(['iframe', 'script', 'style', 'pre', 'code', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon']);
const TRANSLATABLE_STRING_PROPS = ['title', 'aria-label', 'placeholder', 'alt'] as const;

function isScalarChild(item: unknown): item is string | number | boolean | null | undefined {
  const tp = typeof item;
  return item == null || tp === 'string' || tp === 'number' || tp === 'boolean';
}

function scalarToText(item: string | number | boolean | null | undefined): string {
  if (item == null || typeof item === 'boolean') return '';
  return String(item);
}

/**
 * Pure, SSR-safe ReactNode localizer scoped to a single component's intrinsic JSX tree.
 * - O(1) identity return when `locale !== 'en'`.
 * - Joins adjacent scalar children (`[count, " 页"]` -> `"3 screens"`) so interpolated JSX phrases
 *   translate with proper English word order and pluralization.
 * - Never descends into child custom React components (each runs its own `useI18n()` / `React.memo`),
 *   `<RawText>`, `data-i18n-raw`, `<iframe>`, `<pre>`, or `<code>`, and never touches input `value`.
 */
export function localizeUiNode(node: React.ReactNode, locale: UiLocale): React.ReactNode {
  if (locale !== 'en' || node == null || typeof node === 'boolean' || typeof node === 'number') {
    return node;
  }

  if (typeof node === 'string') {
    return CJK_CHECK_RE.test(node) ? translateUiText(node, 'en') : node;
  }

  if (Array.isArray(node)) {
    if (node.length === 0) return node;
    if (
      node.every(isScalarChild) &&
      node.some((item) => typeof item === 'string' && CJK_CHECK_RE.test(item))
    ) {
      const joined = node.map(scalarToText).join('');
      const translated = translateUiText(joined, 'en');
      if (translated !== joined) {
        return translated;
      }
    }
    // Coalesce contiguous runs of scalar children (e.g. [<Icon />, " 全部 ", count, " 条意见已处理"])
    // while keeping ReactElements (<RawText>, icons, badges) as strict run boundaries.
    let changed = false;
    const out: React.ReactNode[] = [];
    let i = 0;
    while (i < node.length) {
      const item = node[i];
      if (isScalarChild(item)) {
        let j = i + 1;
        while (j < node.length && isScalarChild(node[j])) {
          j += 1;
        }
        if (j - i >= 2) {
          let hasCjk = false;
          for (let k = i; k < j; k += 1) {
            const s = node[k];
            if (typeof s === 'string' && CJK_CHECK_RE.test(s)) {
              hasCjk = true;
              break;
            }
          }
          if (hasCjk) {
            const joined = node.slice(i, j).map(scalarToText).join('');
            const translated = translateUiText(joined, 'en');
            if (translated !== joined) {
              out.push(translated);
              changed = true;
              i = j;
              continue;
            }
          }
        }
        const nextScalar = localizeUiNode(item, locale);
        if (nextScalar !== item) changed = true;
        out.push(nextScalar);
        i += 1;
      } else {
        const nextElem = localizeUiNode(item, locale);
        if (nextElem !== item) changed = true;
        out.push(nextElem);
        i += 1;
      }
    }
    return changed ? out : node;
  }

  if (!React.isValidElement(node)) {
    return node;
  }

  const rawProps = node.props as Record<string, unknown>;
  if (rawProps && rawProps['data-i18n-raw']) {
    return node;
  }

  const elemType = node.type;

  // Fragment
  if (elemType === React.Fragment) {
    if (!('children' in rawProps)) return node;
    const nextChildren = localizeUiNode(rawProps.children as React.ReactNode, locale);
    if (nextChildren === rawProps.children) return node;
    return Array.isArray(nextChildren)
      ? React.cloneElement(node, undefined, ...nextChildren)
      : React.cloneElement(node, undefined, nextChildren);
  }

  // Custom React component boundary (e.g., InfoTip, StudioSelect, RawText, memoized child views)
  if (typeof elemType !== 'string') {
    if (elemType === RawText) return node;
    let propOverrides: Record<string, unknown> | null = null;
    for (const key of ['label', 'title', 'aria-label', 'placeholder'] as const) {
      const val = rawProps[key];
      if (typeof val === 'string' && CJK_CHECK_RE.test(val)) {
        const nextVal = translateUiText(val, 'en');
        if (nextVal !== val) {
          propOverrides = propOverrides || {};
          propOverrides[key] = nextVal;
        }
      }
    }
    if (typeof rawProps.content === 'string' && CJK_CHECK_RE.test(rawProps.content)) {
      const nextContent = translateUiText(rawProps.content, 'en');
      if (nextContent !== rawProps.content) {
        propOverrides = propOverrides || {};
        propOverrides.content = nextContent;
      }
    }
    if (Array.isArray(rawProps.options)) {
      let optsChanged = false;
      const nextOpts = rawProps.options.map((opt: unknown) => {
        if (opt && typeof opt === 'object' && 'label' in opt && typeof (opt as { label: unknown }).label === 'string') {
          const origLabel = (opt as { label: string }).label;
          if (CJK_CHECK_RE.test(origLabel)) {
            const nextLabel = translateUiText(origLabel, 'en');
            if (nextLabel !== origLabel) {
              optsChanged = true;
              return { ...(opt as Record<string, unknown>), label: nextLabel };
            }
          }
        }
        return opt;
      });
      if (optsChanged) {
        propOverrides = propOverrides || {};
        propOverrides.options = nextOpts;
      }
    }
    if (
      (elemType === Link ||
        elemType === (Link as unknown as { default?: unknown })?.default ||
        (typeof elemType === 'object' &&
          elemType !== null &&
          typeof (elemType as { render?: { name?: string } }).render === 'function' &&
          (elemType as { render: { name?: string } }).render.name === 'LinkComponent')) &&
      'children' in rawProps &&
      rawProps.children !== undefined
    ) {
      const origChildren = rawProps.children as React.ReactNode;
      const nextChildren = localizeUiNode(origChildren, locale);
      if (!propOverrides && nextChildren === origChildren) {
        return node;
      }
      return Array.isArray(nextChildren)
        ? React.cloneElement(node, propOverrides ?? undefined, ...nextChildren)
        : React.cloneElement(node, propOverrides ?? undefined, nextChildren);
    }
    return propOverrides ? React.cloneElement(node, propOverrides) : node;
  }

  // Intrinsic DOM element
  if (SKIP_INTRINSIC_TAGS.has(elemType)) {
    return node;
  }

  let propOverrides: Record<string, unknown> | null = null;
  for (const propName of TRANSLATABLE_STRING_PROPS) {
    const val = rawProps[propName];
    if (typeof val === 'string' && CJK_CHECK_RE.test(val)) {
      const nextVal = translateUiText(val, 'en');
      if (nextVal !== val) {
        propOverrides = propOverrides || {};
        propOverrides[propName] = nextVal;
      }
    }
  }
  if (elemType === 'optgroup' && typeof rawProps.label === 'string' && CJK_CHECK_RE.test(rawProps.label)) {
    const nextLabel = translateUiText(rawProps.label, 'en');
    if (nextLabel !== rawProps.label) {
      propOverrides = propOverrides || {};
      propOverrides.label = nextLabel;
    }
  }

  const origChildren = rawProps.children as React.ReactNode;
  const nextChildren =
    origChildren !== undefined ? localizeUiNode(origChildren, locale) : origChildren;

  if (!propOverrides && nextChildren === origChildren) {
    return node;
  }
  if (origChildren === undefined) {
    return React.cloneElement(node, propOverrides ?? undefined);
  }
  return Array.isArray(nextChildren)
    ? React.cloneElement(node, propOverrides ?? undefined, ...nextChildren)
    : React.cloneElement(node, propOverrides ?? undefined, nextChildren);
}

export interface I18nContextValue {
  locale: UiLocale;
  isEn: boolean;
  setLocale: (next: UiLocale) => void;
  toggleLocale: () => void;
  t: (zhText: string) => string;
  tx: (zhText: string, enText: string) => string;
  localizeNode: <T extends React.ReactNode>(node: T) => T;
}

function buildContextValue(
  locale: UiLocale,
  setLocale: (next: UiLocale) => void,
  toggleLocale: () => void
): I18nContextValue {
  const isEn = locale === 'en';
  return {
    locale,
    isEn,
    setLocale,
    toggleLocale,
    t: (zhText: string) => (isEn ? translateUiText(zhText, 'en') : zhText),
    tx: (zhText: string, enText: string) => (isEn ? enText : zhText),
    localizeNode: <T extends React.ReactNode>(node: T): T =>
      (isEn ? localizeUiNode(node, 'en') : node) as T,
  };
}

const DEFAULT_I18N_VALUE = buildContextValue(
  DEFAULT_UI_LOCALE,
  () => {},
  () => {}
);

export const I18nContext = createContext<I18nContextValue>(DEFAULT_I18N_VALUE);

export interface I18nProviderProps {
  /** Explicit locale (used by SSR tests or controlled embeds); locks initial mount locale when set */
  initialLocale?: UiLocale;
  /** Non-locking SSR initial locale seed read from the request `hidesign_locale` cookie in RootLayout */
  serverLocale?: UiLocale;
  children: React.ReactNode;
}

export const I18nProvider: React.FC<I18nProviderProps> = ({
  initialLocale,
  serverLocale,
  children,
}) => {
  const [catalogRevision, setCatalogRevision] = useState(0);
  const switchSeqRef = useRef(0);
  const selfDispatchingRef = useRef(false);
  const [locale, setLocaleState] = useState<UiLocale>(() => {
    const resolved = initialLocale
      ? normalizeUiLocale(initialLocale)
      : serverLocale
        ? normalizeUiLocale(serverLocale)
        : DEFAULT_UI_LOCALE;
    if (typeof window !== 'undefined') {
      currentClientLocale = resolved;
    }
    return resolved;
  });

  // Sync controlled initialLocale changes if provided
  useEffect(() => {
    if (initialLocale) {
      const seq = ++switchSeqRef.current;
      const norm = normalizeUiLocale(initialLocale);
      if (norm === 'en' && typeof window !== 'undefined' && !isEnglishExactCatalogLoaded()) {
        void ensureEnglishExactCatalogLoaded()
          .then(() => {
            if (switchSeqRef.current !== seq) return;
            setLocaleState('en');
            currentClientLocale = 'en';
            setCatalogRevision((r) => r + 1);
          })
          .catch(() => {
            if (switchSeqRef.current !== seq) return;
            setLocaleState('en');
            currentClientLocale = 'en';
          });
        return;
      }
      setLocaleState(norm);
      currentClientLocale = norm;
    }
  }, [initialLocale]);

  // Hydrate persisted locale before first browser paint without causing React SSR hydration mismatch
  useIsomorphicLayoutEffect(() => {
    ensureApiFetchLocaleHeader();
    const seq = ++switchSeqRef.current;
    if (initialLocale) {
      const norm = normalizeUiLocale(initialLocale);
      if (norm === 'en' && typeof window !== 'undefined' && !isEnglishExactCatalogLoaded()) {
        void ensureEnglishExactCatalogLoaded()
          .then(() => {
            if (switchSeqRef.current !== seq) return;
            persistBrowserLocale('en');
            setCatalogRevision((r) => r + 1);
          })
          .catch(() => {
            if (switchSeqRef.current !== seq) return;
            persistBrowserLocale('en');
          });
        return;
      }
      persistBrowserLocale(norm);
      return;
    }
    const persisted = readPersistedBrowserLocale();
    const target = persisted && persisted !== locale ? persisted : locale;
    if (target === 'en' && typeof window !== 'undefined' && !isEnglishExactCatalogLoaded()) {
      void ensureEnglishExactCatalogLoaded()
        .then(() => {
          if (switchSeqRef.current !== seq) return;
          persistBrowserLocale('en');
          setLocaleState('en');
          setCatalogRevision((r) => r + 1);
        })
        .catch(() => {
          if (switchSeqRef.current !== seq) return;
          persistBrowserLocale('en');
          setLocaleState('en');
        });
      return;
    }
    persistBrowserLocale(target);
    if (persisted && persisted !== locale) {
      setLocaleState(persisted);
    }
  }, []);

  // Automatic catalog recovery if initial switch to 'en' occurred while offline
  useEffect(() => {
    if (typeof window === 'undefined' || locale !== 'en' || isEnglishExactCatalogLoaded()) {
      return;
    }
    let cancelled = false;
    const retryLoadCatalog = () => {
      if (cancelled || isEnglishExactCatalogLoaded()) return;
      void ensureEnglishExactCatalogLoaded()
        .then(() => {
          if (!cancelled) {
            setCatalogRevision((r) => r + 1);
          }
        })
        .catch(() => undefined);
    };
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        retryLoadCatalog();
      }
    };
    window.addEventListener('online', retryLoadCatalog);
    window.addEventListener('focus', retryLoadCatalog);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      cancelled = true;
      window.removeEventListener('online', retryLoadCatalog);
      window.removeEventListener('focus', retryLoadCatalog);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [locale, catalogRevision]);

  const setLocale = useCallback((nextRaw: UiLocale) => {
    const next = normalizeUiLocale(nextRaw);
    const seq = ++switchSeqRef.current;
    const commitSwitch = () => {
      persistBrowserLocale(next);
      setLocaleState(next);
      if (typeof window !== 'undefined') {
        selfDispatchingRef.current = true;
        try {
          window.dispatchEvent(new CustomEvent<UiLocale>(LOCALE_CHANGE_EVENT, { detail: next }));
        } finally {
          selfDispatchingRef.current = false;
        }
      }
    };
    if (next === 'en' && typeof window !== 'undefined' && !isEnglishExactCatalogLoaded()) {
      void ensureEnglishExactCatalogLoaded()
        .then(() => {
          if (switchSeqRef.current !== seq) return;
          setCatalogRevision((r) => r + 1);
          commitSwitch();
        })
        .catch(() => {
          if (switchSeqRef.current !== seq) return;
          commitSwitch();
        });
      return;
    }
    commitSwitch();
  }, []);

  const toggleLocale = useCallback(() => {
    setLocale(locale === 'en' ? 'zh' : 'en');
  }, [locale, setLocale]);

  // Keep multiple tabs and sibling portals in sync
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const applySyncedLocaleDom = (next: UiLocale) => {
      currentClientLocale = next;
      try {
        document.documentElement.lang = next === 'en' ? 'en' : 'zh-CN';
        document.documentElement.setAttribute('data-locale', next);
      } catch {
        // ignore
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === UI_LOCALE_STORAGE_KEY && e.newValue) {
        const next = normalizeUiLocale(e.newValue);
        const seq = ++switchSeqRef.current;
        if (next === 'en' && !isEnglishExactCatalogLoaded()) {
          void ensureEnglishExactCatalogLoaded()
            .then(() => {
              if (switchSeqRef.current !== seq) return;
              applySyncedLocaleDom('en');
              setCatalogRevision((r) => r + 1);
              setLocaleState('en');
            })
            .catch(() => {
              if (switchSeqRef.current !== seq) return;
              applySyncedLocaleDom('en');
              setLocaleState('en');
            });
          return;
        }
        applySyncedLocaleDom(next);
        setLocaleState(next);
      }
    };
    const onCustom = (e: Event) => {
      if (selfDispatchingRef.current) return;
      const detail = (e as CustomEvent<UiLocale>).detail;
      if (detail === 'en' || detail === 'zh') {
        const seq = ++switchSeqRef.current;
        if (detail === 'en' && !isEnglishExactCatalogLoaded()) {
          void ensureEnglishExactCatalogLoaded()
            .then(() => {
              if (switchSeqRef.current !== seq) return;
              applySyncedLocaleDom('en');
              setCatalogRevision((r) => r + 1);
              setLocaleState('en');
            })
            .catch(() => {
              if (switchSeqRef.current !== seq) return;
              applySyncedLocaleDom('en');
              setLocaleState('en');
            });
          return;
        }
        applySyncedLocaleDom(detail);
        setLocaleState(detail);
      }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(LOCALE_CHANGE_EVENT, onCustom);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(LOCALE_CHANGE_EVENT, onCustom);
    };
  }, []);

  const value = useMemo(
    () => buildContextValue(locale, setLocale, toggleLocale),
    [locale, setLocale, toggleLocale, catalogRevision]
  );

  return (
    <I18nContext.Provider value={value}>
      <KitLocaleProvider locale={locale}>{children}</KitLocaleProvider>
    </I18nContext.Provider>
  );
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
