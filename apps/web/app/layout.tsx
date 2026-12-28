import React from 'react';
import type { Metadata, Viewport } from 'next';
import { cookies } from 'next/headers';
import {
  DEFAULT_UI_LOCALE,
  normalizeUiLocale,
  UI_LOCALE_COOKIE_NAME,
  type UiLocale,
} from '@hidesign/shared/i18n';
import './globals.css';
import { I18nProvider } from '../src/lib/i18n';
import { EnglishI18nProvider } from '../src/lib/i18nEnProvider';

export const metadata: Metadata = {
  title: 'HiDesign',
  description: 'HiDesign — AI Product Design & Prototyping Studio',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export async function resolveRootLayoutLocale(
  readCookieValue?: () => string | undefined | Promise<string | undefined>
): Promise<UiLocale> {
  try {
    const rawCookie = readCookieValue
      ? await readCookieValue()
      : (await cookies()).get(UI_LOCALE_COOKIE_NAME)?.value;
    if (typeof rawCookie === 'string' && rawCookie.trim()) {
      const decoded = decodeURIComponent(rawCookie).trim();
      if (decoded) return normalizeUiLocale(decoded);
    }
  } catch {
    // Safe fallback when invoked outside a Next.js request context (e.g. unit tests or static generation)
  }
  return DEFAULT_UI_LOCALE;
}

export function renderRootLayoutDocument(
  children: React.ReactNode,
  ssrLocale: UiLocale
): React.ReactElement {
  const htmlLang = ssrLocale === 'en' ? 'en' : 'zh-CN';
  return (
    <html lang={htmlLang} data-locale={ssrLocale} suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              "window.EXCALIDRAW_ASSET_PATH='/excalidraw-assets/';try{var l=null;try{l=localStorage.getItem('hidesign_locale');}catch(_){}if(l!=='en'&&l!=='zh'){var m=document.cookie.match(/(?:^|;\\s*)hidesign_locale=([^;]+)/);if(m){var c=decodeURIComponent(m[1]).trim().toLowerCase();if(c==='en'||c.indexOf('en-')===0||c.indexOf('en_')===0)l='en';else if(c==='zh'||c.indexOf('zh-')===0||c.indexOf('zh_')===0)l='zh';}}if(l==='en'||l==='zh'){document.documentElement.lang=l==='en'?'en':'zh-CN';document.documentElement.setAttribute('data-locale',l);}}catch(_){}",
          }}
        />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="preload"
          href="/fonts/misans/MiSansVF.3ee7f36171786397.50.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        {ssrLocale !== 'en' && (
          <>
            <link
              rel="preload"
              href="/fonts/misans/MiSansVF.16240990c6f7f7dd.0.woff2"
              as="font"
              type="font/woff2"
              crossOrigin="anonymous"
            />
            <link
              rel="preload"
              href="/fonts/misans/MiSansVF.1fa3a293a561985c.1.woff2"
              as="font"
              type="font/woff2"
              crossOrigin="anonymous"
            />
            <link
              rel="preload"
              href="/fonts/misans/MiSansVF.235af3ebfd0343d5.2.woff2"
              as="font"
              type="font/woff2"
              crossOrigin="anonymous"
            />
          </>
        )}
        <link href="/fonts/misans/misans-vf.css" rel="stylesheet" />
      </head>
      <body className="od-viewport-shell h-screen overflow-hidden bg-[#fcfbf9] text-[#3a3935] antialiased">
        {ssrLocale === 'en' ? (
          <EnglishI18nProvider serverLocale={ssrLocale}>{children}</EnglishI18nProvider>
        ) : (
          <I18nProvider serverLocale={ssrLocale}>{children}</I18nProvider>
        )}
      </body>
    </html>
  );
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const ssrLocale = await resolveRootLayoutLocale();
  return renderRootLayoutDocument(children, ssrLocale);
}
