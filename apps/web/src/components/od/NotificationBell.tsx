'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AtSign,
  Bell,
  CheckCheck,
  Shield,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import {
  formatLocalizedNotification,
  formatSystemWorkspaceDisplayName,
  type NotificationRecord,
  type UiLocale,
} from '@hidesign/shared';
import { subscribeSharedNotificationStream } from '../../lib/notificationStreamCoordinator';
import { RawText, useI18n } from '../../lib/i18n';

export interface NotificationWorkspaceSyncEvent {
  deletedWorkspaceId?: string;
  renamedWorkspaceId?: string;
  workspaceName?: string;
  resourcesUpdatedWorkspaceId?: string;
}

interface NotificationBellProps {
  enabled: boolean;
  userId?: string;
  currentWorkspaceId?: string;
  /** Optional externally pushed notification from an active project WebSocket room */
  incomingNotification?: { notification: NotificationRecord; unreadCount?: number } | null;
  onRealtimeNotificationReceived?: (notification: NotificationRecord) => void;
  onWorkspaceSyncEvent?: (event: NotificationWorkspaceSyncEvent) => void;
  onNavigateNotification: (notification: NotificationRecord) => Promise<void> | void;
  onUnauthorized?: () => void;
}

function formatRelativeTime(iso: string, locale: UiLocale = 'zh'): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (locale === 'en') {
    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    const d = new Date(ts);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

export const NotificationBell: React.NamedExoticComponent<NotificationBellProps> = React.memo(({
  enabled,
  userId,
  currentWorkspaceId,
  incomingNotification,
  onRealtimeNotificationReceived,
  onWorkspaceSyncEvent,
  onNavigateNotification,
  onUnauthorized,
}) => {
  const { locale, isEn, t, localizeNode } = useI18n();
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notifications, setNotifications] = useState<NotificationRecord[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastHandledIncomingIdRef = useRef<string | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;
  const onRealtimeNotificationReceivedRef = useRef(onRealtimeNotificationReceived);
  onRealtimeNotificationReceivedRef.current = onRealtimeNotificationReceived;
  const onWorkspaceSyncEventRef = useRef(onWorkspaceSyncEvent);
  onWorkspaceSyncEventRef.current = onWorkspaceSyncEvent;

  const fetchNotifications = useCallback(async () => {
    if (!enabled || !userId) return;
    setLoading(true);
    try {
      const res = await fetch('/api/notifications?limit=40', { cache: 'no-store' });
      if (res.status === 401) {
        onUnauthorizedRef.current?.();
        return;
      }
      if (!res.ok) return;
      const json = (await res.json()) as {
        notifications?: NotificationRecord[];
        unreadCount?: number;
      };
      if (Array.isArray(json.notifications)) {
        seenIdsRef.current = new Set(json.notifications.map((n) => n.id));
        setNotifications(json.notifications);
        setUnreadCount(
          typeof json.unreadCount === 'number'
            ? json.unreadCount
            : json.notifications.filter((n) => !n.readAt).length
        );
      }
    } catch {
      // ignore transient network errors
    } finally {
      setLoading(false);
    }
  }, [enabled, userId]);

  // Initial fetch + cross-tab coordinated user-level SSE push subscription
  // (1 shared EventSource per origin+userId via BroadcastChannel leader election, preventing
  // HTTP/1.1 6-connection pool starvation when a user opens 6+ tabs simultaneously)
  useEffect(() => {
    if (!enabled || !userId) {
      seenIdsRef.current.clear();
      setNotifications([]);
      setUnreadCount(0);
      setOpen(false);
      return;
    }
    void fetchNotifications();

    return subscribeSharedNotificationStream({
      userId,
      workspaceId: currentWorkspaceId,
      onMessage: (rawData) => {
        try {
          const msg = JSON.parse(rawData) as {
            type?: string;
            notification?: NotificationRecord;
            unreadCount?: number;
            deletedProjectId?: string;
            deletedCommentId?: string;
            deletedWorkspaceId?: string;
            renamedWorkspaceId?: string;
            workspaceName?: string;
            workspaceId?: string;
          };
          if (msg.type === 'notification' && msg.notification) {
            const next = msg.notification;
            const isNew = !seenIdsRef.current.has(next.id);
            seenIdsRef.current.add(next.id);
            setNotifications((prev) => {
              if (prev.some((item) => item.id === next.id)) return prev;
              return [next, ...prev].slice(0, 60);
            });
            setUnreadCount((prev) =>
              typeof msg.unreadCount === 'number' ? msg.unreadCount : isNew ? prev + 1 : prev
            );
            onRealtimeNotificationReceivedRef.current?.(next);
          } else if (msg.type === 'notifications_sync') {
            if (msg.deletedProjectId) {
              setNotifications((prev) => prev.filter((item) => item.projectId !== msg.deletedProjectId));
            } else if (msg.deletedCommentId) {
              setNotifications((prev) => prev.filter((item) => item.commentId !== msg.deletedCommentId));
            } else if (msg.deletedWorkspaceId) {
              setNotifications((prev) =>
                prev.filter((item) => item.workspaceId !== msg.deletedWorkspaceId)
              );
            } else if (msg.renamedWorkspaceId && msg.workspaceName) {
              setNotifications((prev) =>
                prev.map((item) =>
                  item.workspaceId === msg.renamedWorkspaceId
                    ? { ...item, workspaceName: msg.workspaceName }
                    : item
                )
              );
            } else if (openRef.current || typeof msg.unreadCount !== 'number') {
              // Avoid an N-tab fetch storm when sibling tabs' popovers are closed: badge updates
              // immediately via `unreadCount`, and opening the popover fetches the latest list.
              void fetchNotifications();
            }
            if (typeof msg.unreadCount === 'number') {
              setUnreadCount(msg.unreadCount);
            }
            if (msg.deletedWorkspaceId || (msg.renamedWorkspaceId && msg.workspaceName)) {
              onWorkspaceSyncEventRef.current?.({
                deletedWorkspaceId: msg.deletedWorkspaceId,
                renamedWorkspaceId: msg.renamedWorkspaceId,
                workspaceName: msg.workspaceName,
              });
            }
          } else if (msg.type === 'workspace_resources_updated' && msg.workspaceId) {
            onWorkspaceSyncEventRef.current?.({
              resourcesUpdatedWorkspaceId: msg.workspaceId,
            });
          }
        } catch {
          // ignore
        }
      },
    });
  }, [enabled, userId, currentWorkspaceId, fetchNotifications]);

  // Merge notifications pushed over active project WebSocket room too (deduped by id)
  useEffect(() => {
    if (!incomingNotification?.notification) return;
    const next = incomingNotification.notification;
    if (lastHandledIncomingIdRef.current === next.id) return;
    lastHandledIncomingIdRef.current = next.id;
    const isNew = !seenIdsRef.current.has(next.id);
    seenIdsRef.current.add(next.id);
    setNotifications((prev) => {
      if (prev.some((item) => item.id === next.id)) return prev;
      return [next, ...prev].slice(0, 60);
    });
    setUnreadCount((prev) =>
      typeof incomingNotification.unreadCount === 'number'
        ? incomingNotification.unreadCount
        : isNew
          ? prev + 1
          : prev
    );
  }, [incomingNotification]);

  // Close popover on outside click / iframe focus / Escape
  useEffect(() => {
    if (!open) return;
    const onOutside = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onWindowBlur = () => {
      if (document.activeElement?.tagName === 'IFRAME') {
        setOpen(false);
      }
    };
    const onDismissEvent = () => {
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('hidesign:dismiss-notifications', onDismissEvent);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('hidesign:dismiss-notifications', onDismissEvent);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  if (!enabled || !userId) return null;

  const handleMarkRead = async (ntf: NotificationRecord) => {
    if (!ntf.readAt) {
      setNotifications((prev) =>
        prev.map((item) =>
          item.id === ntf.id ? { ...item, readAt: new Date().toISOString() } : item
        )
      );
      setUnreadCount((c) => Math.max(0, c - 1));
      void fetch('/api/notifications', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notificationId: ntf.id, read: true }),
      }).catch(() => undefined);
    }
    setOpen(false);
    await onNavigateNotification(ntf);
  };

  const handleMarkAllRead = async () => {
    if (busy || unreadCount === 0) return;
    setBusy(true);
    try {
      const res = await fetch('/api/notifications', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markAllRead: true }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          notifications?: NotificationRecord[];
          unreadCount?: number;
        };
        if (Array.isArray(json.notifications)) setNotifications(json.notifications);
        setUnreadCount(json.unreadCount ?? 0);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClearRead = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch('/api/notifications?scope=read', { method: 'DELETE' });
      if (res.ok) {
        const json = (await res.json()) as {
          notifications?: NotificationRecord[];
          unreadCount?: number;
        };
        if (Array.isArray(json.notifications)) setNotifications(json.notifications);
        setUnreadCount(json.unreadCount ?? 0);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteOne = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    const target = notifications.find((n) => n.id === id);
    setNotifications((prev) => prev.filter((n) => n.id !== id));
    if (target && !target.readAt) {
      setUnreadCount((c) => Math.max(0, c - 1));
    }
    await fetch(`/api/notifications?notificationId=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }).catch(() => undefined);
  };

  const hasReadItems = notifications.some((n) => Boolean(n.readAt));

  return localizeNode(
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-hidesign-notifications-trigger="true"
        aria-label={`站内通知${unreadCount > 0 ? `（${unreadCount} 条未读）` : ''}`}
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void fetchNotifications();
        }}
        className={`relative grid h-7 w-7 place-items-center rounded-[6px] transition ${
          open
            ? 'bg-black/[0.07] text-[#181715]'
            : 'text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
        }`}
        title={unreadCount > 0 ? `站内通知（${unreadCount} 条未读）` : '站内通知'}
      >
        <Bell className="h-3.5 w-3.5" />
        {unreadCount > 0 && (
          <span
            data-hidesign-notifications-badge="true"
            className="absolute -top-0.5 -right-0.5 flex h-[14px] min-w-[14px] items-center justify-center rounded-full bg-[#b84a27] px-1 font-mono text-[9px] font-semibold leading-none text-white"
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="站内通知中心"
          data-hidesign-notifications-popover="true"
          className="od-safe-bell-popover fixed top-[46px] right-3 z-50 flex max-h-[min(460px,calc(100vh-64px))] w-[340px] sm:w-[368px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[10px] border border-black/[0.12] bg-white shadow-[0_14px_38px_rgba(24,23,21,0.16)] sm:absolute sm:top-full sm:right-0 sm:mt-1.5"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-[#faf9f6] px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-[#181715]">
              <Bell className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
              <span className="truncate">站内通知</span>
              {unreadCount > 0 && (
                <span className="shrink-0 whitespace-nowrap rounded bg-[#b84a27]/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#b84a27]">
                  {unreadCount} 未读
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {unreadCount > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleMarkAllRead()}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] whitespace-nowrap text-[#57554e] hover:bg-black/[0.05] hover:text-[#181715] disabled:opacity-40"
                  title="全部标为已读"
                >
                  <CheckCheck className="h-3 w-3 shrink-0" />
                  全部已读
                </button>
              )}
              {hasReadItems && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleClearRead()}
                  className="rounded px-1.5 py-0.5 text-[11px] whitespace-nowrap text-[#8a8880] hover:bg-black/[0.05] hover:text-[#181715] disabled:opacity-40"
                  title="清空已读通知"
                >
                  清空已读
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded p-0.5 text-[#8a8880] hover:bg-black/[0.05] hover:text-[#181715]"
                aria-label="关闭通知面板"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="thin-scroll flex-1 overflow-y-auto p-1 divide-y divide-black/[0.05]">
            {loading && notifications.length === 0 ? (
              <div className="py-10 text-center text-[12px] text-[#8a8880]">加载通知中...</div>
            ) : notifications.length === 0 ? (
              <div className="px-4 py-10 text-center">
                <div className="text-[12.5px] font-medium text-[#57554e]">暂无通知</div>
                <div className="mt-1 text-[11px] text-[#8a8880]">
                  在项目评审批注中使用 @成员 即可实时发送站内提醒
                </div>
              </div>
            ) : (
              notifications.map((ntf) => {
                const isUnread = !ntf.readAt;
                const localizedNtf = formatLocalizedNotification(ntf, locale);
                const isOtherWs = Boolean(
                  currentWorkspaceId && ntf.workspaceId && ntf.workspaceId !== currentWorkspaceId
                );
                return (
                  <div
                    key={ntf.id}
                    role="button"
                    tabIndex={0}
                    data-notification-id={ntf.id}
                    data-notification-unread={isUnread ? 'true' : 'false'}
                    onClick={() => void handleMarkRead(ntf)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void handleMarkRead(ntf);
                      }
                    }}
                    className={`group flex cursor-pointer items-start gap-2.5 px-3.5 py-2.5 text-left transition-colors [contain:layout_style_paint] hover:bg-[#faf9f6] ${
                      isUnread ? 'bg-[#fdf8f5]' : 'bg-white'
                    }`}
                  >
                    <div
                      className={`mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-white ${
                        ntf.type === 'comment_mention'
                          ? 'bg-[#181715]'
                          : ntf.type === 'member_added'
                            ? 'bg-emerald-700'
                            : 'bg-[#57554e]'
                      }`}
                    >
                      {ntf.type === 'comment_mention' ? (
                        <AtSign className="h-3 w-3" />
                      ) : ntf.type === 'member_added' ? (
                        <UserPlus className="h-3 w-3" />
                      ) : (
                        <Shield className="h-3 w-3" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <div className="text-[12px] font-medium leading-snug text-[#181715]">
                          {isUnread && (
                            <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-[#b84a27] align-middle" />
                          )}
                          <RawText>{localizedNtf.title}</RawText>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => void handleDeleteOne(e, ntf.id)}
                          className="od-hover-reveal shrink-0 rounded p-0.5 text-[#a2a19b] opacity-0 transition hover:bg-black/[0.06] hover:text-red-600 group-hover:opacity-100 focus-visible:opacity-100"
                          title="删除通知"
                          aria-label="删除通知"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-relaxed text-[#68665f]">
                        <RawText>{localizedNtf.body}</RawText>
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-[#8a8880]">
                        <span>{formatRelativeTime(ntf.createdAt, locale)}</span>
                        {ntf.workspaceName && (
                          <>
                            <span>·</span>
                            <span className={isOtherWs ? 'font-medium text-[#57554e]' : ''}>
                              <RawText>{formatSystemWorkspaceDisplayName(ntf.workspaceName, locale)}</RawText>
                              {isOtherWs ? (isEn ? ' (switch workspace)' : '（将切换）') : ''}
                            </span>
                          </>
                        )}
                        {ntf.screenFilePath && (
                          <>
                            <span>·</span>
                            <span className="font-mono"><RawText>{ntf.screenFilePath}</RawText></span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
});
NotificationBell.displayName = 'NotificationBell';
