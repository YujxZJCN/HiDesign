'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Copy,
  Layers,
  Lock,
  Package,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  buildIconPackSymbolUri,
  getResourceKindLabel,
  summarizeResourceTechSpecs,
  type StageMode,
  type WorkspaceBrandKitRecord,
  type WorkspaceResourceKind,
  type WorkspaceResourceRecord,
} from '@hidesign/shared';
import { copyTextToClipboard } from '../../lib/clipboard';
import { RawText, useI18n } from '../../lib/i18n';
import {
  ResourceUpsertModal,
  type CreateOrUpdateResourcePayload,
} from './ResourceLibraryView';
import { StudioSelect } from './StudioSelect';

export interface ProjectResourceDrawerProps {
  open: boolean;
  projectId: string;
  stage: StageMode;
  resources: WorkspaceResourceRecord[];
  brandKits: WorkspaceBrandKitRecord[];
  mountedBrandKitId?: string;
  boundResourceUris?: string[];
  activeTargetTag?: string;
  canWriteProject?: boolean;
  canWriteWorkspaceResources?: boolean;
  canManageOfficialLock?: boolean;
  onChangeMountedBrandKit?: (brandKitId: string | undefined) => void;
  onToggleBindResource?: (uri: string) => void;
  onInsertStencil?: (resource: WorkspaceResourceRecord) => void;
  onApplyResourceToPrototype?: (
    resource: WorkspaceResourceRecord,
    opts?: { fontRole?: 'display' | 'body'; iconUri?: string }
  ) => void;
  onStartPrototypeDrag?: () => void;
  onCreateResource: (payload: CreateOrUpdateResourcePayload) => Promise<WorkspaceResourceRecord>;
  onPromoteResource: (resourceId: string) => Promise<void>;
  onDeleteResource: (resourceId: string) => Promise<void>;
  onOpenFullLibrary?: () => void;
  onNotify?: (msg: string) => void;
  onClose: () => void;
}

type DrawerScopeTab = 'workspace' | 'project';
type DrawerKindGroup = 'all' | 'visual' | 'interactive' | 'data-craft';

export const ProjectResourceDrawer: React.FC<ProjectResourceDrawerProps> = ({
  open,
  projectId,
  stage,
  resources,
  brandKits,
  mountedBrandKitId,
  boundResourceUris = [],
  activeTargetTag,
  canWriteProject = true,
  canWriteWorkspaceResources = true,
  canManageOfficialLock = false,
  onChangeMountedBrandKit,
  onToggleBindResource,
  onInsertStencil,
  onApplyResourceToPrototype,
  onStartPrototypeDrag,
  onCreateResource,
  onPromoteResource,
  onDeleteResource,
  onOpenFullLibrary,
  onNotify,
  onClose,
}) => {
  const { locale, isEn, localizeNode } = useI18n();
  const [scopeTab, setScopeTab] = useState<DrawerScopeTab>('workspace');
  const [kindGroup, setKindGroup] = useState<DrawerKindGroup>('all');
  const [search, setSearch] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [copiedUri, setCopiedUri] = useState<string | null>(null);

  const boundSet = useMemo(() => new Set(boundResourceUris), [boundResourceUris]);

  const workspaceItems = useMemo(
    () => resources.filter((r) => !r.projectId && !r.deprecated),
    [resources]
  );
  const projectTempItems = useMemo(
    () => resources.filter((r) => r.projectId === projectId && !r.deprecated),
    [resources, projectId]
  );

  const visibleItems = useMemo(() => {
    const base = scopeTab === 'project' ? projectTempItems : workspaceItems;
    const q = search.trim().toLowerCase();
    return base.filter((r) => {
      if (kindGroup === 'visual') {
        if (!['font', 'vector', 'icon-pack', 'image', 'stencil', 'template'].includes(r.kind)) {
          return false;
        }
      } else if (kindGroup === 'interactive') {
        if (!['component', 'motion', 'spritesheet', 'audio', 'video-loop'].includes(r.kind)) {
          return false;
        }
      } else if (kindGroup === 'data-craft') {
        if (!['dataset', 'glossary', 'skill', 'checklist'].includes(r.kind)) {
          return false;
        }
      }
      if (!q) return true;
      return `${r.name} ${r.uri} ${summarizeResourceTechSpecs(r, locale)}`
        .toLowerCase()
        .includes(q);
    });
  }, [scopeTab, projectTempItems, workspaceItems, kindGroup, search, locale]);

  useEffect(() => {
    if (!open || uploadOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, uploadOpen, onClose]);

  if (!open) return null;

  const handleCopy = (uri: string) => {
    void copyTextToClipboard(uri);
    setCopiedUri(uri);
    onNotify?.(isEn ? `Copied ${uri}` : `已复制 ${uri}`);
    window.setTimeout(() => {
      setCopiedUri((prev) => (prev === uri ? null : prev));
    }, 1500);
  };

  const defaultUploadKindForStage: WorkspaceResourceKind =
    stage === 'sketch' ? 'stencil' : stage === 'idea' ? 'dataset' : 'vector';

  return localizeNode(
    <aside
      data-workspace-drawer="left"
      data-project-resource-drawer="true"
      className="pointer-events-auto absolute inset-y-2 left-2 z-30 flex w-[296px] max-w-[calc(100%-16px)] shrink-0 flex-col overflow-hidden rounded-[8px] border border-black/[0.08] bg-white text-[12px] shadow-[0_14px_36px_rgba(24,23,21,0.14)]"
    >
      {/* Drawer Header */}
      <div className="flex items-center justify-between border-b border-black/[0.07] px-3 py-2.5">
        <div className="flex items-center gap-1.5">
          <Package className="h-3.5 w-3.5 text-[#181715]" />
          <span className="font-semibold text-[#181715]">设计资源</span>
          <kbd className="rounded bg-[#f4f3ef] px-1.5 py-0.5 font-mono text-[10px] text-[#68665f]">
            ⌘⇧L
          </kbd>
        </div>
        <div className="flex items-center gap-1">
          {onOpenFullLibrary && (
            <button
              type="button"
              onClick={onOpenFullLibrary}
              title="打开完整空间资源库 (/resources)"
              className="inline-flex h-6 items-center gap-0.5 rounded-[5px] px-1.5 text-[11px] text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]"
            >
              <span>管理</span>
              <ArrowUpRight className="h-3 w-3" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设计资源抽屉"
            className="grid h-6 w-6 place-items-center rounded-[5px] text-[#68665f] hover:bg-black/[0.05] hover:text-[#181715]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Mounted Brand Kit Bar */}
      {brandKits.length > 0 && onChangeMountedBrandKit && (
        <div className="border-b border-black/[0.06] bg-[#faf9f6] px-3 py-2">
          <div className="mb-1 flex items-center justify-between text-[10.5px] text-[#68665f]">
            <span className="flex items-center gap-1 font-medium">
              <Layers className="h-3 w-3" /> 当前挂载品牌套装
            </span>
          </div>
          <StudioSelect
            size="sm"
            disabled={!canWriteProject}
            value={mountedBrandKitId || ''}
            onChange={(e) => onChangeMountedBrandKit(e.target.value || undefined)}
            aria-label="选择项目挂载品牌套装"
            className="h-7 rounded-[6px] border border-black/[0.1] bg-white px-2 text-[11.5px]"
          >
            <option value="">未绑定（仅按需选用单件资源）</option>
            {brandKits.map((kit) => (
              <option key={kit.id} value={kit.id} data-i18n-raw="true">
                {kit.name} ({kit.resourceUris.length})
              </option>
            ))}
          </StudioSelect>
        </div>
      )}

      {/* L2 Workspace vs L1 Project Temp Scope Switcher + Upload */}
      <div className="space-y-2 border-b border-black/[0.06] p-2.5">
        <div className="flex items-center gap-1.5">
          <div className="inline-flex h-7 flex-1 items-center gap-0.5 rounded-[6px] bg-[#f4f3ef] p-[2px] text-[11px]">
            <button
              type="button"
              data-drawer-scope="workspace"
              onClick={() => setScopeTab('workspace')}
              className={`inline-flex h-full flex-1 items-center justify-center rounded-[4px] px-2 transition ${
                scopeTab === 'workspace'
                  ? 'bg-white font-medium text-[#181715]'
                  : 'text-[#68665f] hover:text-[#181715]'
              }`}
            >
              空间库 ({workspaceItems.length})
            </button>
            <button
              type="button"
              data-drawer-scope="project"
              onClick={() => setScopeTab('project')}
              className={`inline-flex h-full flex-1 items-center justify-center rounded-[4px] px-2 transition ${
                scopeTab === 'project'
                  ? 'bg-white font-medium text-[#181715]'
                  : 'text-[#68665f] hover:text-[#181715]'
              }`}
            >
              项目临时 ({projectTempItems.length})
            </button>
          </div>

          {(scopeTab === 'project' ? canWriteProject : canWriteWorkspaceResources) && (
            <button
              type="button"
              data-drawer-add-resource="true"
              onClick={() => setUploadOpen(true)}
              title={scopeTab === 'project' ? '上传项目临时素材' : '添加至空间资源库'}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] border border-transparent bg-[#181715] text-white hover:bg-[#2e2c29]"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[#8a8880]" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="检索字体、Logo、组件、数据或模具..."
            className="h-7 w-full rounded-[6px] border border-black/[0.09] bg-[#faf9f6] pr-2.5 pl-7 text-[11.5px] text-[#181715] outline-none focus:border-black/[0.28] focus:bg-white"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              { id: 'all', label: '全部' },
              { id: 'visual', label: '视觉与模具' },
              { id: 'interactive', label: '组件与动效' },
              { id: 'data-craft', label: '数据与规则' },
            ] as const
          ).map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => setKindGroup(g.id)}
              className={`inline-flex h-6 items-center rounded-[5px] px-2 text-[10.5px] transition ${
                kindGroup === g.id
                  ? 'bg-[#141413] font-medium text-white'
                  : 'text-[#68665f] hover:bg-black/[0.04] hover:text-[#181715]'
              }`}
            >
              {g.label}
            </button>
          ))}
        </div>
      </div>

      {/* Resource List */}
      <div className="thin-scroll flex-1 space-y-2 overflow-y-auto p-2.5">
        {visibleItems.length === 0 ? (
          <div className="rounded-[6px] border border-dashed border-black/[0.12] bg-[#faf9f6] px-3 py-8 text-center text-[11.5px] text-[#68665f]">
            <div>
              {scopeTab === 'project'
                ? '当前项目暂无临时素材'
                : '暂无匹配的空间共享资源'}
            </div>
            {(scopeTab === 'project' ? canWriteProject : canWriteWorkspaceResources) && (
              <button
                type="button"
                onClick={() => setUploadOpen(true)}
                className="mt-2.5 inline-flex h-7 items-center gap-1 rounded-[6px] border border-black/[0.12] bg-white px-2.5 text-[11px] font-medium text-[#181715] hover:border-black/[0.28]"
              >
                <Plus className="h-3 w-3" />
                <span>{scopeTab === 'project' ? '上传临时素材' : '添加空间资源'}</span>
              </button>
            )}
          </div>
        ) : (
          visibleItems.map((res) => {
            const isBound = boundSet.has(res.uri);
            const isContextualKind =
              res.kind === 'dataset' ||
              res.kind === 'glossary' ||
              res.kind === 'skill' ||
              res.kind === 'checklist';
            const fontMeta = res.metaJson.kind === 'font' ? res.metaJson : null;
            const iconPackMeta = res.metaJson.kind === 'icon-pack' ? res.metaJson : null;
            const firstIconName = iconPackMeta?.iconNames?.[0];
            const firstIconUri =
              iconPackMeta && firstIconName
                ? buildIconPackSymbolUri(res.slug, firstIconName)
                : undefined;

            return (
              <div
                key={res.id}
                data-drawer-resource={res.uri}
                draggable={stage === 'prototype' && canWriteProject && !isContextualKind}
                onDragStart={(e) => {
                  onStartPrototypeDrag?.();
                  const dragUri = firstIconUri || res.uri;
                  e.dataTransfer.setData(
                    'application/x-hidesign-resource',
                    JSON.stringify({
                      id: res.id,
                      kind: firstIconUri ? 'icon' : res.kind,
                      uri: dragUri,
                      name: res.name,
                      sha256: res.sha256,
                      ...(fontMeta ? { fontFamily: fontMeta.fontFamily } : {}),
                      ...(res.inlinePreviewText ? { html: res.inlinePreviewText } : {}),
                    })
                  );
                  e.dataTransfer.effectAllowed = 'copy';
                }}
                className="rounded-[6px] border border-black/[0.08] bg-[#faf9f6] p-2.5 transition hover:border-black/[0.22]"
              >
                <div className="flex items-start justify-between gap-1.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1">
                      <span className="truncate font-medium text-[#181715]">
                        <RawText>{res.name}</RawText>
                      </span>
                      {res.officialLocked && <Lock className="h-2.5 w-2.5 shrink-0 text-[#68665f]" />}
                    </div>
                    <div className="truncate font-mono text-[10px] text-[#8a8880]">
                      <RawText>{summarizeResourceTechSpecs(res, locale)}</RawText>
                    </div>
                  </div>
                  <span className="shrink-0 rounded bg-white px-1.5 py-0.5 text-[10px] text-[#575652]">
                    {getResourceKindLabel(res.kind, locale)}
                  </span>
                </div>

                {/* Inline Icon Pack Quick Strip */}
                {iconPackMeta && iconPackMeta.icons && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {Object.entries(iconPackMeta.icons)
                      .slice(0, 8)
                      .map(([iconName, svg]) => {
                        const iconUri = buildIconPackSymbolUri(res.slug, iconName);
                        return (
                          <button
                            key={iconName}
                            type="button"
                            draggable={stage === 'prototype' && canWriteProject}
                            onDragStart={(e) => {
                              e.stopPropagation();
                              onStartPrototypeDrag?.();
                              e.dataTransfer.setData(
                                'application/x-hidesign-resource',
                                JSON.stringify({
                                  id: res.id,
                                  kind: 'icon',
                                  uri: iconUri,
                                  name: `${res.name} / ${iconName}`,
                                  sha256: res.sha256,
                                })
                              );
                              e.dataTransfer.effectAllowed = 'copy';
                            }}
                            onClick={() => {
                              if (stage === 'prototype' && canWriteProject && onApplyResourceToPrototype) {
                                onApplyResourceToPrototype(res, { iconUri });
                              } else {
                                handleCopy(iconUri);
                              }
                            }}
                            title={iconUri}
                            className="grid h-6 w-6 place-items-center rounded-[4px] border border-black/[0.08] bg-white text-[#181715] hover:border-black/[0.28] [&>svg]:h-3.5 [&>svg]:w-3.5"
                            dangerouslySetInnerHTML={{ __html: svg }}
                          />
                        );
                      })}
                  </div>
                )}

                {/* Stage-Aware Primary & Governance Actions */}
                <div className="mt-2 flex flex-wrap items-center gap-1">
                  {stage === 'sketch' && res.kind === 'stencil' && canWriteProject && onInsertStencil ? (
                    <button
                      type="button"
                      data-insert-stencil={res.uri}
                      onClick={() => onInsertStencil(res)}
                      className="inline-flex h-6 flex-1 items-center justify-center rounded-[5px] border border-transparent bg-[#181715] px-2 text-[10.5px] font-medium text-white hover:bg-[#2e2c29]"
                    >
                      插入草图
                    </button>
                  ) : stage === 'prototype' &&
                    res.kind === 'font' &&
                    canWriteProject &&
                    onApplyResourceToPrototype ? (
                    <>
                      <button
                        type="button"
                        onClick={() => onApplyResourceToPrototype(res, { fontRole: 'display' })}
                        className="inline-flex h-6 flex-1 items-center justify-center rounded-[5px] border border-black/[0.12] bg-white px-1.5 text-[10.5px] font-medium text-[#181715] hover:border-black/[0.28]"
                      >
                        标题字体
                      </button>
                      <button
                        type="button"
                        onClick={() => onApplyResourceToPrototype(res, { fontRole: 'body' })}
                        className="inline-flex h-6 flex-1 items-center justify-center rounded-[5px] border border-black/[0.12] bg-white px-1.5 text-[10.5px] font-medium text-[#181715] hover:border-black/[0.28]"
                      >
                        正文字体
                      </button>
                    </>
                  ) : stage === 'prototype' &&
                    !isContextualKind &&
                    res.kind !== 'stencil' &&
                    canWriteProject &&
                    onApplyResourceToPrototype ? (
                    <button
                      type="button"
                      data-apply-prototype-resource={res.uri}
                      onClick={() =>
                        onApplyResourceToPrototype(
                          res,
                          firstIconUri ? { iconUri: firstIconUri } : undefined
                        )
                      }
                      className="inline-flex h-6 flex-1 items-center justify-center rounded-[5px] border border-transparent bg-[#181715] px-2 text-[10.5px] font-medium text-white hover:bg-[#2e2c29]"
                    >
                      {res.kind === 'component'
                        ? '展开插入'
                        : activeTargetTag === 'img' &&
                            (res.kind === 'vector' || res.kind === 'image' || Boolean(firstIconUri))
                          ? '替换图片'
                          : '插入画布'}
                    </button>
                  ) : canWriteProject && onToggleBindResource ? (
                    <button
                      type="button"
                      data-bind-project-resource={res.uri}
                      onClick={() => onToggleBindResource(res.uri)}
                      className={`inline-flex h-6 flex-1 items-center justify-center rounded-[5px] border px-2 text-[10.5px] font-medium transition ${
                        isBound
                          ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                          : 'border-black/[0.12] bg-white text-[#181715] hover:border-black/[0.28]'
                      }`}
                    >
                      {isBound ? '已挂载至项目' : '挂载至项目'}
                    </button>
                  ) : null}

                  <button
                    type="button"
                    onClick={() => handleCopy(res.uri)}
                    title={`复制 ${res.uri}`}
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] border border-black/[0.1] bg-white text-[#575652] hover:border-black/[0.26] hover:text-[#181715]"
                  >
                    {copiedUri === res.uri ? (
                      <Check className="h-3 w-3 text-emerald-700" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>

                  {res.projectId === projectId && canWriteWorkspaceResources && (
                    <button
                      type="button"
                      data-promote-resource={res.id}
                      onClick={() => void onPromoteResource(res.id)}
                      title="转入空间共享资源库"
                      className="inline-flex h-6 shrink-0 items-center rounded-[5px] border border-black/[0.12] bg-white px-1.5 text-[10px] font-medium text-[#181715] hover:border-black/[0.28]"
                    >
                      收入空间库
                    </button>
                  )}

                  {res.projectId === projectId && canWriteProject && (
                    <button
                      type="button"
                      onClick={() => void onDeleteResource(res.id)}
                      title="移除临时素材"
                      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] border border-black/[0.1] bg-white text-[#8a8880] hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      <ResourceUpsertModal
        open={uploadOpen}
        initialKind={defaultUploadKindForStage}
        projectId={scopeTab === 'project' ? projectId : null}
        canManageOfficialLock={canManageOfficialLock}
        onClose={() => setUploadOpen(false)}
        onSubmit={async (payload) => {
          await onCreateResource(payload);
        }}
      />
    </aside>
  );
};
