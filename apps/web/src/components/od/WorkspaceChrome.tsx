'use client';

import React, { useEffect, useRef } from 'react';
import {
  Home,
  Lock,
  Package,
  PanelLeft,
  Plus,
  Search,
  SlidersHorizontal,
  SwatchBook,
  User,
  X,
} from 'lucide-react';
import {
  formatCollaboratorDisplayName,
  formatSystemWorkspaceDisplayName,
  getWorkspaceRoleLabel,
  type AuthMode,
  type AuthUser,
  type NotificationRecord,
  type ProjectRecord,
} from '@hidesign/shared';
import {
  NotificationBell,
  type NotificationWorkspaceSyncEvent,
} from './NotificationBell';
import { LanguageSwitcher } from './LanguageSwitcher';
import { ThemeSwitcher } from './ThemeSwitcher';
import { HiDesignMark } from './HiDesignMark';
import { RawText, useI18n } from '../../lib/i18n';
import type { HomeSection } from '../../lib/studioRouting';

const NOOP_NAVIGATE_NOTIFICATION = () => {};

interface WorkspaceChromeProps {
  activeView: 'home' | 'project';
  homeSection?: HomeSection;
  activeProjectId: string | null;
  openProjectIds: string[];
  projects: ProjectRecord[];
  railOpen: boolean;
  isLiveModel: boolean;
  modelLabel: string;
  modelTooltip?: string;
  authMode?: AuthMode;
  authRequired?: boolean;
  user?: AuthUser | null;
  canWriteProject?: boolean;
  onToggleRail: () => void;
  onGoHome: (section?: HomeSection) => void;
  onSelectProjectTab: (projectId: string) => void;
  onCloseProjectTab: (projectId: string) => void;
  onOpenNewProject: () => void;
  onOpenCommandPalette: () => void;
  onOpenModelSettings: () => void;
  onOpenAuth?: () => void;
  incomingNotification?: { notification: NotificationRecord; unreadCount?: number } | null;
  onRealtimeNotificationReceived?: (notification: NotificationRecord) => void;
  onWorkspaceNotificationSync?: (event: NotificationWorkspaceSyncEvent) => void;
  onNavigateNotification?: (notification: NotificationRecord) => Promise<void> | void;
  onUnauthorized?: () => void;
}

export const WorkspaceChrome: React.FC<WorkspaceChromeProps> = React.memo(({
  activeView,
  homeSection = 'home',
  activeProjectId,
  openProjectIds,
  projects,
  railOpen,
  isLiveModel,
  modelLabel,
  modelTooltip,
  authMode = 'none',
  authRequired = false,
  user = null,
  canWriteProject = true,
  onToggleRail,
  onGoHome,
  onSelectProjectTab,
  onCloseProjectTab,
  onOpenNewProject,
  onOpenCommandPalette,
  onOpenModelSettings,
  onOpenAuth,
  incomingNotification,
  onRealtimeNotificationReceived,
  onWorkspaceNotificationSync,
  onNavigateNotification,
  onUnauthorized,
}) => {
  const { locale, t, localizeNode } = useI18n();
  const openProjects = openProjectIds
    .map((id) => projects.find((p) => p.id === id))
    .filter((p): p is ProjectRecord => Boolean(p));
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  const isSignedIn = Boolean(user && !user.isGuest);
  const showProtectedControl = Boolean(authRequired && authMode !== 'none' && onOpenAuth);
  const isHomeRootActive = activeView === 'home' && homeSection === 'home';
  const isDesignSystemsActive = activeView === 'home' && homeSection === 'design-systems';
  const isResourcesActive = activeView === 'home' && homeSection === 'resources';

  useEffect(() => {
    if (activeView === 'project' && activeTabRef.current) {
      activeTabRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  }, [activeView, activeProjectId]);

  return localizeNode(
    <header
      data-hidesign-top-region="workspace-chrome"
      className="od-safe-chrome-top flex h-[42px] w-full shrink-0 select-none items-center justify-between gap-2 border-b border-black/[0.07] bg-[#f4f3ef] px-2.5"
    >
      {/* Left: Rail Toggle + Home Tab + Scrollable Open Project Tabs + Pinned New Tab Button */}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {activeView === 'home' && (
          <button
            onClick={onToggleRail}
            className={`grid h-7 w-7 shrink-0 place-items-center rounded-[6px] transition ${
              railOpen
                ? 'bg-black/[0.06] text-[#181715]'
                : 'text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
            }`}
            title={railOpen ? '收起侧栏' : '展开侧栏'}
          >
            <PanelLeft className="h-3.5 w-3.5" />
          </button>
        )}

        <button
          onClick={() => onGoHome('home')}
          aria-current={isHomeRootActive ? 'page' : undefined}
          className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12.5px] whitespace-nowrap transition ${
            isHomeRootActive
              ? 'border-black/[0.08] bg-white font-medium text-[#181715] shadow-[0_1px_2px_rgba(24,23,21,0.06)]'
              : 'border-transparent text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
          }`}
        >
          {activeView === 'project' || !railOpen ? (
            <HiDesignMark size={15} />
          ) : (
            <Home className="h-3.5 w-3.5 shrink-0" />
          )}
          <span>首页</span>
        </button>

        {openProjects.length > 0 && <span className="mx-1 h-3.5 w-px shrink-0 bg-black/[0.08]" />}

        {openProjects.length > 0 && (
          <div className="no-scrollbar -my-1 -ml-1 flex min-w-0 items-center gap-1 overflow-x-auto px-1 py-1 scroll-px-1">
            {openProjects.map((proj) => {
              const isCurrent = activeView === 'project' && activeProjectId === proj.id;
              return (
                <div
                  key={proj.id}
                  ref={isCurrent ? activeTabRef : undefined}
                  onClick={() => onSelectProjectTab(proj.id)}
                  className={`group inline-flex h-7 max-w-[176px] ${
                    openProjects.length === 1 ? 'min-w-[76px] shrink' : 'shrink-0'
                  } cursor-pointer items-center gap-1 rounded-[6px] border px-2.5 text-[12.5px] transition ${
                    isCurrent
                      ? 'border-black/[0.08] bg-white font-medium text-[#181715] shadow-[0_1px_2px_rgba(24,23,21,0.06)]'
                      : 'border-transparent text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
                  }`}
                >
                  <span className="truncate"><RawText>{proj.name}</RawText></span>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseProjectTab(proj.id);
                    }}
                    className={`ml-0.5 shrink-0 rounded p-0.5 text-[#8a8880] transition hover:bg-black/[0.06] hover:text-[#181715] ${
                      isCurrent
                        ? 'opacity-70 hover:opacity-100'
                        : 'od-hover-reveal opacity-0 group-hover:opacity-100'
                    }`}
                    title="关闭标签"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {canWriteProject && (
          <button
            onClick={onOpenNewProject}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-[6px] text-[#68665f] transition hover:bg-black/[0.04] hover:text-[#181715]"
            title="新建项目"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {/* Right: Quiet Borderless Utility Controls */}
      <div className="flex shrink-0 items-center gap-1">
        <button
          onClick={onOpenCommandPalette}
          aria-label="命令面板 (⌘K)"
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[11.5px] whitespace-nowrap text-[#8a8880] transition hover:bg-black/[0.04] hover:text-[#181715]"
          title="命令面板 (⌘K)"
        >
          <Search className="h-3.5 w-3.5 shrink-0" />
          <kbd className="hidden font-mono text-[10px] md:inline">⌘K</kbd>
        </button>

        <button
          onClick={() => onGoHome('design-systems')}
          aria-current={isDesignSystemsActive ? 'page' : undefined}
          className={`hidden h-7 shrink-0 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] whitespace-nowrap transition sm:inline-flex ${
            isDesignSystemsActive
              ? 'border-black/[0.08] bg-white font-medium text-[#181715] shadow-[0_1px_2px_rgba(24,23,21,0.06)]'
              : 'border-transparent text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
          }`}
        >
          <SwatchBook className="h-3.5 w-3.5 shrink-0" />
          <span>设计规范</span>
        </button>

        <button
          onClick={() => onGoHome('resources')}
          aria-current={isResourcesActive ? 'page' : undefined}
          data-hidesign-chrome-resources="true"
          className={`hidden h-7 shrink-0 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] whitespace-nowrap transition sm:inline-flex ${
            isResourcesActive
              ? 'border-black/[0.08] bg-white font-medium text-[#181715] shadow-[0_1px_2px_rgba(24,23,21,0.06)]'
              : 'border-transparent text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
          }`}
        >
          <Package className="h-3.5 w-3.5 shrink-0" />
          <span>资源库</span>
        </button>

        <button
          type="button"
          data-hidesign-model-settings-trigger="true"
          onClick={onOpenModelSettings}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[12px] whitespace-nowrap text-[#68665f] transition hover:bg-black/[0.04] hover:text-[#181715] min-[440px]:px-2.5"
          title={
            isLiveModel
              ? `当前模型：${t(modelTooltip || modelLabel)}`
              : '尚未配置模型或本地 CLI，点击配置'
          }
        >
          <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
          <span className="hidden min-[440px]:inline max-w-[116px] truncate sm:max-w-[164px]">
            {isLiveModel ? <RawText>{t(modelLabel)}</RawText> : '模型配置'}
          </span>
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${isLiveModel ? 'bg-[#15803d]' : 'bg-amber-600'}`}
          />
        </button>

        <ThemeSwitcher variant="chrome" />
        <LanguageSwitcher variant="chrome" />

        {showProtectedControl && authMode === 'password' && (
          <button
            type="button"
            data-hidesign-access-gate-trigger="true"
            onClick={onOpenAuth}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[12px] whitespace-nowrap text-[#68665f] transition hover:bg-black/[0.04] hover:text-[#181715]"
            title={isSignedIn ? '锁定工作空间（访问密码保护）' : '输入访问密码解锁'}
          >
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden md:inline">{isSignedIn ? '锁定' : '解锁'}</span>
          </button>
        )}

        {showProtectedControl && authMode === 'accounts' && isSignedIn && user && (
          <NotificationBell
            enabled={true}
            userId={user.id}
            currentWorkspaceId={user.workspaceId}
            incomingNotification={incomingNotification}
            onRealtimeNotificationReceived={onRealtimeNotificationReceived}
            onWorkspaceSyncEvent={onWorkspaceNotificationSync}
            onNavigateNotification={onNavigateNotification ?? NOOP_NAVIGATE_NOTIFICATION}
            onUnauthorized={onUnauthorized}
          />
        )}

        {showProtectedControl && authMode === 'accounts' && (
          <button
            type="button"
            data-hidesign-account-trigger="true"
            onClick={onOpenAuth}
            className="inline-flex h-7 max-w-[220px] shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-[12px] whitespace-nowrap text-[#68665f] transition hover:bg-black/[0.04] hover:text-[#181715]"
            title={
              isSignedIn && user
                ? `${formatSystemWorkspaceDisplayName(user.workspaceName, locale)} · ${formatCollaboratorDisplayName(user.name, locale)} (${getWorkspaceRoleLabel(user.role, { isWorkspaceOwner: user.isWorkspaceOwner }, locale)})`
                : '登录或注册工作区账号'
            }
          >
            {isSignedIn && user?.avatarUrl ? (
              <img
                src={user.avatarUrl}
                alt={formatCollaboratorDisplayName(user.name, locale)}
                data-i18n-raw="true"
                className="h-4 w-4 shrink-0 rounded-full object-cover"
              />
            ) : (
              <User className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="hidden truncate md:inline">
              {isSignedIn && user ? (
                <RawText>{`${formatSystemWorkspaceDisplayName(user.workspaceName, locale)} · ${formatCollaboratorDisplayName(user.name, locale)}`}</RawText>
              ) : (
                '登录'
              )}
            </span>
          </button>
        )}
      </div>
    </header>
  );
});
WorkspaceChrome.displayName = 'WorkspaceChrome';
