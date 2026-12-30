'use client';

import React from 'react';
import { Moon, Sun } from 'lucide-react';
import { useI18n } from '../../lib/i18n';
import { useStudioTheme } from '../../lib/studioTheme';

export interface ThemeSwitcherProps {
  variant?: 'chrome' | 'surface';
  className?: string;
}

/**
 * Compact studio appearance toggle (`Light / Dark`, with `Alt/Option + Click` to restore `Follow System`).
 * Both Sun and Moon icons are rendered and switched via CSS `html[data-studio-theme="dark"]`
 * so Frame-0 pre-paint appearance matches 1:1 with zero SSR hydration flicker.
 */
export const ThemeSwitcher: React.FC<ThemeSwitcherProps> = React.memo(
  ({ variant = 'chrome', className = '' }) => {
    const { tx } = useI18n();
    const { mode, resolvedTheme, setThemeMode, toggleTheme } = useStudioTheme();

    const shellClass =
      variant === 'surface'
        ? 'border border-black/[0.08] bg-[#f4f3ef] text-[#57554e] hover:border-black/[0.14] hover:text-[#181715]'
        : 'text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]';
    const sizeClass = /\bh-(?:\[|[0-9]|full|auto)/.test(className) ? '' : 'h-7 w-7';

    const label =
      mode === 'system'
        ? resolvedTheme === 'dark'
          ? tx(
              '切换为浅色外观（当前跟随系统）',
              'Switch to light appearance (currently following system)'
            )
          : tx(
              '切换为深色外观（当前跟随系统）',
              'Switch to dark appearance (currently following system)'
            )
        : resolvedTheme === 'dark'
          ? tx(
              '切换为浅色外观（Option+点击跟随系统）',
              'Switch to light appearance (Option-click for system)'
            )
          : tx(
              '切换为深色外观（Option+点击跟随系统）',
              'Switch to dark appearance (Option-click for system)'
            );

    return (
      <button
        type="button"
        data-hidesign-theme-switcher="true"
        data-studio-theme-mode={mode}
        data-studio-theme-resolved={resolvedTheme}
        onClick={(e) => {
          if (e.altKey) {
            setThemeMode('system');
            return;
          }
          toggleTheme();
        }}
        aria-label={label}
        title={label}
        className={`inline-flex ${sizeClass} shrink-0 cursor-pointer select-none items-center justify-center rounded-[6px] transition ${shellClass} ${className}`}
      >
        <Moon className="od-theme-icon-moon h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <Sun className="od-theme-icon-sun h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      </button>
    );
  }
);

ThemeSwitcher.displayName = 'ThemeSwitcher';
