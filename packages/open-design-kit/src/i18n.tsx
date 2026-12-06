'use client';

import React, { createContext, useContext, useMemo } from 'react';

export type KitUiLocale = 'zh' | 'en';

export interface KitI18nContextValue {
  locale: KitUiLocale;
  isEn: boolean;
  tx: (zh: string, en: string) => string;
}

const DEFAULT_KIT_I18N: KitI18nContextValue = {
  locale: 'zh',
  isEn: false,
  tx: (zh: string) => zh,
};

export const KitI18nContext = createContext<KitI18nContextValue>(DEFAULT_KIT_I18N);

export function normalizeKitLocale(raw?: unknown): KitUiLocale {
  if (typeof raw === 'string' && /^en(?:\b|[-_])/i.test(raw.trim())) {
    return 'en';
  }
  return 'zh';
}

export const KitLocaleProvider: React.FC<{
  locale: KitUiLocale;
  children: React.ReactNode;
}> = ({ locale, children }) => {
  const normalized = normalizeKitLocale(locale);
  const value = useMemo<KitI18nContextValue>(
    () => ({
      locale: normalized,
      isEn: normalized === 'en',
      tx: (zh: string, en: string) => (normalized === 'en' ? en : zh),
    }),
    [normalized]
  );
  return <KitI18nContext.Provider value={value}>{children}</KitI18nContext.Provider>;
};

export function useKitLocale(explicitLocale?: KitUiLocale): KitI18nContextValue {
  const ctx = useContext(KitI18nContext);
  if (explicitLocale) {
    const norm = normalizeKitLocale(explicitLocale);
    return norm === ctx.locale
      ? ctx
      : {
          locale: norm,
          isEn: norm === 'en',
          tx: (zh: string, en: string) => (norm === 'en' ? en : zh),
        };
  }
  return ctx;
}
