'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRightLeft,
  CheckCircle2,
  FileCode2,
  FolderKanban,
  GitBranch,
  Globe,
  Inbox,
  KeyRound,
  Layers,
  Loader2,
  Lock,
  MessageSquareWarning,
  Moon,
  Package,
  Pencil,
  Plus,
  Rss,
  Search,
  Share2,
  Sun,
  SunMoon,
  SwatchBook,
  Upload,
  User,
} from 'lucide-react';
import {
  formatSystemWorkspaceDisplayName,
  getWorkspaceRoleLabel,
  sortProjects,
  type AuthMode,
  type DesignSystemCatalogItem,
  type ProjectRecord,
  type PrototypeViewState,
  type StageMode,
  type ThemePolarity,
  type WorkspaceSummary,
} from '@hidesign/shared';
import {
  findDesignSystemBySlug,
  formatDesignSystemCommandHint,
  formatDesignSystemCompactLabel,
  formatDesignSystemFullName,
  getDesignSystemCommandSearchText,
} from '../../lib/designSystemDisplay';
import { RawText, useI18n } from '../../lib/i18n';
import { useStudioTheme } from '../../lib/studioTheme';

interface CommandItem {
  id: string;
  group: string;
  label: string;
  rawLabel?: boolean;
  hint?: string;
  rawHint?: boolean;
  hintSuffix?: string;
  searchText?: string;
  icon: React.ReactNode;
  run: () => void;
}

interface CommandPaletteModalProps {
  open: boolean;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  designSystems: DesignSystemCatalogItem[];
  onClose: () => void;
  onOpenProject: (id: string) => void;
  onNewProject: () => void;
  onChangeStage: (stage: StageMode) => void;
  onSelectDesignSystem: (slug: string) => void;
  onOpenDesignSystems?: () => void;
  onOpenResourceLibrary?: () => void;
  onToggleResourceDrawer?: () => void;
  resourceCount?: number;
  onEditDesignSystem?: (item: DesignSystemCatalogItem) => void;
  onOpenExtractUrlDesignSystem?: () => void;
  onOpenImportDesignSystem?: () => void;
  onOpenSubscriptionsModal?: () => void;
  onOpenModelSettings: () => void;
  onOpenShare: () => void;
  onToggleCritique?: () => void;
  onToggleVersions?: () => void;
  authMode?: AuthMode;
  authRequired?: boolean;
  canWriteProject?: boolean;
  canWriteDesignSystem?: boolean;
  workspaces?: WorkspaceSummary[];
  onSwitchWorkspace?: (workspaceId: string) => void;
  onOpenAuth?: () => void;
  onSelectScreenFile?: (filePath: string) => void;
  onSetViewState?: (mode: PrototypeViewState) => void;
  onSetThemePolarity?: (polarity: ThemePolarity) => void;
  activeViewState?: PrototypeViewState;
  activeThemePolarity?: ThemePolarity;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  open,
  projects,
  activeProject,
  designSystems,
  onClose,
  onOpenProject,
  onNewProject,
  onChangeStage,
  onSelectDesignSystem,
  onOpenDesignSystems,
  onOpenResourceLibrary,
  onToggleResourceDrawer,
  resourceCount = 0,
  onEditDesignSystem,
  onOpenExtractUrlDesignSystem,
  onOpenImportDesignSystem,
  onOpenSubscriptionsModal,
  onOpenModelSettings,
  onOpenShare,
  onToggleCritique,
  onToggleVersions,
  authMode = 'none',
  authRequired = false,
  canWriteProject = true,
  canWriteDesignSystem = canWriteProject,
  workspaces = [],
  onSwitchWorkspace,
  onOpenAuth,
  onSelectScreenFile,
  onSetViewState,
  onSetThemePolarity,
  activeViewState,
  activeThemePolarity,
}) => {
  const { locale, isEn, toggleLocale, t, localizeNode } = useI18n();
  const {
    mode: studioThemeMode,
    resolvedTheme: resolvedStudioTheme,
    setThemeMode: setStudioThemeMode,
  } = useStudioTheme();
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);
  const backdropDirectPressRef = useRef(true);
  const wasOpenRef = useRef(false);
  const returnFocusElRef = useRef<HTMLElement | null>(null);
  const suppressReturnFocusRef = useRef(false);

  if (
    open &&
    !wasOpenRef.current &&
    returnFocusElRef.current === null &&
    typeof document !== 'undefined' &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
  ) {
    returnFocusElRef.current = document.activeElement;
  }

  useEffect(() => {
    if (open) {
      const justOpened = !wasOpenRef.current;
      wasOpenRef.current = true;
      suppressReturnFocusRef.current = false;
      setQuery('');
      setActiveIdx(0);
      lastPointerPosRef.current = null;
      if (justOpened && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('hidesign-infotip-open', { detail: '__cmd_palette_open__' })
        );
      }
      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      const prevEl = returnFocusElRef.current;
      const suppressed = suppressReturnFocusRef.current;
      returnFocusElRef.current = null;
      suppressReturnFocusRef.current = false;
      if (!suppressed && prevEl && typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          if (!prevEl.isConnected) return;
          if (prevEl.closest('[inert], [aria-hidden="true"]')) return;
          const active = document.activeElement;
          if (!active || active === document.body || active === document.documentElement) {
            prevEl.focus({ preventScroll: true });
          }
        });
      }
    }
  }, [open]);

  const dsBySlug = useMemo(() => {
    const map = new Map<string, DesignSystemCatalogItem>();
    for (let i = 0; i < designSystems.length; i += 1) {
      const ds = designSystems[i];
      map.set(ds.slug, ds);
      map.set(ds.slug.toLowerCase(), ds);
    }
    return map;
  }, [designSystems]);

  const baseLocalizedItems = useMemo<Array<CommandItem & { searchHaystackLower: string }>>(() => {
    if (!open) return [];
    const list: CommandItem[] = [
      ...(canWriteProject
        ? [
            {
              id: 'act-new',
              group: '常用操作',
              label: '新建项目',
              hint: '回到首页创建',
              icon: <Plus className="h-3.5 w-3.5" />,
              run: onNewProject,
            },
          ]
        : []),
      {
        id: 'act-model',
        group: '常用操作',
        label: '模型配置',
        hint: '云端 API / 本地 CLI',
        searchText: 'model api byok cli settings 模型 配置',
        icon: <KeyRound className="h-3.5 w-3.5" />,
        run: onOpenModelSettings,
      },
      {
        id: 'act-toggle-locale',
        group: '常用操作',
        label: isEn ? 'Switch Interface Language: 简体中文' : '切换界面语言：English',
        rawLabel: true,
        hint: isEn ? 'Current: EN' : '当前：中文',
        rawHint: true,
        searchText: 'language locale english chinese switch 语言 切换 英文 中文 中英',
        icon: <Globe className="h-3.5 w-3.5" />,
        run: toggleLocale,
      },
      ...(onOpenDesignSystems
        ? [
            {
              id: 'act-ds-library',
              group: '常用操作',
              label: '浏览与管理设计规范库',
              hint: `${designSystems.length} 套规范`,
              icon: <SwatchBook className="h-3.5 w-3.5" />,
              run: onOpenDesignSystems,
            },
          ]
        : []),
      ...(onOpenResourceLibrary
        ? [
            {
              id: 'act-resource-library',
              group: '常用操作',
              label: '打开设计资源库',
              hint: `${resourceCount} 项资源`,
              searchText: 'resources assets fonts logos icons datasets components stencils skills 设计资源库 字体 图标 组件 数据集 模具',
              icon: <Package className="h-3.5 w-3.5" />,
              run: onOpenResourceLibrary,
            },
          ]
        : []),
      ...(activeProject && onToggleResourceDrawer
        ? [
            {
              id: 'act-project-resource-drawer',
              group: '常用操作',
              label: '切换画布资源抽屉',
              hint: '⌘⇧L',
              searchText: 'drawer resources canvas ⌘⇧L 资源抽屉 素材 字体 组件',
              icon: <Package className="h-3.5 w-3.5" />,
              run: onToggleResourceDrawer,
            },
          ]
        : []),
      ...(canWriteDesignSystem && onOpenExtractUrlDesignSystem
        ? [
            {
              id: 'act-ds-extract-url',
              group: '常用操作',
              label: '从网址提炼设计规范',
              hint: isEn ? 'From website URL' : '输入 URL 提取色彩与字体',
              searchText: 'url website extract 网址 网站 提炼 提取 规范',
              icon: <Globe className="h-3.5 w-3.5" />,
              run: onOpenExtractUrlDesignSystem,
            },
          ]
        : []),
      ...(canWriteDesignSystem && onOpenImportDesignSystem
        ? [
            {
              id: 'act-ds-import',
              group: '常用操作',
              label: '导入设计规范',
              hint: 'JSON / CSS / MD / DTCG',
              searchText: 'import json css tokens dtcg figma tailwind local file paste url 导入 规范 本地文件 粘贴 远程链接',
              icon: <Upload className="h-3.5 w-3.5" />,
              run: onOpenImportDesignSystem,
            },
          ]
        : []),
      ...(onOpenSubscriptionsModal
        ? [
            {
              id: 'act-ds-subscriptions',
              group: '常用操作',
              label: '管理设计规范订阅',
              hint: canWriteDesignSystem
                ? isEn
                  ? 'External feeds'
                  : '订阅与同步外部规范源'
                : isEn
                  ? 'Subscribed feeds'
                  : '查看已订阅规范源',
              searchText: 'subscribe subscription rss feed github sync 订阅 同步 规范源',
              icon: <Rss className="h-3.5 w-3.5" />,
              run: onOpenSubscriptionsModal,
            },
          ]
        : []),
      ...(authRequired && authMode === 'password' && onOpenAuth
        ? [
            {
              id: 'act-access-gate',
              group: '常用操作',
              label: '锁定工作空间',
              hint: '访问密码保护',
              searchText: 'lock 锁定 密码 解锁',
              icon: <Lock className="h-3.5 w-3.5" />,
              run: onOpenAuth,
            },
          ]
        : authRequired && authMode === 'accounts' && onOpenAuth
          ? [
              {
                id: 'act-auth',
                group: '常用操作',
                label: '账户与工作空间',
                hint: isEn ? 'Workspaces & roles' : '空间管理 / 成员权限 / 账号安全',
                searchText: 'account login logout workspace member role 账户 工作空间 空间 成员 权限 登录 退出',
                icon: <User className="h-3.5 w-3.5" />,
                run: onOpenAuth,
              },
              ...(onSwitchWorkspace && workspaces.length > 1
                ? workspaces
                    .filter((ws) => !ws.isCurrent)
                    .map((ws) => ({
                      id: `switch-ws-${ws.id}`,
                      group: '切换空间',
                      label: `切换空间：${ws.name}`,
                      hint: getWorkspaceRoleLabel(ws.role, { isWorkspaceOwner: ws.isOwner }, locale),
                      rawHint: true,
                      hintSuffix: `${ws.projectCount} 项目`,
                      searchText: `workspace space switch 空间 切换 ${ws.name} ${formatSystemWorkspaceDisplayName(ws.name, 'en')}`,
                      icon: <ArrowRightLeft className="h-3.5 w-3.5" />,
                      run: () => onSwitchWorkspace(ws.id),
                    }))
                : []),
            ]
          : []),
    ];

    if (activeProject) {
      const activeDs = findDesignSystemBySlug(
        activeProject.productGraph.designSystemSlug,
        designSystems
      );
      list.push(
        ...(canWriteDesignSystem && activeDs?.isCustom && onEditDesignSystem
          ? [
              {
                id: 'act-edit-active-ds',
                group: '当前项目',
                label: `编辑当前设计规范：${formatDesignSystemFullName(activeDs.slug, [activeDs], locale)}`,
                hint: '配色 / 圆角 / 文档',
                searchText: 'edit design system custom 编辑规范 自定义 修改',
                icon: <Pencil className="h-3.5 w-3.5" />,
                run: () => onEditDesignSystem(activeDs),
              },
            ]
          : []),
        {
          id: 'stage-idea',
          group: '当前项目',
          label: '切换到「1 想法」',
          hint: activeProject.activeStage === 'idea' ? '当前' : activeProject.name,
          rawHint: activeProject.activeStage !== 'idea',
          searchText: 'stage 1 idea brief direction 想法 阶段',
          icon: <Layers className="h-3.5 w-3.5" />,
          run: () => onChangeStage('idea'),
        },
        {
          id: 'stage-sketch',
          group: '当前项目',
          label: '切换到「2 草图」',
          hint: activeProject.activeStage === 'sketch' ? '当前' : activeProject.name,
          rawHint: activeProject.activeStage !== 'sketch',
          searchText: 'stage 2 sketch wireframe canvas 草图 线框 阶段',
          icon: <Layers className="h-3.5 w-3.5" />,
          run: () => onChangeStage('sketch'),
        },
        {
          id: 'stage-prototype',
          group: '当前项目',
          label: '切换到「3 原型」',
          hint: activeProject.activeStage === 'prototype' ? '当前' : activeProject.name,
          rawHint: activeProject.activeStage !== 'prototype',
          searchText: 'stage 3 prototype preview code 原型 预览 阶段',
          icon: <Layers className="h-3.5 w-3.5" />,
          run: () => onChangeStage('prototype'),
        },
        {
          id: 'act-share',
          group: '当前项目',
          label: '分享与导出',
          hint: 'ZIP / React / HTML',
          icon: <Share2 className="h-3.5 w-3.5" />,
          run: onOpenShare,
        },
        ...(onToggleCritique
          ? [
              {
                id: 'act-critique',
                group: '当前项目',
                label: '设计审查清单',
                hint: activeProject.listSummaryOnly
                  ? typeof activeProject.openCritiqueCountSummary === 'number'
                    ? `${activeProject.openCritiqueCountSummary} 待处理`
                    : undefined
                  : `${activeProject.critiques.filter((c) => !c.resolved).length} 待处理`,
                icon: <MessageSquareWarning className="h-3.5 w-3.5" />,
                run: onToggleCritique,
              },
            ]
          : []),
        ...(onToggleVersions
          ? [
              {
                id: 'act-versions',
                group: '当前项目',
                label: '版本树与快照',
                hint: activeProject.listSummaryOnly
                  ? typeof activeProject.versionCountSummary === 'number'
                    ? `${activeProject.versionCountSummary} 个快照`
                    : undefined
                  : `${activeProject.versions.length} 个快照`,
                icon: <GitBranch className="h-3.5 w-3.5" />,
                run: onToggleVersions,
              },
            ]
          : [])
      );

      // Screen switching commands when prototype has screens
      const hasAnyProtoScreens =
        Object.keys(activeProject.files || {}).length > 0 ||
        Boolean(activeProject.listSummaryOnly && (activeProject.screenCount ?? 0) > 0);
      const liveScreens = activeProject.listSummaryOnly
        ? hasAnyProtoScreens
          ? activeProject.productGraph.screens.filter((s) => Boolean(s.filePath))
          : []
        : activeProject.productGraph.screens.filter(
            (s) => s.filePath in (activeProject.files || {})
          );
      if (onSelectScreenFile && liveScreens.length > 0) {
        for (const scr of liveScreens) {
          list.push({
            id: `screen-${scr.filePath}`,
            group: '原型页面',
            label: `打开页面：${scr.title || scr.filePath}`,
            hint: scr.filePath === activeProject.activeScreenFilePath ? '当前页' : scr.filePath,
            searchText: `${scr.title} ${scr.filePath} ${scr.purpose || ''} 页面 切换`,
            icon: <FileCode2 className="h-3.5 w-3.5" />,
            run: () => {
              onChangeStage('prototype');
              onSelectScreenFile(scr.filePath);
            },
          });
        }
      }

      // View state & theme polarity commands when prototype has screens
      if (liveScreens.length > 0 && onSetViewState) {
        const viewStateCommands: Array<{
          id: PrototypeViewState;
          label: string;
          keywords: string;
          icon: React.ReactNode;
        }> = [
          {
            id: 'populated',
            label: '预览视图态：正常态',
            keywords: 'populated 正常态 恢复 默认',
            icon: <CheckCircle2 className="h-3.5 w-3.5" />,
          },
          {
            id: 'empty',
            label: '预览视图态：空态',
            keywords: 'empty 空态 无数据 冷启动',
            icon: <Inbox className="h-3.5 w-3.5" />,
          },
          {
            id: 'loading',
            label: '预览视图态：加载态',
            keywords: 'loading 加载态 骨架屏 skeleton',
            icon: <Loader2 className="h-3.5 w-3.5" />,
          },
          {
            id: 'error',
            label: '预览视图态：报错态',
            keywords: 'error 报错态 异常 兜底',
            icon: <AlertCircle className="h-3.5 w-3.5" />,
          },
        ];
        for (const vs of viewStateCommands) {
          list.push({
            id: `viewstate-${vs.id}`,
            group: '原型预览控制',
            label: vs.label,
            hint: activeViewState === vs.id ? '当前' : undefined,
            searchText: vs.keywords,
            icon: vs.icon,
            run: () => {
              onChangeStage('prototype');
              onSetViewState(vs.id);
            },
          });
        }
      }

      if (canWriteProject && liveScreens.length > 0 && onSetThemePolarity) {
        const polarityCommands: Array<{
          id: ThemePolarity;
          label: string;
          keywords: string;
          icon: React.ReactNode;
        }> = [
          {
            id: 'auto',
            label: '主题极性：跟随设计规范',
            keywords: 'theme auto 跟随规范 默认 主题',
            icon: <SunMoon className="h-3.5 w-3.5" />,
          },
          {
            id: 'light',
            label: '主题极性：浅色预览',
            keywords: 'theme light 浅色 日间 亮色',
            icon: <Sun className="h-3.5 w-3.5" />,
          },
          {
            id: 'dark',
            label: '主题极性：深色预览',
            keywords: 'theme dark 深色 暗黑 夜间',
            icon: <Moon className="h-3.5 w-3.5" />,
          },
        ];
        for (const pol of polarityCommands) {
          list.push({
            id: `theme-${pol.id}`,
            group: '原型预览控制',
            label: pol.label,
            hint: activeThemePolarity === pol.id ? '当前' : undefined,
            searchText: pol.keywords,
            icon: pol.icon,
            run: () => {
              onChangeStage('prototype');
              onSetThemePolarity(pol.id);
            },
          });
        }
      }
    }

    const orderedProjects = sortProjects(projects, 'updated-desc', locale);
    for (const p of orderedProjects) {
      const cleanedSlug = (p.productGraph.designSystemSlug || '').trim();
      const ds = cleanedSlug
        ? (dsBySlug.get(cleanedSlug) ?? dsBySlug.get(cleanedSlug.toLowerCase()))
        : undefined;
      const dsLabel = formatDesignSystemCompactLabel(
        cleanedSlug,
        ds ? [ds] : undefined,
        locale
      );
      const pageCount =
        p.listSummaryOnly && typeof p.screenCount === 'number'
          ? p.screenCount
          : Object.keys(p.files || {}).length;
      list.push({
        id: `proj-${p.id}`,
        group: '打开项目',
        label: p.name,
        rawLabel: true,
        hint: dsLabel || undefined,
        rawHint: true,
        hintSuffix: `${pageCount} 页`,
        searchText: ds?.name && ds.name !== dsLabel ? ds.name : undefined,
        icon: <FolderKanban className="h-3.5 w-3.5" />,
        run: () => onOpenProject(p.id),
      });
    }

    list.push(
      {
        id: 'act-studio-theme-dark',
        group: '界面外观',
        label: '界面外观：深色模式',
        hint: studioThemeMode === 'dark' ? '当前' : undefined,
        searchText: 'appearance dark mode night theme 界面 外观 深色 模式 暗色 夜间',
        icon: <Moon className="h-3.5 w-3.5" />,
        run: () => setStudioThemeMode('dark'),
      },
      {
        id: 'act-studio-theme-light',
        group: '界面外观',
        label: '界面外观：浅色模式',
        hint: studioThemeMode === 'light' ? '当前' : undefined,
        searchText: 'appearance light mode day theme 界面 外观 浅色 模式 亮色 日间',
        icon: <Sun className="h-3.5 w-3.5" />,
        run: () => setStudioThemeMode('light'),
      },
      {
        id: 'act-studio-theme-system',
        group: '界面外观',
        label: '界面外观：跟随系统',
        hint:
          studioThemeMode === 'system'
            ? resolvedStudioTheme === 'dark'
              ? '跟随系统（深色）'
              : '跟随系统（浅色）'
            : undefined,
        searchText: 'appearance system auto os theme 界面 外观 跟随 系统 自动',
        icon: <SunMoon className="h-3.5 w-3.5" />,
        run: () => setStudioThemeMode('system'),
      }
    );

    if (canWriteDesignSystem && onEditDesignSystem) {
      const activeProjSlug = (activeProject?.productGraph.designSystemSlug || '').trim();
      const activeDsEntry = activeProjSlug
        ? (dsBySlug.get(activeProjSlug) ?? dsBySlug.get(activeProjSlug.toLowerCase()))
        : undefined;
      const activeCustomSlug = activeDsEntry?.isCustom ? activeDsEntry.slug : undefined;
      for (const ds of designSystems) {
        if (!ds.isCustom || ds.slug === activeCustomSlug) continue;
        const cmdHint = formatDesignSystemCommandHint(ds, locale);
        list.push({
          id: `edit-ds-${ds.slug}`,
          group: '编辑设计规范',
          label: `编辑自建规范：${formatDesignSystemFullName(ds.slug, [ds], locale)}`,
          hint: cmdHint || '配色 / 圆角 / 文档',
          rawHint: Boolean(cmdHint),
          searchText: `edit custom design system 编辑规范 自定义 修改 ${getDesignSystemCommandSearchText(ds)}`,
          icon: <Pencil className="h-3.5 w-3.5" />,
          run: () => onEditDesignSystem(ds),
        });
      }
    }

    if (canWriteProject && activeProject) {
      for (const ds of designSystems) {
        list.push({
          id: `ds-${ds.slug}`,
          group: '切换设计规范',
          label: `应用规范：${formatDesignSystemFullName(ds.slug, [ds], locale)}`,
          hint: formatDesignSystemCommandHint(ds, locale),
          rawHint: true,
          searchText: `apply design system theme ${getDesignSystemCommandSearchText(ds)}`,
          icon: <SwatchBook className="h-3.5 w-3.5" />,
          run: () => onSelectDesignSystem(ds.slug),
        });
      }
    }

    return list.map((it) => {
      const group = t(it.group);
      const label = it.rawLabel ? it.label : t(it.label);
      const hint = it.hint ? (it.rawHint ? it.hint : t(it.hint)) : undefined;
      const hintSuffix = it.hintSuffix ? t(it.hintSuffix) : undefined;
      const searchText = [it.searchText, it.rawLabel ? '' : it.label, it.group, it.hint]
        .filter(Boolean)
        .join(' ');
      const searchHaystackLower = [label, hint, hintSuffix, searchText, group]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return {
        ...it,
        group,
        label,
        hint,
        hintSuffix,
        searchText,
        searchHaystackLower,
      };
    });
  }, [
    projects,
    activeProject,
    designSystems,
    dsBySlug,
    onOpenProject,
    onNewProject,
    onChangeStage,
    onSelectDesignSystem,
    onOpenDesignSystems,
    onEditDesignSystem,
    onOpenExtractUrlDesignSystem,
    onOpenImportDesignSystem,
    onOpenSubscriptionsModal,
    onOpenModelSettings,
    onOpenShare,
    onToggleCritique,
    onToggleVersions,
    authMode,
    authRequired,
    canWriteProject,
    canWriteDesignSystem,
    workspaces,
    onSwitchWorkspace,
    onOpenAuth,
    onSelectScreenFile,
    onSetViewState,
    onSetThemePolarity,
    activeViewState,
    activeThemePolarity,
    open,
    locale,
    isEn,
    toggleLocale,
    studioThemeMode,
    resolvedStudioTheme,
    setStudioThemeMode,
    t,
  ]);

  const items = useMemo<CommandItem[]>(() => {
    if (!open || baseLocalizedItems.length === 0) return [];
    const q = query.trim().toLowerCase();
    if (!q) return baseLocalizedItems.slice(0, 14);
    const matched: CommandItem[] = [];
    for (let i = 0; i < baseLocalizedItems.length; i += 1) {
      const it = baseLocalizedItems[i];
      if (it.searchHaystackLower.includes(q)) {
        matched.push(it);
        if (matched.length >= 14) break;
      }
    }
    return matched;
  }, [open, baseLocalizedItems, query]);

  useEffect(() => {
    setActiveIdx(0);
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>('[data-cmd-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIdx]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (typeof document !== 'undefined' && document.querySelector('[data-hidesign-auth-mode]')) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'Tab') {
        const container = dialogRef.current;
        if (!container) return;
        const nodes = container.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        );
        const focusables = Array.from(nodes).filter((el) => {
          if (el.getAttribute('aria-hidden') === 'true') return false;
          if (el.closest('[inert], [aria-hidden="true"]')) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 || rect.height > 0 || el === document.activeElement;
        });
        if (focusables.length === 0) {
          e.preventDefault();
          container.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const activeEl = document.activeElement as HTMLElement | null;
        const inside = Boolean(activeEl && container.contains(activeEl));
        if (e.shiftKey) {
          if (!inside || activeEl === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!inside || activeEl === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;

  const execute = (item: CommandItem | undefined) => {
    if (!item) return;
    suppressReturnFocusRef.current = true;
    onClose();
    item.run();
  };

  return localizeNode(
    <div
      className="od-safe-cmd-overlay fixed inset-0 z-[55] flex flex-col items-center bg-black/35 px-4 pt-3 pb-3 sm:pt-[min(10vh,88px)]"
      onMouseDown={(e) => {
        backdropDirectPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const direct = backdropDirectPressRef.current;
        backdropDirectPressRef.current = true;
        if (e.target !== e.currentTarget || !direct) return;
        onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        data-hidesign-cmd-palette="true"
        onClick={(e) => e.stopPropagation()}
        className="od-modal-max-h flex max-h-full w-full max-w-[600px] flex-col overflow-hidden rounded-[10px] border border-black/[0.12] bg-white shadow-[0_18px_48px_rgba(24,23,21,0.16)]"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-black/[0.06] px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-[#8a8880]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIdx((i) => (items.length ? (i + 1) % items.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIdx((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                execute(items[activeIdx]);
              }
            }}
            placeholder="搜索项目、切换阶段、应用设计规范..."
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[#181715] placeholder:text-[#9c9a92] outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭命令面板"
            title="关闭命令面板"
            className="shrink-0 rounded bg-[#f4f3ef] px-1.5 py-0.5 font-mono text-[10px] tracking-[0.06em] text-[#68665f] transition hover:bg-black/[0.08] hover:text-[#181715]"
          >
            ESC
          </button>
        </div>

        <div
          ref={listRef}
          className="thin-scroll min-h-0 max-h-[340px] flex-1 overflow-y-auto p-1.5"
        >
          {items.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-[#8a8880]">没有匹配的命令</div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                data-cmd-active={idx === activeIdx ? 'true' : undefined}
                onMouseMove={(e) => {
                  const prev = lastPointerPosRef.current;
                  if (prev && prev.x === e.clientX && prev.y === e.clientY) return;
                  lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
                  if (idx !== activeIdx) setActiveIdx(idx);
                }}
                onClick={() => execute(item)}
                className={`flex w-full items-center justify-between gap-3 rounded-[7px] px-2.5 py-2 text-left text-[12.5px] transition-colors [contain:layout_style_paint] ${
                  idx === activeIdx
                    ? 'bg-[#f4f3ef] font-medium text-[#181715]'
                    : 'text-[#3d3c37] hover:bg-[#faf9f6]'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-[#8a8880]">{item.icon}</span>
                  <span className="truncate"><RawText>{item.label}</RawText></span>
                </span>
                <span
                  className="flex max-w-[40%] shrink-0 items-center justify-end gap-1 font-mono text-[10.5px] text-[#8e8c84]"
                  title={
                    [item.hint, item.hintSuffix].filter(Boolean).join(' · ') || item.group
                  }
                >
                  {item.hint || item.hintSuffix ? (
                    <>
                      {item.hint && <span className="min-w-0 truncate"><RawText>{item.hint}</RawText></span>}
                      {item.hint && item.hintSuffix && <span className="shrink-0">·</span>}
                      {item.hintSuffix && <span className="shrink-0"><RawText>{item.hintSuffix}</RawText></span>}
                    </>
                  ) : (
                    <span className="truncate"><RawText>{item.group}</RawText></span>
                  )}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
