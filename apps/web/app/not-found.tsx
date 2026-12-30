'use client';

import React from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { HiDesignMark } from '../src/components/od/HiDesignMark';
import { LanguageSwitcher } from '../src/components/od/LanguageSwitcher';
import { ThemeSwitcher } from '../src/components/od/ThemeSwitcher';
import { useI18n } from '../src/lib/i18n';

export default function NotFoundPage() {
  const { tx } = useI18n();

  return (
    <main
      data-hidesign-not-found="true"
      className="od-viewport-shell grid h-screen w-full place-items-center overflow-y-auto bg-[#fcfbf9] p-4"
    >
      <div className="w-full max-w-sm rounded-[10px] border border-black/[0.09] bg-white p-6 shadow-[0_6px_20px_-6px_rgba(24,23,21,0.08)]">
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

        <span className="inline-flex items-center rounded-[5px] bg-[#f4f3ef] px-2 py-0.5 font-mono text-[11px] font-medium text-[#57554e]">
          404
        </span>
        <h1 className="mt-2.5 text-[15px] font-semibold text-[#181715]">
          {tx('页面不存在或已移除', 'Page Not Found')}
        </h1>
        <p className="mt-1.5 text-[12.5px] leading-relaxed text-[#68665f]">
          {tx(
            '当前访问的地址不存在，请检查链接或返回工作台首页。',
            'The requested address does not exist. Check the URL or return to the studio.'
          )}
        </p>

        <div className="mt-5">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 rounded-[7px] border border-transparent bg-[#181715] px-3.5 py-1.5 text-[12px] font-medium whitespace-nowrap text-white hover:bg-[#2e2c29]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {tx('返回首页', 'Back to Home')}
          </Link>
        </div>
      </div>
    </main>
  );
}
