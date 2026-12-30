'use client';

import React, { useEffect } from 'react';
import { RotateCcw } from 'lucide-react';
import './globals.css';
import { HiDesignMark } from '../src/components/od/HiDesignMark';
import { LanguageSwitcher } from '../src/components/od/LanguageSwitcher';
import { ThemeSwitcher } from '../src/components/od/ThemeSwitcher';
import { I18nProvider, useI18n } from '../src/lib/i18n';
import { EnglishI18nProvider } from '../src/lib/i18nEnProvider';
import { StudioThemeProvider } from '../src/lib/studioTheme';
import { buildStudioThemePrepaintScript } from '../src/lib/studioThemeShared';

const GLOBAL_ERROR_PREPAINT_SCRIPT = `try{var l=null;try{l=localStorage.getItem('hidesign_locale');}catch(_){}if(l!=='en'&&l!=='zh'){var m=document.cookie.match(/(?:^|;\\s*)hidesign_locale=([^;]+)/);if(m){var c=decodeURIComponent(m[1]).trim().toLowerCase();if(c==='en'||c.indexOf('en-')===0||c.indexOf('en_')===0)l='en';else if(c==='zh'||c.indexOf('zh-')===0||c.indexOf('zh_')===0)l='zh';}}if(l==='en'||l==='zh'){document.documentElement.lang=l==='en'?'en':'zh-CN';document.documentElement.setAttribute('data-locale',l);}}catch(_){}${buildStudioThemePrepaintScript()}`;

function GlobalErrorCard({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const { t, tx } = useI18n();

  return (
    <main
      data-hidesign-global-error="true"
      className="od-viewport-shell grid h-screen w-full place-items-center overflow-y-auto bg-[#fcfbf9] p-4"
    >
      <div className="w-full max-w-md rounded-[10px] border border-black/[0.1] bg-white p-6 shadow-[0_6px_20px_-6px_rgba(24,23,21,0.08)]">
        <div className="mb-4 flex items-center justify-between gap-2 border-b border-black/[0.06] pb-3">
          <div className="inline-flex items-center gap-1.5 text-[#181715]">
            <HiDesignMark size={20} />
            <span className="text-[12.5px] font-semibold tracking-[-0.01em]">HiDesign</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <ThemeSwitcher variant="surface" />
            <LanguageSwitcher variant="surface" />
          </div>
        </div>

        <h1 className="text-[15px] font-semibold text-[#181715]">
          {tx('应用加载异常', 'Application Load Error')}
        </h1>
        <p className="mt-2 text-[12.5px] leading-relaxed text-[#68665f]">
          {t(error?.message || '页面渲染出现未知异常，请重试或返回首页。')}
        </p>

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => reset()}
            className="inline-flex items-center gap-1.5 rounded-[7px] border border-transparent bg-[#181715] px-3.5 py-1.5 text-[12px] font-medium whitespace-nowrap text-white hover:bg-[#2e2c29]"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {tx('重试加载', 'Try Again')}
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex items-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white px-3.5 py-1.5 text-[12px] whitespace-nowrap text-[#57554e] hover:bg-[#f4f3ef]"
          >
            {tx('刷新页面', 'Reload Page')}
          </button>
        </div>
      </div>
    </main>
  );
}

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // eslint-disable-next-line no-console
    console.error('[HiDesign GlobalError]', error);
  }, [error]);

  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: GLOBAL_ERROR_PREPAINT_SCRIPT,
          }}
        />
      </head>
      <body className="od-viewport-shell h-screen overflow-hidden bg-[var(--bg)] text-[var(--text)] antialiased">
        <StudioThemeProvider>
          <EnglishI18nProvider>
            <I18nProvider>
              <GlobalErrorCard error={error} reset={reset} />
            </I18nProvider>
          </EnglishI18nProvider>
        </StudioThemeProvider>
      </body>
    </html>
  );
}
