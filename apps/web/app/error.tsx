'use client';

import React, { useEffect } from 'react';
import Link from 'next/link';
import { ArrowLeft, RotateCcw } from 'lucide-react';
import { HiDesignMark } from '../src/components/od/HiDesignMark';
import { LanguageSwitcher } from '../src/components/od/LanguageSwitcher';
import { ThemeSwitcher } from '../src/components/od/ThemeSwitcher';
import { useI18n } from '../src/lib/i18n';

export default function RouteErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const { t, tx } = useI18n();

  useEffect(() => {
    // eslint-disable-next-line no-console
    console.error('[HiDesign RouteError]', error);
  }, [error]);

  return (
    <main
      data-hidesign-route-error="true"
      className="od-viewport-shell grid h-screen w-full place-items-center overflow-y-auto bg-[#fcfbf9] p-4"
    >
      <div className="w-full max-w-md rounded-[10px] border border-black/[0.1] bg-white p-6 shadow-[0_6px_20px_-6px_rgba(24,23,21,0.08)]">
        <div className="mb-4 flex items-center justify-between gap-2 border-b border-black/[0.06] pb-3">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-[#181715] transition hover:opacity-80"
          >
            <HiDesignMark size={20} />
            <span className="text-[12.5px] font-semibold tracking-[-0.01em]">HiDesign</span>
          </Link>
          <div className="flex shrink-0 items-center gap-1.5">
            <ThemeSwitcher variant="surface" />
            <LanguageSwitcher variant="surface" />
          </div>
        </div>

        <h1 className="text-[15px] font-semibold text-[#181715]">
          {tx('页面加载出现异常', 'Page Load Error')}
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
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white px-3.5 py-1.5 text-[12px] whitespace-nowrap text-[#57554e] hover:bg-[#f4f3ef]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {tx('返回首页', 'Back to Home')}
          </Link>
        </div>
      </div>
    </main>
  );
}
