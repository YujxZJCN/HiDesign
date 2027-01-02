'use client';

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Copy,
  Download,
  Eye,
  Folder,
  FolderKanban,
  Globe,
  Home,
  ImagePlus,
  Layers,
  Lock,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Rss,
  Search,
  SlidersHorizontal,
  SwatchBook,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  computeTrashDaysRemaining,
  formatDesignSystemTag,
  formatProjectUpdatedAt,
  getDesignSystemSourceBadgeLabel,
  getDesignSystemSourceType,
  getProjectLifecycleStatusLabel,
  getResourceKindLabel,
  isPrototypeDesignSystemOverridden,
  localizeDesignSystemDescription,
  normalizeProjectLifecycleStatus,
  normalizeProjectRename,
  pluralEn,
  PROJECT_LIFECYCLE_STATUSES,
  sortProjects,
  summarizeResourceTechSpecs,
  type AssetCatalog,
  type ContextChipRef,
  type DesignSystemCatalogItem,
  type DesignSystemSubscriptionRecord,
  type ProjectLifecycleStatus,
  type ProjectRecord,
  type ProjectSortOrder,
  type ReferenceImageAttachment,
  type StageMode,
  type WorkspaceBrandAssetRecord,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceFeedRecord,
  type WorkspaceResourceRecord,
  type WorkspaceResourceSubscriptionRecord,
} from '@hidesign/shared';
import type { PreInlinedResourceEntry } from '@hidesign/open-design-kit/preview-runtime';
import {
  ResourceLibraryView,
  type CreateOrUpdateResourcePayload,
  type UpsertBrandKitPayload,
} from './ResourceLibraryView';
import {
  ProjectThumbnailCover,
  resetBrowserThumbnailScrollState,
} from './ProjectThumbnailCover';
import { HiDesignMark } from './HiDesignMark';
import { InfoTip } from './InfoTip';
import { StudioSelect } from './StudioSelect';
import { compressImageFileToDataUrl } from '../../lib/imageUtils';
import { RawText, useI18n } from '../../lib/i18n';
import {
  computeDesignSystemCategoryFacets,
  extractSourceDisplayHost,
  findDesignSystemBySlug,
  formatDesignSystemCompactLabel,
  formatDesignSystemDocLabel,
  formatDesignSystemFullName,
  groupDesignSystemsForSelect,
  matchesDesignSystemCatalogSearch,
  matchesDesignSystemFilters,
  matchesProjectDesignSystemSearch,
  type DesignSystemPolarityFilter,
  type DesignSystemSourceFilter,
} from '../../lib/designSystemDisplay';
import type {
  EntryHomeUrlFilterSnapshot,
  HomeRouteQuery,
  HomeSection,
} from '../../lib/studioRouting';

export type { HomeSection };

function getLifecycleBadgeClass(status: ProjectLifecycleStatus): string {
  switch (status) {
    case 'in_review':
      return 'border border-amber-200/80 bg-amber-50 text-amber-800';
    case 'approved':
      return 'border border-emerald-200/80 bg-emerald-50 text-emerald-800';
    case 'archived':
      return 'border border-black/[0.08] bg-[#efefec] text-[#666560]';
    default:
      return 'border border-black/[0.08] bg-[#f4f3ef] text-[#575652]';
  }
}

export interface ProjectLifecycleDraftInput {
  lifecycleStatus?: ProjectLifecycleStatus;
  folder?: string | null;
  tags?: string[] | string | null;
}

interface EntryHomeViewProps {
  railOpen: boolean;
  onCloseRail?: () => void;
  section: HomeSection;
  projects: ProjectRecord[];
  trashedProjects?: ProjectRecord[];
  trashedCount?: number;
  trashLoading?: boolean;
  catalog: AssetCatalog | null;
  tokensBySlug: Record<string, string>;
  isLiveModel: boolean;
  modelLabel: string;
  modelTooltip?: string;
  creating: boolean;
  selectedDesignSystemSlug?: string;
  selectedDesignSystemLocked?: boolean;
  onSelectDesignSystemSlug?: (slug: string) => void;
  projectSort?: ProjectSortOrder;
  onChangeProjectSort?: (sort: ProjectSortOrder) => void;
  projectSearch?: string;
  onChangeProjectSearch?: (query: string) => void;
  onChangeSection: (section: HomeSection) => void;
  onOpenProject: (projectId: string) => void;
  onRenameProject: (projectId: string, nextName: string) => Promise<void>;
  onDuplicateProject: (projectId: string) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onRestoreProject?: (projectId: string) => Promise<void>;
  onPermanentDeleteProject?: (projectId: string) => Promise<void>;
  onEmptyTrash?: () => Promise<void>;
  onUpdateProjectLifecycle?: (
    projectId: string,
    input: ProjectLifecycleDraftInput
  ) => Promise<void>;
  onImportProjectArchive?: (rawJsonText: string, fileName?: string) => Promise<void>;
  importingProject?: boolean;
  onCreateFromHero: (input: {
    prompt: string;
    stage: StageMode;
    designSystemSlug: string;
    designSystemLocked?: boolean;
    referenceImages?: ReferenceImageAttachment[];
    contextRefs?: ContextChipRef[];
  }) => Promise<void>;
  onPreviewDesignSystem: (item: DesignSystemCatalogItem) => void;
  onEditDesignSystem?: (item: DesignSystemCatalogItem) => void;
  onDuplicateDesignSystem?: (item: DesignSystemCatalogItem) => void;
  onOpenCreateDesignSystem: () => void;
  onOpenExtractUrlDesignSystem?: () => void;
  onOpenImportDesignSystem?: () => void;
  onOpenSubscriptionsModal?: () => void;
  onOpenBrandAssetsModal?: () => void;
  brandAssetCount?: number;
  brandAssets?: readonly WorkspaceBrandAssetRecord[];
  brandFontCss?: string;
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  workspaceResources?: WorkspaceResourceRecord[];
  brandKits?: WorkspaceBrandKitRecord[];
  selectedBrandKitId?: string | null;
  onClearSelectedBrandKit?: () => void;
  resourceFeeds?: WorkspaceResourceFeedRecord[];
  resourceSubscriptions?: WorkspaceResourceSubscriptionRecord[];
  canManageOfficialLock?: boolean;
  onCreateResource?: (payload: CreateOrUpdateResourcePayload) => Promise<WorkspaceResourceRecord>;
  onUpdateResource?: (
    resourceId: string,
    patch: Partial<CreateOrUpdateResourcePayload> & {
      deprecated?: boolean;
      promoteToWorkspace?: boolean;
      clearDarkVariant?: boolean;
    }
  ) => Promise<WorkspaceResourceRecord>;
  onDeleteResource?: (resourceId: string) => Promise<void>;
  onUpsertBrandKit?: (payload: UpsertBrandKitPayload) => Promise<WorkspaceBrandKitRecord>;
  onDeleteBrandKit?: (kitId: string) => Promise<void>;
  onFeedsOrSubscriptionsChanged?: () => Promise<void> | void;
  onUseBrandKit?: (kit: WorkspaceBrandKitRecord) => void;
  onEnsureDesignSystemTokens?: (slug: string) => void;
  onNotify?: (msg: string) => void;
  onSyncAllSubscriptions?: () => Promise<void> | void;
  subscriptions?: DesignSystemSubscriptionRecord[];
  subscriptionsHydrated?: boolean;
  syncingSubscriptions?: boolean;
  onOpenModelSettings: () => void;
  onCreateShowcase?: (slug?: string) => Promise<void>;
  creatingShowcase?: boolean;
  canWriteProject?: boolean;
  canDeleteProject?: boolean;
  canWriteDesignSystem?: boolean;
  canManageVault?: boolean;
  projectsHydrated?: boolean;
  initialHomeQuery?: HomeRouteQuery;
  homeQuerySyncRev?: number;
  onHomeFiltersChange?: (snapshot: EntryHomeUrlFilterSnapshot) => void;
}

const ROTATING_PLACEHOLDERS = [
  '描述你想做的页面或产品流程...',
  '直接粘贴一张参考截图，按相同版式与色彩起稿...',
  '例如：做一个社区烘焙店的当日出炉预约与到店自提小程序',
  '例如：做一个供 10 人团队日常使用的需求排期与迭代看板',
  '例如：做一个个人旅行清单与行程时间线规划工具',
];

const ROTATING_PLACEHOLDERS_EN = [
  'Describe the screen or product flow you want to build...',
  'Paste a reference screenshot to draft with matching layout and palette...',
  'e.g., A neighborhood bakery mobile app for daily batch pre-orders and pickup',
  'e.g., A sprint roadmap and issue board built for a 10-person product team',
  'e.g., A personal travel packing checklist and itinerary timeline planner',
];

const QUICK_STARTERS: Array<{
  label: string;
  enLabel: string;
  stage: StageMode;
  ds: string;
  prompt: string;
  enPrompt: string;
}> = [
  {
    label: '社区烘焙预约与自提',
    enLabel: 'Bakery Pre-Order & Pickup',
    stage: 'idea',
    ds: 'claude',
    prompt: '帮我规划一个社区手工烘焙店的手机端当日出炉预约与到店自提小程序，包含每日出炉批次、限量预订、自提时段选择与熟客回购买单记录',
    enPrompt: 'Plan a mobile web app for a neighborhood artisan bakery with daily bake batches, limited pre-orders, pickup time-slot selection, and repeat-order history.',
  },
  {
    label: '团队需求与迭代看板',
    enLabel: 'Team Roadmap & Sprint Board',
    stage: 'prototype',
    ds: 'vercel',
    prompt: '设计一个面向产研团队的需求与迭代看板，左侧窄导航，主区域按状态分组展示任务列表，点击条目右侧滑出详情与状态流转',
    enPrompt: 'Design a sprint and issue board for a product & engineering team with a narrow left rail, status-grouped issue lists, and a slide-over detail drawer for status transitions.',
  },
  {
    label: '移动端习惯打卡草图',
    enLabel: 'Mobile Habit Tracker Sketch',
    stage: 'sketch',
    ds: 'apple',
    prompt: '先在画布上手绘一个极简个人习惯打卡移动应用的三屏低保真线框，包含今日打卡、新增习惯与 7 天复盘',
    enPrompt: 'Sketch a 3-screen low-fidelity mobile wireframe for a minimalist personal habit tracker covering Today Check-in, Add Habit, and 7-Day Review.',
  },
  {
    label: '独立播客与专栏阅读页',
    enLabel: 'Editorial Podcast & Essays',
    stage: 'prototype',
    ds: 'editorial',
    prompt: '做一个杂志排版风格的独立播客与专栏网页，包含刊头、精选长文列表、底部极简音频试听条与往期主题归档',
    enPrompt: 'Build an editorial magazine-style web page for an independent podcast and essay column with a masthead, featured longform list, minimal sticky audio bar, and issue archive.',
  },
];

function getStageLabel(st: StageMode): string {
  return st === 'idea' ? '想法' : st === 'sketch' ? '草图' : '原型';
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const SidebarRecentProjectItem: React.FC<{
  projectId: string;
  name: string;
  activeStage: StageMode;
  updatedAt?: string;
  nowMs: number;
  onOpenProject: (projectId: string) => void;
}> = React.memo(({ projectId, name, activeStage, updatedAt, nowMs, onOpenProject }) => {
  const { locale, t } = useI18n();
  const modifiedMeta = useMemo(
    () => formatProjectUpdatedAt(updatedAt, locale, nowMs),
    [updatedAt, locale, nowMs]
  );
  return (
    <button
      type="button"
      suppressHydrationWarning
      onClick={() => onOpenProject(projectId)}
      title={modifiedMeta.valid ? `${name} · ${modifiedMeta.tooltip}` : name}
      className="group flex w-full items-center justify-between gap-2 rounded-[6px] px-2.5 py-1.5 text-left text-[12.5px] text-[#575652] transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_32px] hover:bg-black/[0.04] hover:text-[#141413]"
    >
      <span className="truncate">
        <RawText>{name}</RawText>
      </span>
      <span className="shrink-0 whitespace-nowrap text-[10.5px] text-[#9b9a94]">
        {t(getStageLabel(activeStage))}
      </span>
    </button>
  );
});
SidebarRecentProjectItem.displayName = 'SidebarRecentProjectItem';

interface ProjectGridCardProps {
  proj: ProjectRecord;
  detailed: boolean;
  dsLabel: string;
  nowMs: number;
  tokensCss?: string;
  brandFontCss?: string;
  brandAssets?: readonly WorkspaceBrandAssetRecord[];
  resourceInlineMap?: Readonly<Record<string, PreInlinedResourceEntry>>;
  tokensPending: boolean;
  isRenaming: boolean;
  isDeleting: boolean;
  isEditingMeta: boolean;
  canWriteProject: boolean;
  canDeleteProject: boolean;
  onOpenProject: (projectId: string) => void;
  onStartRename: (projectId: string) => void;
  onCancelRename: () => void;
  onCommitRename: (projectId: string, nextName: string) => void;
  onStartEditMeta: (projectId: string) => void;
  onCancelEditMeta: () => void;
  onCommitEditMeta?: (projectId: string, input: ProjectLifecycleDraftInput) => void;
  onDuplicateProject: (projectId: string) => Promise<void>;
  onRequestDelete: (projectId: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (projectId: string) => void;
}

const ProjectGridCard: React.FC<ProjectGridCardProps> = React.memo(({
  proj,
  detailed,
  dsLabel,
  nowMs,
  tokensCss,
  brandFontCss,
  brandAssets,
  resourceInlineMap,
  tokensPending,
  isRenaming,
  isDeleting,
  isEditingMeta,
  canWriteProject,
  canDeleteProject,
  onOpenProject,
  onStartRename,
  onCancelRename,
  onCommitRename,
  onStartEditMeta,
  onCancelEditMeta,
  onCommitEditMeta,
  onDuplicateProject,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}) => {
  const { locale, isEn, tx, localizeNode } = useI18n();
  const [renameDraft, setRenameDraft] = useState(proj.name);
  const effectiveStatus = normalizeProjectLifecycleStatus(proj.lifecycleStatus);
  const statusLabel = getProjectLifecycleStatusLabel(effectiveStatus, locale);
  const [statusDraft, setStatusDraft] = useState<ProjectLifecycleStatus>(effectiveStatus);
  const [folderDraft, setFolderDraft] = useState<string>(proj.folder || '');
  const [tagsDraft, setTagsDraft] = useState<string>((proj.tags || []).join(', '));
  const modifiedMeta = useMemo(
    () => formatProjectUpdatedAt(proj.updatedAt, locale, nowMs),
    [proj.updatedAt, locale, nowMs]
  );

  useEffect(() => {
    if (isRenaming) {
      setRenameDraft(proj.name);
    }
  }, [isRenaming, proj.name]);

  useEffect(() => {
    if (isEditingMeta) {
      setStatusDraft(normalizeProjectLifecycleStatus(proj.lifecycleStatus));
      setFolderDraft(proj.folder || '');
      setTagsDraft((proj.tags || []).join(', '));
    }
  }, [isEditingMeta, proj.lifecycleStatus, proj.folder, proj.tags]);

  const resolvedActiveScreen = useMemo(() => {
    if (proj.activeScreenFilePath && proj.files[proj.activeScreenFilePath]) {
      return {
        filePath: proj.activeScreenFilePath,
        html: proj.files[proj.activeScreenFilePath],
      };
    }
    if (proj.files['index.html']) {
      return { filePath: 'index.html', html: proj.files['index.html'] };
    }
    const htmlEntry = Object.entries(proj.files).find(([fp]) => /\.html?$/i.test(fp));
    if (htmlEntry) {
      return { filePath: htmlEntry[0], html: htmlEntry[1] };
    }
    const firstEntry = Object.entries(proj.files)[0];
    return firstEntry
      ? { filePath: firstEntry[0], html: firstEntry[1] }
      : { filePath: 'index.html', html: '' };
  }, [proj.activeScreenFilePath, proj.files]);

  return localizeNode(
    <div
      data-project-card-id={proj.id}
      data-project-lifecycle={effectiveStatus}
      onClick={() => {
        if (!isRenaming && !isDeleting && !isEditingMeta) onOpenProject(proj.id);
      }}
      className="group relative cursor-pointer overflow-hidden rounded-[8px] border border-black/[0.09] bg-white transition-[border-color,box-shadow] duration-150 [contain:layout_style_paint] hover:border-black/[0.24] hover:shadow-[0_6px_18px_-8px_rgba(24,23,21,0.12)]"
    >
      <ProjectThumbnailCover
        data-i18n-raw="true"
        activeStage={proj.activeStage}
        html={resolvedActiveScreen.html}
        filePath={resolvedActiveScreen.filePath}
        title={proj.name}
        sketchSceneJson={proj.sketchSceneJson}
        productGraph={proj.productGraph}
        tokensCss={tokensCss}
        brandFontCss={brandFontCss}
        brandAssets={brandAssets}
        resourceInlineMap={resourceInlineMap}
        resourceLock={proj.resourceLock}
        tokensPending={tokensPending}
        tweaks={proj.productGraph.tweaks}
        designSystemOverride={isPrototypeDesignSystemOverridden(proj)}
      />

      {/* Lifecycle Status Pill on top-left of thumbnail */}
      <div
        onClick={(e) => {
          if (canWriteProject && onCommitEditMeta) {
            e.stopPropagation();
            onStartEditMeta(proj.id);
          }
        }}
        title={
          canWriteProject && onCommitEditMeta
            ? tx('点击设置项目状态、文件夹与标签', 'Click to edit status, folder & tags')
            : statusLabel
        }
        className={`absolute top-2 left-2 z-20 inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium shadow-[0_1px_4px_rgba(20,20,19,0.08)] ${getLifecycleBadgeClass(
          effectiveStatus
        )}`}
      >
        <span>{statusLabel}</span>
      </div>

      {/* Quiet Hover CRUD Actions (z-20 guarantees crisp layering above scaled iframe covers; od-hover-reveal keeps actions accessible on iPad/touch; avoids backdrop-filter GPU readbacks over scaled iframes during scroll) */}
      {!isRenaming && !isDeleting && !isEditingMeta && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="od-hover-reveal absolute top-2 right-2 z-20 flex items-center gap-0.5 rounded-[7px] border border-black/[0.12] bg-white/95 p-[2px] opacity-100 shadow-[0_2px_10px_rgba(20,20,19,0.12)] transition-opacity duration-150 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100"
        >
          {canWriteProject && (
            <>
              <button
                type="button"
                onClick={() => onStartRename(proj.id)}
                className="rounded-[4px] p-1 text-[#3d3d3a] hover:bg-black/[0.06] hover:text-[#141413]"
                title="重命名"
              >
                <Pencil className="h-3 w-3" />
              </button>
              {onCommitEditMeta && (
                <button
                  type="button"
                  onClick={() => onStartEditMeta(proj.id)}
                  className="rounded-[4px] p-1 text-[#3d3d3a] hover:bg-black/[0.06] hover:text-[#141413]"
                  title="设置状态、文件夹与标签"
                >
                  <Tag className="h-3 w-3" />
                </button>
              )}
              <button
                type="button"
                onClick={() => void onDuplicateProject(proj.id)}
                className="rounded-[4px] p-1 text-[#3d3d3a] hover:bg-black/[0.06] hover:text-[#141413]"
                title="复制项目"
              >
                <Copy className="h-3 w-3" />
              </button>
            </>
          )}
          <a
            href={`/api/projects/${encodeURIComponent(proj.id)}/export?format=hidesign-json`}
            download
            onClick={(e) => e.stopPropagation()}
            className="rounded-[4px] p-1 text-[#3d3d3a] hover:bg-black/[0.06] hover:text-[#141413]"
            title="导出 .hidesign.json 离线归档"
          >
            <Download className="h-3 w-3" />
          </a>
          {canDeleteProject && (
            <button
              type="button"
              onClick={() => onRequestDelete(proj.id)}
              className="rounded-[4px] p-1 text-[#3d3d3a] hover:bg-red-50 hover:text-red-600"
              title="移入回收站"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>
      )}

      <div className="px-3.5 py-3">
        {isDeleting ? (
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex items-center justify-between gap-2 text-[12px]"
          >
            <span className="min-w-0 truncate text-red-700">
              {isEn ? (
                <>Move &ldquo;<RawText>{proj.name}</RawText>&rdquo; to Trash (30d)?</>
              ) : (
                <>移入回收站「<RawText>{proj.name}</RawText>」（30天内可恢复）？</>
              )}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => onConfirmDelete(proj.id)}
                className="rounded-[5px] bg-red-600 px-2 py-0.5 text-[11px] font-medium whitespace-nowrap text-white"
              >
                移入回收站
              </button>
              <button
                type="button"
                onClick={onCancelDelete}
                className="rounded-[5px] px-1.5 py-0.5 text-[11px] whitespace-nowrap text-[#666560] hover:bg-black/[0.04]"
              >
                取消
              </button>
            </div>
          </div>
        ) : isEditingMeta && onCommitEditMeta ? (
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              onCommitEditMeta(proj.id, {
                lifecycleStatus: statusDraft,
                folder: folderDraft.trim() || null,
                tags: tagsDraft.trim() || null,
              });
            }}
            className="space-y-1.5 text-[11.5px]"
          >
            <div className="flex items-center gap-1.5">
              <StudioSelect
                size="xs"
                aria-label="项目生命周期状态"
                value={statusDraft}
                onChange={(e) => setStatusDraft(e.target.value as ProjectLifecycleStatus)}
                wrapperClassName="w-[104px] shrink-0 rounded-[5px] border border-black/[0.15] bg-white px-2 py-0.5 text-[11.5px] text-[#141413]"
              >
                <option value="draft">草稿</option>
                <option value="in_review">评审中</option>
                <option value="approved">已定稿</option>
                <option value="archived">归档</option>
              </StudioSelect>
              <input
                value={folderDraft}
                onChange={(e) => setFolderDraft(e.target.value)}
                placeholder="文件夹（选填）"
                className="min-w-0 flex-1 rounded-[5px] border border-black/[0.15] bg-white px-2 py-0.5 text-[11.5px] text-[#141413] outline-none focus:border-black/[0.32]"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <input
                value={tagsDraft}
                onChange={(e) => setTagsDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') onCancelEditMeta();
                }}
                placeholder="标签（逗号分隔，如 Q1, 移动端）"
                className="min-w-0 flex-1 rounded-[5px] border border-black/[0.15] bg-white px-2 py-0.5 text-[11.5px] text-[#141413] outline-none focus:border-black/[0.32]"
              />
              <button
                type="submit"
                className="rounded-[5px] border border-transparent bg-[#141413] px-2 py-0.5 text-[11px] font-medium whitespace-nowrap text-white"
              >
                保存
              </button>
              <button
                type="button"
                onClick={onCancelEditMeta}
                className="rounded-[5px] border border-transparent px-1.5 py-0.5 text-[11px] whitespace-nowrap text-[#666560] hover:bg-black/[0.04]"
              >
                取消
              </button>
            </div>
          </form>
        ) : isRenaming ? (
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              onCommitRename(proj.id, renameDraft.trim());
            }}
            className="flex items-center gap-1.5"
          >
            <input
              autoFocus
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') onCancelRename();
              }}
              className="flex-1 rounded-[5px] border border-black/[0.2] bg-white px-2 py-0.5 text-[12.5px] text-[#141413] outline-none"
            />
            <button
              type="submit"
              className="rounded-[5px] border border-transparent bg-[#141413] px-2 py-0.5 text-[11px] text-white"
            >
              保存
            </button>
          </form>
        ) : detailed ? (
          <>
            <div className="flex items-center justify-between gap-2 text-[11px] text-[#8e8d87]">
              <span className="flex min-w-0 items-center gap-1 font-mono">
                {dsLabel && (
                  <>
                    <span data-i18n-raw="true" className="truncate" title={dsLabel}>
                      <RawText>{dsLabel}</RawText>
                    </span>
                    <span className="shrink-0">·</span>
                  </>
                )}
                <span className="shrink-0">
                  {proj.listSummaryOnly && typeof proj.screenCount === 'number'
                    ? proj.screenCount
                    : Object.keys(proj.files).length}{' '}
                  页
                </span>
              </span>
              <span className="shrink-0">{getStageLabel(proj.activeStage)}</span>
            </div>
            <div
              data-i18n-raw="true"
              className="mt-1.5 truncate text-[13.5px] font-medium text-[#141413]"
              title={proj.name}
            >
              <RawText>{proj.name}</RawText>
            </div>
            <p className="mt-1 line-clamp-2 min-h-[36px] text-[12px] text-[#666560]">
              <RawText>{proj.productGraph.brief}</RawText>
            </p>
            {(proj.folder || (proj.tags && proj.tags.length > 0)) && (
              <div className="mt-2 flex flex-wrap items-center gap-1">
                {proj.folder && (
                  <span
                    data-i18n-raw="true"
                    className="inline-flex max-w-[140px] items-center gap-1 truncate rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10.5px] text-[#575652]"
                    title={proj.folder}
                  >
                    <Folder className="h-2.5 w-2.5 shrink-0 text-[#8e8d87]" />
                    <span className="truncate"><RawText>{proj.folder}</RawText></span>
                  </span>
                )}
                {(proj.tags || []).slice(0, 3).map((tag) => (
                  <span
                    key={tag}
                    data-i18n-raw="true"
                    className="max-w-[96px] truncate rounded bg-black/[0.04] px-1.5 py-0.5 text-[10px] text-[#666560]"
                    title={`#${tag}`}
                  >
                    #<RawText>{tag}</RawText>
                  </span>
                ))}
              </div>
            )}
            {modifiedMeta.valid && (
              <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-black/[0.05] pt-2 text-[11px] text-[#8e8d87]">
                <time
                  suppressHydrationWarning
                  data-i18n-raw="true"
                  dateTime={proj.updatedAt}
                  data-project-updated-at={proj.updatedAt}
                  title={modifiedMeta.tooltip}
                  className="truncate tabular-nums"
                >
                  {modifiedMeta.cardLabel}
                </time>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <div
                data-i18n-raw="true"
                className="truncate text-[13px] font-medium text-[#141413]"
                title={proj.name}
              >
                <RawText>{proj.name}</RawText>
              </div>
              <span className="shrink-0 text-[11px] text-[#8e8d87]">
                {getStageLabel(proj.activeStage)}
              </span>
            </div>
            <div className="mt-1 truncate text-[11.5px] text-[#666560]">
              <RawText>{proj.productGraph.brief}</RawText>
            </div>
            {(proj.folder || (proj.tags && proj.tags.length > 0)) && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1">
                {proj.folder && (
                  <span
                    data-i18n-raw="true"
                    className="inline-flex max-w-[120px] items-center gap-1 truncate rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] text-[#575652]"
                  >
                    <Folder className="h-2.5 w-2.5 shrink-0 text-[#8e8d87]" />
                    <span className="truncate"><RawText>{proj.folder}</RawText></span>
                  </span>
                )}
                {(proj.tags || []).slice(0, 2).map((tag) => (
                  <span
                    key={tag}
                    data-i18n-raw="true"
                    className="max-w-[84px] truncate rounded bg-black/[0.04] px-1.5 py-0.5 text-[10px] text-[#666560]"
                  >
                    #<RawText>{tag}</RawText>
                  </span>
                ))}
              </div>
            )}
            {(dsLabel || modifiedMeta.valid) && (
              <div className="mt-2 flex items-center justify-between gap-2 border-t border-black/[0.05] pt-1.5 text-[11px] text-[#8e8d87]">
                {dsLabel ? (
                  <span
                    data-i18n-raw="true"
                    className="min-w-0 truncate font-mono text-[10.5px] text-[#8e8d87]"
                    title={dsLabel}
                  >
                    <RawText>{dsLabel}</RawText>
                  </span>
                ) : (
                  <span />
                )}
                {modifiedMeta.valid && (
                  <time
                    suppressHydrationWarning
                    data-i18n-raw="true"
                    dateTime={proj.updatedAt}
                    data-project-updated-at={proj.updatedAt}
                    title={modifiedMeta.tooltip}
                    className="shrink-0 whitespace-nowrap tabular-nums text-[11px] text-[#8e8d87]"
                  >
                    {modifiedMeta.cardLabel}
                  </time>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});
ProjectGridCard.displayName = 'ProjectGridCard';

interface DesignSystemGridCardProps {
  ds: DesignSystemCatalogItem;
  isPicked: boolean;
  canWriteDesignSystem: boolean;
  canWriteProject: boolean;
  onPreviewDesignSystem: (item: DesignSystemCatalogItem) => void;
  onEditDesignSystem?: (item: DesignSystemCatalogItem) => void;
  onDuplicateDesignSystem?: (item: DesignSystemCatalogItem) => void;
  onUseDesignSystem: (slug: string) => void;
}

const DesignSystemGridCard: React.FC<DesignSystemGridCardProps> = React.memo(({
  ds,
  isPicked,
  canWriteDesignSystem,
  canWriteProject,
  onPreviewDesignSystem,
  onEditDesignSystem,
  onDuplicateDesignSystem,
  onUseDesignSystem,
}) => {
  const { locale, t, localizeNode } = useI18n();
  const srcType = getDesignSystemSourceType(ds);
  const srcBadge = ds.isCustom ? getDesignSystemSourceBadgeLabel(ds, locale) : '';
  const dsDisplayName = formatDesignSystemFullName(ds.slug, [ds], locale);
  const srcHost =
    srcType === 'url-extract'
      ? extractSourceDisplayHost(ds.source?.url)
      : srcType === 'subscription'
        ? ds.source?.subscriptionName || extractSourceDisplayHost(ds.source?.url)
        : '';

  return localizeNode(
    <div
      className={`flex flex-col justify-between rounded-[10px] border p-3.5 text-left transition-colors duration-150 [contain:layout_style_paint] [content-visibility:auto] [contain-intrinsic-size:auto_168px] ${
        isPicked
          ? 'border-[#141413] bg-[#fafaf9]'
          : 'border-black/[0.08] bg-white hover:border-black/[0.2]'
      }`}
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <span
              className="h-3.5 w-3.5 rounded-full border border-black/10"
              style={{ background: ds.swatch.accent }}
            />
            <span
              className="h-3.5 w-3.5 rounded-full border border-black/10"
              style={{ background: ds.swatch.bg }}
            />
            <span
              className="h-3.5 w-3.5 rounded-full border border-black/10"
              style={{ background: ds.swatch.ink }}
            />
          </div>
          <div className="flex items-center gap-1">
            {ds.isCustom && (
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] ${
                  srcType === 'url-extract'
                    ? 'bg-sky-50 text-sky-800'
                    : srcType === 'subscription'
                      ? 'bg-emerald-50 text-emerald-800'
                      : srcType === 'import'
                        ? 'bg-amber-50 text-amber-800'
                        : 'bg-black/[0.06] text-[#3d3d3a]'
                }`}
              >
                {srcBadge}
              </span>
            )}
            {isPicked && <Check className="h-3.5 w-3.5 text-[#141413]" />}
          </div>
        </div>
        <div className="mt-3">
          <div
            data-i18n-raw="true"
            className="truncate text-[13px] font-medium text-[#141413]"
            title={dsDisplayName}
          >
            <RawText>{dsDisplayName}</RawText>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[#8e8d87]">
            <span className="truncate"><RawText>{t(ds.category)}</RawText></span>
            {srcHost && (
              <>
                <span>·</span>
                <span className="truncate font-mono text-[10.5px]">
                  <RawText>{srcHost}</RawText>
                </span>
              </>
            )}
          </div>
          {ds.tags && ds.tags.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1">
              {ds.tags.slice(0, 3).map((tag) => (
                <span
                  key={tag}
                  className="rounded bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] text-[#666560]"
                >
                  <RawText>{formatDesignSystemTag(tag, locale)}</RawText>
                </span>
              ))}
            </div>
          ) : (
            ds.isCustom && ds.description && (
              <p className="mt-1.5 line-clamp-2 text-[11.5px] leading-relaxed text-[#666560]">
                <RawText>{localizeDesignSystemDescription(ds.description, locale)}</RawText>
              </p>
            )
          )}
        </div>
      </div>

      <div className="mt-3.5 flex items-center gap-1.5 border-t border-black/[0.05] pt-2.5">
        <button
          type="button"
          onClick={() => onPreviewDesignSystem(ds)}
          className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-[6px] border border-black/[0.09] bg-white text-[11.5px] text-[#3d3d3a] transition-colors hover:border-black/[0.25] hover:text-[#141413]"
        >
          <Eye className="h-3 w-3" /> 预览
        </button>
        {ds.isCustom ? (
          canWriteDesignSystem && (
            <button
              type="button"
              onClick={() =>
                onEditDesignSystem ? onEditDesignSystem(ds) : onPreviewDesignSystem(ds)
              }
              className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-[6px] border border-black/[0.12] bg-[#faf9f6] text-[11.5px] font-medium text-[#181715] transition-colors hover:border-black/[0.28] hover:bg-white"
            >
              <Pencil className="h-3 w-3" /> 编辑
            </button>
          )
        ) : (
          canWriteDesignSystem &&
          onDuplicateDesignSystem && (
            <button
              type="button"
              onClick={() => onDuplicateDesignSystem(ds)}
              title="复制为可编辑的自建规范"
              aria-label={`复制「${dsDisplayName}」为自建规范`}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-black/[0.09] bg-white text-[11.5px] text-[#575652] transition-colors hover:border-black/[0.25] hover:text-[#141413]"
            >
              <Copy className="h-3 w-3" />
            </button>
          )
        )}
        {canWriteProject && (
          <button
            type="button"
            onClick={() => onUseDesignSystem(ds.slug)}
            className="inline-flex h-7 shrink-0 items-center justify-center rounded-[6px] border border-transparent bg-[#141413] px-2.5 text-[11.5px] font-medium text-white hover:bg-[#2b2b28]"
          >
            选用
          </button>
        )}
      </div>
    </div>
  );
});
DesignSystemGridCard.displayName = 'DesignSystemGridCard';

export const EntryHomeView: React.FC<EntryHomeViewProps> = React.memo(({
  railOpen,
  onCloseRail,
  section,
  projects,
  trashedProjects = [],
  trashedCount,
  trashLoading = false,
  catalog,
  tokensBySlug,
  isLiveModel,
  modelLabel,
  modelTooltip,
  creating,
  selectedDesignSystemSlug,
  selectedDesignSystemLocked,
  onSelectDesignSystemSlug,
  projectSort: controlledProjectSort,
  onChangeProjectSort,
  projectSearch: controlledProjectSearch,
  onChangeProjectSearch,
  onChangeSection,
  onOpenProject,
  onRenameProject,
  onDuplicateProject,
  onDeleteProject,
  onRestoreProject,
  onPermanentDeleteProject,
  onEmptyTrash,
  onUpdateProjectLifecycle,
  onImportProjectArchive,
  importingProject = false,
  onCreateFromHero,
  onPreviewDesignSystem,
  onEditDesignSystem,
  onDuplicateDesignSystem,
  onOpenCreateDesignSystem,
  onOpenExtractUrlDesignSystem,
  onOpenImportDesignSystem,
  onOpenSubscriptionsModal,
  onOpenBrandAssetsModal,
  brandAssetCount = 0,
  brandAssets,
  brandFontCss,
  resourceInlineMap,
  workspaceResources = [],
  brandKits = [],
  selectedBrandKitId = null,
  onClearSelectedBrandKit,
  resourceFeeds = [],
  resourceSubscriptions = [],
  canManageOfficialLock = false,
  onCreateResource,
  onUpdateResource,
  onDeleteResource,
  onUpsertBrandKit,
  onDeleteBrandKit,
  onFeedsOrSubscriptionsChanged,
  onUseBrandKit,
  onEnsureDesignSystemTokens,
  onNotify,
  onSyncAllSubscriptions,
  subscriptions,
  subscriptionsHydrated,
  syncingSubscriptions = false,
  onOpenModelSettings,
  onCreateShowcase,
  creatingShowcase = false,
  canWriteProject = true,
  canDeleteProject = true,
  canWriteDesignSystem = true,
  canManageVault = true,
  projectsHydrated = true,
  initialHomeQuery,
  homeQuerySyncRev = 0,
  onHomeFiltersChange,
}) => {
  const { locale, isEn, t, tx, localizeNode } = useI18n();
  const activePlaceholders = isEn ? ROTATING_PLACEHOLDERS_EN : ROTATING_PLACEHOLDERS;
  const [prompt, setPrompt] = useState('');
  const [startStage, setStartStage] = useState<StageMode>('idea');
  const [localSelectedDs, setLocalSelectedDs] = useState<string>(selectedDesignSystemSlug || 'claude');
  const [localDsLocked, setLocalDsLocked] = useState<boolean>(
    Boolean(selectedDesignSystemLocked) ||
      Boolean(selectedDesignSystemSlug && selectedDesignSystemSlug !== 'claude')
  );
  const selectedDs = selectedDesignSystemSlug ?? localSelectedDs;
  const effectiveDsLocked =
    selectedDesignSystemLocked !== undefined ? selectedDesignSystemLocked : localDsLocked;
  const setSelectedDs = useCallback(
    (nextSlug: string, opts?: { lockSelection?: boolean }) => {
      setLocalSelectedDs(nextSlug);
      if (opts?.lockSelection !== false) {
        setLocalDsLocked(true);
      }
      onSelectDesignSystemSlug?.(nextSlug);
    },
    [onSelectDesignSystemSlug]
  );
  const [heroAttachments, setHeroAttachments] = useState<ReferenceImageAttachment[]>([]);
  const [heroContextRefs, setHeroContextRefs] = useState<ContextChipRef[]>([]);
  const [heroAtOpen, setHeroAtOpen] = useState(false);
  const [heroAtSearch, setHeroAtSearch] = useState('');
  const [heroAtActiveIndex, setHeroAtActiveIndex] = useState(0);
  const heroInlineAtTriggeredRef = useRef(false);
  const heroInlineAtRangeRef = useRef<{ start: number; end: number } | null>(null);
  const heroComposerWrapRef = useRef<HTMLDivElement>(null);
  const heroAtPopoverRef = useRef<HTMLDivElement>(null);
  const heroAtTriggerRef = useRef<HTMLButtonElement>(null);
  const heroAtSearchInputRef = useRef<HTMLInputElement>(null);
  const [heroImageError, setHeroImageError] = useState<string | null>(null);
  const placeholderIdxRef = useRef(0);
  const heroTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [localProjectSearch, setLocalProjectSearch] = useState('');
  const [localProjectSort, setLocalProjectSort] = useState<ProjectSortOrder>('updated-desc');
  const projectSearch = controlledProjectSearch ?? localProjectSearch;
  const projectSort = controlledProjectSort ?? localProjectSort;
  const setProjectSearch = useCallback(
    (nextQuery: string) => {
      setLocalProjectSearch(nextQuery);
      onChangeProjectSearch?.(nextQuery);
    },
    [onChangeProjectSearch]
  );
  const setProjectSort = useCallback(
    (nextSort: ProjectSortOrder) => {
      setLocalProjectSort(nextSort);
      onChangeProjectSort?.(nextSort);
    },
    [onChangeProjectSort]
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [prevProjectsForClock, setPrevProjectsForClock] = useState<ProjectRecord[]>(projects);
  if (prevProjectsForClock !== projects) {
    setPrevProjectsForClock(projects);
    if (projects.length > 0) {
      const freshNow = Date.now();
      if (freshNow !== nowMs) {
        setNowMs(freshNow);
      }
    }
  }
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [editingMetaId, setEditingMetaId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmPermanentDeleteId, setConfirmPermanentDeleteId] = useState<string | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | ProjectLifecycleStatus>(
    () => initialHomeQuery?.status ?? 'all'
  );
  const [folderFilter, setFolderFilter] = useState<string>(
    () => initialHomeQuery?.folder ?? 'all'
  );
  const [tagFilter, setTagFilter] = useState<string>(
    () => initialHomeQuery?.tag ?? 'all'
  );
  const [dsSearch, setDsSearch] = useState(() =>
    section === 'design-systems' && initialHomeQuery?.q ? initialHomeQuery.q : ''
  );
  const [dsCategory, setDsCategory] = useState<string>(() =>
    section === 'design-systems' && initialHomeQuery?.category ? initialHomeQuery.category : 'all'
  );
  const [dsSourceFilter, setDsSourceFilter] = useState<DesignSystemSourceFilter>(
    () => initialHomeQuery?.source ?? 'all'
  );
  const [dsPolarityFilter, setDsPolarityFilter] = useState<DesignSystemPolarityFilter>(
    () => initialHomeQuery?.polarity ?? 'all'
  );
  const [resSearch, setResSearch] = useState(() =>
    section === 'resources' && initialHomeQuery?.q ? initialHomeQuery.q : ''
  );
  const [resCategory, setResCategory] = useState<string>(() =>
    section === 'resources' && initialHomeQuery?.category ? initialHomeQuery.category : 'all'
  );
  const prevHomeQuerySyncRevRef = useRef(homeQuerySyncRev);
  useEffect(() => {
    if (prevHomeQuerySyncRevRef.current === homeQuerySyncRev) return;
    prevHomeQuerySyncRevRef.current = homeQuerySyncRev;
    setStatusFilter(initialHomeQuery?.status ?? 'all');
    setFolderFilter(initialHomeQuery?.folder ?? 'all');
    setTagFilter(initialHomeQuery?.tag ?? 'all');
    setDsSearch(section === 'design-systems' && initialHomeQuery?.q ? initialHomeQuery.q : '');
    setDsCategory(
      section === 'design-systems' && initialHomeQuery?.category
        ? initialHomeQuery.category
        : 'all'
    );
    setDsSourceFilter(initialHomeQuery?.source ?? 'all');
    setDsPolarityFilter(initialHomeQuery?.polarity ?? 'all');
    setResSearch(section === 'resources' && initialHomeQuery?.q ? initialHomeQuery.q : '');
    setResCategory(
      section === 'resources' && initialHomeQuery?.category
        ? initialHomeQuery.category
        : 'all'
    );
  }, [homeQuerySyncRev, initialHomeQuery, section]);

  useEffect(() => {
    onHomeFiltersChange?.({
      statusFilter,
      folderFilter,
      tagFilter,
      dsSearch,
      dsCategory,
      dsPolarityFilter,
      dsSourceFilter,
      resSearch,
      resCategory,
    });
  }, [
    onHomeFiltersChange,
    statusFilter,
    folderFilter,
    tagFilter,
    dsSearch,
    dsCategory,
    dsPolarityFilter,
    dsSourceFilter,
    resSearch,
    resCategory,
  ]);
  const heroFileRef = useRef<HTMLInputElement>(null);
  const importArchiveFileRef = useRef<HTMLInputElement>(null);
  const mainScrollRef = useRef<HTMLElement>(null);
  const projectsRef = useRef<ProjectRecord[]>(projects);
  projectsRef.current = projects;
  const prevSectionRef = useRef<HomeSection>(section);
  const prevProjectQuerySortRef = useRef({ search: projectSearch, sort: projectSort });

  useIsomorphicLayoutEffect(() => {
    if (prevSectionRef.current !== section) {
      prevSectionRef.current = section;
      if (mainScrollRef.current) {
        mainScrollRef.current.scrollTop = 0;
      }
      resetBrowserThumbnailScrollState(0);
    }
  }, [section]);

  useIsomorphicLayoutEffect(() => {
    const prev = prevProjectQuerySortRef.current;
    if (prev.search !== projectSearch || prev.sort !== projectSort) {
      prevProjectQuerySortRef.current = { search: projectSearch, sort: projectSort };
      const currentTop = mainScrollRef.current?.scrollTop ?? 0;
      resetBrowserThumbnailScrollState(currentTop);
    }
  }, [projectSearch, projectSort]);

  const hasProjects = projects.length > 0;

  useEffect(() => {
    if (!hasProjects) return;
    const refreshNow = () => {
      setNowMs(Date.now());
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      refreshNow();
    };
    const timer = setInterval(refreshNow, 60_000);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', refreshNow);
      window.addEventListener('pageshow', refreshNow);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      clearInterval(timer);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', refreshNow);
        window.removeEventListener('pageshow', refreshNow);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [hasProjects]);

  useEffect(() => {
    if (!canWriteProject) {
      setRenamingId(null);
      setHeroAttachments([]);
      setHeroContextRefs([]);
      setHeroAtOpen(false);
      setHeroAtSearch('');
      setHeroImageError(null);
    }
  }, [canWriteProject]);

  const closeHeroAtPopover = useCallback(() => {
    heroInlineAtTriggeredRef.current = false;
    heroInlineAtRangeRef.current = null;
    setHeroAtOpen(false);
    setHeroAtSearch('');
    setHeroAtActiveIndex(0);
  }, []);

  useEffect(() => {
    if (!heroAtOpen || heroInlineAtTriggeredRef.current) return;
    if (typeof requestAnimationFrame !== 'function') {
      heroAtSearchInputRef.current?.focus();
      return;
    }
    const rafId = requestAnimationFrame(() => {
      heroAtSearchInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(rafId);
  }, [heroAtOpen]);

  useEffect(() => {
    if (!heroAtOpen || typeof document === 'undefined') return;
    const handlePointerDown = (ev: MouseEvent | PointerEvent) => {
      const target = ev.target instanceof Node ? ev.target : null;
      if (!target) return;
      const insidePopover = Boolean(heroAtPopoverRef.current?.contains(target));
      const insideTrigger = Boolean(heroAtTriggerRef.current?.contains(target));
      const insideInlineTextarea = Boolean(
        heroInlineAtTriggeredRef.current && heroTextareaRef.current?.contains(target)
      );
      if (!insidePopover && !insideTrigger && !insideInlineTextarea) {
        closeHeroAtPopover();
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        closeHeroAtPopover();
        heroTextareaRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [heroAtOpen, closeHeroAtPopover]);

  useEffect(() => {
    if (!canDeleteProject) {
      setConfirmDeleteId(null);
    }
  }, [canDeleteProject]);

  useEffect(() => {
    if (!canWriteProject || section !== 'home' || prompt.length > 0) return;
    if (heroTextareaRef.current) {
      heroTextareaRef.current.placeholder =
        activePlaceholders[placeholderIdxRef.current % activePlaceholders.length];
    }
    const timer = setInterval(() => {
      placeholderIdxRef.current = (placeholderIdxRef.current + 1) % activePlaceholders.length;
      if (heroTextareaRef.current) {
        heroTextareaRef.current.placeholder = activePlaceholders[placeholderIdxRef.current];
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [canWriteProject, section, prompt.length > 0, activePlaceholders]);

  // Keep unedited pre-filled starter prompt in sync when user toggles UI language
  useEffect(() => {
    setPrompt((prev) => {
      if (!prev) return prev;
      const matched = QUICK_STARTERS.find((s) => s.prompt === prev || s.enPrompt === prev);
      if (!matched) return prev;
      return isEn ? matched.enPrompt : matched.prompt;
    });
  }, [isEn]);

  const designSystems = useMemo(() => catalog?.designSystems || [], [catalog?.designSystems]);
  const dsCompactLabelBySlug = useMemo(() => {
    const map = new Map<string, string>();
    for (let i = 0; i < designSystems.length; i += 1) {
      const ds = designSystems[i];
      const label = formatDesignSystemCompactLabel(ds.slug, [ds], locale);
      map.set(ds.slug, label);
      map.set(ds.slug.toLowerCase(), label);
    }
    return map;
  }, [designSystems, locale]);
  const selectedDsItem = useMemo(
    () => findDesignSystemBySlug(selectedDs, designSystems) || null,
    [selectedDs, designSystems]
  );
  const customDesignSystemCount = useMemo(
    () => designSystems.filter((d) => d.isCustom).length,
    [designSystems]
  );
  const dsFacets = useMemo(
    () => computeDesignSystemCategoryFacets(designSystems, locale),
    [designSystems, locale]
  );
  const inferredSubscriptionFeedCount = useMemo(() => {
    const feedKeys = new Set<string>();
    let hasAnonymousSubscriptionItem = false;
    for (const ds of designSystems) {
      if (ds.source?.type !== 'subscription') continue;
      const key =
        ds.source.subscriptionId?.trim() ||
        ds.source.subscriptionName?.trim() ||
        ds.source.url?.trim();
      if (key) {
        feedKeys.add(key);
      } else {
        hasAnonymousSubscriptionItem = true;
      }
    }
    return feedKeys.size + (feedKeys.size === 0 && hasAnonymousSubscriptionItem ? 1 : 0);
  }, [designSystems]);
  const resolvedSubscriptions = subscriptions ?? [];
  const resolvedSubscriptionsHydrated =
    subscriptionsHydrated ?? subscriptions !== undefined;
  const effectiveSubscriptionCount =
    resolvedSubscriptions.length > 0
      ? resolvedSubscriptions.length
      : !resolvedSubscriptionsHydrated
        ? inferredSubscriptionFeedCount
        : 0;
  const heroSelectGroups = useMemo(
    () => groupDesignSystemsForSelect(designSystems, locale),
    [designSystems, locale]
  );
  useEffect(() => {
    if (!catalog || !projectsHydrated) return;
    if (dsCategory === '__custom__' && customDesignSystemCount === 0) {
      setDsCategory('all');
    } else if (
      dsCategory !== 'all' &&
      dsCategory !== '__custom__' &&
      !dsFacets.categories.some((c) => c.id === dsCategory)
    ) {
      setDsCategory('all');
    }
  }, [catalog, projectsHydrated, dsCategory, customDesignSystemCount, dsFacets.categories]);
  useEffect(() => {
    if (!catalog || !projectsHydrated) return;
    if (dsSourceFilter !== 'all' && dsFacets.sourceCounts[dsSourceFilter] === 0) {
      setDsSourceFilter('all');
    }
  }, [catalog, projectsHydrated, dsSourceFilter, dsFacets.sourceCounts]);
  const filteredDesignSystems = useMemo(
    () =>
      designSystems.filter(
        (ds) =>
          matchesDesignSystemFilters(ds, {
            category: dsCategory,
            source: dsSourceFilter,
            polarity: dsPolarityFilter,
          }) && matchesDesignSystemCatalogSearch(ds, dsSearch)
      ),
    [designSystems, dsCategory, dsSourceFilter, dsPolarityFilter, dsSearch]
  );

  const recentRailProjects = useMemo(
    () => sortProjects(projects, 'updated-desc', locale),
    [projects, locale]
  );

  const homeSortedProjects = useMemo(
    () => sortProjects(projects, projectSort, locale),
    [projects, projectSort, locale]
  );

  const projectFacets = useMemo(() => {
    const statusCounts: Record<ProjectLifecycleStatus, number> = {
      draft: 0,
      in_review: 0,
      approved: 0,
      archived: 0,
    };
    const folderCounts = new Map<string, number>();
    const tagCounts = new Map<string, number>();
    for (const p of projects) {
      const st = normalizeProjectLifecycleStatus(p.lifecycleStatus);
      statusCounts[st] += 1;
      if (p.folder) {
        folderCounts.set(p.folder, (folderCounts.get(p.folder) || 0) + 1);
      }
      if (Array.isArray(p.tags)) {
        for (const tg of p.tags) {
          tagCounts.set(tg, (tagCounts.get(tg) || 0) + 1);
        }
      }
    }
    return {
      statusCounts,
      folders: Array.from(folderCounts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
      tags: Array.from(tagCounts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    };
  }, [projects]);

  useEffect(() => {
    if (!projectsHydrated) return;
    if (folderFilter !== 'all' && !projectFacets.folders.some(([f]) => f === folderFilter)) {
      setFolderFilter('all');
    }
  }, [projectsHydrated, folderFilter, projectFacets.folders]);

  useEffect(() => {
    if (!projectsHydrated) return;
    if (tagFilter !== 'all' && !projectFacets.tags.some(([tg]) => tg === tagFilter)) {
      setTagFilter('all');
    }
  }, [projectsHydrated, tagFilter, projectFacets.tags]);

  const effectiveTrashedCount =
    typeof trashedCount === 'number' ? trashedCount : trashedProjects.length;

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    const matched = projects.filter((p) => {
      if (statusFilter !== 'all' && normalizeProjectLifecycleStatus(p.lifecycleStatus) !== statusFilter) {
        return false;
      }
      if (folderFilter !== 'all' && p.folder !== folderFilter) {
        return false;
      }
      if (tagFilter !== 'all' && !(Array.isArray(p.tags) && p.tags.includes(tagFilter))) {
        return false;
      }
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.productGraph.brief || '').toLowerCase().includes(q) ||
        Boolean(p.folder && p.folder.toLowerCase().includes(q)) ||
        Boolean(p.tags && p.tags.some((tg) => tg.toLowerCase().includes(q))) ||
        matchesProjectDesignSystemSearch(p.productGraph.designSystemSlug, q, designSystems)
      );
    });
    return sortProjects(matched, projectSort, locale);
  }, [projects, projectSearch, statusFilter, folderFilter, tagFilter, designSystems, projectSort, locale]);

  const addHeroImages = (files: FileList | File[]) => {
    setHeroImageError(null);
    const list = Array.from(files);
    if (list.length === 0) return;
    const validImages = list.filter((f) => f.type.startsWith('image/'));
    if (validImages.length === 0) {
      setHeroImageError('仅支持上传图片格式（PNG / JPG / WebP）');
      return;
    }
    validImages.slice(0, 3).forEach((file) => {
      void compressImageFileToDataUrl(file)
        .then((res) => {
          setHeroAttachments((prev) =>
            prev.length >= 3
              ? prev
              : [
                  ...prev,
                  {
                    id: `himg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    name: file.name || 'reference.png',
                    dataUrl: res.dataUrl,
                    size: res.size,
                  },
                ]
          );
        })
        .catch((err) => {
          setHeroImageError(err instanceof Error ? err.message : '图片处理失败');
        });
    });
  };

  const detectHeroInlineAtToken = useCallback(
    (value: string, selectionStart: number | null | undefined) => {
      const caret =
        typeof selectionStart === 'number' &&
        selectionStart >= 0 &&
        selectionStart <= value.length
          ? selectionStart
          : value.length;
      const afterChar = value[caret];
      if (afterChar && !/[\s，。！？、；：）),.;!?]/.test(afterChar)) {
        return null;
      }
      const beforeCaret = value.slice(0, caret);
      const m = beforeCaret.match(/(?:^|[\s，。！？、；：（(])@([^\s@]{0,36})$/);
      if (!m) return null;
      const query = m[1] || '';
      return { query, start: caret - 1 - query.length, end: caret };
    },
    []
  );

  const addHeroContextRef = useCallback(
    (ref: Omit<ContextChipRef, 'id'>) => {
      setHeroContextRefs((prev) => {
        if (prev.some((c) => c.kind === ref.kind && c.value === ref.value)) return prev;
        return [
          ...prev,
          { ...ref, id: `hctx-${Date.now()}-${Math.random().toString(36).slice(2, 5)}` },
        ];
      });
      if (ref.kind === 'brand-kit' && !effectiveDsLocked) {
        const matchedKit = brandKits.find(
          (k) => !k.deprecated && (k.id === ref.value || k.slug === ref.value)
        );
        if (matchedKit?.designSystemSlug) {
          setSelectedDs(matchedKit.designSystemSlug, { lockSelection: false });
        }
      } else if (ref.kind === 'design-system' && !effectiveDsLocked) {
        setSelectedDs(ref.value, { lockSelection: false });
      }
      let restoreCaret: number | null = null;
      if (heroInlineAtTriggeredRef.current) {
        const trackedRange = heroInlineAtRangeRef.current;
        setPrompt((prev) => {
          if (
            trackedRange &&
            trackedRange.start >= 0 &&
            trackedRange.end >= trackedRange.start &&
            trackedRange.end <= prev.length &&
            prev[trackedRange.start] === '@'
          ) {
            let before = prev.slice(0, trackedRange.start);
            let after = prev.slice(trackedRange.end);
            if ((before === '' || /\s$/.test(before)) && /^\s/.test(after)) {
              after = after.replace(/^\s+/, '');
            } else if (/\s$/.test(before) && /^[，。！？、；：,.;!?]/.test(after)) {
              before = before.replace(/\s+$/, '');
            }
            const combined = `${before}${after}`;
            if (!after) {
              const cleanedEnd = combined.replace(/\s+$/, (m) => (m.length > 0 ? ' ' : ''));
              restoreCaret = cleanedEnd.length;
              return cleanedEnd;
            }
            restoreCaret = before.length;
            return combined;
          }
          const fallback = prev
            .replace(/@([^\s@]{0,36})$/, '')
            .replace(/\s+$/, (m) => (m.length > 0 ? ' ' : ''));
          restoreCaret = fallback.length;
          return fallback;
        });
      }
      heroInlineAtTriggeredRef.current = false;
      heroInlineAtRangeRef.current = null;
      setHeroAtSearch('');
      setHeroAtOpen(false);
      setHeroAtActiveIndex(0);
      const ta = heroTextareaRef.current;
      if (ta) {
        ta.focus();
        if (restoreCaret !== null && typeof requestAnimationFrame === 'function') {
          const targetPos = restoreCaret;
          requestAnimationFrame(() => {
            try {
              ta.setSelectionRange(targetPos, targetPos);
            } catch {
              // ignore
            }
          });
        }
      }
    },
    [brandKits, effectiveDsLocked, setSelectedDs]
  );

  const heroAtPopoverModel = useMemo(() => {
    if (!heroAtOpen) {
      return {
        matchedKits: [] as typeof brandKits,
        matchedResources: [] as typeof workspaceResources,
        matchedDsList: [] as typeof designSystems,
        flatOptions: [] as Array<{ key: string; ref: Omit<ContextChipRef, 'id'> }>,
      };
    }
    const q = heroAtSearch.trim().toLowerCase();
    const matchesQ = (haystack: string) => !q || haystack.toLowerCase().includes(q);
    const matchedKits = brandKits
      .filter(
        (kit) =>
          !kit.deprecated &&
          matchesQ(
            `${kit.name} ${kit.slug} ${kit.description || ''} ${kit.designSystemSlug || ''} brand kit 品牌套装`
          )
      )
      .slice(0, 6);
    const matchedResources = workspaceResources
      .filter(
        (res) =>
          !res.deprecated &&
          !res.projectId &&
          matchesQ(
            `${res.name} ${res.slug} ${res.uri} ${res.kind} ${getResourceKindLabel(res.kind, locale)} ${summarizeResourceTechSpecs(res, locale)}`
          )
      )
      .slice(0, q ? 16 : 10);
    const matchedDsList = q
      ? designSystems
          .filter((ds) => !ds.deprecated && matchesDesignSystemCatalogSearch(ds, q))
          .slice(0, 4)
      : [];

    const flatOptions: Array<{ key: string; ref: Omit<ContextChipRef, 'id'> }> = [];
    for (const kit of matchedKits) {
      flatOptions.push({
        key: `kit:${kit.id}`,
        ref: { kind: 'brand-kit', label: kit.name, value: kit.id },
      });
    }
    for (const res of matchedResources) {
      flatOptions.push({
        key: `res:${res.id}`,
        ref: {
          kind: 'resource',
          label: res.name,
          value: res.uri,
          resourceKind: res.kind,
        },
      });
    }
    for (const ds of matchedDsList) {
      flatOptions.push({
        key: `ds:${ds.slug}`,
        ref: {
          kind: 'design-system',
          label: formatDesignSystemDocLabel(ds.slug, [ds], 'DESIGN.md', '/', locale),
          value: ds.slug,
        },
      });
    }
    return {
      matchedKits,
      matchedResources,
      matchedDsList,
      flatOptions,
    };
  }, [heroAtOpen, heroAtSearch, brandKits, workspaceResources, designSystems, locale]);

  const safeHeroAtActiveIndex =
    heroAtPopoverModel.flatOptions.length === 0
      ? -1
      : Math.min(heroAtActiveIndex, heroAtPopoverModel.flatOptions.length - 1);

  useEffect(() => {
    if (!heroAtOpen || safeHeroAtActiveIndex < 0 || !heroAtPopoverRef.current) return;
    const activeEl = heroAtPopoverRef.current.querySelector<HTMLElement>(
      `[data-at-option-index="${safeHeroAtActiveIndex}"]`
    );
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [heroAtOpen, safeHeroAtActiveIndex]);

  const handleHeroAtPopoverKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>,
    source: 'textarea' | 'search'
  ): boolean => {
    if (!heroAtOpen) return false;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return true;
    const total = heroAtPopoverModel.flatOptions.length;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeHeroAtPopover();
      heroTextareaRef.current?.focus();
      return true;
    }
    if (e.key === 'ArrowDown' && total > 0) {
      e.preventDefault();
      setHeroAtActiveIndex((prev) => ((Math.min(prev, total - 1) + 1) % total));
      return true;
    }
    if (e.key === 'ArrowUp' && total > 0) {
      e.preventDefault();
      setHeroAtActiveIndex((prev) => ((Math.min(prev, total - 1) - 1 + total) % total));
      return true;
    }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
      if (total > 0) {
        e.preventDefault();
        const chosen =
          heroAtPopoverModel.flatOptions[
            safeHeroAtActiveIndex >= 0 ? safeHeroAtActiveIndex : 0
          ];
        if (chosen) {
          addHeroContextRef(chosen.ref);
        }
        return true;
      }
      if (source === 'search') {
        e.preventDefault();
        return true;
      }
      if (e.key === 'Enter') {
        closeHeroAtPopover();
      }
    }
    return false;
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!canWriteProject) return;
    const trimmed = prompt.trim();
    if ((!trimmed && heroAttachments.length === 0 && heroContextRefs.length === 0) || creating) return;
    const finalPrompt =
      trimmed ||
      (heroAttachments.length > 0
        ? isEn
          ? 'Reference my uploaded screenshot(s) and draft a matching layout, color palette, and visual hierarchy'
          : '请参考我上传的截图，按相近版式、色彩与视觉层次起稿'
        : isEn
          ? 'Draft a clean product experience grounded in the referenced workspace resources'
          : '请基于我引用的品牌套装与空间设计资源规划并起稿');
    await onCreateFromHero({
      prompt: finalPrompt,
      stage: startStage,
      designSystemSlug: selectedDs,
      designSystemLocked: effectiveDsLocked,
      referenceImages: heroAttachments.length > 0 ? heroAttachments : undefined,
      contextRefs: heroContextRefs.length > 0 ? [...heroContextRefs] : undefined,
    });
    setPrompt('');
    setHeroAttachments([]);
    setHeroContextRefs([]);
    setHeroAtOpen(false);
    setHeroAtSearch('');
    setHeroImageError(null);
  };

  const stageLabel = getStageLabel;

  const handleStartRename = useCallback((projectId: string) => {
    setEditingMetaId(null);
    setConfirmDeleteId(null);
    setRenamingId(projectId);
  }, []);
  const handleCancelRename = useCallback(() => {
    setRenamingId(null);
  }, []);
  const handleCommitRename = useCallback(
    (projectId: string, nextName: string) => {
      const existing = projectsRef.current.find((p) => p.id === projectId);
      const normalized = normalizeProjectRename(existing?.name, nextName);
      if (normalized !== null) {
        void onRenameProject(projectId, normalized);
      }
      setRenamingId(null);
    },
    [onRenameProject]
  );
  const handleStartEditMeta = useCallback((projectId: string) => {
    setRenamingId(null);
    setConfirmDeleteId(null);
    setEditingMetaId(projectId);
  }, []);
  const handleCancelEditMeta = useCallback(() => {
    setEditingMetaId(null);
  }, []);
  const handleCommitEditMeta = useCallback(
    (projectId: string, input: ProjectLifecycleDraftInput) => {
      setEditingMetaId(null);
      if (onUpdateProjectLifecycle) {
        void onUpdateProjectLifecycle(projectId, input);
      }
    },
    [onUpdateProjectLifecycle]
  );
  const handleTriggerImportArchive = useCallback(() => {
    if (!canWriteProject || !onImportProjectArchive || importingProject) return;
    importArchiveFileRef.current?.click();
  }, [canWriteProject, onImportProjectArchive, importingProject]);
  const handleImportArchiveFileSelected = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !onImportProjectArchive) return;
      try {
        const text = await file.text();
        await onImportProjectArchive(text, file.name);
      } catch {
        // Parent handler displays localized toast on invalid JSON
      }
    },
    [onImportProjectArchive]
  );
  const handleRequestDelete = useCallback((projectId: string) => {
    setRenamingId(null);
    setEditingMetaId(null);
    setConfirmDeleteId(projectId);
  }, []);
  const handleCancelDelete = useCallback(() => {
    setConfirmDeleteId(null);
  }, []);
  const handleConfirmDelete = useCallback(
    (projectId: string) => {
      setConfirmDeleteId(null);
      void onDeleteProject(projectId);
    },
    [onDeleteProject]
  );
  const handleUseDesignSystem = useCallback(
    (slug: string) => {
      setSelectedDs(slug);
      onChangeSection('home');
    },
    [setSelectedDs, onChangeSection]
  );

  const renderProjectCard = (proj: ProjectRecord, detailed = false) => {
    const dsSlug = (proj.productGraph.designSystemSlug || '').trim();
    const dsLabel = dsSlug
      ? (dsCompactLabelBySlug.get(dsSlug) ??
          dsCompactLabelBySlug.get(dsSlug.toLowerCase()) ??
          formatDesignSystemCompactLabel(dsSlug, undefined, locale))
      : '';
    const tokensPending =
      Boolean(dsSlug) && !Object.prototype.hasOwnProperty.call(tokensBySlug, dsSlug);
    return (
      <ProjectGridCard
        key={proj.id}
        proj={proj}
        detailed={detailed}
        dsLabel={dsLabel}
        nowMs={nowMs}
        tokensCss={dsSlug ? tokensBySlug[dsSlug] : undefined}
        brandFontCss={brandFontCss}
        brandAssets={brandAssets}
        resourceInlineMap={resourceInlineMap}
        tokensPending={tokensPending}
        isRenaming={canWriteProject && renamingId === proj.id}
        isDeleting={canDeleteProject && confirmDeleteId === proj.id}
        isEditingMeta={canWriteProject && editingMetaId === proj.id}
        canWriteProject={canWriteProject}
        canDeleteProject={canDeleteProject}
        onOpenProject={onOpenProject}
        onStartRename={handleStartRename}
        onCancelRename={handleCancelRename}
        onCommitRename={handleCommitRename}
        onStartEditMeta={handleStartEditMeta}
        onCancelEditMeta={handleCancelEditMeta}
        onCommitEditMeta={onUpdateProjectLifecycle ? handleCommitEditMeta : undefined}
        onDuplicateProject={onDuplicateProject}
        onRequestDelete={handleRequestDelete}
        onCancelDelete={handleCancelDelete}
        onConfirmDelete={handleConfirmDelete}
      />
    );
  };

  return localizeNode(
    <div className="od-viewport-body relative flex h-[calc(100vh-42px)] w-full overflow-hidden bg-[#fcfbf9]">
      {/* Mobile / Narrow-Viewport Backdrop when Rail Drawer is Open */}
      {railOpen && onCloseRail && (
        <div
          onClick={onCloseRail}
          className="od-safe-rail-backdrop fixed inset-0 top-[42px] z-30 bg-black/25 md:hidden"
        />
      )}

      {/* Quiet Collapsible Left Studio Rail (224px docked on md+, overlay drawer on mobile) */}
      <aside
        aria-hidden={!railOpen || undefined}
        className={`flex shrink-0 flex-col gap-3 overflow-hidden border-r border-black/[0.07] bg-[#f4f3ef] transition-all duration-200 ${
          railOpen
            ? 'od-safe-rail-drawer fixed inset-y-0 top-[42px] left-0 z-40 w-[224px] px-2.5 py-3 shadow-xl md:static md:inset-auto md:z-auto md:shadow-none'
            : 'pointer-events-none invisible w-0 border-r-0 px-0 py-3'
        }`}
      >
        <div className="flex min-h-0 min-w-[202px] flex-1 flex-col gap-5">
          <div className="flex shrink-0 items-center gap-2 px-2">
            <HiDesignMark size={18} />
            <span className="text-[13px] font-semibold tracking-[-0.01em] text-[#181715]">
              HiDesign
            </span>
          </div>

          <nav className="shrink-0 space-y-0.5">
            {(
              [
                { id: 'home', label: '开始', icon: <Home className="h-3.5 w-3.5 shrink-0" /> },
                { id: 'projects', label: '项目', count: projects.length, icon: <FolderKanban className="h-3.5 w-3.5 shrink-0" /> },
                {
                  id: 'design-systems',
                  label: '设计规范',
                  count: designSystems.length || 35,
                  icon: <SwatchBook className="h-3.5 w-3.5 shrink-0" />,
                },
                {
                  id: 'resources',
                  label: '资源库',
                  ...(workspaceResources.filter((r) => !r.projectId && !r.deprecated).length > 0
                    ? {
                        count: workspaceResources.filter((r) => !r.projectId && !r.deprecated)
                          .length,
                      }
                    : {}),
                  icon: <Package className="h-3.5 w-3.5 shrink-0" />,
                },
                {
                  id: 'trash',
                  label: '回收站',
                  ...(effectiveTrashedCount > 0 ? { count: effectiveTrashedCount } : {}),
                  icon: <Trash2 className="h-3.5 w-3.5 shrink-0" />,
                },
              ] as Array<{ id: HomeSection; label: string; count?: number; icon: React.ReactNode }>
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                data-home-nav-section={item.id}
                onClick={() => {
                  onChangeSection(item.id);
                  if (typeof window !== 'undefined' && window.innerWidth < 768) {
                    onCloseRail?.();
                  }
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-[6px] px-2.5 py-1.5 text-[12.5px] transition ${
                  section === item.id
                    ? 'bg-black/[0.06] font-medium text-[#141413]'
                    : 'text-[#666560] hover:bg-black/[0.03] hover:text-[#141413]'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                </span>
                {typeof item.count === 'number' && (
                  <span className="font-mono text-[10.5px] text-[#8e8d87]">{item.count}</span>
                )}
              </button>
            ))}
          </nav>

          <div className="flex min-h-0 flex-1 flex-col">
            <div className="mb-1.5 shrink-0 px-2.5 text-[11px] font-medium text-[#8e8d87]">最近修改</div>
            <div className="thin-scroll -mx-1 -my-1 min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1">
              {recentRailProjects.length === 0 ? (
                <div className="px-2.5 py-1.5 text-[12px] text-[#9b9a94]">暂无项目</div>
              ) : (
                recentRailProjects.map((p) => (
                  <SidebarRecentProjectItem
                    key={p.id}
                    projectId={p.id}
                    name={p.name}
                    activeStage={p.activeStage}
                    updatedAt={p.updatedAt}
                    nowMs={nowMs}
                    onOpenProject={onOpenProject}
                  />
                ))
              )}
            </div>
          </div>
        </div>

        <div className="min-w-[202px] shrink-0 border-t border-black/[0.07] pt-2.5">
          <button
            onClick={onOpenModelSettings}
            title={
              isLiveModel
                ? `当前模型：${t(modelTooltip || modelLabel)}`
                : '尚未配置模型或本地 CLI，点击配置'
            }
            className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-left text-[12px] text-[#68665f] transition hover:bg-black/[0.04] hover:text-[#181715]"
          >
            <span className="flex min-w-0 items-center gap-2">
              <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">
                {isLiveModel ? <RawText>{t(modelLabel)}</RawText> : '模型配置'}
              </span>
            </span>
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${isLiveModel ? 'bg-[#15803d]' : 'bg-[#c5c4be]'}`}
            />
          </button>
        </div>
      </aside>

      {/* Main Content Surface */}
      <main
        ref={mainScrollRef}
        data-hidesign-scroll-root="true"
        className="od-safe-pb-3 thin-scroll min-w-0 flex-1 overflow-y-auto bg-[#fcfbf9]"
      >
        {/* Hidden `.hidesign.json` single-project archive file picker */}
        <input
          ref={importArchiveFileRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => void handleImportArchiveFileSelected(e)}
        />

        {/* Compact Section Switcher (visible below md, or whenever left rail is collapsed such as 768px-899px iPad Portrait) */}
        <div
          data-home-section-switcher="true"
          className={`flex flex-wrap items-center gap-1 border-b border-black/[0.07] bg-[#f4f3ef] px-4 py-2 ${
            railOpen ? 'md:hidden' : ''
          }`}
        >
          {(
            [
              { id: 'home', label: '开始' },
              { id: 'projects', label: `项目 (${projects.length})` },
              { id: 'design-systems', label: `设计规范 (${designSystems.length || 35})` },
              {
                id: 'resources',
                label:
                  workspaceResources.filter((r) => !r.projectId && !r.deprecated).length > 0
                    ? `资源库 (${workspaceResources.filter((r) => !r.projectId && !r.deprecated).length})`
                    : '资源库',
              },
              {
                id: 'trash',
                label: effectiveTrashedCount > 0 ? `回收站 (${effectiveTrashedCount})` : '回收站',
              },
            ] as Array<{ id: HomeSection; label: string }>
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              data-home-nav-section={item.id}
              onClick={() => onChangeSection(item.id)}
              className={`rounded-[6px] px-2.5 py-1 text-[12px] whitespace-nowrap transition ${
                section === item.id
                  ? 'bg-[#181715] font-medium text-white'
                  : 'text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {section === 'home' && (
          <div className="mx-auto flex max-w-[960px] flex-col px-4 pt-8 pb-16 sm:px-8 sm:pt-12 sm:pb-24">
            <div className="w-full">
              <div className="mb-4 flex items-center justify-between gap-2">
                <h1 className="studio-title text-[21px] sm:text-[24px]">新建项目</h1>
                {canWriteProject && onImportProjectArchive && (
                  <button
                    type="button"
                    data-hidesign-import-archive="home"
                    disabled={importingProject}
                    onClick={handleTriggerImportArchive}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6] disabled:opacity-45"
                    title="导入离线备份的 .hidesign.json 项目归档文件"
                  >
                    <Upload className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
                    <span>{importingProject ? '导入中...' : '导入项目'}</span>
                  </button>
                )}
              </div>

              <div ref={heroComposerWrapRef} className="relative w-full">
              <form
                onSubmit={handleSubmit}
                className="w-full rounded-[8px] border border-black/[0.12] bg-white p-3.5 shadow-[0_1px_2px_rgba(24,23,21,0.04)] transition focus-within:border-black/[0.32] focus-within:shadow-[0_6px_20px_-8px_rgba(24,23,21,0.10)]"
              >
                {heroImageError && (
                  <div className="mb-2 flex items-center justify-between rounded-[6px] border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] text-red-700">
                    <span>{t(heroImageError)}</span>
                    <button
                      type="button"
                      onClick={() => setHeroImageError(null)}
                      className="text-red-500 hover:text-red-800"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )}

                {(heroAttachments.length > 0 || heroContextRefs.length > 0) && (
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    {heroAttachments.map((img) => (
                      <div
                        key={img.id}
                        className="inline-flex items-center gap-1.5 rounded-[7px] border border-black/[0.08] bg-[#f8f8f7] p-[3px] pr-2 text-[11px]"
                      >
                        <img
                          src={img.dataUrl}
                          alt={img.name}
                          data-i18n-raw="true"
                          className="h-6 w-6 rounded-[3px] object-cover"
                        />
                        <span className="max-w-[110px] truncate text-[#141413]">
                          <RawText>{img.name}</RawText>
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setHeroAttachments((prev) => prev.filter((a) => a.id !== img.id))
                          }
                          className="text-[#8e8d87] hover:text-[#141413]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                    {heroContextRefs.map((ref) => (
                      <span
                        key={ref.id}
                        data-hero-context-chip={`${ref.kind}:${ref.value}`}
                        className="inline-flex items-center gap-1 rounded-[5px] bg-[#f1f1ef] px-1.5 py-0.5 font-mono text-[10.5px] text-[#141413]"
                      >
                        @
                        {ref.kind === 'design-system' ? (
                          <RawText>
                            {formatDesignSystemDocLabel(
                              ref.value,
                              designSystems,
                              'DESIGN.md',
                              '/',
                              locale
                            )}
                          </RawText>
                        ) : ref.kind === 'brand-kit' || ref.kind === 'resource' ? (
                          <RawText>{ref.label}</RawText>
                        ) : (
                          <RawText>{t(ref.label)}</RawText>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setHeroContextRefs((prev) => prev.filter((c) => c.id !== ref.id))
                          }
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                  {!canWriteProject && (
                    <div className="mb-2 rounded-[7px] border border-amber-200/80 bg-amber-50/75 px-3 py-1.5 text-[11.5px] text-amber-950">
                      当前空间角色为只读（查看者），可浏览、导出项目并发表批注，暂无法新建项目。
                    </div>
                  )}

                  <textarea
                    ref={heroTextareaRef}
                    rows={3}
                    disabled={!canWriteProject}
                    value={prompt}
                  onChange={(e) => {
                    const val = e.target.value;
                    const token = detectHeroInlineAtToken(val, e.target.selectionStart);
                    setPrompt(val);
                    if (token) {
                      heroInlineAtTriggeredRef.current = true;
                      heroInlineAtRangeRef.current = { start: token.start, end: token.end };
                      setHeroAtSearch(token.query);
                      setHeroAtActiveIndex(0);
                      setHeroAtOpen(true);
                    } else if (heroInlineAtTriggeredRef.current) {
                      closeHeroAtPopover();
                    }
                  }}
                  onClick={(e) => {
                    if (!heroInlineAtTriggeredRef.current) return;
                    const ta = e.currentTarget;
                    const token = detectHeroInlineAtToken(ta.value, ta.selectionStart);
                    if (token) {
                      heroInlineAtRangeRef.current = { start: token.start, end: token.end };
                      setHeroAtSearch(token.query);
                    } else {
                      closeHeroAtPopover();
                    }
                  }}
                  onKeyUp={(e) => {
                    if (!heroInlineAtTriggeredRef.current) return;
                    if (
                      e.key === 'ArrowLeft' ||
                      e.key === 'ArrowRight' ||
                      e.key === 'Home' ||
                      e.key === 'End'
                    ) {
                      const ta = e.currentTarget;
                      const token = detectHeroInlineAtToken(ta.value, ta.selectionStart);
                      if (token) {
                        heroInlineAtRangeRef.current = { start: token.start, end: token.end };
                        setHeroAtSearch(token.query);
                      } else {
                        closeHeroAtPopover();
                      }
                    }
                  }}
                  onPaste={(e) => {
                    if (!canWriteProject) return;
                    const items = e.clipboardData?.items;
                    if (!items) return;
                    const files: File[] = [];
                    for (let i = 0; i < items.length; i += 1) {
                      if (items[i].type.startsWith('image/')) {
                        const f = items[i].getAsFile();
                        if (f) files.push(f);
                      }
                    }
                    if (files.length > 0) {
                      e.preventDefault();
                      addHeroImages(files);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (handleHeroAtPopoverKeyDown(e, 'textarea')) return;
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSubmit();
                    }
                  }}
                  placeholder={
                    canWriteProject
                      ? activePlaceholders[placeholderIdxRef.current % activePlaceholders.length]
                      : t('只读角色不可新建项目，可在下方打开已有项目浏览或批注')
                  }
                  className="w-full resize-none bg-transparent px-1 py-0.5 text-[14px] leading-relaxed text-[#141413] placeholder:text-[#a2a19b] outline-none disabled:cursor-not-allowed disabled:opacity-60"
                />

                <input
                  ref={heroFileRef}
                  type="file"
                  accept="image/*"
                  multiple
                  disabled={!canWriteProject}
                  className="hidden"
                  onChange={(e) => {
                    if (!canWriteProject) return;
                    if (e.target.files) addHeroImages(e.target.files);
                    e.target.value = '';
                  }}
                />

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-black/[0.06] pt-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!canWriteProject}
                      onClick={() => {
                        if (canWriteProject) heroFileRef.current?.click();
                      }}
                      className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] px-2 text-[12px] text-[#666560] transition hover:bg-black/[0.04] hover:text-[#141413] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-[#666560]"
                      title={
                        canWriteProject
                          ? '上传参考截图（也支持直接粘贴）'
                          : '只读角色不可上传参考图新建项目'
                      }
                    >
                      <ImagePlus className="h-3.5 w-3.5 shrink-0" />
                      <span>参考图</span>
                    </button>

                    <button
                      ref={heroAtTriggerRef}
                      type="button"
                      disabled={!canWriteProject}
                      data-hidesign-hero-at-trigger="true"
                      onClick={() => {
                        if (!canWriteProject) return;
                        heroInlineAtTriggeredRef.current = false;
                        heroInlineAtRangeRef.current = null;
                        setHeroAtActiveIndex(0);
                        setHeroAtOpen((prev) => {
                          if (prev) setHeroAtSearch('');
                          return !prev;
                        });
                      }}
                      className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[6px] px-2 text-[12px] transition disabled:cursor-not-allowed disabled:opacity-45 ${
                        heroAtOpen
                          ? 'bg-[#141413] text-white'
                          : 'text-[#666560] hover:bg-black/[0.04] hover:text-[#141413]'
                      }`}
                      title={
                        canWriteProject
                          ? '引用品牌套装、设计规范或空间资源 (@)'
                          : '只读角色不可引用设计资源'
                      }
                    >
                      <AtSign className="h-3.5 w-3.5 shrink-0" />
                      <span>引用资源</span>
                    </button>

                    <span className="h-3.5 w-px bg-black/[0.08]" />

                    <div className="inline-flex items-center gap-1">
                      <div className="inline-flex h-7 items-center gap-0.5 rounded-[6px] bg-[#f4f4f2] p-[2px] text-[11.5px]">
                        {(
                          [
                            { id: 'idea', label: '1 想法' },
                            { id: 'sketch', label: '2 草图' },
                            { id: 'prototype', label: '3 原型' },
                          ] as const
                        ).map((st) => (
                          <button
                            key={st.id}
                            type="button"
                            disabled={!canWriteProject}
                            onClick={() => {
                              if (canWriteProject) setStartStage(st.id);
                            }}
                            className={`inline-flex h-full items-center whitespace-nowrap rounded-[4px] px-2 transition disabled:cursor-not-allowed disabled:opacity-55 ${
                              startStage === st.id
                                ? 'bg-white font-medium text-[#141413] shadow-[0_1px_2px_rgba(20,20,19,0.06)]'
                                : 'text-[#666560] hover:text-[#141413] disabled:hover:text-[#666560]'
                            }`}
                          >
                            {st.label}
                          </button>
                        ))}
                      </div>
                      <InfoTip
                        label="起始阶段说明"
                        content="选择项目起点：1 想法先梳理定位与功能；2 草图直接绘制线框；3 原型直接生成可交互页面。"
                      />
                    </div>

                    <span className="h-3.5 w-px bg-black/[0.08]" />

                    <div className="inline-flex items-center gap-0.5">
                      <div
                        className={`relative inline-flex h-7 max-w-[175px] items-center gap-1 rounded-[6px] px-2 text-[12px] text-[#575652] transition sm:max-w-[240px] ${
                          canWriteProject
                            ? 'hover:bg-black/[0.04] hover:text-[#141413] focus-within:bg-black/[0.04] focus-within:ring-1 focus-within:ring-black/15'
                            : 'opacity-55'
                        }`}
                        title={`${tx('规范：', 'System: ')}${formatDesignSystemFullName(selectedDs, designSystems, locale)}`}
                      >
                        <span className="truncate">
                          {tx('规范：', 'System: ')}
                          <RawText>{formatDesignSystemFullName(selectedDs, designSystems, locale)}</RawText>
                        </span>
                        <ChevronDown className="h-3 w-3 shrink-0 text-[#8e8d87]" />
                        <select
                          value={selectedDs}
                          disabled={!canWriteProject}
                          onChange={(e) => {
                            if (canWriteProject) setSelectedDs(e.target.value);
                          }}
                          aria-label="选择设计规范"
                          className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
                        >
                          {(designSystems.length === 0 ||
                            !findDesignSystemBySlug(selectedDs, designSystems)) && (
                            <option value={selectedDs} data-i18n-raw="true">
                              {`${tx('规范：', 'System: ')}${formatDesignSystemFullName(selectedDs, designSystems, locale)}`}
                            </option>
                          )}
                          {heroSelectGroups.map((group) => (
                            <optgroup key={group.id} label={group.label}>
                              {group.items.map((ds) => (
                                <option key={ds.slug} value={ds.slug} data-i18n-raw="true">
                                  {`${tx('规范：', 'System: ')}${formatDesignSystemFullName(ds.slug, [ds], locale)}`}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                      </div>
                      {selectedDsItem && (() => {
                        const canEditSelectedDs = Boolean(
                          selectedDsItem.isCustom && canWriteDesignSystem && onEditDesignSystem
                        );
                        const selectedDsDisplayName = formatDesignSystemFullName(
                          selectedDsItem.slug,
                          [selectedDsItem],
                          locale
                        );
                        return (
                          <button
                            type="button"
                            onClick={() =>
                              canEditSelectedDs
                                ? onEditDesignSystem!(selectedDsItem)
                                : onPreviewDesignSystem(selectedDsItem)
                            }
                            title={
                              canEditSelectedDs
                                ? `编辑「${selectedDsDisplayName}」规范`
                                : `预览「${selectedDsDisplayName}」规范`
                            }
                            aria-label={
                              canEditSelectedDs ? '编辑当前设计规范' : '预览当前设计规范'
                            }
                            className="grid h-7 w-7 shrink-0 place-items-center rounded-[6px] text-[#8e8d87] transition hover:bg-black/[0.04] hover:text-[#141413]"
                          >
                            {canEditSelectedDs ? (
                              <Pencil className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </button>
                        );
                      })()}
                    </div>

                    {selectedBrandKitId && (() => {
                      const activeHeroKit = brandKits.find(
                        (k) => k.id === selectedBrandKitId && !k.deprecated
                      );
                      if (!activeHeroKit) return null;
                      return (
                        <>
                          <span className="h-3.5 w-px bg-black/[0.08]" />
                          <span
                            data-hidesign-hero-brand-kit={activeHeroKit.slug}
                            className="inline-flex h-7 max-w-[180px] items-center gap-1 rounded-[6px] bg-[#f4f3ef] px-2 text-[12px] text-[#3d3c37]"
                            title={`${tx('套装：', 'Kit: ')}${activeHeroKit.name}`}
                          >
                            <span className="truncate">
                              {tx('套装：', 'Kit: ')}
                              <RawText>{activeHeroKit.name}</RawText>
                            </span>
                            {onClearSelectedBrandKit && (
                              <button
                                type="button"
                                onClick={onClearSelectedBrandKit}
                                aria-label="清除已选品牌套装"
                                title="清除已选品牌套装"
                                className="ml-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-[3px] text-[#68665f] transition hover:bg-black/[0.06] hover:text-[#141413]"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            )}
                          </span>
                        </>
                      );
                    })()}
                  </div>

                  <button
                    type="submit"
                    disabled={
                      !canWriteProject ||
                      (!prompt.trim() &&
                        heroAttachments.length === 0 &&
                        heroContextRefs.length === 0) ||
                      creating
                    }
                    className="od-send-btn ml-auto grid h-7 w-7 shrink-0 place-items-center rounded-[7px]"
                    title={canWriteProject ? '创建并进入工作区' : '只读角色无权创建项目'}
                  >
                    {creating ? (
                      <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                    ) : (
                      <ArrowUp className="h-3.5 w-3.5 stroke-[2.2]" />
                    )}
                  </button>
                </div>
              </form>

              {canWriteProject && heroAtOpen && (
                <div
                  ref={heroAtPopoverRef}
                  data-hero-at-popover="true"
                  role="listbox"
                  className="thin-scroll absolute top-full left-0 z-40 mt-1.5 max-h-[290px] w-84 max-w-full overflow-y-auto rounded-[11px] border border-black/[0.1] bg-white p-1.5 text-[12px] shadow-[0_12px_32px_rgba(20,20,19,0.12)]"
                >
                  <div className="flex items-center justify-between px-2 py-1 text-[10.5px] font-medium text-[#8e8d87]">
                    <span>引用上下文与设计资源</span>
                  </div>
                  <div className="px-1.5 pb-1.5">
                    <div className="relative">
                      <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[#9b9991]" />
                      <input
                        ref={heroAtSearchInputRef}
                        type="text"
                        data-hero-at-search="true"
                        value={heroAtSearch}
                        onChange={(e) => {
                          setHeroAtSearch(e.target.value);
                          setHeroAtActiveIndex(0);
                        }}
                        onKeyDown={(e) => {
                          handleHeroAtPopoverKeyDown(e, 'search');
                        }}
                        placeholder="搜索品牌套装、字体、Logo、图标包、数据集或设计规范..."
                        className="h-7 w-full rounded-[5px] border border-black/[0.1] bg-[#fafaf9] pr-6 pl-6.5 text-[11.5px] text-[#141413] outline-none placeholder:text-[#9b9991] focus:border-[#141413] focus:bg-white"
                      />
                      {heroAtSearch && (
                        <button
                          type="button"
                          onClick={() => {
                            setHeroAtSearch('');
                            setHeroAtActiveIndex(0);
                          }}
                          aria-label="清空引用搜索"
                          className="absolute top-1/2 right-1.5 grid h-4 w-4 -translate-y-1/2 place-items-center rounded text-[#8e8d87] hover:text-[#141413]"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  {(() => {
                    const { matchedKits, matchedResources, matchedDsList, flatOptions } =
                      heroAtPopoverModel;

                    if (flatOptions.length === 0) {
                      return (
                        <div className="px-2 py-4 text-center text-[11.5px] text-[#8e8d87]">
                          未找到匹配的品牌套装或设计资源
                        </div>
                      );
                    }

                    let optionCursor = 0;
                    const nextIdx = () => optionCursor++;
                    const itemClass = (idx: number) =>
                      `flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-[#141413] ${
                        idx === safeHeroAtActiveIndex
                          ? 'bg-[#f4f3ef] ring-1 ring-inset ring-black/[0.08]'
                          : 'hover:bg-[#f4f4f2]'
                      }`;

                    return (
                      <>
                        {matchedKits.length > 0 && (
                          <div>
                            <div className="px-2 py-0.5 text-[10px] font-medium text-[#8e8d87]">
                              品牌套装
                            </div>
                            {matchedKits.map((kit) => {
                              const idx = nextIdx();
                              return (
                                <button
                                  key={kit.id}
                                  type="button"
                                  role="option"
                                  aria-selected={idx === safeHeroAtActiveIndex}
                                  data-at-option-index={idx}
                                  data-at-active={
                                    idx === safeHeroAtActiveIndex ? 'true' : undefined
                                  }
                                  data-hero-at-brand-kit={kit.id}
                                  onMouseEnter={() => setHeroAtActiveIndex(idx)}
                                  onClick={() =>
                                    addHeroContextRef({
                                      kind: 'brand-kit',
                                      label: kit.name,
                                      value: kit.id,
                                    })
                                  }
                                  className={itemClass(idx)}
                                >
                                  <Layers className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                                  <span className="truncate text-[11.5px] font-medium">
                                    <RawText>{kit.name}</RawText>
                                  </span>
                                  {kit.officialLocked && (
                                    <Lock className="h-2.5 w-2.5 shrink-0 text-[#68665f]" />
                                  )}
                                  <span className="ml-auto shrink-0 whitespace-nowrap rounded bg-[#141413]/[0.07] px-1 py-0.5 text-[9.5px] font-medium text-[#3d3d3a]">
                                    品牌套装
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {matchedResources.length > 0 && (
                          <div
                            className={
                              matchedKits.length > 0 ? 'mt-1 border-t border-black/[0.06] pt-1' : ''
                            }
                          >
                            <div className="px-2 py-0.5 text-[10px] font-medium text-[#8e8d87]">
                              设计资源
                            </div>
                            {matchedResources.map((res) => {
                              const idx = nextIdx();
                              return (
                                <button
                                  key={res.id}
                                  type="button"
                                  role="option"
                                  aria-selected={idx === safeHeroAtActiveIndex}
                                  data-at-option-index={idx}
                                  data-at-active={
                                    idx === safeHeroAtActiveIndex ? 'true' : undefined
                                  }
                                  data-hero-at-resource={res.uri}
                                  onMouseEnter={() => setHeroAtActiveIndex(idx)}
                                  onClick={() =>
                                    addHeroContextRef({
                                      kind: 'resource',
                                      label: res.name,
                                      value: res.uri,
                                      resourceKind: res.kind,
                                    })
                                  }
                                  className={itemClass(idx)}
                                >
                                  <Package className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1">
                                      <span className="truncate text-[11.5px] font-medium">
                                        <RawText>{res.name}</RawText>
                                      </span>
                                      {res.officialLocked && (
                                        <Lock className="h-2.5 w-2.5 shrink-0 text-[#68665f]" />
                                      )}
                                    </div>
                                    <div className="truncate font-mono text-[10px] text-[#8e8d87]">
                                      <RawText>{res.uri}</RawText>
                                    </div>
                                  </div>
                                  <span className="ml-auto shrink-0 whitespace-nowrap rounded bg-black/[0.05] px-1 py-0.5 text-[9.5px] text-[#575652]">
                                    {getResourceKindLabel(res.kind, locale)}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {matchedDsList.length > 0 && (
                          <div
                            className={
                              matchedKits.length > 0 || matchedResources.length > 0
                                ? 'mt-1 border-t border-black/[0.06] pt-1'
                                : ''
                            }
                          >
                            {matchedDsList.map((ds) => {
                              const idx = nextIdx();
                              return (
                                <button
                                  key={`ds-${ds.slug}`}
                                  type="button"
                                  role="option"
                                  aria-selected={idx === safeHeroAtActiveIndex}
                                  data-at-option-index={idx}
                                  data-at-active={
                                    idx === safeHeroAtActiveIndex ? 'true' : undefined
                                  }
                                  data-hero-at-ds={ds.slug}
                                  onMouseEnter={() => setHeroAtActiveIndex(idx)}
                                  onClick={() =>
                                    addHeroContextRef({
                                      kind: 'design-system',
                                      label: formatDesignSystemDocLabel(
                                        ds.slug,
                                        [ds],
                                        'DESIGN.md',
                                        '/',
                                        locale
                                      ),
                                      value: ds.slug,
                                    })
                                  }
                                  className={itemClass(idx)}
                                >
                                  <SwatchBook className="h-3.5 w-3.5 shrink-0 text-[#666560]" />
                                  <span className="truncate text-[11.5px] font-medium">
                                    <RawText>
                                      {formatDesignSystemFullName(ds.slug, [ds], locale)}
                                    </RawText>
                                  </span>
                                  <span className="ml-auto shrink-0 whitespace-nowrap rounded bg-black/[0.04] px-1 py-0.5 text-[9.5px] text-[#8e8d87]">
                                    设计规范
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
              )}
              </div>

              {!isLiveModel && (
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11.5px] text-[#68665f]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-600" />
                    <span>未配置模型或本地 CLI</span>
                    <InfoTip
                      size="xs"
                      label="离线编辑说明"
                      content="未配置模型或本地 CLI 时仍可新建项目，直接手绘草图或编辑源码。"
                    />
                  </span>
                  <div className="flex flex-wrap items-center gap-3">
                    {canWriteProject && onCreateShowcase && (
                      <button
                        type="button"
                        data-hidesign-showcase-cta="hero"
                        disabled={creatingShowcase}
                        onClick={() => void onCreateShowcase()}
                        className="font-medium text-[#b84a27] underline underline-offset-2 transition hover:opacity-80 disabled:opacity-45"
                      >
                        <RawText>
                          {isEn
                            ? creatingShowcase
                              ? 'Loading Showcase...'
                              : 'Try 3-Stage Showcase (No Key)'
                            : creatingShowcase
                              ? '正在载入示范...'
                              : '免配 Key 体验三阶段示范'}
                        </RawText>
                      </button>
                    )}
                    {canManageVault ? (
                      <button
                        type="button"
                        onClick={onOpenModelSettings}
                        className="font-medium text-[#181715] underline underline-offset-2 hover:opacity-75"
                      >
                        去配置
                      </button>
                    ) : (
                      <span
                        data-vault-readonly-hint="true"
                        className="text-[11px] text-[#8e8c84]"
                      >
                        请联系空间管理员配置模型密钥
                      </span>
                    )}
                  </div>
                </div>
              )}

              <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {QUICK_STARTERS.map((item) => {
                  const dsInfo = designSystems.find((d) => d.slug === item.ds);
                  return (
                    <button
                      key={item.label}
                      type="button"
                      disabled={!canWriteProject}
                      onClick={() => {
                        if (!canWriteProject) return;
                        setPrompt(isEn ? item.enPrompt : item.prompt);
                        setStartStage(item.stage);
                        setSelectedDs(item.ds);
                      }}
                      className="group flex flex-col justify-between gap-2 rounded-[6px] border border-black/[0.08] bg-white px-3 py-2.5 text-left transition hover:border-black/[0.22] disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:border-black/[0.08]"
                    >
                      <span className="text-[12px] font-medium text-[#181715] group-hover:text-black">
                        <RawText>{isEn ? item.enLabel : item.label}</RawText>
                      </span>
                      <span className="flex items-center justify-between text-[10.5px] text-[#8e8c84]">
                        <span className="inline-flex items-center gap-1.5 font-mono">
                          <span
                            className="h-2 w-2 rounded-full border border-black/15"
                            style={{ background: dsInfo?.swatch.accent || '#181715' }}
                          />
                          <span>{item.ds}</span>
                        </span>
                        <span>{stageLabel(item.stage)}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <section className="mt-12 w-full border-t border-black/[0.07] pt-6">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-[13px] font-medium text-[#141413]">最近项目</h2>
                <div className="flex items-center gap-2.5">
                  {projects.length > 0 && (
                    <>
                      <StudioSelect
                        size="bare"
                        data-hidesign-project-sort="home"
                        aria-label="项目排序方式"
                        value={projectSort}
                        onChange={(e) => setProjectSort(e.target.value as ProjectSortOrder)}
                        wrapperClassName="w-auto shrink-0 rounded-[5px] px-1.5 py-0.5 text-[12px] text-[#666560] transition-colors hover:bg-black/[0.04] hover:text-[#141413]"
                        chevronClassName="text-[#8e8d87]"
                      >
                        <option value="updated-desc">最新修改</option>
                        <option value="updated-asc">最早修改</option>
                        <option value="name-asc">名称排序</option>
                      </StudioSelect>
                      <span aria-hidden="true" className="h-3 w-px bg-black/[0.1]" />
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => onChangeSection('projects')}
                    className="text-[12px] whitespace-nowrap text-[#8e8d87] transition-colors hover:text-[#141413]"
                  >
                    全部 {projects.length} 个
                  </button>
                </div>
              </div>

              {projects.length === 0 ? (
                <div className="rounded-[10px] border border-dashed border-black/[0.1] bg-[#fafaf9] px-6 py-7 text-center">
                  <div className="text-[13px] font-medium text-[#141413]">当前工作区为空</div>
                  <p className="mt-1 text-[12px] text-[#8e8c84]">
                    {canWriteProject
                      ? '在上方输入想法即可从零创建项目。'
                      : '当前空间暂无项目，可等待有编辑权限的成员创建后浏览与批注。'}
                  </p>
                  {canWriteProject && onCreateShowcase && (
                    <div className="mt-3.5 flex justify-center">
                      <button
                        type="button"
                        data-hidesign-showcase-cta="home-empty"
                        disabled={creatingShowcase}
                        onClick={() => void onCreateShowcase()}
                        className="inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-black/[0.14] bg-white px-3.5 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.3] hover:bg-[#faf9f5] disabled:opacity-45"
                      >
                        <RawText>
                          {isEn
                            ? creatingShowcase
                              ? 'Loading Showcase...'
                              : 'Load 3-Stage Interactive Showcase'
                            : creatingShowcase
                              ? '正在载入示范...'
                              : '载入三阶段交互示范'}
                        </RawText>
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
                  {homeSortedProjects.slice(0, 6).map((proj) => renderProjectCard(proj, false))}
                </div>
              )}
            </section>
          </div>
        )}

        {section === 'projects' && (
          <div className="mx-auto max-w-[1000px] px-4 py-6 sm:px-8 sm:py-9">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-black/[0.06] pb-5">
              <div className="flex items-center gap-2">
                <h1 className="studio-title text-[22px]">全部项目</h1>
                <span className="font-mono text-[12px] text-[#8e8c84]">{projects.length}</span>
              </div>
              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                {canWriteProject && onImportProjectArchive && (
                  <button
                    type="button"
                    data-hidesign-import-archive="projects"
                    disabled={importingProject}
                    onClick={handleTriggerImportArchive}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6] disabled:opacity-45"
                  >
                    <Upload className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
                    <span>{importingProject ? '导入中...' : '导入 .hidesign.json'}</span>
                  </button>
                )}
                <StudioSelect
                  size="xs"
                  data-hidesign-project-sort="projects"
                  aria-label="项目排序方式"
                  value={projectSort}
                  onChange={(e) => setProjectSort(e.target.value as ProjectSortOrder)}
                  wrapperClassName="h-8 w-auto min-w-[108px] shrink-0 rounded-[7px] border border-black/[0.09] bg-[#f8f8f7] px-2.5 text-[12px] text-[#3d3d3a] transition-colors hover:border-black/[0.22] focus-within:border-black/[0.28] focus-within:bg-white"
                >
                  <option value="updated-desc">最新修改</option>
                  <option value="updated-asc">最早修改</option>
                  <option value="name-asc">名称排序</option>
                </StudioSelect>
                <div className="relative min-w-[180px] flex-1 sm:w-60 sm:flex-none">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#8e8d87]" />
                  <input
                    value={projectSearch}
                    onChange={(e) => setProjectSearch(e.target.value)}
                    placeholder="搜索名称、文件夹、标签或规范..."
                    className="h-8 w-full rounded-[7px] border border-black/[0.09] bg-[#f8f8f7] pr-3 pl-8 text-[12px] text-[#141413] outline-none focus:border-black/[0.28] focus:bg-white"
                  />
                </div>
              </div>
            </div>

            {/* Lifecycle Status, Folder & Tag Filters */}
            {projects.length > 0 && (
              <div className="mt-4 space-y-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setStatusFilter('all')}
                    className={`rounded-[6px] px-2.5 py-1 text-[11.5px] transition ${
                      statusFilter === 'all'
                        ? 'bg-[#141413] font-medium text-white'
                        : 'bg-[#f4f3ef] text-[#575652] hover:bg-black/[0.08] hover:text-[#141413]'
                    }`}
                  >
                    全部状态 ({projects.length})
                  </button>
                  {PROJECT_LIFECYCLE_STATUSES.map((st) => (
                    <button
                      key={st}
                      type="button"
                      data-project-status-filter={st}
                      onClick={() => setStatusFilter((prev) => (prev === st ? 'all' : st))}
                      className={`rounded-[6px] px-2.5 py-1 text-[11.5px] transition ${
                        statusFilter === st
                          ? 'bg-[#141413] font-medium text-white'
                          : 'bg-[#f4f3ef] text-[#575652] hover:bg-black/[0.08] hover:text-[#141413]'
                      }`}
                    >
                      {getProjectLifecycleStatusLabel(st, locale)} ({projectFacets.statusCounts[st]})
                    </button>
                  ))}
                </div>

                {(projectFacets.folders.length > 0 || projectFacets.tags.length > 0) && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {projectFacets.folders.map(([folderName, count]) => (
                      <button
                        key={`folder:${folderName}`}
                        type="button"
                        onClick={() =>
                          setFolderFilter((prev) => (prev === folderName ? 'all' : folderName))
                        }
                        className={`inline-flex items-center gap-1 rounded-[6px] px-2 py-0.5 text-[11px] transition ${
                          folderFilter === folderName
                            ? 'bg-[#181715] font-medium text-white'
                            : 'border border-black/[0.09] bg-white text-[#575652] hover:border-black/[0.25]'
                        }`}
                      >
                        <Folder className="h-3 w-3 shrink-0" />
                        <span data-i18n-raw="true"><RawText>{folderName}</RawText></span>
                        <span className="opacity-70">({count})</span>
                      </button>
                    ))}
                    {projectFacets.tags.map(([tagName, count]) => (
                      <button
                        key={`tag:${tagName}`}
                        type="button"
                        onClick={() => setTagFilter((prev) => (prev === tagName ? 'all' : tagName))}
                        className={`inline-flex items-center gap-0.5 rounded-[6px] px-2 py-0.5 text-[11px] transition ${
                          tagFilter === tagName
                            ? 'bg-[#181715] font-medium text-white'
                            : 'border border-black/[0.08] bg-[#faf9f6] text-[#666560] hover:border-black/[0.22]'
                        }`}
                      >
                        <span data-i18n-raw="true">#<RawText>{tagName}</RawText></span>
                        <span className="opacity-70">({count})</span>
                      </button>
                    ))}
                    {(statusFilter !== 'all' || folderFilter !== 'all' || tagFilter !== 'all') && (
                      <button
                        type="button"
                        onClick={() => {
                          setStatusFilter('all');
                          setFolderFilter('all');
                          setTagFilter('all');
                        }}
                        className="px-1.5 py-0.5 text-[11px] text-[#68665f] underline underline-offset-2 hover:text-[#181715]"
                      >
                        清除筛选
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {filteredProjects.length === 0 ? (
              projectSearch.trim() || statusFilter !== 'all' || folderFilter !== 'all' || tagFilter !== 'all' ? (
                <div className="mt-8 rounded-[10px] border border-dashed border-black/[0.1] bg-[#fafaf9] px-6 py-12 text-center text-[12.5px] text-[#666560]">
                  <div>
                    {projectSearch.trim() ? (
                      isEn ? (
                        <>No projects matching &ldquo;<RawText>{projectSearch.trim()}</RawText>&rdquo;</>
                      ) : (
                        <>没有找到与「<RawText>{projectSearch.trim()}</RawText>」匹配的项目</>
                      )
                    ) : (
                      '当前筛选条件下暂无匹配项目'
                    )}
                  </div>
                  {(statusFilter !== 'all' || folderFilter !== 'all' || tagFilter !== 'all' || projectSearch.trim()) && (
                    <button
                      type="button"
                      onClick={() => {
                        setProjectSearch('');
                        setStatusFilter('all');
                        setFolderFilter('all');
                        setTagFilter('all');
                      }}
                      className="mt-2.5 rounded-[6px] border border-black/[0.12] bg-white px-3 py-1 text-[11.5px] text-[#181715] hover:border-black/[0.28]"
                    >
                      重置筛选条件
                    </button>
                  )}
                </div>
              ) : (
                <div className="mt-8 rounded-[10px] border border-dashed border-black/[0.1] bg-[#fafaf9] px-6 py-8 text-center">
                  <div className="text-[13px] font-medium text-[#141413]">暂无项目</div>
                  <p className="mt-1 text-[12px] text-[#8e8c84]">
                    {canWriteProject
                      ? '输入想法即可从零创建空白项目。'
                      : '当前空间暂无项目，可等待有编辑权限的成员创建后再浏览与批注。'}
                  </p>
                  {canWriteProject && (
                    <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => onChangeSection('home')}
                        className="inline-flex h-8 items-center gap-1.5 rounded-[7px] bg-[#181715] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>去新建项目</span>
                      </button>
                      {onCreateShowcase && (
                        <button
                          type="button"
                          data-hidesign-showcase-cta="projects-empty"
                          disabled={creatingShowcase}
                          onClick={() => void onCreateShowcase()}
                          className="inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-black/[0.14] bg-white px-3.5 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.3] hover:bg-[#faf9f5] disabled:opacity-45"
                        >
                          <RawText>
                            {isEn
                              ? creatingShowcase
                                ? 'Loading Showcase...'
                                : 'Load 3-Stage Interactive Showcase'
                              : creatingShowcase
                                ? '正在载入示范...'
                                : '载入三阶段交互示范'}
                          </RawText>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )
            ) : (
              <div className="mt-6 grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
                {filteredProjects.map((proj) => renderProjectCard(proj, true))}
              </div>
            )}
          </div>
        )}

        {section === 'design-systems' && (
          <div className="mx-auto max-w-[1040px] px-4 py-6 sm:px-8 sm:py-9">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-black/[0.06] pb-5">
              <div className="flex items-center gap-2">
                <h1 className="studio-title text-[22px]">设计规范库</h1>
                <span className="font-mono text-[12px] text-[#8e8c84]">{designSystems.length}</span>
                <InfoTip
                  align="start"
                  label="设计规范说明"
                  content="支持内置精选、网址提炼、多格式导入与订阅同步。每套规范均含组件预览、DESIGN.md 与 CSS 变量，选用后自动作用于原型。"
                />
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-hidesign-jump-resources="true"
                  onClick={() => onChangeSection('resources')}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
                >
                  <Package className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
                  <span>统一资源库</span>
                </button>
                {onOpenBrandAssetsModal && (
                  <button
                    type="button"
                    data-hidesign-open-brand-assets="true"
                    onClick={onOpenBrandAssetsModal}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
                  >
                    <ImagePlus className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
                    <span>品牌资产库</span>
                    {brandAssetCount > 0 && (
                      <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 font-mono text-[10px] text-[#57554e]">
                        {brandAssetCount}
                      </span>
                    )}
                  </button>
                )}
                {canWriteDesignSystem && onOpenExtractUrlDesignSystem && (
                  <button
                    type="button"
                    onClick={onOpenExtractUrlDesignSystem}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
                  >
                    <Globe className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
                    <span>网址提炼</span>
                  </button>
                )}
                {canWriteDesignSystem && onOpenImportDesignSystem && (
                  <button
                    type="button"
                    onClick={onOpenImportDesignSystem}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
                  >
                    <Upload className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
                    <span>导入</span>
                  </button>
                )}
                {onOpenSubscriptionsModal && (canWriteDesignSystem || effectiveSubscriptionCount > 0) && (
                  <button
                    type="button"
                    onClick={onOpenSubscriptionsModal}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] border border-black/[0.12] bg-white px-3 text-[12px] font-medium text-[#181715] transition hover:border-black/[0.28] hover:bg-[#faf9f6]"
                  >
                    <Rss className="h-3.5 w-3.5 shrink-0 text-[#57554e]" />
                    <span>订阅</span>
                    {effectiveSubscriptionCount > 0 && (
                      <span className="rounded bg-[#f4f3ef] px-1.5 py-0.5 font-mono text-[10px] text-[#57554e]">
                        {effectiveSubscriptionCount}
                      </span>
                    )}
                  </button>
                )}
                {canWriteDesignSystem && (
                  <button
                    type="button"
                    onClick={onOpenCreateDesignSystem}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] bg-[#181715] px-3.5 text-[12px] font-medium text-white transition hover:bg-[#2e2c29]"
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" />
                    <span>新建品牌规范</span>
                  </button>
                )}
              </div>
            </div>

            {effectiveSubscriptionCount > 0 && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] px-3.5 py-2 text-[11.5px] text-[#57554e]">
                <div className="flex flex-wrap items-center gap-2">
                  <Rss className="h-3.5 w-3.5 text-[#68665f]" />
                  {isEn ? (
                    <span>
                      Subscribed to <strong className="text-[#181715]">{effectiveSubscriptionCount}</strong>{' '}
                      external {effectiveSubscriptionCount === 1 ? 'feed' : 'feeds'} (
                      <strong className="text-[#181715]">
                        {dsFacets.sourceCounts.subscription}
                      </strong>{' '}
                      {dsFacets.sourceCounts.subscription === 1 ? 'system' : 'systems'} synced)
                    </span>
                  ) : (
                    <span>
                      已订阅 <strong className="text-[#181715]">{effectiveSubscriptionCount}</strong> 个外部规范源（共同步{' '}
                      <strong className="text-[#181715]">
                        {dsFacets.sourceCounts.subscription}
                      </strong>{' '}
                      套规范）
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {canWriteDesignSystem && onSyncAllSubscriptions && (
                    <button
                      type="button"
                      disabled={syncingSubscriptions}
                      onClick={() => void onSyncAllSubscriptions()}
                      className="inline-flex items-center gap-1 rounded-[5px] border border-black/[0.1] bg-white px-2.5 py-1 text-[11px] font-medium text-[#181715] hover:border-black/[0.25] disabled:opacity-45"
                    >
                      <RefreshCw className={`h-3 w-3 ${syncingSubscriptions ? 'animate-spin' : ''}`} />
                      <span>{syncingSubscriptions ? '同步中...' : '同步全部'}</span>
                    </button>
                  )}
                  {onOpenSubscriptionsModal && (
                    <button
                      type="button"
                      onClick={onOpenSubscriptionsModal}
                      className="text-[11px] text-[#57554e] hover:text-[#181715] hover:underline"
                    >
                      管理订阅
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="mt-5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="relative max-w-md min-w-[240px] flex-1">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#8e8d87]" />
                  <input
                    value={dsSearch}
                    onChange={(e) => setDsSearch(e.target.value)}
                    placeholder="搜索名称、分类、风格标签、来源域名或深色/浅色..."
                    className="h-8 w-full rounded-[7px] border border-black/[0.09] bg-[#f8f8f7] pr-3 pl-8 text-[12px] text-[#141413] outline-none focus:border-black/[0.28] focus:bg-white"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex h-8 items-center gap-0.5 rounded-[7px] bg-[#f4f3ef] p-[2px] text-[11px]">
                    {(
                      [
                        { id: 'all', label: '全部明暗' },
                        { id: 'light', label: '浅色' },
                        { id: 'warm', label: '暖纸' },
                        { id: 'dark', label: '深色' },
                      ] as const
                    ).map((pol) => (
                      <button
                        key={pol.id}
                        type="button"
                        onClick={() => setDsPolarityFilter(pol.id)}
                        className={`inline-flex h-full items-center rounded-[5px] px-2.5 transition ${
                          dsPolarityFilter === pol.id
                            ? 'bg-white font-medium text-[#141413] shadow-xs'
                            : 'text-[#666560] hover:text-[#141413]'
                        }`}
                      >
                        {pol.label}
                      </button>
                    ))}
                  </div>

                  {customDesignSystemCount > 0 && (
                    <div className="inline-flex flex-wrap items-center gap-0.5 rounded-[7px] bg-[#f4f3ef] p-[2px] text-[11px]">
                      {(
                        [
                          { id: 'all', label: '全部来源' },
                          { id: 'builtin', label: '内置' },
                          { id: 'custom', label: '手动自建' },
                          { id: 'url-extract', label: '网址提取' },
                          { id: 'import', label: '导入' },
                          { id: 'subscription', label: '订阅' },
                        ] as const
                      )
                        .filter(
                          (opt) => opt.id === 'all' || dsFacets.sourceCounts[opt.id] > 0
                        )
                        .map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setDsSourceFilter(opt.id)}
                            className={`inline-flex min-h-[22px] items-center rounded-[5px] px-2.5 py-0.5 transition ${
                              dsSourceFilter === opt.id
                                ? 'bg-white font-medium text-[#141413] shadow-xs'
                                : 'text-[#666560] hover:text-[#141413]'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  onClick={() => setDsCategory('all')}
                  className={`rounded-[6px] px-2.5 py-1 text-[11.5px] transition ${
                    dsCategory === 'all'
                      ? 'bg-[#141413] font-medium text-white'
                      : 'text-[#666560] hover:bg-black/[0.04] hover:text-[#141413]'
                  }`}
                >
                  全部 ({designSystems.length})
                </button>
                {customDesignSystemCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setDsCategory('__custom__')}
                    className={`rounded-[6px] px-2.5 py-1 text-[11.5px] transition ${
                      dsCategory === '__custom__'
                        ? 'bg-[#141413] font-medium text-white'
                        : 'text-[#666560] hover:bg-black/[0.04] hover:text-[#141413]'
                    }`}
                  >
                    工作区自建 ({customDesignSystemCount})
                  </button>
                )}
                {dsFacets.categories.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setDsCategory(cat.id)}
                    className={`rounded-[6px] px-2.5 py-1 text-[11.5px] transition ${
                      dsCategory === cat.id
                        ? 'bg-[#141413] font-medium text-white'
                        : 'text-[#666560] hover:bg-black/[0.04] hover:text-[#141413]'
                    }`}
                  >
                    {cat.label} ({cat.count})
                  </button>
                ))}
              </div>
            </div>

            {filteredDesignSystems.length === 0 ? (
              <div className="mt-8 rounded-[10px] border border-dashed border-black/[0.1] bg-[#faf9f6] px-6 py-12 text-center text-[12.5px] text-[#68665f]">
                <div>没有找到匹配的设计规范</div>
                {(dsSearch || dsCategory !== 'all' || dsSourceFilter !== 'all' || dsPolarityFilter !== 'all') && (
                  <button
                    type="button"
                    onClick={() => {
                      setDsSearch('');
                      setDsCategory('all');
                      setDsSourceFilter('all');
                      setDsPolarityFilter('all');
                    }}
                    className="mt-2.5 rounded-[6px] border border-black/[0.12] bg-white px-3 py-1 text-[11.5px] text-[#181715] hover:border-black/[0.28]"
                  >
                    重置筛选条件
                  </button>
                )}
              </div>
            ) : (
            <div className="mt-6 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {filteredDesignSystems.map((ds) => (
                <DesignSystemGridCard
                  key={ds.slug}
                  ds={ds}
                  isPicked={selectedDs === ds.slug}
                  canWriteDesignSystem={canWriteDesignSystem}
                  canWriteProject={canWriteProject}
                  onPreviewDesignSystem={onPreviewDesignSystem}
                  onEditDesignSystem={onEditDesignSystem}
                  onDuplicateDesignSystem={onDuplicateDesignSystem}
                  onUseDesignSystem={handleUseDesignSystem}
                />
              ))}
            </div>
            )}
          </div>
        )}

        {section === 'trash' && (
          <div className="mx-auto max-w-[1000px] px-4 py-6 sm:px-8 sm:py-9" data-hidesign-trash-section="true">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-black/[0.06] pb-5">
              <div className="flex items-center gap-2">
                <h1 className="studio-title text-[22px]">回收站</h1>
                <span className="font-mono text-[12px] text-[#8e8c84]">
                  {trashedProjects.length}
                </span>
              </div>
              {canDeleteProject && onEmptyTrash && trashedProjects.length > 0 && (
                !confirmEmptyTrash ? (
                  <button
                    type="button"
                    onClick={() => setConfirmEmptyTrash(true)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[7px] border border-red-200 bg-white px-3 text-[12px] font-medium text-red-700 transition hover:bg-red-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>清空回收站</span>
                  </button>
                ) : (
                  <div className="inline-flex items-center gap-1.5 rounded-[7px] border border-red-200 bg-red-50 px-2.5 py-1 text-[11.5px] text-red-800">
                    <span>
                      {isEn
                        ? `Permanently purge all ${trashedProjects.length} project(s)?`
                        : `确认彻底清除全部 ${trashedProjects.length} 个项目？`}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmEmptyTrash(false);
                        void onEmptyTrash();
                      }}
                      className="rounded bg-red-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-red-700"
                    >
                      彻底清空
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmEmptyTrash(false)}
                      className="rounded px-1.5 py-0.5 text-[11px] text-[#666560] hover:bg-black/[0.05]"
                    >
                      取消
                    </button>
                  </div>
                )
              )}
            </div>

            <div className="mt-4 rounded-[8px] border border-black/[0.08] bg-[#faf9f6] px-3.5 py-2.5 text-[11.5px] text-[#57554e]">
              移入回收站的项目将在 30 天后自动彻底清理；处于回收站期间，公开分享链接将自动隐藏停用。
            </div>

            {trashLoading ? (
              <div className="mt-8 rounded-[10px] border border-dashed border-black/[0.1] bg-[#fafaf9] px-6 py-12 text-center text-[12.5px] text-[#8e8c84]">
                正在读取回收站项目...
              </div>
            ) : trashedProjects.length === 0 ? (
              <div className="mt-8 rounded-[10px] border border-dashed border-black/[0.1] bg-[#fafaf9] px-6 py-12 text-center">
                <div className="text-[13px] font-medium text-[#141413]">回收站为空</div>
                <p className="mt-1 text-[12px] text-[#8e8c84]">
                  最近 30 天内没有被移入回收站的项目。
                </p>
              </div>
            ) : (
              <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {trashedProjects.map((proj) => {
                  const daysLeft = computeTrashDaysRemaining(proj.deletedAt, nowMs);
                  const isConfirmPerm = confirmPermanentDeleteId === proj.id;
                  const dsSlug = (proj.productGraph.designSystemSlug || '').trim();
                  const resolvedTrashScreen =
                    proj.activeScreenFilePath && proj.files[proj.activeScreenFilePath]
                      ? {
                          filePath: proj.activeScreenFilePath,
                          html: proj.files[proj.activeScreenFilePath],
                        }
                      : proj.files['index.html']
                        ? { filePath: 'index.html', html: proj.files['index.html'] }
                        : (() => {
                            const entry = Object.entries(proj.files)[0];
                            return entry
                              ? { filePath: entry[0], html: entry[1] }
                              : { filePath: 'index.html', html: '' };
                          })();
                  return (
                    <div
                      key={proj.id}
                      data-trashed-project-id={proj.id}
                      className="flex flex-col justify-between overflow-hidden rounded-[8px] border border-black/[0.09] bg-white"
                    >
                      <div className="relative opacity-85">
                        <ProjectThumbnailCover
                          data-i18n-raw="true"
                          activeStage={proj.activeStage}
                          html={resolvedTrashScreen.html}
                          filePath={resolvedTrashScreen.filePath}
                          title={proj.name}
                          sketchSceneJson={proj.sketchSceneJson}
                          productGraph={proj.productGraph}
                          tokensCss={dsSlug ? tokensBySlug[dsSlug] : undefined}
                          brandFontCss={brandFontCss}
                          brandAssets={brandAssets}
                          tokensPending={
                            Boolean(dsSlug) &&
                            !Object.prototype.hasOwnProperty.call(tokensBySlug, dsSlug)
                          }
                          tweaks={proj.productGraph.tweaks}
                          designSystemOverride={isPrototypeDesignSystemOverridden(proj)}
                        />
                        <span className="absolute top-2 left-2 z-20 rounded-[5px] border border-amber-200 bg-amber-50/95 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-900">
                          {isEn
                            ? `${pluralEn(daysLeft, 'day', 'days')} left`
                            : `剩余 ${daysLeft} 天清理`}
                        </span>
                      </div>
                      <div className="flex flex-1 flex-col justify-between px-3.5 py-3">
                        <div>
                          <div
                            data-i18n-raw="true"
                            className="truncate text-[13.5px] font-medium text-[#141413]"
                            title={proj.name}
                          >
                            <RawText>{proj.name}</RawText>
                          </div>
                          <p className="mt-1 line-clamp-2 text-[12px] text-[#666560]">
                            <RawText>{proj.productGraph.brief}</RawText>
                          </p>
                        </div>

                        <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                          {isConfirmPerm ? (
                            <div className="flex items-center justify-between gap-2 text-[11.5px]">
                              <span className="truncate text-red-700">不可恢复，确认彻底删除？</span>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmPermanentDeleteId(null);
                                    if (onPermanentDeleteProject) {
                                      void onPermanentDeleteProject(proj.id);
                                    }
                                  }}
                                  className="rounded-[5px] bg-red-600 px-2 py-0.5 text-[11px] font-medium text-white"
                                >
                                  彻底删除
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmPermanentDeleteId(null)}
                                  className="rounded-[5px] px-1.5 py-0.5 text-[11px] text-[#666560] hover:bg-black/[0.04]"
                                >
                                  取消
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex items-center justify-between gap-2">
                              {canWriteProject && onRestoreProject ? (
                                <button
                                  type="button"
                                  onClick={() => void onRestoreProject(proj.id)}
                                  className="inline-flex flex-1 items-center justify-center gap-1 rounded-[6px] bg-[#141413] px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-[#2b2b28]"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  <span>恢复项目</span>
                                </button>
                              ) : (
                                <span />
                              )}
                              {canDeleteProject && onPermanentDeleteProject && (
                                <button
                                  type="button"
                                  onClick={() => setConfirmPermanentDeleteId(proj.id)}
                                  className="inline-flex items-center justify-center gap-1 rounded-[6px] border border-black/[0.12] bg-white px-2.5 py-1 text-[11.5px] text-[#575652] hover:border-red-200 hover:bg-red-50 hover:text-red-700"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  <span>彻底删除</span>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {section === 'resources' && (
          <ResourceLibraryView
            resources={workspaceResources}
            brandKits={brandKits}
            feeds={resourceFeeds}
            subscriptions={resourceSubscriptions}
            designSystems={designSystems}
            tokensBySlug={tokensBySlug}
            brandFontCss={brandFontCss}
            resourceInlineMap={resourceInlineMap}
            canWriteResources={canWriteDesignSystem}
            canManageOfficialLock={canManageOfficialLock}
            canWriteProject={canWriteProject}
            onFeedsOrSubscriptionsChanged={onFeedsOrSubscriptionsChanged}
            initialSearch={resSearch}
            initialCategory={resCategory}
            syncRev={homeQuerySyncRev}
            onOpenDesignSystems={() => onChangeSection('design-systems')}
            onOpenExtractUrl={onOpenExtractUrlDesignSystem}
            onOpenImport={onOpenImportDesignSystem}
            onFiltersChange={(rf) => {
              setResSearch(rf.resSearch);
              setResCategory(rf.resCategory);
            }}
            onCreateResource={async (payload) => {
              if (!onCreateResource) throw new Error('当前工作区只读');
              return onCreateResource(payload);
            }}
            onUpdateResource={async (id, patch) => {
              if (!onUpdateResource) throw new Error('当前工作区只读');
              return onUpdateResource(id, patch);
            }}
            onDeleteResource={async (id) => {
              if (onDeleteResource) await onDeleteResource(id);
            }}
            onUpsertBrandKit={async (payload) => {
              if (!onUpsertBrandKit) throw new Error('当前工作区只读');
              return onUpsertBrandKit(payload);
            }}
            onDeleteBrandKit={async (id) => {
              if (onDeleteBrandKit) await onDeleteBrandKit(id);
            }}
            onUseBrandKit={onUseBrandKit}
            onEnsureDesignSystemTokens={onEnsureDesignSystemTokens}
            onNotify={onNotify}
          />
        )}
      </main>
    </div>
  );
});
EntryHomeView.displayName = 'EntryHomeView';
