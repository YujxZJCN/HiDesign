'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { AlertCircle, ArrowLeft, CheckCircle2, Loader2 } from 'lucide-react';
import { HiDesignMark } from '../../src/components/od/HiDesignMark';
import { LanguageSwitcher } from '../../src/components/od/LanguageSwitcher';
import { ThemeSwitcher } from '../../src/components/od/ThemeSwitcher';
import { RawText, useI18n } from '../../src/lib/i18n';

function ResetPasswordInner() {
  const { isEn, t, localizeNode } = useI18n();
  const searchParams = useSearchParams();
  const tokenFromUrl = (searchParams.get('token') || '').trim();

  const [token, setToken] = useState(tokenFromUrl);
  const [checking, setChecking] = useState(Boolean(tokenFromUrl));
  const [tokenValid, setTokenValid] = useState<boolean | null>(null);
  const [emailHint, setEmailHint] = useState<string | null>(null);
  const [invalidReason, setInvalidReason] = useState<string | null>(null);

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    setToken(tokenFromUrl);
    if (!tokenFromUrl) {
      setChecking(false);
      setTokenValid(false);
      setInvalidReason('链接缺少重置令牌，请重新从登录页发起「忘记密码」。');
      return;
    }
    let cancelled = false;
    setChecking(true);
    setError(null);
    fetch(`/api/auth/reset-password?token=${encodeURIComponent(tokenFromUrl)}`, {
      cache: 'no-store',
    })
      .then((r) => r.json().then((j) => ({ ok: r.ok, status: r.status, json: j })))
      .then(({ ok, json }) => {
        if (cancelled) return;
        const data = json as {
          valid?: boolean;
          emailHint?: string;
          reason?: 'expired' | 'used' | 'invalid';
          error?: string;
        };
        if (ok && data.valid) {
          setTokenValid(true);
          setEmailHint(data.emailHint || null);
          setInvalidReason(null);
        } else {
          setTokenValid(false);
          setInvalidReason(
            data.error ||
              (data.reason === 'used'
                ? '该重置链接已被使用，请重新发起找回密码。'
                : data.reason === 'expired'
                  ? '该重置链接已超过 30 分钟有效期，请重新发起找回密码。'
                  : '重置链接无效或已失效，请重新发起找回密码。')
          );
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTokenValid(false);
          setInvalidReason('无法校验重置链接，请检查网络连接后重试。');
        }
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tokenFromUrl]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (newPassword.length < 6) {
      setError('新密码至少需要 6 位字符');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, newPassword }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        setError(json.error || '重置密码失败');
        return;
      }
      setDone(true);
    } catch {
      setError('网络异常，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return localizeNode(
    <main className="od-viewport-shell od-safe-modal-overlay thin-scroll flex h-screen w-full overflow-y-auto bg-[#f4f3ef] p-4">
      <div className="m-auto w-full max-w-sm rounded-[12px] border border-black/[0.1] bg-white p-6 shadow-[0_18px_48px_rgba(24,23,21,0.1)]">
        <div className="flex items-center justify-between gap-2 border-b border-black/[0.06] pb-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <HiDesignMark size={32} />
            <div className="min-w-0">
              <h1 className="truncate text-[14.5px] font-medium text-[#181715]">重置登录密码</h1>
              <p className="truncate text-[11px] text-[#8a8880]">HiDesign 账号安全恢复</p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <ThemeSwitcher variant="surface" />
            <LanguageSwitcher variant="surface" />
          </div>
        </div>

        {checking ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-[#68665f]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>正在校验重置链接...</span>
          </div>
        ) : done ? (
          <div className="mt-5 space-y-4 text-center">
            <div className="mx-auto grid h-10 w-10 place-items-center rounded-full bg-emerald-50 text-emerald-700">
              <CheckCircle2 className="h-5 w-5" />
            </div>
            <div className="space-y-1">
              <div className="text-[14px] font-medium text-[#181715]">密码已成功重置</div>
              <p className="text-[12px] leading-relaxed text-[#68665f]">
                所有旧设备的登录会话已自动下线，现在可以使用新密码重新登录。
              </p>
            </div>
            <Link
              href="/"
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] bg-[#181715] py-2 text-[12.5px] font-medium text-white hover:bg-[#2e2c29]"
            >
              前往登录 HiDesign
            </Link>
          </div>
        ) : tokenValid === false ? (
          <div className="mt-5 space-y-4">
            <div className="flex items-start gap-2 rounded-[8px] border border-red-200 bg-red-50/75 p-3 text-[12px] leading-relaxed text-red-800">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t(invalidReason || '重置链接无效或已过期')}</span>
            </div>
            <Link
              href="/"
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-[7px] border border-black/[0.12] bg-white py-2 text-[12px] font-medium text-[#181715] hover:bg-[#f4f3ef]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              返回首页重新登录或找回密码
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-4 space-y-3 text-[12px]">
            {emailHint && (
              <div className="rounded-[7px] border border-black/[0.07] bg-[#faf9f6] px-3 py-2 text-[11.5px] text-[#57554e]">
                {isEn ? (
                  <>
                    Setting a new password for{' '}
                    <strong className="font-mono text-[#181715]">
                      <RawText>{emailHint}</RawText>
                    </strong>
                  </>
                ) : (
                  <>
                    正在为账号{' '}
                    <strong className="font-mono text-[#181715]">
                      <RawText>{emailHint}</RawText>
                    </strong>{' '}
                    设置新密码
                  </>
                )}
              </div>
            )}
            <label className="block">
              <span className="font-medium text-[#181715]">新密码</span>
              <input
                type="password"
                required
                minLength={6}
                autoFocus
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="至少 6 位字符"
                className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
              />
            </label>
            <label className="block">
              <span className="font-medium text-[#181715]">确认新密码</span>
              <input
                type="password"
                required
                minLength={6}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="再次输入新密码"
                className="mt-1 w-full rounded-[7px] border border-black/[0.1] bg-[#faf9f6] px-3 py-2 outline-none focus:border-black/[0.3] focus:bg-white"
              />
            </label>
            {error && <div className="text-[11.5px] text-red-600">{t(error)}</div>}
            <button
              type="submit"
              disabled={submitting || !newPassword || !confirmPassword}
              className="mt-2 w-full rounded-[7px] bg-[#181715] py-2 text-[12px] font-medium text-white hover:bg-[#2e2c29] disabled:opacity-40"
            >
              {submitting ? '重置中...' : '确认重置密码'}
            </button>
            <Link
              href="/"
              className="inline-flex w-full items-center justify-center gap-1 py-1 text-[11.5px] text-[#68665f] hover:text-[#181715]"
            >
              <ArrowLeft className="h-3 w-3" />
              返回登录页
            </Link>
          </form>
        )}
      </div>
    </main>
  );
}

function ResetPasswordFallback() {
  const { tx } = useI18n();
  return (
    <main className="od-viewport-shell flex h-screen w-full items-center justify-center bg-[#f4f3ef] text-[12.5px] text-[#68665f]">
      {tx('加载中...', 'Loading...')}
    </main>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={<ResetPasswordFallback />}>
      <ResetPasswordInner />
    </Suspense>
  );
}
