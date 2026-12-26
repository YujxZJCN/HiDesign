'use client';

import React from 'react';
import { ZH_TO_EN_EXACT } from '@hidesign/shared/i18n-catalog';
import { registerEnglishExactCatalog, type UiLocale } from '@hidesign/shared/i18n';
import { I18nProvider } from './i18n';

registerEnglishExactCatalog(ZH_TO_EN_EXACT);

export const EnglishI18nProvider: React.FC<{
  serverLocale?: UiLocale;
  children: React.ReactNode;
}> = ({ serverLocale, children }) => (
  <I18nProvider serverLocale={serverLocale}>{children}</I18nProvider>
);
