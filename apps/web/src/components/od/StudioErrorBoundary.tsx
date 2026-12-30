'use client';

import React from 'react';
import { RotateCcw } from 'lucide-react';
import { I18nContext } from '../../lib/i18n';
import { HiDesignMark } from './HiDesignMark';
import { LanguageSwitcher } from './LanguageSwitcher';
import { ThemeSwitcher } from './ThemeSwitcher';

interface State {
  hasError: boolean;
  message: string;
}

export class StudioErrorBoundary extends React.Component<
  { children: React.ReactNode },
  State
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || '界面渲染出现异常' };
  }

  componentDidCatch(error: Error) {
    // eslint-disable-next-line no-console
    console.error('[HiDesign ErrorBoundary]', error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <I18nContext.Consumer>
          {({ t, tx }) => (
            <div className="grid min-h-screen place-items-center bg-[#fcfbf9] p-6">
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
                <h2 className="text-[15px] font-semibold text-[#181715]">
                  {tx('工作区渲染异常', 'Workspace Render Error')}
                </h2>
                <p className="mt-2 text-[12.5px] leading-relaxed text-[#68665f]">
                  {t(this.state.message)}
                </p>
                <div className="mt-5 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      this.setState({ hasError: false, message: '' });
                    }}
                    className="inline-flex items-center gap-1.5 rounded-[7px] border border-transparent bg-[#181715] px-3.5 py-1.5 text-[12px] font-medium whitespace-nowrap text-white hover:bg-[#2e2c29]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> {tx('尝试恢复', 'Try Recovery')}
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
            </div>
          )}
        </I18nContext.Consumer>
      );
    }
    return this.props.children;
  }
}
