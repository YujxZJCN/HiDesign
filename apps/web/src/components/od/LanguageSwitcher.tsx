'use client';

import React from 'react';
import { useI18n } from '../../lib/i18n';

export interface LanguageSwitcherProps {
  variant?: 'chrome' | 'surface';
  className?: string;
}

/**
 * Compact studio language toggle (`中 / EN`).
 * Renders a single accessible button with dual-segment visual state so users of either
 * language can spot and toggle the active UI language in one click or keypress.
 */
export const LanguageSwitcher: React.FC<LanguageSwitcherProps> = React.memo(
  ({ variant = 'chrome', className = '' }) => {
    const { locale, isEn, toggleLocale } = useI18n();

    const shellClass =
      variant === 'surface'
        ? 'border-black/[0.08] bg-[#f4f3ef] hover:border-black/[0.14]'
        : 'border-black/[0.07] bg-black/[0.035] hover:bg-black/[0.055]';
    const heightClass = /\bh-(?:\[|[0-9]|full|auto)/.test(className) ? '' : 'h-7';

    const label = isEn ? 'Switch interface language to Chinese (切换为中文)' : '切换界面语言为英文 (Switch to English)';

    return (
      <button
        type="button"
        data-hidesign-lang-switcher="true"
        data-active-locale={locale}
        data-i18n-raw="true"
        onClick={toggleLocale}
        aria-label={label}
        title={label}
        className={`inline-flex ${heightClass} shrink-0 cursor-pointer select-none items-center gap-0.5 rounded-[6px] border p-[2px] text-[11px] leading-none whitespace-nowrap transition ${shellClass} ${className}`}
      >
        <span
          className={`inline-flex h-full min-w-[20px] items-center justify-center rounded-[3px] px-1.5 transition ${
            !isEn
              ? 'bg-white font-semibold text-[#181715] shadow-[0_1px_2px_rgba(24,23,21,0.08)]'
              : 'font-medium text-[#68665f] hover:text-[#181715]'
          }`}
        >
          中
        </span>
        <span
          className={`inline-flex h-full min-w-[22px] items-center justify-center rounded-[3px] px-1.5 font-mono tracking-tight transition ${
            isEn
              ? 'bg-white font-semibold text-[#181715] shadow-[0_1px_2px_rgba(24,23,21,0.08)]'
              : 'font-medium text-[#68665f] hover:text-[#181715]'
          }`}
        >
          EN
        </span>
      </button>
    );
  }
);

LanguageSwitcher.displayName = 'LanguageSwitcher';
